import { t as tr, useLocale } from './lib-i18n.ts';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {useTerminalSelectionDraft} from './lib-terminal-selection.ts';
import {useBrowserElementDraft} from './lib-browser-element-draft.ts';
import { read, mutate, replayIntent, forgetIntent, intents, newId, toApiError, type ApiError, type Data, type Intent } from "./lib-api.ts";
import { href, useResource } from "./lib-hooks.ts";
import { useToolbarFit } from "./lib-toolbar-fit.ts";
import { useOnChange, useVisiblePoll } from "./lib-hooks2.ts";
import { useStore } from "./lib-store.ts";
import { createComposerKeys, scheduleTextareaScrollToCaretEnd } from "./lib-composer-keys.ts";
import { AssistantActions, ChatMessage, CopyAction } from "./ui-conversation.tsx";
import { UserQuestionEntries, useUserQuestions } from './ui-user-questions.tsx';
import { InterleavedReply } from './ui-interleaved-reply.tsx';
import { replyTimelineParts } from './lib-interjection-transcript.ts';
import { teamQuestionTimeline } from './lib-question-timeline.ts';
import { NativeSubagentLayout } from './ui-native-subagents.tsx';
import { ConversationChangesCard } from './ui-changes-card.tsx';
import { Button, Empty, ErrorNote, Notice } from "./ui-kit.tsx";
import { attentionReason, type Tone } from "./lib-labels.ts";
import { englishPendingLabel, teamConversationActivity } from "./lib-agent-activity.ts";
import { resolveChatScroll, resolveChatWheel } from "./lib-chat-scroll.ts";
import { teamInterjectionForDisplay, teamInterjectionLabel, unshownTeamInterjections } from './lib-team-chat-controls.ts';
import { clock } from "./lib-format.ts";
import { Icon } from "./ui-icons.tsx";
import {
  formatTurnNavPreview,
  formatTurnNavReplyPreview,
  type TurnNavItem,
} from "./lib-turn-navigator.ts";
import { TurnNavigator, scrollTurnIntoView, useTurnNavActiveId } from "./ui-turn-navigator.tsx";
import { BackgroundTasksIndicator } from "./ui-background-tasks.tsx";
import "./styles-team-chat.css";

type ChatFeed = Data<"teams.chat">;
type ChatItem = ChatFeed["items"][number];
type History = {key: string; items: ChatItem[]; next: number | null; more: boolean};
const pageSize = 30;
// Drafts survive switching between teams in this tab; they are never persisted to disk.
const drafts = new Map<string, string>();
const stateLabel: Record<ChatItem["state"], [string, Tone]> = {
  get queued(): [string, Tone] { return [tr("等待回复", "Waiting for reply"), "muted"]; }, get running(): [string, Tone] { return [tr("回复中", "Replying"), "active"]; }, completed: ["", "ended"],
  // These are durable execution facts. Keep them out of the conversation's visual status;
  // the inline note below gives the user the next useful action in ordinary chat language.
  blocked: ["", "wait"], failed: ["", "bad"], cancelled: ["", "muted"], unknown: ["", "unknown"],
};
const merge = (older: ChatItem[], incoming: ChatItem[]) => [...new Map(
  [...older, ...incoming].map((item) => [item.id, item]),
).values()].sort((a, b) => a.sequence - b.sequence);

export interface TeamChatProps {
  teamId: string;
  conversationId?: string;
  projectId: string;
  team: Data<"teams.get"> | null;
  bound: boolean;
  goal?: string;
  supervisorName: string;
  supervisorProfileId: string;
  canOperate: boolean;
  disabledReason?: string;
  permissionControl?: ReactNode;
  dashboard?: ReactNode;
  refreshKey?: number;
  resetKey?: number;
  onChanged?: () => void;
  onStartSend?: (text: string) => Promise<unknown>;
  onInspectEvidence?: () => void;
  replying?: boolean;
  interject?: boolean;
  canStop?: boolean;
  stopping?: boolean;
  onStop?: () => Promise<unknown>;
}

/** A team's public conversation has exactly two roles: the owner and supervisor. */
export function TeamChat(props: TeamChatProps) {
 useLocale();
  return <NativeSubagentLayout projectId={props.projectId} teamId={props.teamId} refreshKey={props.refreshKey} readOnly={props.canStop === false}>
    <TeamChatSurface key={props.projectId + ":" + props.teamId} {...props} />
  </NativeSubagentLayout>;
}

function TeamChatSurface({teamId, conversationId, projectId, team, bound, goal, supervisorName, supervisorProfileId,
  canOperate, disabledReason, permissionControl, dashboard, refreshKey, resetKey, onChanged, onStartSend, onInspectEvidence, replying, interject = false, canStop = canOperate, stopping, onStop}: TeamChatProps) {
  const teamLocale = useLocale();
  const id = useId();
  const draftKey = projectId + ":" + teamId;
  const feedKey = draftKey + ":" + (resetKey ?? 0);
  const currentKey = useRef(feedKey);
  currentKey.current = feedKey;
  const [draft, setDraft] = useState(() => drafts.get(draftKey) ?? "");
  const [history, setHistory] = useState<History>({key: feedKey, items: [], next: null, more: false});
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderError, setOlderError] = useState<ApiError>();
  const [locating, setLocating] = useState(false);
  const [locateError, setLocateError] = useState<ApiError>();
  const [locatedGap, setLocatedGap] = useState<{key: string; id: string; sequence: number} | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError>();
  const [queryNote, setQueryNote] = useState("");
  const [receipts, setReceipts] = useState<Data<'teams.interject'>[]>([]);
  const [pendingInput, setPendingInput] = useState<{ id: string; text: string; created_at: string } | null>(null);
  const [awayFromEnd, setAwayFromEnd] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const compose = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = compose.current;
    const root = panel.current;
    if (!node || !root) return;
    const update = () => root.style.setProperty('--tc-foot-h', `${node.offsetHeight}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const input = useRef<HTMLTextAreaElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  useToolbarFit(toolbar);
  useTerminalSelectionDraft({projectId,target:conversationId?{kind:'team_conversation',id:conversationId}:undefined,draft,setDraft,input,maximum:50000,label:tr('终端输出','Terminal output')});
  useBrowserElementDraft({projectId,target:conversationId?{kind:'team_conversation',id:conversationId}:undefined,draft,setDraft,input,maximum:50000,supportsAttachments:false});
  const messageNodes = useRef(new Map<string, HTMLDivElement>());
  const olderRequest = useRef<AbortController | null>(null);
  const locateRequest = useRef<AbortController | null>(null);
  const rebuildRequest = useRef<AbortController | null>(null);
  const prependHeight = useRef<number | null>(null);
  const readingAnchor = useRef<{id: string; offset: number} | null>(null);
  const followEnd = useRef(true);
  const submitting = useRef(false);
  const stopGeneration = useRef(0);
  const keyboard = useRef(createComposerKeys());
  const unresolved = useStore(intents).filter((intent) => ["teams.send", "teams.interject"].includes(intent.method)
    && intent.scope?.team_id === teamId && intent.error);
  const source = useResource(bound ? "team-chat:" + feedKey : null,
    (signal) => read("teams.chat", {team_id: teamId, limit: pageSize}, signal));
  useOnChange(() => { if (bound) source.reload(); }, [refreshKey, team?.revision]);
  useEffect(() => {
    if (draft) {
      drafts.delete(draftKey); drafts.set(draftKey, draft);
      if (drafts.size > 30) drafts.delete(drafts.keys().next().value!);
    } else drafts.delete(draftKey);
  }, [draft, draftKey]);
  useEffect(() => {
    olderRequest.current?.abort(); locateRequest.current?.abort(); rebuildRequest.current?.abort(); rebuildRequest.current = null; setOlderBusy(false); setOlderError(undefined);
    setLocating(false); setLocateError(undefined); setLocatedGap(null); readingAnchor.current = null;
    setError(undefined); setQueryNote(""); followEnd.current = true; setAwayFromEnd(false);
    prependHeight.current = null;
  }, [feedKey]);
  useEffect(() => () => { olderRequest.current?.abort(); locateRequest.current?.abort(); rebuildRequest.current?.abort(); }, []);
  useEffect(() => {
    if (!source.data) return;
    const incoming = source.data;
    setHistory((old) => {
      const same = old.key === feedKey && old.items.length > 0
        && incoming.items.length > 0 && incoming.items.at(-1)!.sequence >= old.items.at(-1)!.sequence;
      return {key: feedKey, items: same ? merge(old.items, incoming.items) : incoming.items,
        next: same ? old.next : incoming.next_before, more: same ? old.more : incoming.has_more};
    });
  }, [source.data, feedKey]);
  const items = useMemo(() => history.key === feedKey ? history.items : [], [history, feedKey]);
  const outstandingReceipts = unshownTeamInterjections(receipts, items);
  const visiblePending = pendingInput && unshownTeamInterjections([pendingInput], items).length ? pendingInput : null;
  const rememberReceipt = (receipt: Data<'teams.interject'>) => setReceipts(previous =>
    [...previous.filter(item => item.id !== receipt.id), receipt]);
  useEffect(() => {
    setReceipts(previous => {
      const remaining = previous.filter(receipt => {
        const stored = items.find(item => item.interjection?.id === receipt.id)?.interjection;
        return !stored || teamInterjectionForDisplay(stored, receipt) === receipt;
      });
      return remaining.length === previous.length ? previous : remaining;
    });
  }, [items]);
  useVisiblePoll(() => {
    if (!bound) return;
    if (source.data?.items.some((item) => item.assistant_output?.rebuilding)) {
      source.reload();
      return;
    }
    const rebuilding = items.find((item) => item.assistant_output?.rebuilding);
    if (!rebuilding || rebuildRequest.current) return;
    const requestKey = feedKey, controller = new AbortController();
    rebuildRequest.current = controller;
    void read("teams.chat", { team_id: teamId, before: rebuilding.sequence + 1, limit: 1 }, controller.signal)
      .then((page) => {
        if (controller.signal.aborted || currentKey.current !== requestKey) return;
        setHistory((old) => old.key === requestKey ? { ...old, items: merge(old.items, page.items) } : old);
      })
      .catch(() => { /* Keep the original reply while its persisted events are unavailable. */ })
      .finally(() => { if (rebuildRequest.current === controller) rebuildRequest.current = null; });
  }, 2000);
  const lastScrollTop = useRef(0);
  const pinToBottom = (node: HTMLDivElement) => {
    node.scrollTop = node.scrollHeight;
    lastScrollTop.current = node.scrollTop;
  };
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const anchor = readingAnchor.current;
    const anchorNode = anchor ? messageNodes.current.get(anchor.id) : null;
    if (anchor && anchorNode) {
      node.scrollTop += anchorNode.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset;
      lastScrollTop.current = node.scrollTop;
    } else if (prependHeight.current !== null) {
      node.scrollTop += node.scrollHeight - prependHeight.current;
      lastScrollTop.current = node.scrollTop;
    } else if (followEnd.current) {
      pinToBottom(node);
    }
    prependHeight.current = null; readingAnchor.current = null;
  }, [items]);
  // The shared Markdown renderer coalesces streaming text. Follow its actual height only
  // when the user has not scrolled away; never pull them out of an older reply.
  useEffect(() => {
    const node = column.current;
    const scroller = scroll.current;
    if (!node || !scroller) return;
    const observer = new ResizeObserver(() => {
      if (followEnd.current && scroll.current) pinToBottom(scroll.current);
    });
    observer.observe(node);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);
  const changed = () => { source.reload(); onChanged?.(); };
  const questions = useUserQuestions({projectId, teamId: bound ? teamId : undefined, refreshKey, onChanged: changed});
  const questionMemberName = (memberId: string) => team?.roster.find(member => member.member_id === memberId)?.name;
  const older = async () => {
    if (olderBusy || !bound || !history.more || history.next === null) return;
    const requestKey = feedKey, controller = new AbortController();
    olderRequest.current?.abort(); olderRequest.current = controller;
    setOlderBusy(true); setOlderError(undefined);
    try {
      const result = await read("teams.chat", {team_id: teamId, before: history.next, limit: pageSize}, controller.signal);
      if (controller.signal.aborted || currentKey.current !== requestKey) return;
      followEnd.current = false;
      const viewportTop = scroll.current?.getBoundingClientRect().top ?? 0;
      const visible = [...messageNodes.current].find(([, node]) => node.getBoundingClientRect().bottom > viewportTop);
      readingAnchor.current = visible ? {id: visible[0], offset: visible[1].getBoundingClientRect().top - viewportTop} : null;
      prependHeight.current = scroll.current?.scrollHeight ?? null;
      setHistory((old) => old.key === requestKey ? {key: requestKey,
        items: merge(result.items, old.items), next: result.next_before, more: result.has_more} : old);
    } catch (caught) {
      if (!controller.signal.aborted) setOlderError(toApiError(caught));
    } finally {
      if (!controller.signal.aborted && currentKey.current === requestKey) setOlderBusy(false);
    }
  };
  const status = source.data?.status ?? team?.status;
  const canSend = canOperate && !stopping && !busy && !unresolved.length
    && !error?.uncertain && !!draft.trim() && (bound || !!onStartSend);
  const send = async () => {
    if (!canSend || submitting.current) return;
    const text = draft.trim();
    const generation = stopGeneration.current;
    submitting.current = true; setBusy("send"); setError(undefined); setQueryNote("");
    try {
      if (!bound) await onStartSend!(text);
      else {
        // A prior reply can update the revision between typing and sending.
        const latest = await read("teams.get", {team_id: teamId});
        // Stopping while this read was pending must not submit a new message afterwards.
        if (generation !== stopGeneration.current) return;
        if (interject) {
          const inputId = newId('team-interjection');
          setPendingInput({ id: inputId, text, created_at: new Date().toISOString() });
          const receipt = await mutate('teams.interject', { team_id: teamId, expected_revision: latest.revision,
            interjection: { id: inputId, member_id: latest.definition.supervisor_member_id, mode: 'append', text },
            idempotency_key: newId('team-interjection-intent') }, tr('插话', 'Follow-up message'),
          { project_id: projectId, team_id: teamId });
          rememberReceipt(receipt);
        } else {
          await mutate("teams.send", {team_id: teamId, expected_revision: latest.revision,
            id: newId("team-turn"), text, idempotency_key: newId("team-message")}, tr("发送给主管", "Send to lead"),
            {project_id: projectId, team_id: teamId});
        }
      }
      setDraft((value) => value.trim() === text ? "" : value);
      followEnd.current = true; setAwayFromEnd(false); changed();
    } catch (caught) {
      setError(toApiError(caught));
    } finally {
      submitting.current = false; setBusy(null); setPendingInput(null); input.current?.focus({preventScroll: true});
    }
  };
  const clearSentDraft = (intent: Intent) => {
    const params = intent.params as {text?: string; interjection?: {text: string}};
    const text = params.interjection?.text ?? params.text;
    setDraft((value) => value.trim() === text ? "" : value);
  };
  const resolve = async (intent: Intent, replay: boolean) => {
    if (busy || submitting.current) return;
    submitting.current = true; setBusy(intent.requestId); setError(undefined); setQueryNote("");
    try {
      if (replay) {
        const result = await replayIntent(intent);
        if (intent.method === 'teams.interject') rememberReceipt(result as Data<'teams.interject'>);
      }
      else if (intent.method === 'teams.interject') {
        const params = intent.params as {team_id: string; interjection: {id: string; member_id: string}};
        const list = await read('teams.interjections', {team_id: teamId, member_id: params.interjection.member_id, include_resolved: true, limit: 200});
        const receipt = list.find(item => item.id === params.interjection.id);
        if (!receipt) {
          setQueryNote(tr('尚未查到这条插话，可按原编号重放核对。', 'This follow-up was not found. Replay the original request to check it.'));
          return;
        }
        rememberReceipt(receipt); forgetIntent(intent.requestId);
      }
      else {
        const params = intent.params as {id?: string; team_id?: string};
        if (!params.id || params.team_id !== teamId) throw new Error(tr("原请求不属于当前会话，请到未确认操作中核对。", "The original request belongs to another conversation. Check Unconfirmed operations."));
        const job = await read("teams.get_job", {job_id: params.id});
        if (job.team_id !== teamId) throw new Error(tr("查询到的记录不属于当前编队。", "The record belongs to another squad."));
        forgetIntent(intent.requestId);
      }
      clearSentDraft(intent); changed();
    } catch (caught) {
      const failure = toApiError(caught);
      if (!replay && failure.code === "NOT_FOUND") setQueryNote(tr("还未查到原请求。可以按原编号重放，消息不会重复登记。", "Original request not found yet. Replay its ID without duplicating the message."));
      else setError(failure);
    } finally { submitting.current = false; setBusy(null); }
  };
  const jump = (messageId?: string | null) => {
    const node = scroll.current;
    const target = messageId ? messageNodes.current.get(messageId) : undefined;
    if (target && node) {
      followEnd.current = false;
      node.scrollTo({top: target.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop - 16});
      target.focus({preventScroll: true});
    } else if (node) { followEnd.current = true; pinToBottom(node); setAwayFromEnd(false); }
  };
  const approvals = source.data?.pending_approvals ?? [];
  const latestId = source.data?.latest_result_id;
  const locateLatest = async () => {
    if (!latestId || locating) return;
    if (messageNodes.current.has(latestId)) { jump(latestId); return; }
    const sequence = source.data?.latest_result_sequence;
    if (sequence == null) { source.reload(); return; }
    const requestKey = feedKey, controller = new AbortController();
    locateRequest.current?.abort(); locateRequest.current = controller;
    setLocating(true); setLocateError(undefined);
    try {
      const result = await read("teams.chat", {team_id: teamId, before: sequence + 1, limit: 1}, controller.signal);
      if (controller.signal.aborted || currentKey.current !== requestKey) return;
      const item = result.items.find((entry) => entry.id === latestId);
      if (!item) throw new Error(tr("回复记录已更新，请重新读取对话。", "Reply record updated. Reload the conversation."));
      followEnd.current = false;
      setLocatedGap({key: requestKey, id: item.id, sequence: item.sequence});
      setHistory((old) => old.key === requestKey ? {...old, items: merge(old.items, [item])} : old);
      requestAnimationFrame(() => { if (!controller.signal.aborted && currentKey.current === requestKey) jump(item.id); });
    } catch (caught) {
      if (!controller.signal.aborted) setLocateError(toApiError(caught));
    } finally {
      if (!controller.signal.aborted && currentKey.current === requestKey) setLocating(false);
    }
  };
  const currentReply = items.at(-1);
  const teamTurnNavItems = useMemo<TurnNavItem[]>(() => {
    void teamLocale;
    const result: TurnNavItem[] = [];
    for (let i = 0; i < items.length; i++) {
      const entry = items[i]!;
      if (entry.role !== 'user') continue;
      const nextEntry = items[i + 1];
      const nextIsReply = nextEntry?.role === 'assistant';
      result.push({
        id: entry.id,
        index: result.length + 1,
        preview: formatTurnNavPreview(entry.text, 0, {
          attachment: (count) =>
            tr(`[${count} 个附件]`, count === 1 ? '[1 attachment]' : `[${count} attachments]`),
          empty: tr('（空消息）', '(Empty message)'),
        }),
        replyPreview: nextIsReply ? formatTurnNavReplyPreview(nextEntry.text) : '',
        createdAt: entry.created_at,
        running:
          entry.state === 'running' ||
          entry.state === 'queued' ||
          (nextIsReply && (nextEntry.state === 'running' || nextEntry.state === 'queued')),
        failed: entry.state === 'failed' || (nextIsReply && nextEntry.state === 'failed'),
      });
    }
    return result;
  }, [items, teamLocale]);
  const resolveTeamTurnElement = useMemo(
    () => (_container: HTMLElement, entryId: string) => messageNodes.current.get(entryId) ?? null,
    [],
  );
  const { activeId: activeTeamTurnId, lockActive: lockActiveTeamTurn } = useTurnNavActiveId({
    containerRef: scroll,
    paneRef: panel,
    items: teamTurnNavItems,
    resolveElement: resolveTeamTurnElement,
    scopeKey: feedKey,
  });
  const teamHighlightCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => teamHighlightCleanupRef.current?.(), [feedKey]);
  const jumpToTeamTurn = useCallback(
    (entryId: string) => {
      const node = scroll.current;
      const target = messageNodes.current.get(entryId);
      if (!node || !target) return;
      lockActiveTeamTurn(entryId);
      followEnd.current = false;
      lastScrollTop.current = node.scrollTop;
      scrollTurnIntoView({
        container: node,
        target,
        headInset: 0,
        highlightCleanupRef: teamHighlightCleanupRef,
      });
    },
    [lockActiveTeamTurn],
  );
  const composeHint = !canOperate ? disabledReason ?? tr("暂时无法发送，草稿会保留", "Cannot send right now. Your draft is preserved.")
    : unresolved.length ? tr("先核对上一条消息", "Check the previous message first")
    : status === "paused" || status === "cancelled" ? ""
    : status === "running" ? "" : "";
  return <section className="tc-panel" ref={panel} aria-label={tr("与主管对话", "Talk to the lead")}>
    <div className="tc-toolbar">
      <div className="tc-toolbar-actions">
        {latestId && <Button small variant="quiet" busy={locating} onClick={() => void locateLatest()}>{tr("最新回复 ↓", "Latest reply ↓")}</Button>}
        {onInspectEvidence && <Button small variant="quiet" onClick={onInspectEvidence}>{tr("检查与记录", "Checks and records")}</Button>}
      </div>
    </div>
    <div className="tc-log" ref={scroll} tabIndex={0} aria-label={tr("主管对话记录", "Lead conversation history")} onScroll={() => {
      const node = scroll.current;
      if (!node) return;
      const next = resolveChatScroll({
        scrollTop: node.scrollTop,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
        stayAtBottom: followEnd.current,
        lastScrollTop: lastScrollTop.current,
        restoring: prependHeight.current !== null,
      });
      followEnd.current = next.stayAtBottom;
      if (next.pinToBottom) {
        pinToBottom(node);
        return;
      }
      lastScrollTop.current = next.lastScrollTop;
      setAwayFromEnd(next.jumpVisible);
    }} onWheel={(event) => {
      const node = event.currentTarget;
      lastScrollTop.current = node.scrollTop;
      const nextFollow = resolveChatWheel(node, event, followEnd.current);
      followEnd.current = nextFollow;
      if (nextFollow) setAwayFromEnd(false);
    }} onPointerDown={(event) => {
      lastScrollTop.current = event.currentTarget.scrollTop;
    }}>
      <div className="tc-column" ref={column}>
        <ErrorNote error={source.error} onRetry={source.reload} title={tr("对话暂未更新", "Conversation not updated yet")} />
        <ErrorNote error={olderError} onRetry={() => void older()} />
        <ErrorNote error={locateError} onRetry={() => void locateLatest()} />
        {history.key === feedKey && history.more && <div className="tc-history-control"><Button small variant="quiet" busy={olderBusy} onClick={() => void older()}>{tr("加载更早的对话", "Load earlier messages")}</Button></div>}
        {!bound && goal?.trim() && <ChatMessage role="user" text={goal} agentName={supervisorName} />}
        {!items.length && !goal?.trim() && <Empty title={bound && source.loading ? tr("正在读取对话…", "Loading conversation…") : tr("把任务交给编队", "Give the squad a task")} seedId={supervisorProfileId}>{bound ? tr("主管的回复会显示在这里。", "The lead's reply will appear here.") : tr("告诉主管要做什么，编队会自行安排工作。", "Tell the lead what to do. The squad will organize the work.")}</Empty>}
        <div className="tc-messages" aria-live="off">
          {teamQuestionTimeline(items, questions.records).map((entry) => {
            if (entry.kind === 'question') return <UserQuestionEntries key={'question:' + entry.item.id}
              records={[entry.item]} onChanged={questions.changed} memberName={questionMemberName} />;
            const item = entry.item;
            const speaker = team?.roster.find((member) => member.member_id === item.member_id);
            const activity = item.role === "assistant" ? teamConversationActivity(item) : null;
            const lead = !speaker || speaker.agent_profile_id === supervisorProfileId;
            const working = ["queued", "running"].includes(item.state);
            return <div key={item.id} className="tc-message" tabIndex={-1}
            ref={(node) => { if (node) messageNodes.current.set(item.id, node); else messageNodes.current.delete(item.id); }}>
            <InterleavedReply projectId={projectId} onQuestionChanged={questions.changed} memberName={questionMemberName}
              parts={item.role === 'assistant' ? replyTimelineParts({text:item.text, output:item.assistant_output,
                items:[],sessionId:item.session_id ?? '',questions:questions.records}) : [{kind:'reply',text:item.text}]}
              element={<ChatMessage role={item.role} text={item.text} assistantOutput={item.assistant_output} imageScopeKey={item.id} agentName={speaker?.name ?? supervisorName} seedId={speaker?.agent_profile_id ?? supervisorProfileId}
              provider={speaker?.provider ?? team?.roster.find(member => member.agent_profile_id === supervisorProfileId)?.provider}
              at={clock(item.created_at)} streaming={item.state === "running"}
              hideHeader={lead}
              actions={item.role === "user" ? <CopyAction text={item.text} /> : undefined}
              footerPersistent={item.id === currentReply?.id && !working}
              footer={item.role === "assistant" && !working ? <AssistantActions text={item.text}
                recordsHref={item.session_id ? href({ project: projectId, view: "sessions", item: item.session_id }) : undefined}
                trailing={<time className="msg-time">{clock(item.created_at)}</time>} /> : undefined}
              pending={!item.text && working} pendingLabel={englishPendingLabel(activity, item.state === "queued" ? "Waiting for the lead" : "Lead is working")}>
              {working && item.role === "assistant" && <span className="sr" role="status" aria-live="polite" data-agent-activity={activity?.phase}>{activity?.label ?? stateLabel[item.state][0]}</span>}
              {item.role === 'user' && item.interjection ? <span className="tc-user-status">{teamInterjectionLabel(teamInterjectionForDisplay(item.interjection, receipts.find(receipt => receipt.id === item.interjection!.id)))}</span>
                : item.role === "user" && item.state === "queued" ? <span className="tc-user-status">{tr("等待主管处理", "Waiting for the lead")}</span> : null}
              {item.role === "assistant" && item.notice && <p className="assistant-output-note tc-reply-notice" role="status"
                data-tone={["connection","authorization","timeout","error"].includes(item.notice.kind) ? "interrupted" : undefined}>{item.notice.message}</p>}
              {item.role === "assistant" && !item.notice && !item.text && !item.assistant_output?.images?.length && !["running", "queued"].includes(item.state) && <p className="tc-no-output">{item.state === "blocked" ? (approvals.some((entry) => entry.job_id === item.job_id) ? tr("操作尚未完成，请查看执行记录。", "The operation is incomplete. See the execution records.") : tr("等待你的补充。", "Waiting for your input.")) : item.state === "failed" ? tr("这次回复中断了。你可以继续发送消息。", "This reply was interrupted. You can send another message.") : item.state === "unknown" ? tr("上一轮结果尚未确认，请先查看记录。", "The previous outcome is unconfirmed. Check the records first.") : item.state === "cancelled" ? tr("已停止回复。", "Reply stopped.") : tr("这次没有返回文字。", "No text was returned.")}</p>}
              {item.role === "assistant" && item.truncated && !item.assistant_output?.truncated ? <Notice title={tr("回复内容已截断", "Reply content truncated")} /> : null}
              {item.role === "assistant" && item.operation_ids.length > 0 ? <details className="assistant-process tc-operations">
                <summary><span>{tr("操作记录", "Operation records")}</span><span className="assistant-process-count">{item.operation_ids.length} {tr("条", " items")}</span></summary>
                <div>{item.operation_ids.map((operation, index) => <a key={operation} href={href({project: projectId, view: "records", item: operation})}>{tr("操作记录", "Operation records")} {index + 1} →</a>)}</div>
              </details> : null}
            </ChatMessage>} />
            {locatedGap?.key === feedKey && locatedGap.id === item.id && history.next !== null && history.next > locatedGap.sequence + 1 && <div className="tc-history-gap"><span>{tr("中间还有未加载的对话", "Some messages are not loaded yet")}</span><Button small variant="quiet" busy={olderBusy} onClick={() => void older()}>{tr("加载更多", "Load more")}</Button></div>}
          </div>; })}
          {outstandingReceipts.map(receipt => <div className="tc-message" key={'receipt:' + receipt.id}>
            <ChatMessage role="user" text={receipt.text} agentName={supervisorName} at={clock(receipt.created_at)} actions={<CopyAction text={receipt.text} />}>
              <span className="tc-user-status">{teamInterjectionLabel(receipt)}</span>
            </ChatMessage>
          </div>)}
          {visiblePending && <div className="tc-message" key={'pending:' + visiblePending.id}>
            <ChatMessage role="user" text={visiblePending.text} agentName={supervisorName} at={clock(visiblePending.created_at)}>
              <span className="tc-user-status" role="status">{tr('正在发送插话…', 'Sending follow-up…')}</span>
            </ChatMessage>
          </div>}
        </div>
        {bound && conversationId ? <ConversationChangesCard conversationId={conversationId} projectId={projectId} team active={!!replying} refreshKey={`${team?.revision ?? 0}:${team?.status ?? ''}`} /> : null}
        <ErrorNote error={questions.error} onRetry={questions.reload} />
        {bound && status === "running" && items.length > 0 && currentReply?.state !== "running" && currentReply?.state !== "queued" && <p className="tc-working" role="status">{tr("编队仍在工作，后续进展会由主管汇总。", "The squad is still working. The lead will summarize progress.")}</p>}
      </div>
    </div>
    <TurnNavigator
      items={teamTurnNavItems}
      activeId={activeTeamTurnId}
      onSelect={jumpToTeamTurn}
      hasEarlier={history.key === feedKey && history.more}
      loadingEarlier={olderBusy}
      onLoadEarlier={() => void older()}
    />
    <div className="tc-compose-wrap" ref={compose}>
      {awayFromEnd && <button type="button" className="chat-jump" data-fresh="0" aria-label={tr("回到底部", "Back to bottom")} onClick={() => jump()}><Icon name="arrowDown" size={16} /></button>}
      <div className="tc-compose-column">
        {queryNote && <p className="tc-compose-note" role="status">{queryNote}</p>}
        <form className="chat-composer chat-composer-split tc-composer" data-disabled={canOperate ? "0" : "1"}
          data-interject={interject ? 'true' : undefined} data-stoppable={replying || approvals.length > 0 ? 'true' : undefined}
          onSubmit={(event) => { event.preventDefault(); void send(); }}>
          <label className="sr" htmlFor={id}>{interject ? tr('给主管补充信息', 'Add details for the lead') : tr("发送给主管", "Send to lead")}{supervisorName}</label>
          <div className="chat-composer-box">
            {(error || unresolved.length > 0) ? (
              <div className="chat-composer-banners">
                <ErrorNote error={error} />
                {unresolved.map((intent) => <Notice key={intent.requestId} tone="unknown" title={tr("上一条消息是否收到，尚未确认", "Receipt of the previous message is unconfirmed")}
                  action={<div className="tc-recovery"><Button small disabled={!!busy} busy={busy === intent.requestId} onClick={() => void resolve(intent, false)}>{tr("查询原请求", "Check original request")}</Button><Button small disabled={!!busy} onClick={() => void resolve(intent, true)}>{tr("按原编号重放", "Replay original request")}</Button></div>} />)}
              </div>
            ) : null}
            <textarea id={id} ref={input} className="chat-input" rows={1} value={draft} maxLength={50000}
              placeholder={interject ? tr('补充信息…', 'Add details…') : tr("发给主管…", "Message the lead…")}
              onChange={(event) => setDraft(event.target.value)}
              onPaste={(event) => scheduleTextareaScrollToCaretEnd(event.currentTarget)}
              onCompositionStart={() => keyboard.current.compositionStart()} onCompositionEnd={() => keyboard.current.compositionEnd()}
              onKeyUp={(event) => keyboard.current.keyUp(event)} onBlur={() => keyboard.current.reset()}
              onKeyDown={(event) => {
                const decision = keyboard.current.keyDown({...event, isComposing: event.nativeEvent.isComposing, keyCode: event.nativeEvent.keyCode});
                if (decision === "native") {
                  if (event.key === 'Enter' && (event.shiftKey || event.altKey)) {
                    scheduleTextareaScrollToCaretEnd(event.currentTarget);
                  }
                  return;
                }
                event.preventDefault(); if (decision === "send") void send();
              }} />
            <div className="chat-composer-actions">
              {(replying || approvals.length > 0) && onStop ? <Button className="chat-send chat-stop" type="button" variant="quiet" icon="stop" iconOnly
                disabled={!canStop || !!stopping} busy={!!stopping} onClick={() => { stopGeneration.current++; void onStop(); }}
                title={tr('停止回复', 'Stop response')}>{tr('停止回复', 'Stop response')}</Button> : null}
              {draft.trim() || interject ? <Button className="chat-send tc-send" data-interject={interject ? 'true' : undefined} type="submit" variant="primary" icon="send" disabled={!canSend} busy={busy === "send"}
                aria-label={interject ? tr('插话（Enter）', 'Send follow-up (Enter)') : tr("发送给主管（Enter）", "Send to lead (Enter)")}
                title={interject ? tr('插话（Enter）· Shift+Enter 换行', 'Send follow-up (Enter) · Shift+Enter for a new line') : tr("发送（Enter）· Shift+Enter 换行", "Send (Enter) · Shift+Enter for a new line")}>{interject ? tr('插话', 'Follow-up') : null}</Button> : null}
            </div>
          </div>
          <div className="chat-composer-toolbar" ref={toolbar}>
            <div className="chat-composer-start">{permissionControl}<BackgroundTasksIndicator projectId={projectId} />{composeHint ? <span className="tc-composer-hint" title={composeHint}>{composeHint}</span> : null}</div>
            <div className="chat-composer-end">{dashboard}</div>
          </div>
        </form>
      </div>
    </div>
  </section>;
}
