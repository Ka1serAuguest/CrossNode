// Operation rows read in English regardless of the app language; see `opT`.
import { t, opT as tr, useLocale, getLocale } from './lib-i18n.ts';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref } from "react";
import { client } from "./lib-api.ts";
import { read, toApiError, type ApiError } from "./lib-api.ts";
import { pretty, bytes as formatBytes } from "./lib-format.ts";
import { href, useEventStream, type StreamStatus } from "./lib-hooks.ts";
import {
  getSharedSessionStreamLastSequence,
  getSharedSessionStreamStatus,
  subscribeSharedSessionStream,
  useHasSharedSessionStream,
} from "./lib-live-stream.ts";
import {
  buildSteps,
  stepSequence,
  summarizeSteps,
  type Step,
  type StepEvent,
  type StepKind,
  type StepStatus,
} from "./lib-steps.ts";
import { Icon, type IconName } from "./ui-icons.tsx";
import { stepView } from './lib-step-detail.ts';
import { StepViewBody } from './ui-step-detail.tsx';
import { ErrorNote } from "./ui-kit.tsx";
import { parseToolResultJson } from './lib-browser-tool-error.ts';
import { StepImages } from './ui-step-images.tsx';
import { mediaTimestamp, stepImageIdentity, type StepMedia } from './lib-media-tools.ts';
import { SmoothHeight } from './ui-smooth-height.tsx';
import { applyClaudeStreamUsage, type ClaudeStreamUsageEntry } from './lib-claude-spinner.ts';
import { captureDshUsage, captureGrokUsage, captureMinimaxUsage } from './lib-provider-spinner.ts';
import { ambiguousNames, conciseStep, objectText, type StepObject } from './lib-step-presentation.ts';
import { copyText, useReplyActions } from './ui-file-refs.tsx';
import { menuAnchor, selectionAt, useContextMenuState, type ContextMenuItem } from './ui-context-menu.tsx';
import { toast } from './lib-store.ts';

const MENU_FILES = 8;
const fileBase = (path: string) => path.split(/[\\/]/).pop() || path;

/**
 * `concise` (the default) rows show a short past-tense line (lib-step-presentation) and keep
 * the full call and failure reason in the row tooltip and the expanded detail; `detailed`
 * rows show each call as recorded (verb, full path or script, status and reason).
 */
export type StepPresentation = 'detailed' | 'concise';
const PresentationContext = createContext<{ mode: StepPresentation; ambiguous: ReadonlySet<string> }>({
  mode: 'concise',
  ambiguous: new Set(),
});

export function formatDiffCount(value: number): string {
  if (value >= 10000) {
    const short = (value / 1000).toFixed(1).replace(/\.0$/, '');
    return short + 'K';
  }
  return String(value);
}

export function DiffStats({ additions, deletions }: { additions: number | null; deletions: number | null }) {
  return (
    <span
      className="diff-stats"
      // Shared with change cards and commit dialogs, so this one follows the app language.
      aria-label={t(
        `${additions === null ? '新增行数未记录' : `新增 ${additions} 行`}，${deletions === null ? '删除行数未记录' : `删除 ${deletions} 行`}`,
        `${additions === null ? 'Added line count unrecorded' : `${additions} lines added`}, ${deletions === null ? 'deleted line count unrecorded' : `${deletions} lines deleted`}`,
      )}
    >
      <span data-empty={additions === 0 || additions === null ? '1' : undefined}>{additions === null ? '—' : '+' + formatDiffCount(additions)}</span>{' '}
      <span data-empty={deletions === 0 || deletions === null ? '1' : undefined}>{deletions === null ? '—' : '−' + formatDiffCount(deletions)}</span>
    </span>
  );
}

const PAGE = 200;
const MAX_PAGES = 25;
const TAIL_PAGES = 5;
/** Text deltas and activity heartbeats carry state the turn already has; steps never need them. */
const NOISE = new Set(["message.delta", "stream.event", "session.activity"]);
const EXCLUDE_STEP_NOISE = ["stream.event", "message.delta", "session.activity"];
const EXCLUDE_LIVE_CLAUDE_NOISE = ["message.delta", "session.activity"];
/** Older coordinator builds reject `exclude_kinds` under `.strict()`; fall back once if seen. */
let excludeKindsUnsupported = false;

async function readStepEventsPage(
  sessionId: string,
  after: number,
  live: boolean,
  signal: AbortSignal,
  provider?: string,
) {
  const excludeKinds =
    !live || (!!provider && provider !== 'claude')
      ? EXCLUDE_STEP_NOISE
      : EXCLUDE_LIVE_CLAUDE_NOISE;
  if (!excludeKindsUnsupported) {
    try {
      return await read(
        "sessions.events",
        { session_id: sessionId, after, limit: PAGE, exclude_kinds: excludeKinds },
        signal,
      );
    } catch (error) {
      if (toApiError(error).code !== "INVALID_PARAMS") throw error;
      excludeKindsUnsupported = true;
    }
  }
  return read("sessions.events", { session_id: sessionId, after, limit: PAGE }, signal);
}

function mergeStepEvents(previous: StepEvent[] | null, pageFresh: StepEvent[]): StepEvent[] {
  const known = new Map((previous ?? []).map((event) => [event.sequence, event]));
  let changed = !previous;
  for (const event of pageFresh) {
    if (!known.has(event.sequence)) changed = true;
    known.set(event.sequence, event);
  }
  return changed ? [...known.values()].sort((a, b) => a.sequence - b.sequence) : previous!;
}

const STATUS: Record<string, string> = {
  get ok() { return tr("完成", "Done"); },
  get failed() { return tr("失败", "Failed"); },
  get waiting() { return tr("待处理", "Pending"); },
  get incomplete() { return tr("未完成", "Incomplete"); },
  get running() { return tr("进行中", "In progress"); },
  get declined() { return tr("已拒绝", "Denied"); },
};

/**
 * Loaded steps outlive a remount (an input inlined into the reply, a turn re-keyed),
 * so the block keeps its size instead of flashing back to "loading" and refetching.
 */
const stepCache = new Map<string, { events: StepEvent[]; last: number; truncated: boolean }>();
const STEP_CACHE_LIMIT = 80;

function clip(value: string, max = 4000) {
  return value.length > max ? value.slice(0, max) + tr("\n…（已截断）", "\n… (truncated)") : value;
}

/**
 * Execution steps of one turn, shown above the reply text. The latest turn loads at once
 * and follows the live session stream; earlier turns load when they scroll into view.
 */
/**
 * One session's step events: loaded once its view (`root`) nears the viewport, then followed
 * live. Shared by the single steps block and the chronological turn timeline.
 */
export function useStepEvents(
  sessionId: string,
  live: boolean,
  provider?: string,
  onLiveEvent?: (event: StepEvent & { sequence: number }) => void,
) {
  const cached = stepCache.get(sessionId);
  const [events, setEvents] = useState<StepEvent[] | null>(cached?.events ?? null);
  const [truncated, setTruncated] = useState(cached?.truncated ?? false);
  const [error, setError] = useState<ApiError | null>(null);
  const [visible, setVisible] = useState(live || !!cached);
  const [reload, setReload] = useState(0);
  const [historyLoaded, setHistoryLoaded] = useState(!!cached);
  const [lastSequence, setLastSequence] = useState(cached?.last ?? 0);
  const root = useRef<HTMLDivElement>(null);
  const last = useRef(cached?.last ?? 0);
  const initialTruncated = useRef(cached?.truncated ?? false);
  const needsResumeCatchUp = useRef(!!cached);
  const resumeCatchUpInFlight = useRef(false);
  const liveRef = useRef(live);
  liveRef.current = live;
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const onLiveEventRef = useRef(onLiveEvent);
  onLiveEventRef.current = onLiveEvent;
  const liveStreamUsage = useRef(new Map<string, ClaudeStreamUsageEntry>());
  const liveStreamMsg = useRef<string | null>(null);
  const [liveUsageTick, setLiveUsageTick] = useState(0);

  useEffect(() => {
    liveStreamUsage.current.clear();
    liveStreamMsg.current = null;
    setLiveUsageTick(0);
  }, [sessionId]);

  useEffect(() => {
    if (visible || !root.current) return;
    const observer = new IntersectionObserver(
      (entries) =>
        entries.some((entry) => entry.isIntersecting) && setVisible(true),
      { rootMargin: "240px" },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    // A remount resumes from the cached tail; the catch-up read below fetches what is new.
    const resume = reload === 0 ? stepCache.get(sessionId) : undefined;
    if (resume) {
      const nextLast = Math.max(last.current, resume.last);
      last.current = nextLast;
      setLastSequence((prev) => Math.max(prev, nextLast));
      initialTruncated.current = resume.truncated;
      needsResumeCatchUp.current = true;
      setEvents(previous => previous ?? resume.events);
      setHistoryLoaded(true);
      return;
    }
    const controller = new AbortController();
    needsResumeCatchUp.current = false;
    setHistoryLoaded(false);
    setEvents(null);
    last.current = 0;
    setLastSequence(0);
    initialTruncated.current = false;
    (async () => {
      const loaded: StepEvent[] = [];
      let after = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const batch = await readStepEventsPage(
          sessionId,
          after,
          liveRef.current,
          controller.signal,
          providerRef.current,
        );
        if (controller.signal.aborted) return null;
        let added = 0;
        for (const event of batch) {
          if (event.kind === 'stream.event') {
            if (applyClaudeStreamUsage(event.payload, liveStreamMsg, liveStreamUsage.current))
              setLiveUsageTick((value) => value + 1);
            continue;
          }
          if (!NOISE.has(event.kind)) {
            loaded.push(event);
            added++;
          }
        }
        if (batch.length) after = batch[batch.length - 1].sequence;
        if (controller.signal.aborted) return null;
        if (batch.length < PAGE) return { loaded, after, full: true };
        if (added > 0 && page + 1 < MAX_PAGES) {
          last.current = after;
          setLastSequence(after);
          setEvents(loaded.slice());
        }
      }
      return { loaded, after, full: false };
    })().then(
      (result) => {
        if (!result || controller.signal.aborted) return;
        const { loaded, after, full } = result;
        last.current = after;
        setLastSequence(after);
        initialTruncated.current = !full;
        setEvents(loaded);
        setTruncated(!full);
        setError(null);
        setHistoryLoaded(true);
      },
      (failure) => {
        if (!controller.signal.aborted) setError(toApiError(failure));
      },
    );
    return () => controller.abort();
  }, [visible, sessionId, reload]);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const handleIncomingEvent = useCallback((event: StepEvent & { sequence: number }) => {
    onLiveEventRef.current?.(event);
    // Before the sequence guard: step pages skip message rows, so a catch-up read can move past
    // DSH usage the stream has yet to deliver. The capture ignores repeats itself.
    if (providerRef.current === 'dsh' && event.kind === 'message.delta' && captureDshUsage(sessionIdRef.current, event.payload))
      setLiveUsageTick((value) => value + 1);
    if (providerRef.current === 'minimax' && (event.kind === 'message.delta' || event.kind === 'stream.event') && captureMinimaxUsage(sessionIdRef.current, event.payload))
      setLiveUsageTick((value) => value + 1);
    // Grok reports usage on adapter receipts and `_x.ai` notifications, which are not message rows.
    if (providerRef.current === 'grok' && captureGrokUsage(sessionIdRef.current, event.payload))
      setLiveUsageTick((value) => value + 1);
    if (event.sequence <= last.current) return;
    last.current = event.sequence;
    if (event.kind === 'stream.event') {
      if (applyClaudeStreamUsage(event.payload, liveStreamMsg, liveStreamUsage.current))
        setLiveUsageTick((value) => value + 1);
      return;
    }
    if (NOISE.has(event.kind)) return;
    setLastSequence((prev) => Math.max(prev, event.sequence));
    setEvents((previous) =>
      previous && !previous.some((e) => e.sequence === event.sequence)
        ? [...previous, event].sort((a, b) => a.sequence - b.sequence)
        : previous,
    );
  }, []);

  const handleStreamReset = useCallback(() => {
    last.current = 0;
    setLastSequence(0);
    needsResumeCatchUp.current = false;
    setHistoryLoaded(false);
    setReload((value) => value + 1);
  }, []);

  const runCatchUpPages = useCallback(
    async (
      signal: AbortSignal,
      liveMode: boolean,
    ): Promise<{ complete: boolean; aborted: boolean }> => {
      let after = last.current;
      let complete = false;
      for (let page = 0; page < TAIL_PAGES; page++) {
        const batch = await readStepEventsPage(
          sessionId,
          after,
          liveMode,
          signal,
          providerRef.current,
        );
        if (signal.aborted) return { complete: false, aborted: true };
        if (batch.length) {
          const pageFresh: StepEvent[] = [];
          for (const event of batch) {
            if (event.kind === 'stream.event') {
              if (applyClaudeStreamUsage(event.payload, liveStreamMsg, liveStreamUsage.current))
                setLiveUsageTick((value) => value + 1);
              continue;
            }
            if (!NOISE.has(event.kind)) pageFresh.push(event);
          }
          if (signal.aborted) return { complete: false, aborted: true };
          after = batch[batch.length - 1].sequence;
          last.current = Math.max(last.current, after);
          setLastSequence((prev) => Math.max(prev, after));
          if (pageFresh.length) {
            setEvents((previous) => mergeStepEvents(previous, pageFresh));
          }
        }
        if (batch.length < PAGE) {
          complete = true;
          break;
        }
      }
      return { complete, aborted: signal.aborted };
    },
    [sessionId],
  );

  // Dedicated one-shot catch-up after resuming from stepCache on a live turn.
  // Deliberately independent of effectiveStreamStatus so SSE onOpen does not abort it mid-flight.
  useEffect(() => {
    if (!visible || !historyLoaded || !live || !needsResumeCatchUp.current) return;
    const controller = new AbortController();
    resumeCatchUpInFlight.current = true;
    void (async () => {
      try {
        const result = await runCatchUpPages(controller.signal, true);
        if (result.aborted || controller.signal.aborted) return;
        needsResumeCatchUp.current = false;
        if (!result.complete) setTruncated(true);
        setError(null);
      } catch {
        /* fallback poll or final turn refresh recovers on transient failure */
      } finally {
        resumeCatchUpInFlight.current = false;
      }
    })();
    return () => {
      controller.abort();
      resumeCatchUpInFlight.current = false;
    };
  }, [visible, historyLoaded, sessionId, live, runCatchUpPages]);

  const sharedAvailable = useHasSharedSessionStream(live ? sessionId : null);
  const useShared = live && historyLoaded && sharedAvailable;
  const [sharedStatus, setSharedStatus] = useState<StreamStatus>(() =>
    useShared ? getSharedSessionStreamStatus(sessionId) : 'off',
  );

  useEffect(() => {
    if (!useShared) {
      setSharedStatus('off');
      return;
    }
    const off = subscribeSharedSessionStream(
      sessionId,
      handleIncomingEvent,
      setSharedStatus,
      handleStreamReset,
    );
    if (
      resumeCatchUpInFlight.current ||
      getSharedSessionStreamLastSequence(sessionId) <= last.current
    ) {
      return off;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        await runCatchUpPages(controller.signal, true);
      } catch {
        /* fallback poll or final turn refresh recovers on transient failure */
      }
    })();
    return () => {
      controller.abort();
      off();
    };
  }, [useShared, sessionId, handleIncomingEvent, handleStreamReset, runCatchUpPages]);

  const stream = useEventStream<StepEvent & { sequence: number }>(
    live && historyLoaded && !useShared ? "turn-steps:" + sessionId : null,
    (after, signal, onOpen, options) =>
      client.sessionEvents(
        sessionId,
        Math.max(after, last.current),
        signal,
        onOpen,
        options,
      ),
    handleIncomingEvent,
    undefined,
    handleStreamReset,
  );

  const effectiveStreamStatus: StreamStatus = useShared
    ? sharedStatus === 'off'
      ? getSharedSessionStreamStatus(sessionId)
      : sharedStatus
    : stream.status;

  useEffect(() => {
    if (!visible || !historyLoaded || (live && effectiveStreamStatus === "live")) return;
    // A finished turn whose initial read already hit MAX_PAGES is intentionally capped;
    // do not drip additional pages every 5 seconds and shift the idle scroll log.
    if (!live && initialTruncated.current) return;
    const controller = new AbortController();
    let reading = false;
    let caughtUp = false;
    const catchUp = async () => {
      if (reading || controller.signal.aborted || (!live && caughtUp)) return;
      reading = true;
      try {
        const result = await runCatchUpPages(controller.signal, live);
        if (result.aborted || controller.signal.aborted) return;
        caughtUp = result.complete;
        setTruncated(!result.complete);
        setError(null);
        if (!live) {
          if (!result.complete) initialTruncated.current = true;
          stopPolling();
        }
      } catch (failure) {
        if (!controller.signal.aborted) setError(toApiError(failure));
      } finally {
        reading = false;
      }
    };
    // Also runs once when the turn finishes: its stream may close before the final
    // tool result arrives at this component. Each retry resumes after the last read.
    const pollVisible = () => {
      if (!document.hidden) void catchUp();
    };
    const timer = setInterval(pollVisible, 5000);
    document.addEventListener("visibilitychange", pollVisible);
    const stopPolling = () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", pollVisible);
    };
    if (!(live && resumeCatchUpInFlight.current)) {
      void catchUp();
    }
    return () => {
      controller.abort();
      stopPolling();
    };
  }, [visible, historyLoaded, sessionId, live, effectiveStreamStatus, runCatchUpPages]);

  useEffect(() => {
    if (!events || !historyLoaded) return;
    stepCache.delete(sessionId);
    stepCache.set(sessionId, { events, last: last.current, truncated });
    if (stepCache.size > STEP_CACHE_LIMIT) stepCache.delete(stepCache.keys().next().value!);
  }, [events, truncated, historyLoaded, lastSequence, sessionId]);
  return {
    events,
    truncated,
    error,
    root,
    liveUsage: liveStreamUsage.current,
    liveUsageTick,
    historyLoaded,
    lastSequence,
    retry: () => setReload((value) => value + 1),
  };
}

export function TurnSteps({
  projectId,
  provider,
  sessionId,
  live,
  after,
  until,
}: {
  projectId: string;
  provider: string;
  sessionId: string;
  live: boolean;
  /** Only steps created after this event sequence (a user input read point). */
  after?: number;
  /** Only steps created up to this event sequence (the next input read point). */
  until?: number;
}) {
  const locale = useLocale();
  const { events, truncated, error, root, retry } = useStepEvents(sessionId, live, provider);
  // Folded by default, live or not: the heading names the current action, and the list opens on demand.
  const [open, setOpen] = useState(false);

  const allSteps = useMemo(() => {
    void locale;
    return events ? buildSteps(provider, events, !live) : [];
  }, [events, live, provider, locale]);
  const steps = useMemo(() => after === undefined && until === undefined ? allSteps : allSteps.filter(step => {
    const sequence = stepSequence.get(step) ?? 0;
    return (after === undefined || sequence > after) && (until === undefined || sequence <= until);
  }), [allSteps, after, until]);
  const recordHref = href({
    project: projectId,
    view: "sessions",
    item: sessionId,
  });
  if (error)
    return (
      <div ref={root} className="turn-steps">
        <ErrorNote error={error} onRetry={retry} />
      </div>
    );
  if (!events)
    return (
      <div ref={root} className="turn-steps steps-pending" aria-hidden={!live || until !== undefined}
        data-live={live && until === undefined ? "1" : undefined}>
        {live && until === undefined ? <span className="steps-loading">{tr("读取执行步骤…", "Loading execution steps…")}</span> : null}
      </div>
    );
  // No tool activity: the reply body (or its "正在回复…" placeholder) says enough.
  if (!steps.length) return null;
  return <StepGroup ref={root} projectId={projectId} steps={steps} live={live} open={open} provider={provider}
    onToggle={() => setOpen((value) => !value)}
    foot={truncated ? (
      <div className="steps-foot">{tr("步骤较多，这里只列出前一部分，完整内容见", "Only the first steps are shown. See all in")}{' '}<a className="steps-link" href={recordHref}>{tr("执行记录", "Execution records")}</a>
        .
      </div>
    ) : null} />;
}

/** The step a live group is on: the one still running, else the latest action. */
function currentStep(steps: Step[]) {
  const actions = steps.filter((step) => step.kind !== 'thinking');
  return actions.findLast((step) => step.status === 'running') ?? actions.at(-1);
}

function stepDescription(step: Step) {
  return step.kind === 'command' && step.input && typeof step.input === 'object'
    ? String((step.input as { description?: unknown }).description ?? '').trim() : '';
}

function hasStepLabel(step: Step) {
  return !!(stepDescription(step) || String(step.verb ?? '').trim() || (step.target ?? '').split('\n')[0].trim());
}

/** The live heading while the latest beat of a work block is a thought: "Thinking  first line…". */
function ThinkingNowLabel({ step }: { step: Step }) {
  const first = (step.detail ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  return (
    <span className="steps-summary steps-current" key={'thinking:' + step.id} title={first || undefined}>
      <span className="steps-current-verb">{tr('思考中', 'Thinking')}</span>
      {first ? <span className="steps-current-target" data-kind="thinking">{first}</span> : null}
    </span>
  );
}

/** CCD-style live heading: what the agent is doing right now, e.g. "运行命令 npm test". */
function CurrentStepLabel({ step }: { step: Step }) {
  const description = stepDescription(step);
  const target = (step.target ?? '').split('\n')[0].trim();
  return (
    <span className="steps-summary steps-current" key={'current:' + step.id}>
      {description ? description : <>
        <span className="steps-current-verb">{step.verb}</span>
        {target ? <span className="steps-current-target" data-kind={step.kind}>{target}</span> : null}
      </>}
    </span>
  );
}

/** The concise live heading: "Reading README.md, HANDOFF.md +2". */
function ConciseCurrentLabel({ step, ambiguous }: { step: Step; ambiguous: ReadonlySet<string> }) {
  const line = conciseStep(step, ambiguous);
  if (!line) return <CurrentStepLabel step={step} />;
  const target = objectText(line.object);
  return (
    <span className="steps-summary steps-current" key={'current:' + step.id} title={line.full}>
      <span className="steps-current-verb">{line.verb}</span>
      {target ? <span className="steps-current-target" data-object={line.object?.kind}>{target}</span> : null}
    </span>
  );
}

/** What a concise row acted on: file names, a command summary, a query, or plain words. */
function StepObjectView({ object }: { object: StepObject }) {
  switch (object.kind) {
    case 'files':
      return (
        <span className="step-target step-obj">
          {object.items.map((item, index) => <span key={index} className="step-obj-file" title={item.full}>{item.label}</span>)}
          {object.more ? <span className="step-more">+{object.more}</span> : null}
        </span>
      );
    case 'code':
      return <span className="step-target step-obj step-obj-code">{object.text}</span>;
    case 'query':
      return (
        <span className="step-target step-obj">
          “{object.query}”
          {object.scope ? <><span className="step-obj-muted"> in </span>{object.scope}</> : null}
        </span>
      );
    case 'text':
      return <span className="step-target step-obj">{object.text}</span>;
  }
}

/** Present-progressive heading for an open live group, e.g. "Running 1 command…" or "Running 1 action · 2 done". */
function liveGroupLabel(steps: Step[]): string | null {
  const actions = steps.filter((step) => step.kind !== 'thinking');
  const running = actions.filter((step) => step.status === 'running');
  if (!running.length) return null;
  const done = actions.filter((step) => step.status === 'ok').length;
  const count = running.length;
  const allCommands = running.every((step) => step.kind === 'command');
  const allReads = running.every((step) => step.kind === 'read');
  const allChanges = running.every((step) => step.kind === 'change');
  const allSearches = running.every((step) => step.kind === 'search');
  const active = allCommands
    ? tr('正在运行 {0} 条命令…', count === 1 ? 'Running 1 command…' : 'Running {0} commands…', { 0: count })
    : allReads
      ? tr('正在读取 {0} 个文件…', count === 1 ? 'Reading 1 file…' : 'Reading {0} files…', { 0: count })
      : allChanges
        ? tr('正在编辑 {0} 个文件…', count === 1 ? 'Editing 1 file…' : 'Editing {0} files…', { 0: count })
        : allSearches
          ? tr('正在搜索…', count === 1 ? 'Searching…' : 'Running {0} searches…', { 0: count })
          : tr('正在执行 {0} 项操作…', count === 1 ? 'Running 1 action…' : 'Running {0} actions…', { 0: count });
  return done ? `${active.replace(/…$/, '')} · ${tr('已完成 {0} 项', '{0} done', { 0: done })}` : active;
}

/** A collapsible run of steps: one summary line, the rows beneath it when open. */
export function StepGroup({ ref, projectId, steps, live, open, onToggle, foot, presentation = 'concise', provider, stepOpen, onStepToggle }: {
  ref?: Ref<HTMLDivElement>;
  projectId: string;
  steps: Step[];
  live: boolean;
  open: boolean;
  onToggle: () => void;
  foot?: ReactNode;
  presentation?: StepPresentation;
  /** The agent doing the work; colours its running dot. Inside a turn timeline it is inherited. */
  provider?: string;
  /** Caller-owned fold state for single rows; rows without an entry keep their own. */
  stepOpen?: Record<string, boolean>;
  onStepToggle?: (stepId: string) => void;
}) {
  useLocale();
  const ambiguous = useMemo(() => ambiguousNames(steps), [steps]);
  const context = useMemo(() => ({ mode: presentation, ambiguous }), [presentation, ambiguous]);
  const summary = summarizeSteps(steps);
  const liveLabel = live && open && summary.running ? liveGroupLabel(steps) : null;
  const label = liveLabel || summary.text || tr('查看 {0} 项操作', steps.length === 1 ? 'View 1 action' : 'View {0} actions', { 0: steps.length });
  const summaryImages = useMemo(() => [...new Map(steps.filter(step => step.status === 'ok')
    .flatMap(step => step.images ?? []).map(image => [stepImageIdentity(image), image])).values()], [steps]);
  const incomplete = (summary as typeof summary & { incomplete?: number }).incomplete ?? 0;
  // A folded live group names the current action; once open, the running row itself says it
  // and the heading returns to the tally instead of repeating the last row.
  // In a work block the latest beat may be a thought rather than an action: say so in place of
  // the previous action, on the same single line.
  const tail = steps.at(-1);
  const thinkingNow = live && !open && !summary.running && tail?.kind === 'thinking' ? tail : undefined;
  const liveStep = live && !open && !thinkingNow ? currentStep(steps) : undefined;
  const items = useMemo(() => clusterSteps(steps), [steps]);
  // A step can start before its verb/target/description stream in; never render a bare chevron.
  const current = liveStep && hasStepLabel(liveStep) ? liveStep : undefined;
  const headed = !!current || !!thinkingNow;
  // A finished group of one row (one call, or one folded run of calls) is that row: a heading
  // "Searched once" over "Searched … in src" says the same thing twice. A live group keeps its
  // heading, since its next step may arrive at any moment.
  /** Rows the caller owns (an opened thought) stay controlled; every other row keeps its own fold. */
  const controlled = (step: Step): { open?: boolean; onToggle?: () => void } =>
    stepOpen && onStepToggle && step.id in stepOpen
      ? { open: stepOpen[step.id], onToggle: () => onStepToggle(step.id) }
      : {};
  const single = !live && items.length === 1 ? items[0] : null;
  if (single) return (
    <PresentationContext.Provider value={context}>
    <div ref={ref} className="turn-steps" data-single="1" data-presentation={presentation} data-provider={provider}>
      <ol className="steps-list steps-single">
        {single.length === 1
          ? <StepRow step={single[0]} projectId={projectId} {...controlled(single[0])} />
          : <StepCluster steps={single} projectId={projectId} />}
      </ol>
      {foot}
    </div>
    </PresentationContext.Provider>
  );
  return (
    <PresentationContext.Provider value={context}>
    <div ref={ref} className="turn-steps" data-open={open ? "1" : "0"} data-live={live ? "1" : undefined}
      data-presentation={presentation} data-provider={provider}>
      <div className="steps-heading">
      {/* Only live work carries a dot; in a turn it sits on the left rail, so the line never shifts. */}
      {live ? <i className="status-dot" aria-hidden="true" data-state="running" /> : null}
      <button
        type="button"
        className="steps-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        {/* One sentence, then the line counts, then the disclosure arrow. */}
        {thinkingNow ? <ThinkingNowLabel step={thinkingNow} />
          : current ? presentation === 'concise' ? <ConciseCurrentLabel step={current} ambiguous={ambiguous} />
          : <CurrentStepLabel step={current} /> : <span className="steps-summary" key={label}>{label}</span>}
        {!headed && summary.failed ? (
          <span className="steps-badge" data-tone="bad" key={'failed:' + summary.failed}>
            {tr("，", ", ")}{summary.failed}{tr("项失败", " failed")}</span>
        ) : null}
        {!headed && incomplete ? (
          <span className="steps-badge" data-tone="wait">
            {incomplete}{tr("项未完成", " incomplete")}</span>
        ) : null}
        {live ? <span className="step-sr">{tr("进行中", "In progress")}</span> : null}
        {!headed && summary.stats ? <DiffStats additions={summary.stats.additions} deletions={summary.stats.deletions} /> : null}
        <Icon name="chev" size={13} className="steps-chev" />
      </button>
      {!open && summaryImages.length > 0 && <StepImages projectId={projectId} images={summaryImages} />}
      </div>
      {/* One observer covers the list opening, new live steps and any row's detail. */}
      <SmoothHeight>
      {open ? (
        <div className="steps-body">
          <ol className="steps-list">
            {items.map((item) => item.length === 1
              ? <StepRow key={item[0].id} step={item[0]} projectId={projectId} {...controlled(item[0])} />
              : <StepCluster key={'cluster:' + item[0].id} steps={item} projectId={projectId} />)}
          </ol>
          {foot}
        </div>
      ) : null}
      </SmoothHeight>
    </div>
    </PresentationContext.Provider>
  );
}

const KIND_ICON: Partial<Record<StepKind, IconName>> = {
  read: 'file',
  search: 'search',
  change: 'diff',
  command: 'terminal',
  browser: 'globe',
  tool: 'extensions',
  declined: 'lock',
  error: 'alert',
};

/** One quiet line glyph per kind of action, so a run reads at a glance without labels. */
function stepIconName(step: Step): IconName | null {
  const tool = step.toolName ?? '';
  if (/^(files_list|LS|Glob|list_directory)$/.test(tool)) return 'folder';
  if (/^git_/.test(tool)) return 'branch';
  if (tool === 'workspace_info') return 'laptop';
  if (tool === 'media_read') {
    if (step.media?.media_kind === 'video' || step.media?.media_kind === 'audio') return 'play';
    if (step.media?.media_kind === 'image') return 'image';
    return 'file';
  }
  if (/^(images_read|video_frames)$/.test(tool)) return 'image';
  return KIND_ICON[step.kind] ?? null;
}

/**
 * Rows carry their kind glyph only, running or not: the work block's one breathing dot says what
 * is live, and a second dot per row would pulse out of step with it. A kind without a glyph keeps
 * the slot empty so every row's text still lines up.
 */
function StepIcon({ step }: { step: Step }) {
  const name = step.status === 'failed' ? 'alert' : stepIconName(step);
  return (
    <span className="step-icon" aria-hidden="true">
      {name ? <Icon name={name} size={14} /> : null}
    </span>
  );
}

function splitPath(path: string): [string, string] {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut < 0 || cut === path.length - 1 ? ['', path] : [path.slice(0, cut + 1), path.slice(cut + 1)];
}

/** A path reads by its name; the folder it sits in stays visible but steps back. */
function PathText({ path }: { path: string }) {
  const [dir, base] = splitPath(path);
  return (
    <span className="step-path" title={path}>
      {dir ? <span className="step-path-dir">{dir}</span> : null}
      <span className="step-path-base">{base}</span>
    </span>
  );
}

const MAX_PATHS = 3;
/** Reads and writes list their files by name; other targets stay as written. */
function StepTarget({ step, text }: { step: Step; text: string }) {
  const pathLike = (step.kind === 'read' || step.kind === 'change') && !/[\s、]/.test(text);
  const paths = (step.kind === 'read' || step.kind === 'change') && step.files.length
    ? step.files : pathLike && text ? [text] : null;
  if (!paths) return <span className="step-target">{text}</span>;
  return (
    <span className="step-target step-paths">
      {paths.slice(0, MAX_PATHS).map((path, index) => <PathText key={index} path={path} />)}
      {paths.length > MAX_PATHS ? <span className="step-more">+{paths.length - MAX_PATHS}</span> : null}
    </span>
  );
}

/**
 * Consecutive finished calls of the same kind and verb (six directory listings, a run of
 * status polls) fold into one row; it opens onto the individual calls. Commands and edits
 * never fold: each is a distinct piece of work the reader should see on its own line.
 */
function stepMediaUrl(projectId: string, media: StepMedia): string {
  return (
    '/api/v1/attachments/' +
    encodeURIComponent(media.artifact.id) +
    '?' +
    new URLSearchParams({ project_id: projectId }).toString()
  );
}

function StepMediaBadge({
  media,
  open,
  onToggle,
}: {
  media: StepMedia;
  open: boolean;
  onToggle: () => void;
}) {
  const kindLabel =
    media.media_kind === 'video'
      ? tr('视频', 'Video')
      : media.media_kind === 'audio'
        ? tr('音频', 'Audio')
        : media.media_kind === 'document'
          ? 'PDF'
          : tr('图片', 'Image');
  const durationText =
    media.duration_ms !== null && media.duration_ms > 0 ? mediaTimestamp(media.duration_ms) : null;
  const meta = [kindLabel, durationText, formatBytes(media.artifact.bytes)].filter(Boolean).join(' · ');
  return (
    <button
      type="button"
      className="step-media-pill"
      aria-expanded={open}
      onClick={onToggle}
      title={`${fileBase(media.source_path)} (${meta})`}
    >
      <Icon
        name={media.media_kind === 'video' || media.media_kind === 'audio' ? 'play' : 'eye'}
        size={12}
      />
      <span>{meta}</span>
    </button>
  );
}

function StepMediaPlayer({ projectId, media }: { projectId: string; media: StepMedia }) {
  const url = stepMediaUrl(projectId, media);
  const name = fileBase(media.source_path);
  const dimensions =
    media.width && media.height ? `${media.width}×${media.height}` : null;
  const durationText =
    media.duration_ms !== null && media.duration_ms > 0 ? mediaTimestamp(media.duration_ms) : null;
  const subtitle = [
    media.artifact.mime_type,
    dimensions,
    durationText,
    formatBytes(media.artifact.bytes),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="step-media-card" data-media-kind={media.media_kind}>
      <div className="step-media-header">
        <div className="step-media-meta">
          <strong title={media.source_path}>{name}</strong>
          <span>{subtitle}</span>
        </div>
        <a
          className="step-media-open"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icon name="external" size={13} />
          <span>{tr('打开媒体', 'Open media')}</span>
        </a>
      </div>
      {media.media_kind === 'video' ? (
        <video className="step-media-video" controls preload="metadata" src={url} />
      ) : media.media_kind === 'audio' ? (
        <audio className="step-media-audio" controls preload="metadata" src={url} />
      ) : media.media_kind === 'image' ? (
        <img className="step-media-image" loading="lazy" decoding="async" src={url} alt={name} />
      ) : null}
    </div>
  );
}

function clusterSteps(steps: Step[]): Step[][] {
  const joinable = (step: Step) =>
    step.status === 'ok' && step.kind !== 'thinking' && step.kind !== 'change' && !step.stats && !step.images?.length && !step.media &&
    !(step.kind === 'command' && step.action === 'command_start');
  const items: Step[][] = [];
  for (const step of steps) {
    const last = items.at(-1);
    const head = last?.[0];
    if (last && head && joinable(step) && joinable(head) && head.kind === step.kind && head.verb === step.verb)
      last.push(step);
    else items.push([step]);
  }
  return items;
}

const MAX_CLUSTER_TARGETS = 3;

function StepCluster({ steps, projectId }: { steps: Step[]; projectId: string }) {
  useLocale();
  const { mode, ambiguous } = useContext(PresentationContext);
  const [open, setOpen] = useState(false);
  const head = steps[0];
  const concise = mode === 'concise' ? conciseStep(head, ambiguous) : null;
  const targets = concise
    ? steps.map((step) => objectText(conciseStep(step, ambiguous)?.object)).filter(Boolean)
    : steps.map((step) => (step.target ?? '').split('\n')[0].trim()).filter(Boolean);
  const shownTargets = targets.slice(0, MAX_CLUSTER_TARGETS);
  const hiddenTargets = Math.max(0, targets.length - shownTargets.length);
  return (
    <li className="step step-cluster" data-kind={head.kind} data-status="ok" data-open={open ? '1' : undefined}>
      <div className="step-row-heading">
        <button type="button" className="step-line" aria-expanded={open} onClick={() => setOpen((value) => !value)}
          title={concise ? steps.map((step) => conciseStep(step, ambiguous)?.full).join('\n') : undefined}>
          <StepIcon step={head} />
          <span className="step-verb">{concise ? concise.verb : head.verb}</span>
          <span className={'step-target step-cluster-targets' + (concise ? ' step-obj step-obj-list' : '')}>
            {shownTargets.map((target, index) => <span key={index}>{target}</span>)}
            {hiddenTargets > 0 ? <span className="step-obj-muted">+{hiddenTargets}</span> : null}
          </span>
          <span className="step-fill" />
          <span className="step-status step-count">{tr('{0} 次', '{0} calls', { 0: steps.length })}</span>
          <Icon name="chev" size={12} className="step-chev" />
        </button>
      </div>
      {open ? (
        <ol className="steps-list step-cluster-list">
          {steps.map((step) => <StepRow key={step.id} step={step} projectId={projectId} />)}
        </ol>
      ) : null}
    </li>
  );
}

export function StepRow({ step, projectId, open: openProp, onToggle }: {
  step: Step;
  projectId: string;
  /** Caller-owned fold state: a turn timeline keeps a thought the reader opened open across deltas. */
  open?: boolean;
  onToggle?: () => void;
}) {
  useLocale();
  const { mode, ambiguous } = useContext(PresentationContext);
  const concise = mode === 'concise' ? conciseStep(step, ambiguous) : null;
  // Detail stays folded until the reader asks for it, even while the call runs.
  const [selfOpen, setSelfOpen] = useState(false);
  const open = openProp ?? selfOpen;
  const toggle = onToggle ?? (() => setSelfOpen((value) => !value));
  // Rebuilt steps are new objects; the view follows the call and its latest result.
  const view = useMemo(() => stepView(step), [step]);
  // A successful call reads as its command, diff, matches or text; failures keep the raw exchange in view.
  const raw = !view || step.status !== 'ok';
  const description = step.kind === 'command' && step.input && typeof step.input === 'object'
    ? String((step.input as { description?: unknown }).description ?? '').trim() : '';
  const hasDetail =
    !!view ||
    !!step.media ||
    !!step.failure ||
    !!step.output ||
    (step.kind === "thinking" && !!step.detail) ||
    (step.input !== undefined && step.kind !== "thinking") ||
    step.result !== undefined;
  const input = step.input === undefined ? "" : pretty(step.input, 4000);
  const result =
    step.result === undefined
      ? ""
      : typeof step.result === "string"
        ? (() => {
            try {
              return pretty(parseToolResultJson(step.result), 4000);
            } catch {
              return clip(step.result);
            }
          })()
        : pretty(step.result, 4000);
  const initialResult = step.initialResult === undefined ? '' : (() => {
    if (typeof step.initialResult !== 'string') return pretty(step.initialResult, 4000);
    try { return pretty(parseToolResultJson(step.initialResult), 4000); }
    catch { return clip(step.initialResult); }
  })();
  const replyActions = useReplyActions();
  const menu = useContextMenuState();
  const openMenu = (event: ReactMouseEvent<HTMLLIElement>) => {
    if (event.defaultPrevented || event.shiftKey || step.kind === 'thinking'
      || selectionAt(event.clientX, event.clientY)) return;
    event.preventDefault();
    const copy = (text: string, done: string) => () => void copyText(text).then(() => toast(done, 'ok'));
    const paths = [...new Set(view?.kind === 'diff' || view?.kind === 'read' ? view.files.map(file => file.path)
      : view?.kind === 'search' ? view.groups.map(group => group.path) : [])];
    const output = view?.kind === 'command' ? view.output ?? step.output : step.output;
    const first: ContextMenuItem[] = [];
    if (view?.kind === 'command') {
      first.push({ id: 'copy-command', label: t('复制命令', 'Copy command'), icon: <Icon name="copy" size={16} />,
        onSelect: copy(view.script, t('已复制命令', 'Command copied')) });
    }
    if (output) {
      first.push({ id: 'copy-output', label: t('复制输出', 'Copy output'), icon: <Icon name="terminal" size={16} />,
        onSelect: copy(output, t('已复制输出', 'Output copied')) });
    }
    if (view?.kind === 'search' && view.query) {
      first.push({ id: 'copy-query', label: t('复制搜索内容', 'Copy search query'), icon: <Icon name="search" size={16} />,
        onSelect: copy(view.query, t('已复制搜索内容', 'Search query copied')) });
    }
    const openFile = replyActions?.openFile;
    if (openFile && paths.length === 1) {
      first.push({ id: 'open', label: t('打开文件', 'Open file'), icon: <Icon name="file" size={16} />,
        onSelect: () => openFile({ path: paths[0] }) });
    } else if (openFile && paths.length > 1) {
      first.push({ id: 'open', label: t('打开文件', 'Open file'), icon: <Icon name="file" size={16} />,
        submenu: paths.slice(0, MENU_FILES).map(path => ({ id: 'open:' + path, label: fileBase(path), title: path,
          icon: <Icon name="file" size={16} />, onSelect: () => openFile({ path }) })) });
    }
    if (paths.length) {
      first.push({ id: 'copy-paths', label: paths.length === 1 ? t('复制路径', 'Copy path') : t('复制 {0} 个路径', 'Copy {0} paths', { 0: paths.length }),
        icon: <Icon name="link" size={16} />, onSelect: copy(paths.join('\n'), t('已复制路径', 'Path copied')) });
    }
    const second: ContextMenuItem[] = [];
    if (hasDetail) {
      second.push({ id: 'detail', label: open ? t('收起详情', 'Hide details') : t('展开详情', 'Show details'),
        icon: <Icon name="expand" size={16} />, onSelect: toggle });
    }
    if (step.operationId) {
      second.push({ id: 'record', label: t('查看操作记录', 'View operation record'), icon: <Icon name="records" size={16} />,
        onSelect: () => { window.location.hash = href({ project: projectId, view: 'records', item: step.operationId! }); } });
    }
    if (!first.length && !second.length) return;
    const kindTitle = step.kind === 'command' ? t('运行命令', 'Command') : step.kind === 'change' ? t('文件改动', 'File change')
      : step.kind === 'read' ? t('读取文件', 'File read') : step.kind === 'search' ? t('搜索', 'Search')
        : step.kind === 'browser' ? t('浏览器操作', 'Browser action') : t('工具调用', 'Tool call');
    const preview = view?.kind === 'command' ? view.script.split('\n')[0]
      : paths.length === 1 ? paths[0] : undefined;
    menu.open(menuAnchor(event, event.currentTarget.querySelector('.step-line')), event.currentTarget, {
      label: kindTitle,
      header: { title: kindTitle, meta: step.toolName || undefined, preview },
      groups: [first, second],
    }, event.currentTarget);
  };
  return (
    <li className="step" data-kind={step.kind} data-status={step.status} data-failure={step.failure?.category}
      onContextMenu={openMenu}>
      {menu.element}
      <div className="step-row-heading">
      <button
        type="button"
        className="step-line"
        aria-expanded={hasDetail ? open : undefined}
        disabled={!hasDetail}
        onClick={toggle}
        title={concise?.full}
      >
        <StepIcon step={step} />
        {concise ? <>
          <span className="step-verb">{concise.verb}</span>
          {concise.object ? <StepObjectView object={concise.object} /> : <span className="step-target" />}
        </> : description ? (
          <span className="step-verb step-title">{description}</span>
        ) : <span className="step-verb">{step.kind === 'thinking' ? tr('思考', 'Thought') : step.verb}</span>}
        {concise ? null : description ? null : step.target ? (
          /* A shell launched with a script reads as that script, as typed. */
          <StepTarget step={step} text={view?.kind === 'command' ? view.script.split('\n')[0] : step.target} />
        ) : step.kind === "thinking" && step.detail ? (
          <span className="step-target step-thought">
            {step.detail.split("\n")[0]}
          </span>
        ) : (
          <span className="step-target" />
        )}
        <span className="step-fill" />
        {step.stats && !step.stats.binary ? (
          <DiffStats additions={step.stats.additions} deletions={step.stats.deletions} />
        ) : null}
        {concise ? (
          /* A concise row stays silent on success; only trouble earns words at the row end. */
          <span className="step-status">
            {step.status === 'running' ? <span className="step-sr">{STATUS.running}</span> : concise.status ?? ''}
          </span>
        ) : <span className="step-status">
          {/* The spinning glyph already marks a running row; the word stays for screen readers. */}
          {step.kind === "thinking"
            ? ""
            : step.status === "running"
              ? <span className="step-sr">{STATUS.running}</span>
            : step.status === "ok"
              ? (step.detail ?? "")
              : step.failure?.label ?? STATUS[step.status] ?? STATUS.incomplete}
          {step.status !== "ok" &&
          (step.failure?.reason || step.detail) &&
          step.kind !== "thinking" &&
          step.kind !== "declined"
            ? " · " + (step.failure?.reason ?? step.detail)
            : ""}
        </span>}
        {hasDetail ? <Icon name="chev" size={12} className="step-chev" /> : null}
      </button>
      {step.status === 'ok' && step.media && step.media.media_kind !== 'image' ? (
        <StepMediaBadge media={step.media} open={open} onToggle={toggle} />
      ) : null}
      {step.status === 'ok' && !!step.images?.length && <StepImages projectId={projectId} images={step.images} />}
      </div>
      {step.status === "waiting" && step.operationId ? (
        <a
          className="btn sm step-record"
          href={href({ project: projectId, view: "records", item: step.operationId })}
        >{tr("查看操作记录", "View operation record")}</a>
      ) : null}
      {open ? (
        <div className="step-detail">
          {step.failure ? <p className="step-note">{step.failure.label} · {step.failure.reason}</p> : null}
          {step.kind === "thinking" || step.kind === "declined" ? (
            <p className="step-note">{step.detail}</p>
          ) : null}
          {step.status === 'ok' && step.media ? (
            <StepMediaPlayer projectId={projectId} media={step.media} />
          ) : null}
          {view ? <StepViewBody view={view} running={step.status === 'running'} /> : null}
          {(() => {
            const exchange = <>
              {step.output && view?.kind !== 'command' ? (
                <>
                  <span className="step-label">{tr("输出", "Output")}</span>
                  <pre>{clip(step.output)}</pre>
                </>
              ) : null}
              {input && step.kind !== "thinking" ? (
                <>
                  <span className="step-label">{tr("输入", "Input")}</span>
                  <pre>{input}</pre>
                </>
              ) : null}
              {result && (!step.output || step.kind === 'command') ? (
                <>
                  <span className="step-label">{initialResult ? tr("最新执行结果", "Latest execution result") : tr("结果", "Result")}</span>
                  <pre>{result}</pre>
                </>
              ) : null}
            </>;
            // Successful calls tuck the raw request and response away, as CCD does.
            return raw ? exchange : input || result ? <details className="step-raw">
              <summary>{tr("原始数据", "Raw data")}</summary>
              <div className="step-raw-body">{exchange}</div>
            </details> : null;
          })()}
          {initialResult ? <details className="step-initial-receipt">
            <summary>{tr('启动时回执', 'Initial launch receipt')}</summary>
            <pre>{initialResult}</pre>
          </details> : null}
        </div>
      ) : null}
    </li>
  );
}
