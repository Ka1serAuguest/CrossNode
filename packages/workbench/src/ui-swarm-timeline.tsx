import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t as tr, useLocale } from './lib-i18n.ts';
import { ProviderMark, PROVIDER_MARKS } from './ui-provider-mark.tsx';
import {
  buildSwarmTimelineModel,
  formatTimelineDuration,
  type SwarmTimelineInput,
  type TimelineBranch,
  type TimelineJumpTarget,
  type TimelineTrack,
  type TimelineTrunkNode,
} from './lib-swarm-timeline.ts';
import './styles-swarm-hud.css';

export interface SwarmTimelineProps extends SwarmTimelineInput {
  onJumpToMessage?: (target: TimelineJumpTarget) => void;
  onSelectMember?: (memberName: string) => void;
}

type Entry = {
  key: string;
  node: TimelineTrunkNode;
  ask?: TimelineBranch;
  reply?: TimelineBranch;
  child?: TimelineTrack;
  groupSize?: number;
};

function timelineEntries(model: ReturnType<typeof buildSwarmTimelineModel>): Entry[] {
  const rows: Entry[] = [];
  const outgoing = new Map<number, TimelineBranch[]>();
  const replies = new Map<number, TimelineBranch>();
  for (const branch of model.branches) {
    const asks = outgoing.get(branch.fromSeq) ?? [];
    asks.push(branch);
    outgoing.set(branch.fromSeq, asks);
    if (branch.toSeq !== null) replies.set(branch.toSeq, branch);
  }
  const groups = new Map<number, TimelineTrack[]>();
  for (const track of model.tracks) {
    if (track.agent === 'coordinator') continue;
    const group = groups.get(track.rowStart) ?? [];
    group.push(track);
    groups.set(track.rowStart, group);
  }
  for (const node of model.nodes) {
    const reply = replies.get(node.seq);
    const asks = outgoing.get(node.seq)?.filter(ask => ask.agent !== reply?.agent && ask.agent !== 'coordinator');
    if (asks?.length) {
      for (const ask of asks) rows.push({ key: ask.key, node, ask });
    } else rows.push({ key: node.key, node, reply });
    const group = groups.get(node.index);
    group?.forEach((child, i) => rows.push({ key: child.key, child, node, groupSize: i === 0 ? group.length : 0 }));
  }
  return rows;
}

function describeRow({ node, ask, reply, child }: Entry) {
  if (child) {
    const state = child.nodes[0]!.state;
    const labels = {
      working: tr('进行中', 'Working'), done: tr('已完成', 'Completed'),
      waiting: tr('等待中', 'Waiting'), failed: tr('失败', 'Failed'), retired: tr('已停止', 'Stopped'),
    };
    return { title: child.agent, detail: tr('子会话', 'Subsession') + ' · ' + labels[state], kind: 'child' };
  }
  const detail = node.detail;
  const peer = node.sender && node.sender !== 'coordinator';
  if (reply) {
    return {
      title: peer ? tr(node.sender + ' 回复', node.sender + ' replied') : tr('回复 ' + reply.agent, 'Reply to ' + reply.agent),
      detail, kind: peer ? 'reply' : 'sent',
      note: peer ? tr('↳ 查看原消息', '↳ View original') : tr('已送达', 'Delivered'),
    };
  }
  if (peer && (!ask || ask.agent === 'coordinator')) {
    return { title: tr(node.sender + ' 发来', 'From ' + node.sender), detail, kind: 'incoming' };
  }
  if (ask) {
    const title = tr('发给 ' + ask.agent, 'To ' + ask.agent);
    const duration = formatTimelineDuration(ask.waitMs).replace(/(\d)(分钟|小时|秒)$/u, '$1 $2');
    if (ask.breakPoint) {
      const failed = tr('没有送达', 'Not delivered');
      const note = ask.errorText && ask.errorText !== failed ? tr(failed + '：' + ask.errorText, failed + ': ' + ask.errorText) : failed;
      return { title, detail, kind: 'failed', note };
    }
    return ask.state === 'replied'
      ? { title, detail, kind: 'ask', duration, note: tr('已回复，用时 ' + duration, 'Replied in ' + duration) }
      : { title, detail, kind: 'sent', note: tr('已送达', 'Delivered') };
  }
  return { title: node.title, detail, kind: node.kind };
}

export function SwarmTimeline({ messages, links, runs, members, onJumpToMessage, onSelectMember }: SwarmTimelineProps) {
  const locale = useLocale();
  const model = useMemo(() => {
    void locale;
    return buildSwarmTimelineModel({ messages, links, runs, members });
  }, [messages, links, runs, members, locale]);
  const rows = useMemo(() => timelineEntries(model), [model]);
  const canvas = useRef<HTMLDivElement>(null);
  const [anchors, setAnchors] = useState<number[]>([]);

  // Measure the title line, not the entire row. Long snippets and delivery errors wrap independently.
  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root) return;
    const titles = Array.from(root.querySelectorAll('.swarm-tl-row-head'));
    const measure = () => {
      const top = root.getBoundingClientRect().top;
      const next = titles.map(title => {
        const rect = title.getBoundingClientRect();
        return rect.top - top + Math.min(rect.height, 19) / 2;
      });
      setAnchors(old => old.length === next.length && old.every((y, i) => y === next[i]) ? old : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const title of titles) observer.observe(title.parentElement!);
    return () => observer.disconnect();
  }, [rows]);

  if (model.empty) return <p className="swarm-tl-empty">{tr('还没有对话记录。', 'No conversation yet.')}</p>;
  const y = (i: number) => anchors[i] ?? 18.5 + 84 * i;
  const end = new Map<number, number>();
  rows.forEach(({ node, child }, i) => { if (!child) end.set(node.seq, i); });
  const providers = new Map(members.map(member => [member.name, member.provider]));
  const starts = new Map(runs.map(run => [run.session_id, run.started_at]));
  const view = rows.map(describeRow);
  const last = rows.length - 1;
  return (
    <div className="swarm-tl">
      {model.truncated > 0 && <p className="swarm-tl-note">{tr(
        '仅显示最近 ' + model.nodes.length + ' 条，更早的 ' + model.truncated + ' 条已折叠。',
        'Showing the last ' + model.nodes.length + ' messages.',
      )}</p>}
      <div className="swarm-tl-canvas" ref={canvas}>
        <svg className="swarm-tl-svg" width="84" height="100%" aria-hidden="true">
          <line className="swarm-tl-trunk" x1="24" x2="24" y1={y(0)} y2={y(last) + (view[last]?.kind === 'incoming' ? 40 : 0)} />
          {rows.map(({ key, ask, child, groupSize }, i) => {
            const { kind } = view[i]!;
            const a = y(i);
            const target = ask?.toSeq != null ? end.get(ask.toSeq) : undefined;
            const b = target !== undefined ? y(target) : a;
            const adjacent = target === i + 1;
            if (child) return <g key={key} className="swarm-tl-child">
              {groupSize ? <path d={'M24 ' + (a - 28) + ' C24 ' + (a - 12) + ' 68 ' + (a - 16) + ' 68 ' + a + ' V' + y(i + groupSize - 1)} /> : null}
              <circle cx="68" cy={a} r="2.8" data-state={child.nodes[0]!.state} />
            </g>;
            return <g key={key} data-kind={kind}>
              {(ask || kind === 'sent') && <path className="swarm-tl-out" d={'M24 ' + a + ' C24 ' + (a + 16) + ' 58 ' + (a + 12) + ' 58 ' + (a + 32)} />}
              {kind === 'ask' && b > a && <path className="swarm-tl-back" d={
                'M58 ' + (a + 32) + (adjacent ? ' V' + (b - 23) :
                  ' V' + (a + 59) + ' Q58 ' + (a + 68) + ' 40 ' + (a + 72) + ' V' + (b - 23)) +
                ' C' + (adjacent ? 58 : 40) + ' ' + (b - 9) + ' 24 ' + (b - 13) + ' 24 ' + b
              }/>}
              {kind === 'incoming' && <path d={'M58 ' + a + ' C58 ' + (a + 31) + ' 24 ' + (a + 20) + ' 24 ' + (a + 40)} />}
              <circle className="swarm-tl-dot" cx="24" cy={kind === 'incoming' ? a + 40 : a} r="3.5" />
            </g>;
          })}
        </svg>
        {rows.map((entry, i) => {
          const { key, node, ask, child, groupSize, reply } = entry;
          const { title, detail, kind, note, duration } = view[i]!;
          const agent = ask?.agent ?? (kind === 'incoming' ? node.sender : kind === 'sent' ? reply?.agent : null);
          const provider = agent ? providers.get(agent) ?? agent.toLowerCase() : '';
          const run = child?.nodes[0];
          const started = run?.jump.sessionId && starts.get(run.jump.sessionId);
          const time = started ? new Date(started).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : node.time;
          return <div className="swarm-tl-entry" data-kind={kind} key={key}>
            {agent && <button type="button" className="swarm-tl-agent" style={{ top: y(i) + (kind === 'incoming' ? 0 : kind === 'failed' ? 54 : 34) }}
              aria-label={tr('查看 @' + agent, 'View @' + agent)} onClick={() => onSelectMember?.(agent)}>
              {PROVIDER_MARKS.has(provider) ? <ProviderMark provider={provider} size={14}/> : agent[0]?.toUpperCase()}
            </button>}
            {duration && <span className="swarm-tl-wait" style={{ top: y(i) + 58 }}>{duration}</span>}
            {kind === 'failed' && <span className="swarm-tl-x" aria-hidden="true" style={{ top: y(i) + 32 }}>×</span>}
            {groupSize && groupSize > 1 ? <span className="swarm-tl-count" style={{ top: y(i) + 19 }}>+{groupSize}</span> : null}
            <button type="button" className="swarm-tl-row" title={detail}
              onClick={() => onJumpToMessage?.(run?.jump ?? node.jump)}>
              <span className="swarm-tl-row-head"><b>{title}</b><time>{time}</time></span>
              <span className="swarm-tl-row-detail">{detail}</span>
              {note && <span className="swarm-tl-note">{note}</span>}
            </button>
          </div>;
        })}
      </div>
    </div>
  );
}
