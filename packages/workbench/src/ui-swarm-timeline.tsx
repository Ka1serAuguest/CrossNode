import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t as tr, useLocale } from './lib-i18n.ts';
import {
  buildSwarmTimelineModel,
  TIMELINE_BREAK_RATIO,
  TIMELINE_OVERSCAN_ROWS,
  TIMELINE_ROW_HEIGHT,
  TIMELINE_TRUNK_X,
  visibleRowRange,
  type SwarmTimelineInput,
  type TimelineBranch,
  type TimelineBranchState,
  type TimelineJumpTarget,
} from './lib-swarm-timeline.ts';
import './styles-swarm-hud.css';

export interface SwarmTimelineProps extends SwarmTimelineInput {
  /** Click any trunk row, lane node or run dot: jump straight to that exact message / turn. */
  onJumpToMessage?: (target: TimelineJumpTarget) => void;
  /** Click a lane node or a legend entry: focus that member. */
  onSelectMember?: (memberName: string) => void;
}

function branchStateLabel(state: TimelineBranchState): string {
  switch (state) {
    case 'replied':
      return tr('已回复', 'Replied');
    case 'pending':
      return tr('等待回复', 'Waiting for reply');
    case 'undelivered':
      return tr('没有送达', 'Not delivered');
    case 'failed':
      return tr('失败', 'Failed');
  }
}

function branchTitle(branch: TimelineBranch): string {
  return '@' + branch.agent + ' · ' + branchStateLabel(branch.state);
}

/**
 * The vertical metro-line conversation timeline: one trunk, one lane per agent, a returning arc
 * with a wait pill for every delivered ask, and a broken branch with a red marker for the ones
 * that never arrived. Rows outside the scroll window are not rendered, so a 200-message Swarm
 * stays as light as a 20-message one.
 */
export function SwarmTimeline({
  messages,
  links,
  runs,
  members,
  onJumpToMessage,
  onSelectMember,
}: SwarmTimelineProps) {
  useLocale();
  const model = useMemo(
    () => buildSwarmTimelineModel({ messages, links, runs, members }),
    [messages, links, runs, members],
  );
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(520);
  const [openFault, setOpenFault] = useState<string | null>(null);

  useLayoutEffect(() => {
    const node = scrollerRef.current;
    if (!node) return;
    const sync = () => setViewportHeight(node.clientHeight || 520);
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  if (model.empty) {
    return <p className="swarm-tl-empty">{tr('还没有对话记录。', 'No conversation yet.')}</p>;
  }

  const range = visibleRowRange(
    scrollTop,
    viewportHeight,
    TIMELINE_ROW_HEIGHT,
    model.nodes.length,
    TIMELINE_OVERSCAN_ROWS,
  );
  const rows = model.nodes.slice(range.start, range.end);
  const branches = model.branches.filter(
    (branch) => branch.rowEnd >= range.start && branch.rowStart <= range.end,
  );
  const tracks = model.tracks.filter(
    (track) => track.rowEnd >= range.start && track.rowStart <= range.end,
  );
  const overflowLanes = model.lanes.filter((lane) => lane.overflow).length;
  /** A wait pill never sits on the trunk, never runs into the rows, and never hides a track dot. */
  const pillX = (branch: TimelineBranch) =>
    Math.max(TIMELINE_TRUNK_X + 40, Math.min(branch.laneX, model.graphWidth - 40));
  const pillBands = branches.map((branch) => ({ lane: branch.lane, top: branch.ym + 12, bottom: branch.ym + 42 }));
  /** A wait pill owns its lane band, so a track dot that lands there moves just below it — never under it. */
  const trackNodes = tracks.flatMap((track) =>
    track.nodes.map((node) => {
      const band = pillBands.find(
        (candidate) => candidate.lane === track.lane && node.y >= candidate.top && node.y <= candidate.bottom,
      );
      return {
        key: node.key,
        node: band ? { ...node, y: band.bottom + 9 } : node,
        lane: track.lane,
        laneX: track.laneX,
      };
    }),
  );

  return (
    <div className="swarm-tl">
      {model.lanes.length > 0 ? (
        <div className="swarm-tl-legend" role="group" aria-label={tr('参与的 Agent', 'Agents in this timeline')}>
          {model.lanes.map((lane) => (
            <button
              key={lane.agent}
              type="button"
              className="swarm-tl-legend-item"
              data-lane={lane.index}
              onClick={() => onSelectMember?.(lane.agent)}
              title={tr('查看 @' + lane.agent, 'View @' + lane.agent)}
            >
              <i aria-hidden="true" />
              @{lane.agent}
            </button>
          ))}
          {overflowLanes > 0 ? (
            <span className="swarm-tl-legend-more">+{overflowLanes}</span>
          ) : null}
        </div>
      ) : null}
      {model.truncated > 0 ? (
        <p className="swarm-tl-note">
          {tr(
            '仅显示最近 ' + model.nodes.length + ' 条，更早的 ' + model.truncated + ' 条已折叠。',
            'Showing the latest ' + model.nodes.length + ' messages; ' + model.truncated + ' older ones are folded.',
          )}
        </p>
      ) : null}

      <div
        className="swarm-tl-scroll"
        ref={scrollerRef}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      >
        <div className="swarm-tl-canvas" style={{ height: model.height }}>
          <svg
            className="swarm-tl-svg"
            width={model.graphWidth}
            height={model.height}
            aria-hidden="true"
          >
            <line
              className="swarm-tl-trunk"
              x1={TIMELINE_TRUNK_X}
              y1={TIMELINE_ROW_HEIGHT / 2}
              x2={TIMELINE_TRUNK_X}
              y2={Math.max(TIMELINE_ROW_HEIGHT / 2, model.height - TIMELINE_ROW_HEIGHT / 2)}
            />
            {tracks.map((track) => (
              <line
                key={track.key}
                className="swarm-tl-track"
                data-state={track.nodes[0]?.state}
                x1={track.laneX}
                y1={track.y1}
                x2={track.laneX}
                y2={track.y2}
              />
            ))}
            {branches.map((branch) => (
              <g key={branch.key} className="swarm-tl-branch" data-state={branch.state} data-lane={branch.lane}>
                <path
                  className="swarm-tl-out"
                  d={branch.outPath}
                  pathLength={branch.breakPoint ? 100 : undefined}
                  strokeDasharray={branch.breakPoint ? Math.round(TIMELINE_BREAK_RATIO * 100) + ' 100' : undefined}
                />
                {branch.backPath ? <path className="swarm-tl-back" d={branch.backPath} /> : null}
              </g>
            ))}
            {rows.map((node) => (
              <circle
                key={node.key}
                className="swarm-tl-dot"
                data-kind={node.kind}
                cx={TIMELINE_TRUNK_X}
                cy={node.index * TIMELINE_ROW_HEIGHT + TIMELINE_ROW_HEIGHT / 2}
                r={node.kind === 'owner' ? 5 : 4}
              />
            ))}
          </svg>

          {branches.map((branch) => (
            <Fragment key={branch.key}>
              <button
                type="button"
                className="swarm-tl-agent"
                data-lane={branch.lane}
                data-state={branch.state}
                style={{ left: branch.laneX, top: branch.ym }}
                title={branchTitle(branch)}
                aria-label={tr('选择 @' + branch.agent, 'Select @' + branch.agent)}
                onClick={() => onSelectMember?.(branch.agent)}
              >
                {branch.agent.slice(0, 1).toUpperCase()}
              </button>
              {branch.waitLabel ? (
                <span
                  className="swarm-tl-wait"
                  data-state={branch.state}
                  data-lane={branch.lane}
                  style={{ left: pillX(branch), top: branch.ym + 17 }}
                >
                  {branch.waitLabel}
                </span>
              ) : null}
              {branch.breakPoint ? (
                <button
                  type="button"
                  className="swarm-tl-x"
                  style={{ left: branch.breakPoint.x, top: branch.breakPoint.y }}
                  aria-expanded={openFault === branch.key}
                  aria-label={tr('查看 @' + branch.agent + ' 没有送达的原因', 'Show why @' + branch.agent + ' was not reached')}
                  title={branch.errorText ?? undefined}
                  onClick={() => setOpenFault((current) => (current === branch.key ? null : branch.key))}
                >
                  ×
                </button>
              ) : null}
              {openFault === branch.key && branch.breakPoint ? (
                <div
                  className="swarm-tl-fault"
                  role="note"
                  style={{ left: branch.breakPoint.x + 14, top: branch.breakPoint.y - 10 }}
                >
                  <b>{branchStateLabel(branch.state)}</b>
                  <span>{branch.errorText}</span>
                  <button type="button" onClick={() => onJumpToMessage?.(branch.jump)}>
                    {tr('查看这条消息', 'View this message')}
                  </button>
                </div>
              ) : null}
            </Fragment>
          ))}

          {trackNodes.map(({ key, node, lane, laneX }) => (
            <button
              key={key}
              type="button"
              className="swarm-tl-track-node"
              data-state={node.state}
              data-lane={lane}
              style={{ left: laneX, top: node.y }}
              title={node.label}
              aria-label={node.label}
              onClick={() => onJumpToMessage?.(node.jump)}
            />
          ))}

          {rows.map((node) => (
            <button
              key={node.key}
              type="button"
              className="swarm-tl-row"
              data-kind={node.kind}
              style={{
                top: node.index * TIMELINE_ROW_HEIGHT,
                height: TIMELINE_ROW_HEIGHT,
                left: model.graphWidth,
              }}
              aria-label={node.title + ' · ' + node.tag + ' · ' + node.detail}
              onClick={() => onJumpToMessage?.(node.jump)}
            >
              <span className="swarm-tl-row-head">
                <b>{node.title}</b>
                {node.tag ? <em>{node.tag}</em> : null}
              </span>
              <span className="swarm-tl-row-detail">{node.detail}</span>
              <time className="swarm-tl-row-time">{node.time}</time>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
