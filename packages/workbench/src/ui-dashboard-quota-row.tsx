import { t as tr, getLocale } from './lib-i18n.ts';
import {
  quotaEffectiveReset,
  quotaResetPending,
  quotaResetShortText,
  quotaResetText,
  type QuotaRatioView,
} from './lib-quota-presentation.ts';

/** One allowance row on the panel grid: name · used bar · used value · reset. */
export function QuotaRatioRow({
  view,
  now,
  stale,
  provider,
  label = view.rowLabel,
  title = view.label,
}: {
  view: QuotaRatioView;
  now: number;
  stale: boolean;
  provider?: string | null;
  label?: string;
  title?: string;
}) {
  const pendingReset = quotaResetPending(view, now);
  const effectiveReset = quotaEffectiveReset(view, now, provider);
  const level = pendingReset ? 'normal' : view.level;
  const valueLevel = level === 'normal' ? undefined : level;
  const exhausted = !pendingReset && view.usedPercent >= 100;
  const remaining = provider === 'minimax';
  const displayedPercent = pendingReset ? 0 : remaining ? view.remainingPercent : view.usedPercent;
  const displayedUsed = remaining ? (pendingReset ? tr('待刷新', 'Pending') : view.value) : pendingReset ? '0%' : view.used;
  const resetTimestamp = effectiveReset.resetsAt ?? view.resetsAt;
  const resetSentence = quotaResetText(view, now, provider);
  const resetTooltip =
    [resetSentence, resetTimestamp ? new Date(resetTimestamp).toLocaleString(getLocale()) : '']
      .filter(Boolean)
      .join(' · ') || undefined;
  return (
    <div
      className="dashboard-usage-row dashboard-quota-row"
      data-quota-id={view.id}
      data-level={level}
    >
      <span className="dashboard-usage-row-label" title={title}>
        {label}
        {!pendingReset && (exhausted || view.limited) && (
          <span className="dashboard-badge">
            {exhausted ? tr('已用尽', 'Exhausted') : tr('受限', 'Limited')}
          </span>
        )}
      </span>
      <div
        className="dashboard-track"
        data-level={level}
        data-stale={stale ? 'true' : undefined}
        aria-hidden="true"
      >
        <i style={{ width: `${displayedPercent}%` }} />
      </div>
      <strong className="dashboard-usage-row-value" data-level={valueLevel} title={remaining ? tr('剩余', 'Remaining') : tr('已用', 'Used')}>
        {displayedUsed}
      </strong>
      <span className="dashboard-quota-reset" title={resetTooltip}>
        {quotaResetShortText(view, now, provider)}
      </span>
    </div>
  );
}
