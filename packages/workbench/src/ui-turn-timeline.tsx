import { Fragment, cloneElement, memo, useEffect, useMemo, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import type { SpinnerActivityLike } from './lib-agent-activity.ts';
import { buildPlan, getCachedPlan, setCachedPlan, type Plan } from './lib-plan.ts';
import { buildSteps, type Step, type StepKind } from './lib-steps.ts';
import { extractLiveTimelinePulse, timelineSegments, type LiveTimelinePulse } from './lib-turn-timeline.ts';
import { ambiguousNames, conciseStep, objectText } from './lib-step-presentation.ts';
import { stripStreamingNextStepsSuffix } from '../../contracts/src/next-steps.ts';
import { t as tr, opT, useLocale } from './lib-i18n.ts';
import { href } from './lib-hooks.ts';
import type { Interjection, ReplyTimelinePart } from './lib-interjection-transcript.ts';
import { AssistantMessagePart } from './ui-assistant-output.tsx';
import { ReplyImageContext } from './ui-reply-image.tsx';
import type { ReplyImageSnapshot } from '../../contracts/src/assistant-output.ts';
import type { ChatMessage } from './ui-conversation.tsx';
import { ErrorNote } from './ui-kit.tsx';
import { Icon, type IconName } from './ui-icons.tsx';
import { PlanCard } from './ui-plan.tsx';
import { StepGroup, useStepEvents } from './ui-steps.tsx';
import { UserQuestionEntries } from './ui-user-questions.tsx';
import { extractClaudeTurnTokens } from './lib-claude-spinner.ts';
import { ClaudeLiveSpinner } from './ui-claude-spinner.tsx';
import { extractAntigravityTurnTokens } from './lib-antigravity-spinner.ts';
import { AntigravityLiveSpinner } from './ui-antigravity-spinner.tsx';
import { extractCodexTurnTokens, extractDshTurnTokens, extractGrokTurnTokens, extractMinimaxTurnTokens } from './lib-provider-spinner.ts';
import { CodexLiveSpinner, DshLiveSpinner, GrokLiveSpinner, MinimaxLiveSpinner } from './ui-provider-spinner.tsx';

export type TurnExecution = {
  provider: string;
  sessionId: string;
  live: boolean;
  interrupted?: boolean;
  startedAt?: string | null;
  activity?: SpinnerActivityLike | null;
  /** When true, lift the live plan card into the composer dock instead of rendering it inline. */
  dockPlan?: boolean;
  initialPlan?: Plan | null;
  onPlanChange?: (sessionId: string, plan: Plan | null) => void;
  /** Hide the live spinner's elapsed time when a surrounding header already shows it. */
  hideElapsed?: boolean;
};
export type ReplyElement = ReactElement<ComponentProps<typeof ChatMessage>>;

function LegacyTimelineText({ scopeKey, snapshots, children }: {
  scopeKey: string;
  snapshots?: ReadonlyArray<ReplyImageSnapshot>;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ scopeKey, snapshots }), [scopeKey, snapshots]);
  return <ReplyImageContext.Provider value={value}>{children}</ReplyImageContext.Provider>;
}

function thinkingFirstLine(text: string) {
  const first = text.split('\n').map(line => line.trim()).find(Boolean) ?? '';
  const chars = Array.from(first);
  return chars.length > 96 ? chars.slice(0, 96).join('').trimEnd() + '…' : first;
}

/**
 * One quiet line, live or not: auto-opening the full thought and folding it once work moved on
 * made the whole conversation jump. The reader opens it on demand, and that choice is owned by
 * the timeline (keyed by a stable block key) so streaming deltas never reset it.
 */
function Thinking({ text, active, open, onToggle }: {
  text: string;
  active?: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const firstLine = thinkingFirstLine(text);
  const trimmed = text.trim();
  const expandable = trimmed !== firstLine;
  // While a thought is still streaming it is always a real button: a fold that only appears once
  // the text grew past its first line loses the click that arrived a moment earlier.
  const showToggle = expandable || !!active;
  const label = active ? tr('思考中', 'Thinking') : tr('思考', 'Thought');
  return <div className="timeline-thinking" data-active={active ? '1' : undefined} data-open={open ? '1' : '0'}>
    {active ? <i className="status-dot" aria-hidden="true" data-state="running" /> : null}
    {showToggle ? (
      <button
        type="button"
        className="timeline-thinking-toggle"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="timeline-thinking-label">{label}</span>
        {!open ? <span className="timeline-thinking-preview">{firstLine}</span> : null}
        <Icon name="chev" size={12} className="timeline-thinking-chev" />
      </button>
    ) : (
      <div className="timeline-thinking-static">
        <span className="timeline-thinking-label">{label}</span>
        <span className="timeline-thinking-preview">{firstLine}</span>
      </div>
    )}
    {open ? <div className="timeline-thinking-body"><p>{text}</p></div> : null}
  </div>;
}

const LIVE_PILL_MAX = 4;
const LIVE_PILL_ICON: Partial<Record<StepKind, IconName>> = {
  read: 'file',
  search: 'search',
  change: 'diff',
  command: 'terminal',
  browser: 'globe',
  tool: 'extensions',
  declined: 'lock',
  error: 'alert',
};

function liveStepBrief(step: Step, ambiguous: ReadonlySet<string>): { verb: string; target: string; full?: string } {
  const concise = conciseStep(step, ambiguous);
  if (concise) {
    return {
      verb: concise.verb,
      target: objectText(concise.object),
      full: concise.full,
    };
  }
  const target = (step.target ?? '').split('\n')[0]?.trim() ?? '';
  return { verb: step.verb || step.toolName || step.kind, target };
}

function TurnLivePulse({
  pulse,
  ambiguous,
  showThought,
}: {
  pulse: LiveTimelinePulse;
  ambiguous: ReadonlySet<string>;
  showThought: boolean;
}) {
  const { runningTools, latestThought, recentSteps } = pulse;
  const visibleThought = showThought ? latestThought : null;
  if (!runningTools.length && !visibleThought && !recentSteps.length) return null;
  const visiblePills = runningTools.slice(0, LIVE_PILL_MAX);
  const extraPills = runningTools.length - visiblePills.length;
  return (
    <div className="timeline-live-pulse" data-live-pulse="1" aria-live="polite">
      {visibleThought ? (
        <div className="timeline-live-thought" data-live-thought="1" title={visibleThought.summary}>
          <span className="timeline-live-thought-tag">{tr('思考', 'Thought')}</span>
          <span className="timeline-live-thought-text">{visibleThought.summary}</span>
        </div>
      ) : null}
      {visiblePills.length > 0 ? (
        <div className="timeline-live-pills" data-live-pills="1">
          {visiblePills.map((step) => {
            const brief = liveStepBrief(step, ambiguous);
            const icon = LIVE_PILL_ICON[step.kind] ?? 'extensions';
            return (
              <span
                key={step.id}
                className="timeline-live-pill"
                data-kind={step.kind}
                title={brief.full ?? (brief.target ? `${brief.verb} ${brief.target}` : brief.verb)}
              >
                <Icon name={icon} size={12} className="timeline-live-pill-icon" />
                <span className="timeline-live-pill-verb">{brief.verb}</span>
                {brief.target ? <span className="timeline-live-pill-target">{brief.target}</span> : null}
              </span>
            );
          })}
          {extraPills > 0 ? (
            <span className="timeline-live-pill timeline-live-pill-more">+{extraPills}</span>
          ) : null}
        </div>
      ) : null}
      {recentSteps.length > 0 ? (
        <div className="timeline-live-recent" data-live-recent="1">
          {recentSteps.map((step) => {
            const brief = liveStepBrief(step, ambiguous);
            const failed = step.status === 'failed';
            return (
              <span
                key={step.id}
                className="timeline-live-recent-item"
                data-status={step.status}
                title={brief.full ?? (brief.target ? `${brief.verb} ${brief.target}` : brief.verb)}
              >
                <Icon name={failed ? 'alert' : 'check'} size={11} className="timeline-live-recent-icon" />
                <span className="timeline-live-recent-verb">{brief.verb}</span>
                {brief.target ? <span className="timeline-live-recent-target">{brief.target}</span> : null}
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export const TurnTimeline = memo(function TurnTimeline({ element, parts, projectId, execution: { provider, sessionId, live, interrupted, startedAt, activity, dockPlan, initialPlan, onPlanChange, hideElapsed },
  renderInput, onQuestionChanged, memberName, renderCall }: {
  element: ReplyElement;
  parts: ReplyTimelinePart[];
  projectId: string;
  execution: TurnExecution;
  renderInput: (item: Interjection) => ReactNode;
  /** Collaborator calls sent while this reply was being written. */
  renderCall?: (batchId: string) => ReactNode;
  onQuestionChanged: () => void;
  memberName?: (memberId: string) => string | undefined;
}) {
  const locale = useLocale();
  const { events, truncated, error, root, liveUsage, liveUsageTick, retry, historyLoaded, lastSequence } = useStepEvents(sessionId, live, provider);
  const steps = useMemo(() => {
    void locale;
    return events ? buildSteps(provider, events, !live) : [];
  }, [events, live, provider, locale]);
  const cachedPlan = getCachedPlan(sessionId);
  const fallbackPlan = initialPlan ?? cachedPlan ?? null;
  const eventsPlan = useMemo(() => (events ? buildPlan(provider, events) : null), [events, provider]);
  const plan =
    eventsPlan ??
    (!historyLoaded || truncated || (fallbackPlan !== null && lastSequence < fallbackPlan.sequence)
      ? fallbackPlan
      : null);
  useEffect(() => {
    if (plan) {
      setCachedPlan(sessionId, plan);
    } else if (historyLoaded && !truncated && !initialPlan) {
      setCachedPlan(sessionId, null);
    }
  }, [sessionId, plan, historyLoaded, truncated, initialPlan]);
  // Do not splice the plan between tool steps or thinking blocks: keep contiguous operations
  // intact, dock the live plan above the composer when supported, and place non-docked plans
  // right before the final answer (or at the bottom of the turn's work).
  const segments = useMemo(() => timelineSegments(parts, steps, null), [parts, steps]);
  useEffect(() => {
    if (!dockPlan || !onPlanChange) return;
    if (!plan && !historyLoaded) return;
    onPlanChange(sessionId, plan);
  }, [dockPlan, onPlanChange, sessionId, plan, historyLoaded]);
  useEffect(() => {
    if (!dockPlan || !onPlanChange) return;
    return () => onPlanChange(sessionId, null);
  }, [dockPlan, onPlanChange, sessionId]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  // Explicit fold choices for thought blocks, keyed by their position in the work block rather
  // than by event sequence: a streaming turn re-projects its steps on every delta, and the
  // reader's open block must survive that.
  const [thoughtOpen, setThoughtOpen] = useState<Record<string, boolean>>({});
  const { assistantOutput, streaming, pending, text } = element.props;
  const claudeLive = provider === 'claude' && live;
  const antigravityLive = provider === 'antigravity' && live;
  const codexLive = provider === 'codex' && live;
  const dshLive = provider === 'dsh' && live;
  const minimaxLive = provider === 'minimax' && live;
  const grokLive = provider === 'grok' && live;
  const customLiveSpinner = claudeLive || antigravityLive || codexLive || dshLive || minimaxLive || grokLive;
  const claudeTokens = useMemo(() => {
    void liveUsageTick;
    return claudeLive ? extractClaudeTurnTokens(events ?? [], liveUsage) : undefined;
  }, [claudeLive, events, liveUsage, liveUsageTick]);
  const antigravityTokens = useMemo(
    () => (antigravityLive ? extractAntigravityTurnTokens(events ?? []) : undefined),
    [antigravityLive, events],
  );
  const codexTokens = useMemo(
    () => (codexLive ? extractCodexTurnTokens(events ?? []) : undefined),
    [codexLive, events],
  );
  const dshTokens = useMemo(() => {
    void liveUsageTick;
    return dshLive ? extractDshTurnTokens(sessionId, events ?? []) : undefined;
  }, [dshLive, sessionId, events, liveUsageTick]);
  const minimaxTokens = useMemo(() => {
    void liveUsageTick;
    return minimaxLive ? extractMinimaxTurnTokens(events ?? [], sessionId) : undefined;
  }, [minimaxLive, sessionId, events, liveUsageTick]);
  const grokTokens = useMemo(() => {
    void liveUsageTick;
    return grokLive ? extractGrokTurnTokens(events ?? [], sessionId) : undefined;
  }, [grokLive, sessionId, events, liveUsageTick]);
  const streamText = !!streaming && assistantOutput?.status === 'streaming' && !assistantOutput.rebuilding;
  const lastGroup = segments.findLastIndex(segment => segment.kind === 'steps');
  // A group is still in progress only while nothing has been said after it.
  const groupDone = lastGroup >= 0 && segments.slice(lastGroup + 1)
    .some(segment => segment.kind === 'text' || segment.kind === 'message');
  const showInlinePlan = !!plan && !dockPlan;
  const inlinePlanBeforeIndex = showInlinePlan
    ? segments.findLastIndex(
        segment =>
          (segment.kind === 'message' && !segment.progress && !segment.original) ||
          segment.kind === 'text',
      )
    : -1;
  const ambiguous = useMemo(() => ambiguousNames(steps), [steps]);
  const livePulse = useMemo(() => (live ? extractLiveTimelinePulse(steps) : null), [live, steps]);
  const trailingSegment = segments.at(-1);
  const trailingIsStandaloneThought =
    trailingSegment?.kind === 'steps' && trailingSegment.steps.every((step) => step.kind === 'thinking');
  const recordHref = href({ project: projectId, view: 'sessions', item: sessionId });
  return <div ref={root} className="turn-timeline" data-live={live ? '1' : undefined} data-provider={provider}>
    {error ? <ErrorNote error={error} onRetry={retry} /> : null}
    {segments.map((segment, index) => {
      const planBefore = showInlinePlan && index === inlinePlanBeforeIndex && plan
        ? <PlanCard key={'plan:' + plan.id} plan={plan} live={live} interrupted={interrupted} />
        : null;
      let node: ReactNode = null;
      switch (segment.kind) {
        case 'input': node = <Fragment key={'input:' + segment.item.id}>{renderInput(segment.item)}</Fragment>; break;
        case 'call': node = <Fragment key={'call:' + segment.item.id}>{renderCall?.(segment.item.id)}</Fragment>; break;
        case 'question': node = <UserQuestionEntries key={'question:' + segment.item.id}
          records={[segment.item]} onChanged={onQuestionChanged} memberName={memberName} />; break;
        case 'plan': node = plan ? <PlanCard key={segment.id} plan={plan} live={live} interrupted={interrupted} /> : null; break;
        case 'steps': {
          // A block with no operations yet (or ever) is just its thought line. When the first
          // operation joins it, it becomes a step group: one line either way, so nothing jumps.
          // Fold choices are owned here, keyed by the thought's place in the block, so a streaming
          // turn that re-projects its steps on every delta can never reset what the reader opened.
          const thoughtKeys = new Map<string, string>();
          for (const step of segment.steps)
            if (step.kind === 'thinking') thoughtKeys.set(step.id, 'thinking:' + segment.id + ':' + thoughtKeys.size);
          const toggleThought = (key: string) =>
            setThoughtOpen(previous => ({ ...previous, [key]: !previous[key] }));
          const foot = truncated && index === lastGroup ? <div className="steps-foot">
            {opT('步骤较多，这里只列出前一部分，完整内容见', 'Only the first steps are shown. See all in')}{' '}
            <a className="steps-link" href={recordHref}>{opT('执行记录', 'Execution records')}</a>.
          </div> : null;
          if (segment.steps.every(step => step.kind === 'thinking')) {
            node = <Fragment key={'steps:' + segment.id}>{segment.steps.map((step, at) => {
              const key = thoughtKeys.get(step.id) ?? 'thinking:' + step.id;
              return <Thinking
                key={key}
                text={step.detail ?? ''}
                active={live && index === segments.length - 1 && at === segment.steps.length - 1}
                open={!!thoughtOpen[key]}
                onToggle={() => toggleThought(key)}
              />;
            })}</Fragment>;
            break;
          }
          const hasRunning = segment.steps.some(step => step.status === 'running');
          const groupLive = live && (hasRunning || (index === lastGroup && !groupDone));
          // Folded by default, live or not: the heading names the current action; the list opens on demand.
          // A thought the reader opened while it stood alone keeps this block, and that thought's
          // detail, open once operations join it instead of snapping shut mid-stream.
          const stepOpen: Record<string, boolean> = {};
          let thoughtExpanded = false;
          for (const [stepId, key] of thoughtKeys) {
            stepOpen[stepId] = !!thoughtOpen[key];
            if (thoughtOpen[key]) thoughtExpanded = true;
          }
          const isOpen = expanded[segment.id] ?? thoughtExpanded;
          node = <StepGroup key={'steps:' + segment.id} projectId={projectId} steps={segment.steps}
            live={groupLive} open={isOpen}
            onToggle={() => setExpanded(previous => ({ ...previous, [segment.id]: !isOpen }))}
            stepOpen={stepOpen}
            onStepToggle={(stepId) => {
              const key = thoughtKeys.get(stepId);
              if (key) toggleThought(key);
            }}
            foot={foot} />;
          break;
        }
        case 'message': {
          // Control markers are stripped here, at the last render boundary, so a raw
          // `<!-- crossnode:next_steps ... -->` can never reach the DOM while streaming or once settled.
          const cleanText = stripStreamingNextStepsSuffix(segment.message.text);
          const safeMessage = cleanText === segment.message.text
            ? segment.message
            : { ...segment.message, text: cleanText };
          node = <div
            key={'message:' + segment.id}
            className="timeline-message"
            data-progress={segment.progress ? '1' : undefined}
            data-interleaved={segment.progress ? '1' : undefined}
            data-final={!segment.progress && !segment.original ? '1' : undefined}
          >
            <AssistantMessagePart
              message={safeMessage}
              streaming={streamText}
              original={segment.original}
              sessionId={live && streamText && segment.message.status === 'streaming' ? sessionId : undefined}
              snapshots={assistantOutput?.reply_images}
              imageScopeKey={`${sessionId}:${segment.message.id}`}
            />
          </div>;
          break;
        }
        case 'text': node = (
          <LegacyTimelineText
            key={'text:' + segment.id}
            scopeKey={`${sessionId}:${segment.id}`}
            snapshots={assistantOutput?.reply_images}
          >
            {cloneElement(element, {
              text: stripStreamingNextStepsSuffix(segment.text), before: null, hideHeader: true,
              pending: false, meta: null, timing: undefined, children: null, footer: null, footerPersistent: false,
              imageScopeKey: undefined,
            })}
          </LegacyTimelineText>
        ); break;
      }
      return planBefore ? <Fragment key={'plan-wrap:' + index}>{planBefore}{node}</Fragment> : node;
    })}
    {showInlinePlan && inlinePlanBeforeIndex === -1 && plan ? (
      <PlanCard key={'plan:' + plan.id} plan={plan} live={live} interrupted={interrupted} />
    ) : null}
    {live && livePulse ? (
      <TurnLivePulse
        pulse={livePulse}
        ambiguous={ambiguous}
        showThought={!trailingIsStandaloneThought}
      />
    ) : null}
    {claudeLive ? (
      <ClaudeLiveSpinner seed={sessionId} startedAt={startedAt} tokens={claudeTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : antigravityLive ? (
      <AntigravityLiveSpinner seed={sessionId} startedAt={startedAt} tokens={antigravityTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : codexLive ? (
      <CodexLiveSpinner seed={sessionId} startedAt={startedAt} tokens={codexTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : dshLive ? (
      <DshLiveSpinner seed={sessionId} startedAt={startedAt} tokens={dshTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : minimaxLive ? (
      <MinimaxLiveSpinner seed={sessionId} startedAt={startedAt} tokens={minimaxTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : grokLive ? (
      <GrokLiveSpinner seed={sessionId} startedAt={startedAt} tokens={grokTokens} activity={activity} hideElapsed={hideElapsed} />
    ) : null}
    {cloneElement(element, {
      key: 'tail',
      text: '',
      textInTimeline: true,
      before: null,
      pending: !customLiveSpinner && pending && (!!assistantOutput || !text),
    })}
  </div>;
});
