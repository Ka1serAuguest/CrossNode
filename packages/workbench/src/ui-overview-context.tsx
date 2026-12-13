import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { useFeature } from './lib-caps.ts';
import { t as tr } from './lib-i18n.ts';
import { formatCompactTokens } from './lib-dashboard-reading.ts';
import { ContextBreakdownPanel } from './ui-context-breakdown.tsx';
import { useActiveDashboardSnapshot } from './lib-dashboard-share.ts';
import { finite, useDashboardDerived } from './ui-dashboard-sections.tsx';
import { Icon } from './ui-icons.tsx';
import { SmoothHeight } from './ui-smooth-height.tsx';
import type { OverviewCompactRun, OverviewHostConfig } from './ui-overview-pane.tsx';

export type OverviewFocusRequest = { section: 'context'; nonce: number };
export type OverviewCompactState = { available: boolean; disabled: boolean };

/** Collapsed by default, like Claude Code; the user's last choice is remembered. */
export const OVERVIEW_CONTEXT_EXPANDED_KEY = 'crossnode.overview.context.expanded.v1';
function readContextExpanded(): boolean {
  try {
    return localStorage.getItem(OVERVIEW_CONTEXT_EXPANDED_KEY) === '1';
  } catch {
    return false;
  }
}
function writeContextExpanded(value: boolean) {
  try {
    localStorage.setItem(OVERVIEW_CONTEXT_EXPANDED_KEY, value ? '1' : '0');
  } catch {
    /* ignored */
  }
}

/** "7%" in the collapsed row; never rounds a real reading down to a misleading "0%". */
function compactPercent(percent: number): string {
  if (percent > 0 && percent < 1) return '<1%';
  return `${Math.round(percent)}%`;
}

/**
 * Current context window for the right-sidebar Overview. It subscribes to the reading the
 * status bar already polls, so opening the sidebar never adds a second request.
 */
export function OverviewContextSection({
  host,
  projectId,
  focusRequest,
}: {
  host?: OverviewHostConfig | null;
  projectId: string;
  focusRequest?: OverviewFocusRequest | null;
}) {
  const capability = useFeature('agent_dashboard');
  const root = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(readContextExpanded);
  const toggle = () =>
    setExpanded((value) => {
      writeContextExpanded(!value);
      return !value;
    });
  const data = useActiveDashboardSnapshot({
    projectId: host?.project.id || projectId,
    conversationId: host?.conversationId,
    teamConversationId: host?.teamConversationId,
    agentProfileId: host?.agentProfileId,
  });
  const derived = useDashboardDerived(data, {
    provider: host?.provider ?? undefined,
    active: Boolean(host?.active),
    loading: !data,
    unscoped: !host?.conversationId && !host?.teamConversationId,
  });

  const focusNonce = focusRequest?.section === 'context' ? focusRequest.nonce : 0;
  useEffect(() => {
    const node = root.current;
    if (!focusNonce || !node) return;
    // /context always shows the details, without changing the remembered preference.
    setExpanded(true);
    node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    node.dataset.focus = 'true';
    const timer = window.setTimeout(() => delete node.dataset.focus, 1200);
    return () => window.clearTimeout(timer);
  }, [focusNonce]);

  if (capability.flag !== true) return null;

  const {
    context,
    contextPercent,
    contextPercentText,
    contextTokenText,
    contextLevel,
    contextStale,
    contextNote,
  } = derived;
  const hasReading =
    contextPercent !== null || (context?.quality !== 'unavailable' && finite(context?.used_tokens));
  const hasBreakdown = Boolean(context?.breakdown && context.breakdown.categories.length > 0);
  const windowTokens = context?.window_tokens ?? null;
  return (
    <section
      ref={root}
      className="overview-section overview-section-context"
      aria-label={tr('上下文', 'Context')}
    >
      <button
        type="button"
        className="overview-section-head overview-context-toggle"
        aria-expanded={expanded}
        onClick={toggle}
      >
        <span className="overview-section-title">{tr('上下文', 'Context')}</span>
        <Icon name="chev" size={12} className="overview-context-chev" />
        {contextPercent !== null ? (
          <span className="overview-context-summary" data-stale={contextStale ? 'true' : undefined}>
            <span className="overview-context-summary-pct" data-level={contextLevel}>
              {compactPercent(contextPercent)}
            </span>
            <span className="overview-context-mini" data-level={contextLevel} aria-hidden="true">
              <i style={{ width: `${Math.max(0, Math.min(100, contextPercent))}%` }} />
            </span>
          </span>
        ) : null}
      </button>
      <SmoothHeight>
        {expanded ? (
          <div className="overview-context-body">
            {hasReading && hasBreakdown ? (
              <ContextBreakdownPanel
                variant="sidebar"
                breakdown={context?.breakdown ?? null}
                usedTokens={context?.used_tokens ?? null}
                windowTokens={windowTokens}
                stale={contextStale}
                footer={(model) => <ContextFooter untilAutoCompact={model.untilAutoCompact} windowTokens={windowTokens} />}
              />
            ) : hasReading ? (
              <div
                className="overview-context-meter"
                data-stale={contextStale ? 'true' : undefined}
              >
                <div className="overview-context-figures">
                  {contextPercent !== null ? (
                    <span className="overview-context-pct" data-level={contextLevel}>
                      {contextPercentText}
                    </span>
                  ) : null}
                  {contextTokenText ? (
                    <span className="overview-context-tokens">{contextTokenText}</span>
                  ) : null}
                </div>
                {contextPercent !== null ? (
                  <div
                    className="overview-context-track"
                    data-level={contextLevel}
                    aria-hidden="true"
                  >
                    <i style={{ width: `${Math.max(0, Math.min(100, contextPercent))}%` }} />
                  </div>
                ) : null}
              </div>
            ) : null}
            {contextNote || !hasReading ? (
              <p className="overview-context-note" role="status">
                {contextNote ?? tr('暂不可用', 'Unavailable')}
              </p>
            ) : null}
          </div>
        ) : null}
      </SmoothHeight>
    </section>
  );
}

function ContextFooter({ untilAutoCompact, windowTokens }: { untilAutoCompact: number | null; windowTokens: number | null }) {
  if (untilAutoCompact === null) return null;
  const ratio = untilAutoCompact !== null && windowTokens ? untilAutoCompact / windowTokens : null;
  const level =
    ratio === null ? undefined : ratio < 0.05 ? 'full' : ratio < 0.15 ? 'high' : undefined;
  return (
    <div className="ctx-footer">
      <span className="ctx-footer-text" data-level={level}>
        {untilAutoCompact !== null
          ? tr(
              `距自动压缩还剩 ${formatCompactTokens(untilAutoCompact)}`,
              `${formatCompactTokens(untilAutoCompact)} until auto-compact`,
            )
          : null}
      </span>
    </div>
  );
}

/**
 * Mounted where /compact is defined so the sidebar can offer the same action: it mirrors the
 * command's availability into state and keeps the latest runner in a ref.
 */
export function OverviewCompactBridge({
  command,
  run,
  runRef,
  onState,
}: {
  command: { disabled?: boolean } | undefined;
  run: OverviewCompactRun;
  runRef: MutableRefObject<OverviewCompactRun | null>;
  onState: Dispatch<SetStateAction<OverviewCompactState>>;
}) {
  runRef.current = command ? run : null;
  const available = Boolean(command);
  const disabled = Boolean(command?.disabled);
  useEffect(() => {
    onState((previous) =>
      previous.available === available && previous.disabled === disabled
        ? previous
        : { available, disabled },
    );
  }, [available, disabled, onState]);
  useEffect(
    () => () => {
      runRef.current = null;
      onState({ available: false, disabled: true });
    },
    [runRef, onState],
  );
  return null;
}
