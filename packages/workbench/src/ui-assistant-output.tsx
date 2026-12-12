import { t as tr, useLocale as useChatLocale } from './lib-i18n.ts';
import { memo, startTransition, useMemo, useState } from 'react';
import type { AssistantOutput, AssistantOutputMessage, ReplyImageSnapshot } from '../../contracts/src/assistant-output.ts';
import { stripStreamingNextStepsSuffix } from '../../contracts/src/next-steps.ts';
import { useStreamText } from './lib-stream-text.ts';
import { useLiveStreamText } from './lib-live-stream.ts';
import { Markdown } from './ui-markdown.tsx';
import { AssistantImages } from './ui-assistant-images.tsx';
import { ReplyImageContext, type ReplyImageContextValue } from './ui-reply-image.tsx';
import './styles-assistant-output.css';
import { SmoothHeight } from './ui-smooth-height.tsx';
import { ClaudeLiveSpinner } from './ui-claude-spinner.tsx';
import { AntigravityLiveSpinner } from './ui-antigravity-spinner.tsx';
import { CodexLiveSpinner, DshLiveSpinner, GrokLiveSpinner, MinimaxLiveSpinner } from './ui-provider-spinner.tsx';
import { englishPendingLabel, type SpinnerActivityLike } from './lib-agent-activity.ts';

const ReplyMarkdown = memo(Markdown);

const OutputText = memo(function OutputText({
  text,
  streaming,
  sessionId,
  messageId,
}: {
  text: string;
  streaming: boolean;
  sessionId?: string;
  messageId?: string;
}) {
  // The last render boundary for assistant text: a raw `<!-- crossnode:next_steps ... -->`
  // marker can never reach the DOM here, whether the text is streaming, settled or legacy.
  const liveText = useLiveStreamText(sessionId, messageId, stripStreamingNextStepsSuffix(text), streaming);
  const displayed = useStreamText(stripStreamingNextStepsSuffix(liveText), streaming);
  return <ReplyMarkdown text={displayed} streaming={streaming} />;
});

/** Classification comes from the backend. The UI never guesses from prose or discards unknown text. */
export function assistantOutputGroups(output: AssistantOutput) {
  const messages = output.messages.filter((message) => message.text.trim().length > 0);
  const final = messages.find((message) => message.id === output.final_message_id);
  const process = messages.filter((message) =>
    message.id !== final?.id && (message.channel === 'progress' || (!!final && message.channel === 'answer')),
  );
  const replies = messages.filter((message) =>
    message.id === final?.id || message.channel === 'unclassified' || (!final && message.channel === 'answer'),
  );
  return { process, replies, final };
}

export const AssistantMessagePart = memo(function AssistantMessagePart({ message, streaming, original = false, sessionId, snapshots, imageScopeKey }: {
  message: AssistantOutputMessage;
  streaming: boolean;
  original?: boolean;
  sessionId?: string;
  snapshots?: ReadonlyArray<ReplyImageSnapshot>;
  imageScopeKey?: string;
}) {
  useChatLocale();
  const messageStreaming = streaming && message.status === 'streaming';
  const imageContext = useMemo<ReplyImageContextValue | null>(
    () => (snapshots?.length || imageScopeKey ? { snapshots, scopeKey: imageScopeKey } : null),
    [snapshots, imageScopeKey],
  );
  const body = (
    <OutputText
      text={message.text}
      streaming={messageStreaming}
      sessionId={messageStreaming ? sessionId : undefined}
      messageId={message.id}
    />
  );
  return <div className="assistant-output-part" data-channel={message.channel} data-message-id={message.id}>
    {original ? <span className="assistant-output-label">{tr("原始回复", "Original reply")}</span> : null}
    {imageContext ? <ReplyImageContext.Provider value={imageContext}>{body}</ReplyImageContext.Provider> : body}
  </div>;
});

export function AssistantOutputBody({ output, streaming, pending, pendingLabel, pendingStartedAt, pendingActivity, textInTimeline, provider, pendingSeed, sessionId, imageScopeKey }: {
  output: AssistantOutput;
  streaming: boolean;
  pending?: boolean;
  pendingLabel: string;
  pendingStartedAt?: string | null;
  pendingActivity?: SpinnerActivityLike | null;
  textInTimeline?: boolean;
  provider?: string;
  pendingSeed?: string;
  sessionId?: string;
  imageScopeKey?: string;
}) {
  useChatLocale();
  const [processOpen, setProcessOpen] = useState(false);
  const { process, replies, final } = assistantOutputGroups(output);
  const live = streaming && output.status === 'streaming' && !output.rebuilding;
  const latestProgress = process.at(-1);
  const hasImages = !!output.images?.length;
  const imageOnly = hasImages && replies.length === 0 && process.length === 0;
  const interrupted = !imageOnly && !output.rebuilding && !final && output.status === 'interrupted';
  const unknown = !imageOnly && !output.rebuilding && !final && output.status === 'unknown';
  const noBody = replies.length === 0 && !hasImages;
  const showPending = noBody && process.length === 0 && pending && !interrupted && !unknown;
  const showNoFinal = noBody && !showPending && !output.rebuilding && output.status === 'completed' && !final;
  if (textInTimeline && !output.rebuilding && !interrupted && !unknown && !output.truncated && !hasImages &&
    !showPending && !showNoFinal) return null;
  return <div className="assistant-output" data-output-status={output.status}>
    {output.rebuilding ? <p className="assistant-output-note">{tr("正在整理历史回复…", "Loading earlier replies…")}</p> : null}
    {!textInTimeline && process.length > 0 ? <details className="assistant-process" open={processOpen}
      onToggle={(event) => {
        if (event.currentTarget.open) startTransition(() => setProcessOpen(true));
        else setProcessOpen(false);
      }}>
      <summary><span>{tr("执行过程", "Execution details")}</span><span className="assistant-process-count">{process.length} {tr("条", " items")}</span></summary>
      <SmoothHeight>{processOpen ? <ol className="assistant-process-list">
        {process.map((message) => <li key={message.id}>
          {message.channel === 'answer' ? <span className="assistant-output-label">{tr("较早回复", "Earlier replies")}</span> : null}
          <AssistantMessagePart
            message={message}
            streaming={live}
            sessionId={sessionId}
            snapshots={output.reply_images}
            imageScopeKey={imageScopeKey ? `${imageScopeKey}:${message.id}` : message.id}
          />
        </li>)}
      </ol> : null}</SmoothHeight>
    </details> : null}
    {!textInTimeline && live && latestProgress && !processOpen ?
      <p className="assistant-process-latest" key={latestProgress.id}>{stripStreamingNextStepsSuffix(latestProgress.text)}</p> : null}
    {interrupted ? <p className="assistant-output-note" data-tone="interrupted">
      {noBody && process.length === 0 ? tr("回复已中断，未收到正文。", "Reply interrupted. No content was received.") : tr("回复已中断，已收到的内容已保留。", "Reply interrupted. Received content has been preserved.")}
    </p> : unknown ? <p className="assistant-output-note">{tr("最终答复尚未确认。", "Final answer not yet confirmed.")}</p> : null}
    {!textInTimeline && replies.length > 0 ? <div className="assistant-output-replies">
      {replies.map((message) => <AssistantMessagePart key={message.id} message={message} streaming={live} sessionId={sessionId}
        snapshots={output.reply_images}
        imageScopeKey={imageScopeKey ? `${imageScopeKey}:${message.id}` : message.id}
        original={message.channel === 'unclassified' && message.id !== final?.id} />)}
    </div> : null}
    {showPending ? (
      provider === 'claude' ? (
        <ClaudeLiveSpinner seed={pendingSeed ?? 'claude'} startedAt={pendingStartedAt} activity={pendingActivity} />
      ) : provider === 'antigravity' ? (
        <AntigravityLiveSpinner seed={pendingSeed ?? 'antigravity'} startedAt={pendingStartedAt} activity={pendingActivity} />
      ) : provider === 'codex' ? (
        <CodexLiveSpinner seed={pendingSeed ?? 'codex'} startedAt={pendingStartedAt} activity={pendingActivity} />
      ) : provider === 'dsh' ? (
        <DshLiveSpinner seed={pendingSeed ?? 'dsh'} startedAt={pendingStartedAt} activity={pendingActivity} />
      ) : provider === 'minimax' ? (
        <MinimaxLiveSpinner seed={pendingSeed ?? 'minimax'} startedAt={pendingStartedAt} activity={pendingActivity} />
      ) : provider === 'grok' ? (
        <GrokLiveSpinner seed={pendingSeed ?? 'grok'} startedAt={pendingStartedAt} activity={pendingActivity} />
      ) : (
        <p className="msg-pending">
          {englishPendingLabel(pendingActivity ?? { label: pendingLabel })}<span className="dots" aria-hidden="true"><i /><i /><i /></span>
        </p>
      )
    ) : showNoFinal ?
      <p className="assistant-output-note">{tr("本轮已结束，未返回最终答复。", "This turn ended without a final answer.")}</p> : null}
    {hasImages ? <AssistantImages images={output.images!} /> : null}
    {output.truncated ? <p className="assistant-output-note">{tr("部分内容已截断，可查看执行记录。", "Some content was truncated. See execution records.")}</p> : null}
  </div>;
}
