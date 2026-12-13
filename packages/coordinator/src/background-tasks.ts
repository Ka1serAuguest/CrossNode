import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { fail, id } from '../../contracts/src/index.ts';
import { subagentTerminal } from '../../contracts/src/native-subagents.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import type { Backend } from './backend.ts';

export type BackgroundTaskCategory =
  | 'command'
  | 'service'
  | 'model_turn'
  | 'compact'
  | 'subagent'
  | 'swarm_member'
  | 'schedule'
  | 'browser'
  | 'connection'
  | 'workflow';

export type BackgroundTaskStatus =
  | 'running'
  | 'waiting'
  | 'reconnecting'
  | 'cancelling'
  | 'scheduled'
  | 'paused';

export type BackgroundTaskAction = 'stop' | 'pause' | 'resume';

export interface BackgroundTaskNavigation {
  kind:
    | 'conversation'
    | 'swarm'
    | 'browser'
    | 'terminal'
    | 'services'
    | 'agents'
    | 'nodes'
    | 'extensions'
    | 'team_conversation';
  project_id?: string | null;
  conversation_id?: string | null;
  team_conversation_id?: string | null;
  swarm_id?: string | null;
  member_name?: string | null;
  browser_id?: string | null;
  terminal_id?: string | null;
  service_id?: string | null;
  subagent_id?: string | null;
}

export interface BackgroundTaskItem {
  id: string;
  kind: BackgroundTaskCategory;
  status: BackgroundTaskStatus;
  title: string;
  subtitle: string | null;
  project_id: string | null;
  project_name: string | null;
  started_at: string | null;
  next_run_at?: string | null;
  provider?: string | null;
  model?: string | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
  session_id?: string | null;
  swarm_id?: string | null;
  member_name?: string | null;
  schedule?: {
    trigger: 'delay' | 'interval' | 'cron';
    rule: string;
    target_name: string;
    run_count: number;
    max_runs: number;
    is_daemon: boolean;
  } | null;
  browser?: {
    browser_id: string;
    url: string;
    hostname: string;
    interactive_login?: boolean;
  } | null;
  service?: {
    service_id: string;
    url: string;
    profile_id: string;
  } | null;
  can_stop: boolean;
  can_pause?: boolean;
  navigation: BackgroundTaskNavigation | null;
}

export interface BackgroundTasksListResult {
  tasks: BackgroundTaskItem[];
  generated_at: string;
}

export interface BackgroundTaskStopResult {
  task_id: string;
  action: BackgroundTaskAction;
  stopped: boolean;
}

export const backgroundTaskProcedures = {
  'background_tasks.list': z
    .object({
      project_id: id.optional(),
    })
    .strict(),
  'background_tasks.stop': z
    .object({
      task_id: z.string().min(1).max(240),
      action: z.enum(['stop', 'pause', 'resume']).default('stop'),
      project_id: id.optional(),
    })
    .strict(),
} as const;

const PROVIDER_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DeepSeek',
  minimax: 'MiniMax',
  zcode: 'ZCode',
  grok: 'Grok',
};

function providerLabel(provider: string | null | undefined): string {
  if (!provider) return 'Agent';
  return PROVIDER_NAMES[provider] ?? provider;
}

function summarizeOneLine(text: string | null | undefined, maxChars = 68): string {
  if (!text) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars - 1).trimEnd() + '…';
}

function extractHostname(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:') {
      return path.basename(decodeURIComponent(parsed.pathname)) || 'file';
    }
    return parsed.host || parsed.hostname || '';
  } catch {
    return '';
  }
}

function formatCommandSummary(payload: Record<string, unknown> | null, fallbackTool: string): string {
  if (!payload) return fallbackTool;
  if (typeof payload.command === 'string' && payload.command.trim()) {
    return summarizeOneLine(payload.command, 72);
  }
  const exe = typeof payload.executable === 'string' ? payload.executable.trim() : '';
  const args = Array.isArray(payload.args)
    ? payload.args.filter((item): item is string => typeof item === 'string')
    : [];
  if (exe) {
    const base = path.basename(exe);
    // Unwrap common shell wrappers (`cmd /c ...`, `powershell -Command ...`, `bash -lc ...`)
    if (/^(cmd|cmd\.exe)$/i.test(base)) {
      const cIdx = args.findIndex((a) => /^\/c$/i.test(a));
      if (cIdx >= 0 && args[cIdx + 1]) return summarizeOneLine(args.slice(cIdx + 1).join(' '), 72);
    }
    if (/^(powershell|powershell\.exe|pwsh|pwsh\.exe)$/i.test(base)) {
      const cmdIdx = args.findIndex((a) => /^-(Command|c)$/i.test(a));
      if (cmdIdx >= 0 && args[cmdIdx + 1]) return summarizeOneLine(args[cmdIdx + 1], 72);
    }
    if (/^(bash|sh|zsh)$/i.test(base)) {
      const cIdx = args.findIndex((a) => /^-[a-z]*c$/i.test(a));
      if (cIdx >= 0 && args[cIdx + 1]) return summarizeOneLine(args[cIdx + 1], 72);
    }
    const joined = [base, ...args].join(' ');
    return summarizeOneLine(joined, 72);
  }
  if (typeof payload.profile_id === 'string' && payload.profile_id.trim()) {
    return payload.profile_id.trim();
  }
  return fallbackTool;
}

function formatScheduleRule(
  trigger: 'delay' | 'interval' | 'cron',
  delaySeconds: number | null,
  intervalSeconds: number | null,
  cron: string | null,
): string {
  if (trigger === 'delay' && typeof delaySeconds === 'number') {
    return delaySeconds >= 60 && delaySeconds % 60 === 0
      ? `${delaySeconds / 60}m delay`
      : `${delaySeconds}s delay`;
  }
  if (trigger === 'interval' && typeof intervalSeconds === 'number') {
    if (intervalSeconds >= 3600 && intervalSeconds % 3600 === 0) return `every ${intervalSeconds / 3600}h`;
    if (intervalSeconds >= 60 && intervalSeconds % 60 === 0) return `every ${intervalSeconds / 60}m`;
    return `every ${intervalSeconds}s`;
  }
  if (trigger === 'cron' && cron) return cron;
  return trigger;
}

function hasTable(backend: Backend, name: string): boolean {
  return Boolean(
    backend.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(name),
  );
}

interface SessionConversationBinding {
  conversation_id: string | null;
  conversation_title: string | null;
  team_conversation_id: string | null;
  turn_kind: string | null;
  sidecar_label: string | null;
}

function resolveSessionBinding(backend: Backend, sessionId: string): SessionConversationBinding {
  const turn = backend.db
    .prepare(
      `SELECT t.conversation_id, t.kind, c.title, c.sidecar_of
       FROM conversation_turns t
       LEFT JOIN conversations c ON c.id = t.conversation_id
       WHERE t.id = ?`,
    )
    .get(sessionId) as
    | {
        conversation_id?: unknown;
        kind?: unknown;
        title?: unknown;
        sidecar_of?: unknown;
      }
    | undefined;

  if (turn?.conversation_id) {
    const convId = String(turn.conversation_id);
    const sidecarOf = turn.sidecar_of ? String(turn.sidecar_of) : null;
    if (sidecarOf) {
      const hostConv = backend.db
        .prepare('SELECT title FROM conversations WHERE id=?')
        .get(sidecarOf) as { title?: unknown } | undefined;
      const hostTitle = hostConv?.title ? String(hostConv.title) : null;
      let sidecarLabel: string | null = null;
      if (hasTable(backend, 'conversation_calls')) {
        const call = backend.db
          .prepare('SELECT agent_name FROM conversation_calls WHERE sidecar_turn_id=? OR sidecar_conversation_id=? LIMIT 1')
          .get(sessionId, convId) as { agent_name?: unknown } | undefined;
        if (call?.agent_name) sidecarLabel = `@${String(call.agent_name)}`;
      }
      if (!sidecarLabel && hasTable(backend, 'conversation_side_questions')) {
        const sq = backend.db
          .prepare('SELECT title, agent_name FROM conversation_side_questions WHERE sidecar_conversation_id=? LIMIT 1')
          .get(convId) as { title?: unknown; agent_name?: unknown } | undefined;
        if (sq) {
          sidecarLabel = sq.title ? String(sq.title) : sq.agent_name ? String(sq.agent_name) : '旁路提问';
        }
      }
      return {
        conversation_id: sidecarOf,
        conversation_title: hostTitle,
        team_conversation_id: null,
        turn_kind: turn.kind ? String(turn.kind) : null,
        sidecar_label: sidecarLabel,
      };
    }
    return {
      conversation_id: convId,
      conversation_title: turn.title ? String(turn.title) : null,
      team_conversation_id: null,
      turn_kind: turn.kind ? String(turn.kind) : null,
      sidecar_label: null,
    };
  }

  if (hasTable(backend, 'team_jobs') && hasTable(backend, 'team_conversations')) {
    const teamRow = backend.db
      .prepare(
        `SELECT tc.id AS team_conversation_id, tc.title AS title
         FROM team_jobs tj
         JOIN team_conversations tc ON tc.team_id = tj.team_id
         WHERE tj.session_id = ?
         LIMIT 1`,
      )
      .get(sessionId) as { team_conversation_id?: unknown; title?: unknown } | undefined;
    if (teamRow?.team_conversation_id) {
      return {
        conversation_id: null,
        conversation_title: teamRow.title ? String(teamRow.title) : null,
        team_conversation_id: String(teamRow.team_conversation_id),
        turn_kind: null,
        sidecar_label: null,
      };
    }
  }

  const mappedConvId = backend.sessions.conversationForSession?.(sessionId) ?? null;
  if (mappedConvId) {
    const row = backend.db
      .prepare('SELECT title, sidecar_of FROM conversations WHERE id=?')
      .get(mappedConvId) as { title?: unknown; sidecar_of?: unknown } | undefined;
    const effectiveId = row?.sidecar_of ? String(row.sidecar_of) : mappedConvId;
    const effectiveTitle =
      row?.sidecar_of
        ? ((backend.db.prepare('SELECT title FROM conversations WHERE id=?').get(effectiveId) as { title?: unknown } | undefined)?.title as string | undefined) ?? null
        : row?.title
          ? String(row.title)
          : null;
    return {
      conversation_id: effectiveId,
      conversation_title: effectiveTitle ? String(effectiveTitle) : null,
      team_conversation_id: null,
      turn_kind: null,
      sidecar_label: null,
    };
  }

  return {
    conversation_id: null,
    conversation_title: null,
    team_conversation_id: null,
    turn_kind: null,
    sidecar_label: null,
  };
}

function parseTaskTimestamp(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Fast, read-only snapshot of every live background activity across Crossnode
 * (commands, dev services, model turns, compactions, native subagents, Swarm members,
 * Swarm schedules/timers, managed browsers & interactive sign-ins, and connection/setup jobs).
 * Never acquires write locks or mutates SQLite state.
 */
export function listBackgroundTasks(
  backend: Backend,
  input: { project_id?: string } = {},
): BackgroundTasksListResult {
  const filterProjectId = input.project_id;
  if (filterProjectId) {
    try {
      backend.project(filterProjectId);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }

  const projectNames = new Map<string, string>();
  for (const row of backend.db
    .prepare('SELECT id, name FROM projects WHERE id NOT IN (SELECT project_id FROM project_removals)')
    .all() as Array<{ id: unknown; name: unknown }>) {
    projectNames.set(String(row.id), String(row.name));
  }

  const includeProject = (projectId: string): boolean => {
    if (filterProjectId && projectId !== filterProjectId) return false;
    return projectNames.has(projectId);
  };

  const multiProject = !filterProjectId && projectNames.size > 1;
  const withProjectPrefix = (projectId: string | null, subtitle: string | null): string | null => {
    const pName = projectId ? projectNames.get(projectId) ?? null : null;
    if (!multiProject || !pName) return subtitle;
    return subtitle ? `${pName} · ${subtitle}` : pName;
  };

  const tasks: BackgroundTaskItem[] = [];
  const claimedSessionIds = new Set<string>();
  const seenSessionIds = new Set<string>();

  // 1. Active Swarm members (`swarm_member`) — collected first to deduplicate underlying `sessions.live` turns.
  if (hasTable(backend, 'swarms') && hasTable(backend, 'swarm_members')) {
    const swarmRows = (filterProjectId
      ? backend.db
          .prepare(
            `SELECT s.id AS swarm_id, s.project_id, s.host_conversation_id, s.title AS swarm_title,
                    m.name AS member_name, m.role, m.provider, m.model, m.active_session_id,
                    m.member_state, m.runtime_state, m.updated_at
             FROM swarm_members m
             JOIN swarms s ON s.id = m.swarm_id
             WHERE s.project_id = ?
               AND s.status IN ('active', 'paused', 'needs_attention')
               AND (m.member_state IN ('working', 'killing') OR m.runtime_state = 'reconnecting')`,
          )
          .all(filterProjectId)
      : backend.db
          .prepare(
            `SELECT s.id AS swarm_id, s.project_id, s.host_conversation_id, s.title AS swarm_title,
                    m.name AS member_name, m.role, m.provider, m.model, m.active_session_id,
                    m.member_state, m.runtime_state, m.updated_at
             FROM swarm_members m
             JOIN swarms s ON s.id = m.swarm_id
             WHERE s.status IN ('active', 'paused', 'needs_attention')
               AND (m.member_state IN ('working', 'killing') OR m.runtime_state = 'reconnecting')`,
          )
          .all()) as Array<Record<string, unknown>>;

    for (const row of swarmRows) {
      const projectId = String(row.project_id);
      if (!includeProject(projectId)) continue;
      const swarmId = String(row.swarm_id);
      const memberName = String(row.member_name);
      const hostConvId = String(row.host_conversation_id);
      const activeSessionId = row.active_session_id ? String(row.active_session_id) : null;
      if (activeSessionId) claimedSessionIds.add(activeSessionId);

      const live = activeSessionId ? backend.sessions.live.get(activeSessionId) : undefined;
      let startedAt = row.updated_at ? String(row.updated_at) : null;
      if (activeSessionId) {
        const sessRow = backend.db
          .prepare('SELECT created_at FROM agent_sessions WHERE id=?')
          .get(activeSessionId) as { created_at?: unknown } | undefined;
        if (sessRow?.created_at) startedAt = String(sessRow.created_at);
      }
      const hostConvRow = backend.db
        .prepare('SELECT title FROM conversations WHERE id=?')
        .get(hostConvId) as { title?: unknown } | undefined;
      const hostConvTitle = hostConvRow?.title ? String(hostConvRow.title).trim() : '';
      const swarmTitle = row.swarm_title ? String(row.swarm_title).trim() : '';
      const contextLabel = swarmTitle || hostConvTitle;

      const memberState = String(row.member_state);
      const runtimeState = String(row.runtime_state);
      let status: BackgroundTaskStatus = 'running';
      if (memberState === 'killing' || live?.cancelled) status = 'cancelling';
      else if (runtimeState === 'reconnecting') status = 'reconnecting';
      else if (live?.waiting_for_approval || live?.waiting_for_input) status = 'waiting';

      const provider = String(row.provider);
      const model = row.model ? String(row.model) : null;
      const roleText = row.role === 'coordinator' ? 'Coordinator' : 'Worker';
      const detailParts = [providerLabel(provider), ...(model ? [model] : []), roleText];

      tasks.push({
        id: `swarm_member:${swarmId}:${memberName}`,
        kind: 'swarm_member',
        status,
        title: contextLabel ? `@${memberName} · ${summarizeOneLine(contextLabel, 48)}` : `@${memberName}`,
        subtitle: withProjectPrefix(projectId, detailParts.join(' · ')),
        project_id: projectId,
        project_name: projectNames.get(projectId) ?? null,
        started_at: startedAt,
        provider,
        model,
        conversation_id: hostConvId,
        conversation_title: hostConvTitle || null,
        session_id: activeSessionId,
        swarm_id: swarmId,
        member_name: memberName,
        can_stop: status !== 'cancelling',
        navigation: {
          kind: 'swarm',
          project_id: projectId,
          conversation_id: hostConvId,
          swarm_id: swarmId,
          member_name: memberName,
        },
      });
    }
  }

  // 2. Services & Commands (`service` / `command`) across open hosts + live user terminals.
  for (const [projectId, host] of backend.hosts.entries()) {
    if (host.closed || !includeProject(projectId)) continue;
    const serviceOperationIds = new Set<string>();

    for (const svc of backend.services.list(host)) {
      const opId = svc.operation?.id ?? null;
      const managerRunning = opId ? Boolean(backend.services.managers.get(projectId)?.running.has(opId)) : false;
      const isRunning = svc.operation?.status === 'running' || managerRunning;
      if (!isRunning) continue;
      if (opId) serviceOperationIds.add(opId);
      const profile = host.config.command_profiles.find((cp) => cp.id === svc.profile_id);
      const cmdSummary = profile
        ? formatCommandSummary({ executable: profile.executable, args: profile.args }, svc.profile_id)
        : svc.profile_id;
      tasks.push({
        id: `service:${projectId}:${svc.id}`,
        kind: 'service',
        status: 'running',
        title: `${svc.id} · ${svc.url}`,
        subtitle: withProjectPrefix(projectId, cmdSummary),
        project_id: projectId,
        project_name: projectNames.get(projectId) ?? null,
        started_at: svc.operation?.created_at ?? null,
        service: {
          service_id: svc.id,
          url: svc.url,
          profile_id: svc.profile_id,
        },
        can_stop: true,
        navigation: {
          kind: 'services',
          project_id: projectId,
          service_id: svc.id,
        },
      });
    }

    const opRows = host.store.db
      .prepare(
        `SELECT o.id, o.grant_id, o.tool, o.status, o.created_at, r.payload_json
         FROM operations o
         LEFT JOIN operation_requests r ON r.operation_id = o.id
         WHERE o.tool IN ('commands_exec', 'commands_start')
           AND o.status IN ('accepted', 'running')
         ORDER BY o.created_at DESC`,
      )
      .all() as Array<{
      id: unknown;
      grant_id: unknown;
      tool: unknown;
      status: unknown;
      created_at: unknown;
      payload_json?: unknown;
    }>;

    const seenOpIds = new Set<string>();
    for (const row of opRows) {
      const opId = String(row.id);
      if (serviceOperationIds.has(opId)) continue;
      seenOpIds.add(opId);
      let payload: Record<string, unknown> | null = null;
      if (row.payload_json) {
        try {
          payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        } catch {
          payload = null;
        }
      }
      const grantId = String(row.grant_id);
      const grant = host.config.grants.find((g) => g.id === grantId);
      const sessionId = grant?.session_id ?? null;
      const binding = sessionId ? resolveSessionBinding(backend, sessionId) : null;
      const liveOwned = host.commands.running.has(opId);
      const cmdTitle = formatCommandSummary(payload, String(row.tool));
      const subParts: string[] = [];
      if (binding?.conversation_title) subParts.push(summarizeOneLine(binding.conversation_title, 32));
      else if (typeof payload?.cwd === 'string' && payload.cwd.trim()) subParts.push(path.basename(payload.cwd));

      tasks.push({
        id: `command:${projectId}:${opId}`,
        kind: 'command',
        status: String(row.status) === 'accepted' ? 'waiting' : 'running',
        title: cmdTitle,
        subtitle: withProjectPrefix(projectId, subParts.join(' · ') || null),
        project_id: projectId,
        project_name: projectNames.get(projectId) ?? null,
        started_at: String(row.created_at),
        conversation_id: binding?.conversation_id ?? null,
        conversation_title: binding?.conversation_title ?? null,
        session_id: sessionId,
        can_stop: liveOwned,
        navigation: binding?.conversation_id
          ? {
              kind: 'conversation',
              project_id: projectId,
              conversation_id: binding.conversation_id,
            }
          : binding?.team_conversation_id
            ? {
                kind: 'team_conversation',
                project_id: projectId,
                team_conversation_id: binding.team_conversation_id,
              }
            : {
                kind: 'services',
                project_id: projectId,
              },
      });
    }

    // Include any in-memory running command handle not yet matched above.
    for (const opId of host.commands.running.keys()) {
      if (serviceOperationIds.has(opId) || seenOpIds.has(opId)) continue;
      let opCreatedAt: string | null = null;
      let payload: Record<string, unknown> | null = null;
      try {
        const op = host.store.localGet(opId);
        opCreatedAt = op.created_at;
        payload = host.store.operationRequest(opId) as Record<string, unknown>;
      } catch {
        /* Fallback when operation metadata is synthetic */
      }
      tasks.push({
        id: `command:${projectId}:${opId}`,
        kind: 'command',
        status: 'running',
        title: formatCommandSummary(payload, opId),
        subtitle: withProjectPrefix(projectId, null),
        project_id: projectId,
        project_name: projectNames.get(projectId) ?? null,
        started_at: opCreatedAt,
        can_stop: true,
        navigation: { kind: 'services', project_id: projectId },
      });
    }
  }

  for (const term of backend.terminals.listActive(filterProjectId)) {
    if (!includeProject(term.project_id)) continue;
    const convId = term.target.kind === 'conversation' ? term.target.id : null;
    const teamConvId = term.target.kind === 'team_conversation' ? term.target.id : null;
    const shellLabel = term.shell && term.shell !== 'default' ? path.basename(term.shell) : 'shell';
    tasks.push({
      id: `terminal:${term.project_id}:${term.id}`,
      kind: 'command',
      status: 'running',
      title: `${term.name} · ${shellLabel}`,
      subtitle: withProjectPrefix(term.project_id, term.cwd ? path.basename(term.cwd) || term.cwd : null),
      project_id: term.project_id,
      project_name: projectNames.get(term.project_id) ?? null,
      started_at: term.created_at,
      conversation_id: convId,
      can_stop: true,
      navigation: {
        kind: 'terminal',
        project_id: term.project_id,
        conversation_id: convId,
        team_conversation_id: teamConvId,
        terminal_id: term.id,
      },
    });
  }

  // 3. Live model turns & compactions (`model_turn` / `compact`) + pending remote durable turns/compacts.
  for (const [sessionId, live] of backend.sessions.live.entries()) {
    seenSessionIds.add(sessionId);
    if (claimedSessionIds.has(sessionId)) continue;
    const row = backend.db
      .prepare(
        'SELECT project_id, provider, request_json, status, created_at FROM agent_sessions WHERE id=?',
      )
      .get(sessionId) as
      | {
          project_id?: unknown;
          provider?: unknown;
          request_json?: unknown;
          status?: unknown;
          created_at?: unknown;
        }
      | undefined;
    const projectId = row?.project_id ? String(row.project_id) : live.host?.config?.workspace?.id ?? '';
    if (!projectId || !includeProject(projectId)) continue;

    let req: { control?: unknown; model?: unknown; prompt?: unknown; runtime_options?: { model?: unknown } } | null =
      null;
    if (row?.request_json) {
      try {
        req = JSON.parse(String(row.request_json));
      } catch {
        req = null;
      }
    }
    const provider = row?.provider ? String(row.provider) : null;
    const model =
      typeof req?.runtime_options?.model === 'string'
        ? req.runtime_options.model
        : typeof req?.model === 'string'
          ? req.model
          : null;
    const binding = resolveSessionBinding(backend, sessionId);
    const isCompact =
      req?.control === 'compact' ||
      binding.turn_kind === 'compact' ||
      Boolean(backend.sessions.conversationRuntimes.isDurableCompact?.(sessionId));

    const rowStatus = row?.status ? String(row.status) : live.status;
    const schedulerState = backend.sessions.scheduler.session(sessionId)?.state;
    let status: BackgroundTaskStatus = 'running';
    if (live.cancelled || rowStatus === 'cancelling') status = 'cancelling';
    else if (live.durableCompactDisconnected) status = 'reconnecting';
    else if (
      live.waiting_for_approval ||
      live.waiting_for_input ||
      (rowStatus === 'accepted' && schedulerState === 'queued')
    ) {
      status = 'waiting';
    }

    const baseTitle =
      binding.conversation_title?.trim() ||
      (typeof req?.prompt === 'string' ? summarizeOneLine(req.prompt, 52) : '') ||
      (isCompact ? '上下文压缩' : `${providerLabel(provider)} 会话`);
    const title = binding.sidecar_label
      ? `${binding.sidecar_label} · ${summarizeOneLine(baseTitle, 44)}`
      : isCompact
        ? `压缩上下文 · ${summarizeOneLine(baseTitle, 46)}`
        : summarizeOneLine(baseTitle, 64);

    const subtitleParts = [providerLabel(provider), ...(model ? [model] : [])];

    tasks.push({
      id: `session:${projectId}:${sessionId}`,
      kind: isCompact ? 'compact' : 'model_turn',
      status,
      title,
      subtitle: withProjectPrefix(projectId, subtitleParts.join(' · ')),
      project_id: projectId,
      project_name: projectNames.get(projectId) ?? null,
      started_at: row?.created_at ? String(row.created_at) : live.last_activity_at ?? null,
      provider,
      model,
      conversation_id: binding.conversation_id,
      conversation_title: binding.conversation_title,
      session_id: sessionId,
      can_stop: status !== 'cancelling',
      navigation: binding.conversation_id
        ? {
            kind: 'conversation',
            project_id: projectId,
            conversation_id: binding.conversation_id,
          }
        : binding.team_conversation_id
          ? {
              kind: 'team_conversation',
              project_id: projectId,
              team_conversation_id: binding.team_conversation_id,
            }
          : null,
    });
  }

  if (hasTable(backend, 'session_durable_turns')) {
    const durableRows = backend.db
      .prepare(
        `SELECT d.session_id, d.state, d.detached_by_restart, d.record_json, d.updated_at,
                s.project_id, s.provider, s.request_json, s.created_at
         FROM session_durable_turns d
         LEFT JOIN agent_sessions s ON s.id = d.session_id
         WHERE d.state IN ('pending', 'cancel_requested')`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const row of durableRows) {
      const sessionId = String(row.session_id);
      if (seenSessionIds.has(sessionId) || claimedSessionIds.has(sessionId)) continue;
      seenSessionIds.add(sessionId);

      let durableRec: { project_id?: string; conversation_id?: string; created_at?: string } | null = null;
      if (row.record_json) {
        try {
          durableRec = JSON.parse(String(row.record_json));
        } catch {
          durableRec = null;
        }
      }
      const projectId = row.project_id
        ? String(row.project_id)
        : durableRec?.project_id
          ? String(durableRec.project_id)
          : '';
      if (!projectId || !includeProject(projectId)) continue;

      let req: { control?: unknown; model?: unknown; runtime_options?: { model?: unknown } } | null = null;
      if (row.request_json) {
        try {
          req = JSON.parse(String(row.request_json));
        } catch {
          req = null;
        }
      }
      const provider = row.provider ? String(row.provider) : null;
      const model =
        typeof req?.runtime_options?.model === 'string'
          ? req.runtime_options.model
          : typeof req?.model === 'string'
            ? req.model
            : null;
      const binding = resolveSessionBinding(backend, sessionId);
      const convId = binding.conversation_id ?? durableRec?.conversation_id ?? null;
      const isCompact = req?.control === 'compact' || binding.turn_kind === 'compact';
      const stateStr = String(row.state);
      const status: BackgroundTaskStatus =
        stateStr === 'cancel_requested'
          ? 'cancelling'
          : Number(row.detached_by_restart ?? 0) !== 0
            ? 'reconnecting'
            : 'reconnecting';

      const baseTitle =
        binding.conversation_title?.trim() || `${providerLabel(provider)} 远端持久回合`;

      tasks.push({
        id: `session:${projectId}:${sessionId}`,
        kind: isCompact ? 'compact' : 'model_turn',
        status,
        title: summarizeOneLine(baseTitle, 64),
        subtitle: withProjectPrefix(
          projectId,
          [providerLabel(provider), ...(model ? [model] : [])].join(' · '),
        ),
        project_id: projectId,
        project_name: projectNames.get(projectId) ?? null,
        started_at: row.created_at
          ? String(row.created_at)
          : durableRec?.created_at ?? (row.updated_at ? String(row.updated_at) : null),
        provider,
        model,
        conversation_id: convId,
        conversation_title: binding.conversation_title,
        session_id: sessionId,
        can_stop: stateStr !== 'cancel_requested',
        navigation: convId
          ? { kind: 'conversation', project_id: projectId, conversation_id: convId }
          : null,
      });
    }
  }

  if (hasTable(backend, 'session_compact_jobs')) {
    const compactRows = backend.db
      .prepare(
        `SELECT c.session_id, c.created_at, s.project_id, s.provider
         FROM session_compact_jobs c
         LEFT JOIN agent_sessions s ON s.id = c.session_id
         WHERE c.state = 'pending'`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const row of compactRows) {
      const sessionId = String(row.session_id);
      if (seenSessionIds.has(sessionId) || claimedSessionIds.has(sessionId)) continue;
      seenSessionIds.add(sessionId);
      const projectId = row.project_id ? String(row.project_id) : '';
      if (!projectId || !includeProject(projectId)) continue;
      const provider = row.provider ? String(row.provider) : null;
      const binding = resolveSessionBinding(backend, sessionId);
      tasks.push({
        id: `session:${projectId}:${sessionId}`,
        kind: 'compact',
        status: 'reconnecting',
        title: `压缩上下文 · ${summarizeOneLine(binding.conversation_title || providerLabel(provider), 46)}`,
        subtitle: withProjectPrefix(projectId, providerLabel(provider)),
        project_id: projectId,
        project_name: projectNames.get(projectId) ?? null,
        started_at: row.created_at ? String(row.created_at) : null,
        provider,
        conversation_id: binding.conversation_id,
        conversation_title: binding.conversation_title,
        session_id: sessionId,
        can_stop: true,
        navigation: binding.conversation_id
          ? { kind: 'conversation', project_id: projectId, conversation_id: binding.conversation_id }
          : null,
      });
    }
  }

  // 4. Native subagents (`subagent`) across open projects.
  if (hasTable(backend, 'native_subagents')) {
    const targetProjectIds = filterProjectId ? [filterProjectId] : [...projectNames.keys()];
    for (const projectId of targetProjectIds) {
      if (!includeProject(projectId)) continue;
      for (const rec of backend.subagents.list({ project_id: projectId })) {
        if (subagentTerminal(rec.status)) continue;
        let status: BackgroundTaskStatus = 'running';
        if (rec.observation_state === 'reconnecting' || rec.observation_state === 'disconnected') {
          status = 'reconnecting';
        } else if (rec.stop_state?.status === 'accepted') {
          status = 'cancelling';
        } else if (rec.status === 'waiting_approval' || rec.status === 'waiting_input') {
          status = 'waiting';
        }
        const subParts = [providerLabel(rec.provider)];
        if (rec.model) subParts.push(rec.model);
        if (rec.activity?.trim()) subParts.push(summarizeOneLine(rec.activity, 28));

        tasks.push({
          id: `subagent:${projectId}:${rec.id}`,
          kind: 'subagent',
          status,
          title: summarizeOneLine(rec.title, 64),
          subtitle: withProjectPrefix(projectId, subParts.join(' · ')),
          project_id: projectId,
          project_name: projectNames.get(projectId) ?? null,
          started_at: rec.started_at,
          provider: rec.provider,
          model: rec.model,
          conversation_id: rec.conversation_id,
          session_id: rec.session_id,
          can_stop: Boolean(rec.can_stop) && status !== 'cancelling',
          navigation: rec.conversation_id
            ? {
                kind: 'conversation',
                project_id: projectId,
                conversation_id: rec.conversation_id,
                subagent_id: rec.id,
              }
            : rec.team_id
              ? {
                  kind: 'team_conversation',
                  project_id: projectId,
                  team_conversation_id: rec.team_id,
                  subagent_id: rec.id,
                }
              : null,
        });
      }
    }
  }

  // 5. Swarm schedules / timers (`schedule`) across open swarms.
  if (hasTable(backend, 'swarm_schedules') && hasTable(backend, 'swarms')) {
    const scheduleRows = (filterProjectId
      ? backend.db
          .prepare(
            `SELECT sch.*, s.project_id, s.host_conversation_id, s.title AS swarm_title
             FROM swarm_schedules sch
             JOIN swarms s ON s.id = sch.swarm_id
             WHERE s.project_id = ?
               AND s.status IN ('active', 'paused', 'needs_attention')
               AND sch.status IN ('active', 'paused')
             ORDER BY sch.next_run_at ASC, sch.rowid ASC`,
          )
          .all(filterProjectId)
      : backend.db
          .prepare(
            `SELECT sch.*, s.project_id, s.host_conversation_id, s.title AS swarm_title
             FROM swarm_schedules sch
             JOIN swarms s ON s.id = sch.swarm_id
             WHERE s.status IN ('active', 'paused', 'needs_attention')
               AND sch.status IN ('active', 'paused')
             ORDER BY sch.next_run_at ASC, sch.rowid ASC`,
          )
          .all()) as Array<Record<string, unknown>>;

    for (const row of scheduleRows) {
      const projectId = String(row.project_id);
      if (!includeProject(projectId)) continue;
      const swarmId = String(row.swarm_id);
      const scheduleId = String(row.id);
      const hostConvId = String(row.host_conversation_id);
      const targetName = String(row.target_name);
      const trigger = String(row.trigger) as 'delay' | 'interval' | 'cron';
      const delaySec = row.delay_seconds == null ? null : Number(row.delay_seconds);
      const intervalSec = row.interval_seconds == null ? null : Number(row.interval_seconds);
      const cron = row.cron == null ? null : String(row.cron);
      const runCount = Number(row.run_count ?? 0);
      const maxRuns = Number(row.max_runs ?? 1);
      const isDaemon = Number(row.is_daemon ?? 0) !== 0;
      const rule = formatScheduleRule(trigger, delaySec, intervalSec, cron);
      const label =
        (row.name ? String(row.name).trim() : '') || summarizeOneLine(String(row.prompt ?? ''), 44) || scheduleId;
      const runSummary = isDaemon ? 'daemon' : `${runCount}/${maxRuns}`;

      tasks.push({
        id: `schedule:${swarmId}:${scheduleId}`,
        kind: 'schedule',
        status: String(row.status) === 'paused' ? 'paused' : 'scheduled',
        title: `${label} → @${targetName}`,
        subtitle: withProjectPrefix(projectId, `${rule} · ${runSummary}`),
        project_id: projectId,
        project_name: projectNames.get(projectId) ?? null,
        started_at: String(row.created_at),
        next_run_at: row.next_run_at ? String(row.next_run_at) : null,
        conversation_id: hostConvId,
        swarm_id: swarmId,
        member_name: targetName,
        schedule: {
          trigger,
          rule,
          target_name: targetName,
          run_count: runCount,
          max_runs: maxRuns,
          is_daemon: isDaemon,
        },
        can_pause: true,
        can_stop: true,
        navigation: {
          kind: 'swarm',
          project_id: projectId,
          conversation_id: hostConvId,
          swarm_id: swarmId,
          member_name: targetName,
        },
      });
    }
  }

  // 6. Managed browser tabs & interactive visible sign-in windows (`browser`).
  const claimedBrowserIds = new Set<string>();
  const hasBrowserTabsTable = hasTable(backend, 'task_browser_tabs');
  const resolveBrowserTarget = (projectId: string, browserId: string) => {
    if (!hasBrowserTabsTable) return { conversation_id: null, team_conversation_id: null };
    const binding = backend.db
      .prepare('SELECT kind, target_id FROM task_browser_tabs WHERE project_id=? AND browser_id=?')
      .get(projectId, browserId) as { kind?: unknown; target_id?: unknown } | undefined;
    if (!binding?.kind || !binding?.target_id) return { conversation_id: null, team_conversation_id: null };
    const kind = String(binding.kind);
    const targetId = String(binding.target_id);
    return {
      conversation_id: kind === 'conversation' ? targetId : null,
      team_conversation_id: kind === 'team_conversation' ? targetId : null,
    };
  };

  for (const login of backend.browsers.activeInteractiveLogins()) {
    if (!includeProject(login.project_id)) continue;
    claimedBrowserIds.add(login.owner_browser_id);
    const hostname = extractHostname(login.url);
    const target = resolveBrowserTarget(login.project_id, login.owner_browser_id);
    const instanceRow = hasTable(backend, 'browser_instances')
      ? (backend.db
          .prepare('SELECT created_at FROM browser_instances WHERE id=?')
          .get(login.owner_browser_id) as { created_at?: unknown } | undefined)
      : undefined;

    tasks.push({
      id: `browser:${login.project_id}:${login.owner_browser_id}`,
      kind: 'browser',
      status: 'waiting',
      title: summarizeOneLine(login.title || hostname || '交互式登录窗口', 60),
      subtitle: withProjectPrefix(login.project_id, hostname ? `登录中 · ${hostname}` : '等待人工完成登录'),
      project_id: login.project_id,
      project_name: projectNames.get(login.project_id) ?? null,
      started_at: instanceRow?.created_at ? String(instanceRow.created_at) : null,
      conversation_id: target.conversation_id,
      browser: {
        browser_id: login.owner_browser_id,
        url: login.url,
        hostname,
        interactive_login: true,
      },
      can_stop: true,
      navigation: {
        kind: 'browser',
        project_id: login.project_id,
        conversation_id: target.conversation_id,
        team_conversation_id: target.team_conversation_id,
        browser_id: login.owner_browser_id,
      },
    });
  }

  for (const [browserId, surface] of backend.browsers.live.entries()) {
    if (claimedBrowserIds.has(browserId)) continue;
    const projectId = surface.project_id;
    if (!includeProject(projectId)) continue;
    claimedBrowserIds.add(browserId);

    const state = surface.interaction.state();
    const url = state.display_url || state.url || surface.origin;
    const hostname = extractHostname(url);
    const target = resolveBrowserTarget(projectId, browserId);
    const instanceRow = hasTable(backend, 'browser_instances')
      ? (backend.db
          .prepare('SELECT created_at FROM browser_instances WHERE id=?')
          .get(browserId) as { created_at?: unknown } | undefined)
      : undefined;

    const attentionReason: string | undefined = typeof state.attention?.reason === 'string' ? state.attention.reason : undefined;
    const needsHuman =
      Boolean(attentionReason) &&
      (attentionReason === 'human_attention_required' ||
        attentionReason === 'login_required' ||
        attentionReason === 'captcha_detected' ||
        attentionReason === 'send_confirmation_required' ||
        Boolean((state.attention as { confirmation_id?: unknown } | undefined)?.confirmation_id));

    const status: BackgroundTaskStatus = needsHuman ? 'waiting' : 'running';
    const rawTitle = state.title?.trim() || hostname || browserId;

    tasks.push({
      id: `browser:${projectId}:${browserId}`,
      kind: 'browser',
      status,
      title: summarizeOneLine(rawTitle, 60),
      subtitle: withProjectPrefix(projectId, hostname || (surface.navigation_mode === 'service' ? '本地预览' : '网页')),
      project_id: projectId,
      project_name: projectNames.get(projectId) ?? null,
      started_at: instanceRow?.created_at ? String(instanceRow.created_at) : null,
      conversation_id: target.conversation_id,
      browser: {
        browser_id: browserId,
        url,
        hostname,
      },
      can_stop: true,
      navigation: {
        kind: 'browser',
        project_id: projectId,
        conversation_id: target.conversation_id,
        team_conversation_id: target.team_conversation_id,
        browser_id: browserId,
      },
    });
  }

  for (const creating of backend.browsers.activeCreations()) {
    if (claimedBrowserIds.has(creating.browser_id) || !includeProject(creating.project_id)) continue;
    const target = resolveBrowserTarget(creating.project_id, creating.browser_id);
    tasks.push({
      id: `browser:${creating.project_id}:${creating.browser_id}`,
      kind: 'browser',
      status: 'running',
      title: '正在启动浏览器页面…',
      subtitle: withProjectPrefix(creating.project_id, creating.browser_id),
      project_id: creating.project_id,
      project_name: projectNames.get(creating.project_id) ?? null,
      started_at: null,
      conversation_id: target.conversation_id,
      can_stop: true,
      navigation: {
        kind: 'browser',
        project_id: creating.project_id,
        conversation_id: target.conversation_id,
        team_conversation_id: target.team_conversation_id,
        browser_id: creating.browser_id,
      },
    });
  }

  // 7. Connection probes, node onboarding, discovery, skill installs & CLI sign-ins (`connection` / `workflow`).
  if (!filterProjectId) {
    for (const test of backend.agentTests.listActive()) {
      tasks.push({
        id: `agent_test:${test.id}`,
        kind: 'connection',
        status: test.state === 'cancelling' ? 'cancelling' : 'running',
        title: `${providerLabel(test.provider)} 连接测试`,
        subtitle: `${test.node_id} · ${test.mode === 'inference' ? '模型推理验证' : '配置探测'}`,
        project_id: null,
        project_name: null,
        started_at: test.created_at,
        provider: test.provider,
        model: test.model,
        can_stop: test.state !== 'cancelling',
        navigation: { kind: 'agents' },
      });
    }

    for (const onboarding of backend.nodeOnboarding.listActive()) {
      const waitingUser = onboarding.state === 'choosing_user' || onboarding.state === 'needs_setup';
      tasks.push({
        id: `onboarding:${onboarding.id}`,
        kind: 'connection',
        status: waitingUser ? 'waiting' : 'running',
        title: `节点接入 · ${onboarding.name || onboarding.host}`,
        subtitle: `${onboarding.username}@${onboarding.host}:${onboarding.port}`,
        project_id: null,
        project_name: null,
        started_at: onboarding.created_at,
        can_stop: true,
        navigation: { kind: 'nodes' },
      });
    }

    for (const scan of backend.agentDiscovery.listActive()) {
      tasks.push({
        id: `discovery:${scan.scan_id}`,
        kind: 'connection',
        status: 'running',
        title: `扫描节点 Agent · ${scan.node_id}`,
        subtitle: scan.node_id,
        project_id: null,
        project_name: null,
        started_at: scan.updated_at,
        can_stop: true,
        navigation: { kind: 'agents' },
      });
    }

    for (const login of backend.antigravityLogins.listActive()) {
      tasks.push({
        id: `antigravity_login:${login.id}`,
        kind: 'connection',
        status: login.state === 'awaiting_code' ? 'waiting' : 'running',
        title: 'Antigravity CLI 登录认证',
        subtitle: login.state === 'awaiting_code' ? '等待输入授权码' : '正在验证登录',
        project_id: null,
        project_name: null,
        started_at: login.started_at,
        provider: 'antigravity',
        can_stop: true,
        navigation: { kind: 'agents' },
      });
    }
  }

  for (const job of backend.skillInstalls.listActive()) {
    const jobProjectId = job.scope?.type === 'project' ? job.scope.target_id : null;
    if (filterProjectId && jobProjectId !== filterProjectId) continue;
    tasks.push({
      id: `skill_install:${job.id}`,
      kind: 'workflow',
      status: job.state === 'authentication_required' ? 'waiting' : 'running',
      title: `安装技能 · ${summarizeOneLine(job.name || job.source, 46)}`,
      subtitle: withProjectPrefix(
        jobProjectId,
        job.state === 'authentication_required' ? '等待浏览器授权' : '下载与安装中',
      ),
      project_id: jobProjectId,
      project_name: jobProjectId ? (projectNames.get(jobProjectId) ?? null) : null,
      started_at: job.created_at,
      can_stop: true,
      navigation: {
        kind: 'extensions',
        project_id: jobProjectId,
      },
    });
  }

  // Sort: live tasks (`running` / `cancelling` / `reconnecting` / `waiting`) first (newest `started_at` first),
  // then `scheduled` / `paused` timers (soonest `next_run_at` first).
  tasks.sort((a, b) => {
    const aScheduled = a.status === 'scheduled' || a.status === 'paused';
    const bScheduled = b.status === 'scheduled' || b.status === 'paused';
    if (aScheduled !== bScheduled) return aScheduled ? 1 : -1;
    if (!aScheduled) {
      const diff = parseTaskTimestamp(b.started_at) - parseTaskTimestamp(a.started_at);
      if (diff !== 0) return diff;
      return a.id.localeCompare(b.id);
    }
    if (a.status !== b.status) return a.status === 'scheduled' ? -1 : 1;
    const aDue = a.next_run_at ? Date.parse(a.next_run_at) : Number.MAX_SAFE_INTEGER;
    const bDue = b.next_run_at ? Date.parse(b.next_run_at) : Number.MAX_SAFE_INTEGER;
    const safeADue = Number.isFinite(aDue) ? aDue : Number.MAX_SAFE_INTEGER;
    const safeBDue = Number.isFinite(bDue) ? bDue : Number.MAX_SAFE_INTEGER;
    if (safeADue !== safeBDue) return safeADue - safeBDue;
    return a.id.localeCompare(b.id);
  });

  return {
    tasks,
    generated_at: new Date().toISOString(),
  };
}

/**
 * Safe unified stop / pause / resume dispatcher delegating strictly to existing
 * Owner cancellation and schedule management procedures.
 */
export async function stopBackgroundTask(
  backend: Backend,
  input: { task_id: string; action?: BackgroundTaskAction; project_id?: string },
  requestId?: string,
): Promise<BackgroundTaskStopResult> {
  const action: BackgroundTaskAction = input.action ?? 'stop';
  const parts = input.task_id.split(':');
  const prefix = parts[0];
  const makeKey = (tag: string) =>
    requestId
      ? `${tag}_${createHash('sha256').update(requestId).digest('hex').slice(0, 24)}`
      : `${tag}_${randomBytes(10).toString('hex')}`;

  if (action !== 'stop' && prefix !== 'schedule') {
    const err = fail('INVALID_REQUEST', 'Only scheduled background tasks support pause or resume.');
    throw err;
  }

  switch (prefix) {
    case 'service': {
      const [, projectId, serviceId] = parts;
      if (!projectId || !serviceId || (input.project_id && input.project_id !== projectId)) {
        markRequestRejected(new Error('Invalid service task ID'));
        fail('INVALID_REQUEST', 'Invalid service background task identifier.');
      }
      const host = backend.requireOpen(projectId);
      await backend.services.stop(host, serviceId);
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'command': {
      const [, projectId, operationId] = parts;
      if (!projectId || !operationId || (input.project_id && input.project_id !== projectId)) {
        fail('INVALID_REQUEST', 'Invalid command background task identifier.');
      }
      const host = backend.requireOpen(projectId);
      if (host.commands.running.has(operationId)) {
        await host.commands.cancel(operationId);
      } else if (backend.services.managers.get(projectId)?.running.has(operationId)) {
        await backend.services.managers.get(projectId)!.cancel(operationId);
      }
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'terminal': {
      const [, projectId, terminalId] = parts;
      if (!projectId || !terminalId || (input.project_id && input.project_id !== projectId)) {
        fail('INVALID_REQUEST', 'Invalid terminal background task identifier.');
      }
      backend.requireOpen(projectId);
      const activeTerm = backend.terminals.listActive(projectId).find((t) => t.id === terminalId);
      if (activeTerm) {
        await backend.terminals.close({
          project_id: projectId,
          target: activeTerm.target,
          terminal_id: terminalId,
        });
        await backend.terminalPreviews.closeTerminal(terminalId);
      }
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'session': {
      const [, projectId, sessionId] = parts;
      if (!projectId || !sessionId || (input.project_id && input.project_id !== projectId)) {
        fail('INVALID_REQUEST', 'Invalid session background task identifier.');
      }
      const turnRow = backend.db
        .prepare(
          `SELECT t.conversation_id, c.sidecar_of
           FROM conversation_turns t
           LEFT JOIN conversations c ON c.id = t.conversation_id
           WHERE t.id = ?`,
        )
        .get(sessionId) as
        | { conversation_id?: unknown; sidecar_of?: unknown }
        | undefined;
      let activeConvId: string | null = null;
      if (turnRow?.conversation_id && !turnRow.sidecar_of) {
        try {
          const conv = backend.conversations.get(String(turnRow.conversation_id));
          if (conv.active_session_id === sessionId) activeConvId = conv.id;
        } catch {
          activeConvId = null;
        }
      }
      if (activeConvId) {
        backend.conversationGoals.pauseForUser(activeConvId);
        await backend.conversations.cancel(activeConvId, { nativeInterrupt: true });
        backend.cancelUnpublishedSends(activeConvId);
      } else {
        await backend.sessions.cancel(sessionId, 'session_cancelled', { nativeInterrupt: true });
      }
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'swarm_member': {
      const [, swarmId, memberName] = parts;
      if (!swarmId || !memberName) {
        fail('INVALID_REQUEST', 'Invalid Swarm member background task identifier.');
      }
      await backend.swarmService.ownerInvoke('swarm.member_cancel', {
        swarm_id: swarmId,
        target_name: memberName,
        reason: 'Cancelled from Background Tasks.',
        idempotency_key: makeKey('bgtask_mc'),
      });
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'subagent': {
      const [, projectId, subagentId] = parts;
      if (!projectId || !subagentId || (input.project_id && input.project_id !== projectId)) {
        fail('INVALID_REQUEST', 'Invalid subagent background task identifier.');
      }
      backend.requireOpen(projectId);
      await backend.subagents.stop(
        { project_id: projectId, subagent_id: subagentId },
        makeKey('stop'),
      );
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'schedule': {
      const [, swarmId, scheduleId] = parts;
      if (!swarmId || !scheduleId) {
        fail('INVALID_REQUEST', 'Invalid schedule background task identifier.');
      }
      if (action === 'pause') {
        await backend.swarmService.ownerInvoke('swarm.schedule.pause', {
          swarm_id: swarmId,
          schedule_id: scheduleId,
          idempotency_key: makeKey('bgtask_sp'),
        });
        return { task_id: input.task_id, action, stopped: false };
      }
      if (action === 'resume') {
        await backend.swarmService.ownerInvoke('swarm.schedule.resume', {
          swarm_id: swarmId,
          schedule_id: scheduleId,
          idempotency_key: makeKey('bgtask_sr'),
        });
        return { task_id: input.task_id, action, stopped: false };
      }
      await backend.swarmService.ownerInvoke('swarm.schedule.cancel', {
        swarm_id: swarmId,
        schedule_id: scheduleId,
        idempotency_key: makeKey('bgtask_sc'),
      });
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'browser': {
      const [, projectId, browserId] = parts;
      if (!projectId || !browserId || (input.project_id && input.project_id !== projectId)) {
        fail('INVALID_REQUEST', 'Invalid browser background task identifier.');
      }
      const host = backend.requireOpen(projectId);
      const binding = hasTable(backend, 'task_browser_tabs')
        ? (backend.db
            .prepare('SELECT kind, target_id FROM task_browser_tabs WHERE project_id=? AND browser_id=?')
            .get(projectId, browserId) as { kind?: unknown; target_id?: unknown } | undefined)
        : undefined;
      if (binding?.kind && binding?.target_id) {
        await backend.taskBrowsers.close(
          host,
          { kind: String(binding.kind) as 'conversation' | 'team_conversation', id: String(binding.target_id) },
          browserId,
        );
      } else {
        await backend.browsers.close(host, browserId);
      }
      await backend.terminalPreviews.closeBrowser(projectId, browserId);
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'agent_test': {
      const [, testId] = parts;
      if (!testId) fail('INVALID_REQUEST', 'Invalid connection test identifier.');
      backend.agentTests.cancel(testId);
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'onboarding': {
      const [, onboardingId] = parts;
      if (!onboardingId) fail('INVALID_REQUEST', 'Invalid node onboarding identifier.');
      backend.nodeOnboarding.cancel(onboardingId);
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'discovery': {
      const [, scanId] = parts;
      if (!scanId) fail('INVALID_REQUEST', 'Invalid agent discovery identifier.');
      backend.agentDiscovery.cancel(scanId);
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'skill_install': {
      const [, installId] = parts;
      if (!installId) fail('INVALID_REQUEST', 'Invalid skill install identifier.');
      backend.skillInstalls.cancel(installId);
      return { task_id: input.task_id, action, stopped: true };
    }
    case 'antigravity_login': {
      const [, loginId] = parts;
      if (!loginId) fail('INVALID_REQUEST', 'Invalid Antigravity login identifier.');
      await backend.antigravityLogins.cancel(loginId);
      return { task_id: input.task_id, action, stopped: true };
    }
    default:
      fail('INVALID_REQUEST', `Unsupported background task type: ${prefix}`);
  }
}
