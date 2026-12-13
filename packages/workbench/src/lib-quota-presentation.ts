import { localizeZh, t as tr, getLocale } from './lib-i18n.ts';
import type { DashboardSnapshot } from '../../contracts/src/dashboard.ts';

export type QuotaWindow = DashboardSnapshot['quota']['windows'][number];
export type QuotaLevel = 'normal' | 'high' | 'full';

export interface QuotaRatioView {
  kind: 'ratio';
  window: QuotaWindow;
  id: string;
  /** Short form for the compact control, e.g. "5h" or "周". */
  shortLabel: string;
  /** Full name for the popover, e.g. "Claude · 5 小时额度". */
  label: string;
  /** Row name under the allowance heading, e.g. "5 小时" or "Fable · 每周". */
  rowLabel: string;
  /** Display value: percentage still available, not consumed. */
  value: string;
  /** Display value for the usage panel and compact control, which read in one direction: consumed. */
  used: string;
  usedPercent: number;
  remainingPercent: number;
  level: QuotaLevel;
  resetsAt: string | null;
  limited: boolean;
}

export interface QuotaAmountView {
  kind: 'amount';
  window: QuotaWindow;
  id: string;
  shortLabel: string;
  label: string;
  rowLabel: string;
  text: string;
  /** A spend cap is not a stored balance or a plan allowance. */
  detail?: string;
  level: 'normal' | 'full';
  empty: boolean;
}

export type QuotaView = QuotaRatioView | QuotaAmountView;

export interface QuotaSummary {
  state: 'ratio' | 'amount' | 'unavailable';
  label: string;
  value: string;
  level: QuotaLevel;
  detail: string;
  view: QuotaView | null;
}

const finite = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const percent = (value: number | null | undefined): value is number =>
  finite(value) && value <= 100;
const number = (value: number, digits = 1) =>
  new Intl.NumberFormat(getLocale(), { maximumFractionDigits: digits }).format(value);
const clampPercent = (value: number) => Math.max(0, Math.min(100, value));

export function isBalance(window: QuotaWindow) {
  return window.unit === 'USD' || window.unit === 'CNY';
}

export function isPaidUsage(window: QuotaWindow) {
  return window.id === 'extra_usage';
}

/** Used percentage is the single direction for every progress bar. */
export function quotaUsedPercent(window: QuotaWindow): number | null {
  if (percent(window.used_percent)) return window.used_percent;
  if (window.unit === 'percent' && percent(window.remaining)) return 100 - window.remaining;
  if (finite(window.remaining) && finite(window.limit) && window.limit > 0)
    return clampPercent(100 - (window.remaining / window.limit) * 100);
  return null;
}

export function quotaLevel(usedPercent: number): QuotaLevel {
  // Match the one-decimal value the row displays, so 79.96% is not labelled
  // "80%" while still showing a normal-colour bar.
  const displayed = Math.round(usedPercent * 10) / 10;
  return displayed >= 95 ? 'full' : displayed >= 80 ? 'high' : 'normal';
}

/**
 * Calendar periods win over rolling durations so the UI owns the wording and a
 * provider-side Chinese label cannot leak into the English interface.
 */
function periodRowLabel(window: QuotaWindow): string | undefined {
  if (window.calendar_period === 'day') return tr('每日', 'Daily');
  if (window.calendar_period === 'month') return tr('每月', 'Monthly');
  const minutes = window.window_minutes;
  if (!finite(minutes) || minutes <= 0) return;
  if (minutes === 10080) return tr('每周', 'Weekly');
  if (minutes === 1440) return tr('每日', 'Daily');
  if (minutes % 1440 === 0) return tr('{0} 天', '{0}-day', { 0: number(minutes / 1440) });
  if (minutes % 60 === 0) return tr('{0} 小时', '{0}-hour', { 0: number(minutes / 60) });
  return tr('{0} 分钟', '{0}-min', { 0: number(minutes) });
}

function periodCompactLabel(window: QuotaWindow): string | undefined {
  if (window.calendar_period === 'day') return tr('日', 'd');
  if (window.calendar_period === 'month') return tr('月', 'mo');
  const minutes = window.window_minutes;
  if (!finite(minutes) || minutes <= 0) return;
  if (minutes === 10080) return tr('周', 'wk');
  if (minutes === 1440) return tr('日', 'd');
  if (minutes % 1440 === 0) return `${number(minutes / 1440)}d`;
  if (minutes % 60 === 0) return `${number(minutes / 60)}h`;
  return `${number(minutes)}m`;
}

function quotaWord(period: string) {
  return tr(period + '额度', period + ' quota');
}

function currencyLabel(window: QuotaWindow): string {
  return window.unit === 'CNY' ? tr('人民币余额', 'CNY balance') : tr('美元余额', 'USD balance');
}

function currencyShortLabel(window: QuotaWindow): string {
  return window.unit === 'CNY' ? tr('人民币', 'CNY') : tr('美元', 'USD');
}

/** Scope/model names from the provider are retained, even for equal-length periods. */
export function quotaWindowLabel(window: QuotaWindow, index = 0, count = 1): string {
  if (isPaidUsage(window)) return tr('额外付费用量', 'Extra usage');
  // A balance has no provider-owned bucket name worth keeping: the currency is
  // the identity, and a provider-side Chinese label must not leak into English.
  if (isBalance(window)) return currencyLabel(window);
  const period = periodRowLabel(window);
  if (period) {
    const scope = window.scope?.trim();
    return scope ? `${scope} · ${quotaWord(period)}` : quotaWord(period);
  }
  const label = window.label?.trim();
  if (label) return localizeZh(label);
  if (window.unit === 'tokens') return 'Token';
  if (window.unit === 'requests') return tr('请求次数', 'Requests');
  return count > 1 ? tr('额度 {0}', 'Quota {0}', { 0: index + 1 }) : tr('额度', 'Quota');
}

/** Row label inside the allowance section, whose heading already names the allowance. */
export function quotaRowLabel(window: QuotaWindow, index = 0, count = 1): string {
  if (isPaidUsage(window)) return tr('额外用量', 'Extra usage');
  if (isBalance(window)) return currencyLabel(window);
  const period = periodRowLabel(window);
  if (!period) return quotaWindowLabel(window, index, count);
  const scope = window.scope?.trim();
  return scope ? `${scope} · ${period}` : period;
}

/** Compact label: calendar period → rolling duration → provider label → generic. */
export function quotaShortLabel(window: QuotaWindow): string {
  if (isPaidUsage(window)) return tr('付费', 'Paid');
  if (isBalance(window)) return currencyShortLabel(window);
  const period = periodCompactLabel(window);
  if (period) return period;
  const label = window.label?.trim();
  if (label) return localizeZh(label);
  if (window.unit === 'tokens') return 'Token';
  if (window.unit === 'requests') return tr('次数', 'req');
  return tr('额度', 'Quota');
}

function currencyAmount(value: number, unit: 'USD' | 'CNY'): string {
  const symbol = unit === 'USD' ? '$' : '¥';
  if (value > 0 && value < 0.000001) return `<${symbol}0.000001`;
  const digits =
    value > 0 && value < 1 ? Math.min(6, Math.max(2, 2 - Math.floor(Math.log10(value)))) : 2;
  return (
    symbol +
    new Intl.NumberFormat(getLocale(), {
      minimumFractionDigits: 2,
      maximumFractionDigits: digits,
    }).format(value)
  );
}

function percentText(value: number) {
  const normalized = Number(value.toPrecision(12));
  return normalized > 0 && normalized < 0.1 ? '<0.1%' : `${number(normalized)}%`;
}

/** Quota reads as the amount still available; used is kept for thresholds. */
export function quotaValue(window: QuotaWindow): string {
  const used = quotaUsedPercent(window);
  if (used !== null) {
    const remaining = 100 - used;
    const normalized = Number(remaining.toPrecision(12));
    return normalized > 0 && normalized < 0.1 ? '<0.1%' : `${number(normalized)}%`;
  }
  if (!finite(window.remaining)) return '—';
  if (isBalance(window)) return currencyAmount(window.remaining, window.unit as 'USD' | 'CNY');
  if (window.unit === 'tokens')
    return window.remaining >= 1000
      ? `${number(window.remaining / 1000)}K tokens`
      : `${number(window.remaining, 2)} tokens`;
  return tr('{0} 次', '{0} requests', { 0: number(window.remaining, 2) });
}

function amountText(window: QuotaWindow): string {
  if (!finite(window.remaining)) return '—';
  if (isBalance(window)) return currencyAmount(window.remaining, window.unit as 'USD' | 'CNY');
  if (window.unit === 'tokens')
    return window.remaining >= 1000
      ? `${number(window.remaining / 1000)}K tokens`
      : `${number(window.remaining, 2)} tokens`;
  return tr('{0} 次', '{0} requests', { 0: number(window.remaining, 2) });
}

function paidUsageView(window: QuotaWindow): QuotaAmountView | null {
  // Only display extra paid usage when explicitly enabled by the provider.
  // Disabled or unconfirmed readings stay hidden so background/hover checks
  // never flash an extra row and then remove it.
  if (window.enabled !== true) return null;
  const money = (value: number) => currencyAmount(value, window.unit as 'USD' | 'CNY');
  const spent = isBalance(window) && finite(window.used)
    ? money(window.used)
    : percent(window.used_percent) ? `${number(window.used_percent)}%` : '—';
  const cap = isBalance(window) && finite(window.limit)
    ? tr('月上限 {0}', 'Monthly cap {0}', {0: money(window.limit)})
    : tr('月上限未提供', 'Monthly cap not reported');
  const used = quotaUsedPercent(window);
  const empty = window.limited === true || used !== null && used >= 100 ||
    isBalance(window) && finite(window.used) && finite(window.limit) && window.used >= window.limit;
  return {
    kind: 'amount', window, id: window.id,
    shortLabel: quotaShortLabel(window), label: quotaWindowLabel(window), rowLabel: quotaRowLabel(window),
    text: tr('已用 {0}', 'Spent {0}', {0: spent}),
    detail: cap,
    level: empty ? 'full' : 'normal', empty,
  };
}

export function quotaView(window: QuotaWindow, index = 0, count = 1): QuotaView | null {
  if (isPaidUsage(window)) return paidUsageView(window);
  const used = quotaUsedPercent(window);
  if (used !== null) {
    const limited = window.limited === true;
    return {
      kind: 'ratio',
      window,
      id: window.id,
      shortLabel: quotaShortLabel(window),
      label: quotaWindowLabel(window, index, count),
      rowLabel: quotaRowLabel(window, index, count),
      value: quotaValue(window),
      used: percentText(used),
      usedPercent: used,
      remainingPercent: 100 - used,
      level: limited ? 'full' : quotaLevel(used),
      resetsAt: window.resets_at ?? null,
      limited,
    };
  }
  if (!finite(window.remaining)) return null;
  const empty = window.remaining <= 0;
  return {
    kind: 'amount',
    window,
    id: window.id,
    shortLabel: quotaShortLabel(window),
    label: quotaWindowLabel(window, index, count),
    rowLabel: quotaRowLabel(window, index, count),
    text: amountText(window),
    level: empty ? 'full' : 'normal',
    empty,
  };
}

export function quotaViews(windows: readonly QuotaWindow[]): QuotaView[] {
  return windows.flatMap((window, index) => {
    const view = quotaView(window, index, windows.length);
    return view ? [view] : [];
  });
}

/** Display periods from shortest to longest, independently of provider order or urgency. */
function quotaDisplayOrder(window: QuotaWindow): number {
  if (window.calendar_period === 'day') return 1440;
  if (window.calendar_period === 'month') return 43200;
  return finite(window.window_minutes) && window.window_minutes > 0
    ? window.window_minutes : Number.POSITIVE_INFINITY;
}

function compareQuotaDisplay(left: QuotaView, right: QuotaView): number {
  const period = quotaDisplayOrder(left.window) - quotaDisplayOrder(right.window);
  if (!Number.isNaN(period) && period !== 0) return period;
  const text = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return text(left.window.scope ?? '', right.window.scope ?? '') ||
    text(left.window.unit, right.window.unit) || text(left.id, right.id);
}

export function minimaxWeeklyFirst(provider?: string | null, model?: string | null) {
  return provider === 'minimax' && /^(?:minimax[-/])?m4(?:$|[.\-_])/i.test(model?.trim() ?? '');
}

export function quotaDisplayViews(windows: readonly QuotaWindow[], weeklyFirst = false): QuotaView[] {
  const views = quotaViews(windows).sort(compareQuotaDisplay);
  if (weeklyFirst) views.sort((a, b) => Number(b.window.window_minutes === 10080) - Number(a.window.window_minutes === 10080));
  return views;
}

/** Reset deadlines are expectations, never evidence that an allowance was renewed. */
export function quotaResetPending(view: QuotaView, now = Date.now()): boolean {
  return view.kind === 'ratio' && !!view.resetsAt && Date.parse(view.resetsAt) <= now;
}

const CLAUDE_FIVE_HOUR_BUCKET_MS = 10 * 60000;
const CLAUDE_FIVE_HOUR_MS = 300 * 60000;
const CLAUDE_WEEKLY_MS = 10080 * 60000;

function isClaudeWeeklyWindow(view: QuotaRatioView): boolean {
  return view.window.window_minutes === 10080 || /^seven_day\b/i.test(view.id);
}

function isClaudeSessionWindow(view: QuotaRatioView): boolean {
  return view.window.window_minutes === 300 || view.id === 'five_hour';
}

/**
 * Snap sub-second API jitter (e.g. `08:09:59.769Z` -> `08:10:00.000Z`, `01:59:59.810Z` -> `02:00:00.000Z`)
 * when within 2s of an exact minute boundary, while leaving genuine non-round timestamps untouched.
 */
function normalizeQuotaResetMs(ms: number): number {
  if (!Number.isFinite(ms)) return ms;
  if (ms % 1000 !== 0) {
    const nearestMinute = Math.round(ms / 60000) * 60000;
    if (Math.abs(ms - nearestMinute) <= 2000) return nearestMinute;
  }
  return ms;
}

/**
 * Claude's 5-hour window activates lazily on the next message floored to the
 * 10-minute boundary (`floor(now / 10m) * 10m + 5h`), whereas its weekly window
 * rolls forward on a fixed 7-day cadence.
 */
export function quotaEffectiveReset(
  view: QuotaView,
  now = Date.now(),
  provider?: string | null,
): { resetsAt: string | null; rolledForward: boolean; projectedNow: boolean } {
  if (view.kind !== 'ratio') {
    return { resetsAt: null, rolledForward: false, projectedNow: false };
  }
  const rawResetMs = view.resetsAt ? Date.parse(view.resetsAt) : NaN;
  const resetMs = Number.isFinite(rawResetMs) ? normalizeQuotaResetMs(rawResetMs) : NaN;
  const normalizedResetAt = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : view.resetsAt;
  if (provider === 'claude') {
    if (isClaudeWeeklyWindow(view) && Number.isFinite(resetMs) && resetMs <= now) {
      const steps = Math.floor((now - resetMs) / CLAUDE_WEEKLY_MS) + 1;
      return {
        resetsAt: new Date(resetMs + steps * CLAUDE_WEEKLY_MS).toISOString(),
        rolledForward: true,
        projectedNow: false,
      };
    }
    if (
      isClaudeSessionWindow(view) &&
      ((Number.isFinite(resetMs) && resetMs <= now) ||
        (!view.resetsAt && view.usedPercent === 0 && !view.limited))
    ) {
      const projectedMs =
        Math.floor(now / CLAUDE_FIVE_HOUR_BUCKET_MS) * CLAUDE_FIVE_HOUR_BUCKET_MS +
        CLAUDE_FIVE_HOUR_MS;
      return {
        resetsAt: new Date(projectedMs).toISOString(),
        rolledForward: false,
        projectedNow: true,
      };
    }
  }
  return { resetsAt: normalizedResetAt, rolledForward: false, projectedNow: false };
}

export function quotaResetText(
  view: QuotaView,
  now = Date.now(),
  provider?: string | null,
): string {
  if (view.kind !== 'ratio') return '';
  const effective = quotaEffectiveReset(view, now, provider);
  if (effective.rolledForward && effective.resetsAt) {
    const remaining = Date.parse(effective.resetsAt) - now;
    if (Number.isFinite(remaining) && remaining > 0) {
      return tr('{0}后重置', 'Resets in {0}', {
        0: resetDuration(remaining),
      });
    }
  }
  if (effective.projectedNow && effective.resetsAt) {
    const remaining = Date.parse(effective.resetsAt) - now;
    if (Number.isFinite(remaining) && remaining > 0) {
      return tr('现在使用将于 {0}后重置', 'If used now, resets in {0}', {
        0: resetDuration(remaining),
      });
    }
  }
  if (!effective.resetsAt)
    return view.usedPercent === 0 && !view.limited && view.window.window_minutes
      ? tr('下次使用后开始计时', 'Starts on next use')
      : '';
  const remaining = Date.parse(effective.resetsAt) - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return '';
  return tr('{0}后重置', 'Resets in {0}', { 0: resetDuration(remaining) });
}

function resetDuration(remainingMs: number, short = false) {
  const minutes = Math.ceil(remainingMs / 60000);
  return minutes >= 1440
    ? tr(short ? '{0}天{1}时' : '{0}天{1}小时', '{0}d {1}h', {
        0: Math.floor(minutes / 1440),
        1: Math.floor((minutes % 1440) / 60),
      })
    : minutes >= 60
      ? tr(short ? '{0}时{1}分' : '{0}小时{1}分', '{0}h {1}m', { 0: Math.floor(minutes / 60), 1: minutes % 60 })
      : tr('{0}分钟', '{0}m', { 0: minutes });
}

/** Latin duration for the toolbar chip (`6d21h`, `3h22m`, `45m`) in every locale, so it stays narrow. */
function compactResetDuration(remainingMs: number) {
  const minutes = Math.ceil(remainingMs / 60000);
  if (minutes >= 1440) {
    const hours = Math.floor((minutes % 1440) / 60);
    return `${Math.floor(minutes / 1440)}d${hours ? `${hours}h` : ''}`;
  }
  if (minutes >= 60) {
    const rest = minutes % 60;
    return `${Math.floor(minutes / 60)}h${rest ? `${rest}m` : ''}`;
  }
  return `${minutes}m`;
}

/**
 * Toolbar countdown: just the remaining time (`3h22m`). The chip already says
 * which allowance it is; the full sentence from `quotaResetText` goes in the title.
 */
export function quotaResetCompactText(
  view: QuotaView,
  now = Date.now(),
  provider?: string | null,
): string {
  if (view.kind !== 'ratio') return '';
  const resetsAt = quotaEffectiveReset(view, now, provider).resetsAt;
  if (!resetsAt) return '';
  const remaining = Date.parse(resetsAt) - now;
  return Number.isFinite(remaining) && remaining > 0 ? compactResetDuration(remaining) : '';
}

/** Column form for the aligned usage rows; the full sentence stays in the row's title. */
export function quotaResetShortText(
  view: QuotaView,
  now = Date.now(),
  provider?: string | null,
): string {
  if (view.kind !== 'ratio') return '';
  const effective = quotaEffectiveReset(view, now, provider);
  if ((effective.rolledForward || effective.projectedNow) && effective.resetsAt) {
    const remaining = Date.parse(effective.resetsAt) - now;
    if (Number.isFinite(remaining) && remaining > 0) {
      return tr('{0}后', 'in {0}', { 0: resetDuration(remaining, true) });
    }
  }
  if (!effective.resetsAt)
    return view.usedPercent === 0 && !view.limited && view.window.window_minutes
      ? tr('待激活', 'Idle')
      : '';
  const remaining = Date.parse(effective.resetsAt) - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return '';
  return tr('{0}后', 'in {0}', { 0: resetDuration(remaining, true) });
}

export function readingAge(observedAt: string | null | undefined, now = Date.now()): string | null {
  const observed = Date.parse(observedAt ?? '');
  if (!Number.isFinite(observed) || observed > now + 60000) return null;
  const minutes = Math.floor(Math.max(0, now - observed) / 60000);
  if (minutes < 1) return tr('刚刚', 'just now');
  if (minutes < 60) return tr('{0}分钟前', '{0}m ago', { 0: minutes });
  if (minutes < 1440) return tr('{0}小时前', '{0}h ago', { 0: Math.floor(minutes / 60) });
  return tr('{0}天前', '{0}d ago', { 0: Math.floor(minutes / 1440) });
}

/** Keep the limiting allowance and a second period visible without listing every model scope. */
export function quotaCompactSegments(
  windows: readonly QuotaWindow[],
  now = Date.now(),
  provider?: string | null,
  weeklyFirst = false,
) {
  if (provider === 'minimax') {
    return quotaDisplayViews(windows, weeklyFirst).flatMap(view => {
      if (view.kind !== 'ratio') return [];
      const pending = quotaResetPending(view, now);
      const text = view.shortLabel + ' ' + (pending ? tr('待刷新', 'Pending') :
        tr('余 {0}', '{0} left', { 0: view.value }));
      return [{ id: view.id, text, spoken: text, narrowState: '', level: view.level, pending,
        reset: quotaResetText(view, now, provider), resetShort: quotaResetCompactText(view, now, provider) }];
    });
  }
  const primary = quotaSummary(windows, now).view;
  if (!primary) return [];
  const secondary =
    primary.kind === 'ratio'
      ? quotaDisplayViews(windows).find(
          (view) =>
            view.kind === 'ratio' &&
            view.id !== primary.id &&
            !view.window.scope &&
            view.window.window_minutes !== primary.window.window_minutes,
        )
      : undefined;
  return [primary, ...(secondary ? [secondary] : [])].sort(compareQuotaDisplay).map((view) => {
    const pending = quotaResetPending(view, now);
    const exhausted = view.kind === 'ratio' && view.usedPercent >= 100;
    // The toolbar countdown only matters while the allowance blocks work. A freshly
    // reset window (`5h 0%`) keeps its projected reset in the popover rows instead.
    const showReset = !pending && view.kind === 'ratio' && (exhausted || view.limited);
    const reset = showReset ? quotaResetText(view, now, provider) : '';
    const resetShort = showReset ? quotaResetCompactText(view, now, provider) : '';
    return compactSegment(view, pending, exhausted, reset, resetShort);
  });
}

/**
 * An exhausted allowance shows only its label and the countdown (`5h ↻3h22m`);
 * the red level already says it is used up. Without a countdown it falls back to
 * the percentage so the chip never reads as a bare label.
 */
export function compactSegment(
  view: QuotaView,
  pending: boolean,
  exhausted: boolean,
  reset: string,
  resetShort: string,
) {
  const state = pending
    ? '0%'
    : view.kind === 'amount'
      ? view.text
      : exhausted
        ? resetShort
          ? ''
          : '100%'
        : view.limited
          ? tr('受限', 'limited')
          : view.used;
  const text = state ? `${view.shortLabel} ${state}` : view.shortLabel;
  return {
    id: view.id,
    text,
    /** Shown only when a narrow toolbar hides the countdown, so `5h` never stands alone. */
    narrowState: !state && resetShort ? '100%' : '',
    /** Accessible name keeps the state the red colour conveys visually. */
    spoken: exhausted && !pending ? `${view.shortLabel} ${tr('已用尽', 'exhausted')}` : text,
    reset,
    resetShort,
    level: pending ? ('normal' as const) : view.level,
    pending,
  };
}

function resetTimestamp(view: QuotaView): number {
  if (view.kind !== 'ratio' || !view.resetsAt) return Number.POSITIVE_INFINITY;
  const value = Date.parse(view.resetsAt);
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

/** More consumed first; a later reset wins a tie because it stays tight longer. */
function compareRatioViews(left: QuotaView, right: QuotaView): number {
  const leftUsed = left.kind === 'ratio' ? left.usedPercent : 0;
  const rightUsed = right.kind === 'ratio' ? right.usedPercent : 0;
  if (leftUsed !== rightUsed) return rightUsed - leftUsed;
  return resetTimestamp(right) - resetTimestamp(left);
}

/**
 * The compact control answers one question: which quota is most likely to stop
 * work next? Exhaustion wins, then the tightest ratio, then a balance.
 */
export function quotaSummary(windows: readonly QuotaWindow[], now = Date.now()): QuotaSummary {
  const all = quotaViews(windows);
  // Paid spending is supplementary evidence; it must not displace a plan's
  // limiting allowance or present a disabled spend cap as available credit.
  const planViews = all.filter(view => !isPaidUsage(view.window));
  const views = planViews.length ? planViews : all.filter(view => view.window.enabled !== false);
  if (!views.length)
    return {
      state: 'unavailable',
      label: tr('额度', 'Quota'),
      value: '—',
      level: 'normal',
      detail: tr('尚未读取额度', 'Quota not loaded'),
      view: null,
    };

  const ratios = views.filter((view): view is QuotaRatioView => view.kind === 'ratio');
  const activeRatios = ratios.filter((view) => !quotaResetPending(view, now));
  const candidateRatios = activeRatios.length ? activeRatios : ratios;
  const exhaustedRatio = candidateRatios
    .filter((view) => view.limited || view.usedPercent >= 100)
    .sort(compareRatioViews)[0];
  const amountViews = views.filter((view): view is QuotaAmountView => view.kind === 'amount');
  // A zero balance in one currency does not exhaust an account that still holds
  // another currency. Only an all-zero set is an exhausted balance.
  const exhaustedAmount =
    amountViews.length > 0 && amountViews.every((view) => view.empty) ? amountViews[0] : undefined;
  const tightestRatio = [...candidateRatios].sort(compareRatioViews)[0];
  const balance = amountViews.find((view) => !view.empty);
  const primary: QuotaView =
    exhaustedRatio ?? exhaustedAmount ?? tightestRatio ?? balance ?? amountViews[0] ?? views[0];
  return summaryForView(primary);
}

function summaryForView(primary: QuotaView): QuotaSummary {
  if ('text' in primary)
    return {
      state: 'amount',
      label: primary.shortLabel,
      value: primary.text,
      level: primary.level,
      detail: `${primary.label} ${primary.text}`,
      view: primary,
    };
  return {
    state: 'ratio',
    label: primary.shortLabel,
    value: primary.value,
    level: primary.level,
    detail: `${primary.label} · ${tr('剩余', 'Left')} ${primary.value}`,
    view: primary,
  };
}
