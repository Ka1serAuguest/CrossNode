import { t as tr, useLocale as useChatLocale } from './lib-i18n.ts';
import type { Data } from "./lib-api.ts";
import { ChatMessage } from "./ui-conversation.tsx";
import { MessageAttachments } from "./ui-chat-attachments.tsx";
import { Button, Pill } from "./ui-kit.tsx";
import { clock } from "./lib-format.ts";
import { href } from "./lib-hooks.ts";
import { parseQuotedMessageSegments } from "./lib-quote.ts";
import { directoryBaseName, splitDirectoryRefs } from "./lib-directory-refs.ts";
import "./styles-conversation-interjections.css";

type Interjection = Data<"conversations.interject">;
const label = (item: Interjection) => {
  if (item.status === "accepted") return item.delivery === "current_turn"
    ? tr("已送入当前回合", "Delivered to current turn") : item.delivery === "native_queue" ? tr("已加入 Agent 队列", "Added to agent queue") : tr("已开始下一回合", "Next turn started");
  return {
    queued: tr("等待当前回复结束", "Waiting for current reply"), dispatching: tr("正在送达", "Delivering"), rejected: tr("未送达", "Not delivered"),
    unknown: tr("送达情况未确认", "Delivery unconfirmed"), cancelled: tr("已取消", "Cancelled"), paused: tr("已暂停", "Paused"),
  }[item.status];
};

const PENDING = new Set<Interjection["status"]>(["queued", "dispatching", "paused"]);
/**
 * First status this page saw per input. The bubble moves from the transcript tail into
 * the reply once it is read, which remounts it; this keeps that move from replaying the
 * entrance and tells a delivery watched live apart from one loaded from history.
 */
const firstSeen = new Map<string, Interjection["status"]>();
const deliveredAt = new Map<string, number>();
const SETTLE_MS = 2400;

/** One-line plain reading of a message for the queue row; quotes keep their quote marks. */
const preview = (text: string) => {
  const refs = splitDirectoryRefs(text);
  const body = refs.text
    ? parseQuotedMessageSegments(refs.text)
        .map(segment => segment.type === "quote" ? "“" + segment.text + "”" : segment.text)
        .join(" ")
    : "";
  return [body, ...refs.paths.map(value => "📁 " + directoryBaseName(value))]
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
};

type Props = {
  items: Interjection[];
  projectId: string;
  provider?: string;
  busyId?: string | null;
  disabled?: boolean;
  /** Queue tray above the composer: one compact row per message instead of a full bubble. */
  compact?: boolean;
  onCancel: (id: string) => void;
  onResume: (id: string) => void;
  onReload: () => void;
};

function actionsFor(item: Interjection, { projectId, busyId, disabled, onCancel, onResume, onReload }: Props) {
  return <>
    {(item.status === "queued" || item.status === "paused") && <Button small variant="quiet"
      disabled={disabled || !!busyId} busy={busyId === item.id + ":cancel"} onClick={() => onCancel(item.id)}>{tr("取消", "Cancel")}</Button>}
    {item.status === "paused" && <Button small variant="quiet" disabled={disabled || !!busyId}
      busy={busyId === item.id + ":resume"} onClick={() => onResume(item.id)}>{tr("继续发送", "Continue sending")}</Button>}
    {item.status === "unknown" && <Button small variant="quiet" disabled={!!busyId} onClick={onReload}>{tr("核对状态", "Check status")}</Button>}
    {item.status === "accepted" && item.delivery === "next_turn" && item.delivered_session_id &&
      <a className="btn quiet sm" href={href({project: projectId, view: "sessions", item: item.delivered_session_id})}>{tr("执行记录", "Execution records")}</a>}
  </>;
}

/** Pending follow-ups as a slim tray: thumbnails, one line of text, state and actions. */
function InterjectionQueue(props: Props) {
  const { items, projectId } = props;
  return <ul className="interjection-queue" aria-label={tr("补充消息", "Follow-up message")}>
    {items.map(item => {
      const seen = firstSeen.get(item.id);
      if (!seen) firstSeen.set(item.id, item.status);
      const text = preview(item.text);
      return <li className="interjection-queue-item" key={item.id} data-status={item.status}
        data-enter={!seen && PENDING.has(item.status) ? "1" : undefined}>
        <span className="interjection-queue-dot" aria-hidden="true" />
        {item.attachments?.length ? <MessageAttachments compact projectId={projectId} attachments={item.attachments} /> : null}
        <div className="interjection-queue-main">
          <p className="interjection-queue-text" title={item.text}>{text || <i>{tr("（仅附件）", "(Attachments only)")}</i>}</p>
          <span className="interjection-queue-state" key={item.status}>{label(item)}{item.error ? " · " + item.error.message : ""}</span>
        </div>
        <div className="interjection-queue-actions">{actionsFor(item, props)}</div>
      </li>;
    })}
  </ul>;
}

export function ConversationInterjections(props: Props) {
  const { items, projectId } = props;
  useChatLocale();
  if (!items.length) return null;
  if (props.compact) return <InterjectionQueue {...props} />;
  return <div className="conversation-interjections" aria-label={tr("补充消息", "Follow-up message")}>
    {items.map(item => {
      const seen = firstSeen.get(item.id);
      if (!seen) firstSeen.set(item.id, item.status);
      // Only a message just sent from this page slides in; history and remounts stay put.
      const entering = !seen && PENDING.has(item.status);
      // Delivery into the running reply needs no lasting badge: the bubble's place in the
      // reply already says it was read. A delivery watched live confirms briefly, then folds.
      const delivered = item.status === "accepted" && item.delivery !== "next_turn";
      if (delivered && seen && PENDING.has(seen) && !deliveredAt.has(item.id)) deliveredAt.set(item.id, Date.now());
      const settle = delivered && Date.now() - (deliveredAt.get(item.id) ?? -Infinity) < SETTLE_MS;
      return <div className="conversation-interjection" key={item.id} data-status={item.status}
        data-enter={entering ? "1" : undefined}>
      <ChatMessage role="user" text={item.text} agentName="" provider={props.provider} at={clock(item.created_at)}
        attachments={<MessageAttachments projectId={projectId} attachments={item.attachments} />} />
      {delivered && !settle ? null : <div className="conversation-interjection-state" data-settle={settle ? "1" : undefined}>
        <div className="conversation-interjection-state-row">
        <span className="conversation-interjection-pill" key={item.status + ":" + (item.delivery ?? "")}><Pill tone={item.status === "unknown" ? "unknown" : item.status === "rejected" ? "bad"
          : item.status === "accepted" ? "ended" : "muted"}>{label(item)}</Pill></span>
        {actionsFor(item, props)}
        </div>
      </div>}
      {item.error && <p className="conversation-interjection-error">{item.error.message}</p>}
    </div>;
    })}
  </div>;
}
