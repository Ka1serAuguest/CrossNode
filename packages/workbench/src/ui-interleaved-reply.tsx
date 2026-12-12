import { Fragment, cloneElement, memo, useCallback, type ReactNode } from 'react';
import { ChatMessage } from './ui-conversation.tsx';
import { MessageAttachments } from './ui-chat-attachments.tsx';
import { clock } from './lib-format.ts';
import type { Interjection, ReplyTimelinePart } from './lib-interjection-transcript.ts';
import { UserQuestionEntries } from './ui-user-questions.tsx';
import { TurnTimeline, type ReplyElement, type TurnExecution } from './ui-turn-timeline.tsx';
import { stripStreamingNextStepsSuffix } from '../../contracts/src/next-steps.ts';

const noop = () => {};

/** Keep controls and raw copy text while placing recorded submission/read positions. */
export const InterleavedReply = memo(function InterleavedReply({ element, parts, projectId, execution, onQuestionChanged = noop, memberName, renderInput, renderCall }: {
  element: ReplyElement;
  parts: ReplyTimelinePart[];
  projectId: string;
  execution?: TurnExecution;
  onQuestionChanged?: () => void;
  memberName?: (memberId: string) => string | undefined;
  renderInput?: (item: Interjection) => ReactNode;
  renderCall?: (batchId: string) => ReactNode;
}) {
  const defaultInput = useCallback(
    (item: Interjection) => (
      <ChatMessage
        role="user"
        text={item.text}
        agentName=""
        at={clock(item.created_at)}
        attachments={<MessageAttachments projectId={projectId} attachments={item.attachments} />}
      />
    ),
    [projectId],
  );
  const input = renderInput ?? defaultInput;
  if (execution) return <TurnTimeline key={execution.sessionId} element={element} parts={parts} projectId={projectId}
    execution={execution} renderInput={input} renderCall={renderCall} onQuestionChanged={onQuestionChanged} memberName={memberName} />;

  const props = element.props;
  const visible = parts.flatMap((part, index) => part.kind === 'reply' &&
    (part.text || part.output?.messages.length || part.output?.images?.length ||
      index === parts.length - 1 && (props.pending || props.streaming || props.footer)) ? [index] : []);
  if (!visible.length) visible.push(parts.length - 1);
  const first = visible[0], last = visible.at(-1);
  let fragmentKey = 'reply:head';
  return <>{parts.map((part, index) => {
    if (part.kind === 'question') {
      fragmentKey = 'reply:after-question:' + part.item.id;
      return <UserQuestionEntries key={'question:' + part.item.id}
        records={[part.item]} onChanged={onQuestionChanged} memberName={memberName} />;
    }
    if (part.kind === 'input') {
      fragmentKey = 'reply:after-input:' + part.item.id;
      return <Fragment key={'input:' + part.item.id}>{input(part.item)}</Fragment>;
    }
    if (part.kind === 'call') {
      fragmentKey = 'reply:after-call:' + part.item.id;
      return <Fragment key={'call:' + part.item.id}>{renderCall?.(part.item.id)}</Fragment>;
    }
    if (!visible.includes(index)) return null;
    if (parts.length === 1) return cloneElement(element, { key: fragmentKey });
    return cloneElement(element, {
      key: fragmentKey,
      // Continuation headers belong only to the Markdown projection, never a message's raw/copy text.
      text: stripStreamingNextStepsSuffix(part.text),
      assistantOutput: part.output?.messages.length || part.output?.images?.length ? part.render_output ?? part.output : undefined,
      before: index === first ? props.before : null,
      children: index === last ? props.children : null,
      pending: index === last && props.pending,
      streaming: index === last && props.streaming,
      meta: index === last ? props.meta : null,
      timing: index === last ? props.timing : undefined,
      footer: index === last ? props.footer : undefined,
      footerPersistent: index === last && props.footerPersistent,
    });
  })}</>;
});
