import { Fragment, useMemo } from 'react';
import { t as tr } from './lib-i18n.ts';
import type { DashboardSnapshot } from '../../contracts/src/dashboard.ts';
import {
  minimaxWeeklyFirst,
  quotaCompactSegments,
  quotaDisplayViews,
  quotaLevel,
  quotaResetPending,
} from './lib-quota-presentation.ts';
import { antigravityCompactQuotaSegments } from './lib-antigravity-quota.ts';
import { clawdMood, clawdRelativeSpeed, clawdStride, speedMascot } from './lib-clawd.ts';
import {
  contextMeterValues,
  resolveEffectiveContextWindow,
  type AutoCompactWindowOption,
  CONTEXT_PROVIDER_NAMES,
  formatCompactTokens,
  formatDashboardNumber,
  initializingContextNote,
  quotaMessage,
  quotaTemporarilyUnavailable,
  shouldShowQuotaSection,
  summarizeDashboardCache,
  validDashboardNumber,
  type DashboardCacheSummary,
  type DashboardReading,
} from './lib-dashboard-reading.ts';
import { ContextBreakdownPanel } from './ui-context-breakdown.tsx';
import { AntigravityQuota } from './ui-dashboard-antigravity.tsx';
import { QuotaRatioRow } from './ui-dashboard-quota-row.tsx';
import { MascotBadge, SpeedTrail } from './ui-dashboard-speed.tsx';
import { SmoothHeight } from './ui-smooth-height.tsx';
import './styles-dashboard.css';

export {
  CONTEXT_PROVIDER_NAMES,
  formatCompactTokens,
  formatDashboardNumber,
  initializingContextNote,
  quotaMessage,
  quotaTemporarilyUnavailable,
  shouldShowQuotaSection,
  summarizeDashboardCache,
  type DashboardCacheSummary,
};

/** Completed model calls the status-bar speed averages over, weighted by their output tokens. */
const RECENT_SPEED_CALLS = 5;

export const finite = validDashboardNumber;

export function RefreshIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M20 11a8 8 0 0 0-14.6-4.4M4 4v4h4m-4 5a8 8 0 0 0 14.6 4.4M20 20v-4h-4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export interface DashboardQuotaStatus {
  busy: boolean;
  quota?: DashboardSnapshot['quota'];
  error?: string;
}

export interface DashboardDerivedInput {
  autoCompact?: AutoCompactWindowOption | null;
  /** Known conversation provider before the first snapshot arrives. */
  provider?: string;
  /** The conversation view knows whether the current turn is still active. */
  active?: boolean;
  /** Reference clock for relative ages, reset countdowns and mascot mood. */
  now?: number;
  /** The surface is hidden, off screen, or its last read failed. */
  stale?: boolean;
  /** The first snapshot for this scope has not arrived yet. */
  loading?: boolean;
  /** Last read failure, kept for the settled quota note. */
  error?: string;
  /** There is no request scope at all, so nothing can ever load. */
  unscoped?: boolean;
  /** Manual quota refresh state for this scope. */
  quotaStatus?: DashboardQuotaStatus;
  /** Off-screen surfaces rest the mascot instead of animating it. */
  onScreen?: boolean;
}

/**
 * Derives all dashboard status-bar and popover metrics once from a single reading.
 * Missing values remain `null` and render as em dashes rather than fabricated zeros.
 */
export function useDashboardDerived(
  data: DashboardReading | undefined,
  input: DashboardDerivedInput = {},
) {
  const {
    provider,
    autoCompact,
    active = false,
    now = Date.now(),
    stale = false,
    loading = false,
    error,
    unscoped = false,
    quotaStatus,
    onScreen = true,
  } = input;

  const context = data?.context;
  const speed = data?.speed;
  const quota = data?.quota ?? quotaStatus?.quota;
  const effectiveModel = data?.model ?? null;
  const effectiveProvider = data?.provider ?? provider;
  const isAntigravity = effectiveProvider === 'antigravity';
  const isCodex = effectiveProvider === 'codex';

  const contextWindow = resolveEffectiveContextWindow(context?.window_tokens, autoCompact);
  const {
    percent: contextPercent,
    percentText: contextPercentText,
    tokenText: contextTokenText,
    hasValue: contextHasValue,
  } = contextMeterValues(context, contextWindow);
  const modelCapacity = contextWindow.usingCustomThreshold && contextWindow.modelWindowTokens
    ? formatCompactTokens(contextWindow.modelWindowTokens)
    : null;
  const contextWindowNote = modelCapacity
    ? tr(`自动压缩阈值 · 模型窗口 ${modelCapacity}`, `Auto-compact threshold · ${modelCapacity} model`)
    : null;
  const contextLevel = contextPercent === null ? 'unknown' : quotaLevel(contextPercent);
  const contextStale = stale || !!context?.stale;
  const initialContextPhase = data?.context_phase;
  const contextCompaction =
    !contextHasValue && (context?.reason === 'compacting' || context?.reason === 'compacted')
      ? context.reason
      : null;
  const contextCompactText =
    contextCompaction === 'compacted'
      ? tr('已压缩', 'Compacted')
      : contextCompaction === 'compacting'
        ? tr('压缩中', 'Compacting')
        : !contextHasValue && initialContextPhase === 'initializing'
          ? tr('初始化中', 'Initializing')
          : !contextHasValue && initialContextPhase === 'unavailable'
            ? tr('待初始化', 'Not initialized')
            : contextPercentText;
  const contextNote =
    initialContextPhase === 'initial' && contextHasValue
      ? null
      : initialContextPhase === 'initializing' && !contextHasValue
        ? initializingContextNote(effectiveProvider)
        : initialContextPhase === 'unavailable' && !contextHasValue
          ? tr(
              '初始上下文尚未就绪，可以继续发送消息。',
              'Initial context is not ready. You can still send a message.',
            )
          : contextCompaction === 'compacted'
            ? tr('已压缩，等待更新用量', 'Compacted; waiting for updated usage')
            : contextCompaction === 'compacting'
              ? tr('正在压缩上下文', 'Compacting context')
              : !contextHasValue
                ? loading
                  ? tr('读取中', 'Loading')
                  : context?.reason === 'model_changed'
                    ? tr(
                        '已切换模型，发送下一条消息后更新',
                        'Model changed; updates on the next message',
                      )
                    : unscoped || data?.session_id === null
                      ? tr('尚未开始', 'Not started')
                      : active
                        ? tr('正在等待本轮用量', "Waiting for this turn's usage")
                        : tr('暂不可用', 'Unavailable')
                : null;

  const speedKnown = speed?.quality !== 'unavailable' && finite(speed?.tokens_per_second);
  const previousSpeed = speedKnown && (!!speed?.stale || stale);
  const speedSamples = (speed?.samples ?? [])
    .map((sample) => sample.tokens_per_second)
    .filter((value) => finite(value));
  const latestSpeed = speedSamples.at(-1) ?? (speedKnown ? speed!.tokens_per_second! : null);
  const recentAverageSpeed = speedSamples.length
    ? speedSamples.reduce((sum, value) => sum + value, 0) / speedSamples.length
    : speedKnown
      ? speed!.tokens_per_second!
      : null;
  const speedAverageLabel = isAntigravity
    ? tr('近期平均', 'Recent average')
    : isCodex && previousSpeed
      ? tr('上次平均', 'Last measured turn average')
      : tr('本轮平均', 'Turn average');
  const speedAverageValue = isAntigravity
    ? recentAverageSpeed
    : speedKnown && (!isCodex || speedSamples.length > 0)
      ? speed!.tokens_per_second!
      : null;
  const peakSpeed = speedSamples.length ? Math.max(...speedSamples) : isCodex ? null : latestSpeed;
  const recentCalls = (isAntigravity ? [] : (speed?.samples ?? []))
    .filter(
      (sample) =>
        finite(sample.tokens_per_second) &&
        sample.tokens_per_second > 0 &&
        finite(sample.output_tokens) &&
        sample.output_tokens > 0,
    )
    .slice(-RECENT_SPEED_CALLS);
  const recentSeconds = recentCalls.reduce(
    (sum, sample) => sum + sample.output_tokens / sample.tokens_per_second,
    0,
  );
  const recentWeightedSpeed =
    recentSeconds > 0
      ? recentCalls.reduce((sum, sample) => sum + sample.output_tokens, 0) / recentSeconds
      : null;
  const barSpeed = recentWeightedSpeed ?? latestSpeed;
  const formatSpeed = (value: number) => formatDashboardNumber(value);
  const speedCompact = barSpeed !== null ? `${formatSpeed(barSpeed)} tok/s` : '—';
  const speedTitle =
    speedSamples.length && !(isCodex && previousSpeed)
      ? tr('最新速度', 'Latest speed')
      : tr('上次输出速度', 'Last output speed');
  const lastCall = speed?.samples?.at(-1);
  const latestTokens = lastCall?.output_tokens ?? speed?.output_tokens;
  const latestSeconds =
    lastCall && lastCall.tokens_per_second > 0
      ? lastCall.output_tokens / lastCall.tokens_per_second
      : finite(speed?.duration_ms)
        ? speed.duration_ms / 1000
        : null;
  const speedDetail =
    isCodex && latestSpeed !== null && finite(latestTokens) && finite(latestSeconds)
      ? tr(
          '可测输出 {0} tok ÷ 生成时长 {1} s',
          '{0} measured output tokens over {1} s',
          { 0: formatDashboardNumber(latestTokens, 0), 1: formatDashboardNumber(latestSeconds, 3) },
        )
      : undefined;
  const recentSpeedDetail =
    isCodex && recentWeightedSpeed !== null
      ? tr(
          '最近 {0} 次可测调用的非推理输出（文字与工具参数）总量 ÷ 对应生成总时长',
          'Non-reasoning output (text and tool arguments) divided by generation time over the last {0} calls',
          { 0: recentCalls.length },
        )
      : speedDetail;

  const rawQuotaWindows = useMemo(() => quota?.windows ?? [], [quota?.windows]);
  const weeklyFirst = minimaxWeeklyFirst(effectiveProvider, effectiveModel);
  const views = quotaDisplayViews(rawQuotaWindows, weeklyFirst);
  const antigravityQuota = isAntigravity && views.some((view) => view.kind === 'ratio');
  const quotaSegments = antigravityQuota
    ? antigravityCompactQuotaSegments(rawQuotaWindows, effectiveModel, now)
    : quotaCompactSegments(rawQuotaWindows, now, effectiveProvider, weeklyFirst);
  const quotaStale = stale || !!quota?.stale || !!quotaStatus?.error;
  const showQuota = shouldShowQuotaSection({
    quota,
    provider: effectiveProvider,
    viewCount: views.length,
  });
  const retryAt =
    quota?.reason === 'rate_limited' && quota.retry_after ? Date.parse(quota.retry_after) : NaN;
  const quotaRateLimited = Number.isFinite(retryAt) && retryAt > now;
  const quotaBusy = !!quotaStatus?.busy || !!quota?.refreshing;
  const quotaLoading = quotaBusy || loading || (!data && !unscoped && !error);
  const allQuotaPending =
    quotaSegments.length === 0 || quotaSegments.every((segment) => segment.pending);
  const quotaCompactFallback =
    showQuota && allQuotaPending
      ? quota?.reason === 'auth_required'
        ? effectiveProvider === 'minimax' ? tr('检查订阅 Key', 'Check plan key') : tr('额度 未登录', 'Quota signed out')
        : quota?.reason === 'permission_required'
          ? tr('额度 无权限', 'Quota no access')
          : quota?.reason === 'node_disconnected'
            ? tr('节点离线', 'Node offline')
            : null
      : null;

  const cacheSummary = summarizeDashboardCache(data?.cache, {
    modelChanged: context?.reason === 'model_changed',
    surfaceStale: stale,
  });

  const contextSpoken =
    contextCompactText && contextCompactText !== '—' ? contextCompactText : tr('暂无读数', 'no reading yet');
  const usageLabel = [
    tr('会话用量', 'Conversation usage'),
    `${tr('上下文', 'Context')} ${contextSpoken}`,
    ...(quotaCompactFallback
      ? [quotaCompactFallback]
      : quotaSegments.map((segment) =>
          [segment.spoken, segment.reset].filter(Boolean).join(' · '),
        )),
    `${tr('输出速度', 'Output speed')} ${speedCompact}`,
  ]
    .filter((part): part is string => !!part)
    .join(' · ');

  const planNote = effectiveProvider === 'minimax' && (quota?.reason === 'auth_required' || quota?.reason === 'permission_required')
    ? tr('请核对执行节点的 M Plan 订阅 Key 和站点。原有登录不受影响。', 'Check the M Plan key and region on the execution node. Your sign-in is unchanged.')
    : null;
  const rawQuotaNote = quotaStatus?.error ?? error ?? planNote ?? quotaMessage(quota);
  const retainedNote = views.length > 0 && quota?.stale
    ? tr('当前显示的额度包含上次读数', 'Includes previously recorded quota values.')
    : '';
  const quotaNoteText = !views.length && quotaLoading
    ? ''
    : [rawQuotaNote, retainedNote].filter(Boolean).join(' · ');

  const hasContextBarReading =
    contextPercent !== null ||
    contextCompaction !== null ||
    initialContextPhase === 'initializing' ||
    initialContextPhase === 'unavailable';
  const hasSpeedBarReading = latestSpeed !== null;
  const hasUrgentQuotaAlert =
    Boolean(quotaCompactFallback) || quotaSegments.some((segment) => segment.level === 'full');
  const quotaAlertLevel = hasUrgentQuotaAlert
    ? 'full'
    : quotaSegments.some((segment) => segment.level === 'high')
      ? 'high'
      : undefined;
  // Every provider collapses to quiet icons until the conversation produces its first real
  // reading (context or speed), unless an urgent quota/auth warning needs attention.
  const compactEmpty = !hasContextBarReading && !hasSpeedBarReading && !hasUrgentQuotaAlert;

  const speedRelative = clawdRelativeSpeed(speedSamples);
  const clawd = {
    mascot: speedMascot(effectiveProvider),
    mood: onScreen
      ? clawdMood({ active, relative: speedRelative, observedAt: speed?.observed_at, now })
      : ('idle' as const),
    stride: clawdStride(speedRelative),
  };

  return {
    now,
    data,
    context,
    ...contextWindow,
    contextWindowNote,
    autoCompact: autoCompact ?? null,
    speed,
    quota,
    model: effectiveModel,
    snapshotProvider: effectiveProvider,
    effectiveProvider,
    isAntigravity,
    isCodex,
    contextPercent,
    contextPercentText,
    contextTokenText,
    contextLevel,
    contextStale,
    contextNote,
    contextCompactText,
    hasContextBarReading,
    speedKnown,
    previousSpeed,
    speedSamples,
    latestSpeed,
    recentAverageSpeed,
    peakSpeed,
    speedAverageLabel,
    speedAverageValue,
    barSpeed,
    speedCompact,
    speedTitle,
    speedDetail,
    recentSpeedDetail,
    formatSpeed,
    hasSpeedBarReading,
    clawd,
    rawQuotaWindows,
    views,
    antigravityQuota,
    quotaSegments,
    quotaStale,
    showQuota,
    retryAt,
    quotaRateLimited,
    quotaBusy,
    quotaLoading,
    allQuotaPending,
    quotaCompactFallback,
    quotaNoteText,
    cacheSummary,
    hasUrgentQuotaAlert,
    quotaAlertLevel,
    compactEmpty,
    usageLabel,
  };
}

export type DashboardDerived = ReturnType<typeof useDashboardDerived>;

/** Keep the status popover compact while making custom-window details available on demand. */
export function AutoCompactDetails({ derived }: { derived: DashboardDerived }) {
  if (!derived.usingCustomThreshold || derived.contextPercent === null) return null;
  return (
    <details className="dashboard-auto-compact">
      <summary title={derived.contextWindowNote ?? undefined}>
        {tr('上下文', 'Context')} {derived.contextPercentText} · {derived.contextTokenText}
      </summary>
      <DashboardContextSection derived={derived} />
    </details>
  );
}

export interface DashboardContextSectionProps {
  derived: DashboardDerived;
  variant?: 'popover' | 'sidebar';
}

/** Context section: segmented breakdown when available, or classic compact progress row otherwise. */
export function DashboardContextSection({ derived, variant = 'popover' }: DashboardContextSectionProps) {
  const {
    context,
    contextPercent,
    contextPercentText,
    contextTokenText,
    contextLevel,
    contextStale,
    contextNote,
  } = derived;
  const hasBreakdown = Boolean(context?.breakdown && context.breakdown.categories.length > 0);

  return (
    <section className="dashboard-section" aria-label={tr('当前上下文', 'Current context')}>
      {hasBreakdown ? (
        <>
          <ContextBreakdownPanel
            variant={variant}
            breakdown={context?.breakdown ?? null}
            usedTokens={context?.used_tokens ?? null}
            windowTokens={context?.window_tokens ?? null}
            autoCompact={derived.autoCompact}
            stale={contextStale}
          />
          {contextNote && <p className="dashboard-note">{contextNote}</p>}
        </>
      ) : (
        <>
          <div className="dashboard-usage-row">
            <span className="dashboard-usage-row-label">{tr('上下文', 'Context')}</span>
            {contextPercent !== null ? (
              <div
                className="dashboard-track"
                data-level={contextLevel}
                data-stale={contextStale ? 'true' : undefined}
                aria-hidden="true"
              >
                <i style={{ width: `${contextPercent}%` }} />
              </div>
            ) : (
              <span className="dashboard-track-empty" aria-hidden="true" />
            )}
            <strong
              className="dashboard-usage-row-value"
              data-level={contextLevel === 'unknown' ? undefined : contextLevel}
              title={tr('已用', 'Used')}
            >
              {contextPercentText}
            </strong>
            <span className="dashboard-usage-row-meta">{contextTokenText}</span>
          </div>
          {derived.contextWindowNote && <p className="dashboard-note">{derived.contextWindowNote}</p>}
          {contextNote && <p className="dashboard-note">{contextNote}</p>}
        </>
      )}
    </section>
  );
}

export interface DashboardQuotaSectionProps {
  derived: DashboardDerived;
  canRefresh?: boolean;
  onRefresh?: () => void;
}

/** Account allowance: grouped Antigravity families or standard ratio/amount rows. */
export function DashboardQuotaSection({
  derived,
  canRefresh = false,
  onRefresh,
}: DashboardQuotaSectionProps) {
  const {
    antigravityQuota,
    rawQuotaWindows,
    views,
    now,
    model,
    snapshotProvider,
    quotaStale,
    quotaBusy,
    quotaRateLimited,
    allQuotaPending,
    quotaNoteText,
  } = derived;
  const showStatusBadge = quotaBusy || (quotaRateLimited && allQuotaPending);

  return (
    <section className="dashboard-section" aria-label={tr('账号额度', 'Account allowance')}>
      <div className="dashboard-section-head">
        <h4>{snapshotProvider === 'minimax' ? tr('M Plan 余量', 'M Plan remaining') : tr('账号额度', 'Account allowance')}</h4>
        <div className="dashboard-panel-actions" style={{ gap: '4px' }}>
          <span
            className="dashboard-quota-status"
            data-visible={showStatusBadge ? 'true' : undefined}
            data-busy={quotaBusy ? 'true' : undefined}
            aria-live="polite"
            aria-hidden={!showStatusBadge || undefined}
          >
            {quotaBusy ? (
              <>
                {!canRefresh && <RefreshIcon />}
                <span>{tr('更新中', 'Updating')}</span>
              </>
            ) : quotaRateLimited && allQuotaPending ? (
              <span>{tr('查询受限', 'Rate limited')}</span>
            ) : null}
          </span>
          {canRefresh && (
            <button
              type="button"
              className="dashboard-icon-button"
              aria-label={tr('刷新账号额度', 'Refresh account quota')}
              title={tr('刷新账号额度', 'Refresh account quota')}
              aria-busy={quotaBusy || undefined}
              disabled={quotaBusy}
              onClick={onRefresh}
            >
              <RefreshIcon />
            </button>
          )}
        </div>
      </div>
      <SmoothHeight className="dashboard-quota-rows">
        {antigravityQuota ? (
          <AntigravityQuota
            windows={rawQuotaWindows}
            model={model}
            now={now}
            stale={quotaStale}
          />
        ) : (
          <>
            {views.length === 0 && <p className="dashboard-empty-value">—</p>}
            {views.map((view) => {
              const pendingReset = quotaResetPending(view, now);
              const level = pendingReset ? 'normal' : view.level;
              const valueLevel = level === 'normal' ? undefined : level;
              if (view.kind === 'amount')
                return (
                  <div
                    className="dashboard-usage-row dashboard-quota-row dashboard-amount-row"
                    key={view.id}
                    data-quota-id={view.id}
                    data-level={level}
                  >
                    <span className="dashboard-usage-row-label" title={view.label}>
                      {view.rowLabel}
                    </span>
                    <strong className="dashboard-usage-row-value" data-level={valueLevel}>
                      {view.text}
                    </strong>
                    {view.detail && <p className="dashboard-quota-detail">{view.detail}</p>}
                  </div>
                );
              return (
                <QuotaRatioRow
                  key={view.id}
                  view={view}
                  now={now}
                  stale={quotaStale}
                  provider={snapshotProvider}
                />
              );
            })}
          </>
        )}
      </SmoothHeight>
      {quotaNoteText && (
        <p className="dashboard-note" role="status">
          {quotaNoteText}
        </p>
      )}
    </section>
  );
}

export interface DashboardCacheSectionProps {
  derived: DashboardDerived;
  /** Explain an empty reading instead of omitting the section (status-bar popover). */
  showEmpty?: boolean;
}

/** Prompt-cache hit rate for the latest turn and current continuous native context. */
export function DashboardCacheSection({ derived, showEmpty = false }: DashboardCacheSectionProps) {
  const { cacheSummary } = derived;
  const reading = cacheSummary.reading;
  if (!cacheSummary.hasValue || !reading) {
    if (!showEmpty) return null;
    return (
      <section
        className="dashboard-section dashboard-cache-section"
        aria-label={tr('提示词缓存命中率', 'Prompt cache hit rate')}
      >
        <div className="dashboard-section-head">
          <h4>{tr('缓存命中率', 'Prompt cache')}</h4>
        </div>
        <p className="dashboard-note" role="status">
          {cacheSummary.modelChanged
            ? tr(
                '已切换模型，新模型首轮需要重新建立缓存，完成后显示',
                'Model switched; the new model rebuilds its cache on the first turn',
              )
            : tr('完成一轮对话后显示缓存命中率', 'Shows after the first completed turn')}
        </p>
      </section>
    );
  }

  const rows: Array<{
    id: string;
    label: string;
    percent: number;
    read: number;
    write: number;
    fresh: number;
  }> = [
    ...(cacheSummary.lastTurnPercent !== null
      ? [
          {
            id: 'last_turn',
            label: tr('本轮命中', 'This turn'),
            percent: cacheSummary.lastTurnPercent,
            read: reading.last_turn.cache_read_tokens,
            write: reading.last_turn.cache_write_tokens,
            fresh: reading.last_turn.input_tokens,
          },
        ]
      : []),
    ...(cacheSummary.sessionPercent !== null
      ? [
          {
            id: 'session',
            label: tr('本段累计', 'Session'),
            percent: cacheSummary.sessionPercent,
            read: reading.session.cache_read_tokens,
            write: reading.session.cache_write_tokens,
            fresh: reading.session.input_tokens,
          },
        ]
      : []),
  ];

  if (rows.length === 0) return null;

  return (
    <section
      className="dashboard-section dashboard-cache-section"
      aria-label={tr('提示词缓存命中率', 'Prompt cache hit rate')}
    >
      <div className="dashboard-section-head">
        <h4>{tr('缓存命中率', 'Prompt cache')}</h4>
        {reading.session.calls > 0 ? (
          <span className="dashboard-cache-calls">
            {tr(`${reading.session.calls} 次调用`, `${reading.session.calls} calls`)}
          </span>
        ) : null}
      </div>
      {rows.map((row) => {
        const cacheLevel = row.percent >= 70 ? 'good' : row.percent < 30 ? 'low' : 'mid';
        return (
          <Fragment key={row.id}>
            <div
              className="dashboard-usage-row"
              title={tr(
                `${row.label}：读 ${formatCompactTokens(row.read)} · 写 ${formatCompactTokens(row.write)} · 新 ${formatCompactTokens(row.fresh)}`,
                `${row.label}: read ${formatCompactTokens(row.read)} · write ${formatCompactTokens(row.write)} · new ${formatCompactTokens(row.fresh)}`,
              )}
            >
              <span className="dashboard-usage-row-label">{row.label}</span>
              <div
                className="dashboard-track"
                data-cache-level={cacheLevel}
                data-stale={cacheSummary.stale ? 'true' : undefined}
                aria-hidden="true"
              >
                <i style={{ width: `${row.percent}%` }} />
              </div>
              <strong
                className="dashboard-usage-row-value"
                data-cache-level={cacheLevel === 'mid' ? undefined : cacheLevel}
              >
                {`${formatDashboardNumber(row.percent, 0)}%`}
              </strong>
              <span className="dashboard-usage-row-meta">
                {tr(`读 ${formatCompactTokens(row.read)}`, `R ${formatCompactTokens(row.read)}`)}
              </span>
            </div>
            <div className="dashboard-cache-tokens">
              <span>{tr(`读 ${formatCompactTokens(row.read)}`, `Read ${formatCompactTokens(row.read)}`)}</span>
              <span>{tr(`写 ${formatCompactTokens(row.write)}`, `Write ${formatCompactTokens(row.write)}`)}</span>
              <span>{tr(`新 ${formatCompactTokens(row.fresh)}`, `New ${formatCompactTokens(row.fresh)}`)}</span>
            </div>
          </Fragment>
        );
      })}
      {cacheSummary.staleNote && (
        <p className="dashboard-note" role="status">
          {cacheSummary.staleNote}
        </p>
      )}
    </section>
  );
}

export interface DashboardSpeedSectionProps {
  derived: DashboardDerived;
}

/** Pixel mascot, headline tok/s, per-call trail, and average / output / peak stats. */
export function DashboardSpeedSection({ derived }: DashboardSpeedSectionProps) {
  const {
    clawd,
    speed,
    speedTitle,
    latestSpeed,
    formatSpeed,
    speedDetail,
    speedSamples,
    speedAverageLabel,
    speedAverageValue,
    isCodex,
    speedKnown,
    previousSpeed,
    peakSpeed,
  } = derived;

  return (
    <section
      className="dashboard-section dashboard-speed-section"
      aria-label={tr('上次输出速度', 'Last output speed')}
    >
      <div className="dashboard-speed">
        <div className="dashboard-speed-main">
          <div className="dashboard-section-head">
            <h4 className="dashboard-speed-title">
              <MascotBadge mascot={clawd.mascot} mood="idle" stride={clawd.stride} />
              {speedTitle}
            </h4>
          </div>
          <div
            className="dashboard-speed-value"
            data-empty={latestSpeed === null ? 'true' : undefined}
          >
            <strong title={speedDetail}>
              {latestSpeed !== null ? formatSpeed(latestSpeed) : '—'}
            </strong>{' '}
            <small>tok/s</small>
          </div>
        </div>
        <SpeedTrail
          samples={speedSamples}
          mascot={clawd.mascot}
          mood={clawd.mood}
          stride={clawd.stride}
        />
      </div>
      <dl className="dashboard-speed-stats">
        <div>
          <dt
            title={
              isCodex
                ? tr(
                    '可测速响应的非推理输出总量 ÷ 对应文本计速总时长',
                    'Non-reasoning output across measured calls divided by their total measured text time',
                  )
                : undefined
            }
          >
            {speedAverageLabel}
          </dt>
          <dd>
            {speedAverageValue !== null ? (
              <>
                {formatSpeed(speedAverageValue)}
                <small> tok/s</small>
              </>
            ) : (
              '—'
            )}
          </dd>
        </div>
        <div>
          <dt>
            {isCodex && speedKnown
              ? previousSpeed
                ? tr('上次计速输出', 'Last measured output')
                : tr('计速输出', 'Measured output')
              : tr('输出', 'Output')}
          </dt>
          <dd
            title={
              isCodex && finite(speed?.output_tokens)
                ? `${formatDashboardNumber(speed.output_tokens, 0)} tok`
                : undefined
            }
          >
            {finite(speed?.output_tokens) ? (
              <>
                {formatCompactTokens(speed.output_tokens)}
                <small> tok</small>
              </>
            ) : (
              '—'
            )}
          </dd>
        </div>
        <div>
          <dt
            title={
              isCodex && speedSamples.length
                ? tr(
                    '最近 {0} 次可测调用中的最高均速',
                    'Highest call average among the last {0} measured calls',
                    { 0: speedSamples.length },
                  )
                : undefined
            }
          >
            {isCodex ? tr('近期峰值', 'Recent peak') : tr('峰值', 'Peak')}
          </dt>
          <dd>
            {peakSpeed !== null ? (
              <>
                {formatSpeed(peakSpeed)}
                <small> tok/s</small>
              </>
            ) : (
              '—'
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}
