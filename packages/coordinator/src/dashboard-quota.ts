import { catalogProfileRuntimeFields } from '../../agent-host/src/runtime-settings.ts';
import * as fs from 'node:fs/promises';
import { createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { catalogProfileSchema, type CatalogProfile } from '../../agent-host/src/model-catalog.ts';
import { consumeProfileReset, readQuotaProfile } from '../../agent-host/src/quota-reader.ts';
import { minimaxPlan, minimaxPlanIdentity } from '../../agent-host/src/quota-minimax.ts';
import { minimaxDataDirectory } from '../../agent-host/src/minimax-account.ts';
import { zcodeV2Dir } from '../../agent-host/src/zcode-credentials.ts';
import { grokHomeDirectory } from '../../agent-host/src/grok-account.ts';
import { resolveAgentExecutable } from '../../agent-host/src/quota-executable.ts';
import { quotaReaderResultSchema, unavailableQuota, type QuotaReaderResult } from '../../agent-host/src/quota-reader-contract.ts';
import type { DashboardQuota, DashboardSnapshot, DashboardUpdate, ResetCreditResponse } from '../../contracts/src/dashboard.ts';
import { normalizeClaudeQuota } from '../../contracts/src/claude-quota.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { nodeRuntimeHash, type Nodes } from './nodes.ts';
import { readRemoteQuota } from './remote-quota-reader.ts';

interface Entry { result?: QuotaReaderResult; checked: number; next: number; provider?: CatalogProfile['provider']; pending?: Promise<void>; abort?: AbortController; }
const refreshIntervalMs = 60000;
// Anthropic's /api/oauth/usage enforces strict rate limits; idle background polls for Claude use a gentler cadence
// while hover/open and fresh native rate_limit_event updates keep the visible reading accurate.
const claudeRefreshIntervalMs = 10 * 60000;
// Avoid repeatedly cold-starting the Claude CLI every 60s when credentials are missing or unauthorized.
const claudeAuthCooldownMs = 60 * 60_000;
// Local Antigravity quota reads spawn two agy CLI processes (ACP auth pre-check + `agy -p /quota`);
// use a gentler idle background cadence matching Claude while manual refresh stays immediate (5s cooldown).
const antigravityLocalRefreshIntervalMs = 10 * 60000;
// Remote Antigravity quota reads cross SSH and run two agy CLI processes on the remote Windows host;
// use a gentler idle background cadence while manual refresh stays immediate (5s cooldown).
const antigravityRemoteRefreshIntervalMs = 5 * 60000;
// Grok standalone quota reads spawn `grok usage --json`; active sessions already push live
// `_x.ai/account/usage` after every turn, so idle background polls use a gentler 5-minute cadence.
const grokRefreshIntervalMs = 5 * 60000;
const manualRefreshCooldownMs = 5000;
const rateLimitCooldownMs = 120000;
const providerRefreshIntervalMs = (provider?: CatalogProfile['provider'], remote = false) =>
  provider === 'claude'
    ? claudeRefreshIntervalMs
    : provider === 'antigravity'
      ? remote
        ? antigravityRemoteRefreshIntervalMs
        : antigravityLocalRefreshIntervalMs
      : provider === 'grok'
        ? grokRefreshIntervalMs
        : refreshIntervalMs;
type Reader = (profile: CatalogProfile, signal: AbortSignal, refresh: boolean) => Promise<QuotaReaderResult>;

/** Model and reasoning choices do not identify a billing account; native routes and credential references do. */
function quotaBinding(profile: CatalogProfile, executable: string | undefined, nodeHash: unknown) {
  return {
    provider: profile.provider,
    node_id: profile.node_id,
    node_runtime_hash: nodeHash ?? null,
    executable: executable ?? null,
    executable_args: profile.executable_args,
    native_config: profile.native_config ?? null,
    model_provider: profile.provider === 'dsh'
      ? profile.model_provider ?? (profile.native_config?.kind === 'dsh' ? profile.native_config.provider : profile.dsh?.provider) ?? null
      : null,
    dsh: profile.dsh ?? null,
    environment_keys: [...profile.environment_keys].sort(),
  };
}

function withoutNativeQuota(base: DashboardSnapshot): DashboardSnapshot {
  if (!base.quota.windows.length) return base;
  return { ...base, quota: { status: 'unavailable', reason: 'not_reported', windows: [],
    observed_at: null, stale: false, shared: false } };
}

/** account/read confirms API/custom mode; an unavailable reader alone cannot. */
function confirmedUnsupportedCodex(result: QuotaReaderResult) {
  const quota = result.update.quota;
  return result.update.provider === 'codex' && result.source === 'codex_app_server' &&
    quota.status === 'unavailable' && !quota.windows.length &&
    (quota.reason === 'unsupported_auth' || quota.reason === 'unsupported_provider');
}

const hasWindowMeasurement = (window: DashboardQuota['windows'][number]) =>
  [window.used_percent, window.remaining, window.used].some(value => typeof value === 'number') ||
    window.limited === true;

/** Collapse legacy plain-text Antigravity IDs (`*_limit_remaining`) when structured JSON bucket IDs exist. */
function normalizeAntigravityQuota(quota: DashboardQuota): DashboardQuota {
  if (quota.windows.length <= 1) return quota;
  const legacyId = (id: string) => /_limit_(?:remaining|used)$/i.test(id);
  const structuredSlots = new Set<string>();
  for (const w of quota.windows) {
    if (!legacyId(w.id) && w.window_minutes) {
      structuredSlots.add(`${(w.scope ?? '').toLowerCase()}\0${w.window_minutes}\0${w.unit}`);
    }
  }
  if (!structuredSlots.size) return quota;
  const windows = quota.windows.filter(
    (w) =>
      !(
        legacyId(w.id) &&
        w.window_minutes &&
        structuredSlots.has(`${(w.scope ?? '').toLowerCase()}\0${w.window_minutes}\0${w.unit}`)
      ),
  );
  return windows.length === quota.windows.length ? quota : { ...quota, windows };
}

/** Partial native events and partial account responses update only reported values. */
function mergeQuota(
  current: DashboardQuota,
  previous: DashboardQuota | undefined,
  now: number,
  replaceWindows = false,
) {
  let retained = false;
  const hasMeasurement = hasWindowMeasurement;
  const usable = (window: DashboardQuota['windows'][number]) =>
    hasMeasurement(window) || window.enabled === false;
  const hasFreshMeasurement = current.windows.some(hasMeasurement);
  const freshAvailable = current.status === 'available' && hasFreshMeasurement;
  const windows = current.windows.flatMap(window => {
    const old = previous?.windows.find(value => value.id === window.id && value.unit === window.unit &&
      value.scope === window.scope);
    if (!old) return usable(window) ? [window] : [];
    const merged = { ...old, ...window };
    const newResetMs = window.resets_at != null ? Date.parse(window.resets_at) : NaN;
    const oldResetMs = old.resets_at != null ? Date.parse(old.resets_at) : NaN;
    const resetChanged =
      window.resets_at != null &&
      old.resets_at != null &&
      window.resets_at !== old.resets_at &&
      (!Number.isFinite(newResetMs) ||
        !Number.isFinite(oldResetMs) ||
        Math.abs(newResetMs - oldResetMs) > 5000);
    // A fresh number or an explicitly new quota period supersedes an old
    // exhaustion flag. Missing measurements in the same period remain unknown.
    if (window.limited === undefined && (usable(window) || resetChanged)) delete merged.limited;
    if (resetChanged && !usable(window)) return [];
    // Percent-used and remaining are alternative readings. A new representation
    // replaces the old one, including zero, rather than retaining contradictory data.
    for (const field of ['used_percent', 'remaining', 'used'] as const) {
      if (usable(window)) {
        if (typeof window[field] !== 'number') delete merged[field];
      } else if (typeof old[field] === 'number') {
        merged[field] = old[field];
        retained = true;
      }
    }
    for (const field of ['limit', 'resets_at', 'window_minutes'] as const) {
      if (window.id === 'extra_usage' && field === 'limit' && window.limit === null) continue;
      // Do not copy an expired reset deadline onto a fresh reading, or overwrite an explicit null reset.
      if (field === 'resets_at' && usable(window)) {
        if (window.resets_at === null) continue;
        const oldReset = old.resets_at ? Date.parse(old.resets_at) : NaN;
        if (Number.isFinite(oldReset) && oldReset <= now) continue;
      }
      if (window[field] == null && old[field] != null) {
        Object.assign(merged, { [field]: old[field] });
      }
    }
    return usable(merged) ? [merged] : [];
  });
  if (!replaceWindows) {
    for (const old of previous?.windows ?? []) {
      if (!current.windows.some(value => value.id === old.id) && usable(old) && windows.length < 20) {
        // A fresh available account reading supersedes expired windows no longer reported by the provider.
        const oldReset = old.resets_at ? Date.parse(old.resets_at) : NaN;
        if (freshAvailable && Number.isFinite(oldReset) && oldReset <= now) continue;
        windows.push(old);
        retained = true;
      }
    }
  }
  const keepObserved = retained && !hasFreshMeasurement &&
    !(current.status === 'available' && current.windows.some(usable) && !previous?.windows.some(hasMeasurement));
  return { retained: keepObserved, quota: { ...current, windows,
    provider_label: current.provider_label ?? previous?.provider_label,
    account_key: current.account_key ?? previous?.account_key } };
}

export interface DashboardQuotaHooks {
  /** Return true when automatic background quota polling must pause (e.g. Antigravity signed out). */
  isAuthBlocked?: (profile: CatalogProfile) => boolean;
  /** Called when a quota read observes `auth_required` so shared account state can trip its circuit breaker. */
  onAuthRequired?: (profile: CatalogProfile) => void;
  /** Called when real-time native telemetry updates a shared quota cache entry. */
  onSharedQuotaUpdated?: (projectId: string, receivedAt: string) => void;
}

/** Account queries are independent of model turns. Visible dashboard reads only schedule a single cached refresh. */
export class DashboardQuotas {
  private db: DatabaseSync;
  private nodes: Nodes;
  private entries = new Map<string, Entry>();
  private profileQuotaCache = new Map<string, { observedAtMs: number; quota: DashboardQuota }>();
  private antigravityQueue: Promise<void> = Promise.resolve();
  private antigravityPendingCount = 0;
  private observeChains = new Map<string, Promise<void>>();
  private closed = false;
  private now: () => number;
  private reader: Reader;
  private hooks?: DashboardQuotaHooks;
  // The UI may retain an old reading during transient failures. Opaque,
  // process-local identities prevent that cache crossing a billing source.
  private scopeSecret = randomBytes(32);
  constructor(db: DatabaseSync, nodes: Nodes, reader?: Reader, now = Date.now, hooks?: DashboardQuotaHooks) {
    this.db = db; this.nodes = nodes; this.now = now; this.hooks = hooks;
    db.exec('CREATE TABLE IF NOT EXISTS dashboard_quota_sources(binding TEXT PRIMARY KEY,result_json TEXT NOT NULL,checked_at INTEGER NOT NULL,next_at INTEGER NOT NULL)');
    this.reader = reader ?? (async (profile, signal, refresh) => {
      if (profile.node_id === 'local') return readQuotaProfile(profile, signal, refresh);
      // The standard node policy preserves an explicit owner disconnect.
      if (this.nodes.poolStatus(profile.node_id).manually_stopped) return unavailableQuota(profile.provider, 'node_disconnected');
      try { await this.nodes.ensureConnected(profile.node_id, signal); }
      catch { return unavailableQuota(profile.provider, 'node_disconnected'); }
      return readRemoteQuota(profile, this.nodes, signal, refresh);
    });
  }
  private async key(profile: CatalogProfile) {
    const { id: _id, name: _name, model: _model, reasoning_effort: _effort, subagent_policy: _subagentPolicy,
      web_search: _search, max_turns: _turns, ...source } = profile;
    // Generation options do not change the billing source. Keep the default
    // projection compatible with existing cached readings.
    const node = profile.node_id === 'local' ? null : this.nodes.config(profile.node_id);
    const executable = resolveAgentExecutable(profile) ?? (profile.provider === 'codex' ? node?.remote_codex
      : profile.provider === 'claude' ? node?.remote_claude : profile.provider === 'dsh' ? node?.remote_dsh : profile.provider === 'minimax' ? node?.remote_minimax : profile.provider === 'zcode' ? node?.remote_zcode : profile.provider === 'grok' ? node?.remote_grok : undefined);
    const binding = { ...source, executable, web_search: 'disabled', environment_keys: [...source.environment_keys].sort() };
    // Invalidate a local cached account immediately after native sign-in changes.
    const files: string[] = [];
    if (!node && profile.provider === 'codex') files.push(path.join(profile.native_config?.kind === 'codex' ? profile.native_config.home ?? os.homedir()+'/.codex' : os.homedir()+'/.codex', 'auth.json'));
    if (!node && profile.provider === 'claude') files.push(path.join(profile.native_config?.kind === 'claude' ? profile.native_config.config_dir : os.homedir()+'/.claude', '.credentials.json'));
    if (!node && profile.provider === 'antigravity') {
      const defaultToken = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      files.push(defaultToken);
      if (profile.native_config?.kind === 'antigravity') {
        const geminiDir = profile.native_config.gemini_dir ?? path.join(os.homedir(), '.gemini');
        const customAppToken = path.join(
          geminiDir,
          profile.native_config.app_data_dir ?? 'crossnode',
          'antigravity-oauth-token',
        );
        if (customAppToken !== defaultToken) files.push(customAppToken);
        const customCliToken = path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
        if (customCliToken !== defaultToken && customCliToken !== customAppToken) files.push(customCliToken);
      } else {
        const crossnodeToken = path.join(os.homedir(), '.gemini', 'crossnode', 'antigravity-oauth-token');
        if (crossnodeToken !== defaultToken) files.push(crossnodeToken);
      }
    }
    if (!node && profile.native_config?.kind === 'dsh' && profile.native_config.home) files.push(path.join(profile.native_config.home,'credentials.json'));
    if (!node && profile.provider === 'minimax') {
      const dataDir = minimaxDataDirectory(profile.native_config?.kind === 'minimax' ? profile.native_config : { kind: 'minimax' }, process.env);
      files.push(path.join(dataDir, 'auth.json'), path.join(dataDir, 'config.json'));
    }
    if (!node && profile.provider === 'zcode') {
      const v2Dir = zcodeV2Dir(process.env, profile.native_config?.kind === 'zcode' ? profile.native_config.data_dir : undefined);
      files.push(
        path.join(v2Dir, 'credentials.json'),
        path.join(v2Dir, 'provider_config.json'),
        path.join(v2Dir, 'coding-plan-cache.json'),
      );
    }
    let grokApiKeyHash: string | null = null;
    if (!node && profile.provider === 'grok') {
      const grokHome = grokHomeDirectory(
        profile.native_config?.kind === 'grok' ? profile.native_config : { kind: 'grok' },
        process.env,
        executable,
      );
      files.push(
        path.join(grokHome, 'auth.json'),
        path.join(grokHome, 'config.toml'),
      );
      if (profile.environment_keys?.includes('XAI_API_KEY') && process.env.XAI_API_KEY) {
        grokApiKeyHash = hash(process.env.XAI_API_KEY);
      }
    }
    const stamps = await Promise.all(files.map(async filename => {try{const stat=await fs.stat(filename);return [filename,stat.mtimeMs,stat.size];}catch{return [filename,null];}}));
    // Projection changes must re-read old numeric caches without rewriting their history.
    return hash(canonical({reader_projection_version:2,binding,
      ...(profile.provider === 'minimax' ? { m_plan: node ? 'remote' : minimaxPlanIdentity(minimaxPlan()) } : {}),node:node?nodeRuntimeHash(node):null,stamps,...(grokApiKeyHash?{grok_api_key:grokApiKeyHash}:{})}));
  }
  private nativeQuotaMatches(profile: CatalogProfile, base: DashboardSnapshot): boolean {
    if (!base.quota.windows.length) return true;
    if (!base.session_id || base.provider !== profile.provider) return false;
    try {
      const row = this.db.prepare('SELECT provider,node_id,agent_profile_json FROM agent_sessions WHERE id=?').get(base.session_id);
      if (!row?.agent_profile_json) return false;
      const frozen = JSON.parse(String(row.agent_profile_json));
      if (!frozen || typeof frozen !== 'object' || !frozen.runtime || typeof frozen.runtime !== 'object' ||
        typeof frozen.executable !== 'string' || frozen.provider !== row.provider || frozen.node_id !== row.node_id ||
        (base.agent_profile_id && frozen.profile_id !== base.agent_profile_id)) return false;
      const runtime = catalogProfileRuntimeFields(frozen.runtime);
      const parsed = catalogProfileSchema.safeParse({ provider: frozen.provider, node_id: frozen.node_id,
        executable: frozen.executable, executable_args: frozen.executable_args, ...runtime });
      if (!parsed.success) return false;
      const node = profile.node_id === 'local' ? null : this.nodes.config(profile.node_id);
      const executable = resolveAgentExecutable(profile) ?? (profile.provider === 'codex' ? node?.remote_codex
        : profile.provider === 'claude' ? node?.remote_claude : profile.provider === 'dsh' ? node?.remote_dsh : profile.provider === 'minimax' ? node?.remote_minimax : profile.provider === 'zcode' ? node?.remote_zcode : profile.provider === 'grok' ? node?.remote_grok : undefined);
      return canonical(quotaBinding(profile, executable, node ? nodeRuntimeHash(node) : null)) ===
        canonical(quotaBinding(parsed.data, frozen.executable, frozen.node_runtime_hash));
    } catch { return false; }
  }
  private entry(key: string, profile?: CatalogProfile): Entry {
    let entry = this.entries.get(key);
    if (entry) {
      if (profile) entry.provider = profile.provider;
      return entry;
    }
    entry = {checked:0,next:0,provider:profile?.provider};
    const row = this.db.prepare('SELECT result_json,checked_at,next_at FROM dashboard_quota_sources WHERE binding=?').get(key);
    if (row) {
      try { entry.result=quotaReaderResultSchema.parse(JSON.parse(String(row.result_json)));
        if(entry.result.update.provider==='claude')entry.result.update.quota=normalizeClaudeQuota(entry.result.update.quota);
        else if(entry.result.update.provider==='antigravity')entry.result.update.quota=normalizeAntigravityQuota(entry.result.update.quota);
        entry.provider ??= entry.result.update.provider;
        entry.checked=Number(row.checked_at);entry.next=Number(row.next_at); }
      catch { /* Old or malformed numeric cache is replaceable. */ }
      // Apply the current cadence to saved ordinary cache deadlines after an upgrade.
      const provider = entry.result?.update.provider ?? profile?.provider;
      const interval = providerRefreshIntervalMs(
        provider,
        profile ? profile.node_id !== 'local' : false,
      );
      const reason = entry.result?.update.quota.reason;
      const cooldown = reason === 'rate_limited'
        ? entry.result?.retry_after_ms ?? rateLimitCooldownMs
        : provider === 'claude' && (reason === 'auth_required' || reason === 'permission_required')
          ? claudeAuthCooldownMs
          : entry.result?.update.quota.status === 'available'
            ? interval
            : refreshIntervalMs;
      entry.next = Math.max(entry.next, entry.checked + Math.max(refreshIntervalMs, cooldown));
      if (entry.checked > this.now()+5000 || entry.next > this.now()+86400000) entry.next=0;
    }
    if (this.entries.size >= 128) for (const [old, value] of this.entries) { if (!value.pending) {this.entries.delete(old);break;} }
    this.entries.set(key,entry); return entry;
  }
  private save(key: string, entry: Entry) {
    if (!entry.result) return;
    this.db.prepare('INSERT INTO dashboard_quota_sources VALUES(?,?,?,?) ON CONFLICT(binding) DO UPDATE SET result_json=excluded.result_json,checked_at=excluded.checked_at,next_at=excluded.next_at')
      .run(key,JSON.stringify(entry.result),entry.checked,entry.next);
  }
  private applyNativeQuota(
    key: string,
    entry: Entry,
    profile: CatalogProfile,
    incomingQuota: DashboardQuota,
    observedAt: string,
    receivedAt: string | undefined,
    isLiveObserve: boolean,
  ): boolean {
    const rawObserved = Date.parse(observedAt);
    if (!incomingQuota.windows.length || !Number.isFinite(rawObserved)) return false;
    const received = receivedAt !== undefined ? Date.parse(receivedAt) : NaN;
    const previous = entry.result;
    const prevObserved = previous ? Date.parse(previous.update.observed_at) : NaN;
    // Live native telemetry arrives on the coordinator's receipt clock. Clamp
    // skewed remote node timestamps so a lagging or leading remote clock never
    // drops fresh live events after a manual check or freezes future updates.
    let observed = rawObserved;
    let effectiveObservedAt = observedAt;
    if (isLiveObserve && Number.isFinite(received)) {
      const clockSkewed =
        rawObserved > received ||
        received - rawObserved > 300000 ||
        (previous !== undefined && received >= entry.checked && rawObserved <= entry.checked) ||
        (Number.isFinite(prevObserved) && received >= prevObserved && rawObserved <= prevObserved);
      if (clockSkewed) {
        observed = received;
        effectiveObservedAt = receivedAt!;
      }
    }
    const previousFailurePlaceholder =
      !!previous &&
      previous.update.quota.status !== 'available' &&
      !previous.update.quota.windows.length &&
      !confirmedUnsupportedCodex(previous);
    const liveAdvance =
      previousFailurePlaceholder && Number.isFinite(received) && received >= entry.checked;
    // A historical session snapshot from before the last account check must not
    // overwrite either a failed check or a fresher live account reading.
    if (previous && !liveAdvance && observed <= entry.checked) return false;
    if (
      previous &&
      (previous.update.quota.windows.length || confirmedUnsupportedCodex(previous)) &&
      observed <= prevObserved
    )
      return false;
    // Native turn telemetry is another observation of this verified source. Keep
    // it when the next turn has not reported quota yet, including after a restart.
    // Fresh available telemetry with measured windows supersedes stale failure/429
    // display status while keeping entry.next so automatic polls respect Retry-After.
    const freshAvailable =
      incomingQuota.status === 'available' && incomingQuota.windows.some(hasWindowMeasurement);
    const limited =
      !freshAvailable &&
      previous?.update.quota.reason === 'rate_limited' &&
      entry.next > this.now();
    const baseQuota: DashboardQuota = freshAvailable
      ? {
          status: 'available',
          ...(incomingQuota.provider_label ? { provider_label: incomingQuota.provider_label } : {}),
          ...(incomingQuota.account_key ? { account_key: incomingQuota.account_key } : {}),
          windows: incomingQuota.windows,
        }
      : {
          status: limited ? 'error' : incomingQuota.status,
          ...(limited
            ? { reason: 'rate_limited' as const }
            : incomingQuota.reason
              ? { reason: incomingQuota.reason }
              : {}),
          ...(incomingQuota.provider_label ? { provider_label: incomingQuota.provider_label } : {}),
          ...(incomingQuota.account_key ? { account_key: incomingQuota.account_key } : {}),
          windows: incomingQuota.windows,
        };
    const priorQuota =
      previous?.update.provider === 'claude'
        ? normalizeClaudeQuota(previous.update.quota)
        : previous?.update.quota;
    if (profile.provider === 'codex' && priorQuota?.account_key === incomingQuota.account_key)
      baseQuota.reset_credits = incomingQuota.reset_credits ?? priorQuota?.reset_credits;
    const merged = mergeQuota(baseQuota, priorQuota, this.now());
    entry.result = {
      source: 'native_session',
      model_called: false,
      ...(limited && previous?.retry_after_ms !== undefined
        ? { retry_after_ms: previous.retry_after_ms }
        : {}),
      update: {
        version: 1,
        provider: profile.provider,
        observed_at: merged.retained && previous ? previous.update.observed_at : effectiveObservedAt,
        quota: merged.quota,
      },
    };
    if (liveAdvance && observed < entry.checked) {
      entry.checked = observed;
    }
    if (
      isLiveObserve &&
      profile.provider === 'claude' &&
      freshAvailable &&
      (previous?.update.quota.reason === 'auth_required' ||
        previous?.update.quota.reason === 'permission_required' ||
        previous?.update.quota.reason === 'read_failed')
    ) {
      entry.next = 0;
    }
    const changed = canonical(entry.result) !== canonical(previous);
    if (changed) this.save(key, entry);
    return changed;
  }
  private retainNative(key: string, entry: Entry, profile: CatalogProfile, base: DashboardSnapshot) {
    const quota = base.quota;
    if (!quota.windows.length || !quota.observed_at) return;
    const incoming: DashboardQuota = {
      status: quota.status,
      ...(quota.reason ? { reason: quota.reason } : {}),
      ...(quota.provider_label ? { provider_label: quota.provider_label } : {}),
      windows: quota.windows,
    };
    this.applyNativeQuota(key, entry, profile, incoming, quota.observed_at, undefined, false);
  }
  async observeNative(
    sessionId: string,
    update: DashboardUpdate,
    receivedAt = new Date(this.now()).toISOString(),
  ): Promise<boolean> {
    if (this.closed || !update.quota?.windows.length) return false;
    const observed = Date.parse(update.observed_at);
    const received = Date.parse(receivedAt);
    if (!Number.isFinite(observed) || !Number.isFinite(received)) return false;
    const rawQuota =
      update.provider === 'claude' ? normalizeClaudeQuota(update.quota) : update.quota;
    if (!rawQuota.windows.length) return false;
    let profile: CatalogProfile;
    let projectId = '';
    try {
      let row: Record<string, unknown> | undefined;
      try {
        row = this.db
          .prepare('SELECT project_id,provider,node_id,agent_profile_json FROM agent_sessions WHERE id=?')
          .get(sessionId) as Record<string, unknown> | undefined;
      } catch {
        row = this.db
          .prepare('SELECT provider,node_id,agent_profile_json FROM agent_sessions WHERE id=?')
          .get(sessionId) as Record<string, unknown> | undefined;
      }
      if (!row?.agent_profile_json || String(row.provider) !== update.provider) return false;
      projectId = row.project_id ? String(row.project_id) : '';
      const frozen = JSON.parse(String(row.agent_profile_json));
      if (
        !frozen ||
        typeof frozen !== 'object' ||
        !frozen.runtime ||
        typeof frozen.runtime !== 'object' ||
        typeof frozen.executable !== 'string' ||
        frozen.provider !== row.provider ||
        frozen.node_id !== row.node_id
      )
        return false;
      const runtime = catalogProfileRuntimeFields(frozen.runtime);
      const parsed = catalogProfileSchema.safeParse({
        provider: frozen.provider,
        node_id: frozen.node_id,
        executable: frozen.executable,
        executable_args: frozen.executable_args,
        ...runtime,
      });
      if (!parsed.success) return false;
      const node = parsed.data.node_id === 'local' ? null : this.nodes.config(parsed.data.node_id);
      if ((node ? nodeRuntimeHash(node) : null) !== (frozen.node_runtime_hash ?? null)) return false;
      profile = parsed.data;
    } catch {
      return false;
    }
    const key = await this.key(profile);
    if (this.closed) return false;
    const prev = this.observeChains.get(key) ?? Promise.resolve();
    let changed = false;
    const next = prev
      .catch(() => {})
      .then(() => {
        if (this.closed) return;
        const entry = this.entry(key, profile);
        changed = this.applyNativeQuota(
          key,
          entry,
          profile,
          rawQuota,
          update.observed_at,
          receivedAt,
          true,
        );
        if (entry.result && profile.id) {
          const obsMs = Date.parse(entry.result.update.observed_at);
          this.profileQuotaCache.set(profile.id, {
            observedAtMs: Number.isFinite(obsMs) ? obsMs : this.now(),
            quota: entry.result.update.quota,
          });
        }
        if (changed && projectId) {
          try {
            this.hooks?.onSharedQuotaUpdated?.(projectId, receivedAt);
          } catch {
            /* Display hook never breaks quota storage. */
          }
        }
      });
    const cleanup = next.finally(() => {
      if (this.observeChains.get(key) === cleanup) this.observeChains.delete(key);
    });
    this.observeChains.set(key, cleanup);
    await next;
    return changed;
  }
  private refresh(key: string, entry: Entry, profile: CatalogProfile, force: boolean) {
    const now=this.now();
    if(this.closed||entry.pending)return;
    // Manual refresh can bypass automatic backoff, but rapid repeated clicks
    // share a short cooldown across every view of the same account source.
    if(force && entry.checked > 0 && now < entry.checked + manualRefreshCooldownMs)return;
    const interval = providerRefreshIntervalMs(profile.provider, profile.node_id !== 'local');
    const isClaude = profile.provider === 'claude';
    if (isClaude) {
      const claudeAvailable =
        entry.result?.update.quota.status === 'available' &&
        entry.result.update.quota.windows.length > 0;
      const claudeComplete =
        claudeAvailable &&
        (entry.result!.source !== 'native_session' ||
          (entry.result!.update.quota.windows.some(w => w.id === 'five_hour') &&
            entry.result!.update.quota.windows.some(w => w.id === 'seven_day')));
      // Idle Claude views reuse persisted cache + local reset calculation instead of
      // periodically cold-starting the CLI or blindly re-querying on resets_at expiry.
      if (!force && claudeComplete) return;
    } else {
      const native = entry.result?.source === 'native_session' ? entry.result.update : undefined;
      const nativeObserved = Date.parse(native?.observed_at ?? '');
      if (!force && native?.quota.status === 'available' && native.quota.windows.length &&
        nativeObserved <= now && now - nativeObserved < interval &&
        !native.quota.windows.some(window => window.resets_at && Date.parse(window.resets_at) <= now)) {
        entry.next = Math.max(entry.next, nativeObserved + interval);
        return;
      }
    }
    const resetDue =
      !isClaude &&
      entry.result?.update.quota.status === 'available' &&
      entry.result.update.quota.windows.some(
        (window) =>
          window.resets_at &&
          Date.parse(window.resets_at) <= now &&
          entry.checked < Date.parse(window.resets_at),
      );
    // Automatic reads wait for the cache/Retry-After deadline. Explicit refresh
    // joins an in-flight request or starts after the short click cooldown.
    if (!force && profile.provider === 'antigravity' && (entry.result?.update.quota.reason === 'auth_required' || this.hooks?.isAuthBlocked?.(profile))) return;
    if (!force && now < entry.next && !resetDue) return;
    const isAntigravity = profile.provider === 'antigravity';
    if (!force && !isAntigravity && [...this.entries.values()].filter(e=>e.pending && e.provider !== 'antigravity').length >= 4) return;
    const abort=new AbortController();entry.abort=abort;entry.provider=profile.provider;
    const perform=async()=>{
      if(this.closed || abort.signal.aborted)return;
      const timer=setTimeout(()=>abort.abort(),isAntigravity ? 50000 : 35000);
      try {
        let result:QuotaReaderResult;
        try {result=quotaReaderResultSchema.parse(await this.reader(profile,abort.signal,force));if(result.update.provider!==profile.provider)throw new Error('Provider mismatch');}
        catch {result=unavailableQuota(profile.provider,'read_failed');}
        if(this.closed)return;
        if(abort.signal.aborted)result=unavailableQuota(profile.provider,'read_failed');
        if (result.update.quota.status === 'available' && !result.update.quota.windows.some(window =>
          hasWindowMeasurement(window) || window.enabled === false)) {
          result = { ...result, update: { ...result.update,
            quota: { ...result.update.quota, status: 'unavailable', reason: 'not_reported' } } };
        }
        if (result.update.quota.reason === 'auth_required') {
          try { this.hooks?.onAuthRequired?.(profile); } catch { /* Display hook never breaks quota storage. */ }
        }
        const previous=entry.result;
        // A failed read usually cannot report an account identity. Keep this
        // source's last observation until a new reading or confirmed account arrives.
        const quota =
          result.update.provider === 'claude'
            ? normalizeClaudeQuota(result.update.quota)
            : result.update.provider === 'antigravity'
              ? normalizeAntigravityQuota(result.update.quota)
              : result.update.quota;
        const priorQuota =
          previous?.update.provider === 'claude'
            ? normalizeClaudeQuota(previous.update.quota)
            : previous?.update.provider === 'antigravity'
              ? normalizeAntigravityQuota(previous.update.quota)
              : previous?.update.quota;
        const sameAccount = !quota.account_key || !priorQuota?.account_key ||
          quota.account_key === priorQuota.account_key;
        // MiniMax M Plan and Antigravity /usage both return the complete
        // bucket list; replace windows authoritatively so legacy IDs or switched
        // accounts cannot leave duplicate ghost rows behind.
        const replaceWindows =
          (isAntigravity || profile.provider === 'minimax') && quota.status === 'available' && quota.windows.length > 0;
        if(!confirmedUnsupportedCodex(result)) {
          const merged = mergeQuota(
            quota,
            sameAccount && !(profile.provider === 'minimax' && quota.reason === 'unsupported_provider') ? priorQuota : undefined,
            this.now(),
            replaceWindows,
          );
          result={...result,update:{...result.update,
            observed_at:merged.retained && previous ? previous.update.observed_at : result.update.observed_at,
            quota:merged.quota}};
        }
        entry.result=result;entry.checked=this.now();
        const reason = result.update.quota.reason;
        const retry=result.retry_after_ms ?? (reason === 'rate_limited'
          ? rateLimitCooldownMs
          : isClaude && (reason === 'auth_required' || reason === 'permission_required')
            ? claudeAuthCooldownMs
            : result.update.quota.status === 'available'
              ? interval
              : refreshIntervalMs);
        entry.next=entry.checked+Math.max(refreshIntervalMs,Math.min(86400000,retry));
        this.save(key, entry);
        this.db.exec('DELETE FROM dashboard_quota_sources WHERE binding NOT IN (SELECT binding FROM dashboard_quota_sources ORDER BY checked_at DESC LIMIT 256)');
      } finally {
        clearTimeout(timer);
      }
    };
    if (isAntigravity) {
      const busy = this.antigravityPendingCount > 0;
      this.antigravityPendingCount++;
      const started = busy ? this.antigravityQueue.then(perform) : perform();
      const queued = started
        .catch(() => {})
        .finally(() => {
          this.antigravityPendingCount = Math.max(0, this.antigravityPendingCount - 1);
          entry.pending = undefined;
          entry.abort = undefined;
        });
      this.antigravityQueue = queued;
      entry.pending = queued;
    } else {
      entry.pending=perform().catch(()=>{}).finally(()=>{entry.pending=undefined;entry.abort=undefined;});
    }
  }
  async consumeResetCredit(profile: CatalogProfile | null, base: DashboardSnapshot, key: string, creditId?: string): Promise<ResetCreditResponse> {
    if (!profile || profile.provider !== 'codex' || this.closed) return { outcome: 'unsupported' };
    if (profile.node_id !== 'local') return { outcome: 'unsupported', message: 'Remote nodes do not support reset credit redemption.' };
    const binding = await this.key(profile);
    const result = await consumeProfileReset(profile, key, creditId).catch(() => ({ outcome: 'failed' as const }));
    if (result.outcome !== 'reset') return result;
    // Drain pre-reset reads before replacing the persisted reading and bypassing the manual cooldown.
    try {
      const entry = this.entry(binding, profile);
      await entry.pending;
      this.entries.delete(binding);
      this.db.prepare('DELETE FROM dashboard_quota_sources WHERE binding=?').run(binding);
      if (profile.id) this.profileQuotaCache.delete(profile.id);
      const refreshed = await this.get(profile, withoutNativeQuota(base), true);
      const { status, windows, provider_label, reason, reset_credits } = refreshed.quota;
      return { ...result, quota: { status, windows, provider_label, reason, reset_credits } };
    } catch {
      return { ...result, message: 'Quota refresh failed.' };
    }
  }
  async get(profile: CatalogProfile | null, base: DashboardSnapshot, force = false): Promise<DashboardSnapshot> {
    if(base.provider==='claude')base={...base,quota:normalizeClaudeQuota(base.quota)};
    // A last execution may belong to a route the user has since replaced. Its native
    // numbers cannot fill even the initial pending read for another provider/account.
    const scopedBase = profile && this.nativeQuotaMatches(profile, base) ? base : withoutNativeQuota(base);
    if (!profile || this.closed) return scopedBase;
    const key=await this.key(profile);if(this.closed)return scopedBase;
    const entry=this.entry(key, profile);
    this.retainNative(key, entry, profile, scopedBase);
    this.refresh(key,entry,profile,force);
    if(force && entry.pending) {
      await entry.pending;
      this.retainNative(key, entry, profile, scopedBase);
    }
    const current=entry.result;
    if (current && profile.id) {
      const obsMs = Date.parse(current.update.observed_at);
      this.profileQuotaCache.set(profile.id, {
        observedAtMs: Number.isFinite(obsMs) ? obsMs : this.now(),
        quota: current.update.quota,
      });
    }
    const opaque = (kind: string, value: string) => createHmac('sha256', this.scopeSecret)
      .update(kind).update('\0').update(value).digest('hex');
    const identity = {
      source_identity: opaque('source', key),
      account_identity: current?.update.quota.account_key
        ? opaque('account', `${key}\0${current.update.quota.account_key}`)
        : null,
      unsupported_confirmed: current ? confirmedUnsupportedCodex(current) : false,
      source_label: [profile.name, profile.node_id === 'local' ? undefined : this.nodes.config(profile.node_id).name]
        .filter(Boolean).join(' · ') || undefined,
    };
    if(!current)return {...scopedBase,quota:{...scopedBase.quota,...identity,refreshing:!!entry.pending}};
    const observed=Date.parse(current.update.observed_at);
    const {account_key:_account,...quota}=current.update.quota;
    const reset=quota.windows.some(window=>window.resets_at && Date.parse(window.resets_at)<=this.now());
    const freshWindowMs = Math.max(120000, providerRefreshIntervalMs(profile.provider, profile.node_id !== 'local') * 2);
    const stale = profile.provider === 'claude'
      ? quota.status !== 'available' || observed > this.now() + 60000
      : quota.status !== 'available' || reset || this.now() - observed > freshWindowMs || observed > this.now() + 60000;
    return {...scopedBase,quota:{...quota,...identity,observed_at:current.update.observed_at,
      stale,
      shared:!!current.update.quota.account_key,refreshing:!!entry.pending,
      retry_after:entry.next>this.now()?new Date(entry.next).toISOString():null}};
  }
  /** Fast, side-effect-free lookup of the last observed quota reading for a profile ID. */
  peekCachedByProfileSync(profileId: string): { observedAtMs: number; quota: DashboardQuota } | null {
    return this.profileQuotaCache.get(profileId) ?? null;
  }
  /** Read-only lookup of cached/persisted quota for a profile; never triggers a network probe. */
  async peekCachedQuota(profile: CatalogProfile | null): Promise<{ observedAtMs: number; quota: DashboardQuota } | null> {
    if (!profile || this.closed) return null;
    const key = await this.key(profile);
    if (this.closed) return null;
    const entry = this.entry(key, profile);
    const current = entry.result;
    if (!current) return profile.id ? (this.profileQuotaCache.get(profile.id) ?? null) : null;
    const obsMs = Date.parse(current.update.observed_at);
    const snapshot = {
      observedAtMs: Number.isFinite(obsMs) ? obsMs : this.now(),
      quota: current.update.quota,
    };
    if (profile.id) this.profileQuotaCache.set(profile.id, snapshot);
    return snapshot;
  }
  private evaluatePostReset(
    entry: Entry,
    profile: CatalogProfile,
    resetsAtMs: number,
    now: number,
  ): { status: 'clear' | 'still_limited'; resets_at?: string | null; window?: 'session' | 'weekly' | 'weekly_model' | 'credits' | null } | null {
    const current = entry.result;
    const observedMs = current ? Date.parse(current.update.observed_at) : NaN;
    const checkBlocked = (quota: DashboardQuota) => {
      const stillBlocked = quota.windows.filter((w) => {
        const wReset = w.resets_at ? Date.parse(w.resets_at) : NaN;
        if (Number.isFinite(wReset) && wReset <= now) return false;
        return w.limited === true || (typeof w.used_percent === 'number' && w.used_percent >= 100);
      });
      if (stillBlocked.length > 0) {
        let maxReset = 0;
        for (const w of stillBlocked) {
          const wReset = w.resets_at ? Date.parse(w.resets_at) : NaN;
          if (Number.isFinite(wReset) && wReset > maxReset) maxReset = wReset;
        }
        return {
          status: 'still_limited' as const,
          resets_at: maxReset > 0 ? new Date(maxReset).toISOString() : null,
        };
      }
      return { status: 'clear' as const };
    };
    if (
      current &&
      current.update.quota.status === 'available' &&
      Number.isFinite(observedMs) &&
      observedMs >= resetsAtMs
    ) {
      if (profile.id) {
        this.profileQuotaCache.set(profile.id, { observedAtMs: observedMs, quota: current.update.quota });
      }
      return checkBlocked(current.update.quota);
    }
    if (!entry.pending) {
      const reason = current?.update.quota.reason;
      // Do not hammer a rate-limited usage endpoint or stall for minutes when quota reads are unavailable.
      if (reason === 'rate_limited' && now < entry.next) {
        return { status: 'clear' };
      }
      if (
        entry.checked > 0 &&
        (reason === 'unsupported_provider' || reason === 'unsupported_auth' || reason === 'permission_required')
      ) {
        return { status: 'clear' };
      }
      // A post-reset check already completed: if it returned unavailable/error or retained an older
      // observation, honor any still-active future window block and otherwise proceed optimistically.
      if (entry.checked >= resetsAtMs) {
        if (current && current.update.quota.status === 'available') {
          return checkBlocked(current.update.quota);
        }
        return { status: 'clear' };
      }
    }
    return null;
  }
  /** Post-reset verification for Usage-Limit Auto-Continue: checks if a reading newer than resetsAtMs confirms room. */
  async verifyQuotaAfterReset(
    profile: CatalogProfile | null,
    resetsAtMs: number,
  ): Promise<{ status: 'clear' | 'still_limited' | 'pending'; resets_at?: string | null; window?: 'session' | 'weekly' | 'weekly_model' | 'credits' | null }> {
    if (!profile || this.closed) return { status: 'clear' };
    const key = await this.key(profile);
    if (this.closed) return { status: 'clear' };
    const entry = this.entry(key, profile);
    const immediate = this.evaluatePostReset(entry, profile, resetsAtMs, this.now());
    if (immediate) return immediate;
    // Use force=true (still bounded by manualRefreshCooldownMs) so Claude's idle
    // cache-reuse guard does not stall post-reset quota verification.
    this.refresh(key, entry, profile, true);
    if (entry.pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entry.pending,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 12_000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (this.closed) return { status: 'clear' };
    return this.evaluatePostReset(entry, profile, resetsAtMs, this.now()) ?? { status: 'pending' };
  }
  async close() {
    this.closed = true;
    for (const entry of this.entries.values()) entry.abort?.abort();
    await Promise.allSettled([
      ...[...this.entries.values()].map(e => e.pending),
      this.antigravityQueue,
      ...this.observeChains.values(),
    ]);
    this.entries.clear();
    this.profileQuotaCache.clear();
    this.observeChains.clear();
  }
}
