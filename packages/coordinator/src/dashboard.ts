import { catalogProfileRuntimeFields } from '../../agent-host/src/runtime-settings.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { fail } from '../../contracts/src/index.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { dashboardSpeedSchema, dashboardUpdateSchema } from '../../contracts/src/dashboard.ts';
import { normalizeClaudeQuota } from '../../contracts/src/claude-quota.ts';
import type {
  DashboardContext,
  DashboardSpeed,
  DashboardQuota,
  DashboardUpdate,
  DashboardSnapshot,
  DashboardCacheGroup,
  DashboardCacheReading,
} from '../../contracts/src/dashboard.ts';
import {
  computeContextBreakdown,
  type ContextBreakdownHints,
  type ContextBreakdownHintsQuery,
} from './context-breakdown.ts';
import type { Conversations } from './conversations.ts';
import type { TeamConversations } from './team-conversations.ts';
import type { AgentProfiles } from './agent-profiles.ts';
import { dashboardProcedures } from './dashboard-contracts.ts';
import { catalogProfileSchema, type CatalogProfile } from '../../agent-host/src/model-catalog.ts';
import { isClaudeSyntheticModel } from '../../agent-host/src/dashboard-claude.ts';
import { repairClaudeDashboardSnapshots } from './dashboard-claude-history.ts';
import { CodexSpeedHistory } from './dashboard-codex-history.ts';
import { SPEED_SAMPLE_LIMIT } from '../../agent-host/src/dashboard-speed-samples.ts';

type Sample<T> = { value: T; observed_at: string; received_at: string; updated_at?: string; stale?: boolean };
interface Stored {
  model?: string;
  native_session_id?: string;
  context?: Sample<DashboardContext>;
  speed?: Sample<DashboardSpeed>;
  quota?: Sample<DashboardQuota>;
  quota_key?: string;
}
export interface SwarmMemberTelemetryTarget {
  projectId: string;
  swarmId: string;
  memberName: string;
  sessionId: string | null;
  agentProfileId: string;
  provider: DashboardUpdate['provider'];
  model: string | null;
  reasoningEffort: string | null;
  conversationId: string;
}

export interface DashboardPorts {
  project: (id: string) => unknown;
  conversation: (id: string) => ReturnType<Conversations['get']>;
  teamConversation: (id: string) => ReturnType<TeamConversations['get']>;
  profile: (id: string) => ReturnType<AgentProfiles['get']>;
  initialContext?: (id:string) => {phase:NonNullable<DashboardSnapshot['context_phase']>;identity:string;
    reading?:{context:DashboardContext;observed_at:string;model?:string}} | undefined;
  contextBreakdownHints?: (
    input: ContextBreakdownHintsQuery,
  ) => ContextBreakdownHints | null | undefined;
  swarmMemberTelemetry?: (input: {
    projectId: string;
    swarmId: string;
    memberName: string;
  }) => SwarmMemberTelemetryTarget | null;
}
const emptyContext = (): DashboardSnapshot['context'] => ({
  used_tokens: null,
  window_tokens: null,
  used_percent: null,
  quality: 'unavailable',
  reason: 'not_reported',
  observed_at: null,
  stale: false,
});
const emptySpeed = (): DashboardSnapshot['speed'] => ({
  tokens_per_second: null,
  output_tokens: null,
  duration_ms: null,
  quality: 'unavailable',
  phase: 'idle',
  basis: 'generation',
  observed_at: null,
  stale: false,
});
const emptyQuota = (): DashboardSnapshot['quota'] => ({
  status: 'unavailable',
  windows: [],
  reason: 'not_reported',
  observed_at: null,
  stale: false,
  shared: false,
});
const active = new Set(['accepted', 'preparing', 'running', 'cancelling']);
const compactedContext = (reason: DashboardContext['reason'] | undefined) =>
  reason === 'compacting' || reason === 'compacted';
const usableContext = (context: DashboardContext | undefined) => !!context &&
  context.quality !== 'unavailable' && (context.used_tokens !== null || context.used_percent !== null);
type SpeedSamples = NonNullable<DashboardSpeed['samples']>;
const CODEX_SPEED_HISTORY_TURNS = 8;
const usableSpeed = (value: DashboardSpeed | undefined) => !!value &&
  value.quality !== 'unavailable' && value.tokens_per_second !== null;

/**
 * A runtime resends its whole ring, and a restarted one starts empty, so stored calls are joined by
 * completion time rather than replaced. Samples without a time come from an older runtime; they
 * cannot be matched and replace the history as before.
 */
export function joinSpeedSamples(history: SpeedSamples | undefined, incoming: SpeedSamples | undefined) {
  if (!incoming) return history;
  if (!history?.length || incoming.some((sample) => sample.at === undefined)) return incoming;
  const known = new Set(incoming.map((sample) => sample.at));
  return [...history.filter((sample) => sample.at === undefined || !known.has(sample.at)), ...incoming]
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .slice(-SPEED_SAMPLE_LIMIT);
}

function parseJsonRecord(value: unknown): Record<string, any> | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null;
  } catch {
    return null;
  }
}

/** Owner-only numeric projection. No messages, prompts, credentials, or inferred bills. */
export class Dashboard {
  private db: DatabaseSync;
  private ports: DashboardPorts;
  private observations = 0;
  private readonly codexSpeedHistory: CodexSpeedHistory;
  private readonly snapshotContext = new WeakMap<
    DashboardSnapshot,
    {
      conversation?: ReturnType<Conversations['get']>;
      teamConversation?: ReturnType<TeamConversations['get']>;
      profile?: ReturnType<AgentProfiles['get']>;
      swarmTarget?: SwarmMemberTelemetryTarget;
    }
  >();
  readonly epoch: string;
  constructor(db: DatabaseSync, ports: DashboardPorts) {
    this.db = db;
    this.ports = ports;
    this.codexSpeedHistory = new CodexSpeedHistory(db);
    db.exec(`CREATE TABLE IF NOT EXISTS dashboard_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dashboard_sessions(session_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,
        revision INTEGER NOT NULL,payload_json TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dashboard_quotas(scope_key TEXT PRIMARY KEY,payload_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dashboard_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,session_id TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS dashboard_events_project_seq ON dashboard_events(project_id,seq);`);
    db.prepare('INSERT OR IGNORE INTO dashboard_meta VALUES(?,?)').run('epoch', randomUUID());
    this.epoch = String(
      db.prepare('SELECT value FROM dashboard_meta WHERE key=?').get('epoch')!.value,
    );
    if (
      !db.prepare('SELECT 1 FROM dashboard_meta WHERE key=?').get('claude_synthetic_repaired_v1') &&
      db.prepare('SELECT 1 FROM dashboard_sessions LIMIT 1').get() &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_events'").get()
    ) {
      if (repairClaudeDashboardSnapshots(db) < 1024) {
        db.prepare('INSERT OR REPLACE INTO dashboard_meta VALUES(?,?)').run(
          'claude_synthetic_repaired_v1',
          new Date().toISOString(),
        );
      }
    }
  }
  capabilities() {
    return {
      schema_version: 1 as const,
      providers: ['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok'],
      context_scope: 'native_conversation',
      quota_scope: 'provider_account',
      speed_scope: 'selected_agent',
      availability: 'runtime_and_auth_dependent',
      model_requests: false,
      metric_details_in_model_context: false,
      event_transport: 'dashboard.events',
      context_details: true,
      independent_quota_read: true,
    };
  }
  private resolveSwarmMemberTarget(input: {
    project_id: string;
    swarm_id?: string;
    swarm_member_name?: string;
  }): SwarmMemberTelemetryTarget | null {
    if (Boolean(input.swarm_id) !== Boolean(input.swarm_member_name)) {
      fail('INVALID_REQUEST', 'Provide both swarm_id and swarm_member_name together.');
    }
    if (!input.swarm_id || !input.swarm_member_name) return null;
    const target =
      this.ports.swarmMemberTelemetry?.({
        projectId: input.project_id,
        swarmId: input.swarm_id,
        memberName: input.swarm_member_name,
      }) ?? null;
    if (!target || target.projectId !== input.project_id) {
      fail('NOT_FOUND', 'Swarm member not found.');
    }
    return target;
  }
  /** Resolve only a registered, project-scoped selection; no caller-supplied credentials. */
  quotaProfile(
    input: z.infer<(typeof dashboardProcedures)['dashboard.get']>,
    existingSnapshot?: DashboardSnapshot,
  ): CatalogProfile | null {
    const selected = existingSnapshot ?? this.get(input);
    const context = this.snapshotContext.get(selected);
    let swarmTarget: SwarmMemberTelemetryTarget | null = null;
    if (input.swarm_id || input.swarm_member_name) {
      if (
        context?.swarmTarget &&
        context.swarmTarget.projectId === input.project_id &&
        context.swarmTarget.swarmId === input.swarm_id &&
        context.swarmTarget.memberName === input.swarm_member_name
      ) {
        swarmTarget = context.swarmTarget;
      } else {
        swarmTarget = this.resolveSwarmMemberTarget(input);
      }
    }
    const resolvedProfileId = swarmTarget?.agentProfileId ?? selected.agent_profile_id;
    if (!resolvedProfileId) return null;
    const profile =
      context?.profile && context.profile.id === resolvedProfileId
        ? context.profile
        : this.ports.profile(resolvedProfileId);
    const {
      revision: _revision,
      created_at: _created,
      updated_at: _updated,
      archived_at: _archived,
      ...definition
    } = profile;
    let target: Record<string, unknown> = { ...definition };
    const resolvedSessionId = swarmTarget ? swarmTarget.sessionId : selected.session_id;
    if (resolvedSessionId) {
      const row = this.db
        .prepare('SELECT status,agent_profile_json,request_json FROM agent_sessions WHERE id=?')
        .get(resolvedSessionId);
      const frozen = parseJsonRecord(row?.agent_profile_json);
      if (frozen && (input.session_id || active.has(String(row?.status)))) {
        const request = parseJsonRecord(row?.request_json) ?? {};
        const runtime = catalogProfileRuntimeFields(frozen.runtime);
        target = {
          id: profile.id,
          name: profile.name,
          provider: frozen.provider,
          node_id: frozen.node_id,
          executable: frozen.executable,
          executable_args: frozen.executable_args,
          model: request.model ?? frozen.model ?? swarmTarget?.model ?? undefined,
          ...runtime,
        };
        const parsedFrozen = catalogProfileSchema.safeParse(target);
        if (parsedFrozen.success) return parsedFrozen.data;
        const fallbackFrozen = catalogProfileSchema.safeParse(definition);
        if (fallbackFrozen.success) return fallbackFrozen.data;
        return null;
      }
    }
    if (swarmTarget) {
      target.provider = swarmTarget.provider;
      if (swarmTarget.model !== null) target.model = swarmTarget.model;
      if (swarmTarget.reasoningEffort !== null) {
        target.reasoning_effort = swarmTarget.reasoningEffort;
      }
    } else if (input.conversation_id) {
      const chat =
        context?.conversation && selected.conversation_id === input.conversation_id
          ? context.conversation
          : this.ports.conversation(input.conversation_id);
      const options = chat.runtime_options;
      if (options.model !== undefined) target.model = options.model ?? undefined;
      if (options.model_provider !== undefined)
        target.model_provider = options.model_provider ?? undefined;
    } else if (input.team_conversation_id) {
      const chat =
        context?.teamConversation && selected.team_conversation_id === input.team_conversation_id
          ? context.teamConversation
          : this.ports.teamConversation(input.team_conversation_id);
      const member = chat.squad_snapshot.members.find((m) => m.agent_profile_id === profile.id);
      const options =
        chat.members.find((m) => m.member_id === member?.id)?.runtime_options ??
        member?.runtime_options;
      if (options?.model !== undefined) target.model = options.model ?? undefined;
      if (options?.model_provider !== undefined)
        target.model_provider = options.model_provider ?? undefined;
    }
    const parsedTarget = catalogProfileSchema.safeParse(target);
    if (parsedTarget.success) return parsedTarget.data;
    const fallbackTarget = catalogProfileSchema.safeParse(definition);
    return fallbackTarget.success ? fallbackTarget.data : null;
  }
  emptyProfileSnapshot(
    input: z.infer<(typeof dashboardProcedures)['dashboard.profile_quota']>,
  ): { profile: CatalogProfile | null; snapshot: DashboardSnapshot } {
    this.ports.project(input.project_id);
    const profile = this.ports.profile(input.agent_profile_id);
    const {
      revision: _revision,
      created_at: _created,
      updated_at: _updated,
      archived_at: _archived,
      ...definition
    } = profile;
    const parsedProfile = catalogProfileSchema.safeParse(definition);
    const catalogProfile = parsedProfile.success ? parsedProfile.data : null;
    const snapshot: DashboardSnapshot = {
      schema_version: 1,
      project_id: input.project_id,
      conversation_id: null,
      team_conversation_id: null,
      session_id: null,
      agent_profile_id: profile.id,
      provider: profile.provider,
      model: profile.model ?? null,
      revision: 0,
      members: [],
      context: emptyContext(),
      speed: emptySpeed(),
      quota: emptyQuota(),
    };
    this.snapshotContext.set(snapshot, { profile });
    return { profile: catalogProfile, snapshot };
  }
  private session(id: string) {
    const row = this.db
      .prepare(
        'SELECT id,project_id,node_id,provider,status,native_session_id,agent_profile_json,request_json FROM agent_sessions WHERE id=?',
      )
      .get(id);
    if (!row) fail('NOT_FOUND', 'Session not found.');
    const request = parseJsonRecord(row.request_json) ?? {};
    const profile = parseJsonRecord(row.agent_profile_json);
    return {
      id,
      project_id: String(row.project_id),
      node_id: String(row.node_id),
      provider: String(row.provider),
      status: String(row.status),
      native_session_id: row.native_session_id ? String(row.native_session_id) : null,
      profile_id: profile?.profile_id ?? request.agent_profile_id ?? null,
      model: request.model ?? profile?.model ?? profile?.runtime?.model ?? null,
      model_provider: profile?.runtime?.model_provider ?? null,
      control: request.control,
    };
  }

  private sessionSpeed(session: { id: string; provider: string; status: string; native_session_id: string | null; control?: unknown },
    stored: Stored, model?: string | null): Sample<DashboardSpeed> | undefined {
    if (session.provider === 'codex' && session.status === 'succeeded' &&
        session.native_session_id && !session.control && stored.context?.value.reason !== 'model_changed' &&
        !stored.speed?.value.samples?.length) {
      return this.codexSpeedHistory.recover(session.id, session.native_session_id, stored.model ?? model ?? undefined)
        ?? stored.speed;
    }
    return stored.speed;
  }

  /**
   * Resolve readings through explicit resume links on the selected branch.
   * A native session ID may arrive after dashboard.get first sees a new turn,
   * so the parent link is the initial continuity source in that interval.
   */
  private conversationContinuity(
    conversationId: string,
    session: ReturnType<Dashboard['session']>,
    current: Stored,
    modelChanged: boolean,
    needContext: boolean,
    needSpeed: boolean,
    collectCodexSamples: boolean,
  ): {
    identity: string | null;
    context?: Sample<DashboardContext>;
    speed?: Sample<DashboardSpeed>;
    samples?: SpeedSamples;
  } {
    const empty = { identity: null };
    if (modelChanged || !session.profile_id) return empty;

    const branch = this.db
      .prepare(
        `SELECT h.branch_id,b.path_json FROM conversation_branch_heads h
        JOIN conversation_branches b ON b.id=h.branch_id AND b.conversation_id=h.conversation_id
        WHERE h.conversation_id=?`,
      )
      .get(conversationId);
    let path: string[];
    let branchId = 'linear';
    try {
      if (branch) {
        const parsed: unknown = JSON.parse(String(branch.path_json));
        if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string')) return empty;
        path = parsed;
        branchId = String(branch.branch_id);
      } else {
        path = this.db
          .prepare('SELECT id FROM conversation_turns WHERE conversation_id=? ORDER BY sequence')
          .all(conversationId)
          .map((row) => String(row.id));
      }
    } catch {
      return empty;
    }
    const visible = new Set(path);
    if (!visible.has(session.id)) return empty;

    const currentTurn = this.db
      .prepare(
        `SELECT parent_session_id,context_reset,context_json,kind FROM conversation_turns
        WHERE id=? AND conversation_id=?`,
      )
      .get(session.id, conversationId);
    if (!currentTurn) return empty;
    const parseObject = (value: unknown): Record<string, unknown> | null => {
      try {
        const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : null;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    };

    const reset = Boolean(currentTurn.context_reset);
    const currentContext = parseObject(currentTurn.context_json);
    // Forks deliberately start an independent reading lineage. A reset is a
    // boundary too, even if an old row happens to retain a parent reference.
    let cursor =
      !reset &&
      !currentContext?.fork_from &&
      typeof currentContext?.resume_from === 'string' &&
      currentContext.resume_from === currentTurn.parent_session_id
        ? currentContext.resume_from
        : undefined;
    const seen = new Set<string>([session.id]);
    let nativeId = session.native_session_id ?? undefined;
    let observedModel = current.model;
    const result: {
      identity: string | null;
      context?: Sample<DashboardContext>;
      speed?: Sample<DashboardSpeed>;
      samples?: SpeedSamples;
    } = { identity: null };
    let priorCodexTurns = 0;
    let legacySpeed: Sample<DashboardSpeed> | undefined;
    const needsSamples = () => collectCodexSamples && priorCodexTurns < CODEX_SPEED_HISTORY_TURNS &&
      (result.samples?.length ?? 0) < SPEED_SAMPLE_LIMIT;
    // Compaction keeps native identity, but invalidates the earlier token count.
    // Capacity and completed output speed can still come from the same lineage.
    const mayUseOlderContext = needContext;
    const invalidateContext = (reason: 'compacting' | 'compacted', prior?: Sample<DashboardContext>) => {
      result.context = {
        value: { used_tokens: null, window_tokens: prior?.value.window_tokens ?? null,
          used_percent: null, quality: 'unavailable', reason },
        observed_at: prior?.observed_at ?? '', received_at: prior?.received_at ?? '',
      };
    };
    if (needContext && (!usableContext(current.context?.value) ||
        (current.context?.stale && compactedContext(current.context.value.reason)))) {
      if (currentTurn.kind === 'compact' && session.status === 'succeeded')
        invalidateContext('compacted', current.context);
      else if (compactedContext(current.context?.value.reason))
        invalidateContext(current.context!.value.reason as 'compacting' | 'compacted', current.context);
    }

    while (cursor && (!nativeId || (mayUseOlderContext && (!result.context || result.context.value.window_tokens === null)) ||
      (needSpeed && !result.speed && (!collectCodexSamples || priorCodexTurns < CODEX_SPEED_HISTORY_TURNS)) || needsSamples())) {
      if (seen.has(cursor) || !visible.has(cursor)) break;
      seen.add(cursor);
      const parentTurn = this.db
        .prepare(
          `SELECT parent_session_id,context_reset,context_json,kind FROM conversation_turns
          WHERE id=? AND conversation_id=?`,
        )
        .get(cursor, conversationId);
      if (!parentTurn) break;
      const parent = this.db
        .prepare(
          `SELECT id,project_id,node_id,provider,status,native_session_id,request_json,agent_profile_json
          FROM agent_sessions WHERE id=?`,
        )
        .get(cursor);
      if (parent) {
        let prior: Stored | undefined;
        try {
          const request = JSON.parse(String(parent.request_json));
          const frozen = parent.agent_profile_json
            ? JSON.parse(String(parent.agent_profile_json))
            : null;
          const profileId = frozen?.profile_id ?? request.agent_profile_id ?? null;
          const dashboardRow = this.db
            .prepare('SELECT payload_json FROM dashboard_sessions WHERE session_id=?')
            .get(cursor);
          prior = dashboardRow ? JSON.parse(String(dashboardRow.payload_json)) : undefined;
          const configuredModel = request.model ?? frozen?.model ?? frozen?.runtime?.model ?? null;
          const configuredProvider = frozen?.runtime?.model_provider ?? null;
          if (
            String(parent.project_id) !== session.project_id ||
            String(parent.node_id) !== session.node_id ||
            String(parent.provider) !== session.provider ||
            profileId !== session.profile_id ||
            configuredModel !== session.model ||
            configuredProvider !== session.model_provider ||
            (observedModel && prior?.model && observedModel !== prior.model)
          )
            break;
          if (session.provider === 'codex') observedModel ??= prior?.model;
          const candidateNativeId = parent.native_session_id
            ? String(parent.native_session_id)
            : undefined;
          if (nativeId && candidateNativeId && candidateNativeId !== nativeId) break;
          if (!nativeId && candidateNativeId) nativeId = candidateNativeId;

          if (candidateNativeId && candidateNativeId === nativeId) {
            if (prior && mayUseOlderContext && !result.context && compactedContext(prior.context?.value.reason))
              invalidateContext(prior.context!.value.reason as 'compacting' | 'compacted', prior.context);
            if (mayUseOlderContext && prior?.context) {
              const context = prior.context.value;
              if (
                context.quality !== 'unavailable' &&
                (context.used_tokens !== null || context.used_percent !== null) &&
                Number.isFinite(Date.parse(prior.context.observed_at))
              ) {
                if (!result.context) result.context = prior.context;
                else if (result.context.value.window_tokens === null && context.window_tokens !== null) {
                  const used = result.context.value.used_tokens;
                  result.context = { ...result.context, stale: true, value: { ...result.context.value,
                    window_tokens: context.window_tokens,
                    used_percent: used !== null ? Math.min(100, used / context.window_tokens * 100) : result.context.value.used_percent } };
                }
              }
            }
            if ((needSpeed && !result.speed && (!collectCodexSamples || needsSamples())) || needsSamples()) {
              if (collectCodexSamples) priorCodexTurns++;
              const reading = this.sessionSpeed({
                id: cursor, provider: String(parent.provider), status: String(parent.status),
                native_session_id: candidateNativeId, control: request.control,
              }, prior ?? {}, configuredModel);
              const speed = dashboardSpeedSchema.safeParse(reading?.value);
              if (reading && speed.success && usableSpeed(speed.data) &&
                  speed.data.phase === 'complete' && Number.isFinite(Date.parse(reading.observed_at))) {
                const validated = { ...reading, value: speed.data };
                if (collectCodexSamples && !speed.data.samples?.length) legacySpeed ??= validated;
                else {
                  if (needSpeed) result.speed ??= validated;
                  if (collectCodexSamples) result.samples = joinSpeedSamples(speed.data.samples, result.samples);
                }
              }
            }
          }
          // Older compact workers returned only a terminal receipt, with no
          // dashboard row. Do not resurrect pre-compact counts on a later turn.
          if (mayUseOlderContext && !result.context && parentTurn.kind === 'compact' && parent.status === 'succeeded')
            invalidateContext('compacted', prior?.context);
        } catch {
          // A malformed lineage record is a hard boundary; never guess across it.
          break;
        }
      }
      // This turn may itself be used, but its parent belongs to the prior context.
      if (Boolean(parentTurn.context_reset)) break;
      const parentContext = parseObject(parentTurn.context_json);
      const next = parentTurn.parent_session_id;
      if (
        !parentContext ||
        parentContext.fork_from ||
        typeof parentContext.resume_from !== 'string' ||
        parentContext.resume_from !== next
      )
        break;
      cursor = next;
    }

    if (nativeId && !reset) {
      result.identity = hash(
        canonical({
          branch: branchId,
          node_id: session.node_id,
          provider: session.provider,
          profile_id: session.profile_id,
          model: session.model,
          model_provider: session.model_provider,
          native_session_id: nativeId,
        }),
      );
    } else if (session.native_session_id) {
      // A reset owns its own context. It never inherits the parent's identity.
      result.identity = hash(
        canonical({
          branch: branchId,
          node_id: session.node_id,
          provider: session.provider,
          profile_id: session.profile_id,
          model: session.model,
          model_provider: session.model_provider,
          native_session_id: session.native_session_id,
        }),
      );
    }
    result.speed ??= legacySpeed;
    return result;
  }

  /**
   * Sessions of the selected continuous native context, newest first: the conversation's resume
   * chain until a context reset, fork, compaction, or a provider/profile/model change. Without a
   * conversation, sessions sharing the selected native session ID stand in for the chain.
   */
  private cacheLineage(
    conversationId: string | null,
    session: ReturnType<Dashboard['session']>,
  ): string[] {
    const limit = 400;
    if (!conversationId) {
      if (!session.native_session_id) return [session.id];
      const rows = this.db
        .prepare(
          `SELECT id FROM agent_sessions WHERE project_id=? AND node_id=? AND provider=? AND native_session_id=?
          ORDER BY rowid DESC LIMIT ?`,
        )
        .all(session.project_id, session.node_id, session.provider, session.native_session_id, limit)
        .map((row) => String(row.id));
      return rows.includes(session.id)
        ? [session.id, ...rows.filter((id) => id !== session.id)]
        : [session.id];
    }
    const lineage = [session.id];
    const turnStmt = this.db.prepare(
      'SELECT parent_session_id,context_reset,context_json,kind FROM conversation_turns WHERE id=? AND conversation_id=?',
    );
    const sessionStmt = this.db.prepare(
      'SELECT provider,node_id,native_session_id,request_json,agent_profile_json FROM agent_sessions WHERE id=?',
    );
    const resumeParent = (turnId: string): string | undefined => {
      const turn = turnStmt.get(turnId, conversationId);
      if (!turn || Boolean(turn.context_reset) || turn.kind === 'compact') return undefined;
      try {
        const context = turn.context_json ? JSON.parse(String(turn.context_json)) : null;
        if (!context || context.fork_from || typeof context.resume_from !== 'string')
          return undefined;
        return context.resume_from === turn.parent_session_id ? context.resume_from : undefined;
      } catch {
        return undefined;
      }
    };
    let cursor = resumeParent(session.id);
    while (cursor && lineage.length < limit && !lineage.includes(cursor)) {
      const parent = sessionStmt.get(cursor);
      if (!parent) break;
      try {
        const request = JSON.parse(String(parent.request_json));
        if (!request || typeof request !== 'object') break;
        const frozen = parent.agent_profile_json
          ? JSON.parse(String(parent.agent_profile_json))
          : null;
        const profileId = frozen?.profile_id ?? request.agent_profile_id ?? null;
        const model = request.model ?? frozen?.model ?? frozen?.runtime?.model ?? null;
        if (
          String(parent.provider) !== session.provider ||
          String(parent.node_id) !== session.node_id ||
          profileId !== session.profile_id ||
          model !== session.model ||
          (session.native_session_id &&
            parent.native_session_id &&
            String(parent.native_session_id) !== session.native_session_id)
        )
          break;
      } catch {
        break;
      }
      const parentTurn = turnStmt.get(cursor, conversationId);
      // A compaction rebuilds the cached prefix: its own turn and older ones are another context.
      if (!parentTurn || parentTurn.kind === 'compact') break;
      lineage.push(cursor);
      cursor = resumeParent(cursor);
    }
    return lineage;
  }

  /** Prompt-cache hit rate from recorded token usage; never calls a provider. */
  private cacheReading(
    conversationId: string | null,
    session: ReturnType<Dashboard['session']>,
    modelChanged: boolean,
  ): DashboardCacheReading {
    const group = (input = 0, read = 0, write = 0, calls = 0): DashboardCacheGroup => {
      const total = input + read + write;
      return {
        hit_rate_percent: total > 0 ? Math.round((read / total) * 1000) / 10 : null,
        cache_read_tokens: read,
        cache_write_tokens: write,
        input_tokens: input,
        calls,
      };
    };
    const empty: DashboardCacheReading = {
      last_turn: group(),
      session: group(),
      observed_at: null,
      stale: false,
    };
    // The next turn runs on another model; the earlier model's cache says nothing about it.
    if (modelChanged) return { ...empty, stale: true };
    let lineage: string[];
    try {
      lineage = this.cacheLineage(conversationId, session);
    } catch {
      lineage = [session.id]; // A malformed lineage record is a hard boundary.
    }
    let rows: Record<string, unknown>[];
    try {
      rows = this.db
        .prepare(
          `SELECT session_id,SUM(input_tokens) i,SUM(cache_read_tokens) r,SUM(cache_write_tokens) w,
          SUM(calls) c,MAX(observed_at) o FROM token_usage_entries
          WHERE session_id IN (SELECT value FROM json_each(?)) GROUP BY session_id`,
        )
        .all(JSON.stringify(lineage));
    } catch {
      return empty; // Minimal databases without the usage ledger.
    }
    const bySession = new Map(rows.map((row) => [String(row.session_id), row]));
    const latestId = lineage.find((id) => bySession.has(id));
    if (!latestId) return empty;
    let i = 0,
      r = 0,
      w = 0,
      c = 0;
    for (const row of bySession.values()) {
      i += Number(row.i ?? 0);
      r += Number(row.r ?? 0);
      w += Number(row.w ?? 0);
      c += Number(row.c ?? 0);
    }
    const latest = bySession.get(latestId)!;
    return {
      last_turn: group(
        Number(latest.i ?? 0),
        Number(latest.r ?? 0),
        Number(latest.w ?? 0),
        Number(latest.c ?? 0),
      ),
      session: group(i, r, w, c),
      observed_at: latest.o ? String(latest.o) : null,
      stale: latestId !== session.id,
    };
  }

  /**
   * Call samples of the nearest earlier turn of the same conversation, or of the same team member.
   * An earlier turn on another model ends the curve: its speeds are not comparable.
   */
  private speedHistory(sessionId: string, model: string | undefined): SpeedSamples | undefined {
    let earlier: string[] = [];
    const turn = this.db
      .prepare('SELECT conversation_id,sequence FROM conversation_turns WHERE id=?')
      .get(sessionId);
    if (turn) {
      earlier = this.db
        .prepare('SELECT id FROM conversation_turns WHERE conversation_id=? AND sequence<? ORDER BY sequence DESC LIMIT 20')
        .all(turn.conversation_id, turn.sequence)
        .map((row) => String(row.id));
    } else {
      const job = this.db
        .prepare('SELECT team_id,member_id,created_at FROM team_jobs WHERE session_id=? LIMIT 1')
        .get(sessionId);
      if (job)
        earlier = this.db
          .prepare(
            `SELECT session_id FROM team_jobs WHERE team_id=? AND member_id=? AND session_id IS NOT NULL AND session_id<>?
          AND created_at<=? ORDER BY created_at DESC,rowid DESC LIMIT 20`,
          )
          .all(job.team_id, job.member_id, sessionId, job.created_at)
          .map((row) => String(row.session_id));
    }
    for (const id of earlier) {
      const row = this.db.prepare('SELECT payload_json FROM dashboard_sessions WHERE session_id=?').get(id);
      if (!row) continue;
      const stored: Stored = JSON.parse(String(row.payload_json));
      if (model && stored.model && stored.model !== model) return undefined;
      const samples = stored.speed?.value.samples;
      if (samples?.length) return samples;
    }
    return undefined;
  }

  observe(sessionId: string, input: unknown, receivedAt = new Date().toISOString()): boolean {
    const parsed = dashboardUpdateSchema.safeParse(input);
    if (!parsed.success || !Number.isFinite(Date.parse(receivedAt))) return false;
    const update = parsed.data;
    if(update.provider==='claude' && update.quota)update.quota=normalizeClaudeQuota(update.quota);
    // Older remote runtimes may still emit the placeholder while an update is staged.
    if (update.provider === 'claude' && isClaudeSyntheticModel(update.model)) return false;
    const session = this.session(sessionId);
    if (
      session.provider !== update.provider ||
      (session.native_session_id &&
        update.native_session_id &&
        session.native_session_id !== update.native_session_id)
    )
      return false;
    if (!update.context && !update.speed && !update.quota) return false;
    const row = this.db
      .prepare('SELECT payload_json FROM dashboard_sessions WHERE session_id=?')
      .get(sessionId);
    const state: Stored = row ? JSON.parse(String(row.payload_json)) : {};
    const before = JSON.stringify(state);
    const changed = update.context?.reason === 'model_changed' ||
      (state.native_session_id &&
        update.native_session_id &&
        state.native_session_id !== update.native_session_id) ||
      (state.model && update.model && state.model !== update.model);
    if (
      changed &&
      Date.parse(receivedAt) <
        Math.max(
          Date.parse(state.context?.updated_at ?? state.context?.received_at ?? '') || 0,
          Date.parse(state.speed?.updated_at ?? state.speed?.received_at ?? '') || 0,
        )
    )
      return false;
    if (changed) {
      delete state.context;
      delete state.speed;
    }
    state.native_session_id = update.native_session_id ?? state.native_session_id;
    state.model = update.model ?? state.model;
    // Remote wall clocks may be corrected during a resident session. Runtime
    // epochs guard provenance; ordering/freshness use this coordinator's receipt.
    const sourceTime = Date.parse(update.observed_at),
      receiptTime = Date.parse(receivedAt);
    const sample = <T>(value: T): Sample<T> => ({
      value,
      observed_at:
        sourceTime > receiptTime || receiptTime - sourceTime > 300000
          ? receivedAt
          : update.observed_at,
      received_at: receivedAt,
      updated_at: receivedAt,
    });
    const newer = (prior?: Sample<unknown>) =>
      !prior || Date.parse(receivedAt) >= Date.parse(prior.updated_at ?? prior.received_at);
    let sharedQuotaChanged = false;
    if (update.context && newer(state.context)) {
      const previous = state.context;
      const usable = update.context.quality !== 'unavailable' &&
        (update.context.used_tokens !== null || update.context.used_percent !== null);
      const previousUsable = previous && previous.value.quality !== 'unavailable' &&
        (previous.value.used_tokens !== null || previous.value.used_percent !== null);
      if (!usable && previousUsable && update.context.reason !== 'model_changed' && !compactedContext(update.context.reason)) {
        // Ordinary missing telemetry retains its observation. Explicit
        // compaction invalidates the old count, even before a new sample exists.
        state.context = { ...previous, updated_at: receivedAt, stale: true,
          value: { ...previous.value, ...(update.context.reason ? { reason: update.context.reason } : {}) } };
      } else {
        const inheritedWindow = update.context.window_tokens === null && update.context.reason !== 'model_changed'
          ? previous?.value.window_tokens ?? null : null;
        const window = update.context.window_tokens ?? inheritedWindow;
        const preservedBreakdown =
          update.context.breakdown ??
          (usable &&
          update.context.reason !== 'model_changed' &&
          !compactedContext(update.context.reason)
            ? previous?.value.breakdown
            : undefined);
        state.context = sample({ ...update.context, window_tokens: window,
          ...(preservedBreakdown ? { breakdown: preservedBreakdown } : {}),
          ...(!usable && update.context.reason !== 'model_changed' && !compactedContext(update.context.reason) &&
            compactedContext(previous?.value.reason) ? { reason: previous!.value.reason } : {}),
          used_percent: update.context.used_tokens !== null && window !== null
            ? Math.min(100, update.context.used_tokens / window * 100) : update.context.used_percent });
        if (inheritedWindow !== null && usable) state.context.stale = true;
      }
    }
    if (update.speed && newer(state.speed)) {
      const previous = state.speed;
      const usable = update.speed.quality !== 'unavailable' && update.speed.tokens_per_second !== null;
      const previousUsable = previous && previous.value.quality !== 'unavailable' && previous.value.tokens_per_second !== null;
      // A new turn continues the conversation's curve, across runtime and app restarts.
      // A legacy Codex worker reports the latest response as a bare rate. Joining another
      // turn's samples to it would make it look like a measured turn average and peak.
      const singleCodexReading = update.provider === 'codex' && usable && !update.speed.samples?.length;
      const history = changed || singleCodexReading ? undefined
        : previous ? previous.value.samples : update.provider === 'codex' ? undefined : this.speedHistory(sessionId, state.model);
      const samples = joinSpeedSamples(history, update.speed.samples);
      // A gap keeps the last measured turn, while newer call samples still join the curve.
      state.speed = !usable && previousUsable
        ? { ...previous, updated_at: receivedAt, stale: true,
          ...(samples ? { value: { ...previous.value, samples } } : {}) }
        : sample(samples ? { ...update.speed, samples } : update.speed);
    }
    if (update.quota && newer(state.quota)) {
      // Only a provider-confirmed opaque account identity allows cross-profile sharing.
      const emptyFailure = update.quota.status !== 'available' && !update.quota.windows.length;
      state.quota_key = update.quota.account_key
        ? JSON.stringify([session.node_id, session.provider, update.quota.account_key])
        : emptyFailure ? state.quota_key : undefined;
      const sharedRow = state.quota_key
        ? this.db
            .prepare('SELECT payload_json FROM dashboard_quotas WHERE scope_key=?')
            .get(state.quota_key)
        : null;
      const shared: Sample<DashboardQuota> | undefined = sharedRow
        ? JSON.parse(String(sharedRow.payload_json))
        : undefined;
      const previous = shared ?? state.quota;
      const keep =
        emptyFailure &&
        previous?.value.windows.length &&
        (!update.quota.account_key || update.quota.account_key === previous.value.account_key);
      state.quota = sample(
        keep ? { ...update.quota, windows: previous.value.windows,
          account_key: previous.value.account_key,
          provider_label: previous.value.provider_label } : update.quota,
      );
      if (keep) {
        // A failed refresh is not a new observation of these cached numbers.
        state.quota.observed_at = previous.observed_at;
        state.quota.received_at = previous.received_at;
        state.quota.stale = true;
      }
      if (state.quota_key) {
        if (newer(shared)) {
          this.db
            .prepare(
              'INSERT INTO dashboard_quotas VALUES(?,?) ON CONFLICT(scope_key) DO UPDATE SET payload_json=excluded.payload_json',
            )
            .run(state.quota_key, JSON.stringify(state.quota));
          sharedQuotaChanged = true;
        }
      }
    }
    if (before === JSON.stringify(state)) return false;
    const result = this.db
      .prepare('INSERT INTO dashboard_events(project_id,session_id,created_at) VALUES(?,?,?)')
      .run(session.project_id, sessionId, receivedAt);
    this.db
      .prepare(
        `INSERT INTO dashboard_sessions VALUES(?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
      revision=excluded.revision,payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
      )
      .run(
        sessionId,
        session.project_id,
        Number(result.lastInsertRowid),
        JSON.stringify(state),
        receivedAt,
      );
    if (sharedQuotaChanged && state.quota_key) {
      // One account invalidation per affected project, not one per historical turn.
      const projects = this.db
        .prepare(
          "SELECT DISTINCT project_id FROM dashboard_sessions WHERE json_extract(payload_json,'$.quota_key')=?",
        )
        .all(state.quota_key);
      for (const project of projects) {
        const notice = this.db
          .prepare('INSERT INTO dashboard_events(project_id,session_id,created_at) VALUES(?,?,?)')
          .run(project.project_id, '*', receivedAt);
        this.db
          .prepare(
            "UPDATE dashboard_sessions SET revision=? WHERE project_id=? AND json_extract(payload_json,'$.quota_key')=?",
          )
          .run(Number(notice.lastInsertRowid), project.project_id, state.quota_key);
      }
    }
    // Bounded replay journal. Durable per-session snapshots remain available.
    if (++this.observations % 100 === 0)
      this.db.exec(
        'DELETE FROM dashboard_events WHERE seq < (SELECT MAX(seq)-10000 FROM dashboard_events)',
      );
    return true;
  }
  /** Publish an account-scoped invalidation so other views in the project refresh immediately. */
  notifySharedQuota(projectId: string, receivedAt = new Date().toISOString()): void {
    if (!projectId || !Number.isFinite(Date.parse(receivedAt))) return;
    this.db
      .prepare('INSERT INTO dashboard_events(project_id,session_id,created_at) VALUES(?,?,?)')
      .run(projectId, '*', receivedAt);
    if (++this.observations % 100 === 0)
      this.db.exec(
        'DELETE FROM dashboard_events WHERE seq < (SELECT MAX(seq)-10000 FROM dashboard_events)',
      );
  }
  get(
    input: z.infer<(typeof dashboardProcedures)['dashboard.get']>,
    now = Date.now(),
  ): DashboardSnapshot {
    this.ports.project(input.project_id);
    const swarmTarget = this.resolveSwarmMemberTarget(input);
    if (swarmTarget && (input.team_conversation_id || input.session_id)) {
      fail(
        'INVALID_REQUEST',
        'Swarm member telemetry cannot be combined with team_conversation_id or session_id.',
      );
    }
    if (swarmTarget && !swarmTarget.sessionId) {
      if (input.agent_profile_id && input.agent_profile_id !== swarmTarget.agentProfileId)
        fail('SCOPE_DENIED', 'Agent does not own this session.');
      const { snapshot } = this.emptyProfileSnapshot({
        project_id: input.project_id,
        agent_profile_id: swarmTarget.agentProfileId,
        refresh: false,
      });
      snapshot.conversation_id = swarmTarget.conversationId || input.conversation_id || null;
      snapshot.provider = swarmTarget.provider;
      snapshot.model = swarmTarget.model ?? snapshot.model;
      this.snapshotContext.set(snapshot, {
        ...this.snapshotContext.get(snapshot),
        swarmTarget,
      });
      return snapshot;
    }
    let sessionId = input.session_id ?? null;
    let profileId: string | null = null;
    let expectedModel: string | null | undefined;
    let conversation: ReturnType<Conversations['get']> | undefined;
    let teamConversation: ReturnType<TeamConversations['get']> | undefined;
    const members: DashboardSnapshot['members'] = [];
    if (swarmTarget) {
      sessionId = swarmTarget.sessionId;
      profileId = swarmTarget.agentProfileId;
      expectedModel = swarmTarget.model ?? undefined;
    } else if (input.conversation_id) {
      const chat = this.ports.conversation(input.conversation_id);
      conversation = chat;
      if (chat.project_id !== input.project_id)
        fail('SCOPE_DENIED', 'Conversation belongs to another project.');
      sessionId = chat.active_session_id ?? chat.last_session_id;
      profileId = chat.agent_profile_id;
      expectedModel =
        chat.runtime_options.model ?? chat.agent_profile?.model ?? null;
    } else if (input.team_conversation_id) {
      const chat = this.ports.teamConversation(input.team_conversation_id);
      teamConversation = chat;
      if (chat.project_id !== input.project_id)
        fail('SCOPE_DENIED', 'Team conversation belongs to another project.');
      const definition = chat.squad_snapshot;
      const chosen =
        input.agent_profile_id ??
        definition.members.find((m) => m.id === definition.supervisor_member_id)?.agent_profile_id;
      if (!definition.members.some((m) => m.agent_profile_id === chosen))
        fail('SCOPE_DENIED', 'Agent is not a member of this conversation.');
      for (const member of definition.members) {
        let latest: string | null = null;
        if (chat.run?.team_id) {
          const job = this.db
            .prepare(
              `SELECT session_id FROM team_jobs WHERE team_id=? AND member_id=? AND session_id IS NOT NULL
            ORDER BY CASE WHEN status IN ('starting','running') THEN 0 ELSE 1 END,created_at DESC,rowid DESC LIMIT 1`,
            )
            .get(chat.run.team_id, member.id);
          if (job) latest = String(job.session_id);
        }
        const profile = this.ports.profile(member.agent_profile_id);
        const selected = member.agent_profile_id === chosen;
        members.push({
          agent_profile_id: profile.id,
          name: profile.name,
          provider: profile.provider,
          session_id: latest,
          selected,
        });
        if (selected) {
          sessionId = latest;
          profileId = profile.id;
          const configured = chat.members.find((m) => m.member_id === member.id)?.runtime_options;
          expectedModel =
            configured?.model ?? member.runtime_options?.model ?? profile.model ?? null;
        }
      }
    }
    const session = sessionId ? this.session(sessionId) : null;
    if (session && session.project_id !== input.project_id)
      fail('SCOPE_DENIED', 'Session belongs to another project.');
    profileId ??= session?.profile_id ?? null;
    if (input.agent_profile_id && input.agent_profile_id !== profileId)
      fail('SCOPE_DENIED', 'Agent does not own this session.');
    const profile = profileId ? this.ports.profile(profileId) : null;
    const rawProvider = swarmTarget?.provider ?? session?.provider ?? profile?.provider;
    const provider =
      rawProvider === 'codex' || rawProvider === 'claude' || rawProvider === 'dsh' || rawProvider === 'antigravity' || rawProvider === 'minimax' || rawProvider === 'zcode' || rawProvider === 'grok'
        ? rawProvider
        : null;
    const row = sessionId
      ? this.db
          .prepare('SELECT revision,payload_json FROM dashboard_sessions WHERE session_id=?')
          .get(sessionId)
      : null;
    const stored: Stored = row ? JSON.parse(String(row.payload_json)) : {};
    const snapshot: DashboardSnapshot = {
      schema_version: 1,
      project_id: input.project_id,
      conversation_id: swarmTarget
        ? swarmTarget.conversationId || input.conversation_id || null
        : (input.conversation_id ?? null),
      team_conversation_id: input.team_conversation_id ?? null,
      session_id: sessionId,
      agent_profile_id: profileId,
      provider,
      model: stored.model ?? session?.model ?? expectedModel ?? profile?.model ?? null,
      revision: Number(row?.revision ?? 0),
      members,
      context: emptyContext(),
      speed: emptySpeed(),
      quota: emptyQuota(),
    };
    if(input.conversation_id&&!swarmTarget&&!session&&provider==='claude'){
      const initial=this.ports.initialContext?.(input.conversation_id);
      // An uninitialized empty chat has its own identity as well. Returning to
      // it after discarding a process must clear any retained initial reading.
      snapshot.context_continuity=initial?.identity??hash(canonical({empty:input.conversation_id,
        profile:profileId,revision:profile?.revision??null,model:expectedModel??null}));
      snapshot.context_phase=initial?.phase??'unavailable';
      if(initial){
        if(initial.phase==='initial'&&initial.reading){
          snapshot.context={...initial.reading.context,observed_at:initial.reading.observed_at,stale:false};
          snapshot.model=initial.reading.model??snapshot.model;
        }
      }
    }
    const actualSessionModel = session?.model ?? stored.model ?? null;
    const modelChanged =
      expectedModel !== undefined &&
      session !== null &&
      !active.has(session.status) &&
      expectedModel !== session.model &&
      !(expectedModel !== null && expectedModel === actualSessionModel);
    if (stored.context)
      snapshot.context = {
        ...stored.context.value,
        observed_at: stored.context.observed_at,
        stale: stored.context.stale ?? false,
      };
    // Old projections may contain the pre-compact number marked stale. It is
    // no longer the current context, regardless of how often the UI polls.
    if (snapshot.context.stale && compactedContext(snapshot.context.reason))
      snapshot.context = { ...snapshot.context, used_tokens: null, used_percent: null, quality: 'unavailable' };
    if (session?.control === 'compact' && session.status === 'succeeded' && !usableContext(snapshot.context))
      snapshot.context = { ...snapshot.context, reason: 'compacted' };
    const speedReading = session && !modelChanged ? this.sessionSpeed(session, stored, snapshot.model) : stored.speed;
    if (speedReading) {
      snapshot.speed = {
        ...speedReading.value,
        observed_at: speedReading.observed_at,
        stale: speedReading.stale ?? false,
      };
      if (snapshot.speed.phase === 'streaming' && session && !active.has(session.status))
        snapshot.speed.phase = 'idle';
      if (
        snapshot.speed.phase === 'streaming' &&
        now - Date.parse(speedReading.received_at) > 15000
      )
        snapshot.speed.stale = true;
    }
    if (modelChanged) {
      snapshot.context = { ...emptyContext(), reason: 'model_changed' };
      snapshot.speed = emptySpeed();
      snapshot.model = expectedModel ?? null;
    }
    if (input.conversation_id && !swarmTarget && session) {
      const explicitContextBoundary = ['model_changed'].includes(
        snapshot.context.reason ?? '',
      );
      const needContext = !modelChanged && !explicitContextBoundary &&
        (snapshot.context.quality === 'unavailable' ||
          (snapshot.context.used_tokens === null && snapshot.context.used_percent === null) ||
          snapshot.context.window_tokens === null);
      const collectCodexSamples = provider === 'codex' && !modelChanged && !explicitContextBoundary &&
        (snapshot.speed.samples?.length ?? 0) < SPEED_SAMPLE_LIMIT;
      const needsCodexAggregate = collectCodexSamples && !snapshot.speed.samples?.length;
      const needSpeed = !modelChanged && !explicitContextBoundary &&
        (!usableSpeed(snapshot.speed) || needsCodexAggregate);
      const continuity = this.conversationContinuity(
        input.conversation_id,
        session,
        stored,
        modelChanged,
        needContext,
        needSpeed,
        collectCodexSamples,
      );
      snapshot.context_continuity = continuity.identity;
      if (needContext && continuity.context) {
        if (snapshot.context.quality !== 'unavailable' && snapshot.context.used_tokens !== null) {
          const window = snapshot.context.window_tokens ?? continuity.context.value.window_tokens;
          if (window !== null) snapshot.context = { ...snapshot.context, window_tokens: window,
            used_percent: Math.min(100, snapshot.context.used_tokens / window * 100), stale: true };
        } else snapshot.context = {
          ...continuity.context.value,
          ...(snapshot.context.reason && snapshot.context.reason !== 'not_reported' ? { reason: snapshot.context.reason } : {}),
          observed_at: continuity.context.observed_at || null,
          stale: true,
        };
      }
      if (needSpeed && continuity.speed &&
          (!usableSpeed(snapshot.speed) || continuity.speed.value.samples?.length)) {
        // Retain the prior measured aggregate while waiting for this turn.
        const samples = snapshot.speed.samples ?? continuity.speed.value.samples;
        snapshot.speed = {
          ...continuity.speed.value,
          ...(samples ? { samples } : {}),
          observed_at: continuity.speed.observed_at,
          stale: true,
        };
      }
      if (collectCodexSamples && snapshot.speed.samples?.length && continuity.samples?.length)
        snapshot.speed.samples = joinSpeedSamples(continuity.samples, snapshot.speed.samples);
    }
    if (session) {
      snapshot.cache = this.cacheReading(
        swarmTarget ? null : (input.conversation_id ?? null),
        session,
        modelChanged,
      );
    }
    let quota = stored.quota;
    if (stored.quota_key) {
      const shared = this.db
        .prepare('SELECT payload_json FROM dashboard_quotas WHERE scope_key=?')
        .get(stored.quota_key);
      if (shared) quota = JSON.parse(String(shared.payload_json));
    }
    if (quota) {
      const { account_key: _account, ...value } = provider==='claude'
        ? normalizeClaudeQuota(quota.value) : quota.value;
      const resetPassed = value.windows.some((w) => w.resets_at && Date.parse(w.resets_at) <= now);
      snapshot.quota = {
        ...value,
        observed_at: quota.observed_at,
        stale:
          quota.stale === true || value.status === 'error' ||
          resetPassed ||
          now - Math.min(Date.parse(quota.received_at), Date.parse(quota.observed_at)) > 120000,
        shared: !!stored.quota_key,
      };
    }
    if (
      provider &&
      snapshot.context.used_tokens !== null &&
      snapshot.context.quality !== 'unavailable' &&
      !snapshot.context.breakdown
    ) {
      let hints: ContextBreakdownHints | undefined;
      try {
        hints =
          this.ports.contextBreakdownHints?.({
            projectId: input.project_id,
            conversationId: swarmTarget
              ? swarmTarget.conversationId || input.conversation_id || null
              : (input.conversation_id ?? null),
            sessionId,
            agentProfileId: profileId,
            provider,
          }) ?? undefined;
      } catch {
        hints = undefined;
      }
      snapshot.context = {
        ...snapshot.context,
        breakdown: computeContextBreakdown({
          provider,
          used_tokens: snapshot.context.used_tokens,
          window_tokens: snapshot.context.window_tokens,
          ...(hints ?? {}),
        }),
      };
    }
    this.snapshotContext.set(snapshot, {
      ...(conversation ? { conversation } : {}),
      ...(teamConversation ? { teamConversation } : {}),
      ...(profile ? { profile } : {}),
      ...(swarmTarget ? { swarmTarget } : {}),
    });
    return snapshot;
  }
  events(input: z.infer<(typeof dashboardProcedures)['dashboard.events']>) {
    this.ports.project(input.project_id);
    const bounds = this.db
      .prepare('SELECT MIN(seq) lo,MAX(seq) hi FROM dashboard_events WHERE project_id=?')
      .get(input.project_id)!;
    const reset =
      (!!input.epoch && input.epoch !== this.epoch) ||
      input.after > Number(bounds.hi ?? 0) ||
      (input.after > 0 && bounds.lo != null && input.after < Number(bounds.lo) - 1);
    const cursor = reset ? 0 : input.after;
    const updates = this.db
      .prepare(
        'SELECT seq,session_id,created_at FROM dashboard_events WHERE project_id=? AND seq>? ORDER BY seq LIMIT ?',
      )
      .all(input.project_id, cursor, input.limit)
      .map((r) => ({
        sequence: Number(r.seq),
        scope: r.session_id === '*' ? ('account' as const) : ('session' as const),
        session_id: r.session_id === '*' ? null : String(r.session_id),
        created_at: String(r.created_at),
      }));
    return { epoch: this.epoch, reset, updates, next_cursor: updates.at(-1)?.sequence ?? cursor };
  }
}
