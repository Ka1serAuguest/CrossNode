import type {
  DashboardCacheReading,
  DashboardContextBreakdown,
  DashboardContextCategory,
  DashboardContextCategoryId,
  DashboardSnapshot,
} from '../../contracts/src/dashboard.ts';
import { normalizeClaudeQuota } from '../../contracts/src/claude-quota.ts';
import { getLocale, t as tr, type Locale } from './lib-i18n.ts';

type MetricSource = Pick<DashboardSnapshot, 'session_id' | 'context_continuity' | 'model'>;
/** Provenance stays beside the displayed sample, including while metadata is temporarily absent. */
export type DashboardReading = DashboardSnapshot & {
  metric_sources?: { context: MetricSource; speed: MetricSource };
};
export const validDashboardNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const finite = validDashboardNumber;
const changed = (before: string | null | undefined, after: string | null | undefined) =>
  !!before && !!after && before !== after;
export function dashboardQuotaScopeChanged(before: DashboardSnapshot, after: DashboardSnapshot) {
  return changed(before.provider, after.provider) || changed(before.agent_profile_id, after.agent_profile_id) ||
    changed(before.quota.source_identity, after.quota.source_identity) || changed(before.quota.account_identity, after.quota.account_identity);
}
const source = (value: DashboardSnapshot, old?: MetricSource): MetricSource => ({
  model: value.model ?? old?.model ?? null,
  session_id: value.session_id ?? old?.session_id ?? null,
  context_continuity: value.context_continuity ??
    (value.session_id === old?.session_id || !value.session_id ? old?.context_continuity : null),
});
function sameContext(before: MetricSource, after: DashboardSnapshot) {
  if (before.context_continuity && after.context_continuity)
    return before.context_continuity === after.context_continuity;
  return !after.session_id || before.session_id === after.session_id;
}
function quotaValue(window: DashboardSnapshot['quota']['windows'][number]) {
  return (finite(window.used_percent) && window.used_percent <= 100) || finite(window.remaining) ||
    window.id === 'extra_usage' && (finite(window.used) || typeof window.enabled === 'boolean');
}

/** A confirmed Codex auth/provider mode without quota replaces a subscription reading. */
function codexQuotaUnsupported(snapshot: DashboardSnapshot) {
  return snapshot.provider === 'codex' && snapshot.quota.unsupported_confirmed === true && snapshot.quota.windows.length === 0 &&
    (snapshot.quota.reason === 'unsupported_auth' || snapshot.quota.reason === 'unsupported_provider');
}

/** Accept fresh fields without turning a temporary gap into a destructive reset. */
export function mergeDashboardReading(previous: DashboardReading | undefined, incoming: DashboardSnapshot): DashboardReading {
  if (previous?.provider === 'claude') previous = { ...previous, quota: normalizeClaudeQuota(previous.quota) };
  if (incoming.provider === 'claude' || !incoming.provider && previous?.provider === 'claude')
    incoming = { ...incoming, quota: normalizeClaudeQuota(incoming.quota) };
  const compactBoundary = incoming.context.reason === 'compacting' || incoming.context.reason === 'compacted';
  // Older Hosts retained a reported pre-compaction count with stale=true. It
  // cannot describe the compacted window, even on the first read after mounting.
  const waitingForCompactedUsage = compactBoundary && (incoming.context.stale ||
    incoming.context.quality === 'unavailable' ||
    (!finite(incoming.context.used_tokens) && !finite(incoming.context.used_percent)));
  if (waitingForCompactedUsage) incoming = { ...incoming, context: { ...incoming.context,
    used_tokens: null, used_percent: null, quality: 'unavailable', observed_at: null } };
  const sources = { context: source(incoming), speed: source(incoming) };
  // A new or invalidated initial binding has no history to inherit. In
  // particular, a matching model name does not prove the same account or config.
  const initialContextInvalidated = !!incoming.context_phase && incoming.context.quality === 'unavailable';
  if (!previous || previous.project_id !== incoming.project_id ||
    previous.conversation_id !== incoming.conversation_id || previous.team_conversation_id !== incoming.team_conversation_id ||
    changed(previous.provider, incoming.provider) || changed(previous.agent_profile_id, incoming.agent_profile_id))
    return { ...incoming, metric_sources: sources };

  const oldContextSource = previous.metric_sources?.context ?? source(previous);
  const oldSpeedSource = previous.metric_sources?.speed ?? source(previous);
  const sourceChanged = changed(previous.quota.source_identity, incoming.quota.source_identity) ||
    changed(previous.quota.account_identity, incoming.quota.account_identity);
  let context = incoming.context;
  let speed = incoming.speed;
  if (sameContext(oldContextSource, incoming) && !initialContextInvalidated) {
    const old = previous.context, next = incoming.context;
    const used = next.quality !== 'unavailable' && finite(next.used_tokens);
    const percent = next.quality !== 'unavailable' && finite(next.used_percent);
    const capacity = finite(next.window_tokens) && next.window_tokens > 0;
    const modelChanged = changed(oldContextSource.model, incoming.model);
    if (waitingForCompactedUsage) {
      context = { ...next, window_tokens: capacity ? next.window_tokens : modelChanged ? null : old.window_tokens };
      sources.context = source(incoming, oldContextSource);
    } else if (modelChanged) {
      if (!used && !percent && old.quality !== 'unavailable') {
        context = { ...old, stale: true };
        sources.context = oldContextSource;
      }
    } else {
      const inherited = (!used && finite(old.used_tokens)) || (!percent && !used && finite(old.used_percent)) ||
        (!capacity && finite(old.window_tokens));
      const usedTokens = used ? next.used_tokens : old.used_tokens;
      const windowTokens = capacity ? next.window_tokens : old.window_tokens;
      const breakdown =
        next.breakdown ??
        ((!used && !percent) ||
        (used && old.used_tokens === next.used_tokens && old.window_tokens === windowTokens)
          ? old.breakdown
          : undefined);
      context = {
        ...next, used_tokens: usedTokens, window_tokens: windowTokens,
        ...(breakdown ? { breakdown } : {}),
        ...(!used && !percent && next.reason === 'not_reported' &&
          (old.reason === 'compacting' || old.reason === 'compacted') ? { reason: old.reason } : {}),
        // Recalculate a missing percentage after either underlying count changes.
        used_percent: percent ? next.used_percent : used || capacity ? null : old.used_percent,
        quality: used || percent ? next.quality : old.quality,
        observed_at: used || percent ? next.observed_at : old.observed_at,
        stale: next.stale || inherited,
      };
      sources.context = used || percent ? source(incoming, oldContextSource) : oldContextSource;
    }
  }
  const codexSpeed = (incoming.provider ?? previous.provider) === 'codex';
  const codexSpeedReset = codexSpeed &&
    (incoming.context.reason === 'model_changed' || changed(oldSpeedSource.model, incoming.model));
  if (sameContext(oldSpeedSource, incoming) && !codexSpeedReset) {
    const old = previous.speed, next = incoming.speed;
    if (next.quality === 'unavailable' || !finite(next.tokens_per_second)) {
      if (old.quality !== 'unavailable' && finite(old.tokens_per_second)) {
        // The retained turn reading still accepts newer per-call samples.
        speed = { ...old, stale: true, ...(next.samples ? { samples: next.samples } : {}) };
        sources.speed = oldSpeedSource;
      }
    } else if (!codexSpeed && !changed(oldSpeedSource.model, incoming.model) && oldSpeedSource.session_id === incoming.session_id) {
      const inherited = (!finite(next.output_tokens) && finite(old.output_tokens)) ||
        (!finite(next.duration_ms) && finite(old.duration_ms));
      const samples = next.samples ?? old.samples;
      speed = { ...next,
        ...(samples ? { samples } : {}),
        output_tokens: finite(next.output_tokens) ? next.output_tokens : old.output_tokens,
        duration_ms: finite(next.duration_ms) ? next.duration_ms : old.duration_ms,
        stale: next.stale || inherited,
      };
      sources.speed = source(incoming, oldSpeedSource);
    }
  }

  let quota = incoming.quota;
  if (!sourceChanged && !codexQuotaUnsupported(incoming) &&
      !(incoming.provider === 'minimax' && incoming.quota.reason === 'unsupported_provider')) {
    const old = previous.quota, next = incoming.quota;
    const oldWindows = new Map(old.windows.map(window => [window.id, window]));
    let inherited = false;
    const windows = next.windows.map(window => {
      const prior = oldWindows.get(window.id);
      oldWindows.delete(window.id);
      if (!prior) return window;
      const retainEnabled = window.id === 'extra_usage' && window.enabled === undefined && typeof prior.enabled === 'boolean';
      if (prior.unit !== window.unit || (prior.scope ?? '') !== (window.scope ?? ''))
        return retainEnabled ? { ...window, enabled: prior.enabled } : window;
      if (!quotaValue(window)) {
        if (quotaValue(prior)) { inherited = true; return { ...prior }; }
        return window;
      }
      const retainLimit = !finite(window.limit) && finite(prior.limit) &&
        !(window.id === 'extra_usage' && window.limit === null);
      const retainRemaining = !finite(window.remaining) && !finite(window.used_percent) && !finite(window.used) &&
        window.enabled !== false && finite(prior.remaining);
      inherited ||= retainLimit || retainRemaining;
      return { ...window,
        ...(retainLimit ? { limit: prior.limit } : {}),
        ...(retainRemaining ? { remaining: prior.remaining } : {}),
        ...(retainEnabled ? { enabled: prior.enabled } : {}),
      };
    });
    const freshNext = next.status === 'available' && next.windows.some(quotaValue);
    const now = Date.now();
    for (const window of oldWindows.values()) if (quotaValue(window)) {
      const reset = window.resets_at ? Date.parse(window.resets_at) : NaN;
      if (freshNext && (incoming.provider === 'minimax' || (Number.isFinite(reset) && reset <= now))) continue;
      windows.push({ ...window }); inherited = true;
    }
    quota = { ...next, windows,
      source_identity: next.source_identity ?? old.source_identity,
      account_identity: next.account_identity ?? old.account_identity,
      provider_label: next.provider_label ?? old.provider_label,
      observed_at: next.windows.some(quotaValue) ? next.observed_at : old.observed_at,
      stale: next.stale || inherited,
    };
  }
  let cache = incoming.cache;
  const incomingHasCache =
    cache !== undefined &&
    (finite(cache.last_turn.hit_rate_percent) || finite(cache.session.hit_rate_percent));
  const previousHasCache =
    previous.cache !== undefined &&
    (finite(previous.cache.last_turn.hit_rate_percent) || finite(previous.cache.session.hit_rate_percent));
  if (
    !incomingHasCache &&
    previousHasCache &&
    sameContext(oldContextSource, incoming) &&
    incoming.context.reason !== 'model_changed' &&
    incoming.context.reason !== 'compacted'
  ) {
    cache = { ...previous.cache!, stale: true };
  }
  return { ...incoming,
    provider: incoming.provider ?? previous.provider,
    agent_profile_id: incoming.agent_profile_id ?? previous.agent_profile_id,
    model: incoming.model ?? previous.model,
    ...(cache !== undefined ? { cache } : {}),
    context, speed, quota, metric_sources: sources,
  };
}

export function staleDashboardReading(value: DashboardReading): DashboardReading {
  return {
    ...value,
    context: { ...value.context, stale: true },
    speed: { ...value.speed, stale: true },
    quota: { ...value.quota, stale: true },
    ...(value.cache ? { cache: { ...value.cache, stale: true } } : {}),
  };
}

export function formatDashboardNumber(
  value: number,
  digits = 1,
  locale: Locale = getLocale(),
): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
}

/** Shared compact token formatter used across context breakdown, prompt cache, and speed views. */
export function formatCompactTokens(
  value: number | null | undefined,
  locale: Locale = getLocale(),
): string {
  if (!finite(value)) return '—';
  const rounded = Math.round(value);
  if (rounded >= 1_000_000) return `${formatDashboardNumber(rounded / 1_000_000, 2, locale)}M`;
  if (rounded >= 1_000) return `${formatDashboardNumber(rounded / 1_000, 1, locale)}K`;
  return formatDashboardNumber(rounded, 0, locale);
}

export interface DashboardCacheSummary {
  hasValue: boolean;
  /**
   * The status-bar ring shows a number. A previous turn's reading stays visible
   * (dimmed via `stale`) so the bar never blinks between turns; only a model
   * switch or a missing reading leaves the ring empty.
   */
  showInBar: boolean;
  modelChanged: boolean;
  lastTurnPercent: number | null;
  sessionPercent: number | null;
  displayPercent: number | null;
  compactText: string;
  compactLabel: string;
  level: 'good' | 'mid' | 'low' | 'unknown';
  tooltip: string;
  stale: boolean;
  staleNote: string | null;
  reading?: DashboardCacheReading;
}

export function summarizeDashboardCache(
  cache: DashboardCacheReading | undefined,
  opts?: { modelChanged?: boolean; surfaceStale?: boolean; locale?: Locale },
): DashboardCacheSummary {
  const locale = opts?.locale ?? getLocale();
  const lastTurnPercent = finite(cache?.last_turn.hit_rate_percent)
    ? Math.min(100, Math.max(0, cache!.last_turn.hit_rate_percent!))
    : null;
  const sessionPercent = finite(cache?.session.hit_rate_percent)
    ? Math.min(100, Math.max(0, cache!.session.hit_rate_percent!))
    : null;
  const displayPercent = lastTurnPercent ?? sessionPercent;
  const hasValue = displayPercent !== null;
  const modelChanged = Boolean(opts?.modelChanged);
  const stale = Boolean(cache?.stale || opts?.surfaceStale || modelChanged);
  // The earlier model's cache says nothing about the next one, so it is never shown.
  const showInBar = Boolean(hasValue && !modelChanged);
  const compactText = hasValue ? `${formatDashboardNumber(displayPercent, 0, locale)}%` : '—';
  const compactLabel = hasValue ? tr(`缓存 ${compactText}`, `Cache ${compactText}`) : '';
  const level: DashboardCacheSummary['level'] =
    displayPercent === null
      ? 'unknown'
      : displayPercent >= 70
        ? 'good'
        : displayPercent >= 30
          ? 'mid'
          : 'low';
  const parts: string[] = [];
  if (cache && lastTurnPercent !== null) {
    parts.push(
      tr(
        `本轮缓存命中 ${formatDashboardNumber(lastTurnPercent, 0, locale)}%（读 ${formatCompactTokens(cache.last_turn.cache_read_tokens, locale)} / 写 ${formatCompactTokens(cache.last_turn.cache_write_tokens, locale)} / 新 ${formatCompactTokens(cache.last_turn.input_tokens, locale)}）`,
        `This turn ${formatDashboardNumber(lastTurnPercent, 0, locale)}% (read ${formatCompactTokens(cache.last_turn.cache_read_tokens, locale)} / write ${formatCompactTokens(cache.last_turn.cache_write_tokens, locale)} / new ${formatCompactTokens(cache.last_turn.input_tokens, locale)})`,
      ),
    );
  }
  if (cache && sessionPercent !== null) {
    parts.push(
      tr(
        `本段累计 ${formatDashboardNumber(sessionPercent, 0, locale)}%（${cache.session.calls} 次调用）`,
        `Session ${formatDashboardNumber(sessionPercent, 0, locale)}% (${cache.session.calls} calls)`,
      ),
    );
  }
  const staleNote =
    !hasValue || !stale
      ? null
      : opts?.modelChanged
        ? tr(
            '已切换模型，当前显示切换前的缓存命中率，下一轮更新',
            'Model switched; showing prior cache hit rate until the next turn',
          )
        : tr(
            '当前为上一轮缓存读数，本轮完成后更新',
            'Showing previous turn cache reading; updates when this turn finishes',
          );
  return {
    hasValue,
    showInBar,
    modelChanged,
    lastTurnPercent,
    sessionPercent,
    displayPercent,
    compactText,
    compactLabel,
    level,
    tooltip: parts.join(' · '),
    stale,
    staleNote,
    reading: cache,
  };
}

/** Display names for all 7 supported providers in context initialization notes. */
export const CONTEXT_PROVIDER_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DeepSeek',
  minimax: 'MiniMax',
  grok: 'Grok',
  zcode: 'ZCode',
};

/** Initial-context wording names the conversation's own agent instead of assuming Claude. */
export function initializingContextNote(provider: string | null | undefined): string {
  const name = provider ? CONTEXT_PROVIDER_NAMES[provider] : undefined;
  return name
    ? tr(
        `正在建立 ${name} 会话并读取初始上下文…`,
        `Initializing the ${name} session and reading its initial context…`,
      )
    : tr(
        '正在建立会话并读取初始上下文…',
        'Initializing the session and reading its initial context…',
      );
}

const temporaryQuotaReasons = new Set([
  'read_failed',
  'rate_limited',
  'node_disconnected',
  'reader_unavailable',
]);

export function quotaTemporarilyUnavailable(quota: DashboardSnapshot['quota']): boolean {
  return (
    temporaryQuotaReasons.has(quota.reason ?? '') ||
    (quota.reason === 'not_reported' && !!quota.refreshing)
  );
}

/**
 * Determines whether the quota section should be shown.
 * Unintegrated providers report `unsupported_provider` and must never render a quota section or error block.
 * Claude, DeepSeek (DSH), and Grok keep their quota surface while the next reading is pending.
 */
export function shouldShowQuotaSection(input: {
  quota?: DashboardSnapshot['quota'];
  provider?: string | null;
  viewCount: number;
}): boolean {
  const { quota, provider, viewCount } = input;
  if (quota?.reason === 'unsupported_provider') return false;
  if (provider === 'minimax' && (quota?.reason === 'auth_required' || quota?.reason === 'permission_required')) return true;
  const quotaTemporary = !!quota && (quotaTemporarilyUnavailable(quota) || quota.status === 'error');
  return (
    viewCount > 0 ||
    provider === 'claude' ||
    provider === 'dsh' ||
    provider === 'grok' ||
    quotaTemporary
  );
}

export function quotaMessage(quota: DashboardSnapshot['quota'] | undefined): string {
  if (!quota) return tr('尚未读取额度', 'Quota not loaded');
  switch (quota.reason) {
    case 'unsupported_provider':
      return '';
    case 'unsupported_auth':
      return tr(
        '当前认证方式暂未接入额度查询',
        'Quota queries are not supported for this authentication method yet',
      );
    case 'auth_required':
      return tr(
        'Agent 认证不可用，请检查其原生配置',
        'Agent authentication unavailable. Check its native settings.',
      );
    case 'permission_required':
      return tr('当前认证没有额度读取权限', 'Current credentials cannot read quota');
    case 'rate_limited':
      return tr('额度查询暂时受限', 'Quota query temporarily rate limited');
    case 'node_disconnected':
      return tr('节点未连接', 'Node disconnected');
    case 'reader_unavailable':
      return tr('额度读取组件暂不可用', 'Quota component unavailable');
    case 'read_failed':
      return '';
    case 'not_reported':
      return quota.observed_at
        ? tr('尚未获得额度数据', 'No quota data yet')
        : tr('尚未读取额度', 'Quota not loaded');
    default:
      return quota.status === 'error' || quota.windows.length
        ? ''
        : tr('尚未读取额度', 'Quota not loaded');
  }
}

export type ContextMessagePartId = 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'attachment';

export const CONTEXT_BREAKDOWN_CATEGORY_ORDER: readonly DashboardContextCategoryId[] = [
  'system_prompt',
  'system_tools',
  'mcp_tools',
  'mcp_instructions',
  'skills',
  'memory',
  'messages',
  'autocompact_buffer',
  'deferred_mcp_tools',
  'deferred_system_tools',
  'other',
  'free',
];

/** Orders known context categories predictably while preserving any future backend category. */
export function orderContextBreakdownCategories(
  reported: readonly DashboardContextCategory[],
): DashboardContextCategory[] {
  const byId = new Map(reported.map((category) => [category.id, category]));
  const ordered = CONTEXT_BREAKDOWN_CATEGORY_ORDER.flatMap((id) => {
    const category = byId.get(id);
    return category ? [category] : [];
  });
  const known = new Set<string>(CONTEXT_BREAKDOWN_CATEGORY_ORDER);
  return [...ordered, ...reported.filter((category) => !known.has(category.id))];
}

export function contextCategoryLabel(id: DashboardContextCategoryId): string {
  switch (id) {
    case 'system_prompt':
      return tr('系统提示词', 'System prompt');
    case 'system_tools':
      return tr('系统工具', 'System tools');
    case 'mcp_tools':
      return tr('MCP 工具', 'MCP tools');
    case 'mcp_instructions':
      return tr('MCP 指令', 'MCP instructions');
    case 'skills':
      return tr('技能', 'Skills');
    case 'memory':
      return tr('记忆', 'Memory');
    case 'messages':
      return tr('消息', 'Messages');
    case 'autocompact_buffer':
      return tr('自动压缩缓冲', 'Auto-compact buffer');
    case 'free':
      return tr('可用空间', 'Free space');
    case 'deferred_mcp_tools':
      return tr('延迟 MCP 工具', 'Deferred MCP tools');
    case 'deferred_system_tools':
      return tr('延迟系统工具', 'Deferred system tools');
    default:
      return tr('其他', 'Other');
  }
}

/** One-line explanation shown when hovering a category label. */
export function contextCategoryDescription(id: DashboardContextCategoryId): string {
  switch (id) {
    case 'system_prompt':
      return tr('每轮都会带上的基础指令', 'Base instructions sent with every turn');
    case 'system_tools':
      return tr('内置工具（读写文件、执行命令等）的定义', 'Definitions of built-in tools such as file edits and commands');
    case 'mcp_tools':
      return tr('已加载的 MCP 工具定义', 'Definitions of loaded MCP tools');
    case 'mcp_instructions':
      return tr('MCP 服务附带的使用说明', 'Usage notes provided by MCP servers');
    case 'skills':
      return tr('已加载技能的说明', 'Descriptions of loaded skills');
    case 'memory':
      return tr('记忆文件的内容', 'Contents of memory files');
    case 'messages':
      return tr('对话里的消息、回复和工具往返', 'Messages, replies and tool round-trips');
    case 'autocompact_buffer':
      return tr('为自动压缩预留的空间，用到这里会触发压缩', 'Reserved for auto-compact; reaching it triggers compaction');
    case 'free':
      return tr('还能继续使用的空间', 'Space still available');
    case 'deferred_mcp_tools':
    case 'deferred_system_tools':
      return tr('按需加载，用到时才进入上下文，目前不占用', 'Loaded on demand; not in the context until used');
    default:
      return tr('未归类的部分', 'Uncategorized');
  }
}

/**
 * Share of the window with one decimal, like "62.3%". Tiny but non-zero shares read "<0.1%"
 * rather than a misleading "0.0%". Deferred items are not in the context, so they have none.
 */
export function formatContextShare(
  tokens: number,
  denominator: number | null,
  locale: Locale = getLocale(),
): string | null {
  if (!denominator || denominator <= 0 || !validDashboardNumber(tokens)) return null;
  const share = Math.max(0, Math.min(100, (tokens / denominator) * 100));
  if (tokens > 0 && share < 0.05) return '<0.1%';
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(share)}%`;
}

export function messagePartLabel(id: ContextMessagePartId): string {
  switch (id) {
    case 'user':
      return tr('用户消息', 'User messages');
    case 'assistant':
      return tr('助手回复', 'Assistant replies');
    case 'tool_call':
      return tr('工具调用', 'Tool calls');
    case 'tool_result':
      return tr('工具结果', 'Tool results');
    default:
      return tr('附件', 'Attachments');
  }
}

export interface ContextBreakdownSegment {
  category: DashboardContextCategory;
  width: number;
}

export interface ContextMessageMixSegment {
  id: ContextMessagePartId;
  tokens: number;
  label: string;
  width: number;
}

export type AutoCompactWindowOption = {
  mode: 'default' | 'off' | 'window';
  window_tokens?: number | null;
};

export interface EffectiveContextWindow {
  modelWindowTokens: number | null;
  effectiveWindowTokens: number | null;
  usingCustomThreshold: boolean;
}

// Keep in sync with AutoCompactController in coordinator/src/auto-compact.ts.
export const HOST_AUTO_COMPACT_TRIGGER_RATIO = 0.95;

export function resolveEffectiveContextWindow(
  modelWindowTokens: number | null | undefined,
  autoCompact?: AutoCompactWindowOption | null,
): EffectiveContextWindow {
  const modelWindow = finite(modelWindowTokens) && modelWindowTokens > 0
    ? Math.round(modelWindowTokens)
    : null;
  const customThreshold =
    autoCompact?.mode === 'window' && finite(autoCompact.window_tokens) && autoCompact.window_tokens >= 16_000
      ? Math.round(autoCompact.window_tokens)
      : null;
  const usingCustomThreshold =
    customThreshold !== null && (modelWindow === null || customThreshold < modelWindow);
  return {
    modelWindowTokens: modelWindow,
    effectiveWindowTokens: usingCustomThreshold ? customThreshold : modelWindow,
    usingCustomThreshold,
  };
}

export function contextMeterValues(
  context: DashboardReading['context'] | undefined,
  { effectiveWindowTokens, usingCustomThreshold }: EffectiveContextWindow,
) {
  const known = context?.quality !== 'unavailable';
  const used = known && finite(context?.used_tokens) ? context.used_tokens : null;
  // Provider percentages refer to the native window only.
  const reportedPercent = !usingCustomThreshold && known && finite(context?.used_percent)
    ? context.used_percent
    : null;
  const derivedPercent = used !== null && effectiveWindowTokens && effectiveWindowTokens > 0
    ? Math.min(100, (used / effectiveWindowTokens) * 100)
    : null;
  const percent = reportedPercent ?? derivedPercent;
  const usedText = formatCompactTokens(used);
  const capacityText = formatCompactTokens(effectiveWindowTokens);
  return {
    percent,
    percentText: percent === null ? '—' : formatDashboardNumber(percent, usingCustomThreshold ? 0 : 1) + '%',
    usedText,
    capacityText,
    tokenText: used !== null || effectiveWindowTokens !== null ? usedText + ' / ' + capacityText : '',
    hasValue: percent !== null || used !== null,
  };
}

export interface ContextBreakdownModel {
  modelWindowTokens: number | null;
  usingCustomThreshold: boolean;
  categories: DashboardContextCategory[];
  used: number | null;
  denominator: number | null;
  percent: number | null;
  segments: ContextBreakdownSegment[];
  allEstimated: boolean;
  messageParts: Array<{ id: ContextMessagePartId; tokens: number; label: string }>;
  messageMixSegments: ContextMessageMixSegment[];
  hasDetails: boolean;
  /** Categories occupying the window, in display order. */
  usedCategories: DashboardContextCategory[];
  /** Auto-compact buffer and free space. */
  reserveCategories: DashboardContextCategory[];
  /** Loaded on demand; listed but never counted against the window. */
  deferredCategories: DashboardContextCategory[];
  /** Tokens left before auto-compact triggers, for a custom threshold or provider-reported buffer. */
  untilAutoCompact: number | null;
}

/** Pure view-model builder for context breakdown bars, category rows, and message mix strips. */
export function buildContextBreakdownModel(input: {
  breakdown?: DashboardContextBreakdown | null;
  usedTokens?: number | null;
  windowTokens?: number | null;
  autoCompact?: AutoCompactWindowOption | null;
}): ContextBreakdownModel {
  const { breakdown = null, usedTokens = null, windowTokens = null } = input;
  const reported = breakdown?.categories ?? [];
  const { modelWindowTokens, effectiveWindowTokens, usingCustomThreshold } =
    resolveEffectiveContextWindow(windowTokens, input.autoCompact);
  const used = finite(usedTokens) ? Math.round(usedTokens) : null;
  let customRemaining: number | null = null;
  let rows = reported;
  if (usingCustomThreshold && effectiveWindowTokens !== null) {
    rows = reported.filter(({ kind }) => kind !== 'free' && kind !== 'buffer');
    const usedTotal = used ?? rows.reduce(
      (sum, { kind, tokens }) => kind === 'used' && finite(tokens) ? sum + tokens : sum,
      0,
    );
    const triggerAt = Math.floor(effectiveWindowTokens * HOST_AUTO_COMPACT_TRIGGER_RATIO);
    customRemaining = Math.max(0, triggerAt - usedTotal);
    const bufferTokens = Math.max(0, effectiveWindowTokens - Math.max(triggerAt, usedTotal));
    if (customRemaining > 0) {
      rows.push({ id: 'free', tokens: customRemaining, kind: 'free', quality: 'estimated' });
    }
    if (bufferTokens > 0) {
      rows.push({ id: 'autocompact_buffer', tokens: bufferTokens, kind: 'buffer', quality: 'estimated' });
    }
  }
  const categories = orderContextBreakdownCategories(rows);
  const nonDeferredTotal = categories.reduce(
    (sum, category) =>
      category.kind === 'deferred'
        ? sum
        : sum + (validDashboardNumber(category.tokens) ? category.tokens : 0),
    0,
  );
  const denominator = effectiveWindowTokens ?? (nonDeferredTotal > 0 ? Math.round(nonDeferredTotal) : null);
  const barDenominator = Math.max(denominator ?? 0, nonDeferredTotal);
  const percent =
    used !== null && denominator && denominator > 0
      ? Math.min(100, Math.round((used / denominator) * 100))
      : null;

  const segments: ContextBreakdownSegment[] = categories
    .filter(
      (category) =>
        validDashboardNumber(category.tokens) &&
        category.tokens > 0 &&
        category.kind !== 'deferred',
    )
    .map((category) => ({
      category,
      width: barDenominator > 0 ? (category.tokens / barDenominator) * 100 : 0,
    }));

  const allEstimated =
    reported.length > 0 && reported.every((category) => category.quality === 'estimated');

  const details = breakdown?.details;
  const messageBreakdown = details?.message_breakdown;
  const rawMessageRows: Array<[ContextMessagePartId, number]> = messageBreakdown
    ? [
        ['user', messageBreakdown.user_tokens],
        ['assistant', messageBreakdown.assistant_tokens],
        ['tool_call', messageBreakdown.tool_call_tokens],
        ['tool_result', messageBreakdown.tool_result_tokens],
        ['attachment', messageBreakdown.attachment_tokens],
      ]
    : [];

  const messageParts = rawMessageRows
    .filter(([, tokens]) => validDashboardNumber(tokens) && tokens > 0)
    .map(([id, tokens]) => ({ id, tokens, label: messagePartLabel(id) }));

  const messageMixTotal = rawMessageRows.reduce(
    (sum, [, raw]) => sum + (validDashboardNumber(raw) && raw > 0 ? raw : 0),
    0,
  );
  const messageMixSegments: ContextMessageMixSegment[] = messageBreakdown
    ? rawMessageRows.map(([id, raw]) => {
        const tokens = validDashboardNumber(raw) && raw > 0 ? raw : 0;
        return {
          id,
          tokens,
          label: messagePartLabel(id),
          width:
            messageMixTotal > 0 ? Math.max(0, Math.min(100, (tokens / messageMixTotal) * 100)) : 0,
        };
      })
    : [];

  const hasDetails = Boolean(
    details &&
      ((details.mcp_tools?.length ?? 0) > 0 ||
        (details.memory_files?.length ?? 0) > 0 ||
        details.skills ||
        messageParts.length > 0),
  );

  const usedCategories = categories.filter((category) => category.kind === 'used');
  const reserveCategories = categories.filter(
    (category) => category.kind === 'buffer' || category.kind === 'free',
  );
  const deferredCategories = categories.filter((category) => category.kind === 'deferred');
  const buffer = categories.find((category) => category.kind === 'buffer');
  const free = categories.find((category) => category.kind === 'free');
  const reportedRemaining =
    buffer && validDashboardNumber(buffer.tokens) && buffer.tokens > 0 && free && validDashboardNumber(free.tokens)
      ? Math.max(0, Math.round(free.tokens))
      : null;

  return {
    categories,
    used,
    denominator,
    percent,
    segments,
    allEstimated,
    messageParts,
    messageMixSegments,
    hasDetails,
    usedCategories,
    reserveCategories,
    deferredCategories,
    modelWindowTokens,
    usingCustomThreshold,
    untilAutoCompact: customRemaining ?? reportedRemaining,
  };
}
