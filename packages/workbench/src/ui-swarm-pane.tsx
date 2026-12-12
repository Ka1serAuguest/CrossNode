import {
  Fragment,
  memo,
  useEffect,
  useReducer,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { mutate, newId, read, toApiError, type ApiError, type Params } from './lib-api.ts';
import { useAgentProfiles } from './lib-catalog-resources.ts';
import { ago } from './lib-format.ts';
import { getLocale, t as tr, useLocale } from './lib-i18n.ts';
import { modelCatalogLookupProfile } from './lib-model-catalog-profile.ts';
import { modelOptionDescription, modelOptionLabel } from './lib-model-display.ts';
import {
  computeSwarmBoardOlderPageQuery,
  countWorkstreamProgress,
  filterSwarmBoardMessages,
  isCoordinatorCalmStandby,
  isSwarmRoundStandby,
  mergeSwarmBoardMessages,
  parseSwarmBoardBodyPrefix,
  sortSwarmBoardMessagesNewestFirst,
  summarizeSwarmWorkstreams,
} from './lib-swarm-core.ts';
import {
  boardKindLabel,
  isSwarmOpen,
  landingStatusLabel,
  memberStateLabel,
  memberTone,
  runtimeStateLabel,
  swarmStatusLabel,
  swarmMemberPresence,
  useSwarmSnapshot,
  workstreamStatusLabel,
  type SwarmBoardMessage,
  type SwarmMember,
  type SwarmSnapshot,
} from './lib-swarm.ts';
import { bumpMemorySignal, consumeHistoryJump, historyJumpStore, requestHistoryJump, toast, useEventCallback, useStore } from './lib-store.ts';
import { providerLabel } from './lib-agent-switch.ts';
import {
  buildScheduleCancelParams,
  buildScheduleCreateParams,
  emptySwarmScheduleDraft,
  formatDurationSeconds,
  parseSwarmSchedules,
  SCHEDULE_DELAY_MAX_SECONDS,
  SCHEDULE_DELAY_MIN_SECONDS,
  SCHEDULE_INTERVAL_MAX_SECONDS,
  SCHEDULE_INTERVAL_MIN_SECONDS,
  SCHEDULE_MAX_RUNS,
  SCHEDULE_NAME_MAX_CHARS,
  SCHEDULE_PROMPT_MAX_CHARS,
  scheduleCanCancel,
  scheduleCountdownText,
  scheduleNextRunView,
  scheduleRunsText,
  scheduleStatusText,
  scheduleTargetOptions,
  scheduleTriggerBadgeText,
  scheduleTriggerText,
  sortSwarmSchedules,
  validateSwarmScheduleDraft,
  type SwarmScheduleDraft,
  type SwarmScheduleDraftField,
  type SwarmScheduleDraftTrigger,
} from './lib-swarm-view.ts';
import {
  blueprintFromSwarmMembers,
  buildSwarmWorkflowSendParams,
  clampFlowZoom,
  compileSwarmWorkflowPlan,
  createSwarmFlowState,
  isValidSwarmMemberName,
  loadSwarmFlowBlueprint,
  saveSwarmFlowBlueprint,
  SWARM_FLOW_EDGE_KINDS,
  SWARM_FLOW_TEMPLATES,
  swarmFlowEdgeAnchors,
  swarmFlowEdgePath,
  swarmFlowReducer,
  type SwarmFlowEdgeKind,
  type SwarmFlowNode,
} from './lib-swarm-flow.ts';
import type { TimelineJumpTarget } from './lib-swarm-timeline.ts';
import { SwarmTimeline } from './ui-swarm-timeline.tsx';
import type { PresenceState } from './lib-types.ts';
import { Avatar } from './ui-avatar.tsx';
import { Icon } from './ui-icons.tsx';
import { Button, Dialog, ErrorNote, Field, Loading, useAction } from './ui-kit.tsx';
import { Markdown } from './ui-markdown.tsx';
import { effortName, useModelCatalog } from './ui-model-options.tsx';
import { Select } from './ui-select.tsx';
import { SwarmMemberTelemetryPopover } from './ui-swarm-member-telemetry.tsx';
import { SwarmMemberChatDrawer } from './ui-swarm-member-chat.tsx';
import { modelIdentifier } from '../../contracts/src/model-identifier-pattern.ts';
import type { CatalogModel } from '../../agent-host/src/model-catalog.ts';
import './styles-swarm.css';

export interface SwarmHostConfig {
  projectId: string;
  conversationId: string;
  swarmId: string;
}

type Tab = 'overview' | 'board' | 'members' | 'graph' | 'timeline';
type WorktreeAction = 'require_landed' | 'keep_branch' | 'force_discard';

const presenceOf = swarmMemberPresence;

function excerpt(text: string | null | undefined, max = 120) {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

/** Flatten a Markdown summary into one plain-text line for compact list rows. */
function plainSummary(text: string | null | undefined, max = 600) {
  const plain = (text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2');
  return excerpt(plain, max);
}

function memberRetryFeedback(result: { queued: boolean; reason: string | null }): {
  message: string;
  tone: 'ok' | 'info' | 'bad';
} {
  if (result.queued) {
    return { message: tr('已重新触发', 'Retried'), tone: 'ok' };
  }
  switch (result.reason) {
    case 'no_pending_task':
      return { message: tr('该成员没有待重试的任务', 'No pending task to retry'), tone: 'info' };
    case 'already_active':
      return { message: tr('该成员已在运行中', 'Member is already active'), tone: 'info' };
    case 'member_not_failed':
      return { message: tr('该成员当前不处于失败状态', 'Member is not in a failed state'), tone: 'info' };
    case 'swarm_paused':
      return { message: tr('编队已暂停，请先继续编队', 'Swarm is paused; resume swarm first'), tone: 'bad' };
    case 'budget_exhausted':
      return { message: tr('本轮唤醒额度已用完，请先补充额度', 'Wake budget exhausted; add more wakes first'), tone: 'bad' };
    default:
      return { message: tr('当前无法重新触发该成员', 'Cannot retry this member right now'), tone: 'bad' };
  }
}

async function retryMemberAction(
  action: ReturnType<typeof useAction>,
  swarmId: string,
  targetName: string,
  scope: { project_id: string },
  onChanged: () => void,
) {
  const result = await action.run('retry:' + targetName, () =>
    mutate(
      'swarm.member_retry',
      { swarm_id: swarmId, target_name: targetName, idempotency_key: newId('swret') },
      tr('重试失败成员', 'Retry failed member'),
      scope,
    ),
  );
  if (result) {
    const feedback = memberRetryFeedback(result);
    toast(feedback.message, feedback.tone);
  }
  onChanged();
}

function formatFullTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleString(getLocale());
  } catch {
    return iso;
  }
}

function memberErrorText(member: SwarmMember): string | null {
  const err = member.last_error;
  if (!err || typeof err !== 'object') return null;
  const code = typeof err.code === 'string' && err.code.trim() ? err.code.trim() : null;
  const message = typeof err.message === 'string' && err.message.trim() ? err.message.trim() : null;
  if (message && code) return `${message} (${code})`;
  return message ?? code;
}

function memberRoleLabel(member: SwarmMember): string {
  if (member.role === 'coordinator') return tr('主控', 'Coordinator');
  if (member.depth === 2) return tr('助手', 'Helper');
  return tr('成员', 'Worker');
}

// --- swarm-model-switch-helpers:start ---
const FALLBACK_EFFORT_PRESETS: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'low', name: 'low' },
  { id: 'medium', name: 'medium' },
  { id: 'high', name: 'high' },
];

/** Compact display of a Swarm member's model and reasoning effort, e.g. `opus · high`. */
export function formatMemberModelEffort(
  model: string | null | undefined,
  effort: string | null | undefined,
): string | null {
  const m = typeof model === 'string' ? model.trim() : '';
  const e = typeof effort === 'string' ? effort.trim() : '';
  if (m && e) return `${m} · ${e}`;
  return m || e || null;
}

/** Compact label for a queued next-turn model/effort switch. */
export function formatPendingSwitchLabel(
  pending: { model: string | null; reasoning_effort: string | null } | null | undefined,
  currentModel?: string | null,
): string | null {
  if (!pending) return null;
  const formatted = formatMemberModelEffort(pending.model ?? currentModel, pending.reasoning_effort);
  if (formatted) return formatted;
  return 'default';
}

export interface MemberSwitchTargetState {
  model: string;
  reasoning_effort: string | null;
  hasPending: boolean;
}

/** Initial dialog draft state: pre-fills from pending_model_switch when present, else current member values. */
export function resolveMemberSwitchInitialTarget(member: {
  model: string | null;
  reasoning_effort: string | null;
  pending_model_switch?: {
    model: string | null;
    reasoning_effort: string | null;
  } | null;
}): MemberSwitchTargetState {
  const pending = member.pending_model_switch ?? null;
  if (pending) {
    return {
      model: (pending.model ?? member.model ?? '').trim(),
      reasoning_effort: pending.reasoning_effort ? pending.reasoning_effort.trim() : null,
      hasPending: true,
    };
  }
  return {
    model: (member.model ?? '').trim(),
    reasoning_effort: member.reasoning_effort ? member.reasoning_effort.trim() : null,
    hasPending: false,
  };
}

export type CatalogModelOption = Pick<
  CatalogModel,
  'id' | 'name' | 'reasoning_efforts' | 'default_reasoning_effort' | 'is_default' | 'resolved_model'
>;

export interface ResolvedEffortOptions {
  matchedModel: CatalogModelOption | null;
  options: Array<{ id: string; name: string }>;
  defaultEffort: string | null;
  fromCatalog: boolean;
}

/** Resolve reasoning effort choices for the chosen model, preserving any current value and providing fallback presets. */
export function resolveEffortOptionsForModel(
  catalogModels: ReadonlyArray<CatalogModelOption>,
  selectedModelId: string,
  currentEffort: string | null,
): ResolvedEffortOptions {
  const trimmedId = selectedModelId.trim();
  const matchedModel =
    (trimmedId ? catalogModels.find((m) => m.id === trimmedId) : catalogModels.find((m) => m.is_default)) ?? null;
  const catalogEfforts = matchedModel?.reasoning_efforts ?? [];
  const fromCatalog = catalogEfforts.length > 0;
  const baseOptions = fromCatalog ? [...catalogEfforts] : [...FALLBACK_EFFORT_PRESETS];
  const trimmedEffort = currentEffort?.trim() || null;
  if (trimmedEffort && !baseOptions.some((opt) => opt.id === trimmedEffort)) {
    baseOptions.push({ id: trimmedEffort, name: trimmedEffort });
  }
  return {
    matchedModel,
    options: baseOptions,
    defaultEffort: matchedModel?.default_reasoning_effort ?? null,
    fromCatalog,
  };
}

/** Keep previous effort if the newly selected model supports it; otherwise fall back to the model's default (or null). */
export function nextEffortForModelChange(
  catalogModels: ReadonlyArray<Pick<CatalogModel, 'id' | 'reasoning_efforts' | 'default_reasoning_effort'>>,
  nextModelId: string,
  previousEffort: string | null,
): string | null {
  const trimmedId = nextModelId.trim();
  const nextModel = trimmedId ? catalogModels.find((m) => m.id === trimmedId) : undefined;
  if (!nextModel) return previousEffort;
  if (previousEffort === null) return null;
  if (nextModel.reasoning_efforts.some((e) => e.id === previousEffort)) {
    return previousEffort;
  }
  return nextModel.default_reasoning_effort ?? null;
}

/** Build a clean display string for a model catalog <option> without duplicating identical name/id. */
export function catalogModelOptionText(
  model: Pick<CatalogModel, 'id' | 'name' | 'is_default' | 'resolved_model'>,
  defaultSuffix = ' · Default',
): string {
  const base = modelOptionLabel(model as CatalogModel);
  const withId = base === model.id || base.includes(model.id) ? base : `${base} (${model.id})`;
  return model.is_default ? `${withId}${defaultSuffix}` : withId;
}

export interface BuildSwitchPayloadInput {
  swarmId: string;
  member: {
    name: string;
    role: string;
    member_state: string;
    model: string | null;
    reasoning_effort: string | null;
    pending_model_switch?: {
      model: string | null;
      reasoning_effort: string | null;
    } | null;
  };
  nextModel: string;
  nextEffort: string | null;
  cancelActiveTurn: boolean;
  reason?: string;
  idempotencyKey: string;
}

export type MemberSwitchModelPayload = Params<'swarm.member_switch_model'>;

/**
 * Compute the minimal valid `swarm.member_switch_model` payload, or `null` when nothing
 * changed relative to the current/pending state or when the input is invalid.
 */
export function buildMemberSwitchModelPayload(
  input: BuildSwitchPayloadInput,
): MemberSwitchModelPayload | null {
  if (input.member.member_state === 'killed') return null;
  const baseline = resolveMemberSwitchInitialTarget(input.member);
  const currentModel = (input.member.model ?? '').trim();
  const currentEffort = input.member.reasoning_effort ? input.member.reasoning_effort.trim() : null;
  const nextModel = input.nextModel.trim();
  const nextEffort = input.nextEffort && input.nextEffort.trim() ? input.nextEffort.trim() : null;

  // Clearing a non-empty model to empty is not representable by the RPC schema (`model?: min(1)`).
  if (!nextModel && baseline.model) return null;
  if (nextModel && !modelIdentifier.test(nextModel)) return null;

  const canCancelActiveTurn =
    input.member.member_state === 'working' && input.member.role !== 'coordinator' && input.cancelActiveTurn;
  const modelChangedFromBaseline = nextModel !== baseline.model;
  const effortChangedFromBaseline = nextEffort !== baseline.reasoning_effort;
  const promotePendingNow = baseline.hasPending && canCancelActiveTurn;

  if (!modelChangedFromBaseline && !effortChangedFromBaseline && !promotePendingNow) {
    return null;
  }

  const includeModel =
    nextModel.length > 0 && (modelChangedFromBaseline || nextModel !== currentModel || promotePendingNow);
  const includeEffort =
    effortChangedFromBaseline || nextEffort !== currentEffort || (promotePendingNow && !includeModel);

  if (!includeModel && !includeEffort) return null;

  return {
    swarm_id: input.swarmId,
    target_name: input.member.name,
    ...(includeModel ? { model: nextModel } : {}),
    ...(includeEffort ? { reasoning_effort: nextEffort } : {}),
    ...(canCancelActiveTurn ? { cancel_active_turn: true } : {}),
    reason: input.reason ?? 'Switched from Swarm panel.',
    idempotency_key: input.idempotencyKey,
  };
}
// --- swarm-model-switch-helpers:end ---

function countAttentionItems(data: SwarmSnapshot): number {
  const failed = data.members.filter((m) => m.member_state === 'failed').length;
  const unknown = data.members.filter((m) => m.member_state === 'unknown').length;
  const held = data.landings.filter((l) => l.status === 'held_for_user').length;
  const conflicts = data.landings.filter((l) => l.status === 'conflict').length;
  const pausedEdges = data.active_loop_edges.filter((e) => e.paused).length;
  const budgetOut = data.budget.exhausted || data.swarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED';
  return failed + unknown + held + conflicts + pausedEdges + (budgetOut ? 1 : 0);
}

function MemberFigure({
  member,
  swarmStatus,
  size,
  calmStandby = false,
}: {
  member: SwarmMember;
  swarmStatus: string;
  size: number;
  calmStandby?: boolean;
}) {
  return (
    <span className="swarm-figure" data-tone={memberTone(member, { calmStandby })} style={{ '--swarm-fig': size + 'px' } as CSSProperties}>
      <Avatar
        seedId={member.agent_profile_id}
        provider={member.provider}
        size={size}
        framing="portrait"
        surface={size <= 58 ? 'board' : undefined}
        animated
        label={member.name}
        state={presenceOf(member, swarmStatus, calmStandby)}
        waitingForUser={member.member_state === 'waiting_for_user' && !calmStandby}
      />
    </span>
  );
}

function StateLine({ member, calmStandby = false }: { member: SwarmMember; calmStandby?: boolean }) {
  const tone = memberTone(member, { calmStandby });
  const runtimeNote = member.runtime_state === 'reconnecting' ? runtimeStateLabel('reconnecting') : null;
  const title = calmStandby
    ? tr('本轮已完成，随时可继续发送新指令', 'Round complete — ready for your next instruction')
    : `${member.member_state} · ${member.runtime_state}`;
  return (
    <span className="swarm-state" data-tone={tone} title={title}>
      <i aria-hidden="true" />
      {memberStateLabel(member.member_state, { calmStandby })}
      {runtimeNote ? <em>{runtimeNote}</em> : null}
    </span>
  );
}

export function SwarmPane({ host }: { host: SwarmHostConfig }) {
  useLocale();
  const snapshot = useSwarmSnapshot(host.projectId, host.swarmId);
  const [tab, setTab] = useState<Tab>('overview');
  const [boardMemberFilter, setBoardMemberFilter] = useState<string | null>(null);
  const action = useAction();
  const [shutdownOpen, setShutdownOpen] = useState(false);
  const [switchingMemberName, setSwitchingMemberName] = useState<string | null>(null);
  const [chatMemberName, setChatMemberName] = useState<string | null>(null);
  const [telemetryTarget, setTelemetryTarget] = useState<{ memberName: string; anchorEl: HTMLElement } | null>(null);
  const pendingHistoryJump = useStore(historyJumpStore);
  const data = snapshot.data;

  useEffect(() => {
    setChatMemberName(null);
    setTelemetryTarget(null);
  }, [host.swarmId]);

  useEffect(() => {
    if (!data || !pendingHistoryJump) return;
    if (pendingHistoryJump.swarmId !== data.swarm.id || pendingHistoryJump.boardSeq == null) return;
    setBoardMemberFilter(null);
    setTab('board');
  }, [data, pendingHistoryJump]);

  if (!data) {
    return (
      <div className="swarm-pane">
        {snapshot.error ? <ErrorNote error={snapshot.error} onRetry={snapshot.reload} /> : <Loading label={tr('读取协作编队', 'Loading swarm')} />}
      </div>
    );
  }

  const swarm = data.swarm;
  const open = isSwarmOpen(swarm);
  const scope = { project_id: host.projectId };
  const run = async (key: string, work: () => Promise<unknown>, done?: string) => {
    const result = await action.run(key, work, done);
    snapshot.reload();
    return result;
  };
  const pause = () => run('pause', () => mutate('swarm.pause', { swarm_id: swarm.id }, tr('暂停协作编队', 'Pause swarm'), scope), tr('已暂停', 'Paused'));
  const resume = () => run('resume', () => mutate('swarm.resume', { swarm_id: swarm.id }, tr('继续协作编队', 'Resume swarm'), scope), tr('已继续', 'Resumed'));
  const openBoard = (memberName: string | null = null) => {
    setChatMemberName(null);
    setTelemetryTarget(null);
    setBoardMemberFilter(memberName);
    setTab('board');
  };
  const openMemberChat = (memberName: string) => {
    setTelemetryTarget(null);
    setChatMemberName(memberName);
  };
  const openMemberTelemetry = (memberName: string, anchorEl: HTMLElement) => {
    setTelemetryTarget((prev) =>
      prev && prev.memberName === memberName && prev.anchorEl === anchorEl
        ? null
        : { memberName, anchorEl },
    );
  };
  /** A timeline click lands on the exact board message, or on that member's chat when there is none. */
  const jumpToTimelineTarget = (target: TimelineJumpTarget) => {
    setChatMemberName(null);
    setTelemetryTarget(null);
    if (target.boardSeq > 0) {
      setBoardMemberFilter(null);
      setTab('board');
      requestHistoryJump({
        projectId: host.projectId,
        conversationId: host.conversationId,
        swarmId: swarm.id,
        boardSeq: target.boardSeq,
      });
      return;
    }
    if (target.memberName) openMemberChat(target.memberName);
  };

  const title = swarm.title || excerpt(swarm.overview.goal || swarm.goal, 60) || 'Swarm';
  const budget = data.budget;
  const activeMembers = data.members.filter((m) => m.member_state !== 'killed');
  const live = activeMembers.filter((m) => memberTone(m) === 'live').length;
  const attentionCount = countAttentionItems(data);
  const standby = !attentionCount && isSwarmRoundStandby(data);
  const wsProgress = countWorkstreamProgress(swarm.overview.workstreams);
  const visibleBoardCount = data.recent_messages.filter((m) => !(m.sender_name === null && m.kind === 'directive')).length;

  const budgetTooltip = tr(
    `第 ${budget.epoch} 轮 · 唤醒 ${budget.wake_count}/${budget.wake_limit} · 剩余 ${budget.remaining} 次`,
    `Epoch ${budget.epoch} · Wakes ${budget.wake_count}/${budget.wake_limit} · ${budget.remaining} left`,
  );
  const showBudgetWarn = open && (budget.exhausted || budget.utilization_ratio >= 0.7);

  let headerStatusTone: 'needs_attention' | 'standby' | 'active' | 'paused' | 'completed' | 'ended';
  let headerStatusText: string;
  if (swarm.status === 'needs_attention' || (open && attentionCount > 0)) {
    headerStatusTone = 'needs_attention';
    headerStatusText = attentionCount > 0 ? tr(`需处理 · ${attentionCount}`, `Needs attention · ${attentionCount}`) : tr('需处理', 'Needs attention');
  } else if (standby) {
    headerStatusTone = 'standby';
    headerStatusText = tr('已完成 · 待命', 'Done · Standby');
  } else if (swarm.status === 'active') {
    headerStatusTone = 'active';
    headerStatusText = live > 0
      ? tr(`进行中 · ${live} 位工作中`, `Running · ${live} working`)
      : tr('进行中', 'Running');
  } else if (swarm.status === 'paused') {
    headerStatusTone = 'paused';
    headerStatusText = tr('已暂停', 'Paused');
  } else if (swarm.status === 'completed') {
    headerStatusTone = 'completed';
    headerStatusText = tr('已完成', 'Completed');
  } else {
    headerStatusTone = 'ended';
    headerStatusText = swarmStatusLabel(swarm.status);
  }

  return (
    <div className="swarm-pane" data-status={swarm.status}>
      <header className="swarm-head">
        <div className="swarm-head-main">
          <span className="swarm-head-title" title={swarm.overview.goal || swarm.goal || undefined}>{title}</span>
          <span className="swarm-head-meta">
            <span className="swarm-status" data-status={headerStatusTone} title={budgetTooltip}>
              {headerStatusTone === 'standby' || headerStatusTone === 'completed' ? (
                <Icon name="check" size={12} className="swarm-status-check" />
              ) : (
                <i aria-hidden="true" />
              )}
              {headerStatusText}
            </span>
            {wsProgress.total > 0 ? (
              <span className="swarm-head-progress" title={budgetTooltip}>
                {tr(`${wsProgress.done}/${wsProgress.total} 已完成`, `${wsProgress.done}/${wsProgress.total} done`)}
              </span>
            ) : (
              <span className="swarm-head-progress" title={budgetTooltip}>
                {tr(`${activeMembers.length} 位成员`, `${activeMembers.length} members`)}
              </span>
            )}
            {showBudgetWarn ? (
              <span
                className="swarm-budget-warn"
                data-exhausted={budget.exhausted ? 'true' : undefined}
                title={budgetTooltip}
              >
                {budget.exhausted
                  ? tr('唤醒额度已满', 'Budget full')
                  : tr(`唤醒 ${budget.wake_count}/${budget.wake_limit}`, `Wakes ${budget.wake_count}/${budget.wake_limit}`)}
              </span>
            ) : null}
          </span>
        </div>
        <div className="swarm-head-actions">
          {swarm.status === 'active' ? (
            <Button small variant="quiet" icon="pause" busy={action.busy === 'pause'} disabled={!!action.busy} onClick={() => void pause()}>{tr('暂停', 'Pause')}</Button>
          ) : null}
          {swarm.status === 'paused' ? (
            <Button small variant="quiet" icon="play" busy={action.busy === 'resume'} disabled={!!action.busy} onClick={() => void resume()}>{tr('继续', 'Resume')}</Button>
          ) : null}
          {open ? (
            <Button small variant="quiet" icon="stop" disabled={!!action.busy} onClick={() => setShutdownOpen(true)}>{tr('结束', 'End')}</Button>
          ) : null}
        </div>
      </header>
      <nav className="swarm-tabs" role="tablist" aria-label={tr('协作编队', 'Swarm')}>
        {(['overview', 'board', 'members', 'graph', 'timeline'] as Tab[]).map((name) => (
          <button key={name} type="button" role="tab" aria-selected={tab === name} onClick={() => setTab(name)}>
            {name === 'overview'
              ? tr('概览', 'Overview')
              : name === 'board'
                ? tr('看板', 'Board')
                : name === 'members'
                  ? tr('成员', 'Members')
                  : name === 'graph'
                    ? tr('协作图', 'Graph')
                    : tr('时间线', 'Timeline')}
            {name === 'board' && visibleBoardCount > 0 ? <small>{visibleBoardCount}</small> : null}
            {name === 'members' ? <small>{activeMembers.length}</small> : null}
          </button>
        ))}
      </nav>
      <ErrorNote error={action.error} onRetry={snapshot.reload} />
      <div className="swarm-body">
        {tab === 'overview' ? (
          <>
            <OverviewTab
              data={data}
              host={host}
              onChanged={snapshot.reload}
              onOpenBoard={openBoard}
              onOpenChat={openMemberChat}
              onOpenTelemetry={openMemberTelemetry}
              onSwitchModel={(member) => setSwitchingMemberName(member.name)}
            />
            <SchedulesSection data={data} scope={scope} onChanged={snapshot.reload} />
          </>
        ) : null}
        {tab === 'board' ? (
          <BoardTab
            data={data}
            memberFilter={boardMemberFilter}
            onChangeMemberFilter={setBoardMemberFilter}
          />
        ) : null}
        {tab === 'members' ? (
          <MembersTab
            data={data}
            host={host}
            onChanged={snapshot.reload}
            onOpenBoard={openBoard}
            onOpenChat={openMemberChat}
            onOpenTelemetry={openMemberTelemetry}
            onSwitchModel={(member) => setSwitchingMemberName(member.name)}
          />
        ) : null}
        {tab === 'graph' ? (
          <GraphTab
            data={data}
            host={host}
            onOpenBoard={openBoard}
            onSwitchModel={(member) => setSwitchingMemberName(member.name)}
            onChanged={snapshot.reload}
          />
        ) : null}
        {tab === 'timeline' ? (
          <SwarmTimeline
            messages={data.recent_messages}
            links={data.timeline_links ?? []}
            runs={data.timeline_runs ?? []}
            members={data.members}
            onJumpToMessage={jumpToTimelineTarget}
            onSelectMember={openMemberChat}
          />
        ) : null}
      </div>
      {shutdownOpen ? (
        <ShutdownDialog data={data} host={host} onClose={() => setShutdownOpen(false)} onDone={() => { setShutdownOpen(false); snapshot.reload(); }} />
      ) : null}
      {switchingMemberName ? (() => {
        const switchingMember = data.members.find((m) => m.name === switchingMemberName) ?? null;
        return switchingMember ? (
          <SwitchMemberModelDialog
            key={switchingMember.name}
            member={switchingMember}
            swarmId={data.swarm.id}
            scope={scope}
            onClose={() => setSwitchingMemberName(null)}
            onDone={() => {
              setSwitchingMemberName(null);
              snapshot.reload();
            }}
          />
        ) : null;
      })() : null}
      {chatMemberName ? (() => {
        const chatMember = data.members.find((m) => m.name === chatMemberName) ?? null;
        return chatMember ? (
          <SwarmMemberChatDrawer
            key={chatMember.name}
            projectId={host.projectId}
            conversationId={host.conversationId}
            swarm={data}
            member={chatMember}
            onClose={() => setChatMemberName(null)}
            onChanged={snapshot.reload}
            onOpenTelemetry={(anchorEl) => openMemberTelemetry(chatMember.name, anchorEl)}
            onFilterBoard={(memberName) => openBoard(memberName)}
          />
        ) : null;
      })() : null}
      {telemetryTarget ? (() => {
        const telemetryMember = data.members.find((m) => m.name === telemetryTarget.memberName) ?? null;
        return telemetryMember ? (
          <SwarmMemberTelemetryPopover
            key={telemetryMember.name}
            projectId={host.projectId}
            conversationId={host.conversationId}
            swarmId={data.swarm.id}
            member={telemetryMember}
            anchorEl={telemetryTarget.anchorEl}
            onClose={() => setTelemetryTarget(null)}
            onOpenChat={(memberName) => openMemberChat(memberName)}
            onFilterBoard={(memberName) => openBoard(memberName)}
          />
        ) : null;
      })() : null}
    </div>
  );
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/* The GOAL card, after Antigravity's: a white card with a small GOAL label, a bold headline and
   the goal in grey beneath it. When the goal only repeats the headline it is shown once. Long
   text folds to three lines with a quiet toggle. */
function GoalCard({ title, goal }: { title: string; goal: string }) {
  const headline = title || goal;
  const description = title && goal && !sameText(title, goal) ? goal : '';
  const titleRef = useRef<HTMLHeadingElement>(null);
  const descRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => setExpanded(false), [headline, description]);
  useLayoutEffect(() => {
    if (expanded) return;
    const els: HTMLElement[] = [];
    if (titleRef.current) els.push(titleRef.current);
    if (descRef.current) els.push(descRef.current);
    // Each block fades its own last line only when it is actually cut off.
    const measure = () => {
      let any = false;
      for (const el of els) {
        const cut = el.scrollHeight > el.clientHeight + 1;
        el.dataset.overflowing = cut ? 'true' : 'false';
        any ||= cut;
      }
      setOverflowing(any);
    };
    measure();
    const observer = new ResizeObserver(measure);
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [headline, description, expanded]);

  const clamp = expanded ? undefined : 'true';
  return (
    <section className="swarm-section">
      <div className="swarm-goal-hero">
        <span className="swarm-goal-label">{tr('目标', 'Goal')}</span>
        <h4 ref={titleRef} className="swarm-goal-title" data-clamped={clamp}>{headline}</h4>
        {description ? (
          <div ref={descRef} className="swarm-goal-desc swarm-md-compact" data-clamped={clamp}>
            <Markdown text={description} />
          </div>
        ) : null}
        {overflowing || expanded ? (
          <button
            type="button"
            className="swarm-goal-more"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? tr('收起', 'Show less') : tr('展开', 'Show more')}
          </button>
        ) : null}
      </div>
    </section>
  );
}

function OverviewTab({
  data,
  host,
  onChanged,
  onOpenBoard,
  onOpenChat,
  onOpenTelemetry,
  onSwitchModel,
}: {
  data: SwarmSnapshot;
  host: SwarmHostConfig;
  onChanged: () => void;
  onOpenBoard: (memberName?: string | null) => void;
  onOpenChat: (memberName: string) => void;
  onOpenTelemetry: (memberName: string, anchorEl: HTMLElement) => void;
  onSwitchModel: (member: SwarmMember) => void;
}) {
  const swarm = data.swarm;
  const action = useAction();
  // null = follow progress (open while work is in flight, collapsed once every task is done).
  const [workstreamsOpenOverride, setWorkstreamsOpenOverride] = useState<boolean | null>(null);
  const [selectedMemberName, setSelectedMemberName] = useState<string | null>(null);

  const scope = { project_id: host.projectId };
  const run = async (key: string, work: () => Promise<unknown>, done?: string) => {
    await action.run(key, work, done);
    onChanged();
  };

  const team = data.members.filter((m) => m.member_state !== 'killed');
  const failed = data.members.filter((m) => m.member_state === 'failed');
  const unknown = data.members.filter((m) => m.member_state === 'unknown');
  const held = data.landings.filter((l) => l.status === 'held_for_user');
  const conflicts = data.landings.filter((l) => l.status === 'conflict');
  const pausedEdges = data.active_loop_edges.filter((e) => e.paused);
  const workstreams = swarm.overview.workstreams;
  const wsSummary = useMemo(
    () => summarizeSwarmWorkstreams(workstreams, data.members),
    [workstreams, data.members],
  );
  const budgetOut = data.budget.exhausted || swarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED';
  const attentionCount = failed.length + unknown.length + held.length + conflicts.length + pausedEdges.length + (budgetOut ? 1 : 0);

  const goalTitle = (swarm.title ?? '').trim();
  const goalText = (swarm.overview.goal || swarm.goal || '').trim();
  const echoesGoal = (s: string | null | undefined) =>
    !!s && ((!!goalText && sameText(s, goalText)) || (!!goalTitle && sameText(s, goalTitle)));

  const defaultSpotlight =
    team.find((m) => memberTone(m) === 'live' || m.runtime_state === 'reconnecting') ??
    team.find((m) => m.role === 'coordinator') ??
    team[0] ??
    null;
  const focusedMember = (selectedMemberName ? team.find((m) => m.name === selectedMemberName) : undefined) ?? defaultSpotlight;
  const focusedSummary = focusedMember ? data.member_summaries[focusedMember.name] : undefined;
  const focusedError = focusedMember && (focusedMember.member_state === 'failed' || focusedMember.member_state === 'unknown')
    ? memberErrorText(focusedMember)
    : null;

  const wsPct = wsSummary.total > 0 ? Math.round((wsSummary.done / wsSummary.total) * 100) : 0;
  const wsAllDone = wsSummary.total > 0 && wsSummary.done === wsSummary.total;
  const wsHasFailed = wsSummary.items.some((item) => item.effectiveStatus === 'failed');

  let wsProgressLabel: string;
  let wsProgressDotTone: 'live' | 'attention' | 'bad' | 'idle' = 'live';
  if (wsAllDone) {
    wsProgressLabel = tr(
      `${wsSummary.done} / ${wsSummary.total} 项任务已完成`,
      `${wsSummary.done} / ${wsSummary.total} tasks completed`,
    );
  } else if (wsSummary.attention > 0 && wsSummary.active > 0) {
    wsProgressLabel = tr(
      `${wsSummary.attention} 项需处理 · 另有 ${wsSummary.active} 项进行中`,
      `${wsSummary.attention} need attention · ${wsSummary.active} in progress`,
    );
    wsProgressDotTone = 'attention';
  } else if (wsSummary.attention > 0) {
    wsProgressLabel = tr(
      `${wsSummary.attention} 项需处理 · ${wsSummary.done} / ${wsSummary.total} 项已完成`,
      `${wsSummary.attention} need attention · ${wsSummary.done} / ${wsSummary.total} completed`,
    );
    wsProgressDotTone = wsHasFailed ? 'bad' : 'attention';
  } else if (wsSummary.stopped > 0 && wsSummary.active > 0) {
    wsProgressLabel = tr(
      `${wsSummary.active} 项进行中 · ${wsSummary.stopped} 项已停下`,
      `${wsSummary.active} in progress · ${wsSummary.stopped} stopped`,
    );
    wsProgressDotTone = 'live';
  } else if (wsSummary.stopped > 0) {
    wsProgressLabel = tr(
      `已停下 · ${wsSummary.done} / ${wsSummary.total} 项已完成`,
      `Stopped · ${wsSummary.done} / ${wsSummary.total} completed`,
    );
    wsProgressDotTone = 'idle';
  } else {
    wsProgressLabel = tr(
      `进行中 · ${wsSummary.done} / ${wsSummary.total} 项已完成`,
      `In progress · ${wsSummary.done} / ${wsSummary.total} completed`,
    );
    wsProgressDotTone = wsSummary.active > 0 ? 'live' : 'idle';
  }

  // A manual toggle sticks only until the all-done state flips: finishing the last task
  // folds the list away again, and a new round of work re-opens it.
  const prevWsAllDoneRef = useRef(wsAllDone);
  useEffect(() => {
    if (prevWsAllDoneRef.current === wsAllDone) return;
    prevWsAllDoneRef.current = wsAllDone;
    setWorkstreamsOpenOverride(null);
  }, [wsAllDone]);
  const workstreamsOpen = workstreamsOpenOverride ?? !wsAllDone;

  return (
    <div className="swarm-overview">
      <ErrorNote error={action.error} onRetry={onChanged} />

      {/* 1. Needs you — only rendered when owner action is required */}
      {attentionCount ? (
        <section className="swarm-section">
          <h3>{tr('需要你处理', 'Needs you')}<small>{attentionCount}</small></h3>
          {budgetOut && isSwarmOpen(swarm) ? (
            <div className="swarm-card" data-tone="attention">
              <div><b>{tr('本轮唤醒额度已用完', 'Wake budget used up')}</b><p>{tr('成员之间的自动唤醒已暂停，补充额度后继续。', 'Automatic wakes are paused until you add more.')}</p></div>
              <Button small busy={action.busy === 'refill'} disabled={!!action.busy}
                onClick={() => void run('refill', () => mutate('swarm.refill_budget', { swarm_id: swarm.id, extra_wakes: 20, open_new_epoch: false }, tr('补充唤醒额度', 'Add wake budget'), scope), tr('已补充 20 次', 'Added 20 wakes'))}>
                {tr('补充 20 次', 'Add 20')}
              </Button>
            </div>
          ) : null}
          {failed.map((member) => {
            const errText = memberErrorText(member);
            return (
              <div key={member.name} className="swarm-card" data-tone="bad">
                <div>
                  <b>@{member.name} {tr('执行失败', 'failed')}</b>
                  <p>{errText ?? tr('本轮运行异常中止，请查看成员详情或重试。', 'This turn ended with an error. Inspect details or retry.')}</p>
                </div>
                {isSwarmOpen(swarm) ? (
                  <div className="swarm-card-actions">
                    <Button small busy={action.busy === 'retry:' + member.name} disabled={!!action.busy}
                      onClick={() => void retryMemberAction(action, swarm.id, member.name, scope, onChanged)}>
                      {tr('重试', 'Retry')}
                    </Button>
                    <Button small variant="quiet" busy={action.busy === 'dismiss:' + member.name} disabled={!!action.busy}
                      onClick={() => void run('dismiss:' + member.name, () => mutate('swarm.member_cancel', { swarm_id: swarm.id, target_name: member.name, reason: 'Dismissed failed member by owner.', idempotency_key: newId('swcan') }, tr('跳过失败成员', 'Dismiss failed member'), scope), tr('已跳过', 'Dismissed'))}>
                      {tr('跳过', 'Dismiss')}
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
          {unknown.map((member) => (
            <div key={member.name} className="swarm-card" data-tone="attention">
              <div>
                <b>@{member.name} {tr('状态未知，已单独隔离', 'state unknown, isolated')}</b>
                <p>{tr('它的工作区暂时只读，其他成员不受影响。确认它已经停下后再恢复。', 'Its workspace is held; other members keep going. Confirm it has stopped to release it.')}</p>
              </div>
              <div className="swarm-card-actions">
                <Button small busy={action.busy === 'stop:' + member.name} disabled={!!action.busy}
                  onClick={() => void run('stop:' + member.name, () => mutate('swarm.reconcile_unknown', { swarm_id: swarm.id, member_name: member.name, resolution: 'stopped', idempotency_key: newId('swrec') }, tr('确认成员已停下', 'Confirm member stopped'), scope))}>
                  {tr('确认已停下', 'It stopped')}
                </Button>
                <Button small variant="quiet" busy={action.busy === 'kill:' + member.name} disabled={!!action.busy}
                  onClick={() => void run('kill:' + member.name, () => mutate('swarm.reconcile_unknown', { swarm_id: swarm.id, member_name: member.name, resolution: 'kill', worktree_action: 'keep_branch', idempotency_key: newId('swrec') }, tr('移除未知成员', 'Remove unknown member'), scope))}>
                  {tr('移除并保留分支', 'Remove, keep branch')}
                </Button>
              </div>
            </div>
          ))}
          {held.map((landing) => (
            <div key={landing.id} className="swarm-card" data-tone="attention">
              <div>
                <b>{tr('落地等你确认', 'Landing awaits you')}</b>
                <p>{landing.member_names.map((n) => '@' + n).join(' ')} · {tr('主工作区在验证后有变化，确认后写入。', 'The primary checkout changed after verification; confirm to apply.')}</p>
              </div>
              <div className="swarm-card-actions">
                <Button small variant="primary" busy={action.busy === 'land:' + landing.id} disabled={!!action.busy}
                  onClick={() => void run('land:' + landing.id, () => mutate('swarm.landing_confirm', { project_id: host.projectId, swarm_id: swarm.id, landing_id: landing.id, idempotency_key: newId('swland') }, tr('确认落地', 'Confirm landing'), scope), tr('已落地', 'Landed'))}>
                  {tr('确认落地', 'Land')}
                </Button>
                <Button small variant="quiet" busy={action.busy === 'abort:' + landing.id} disabled={!!action.busy}
                  onClick={() => void run('abort:' + landing.id, () => mutate('swarm.landing_abort', { project_id: host.projectId, swarm_id: swarm.id, landing_id: landing.id, idempotency_key: newId('swland') }, tr('放弃落地', 'Abort landing'), scope))}>
                  {tr('放弃', 'Abort')}
                </Button>
              </div>
            </div>
          ))}
          {conflicts.map((landing) => (
            <div key={landing.id} className="swarm-card" data-tone="bad">
              <div>
                <b>{tr('合并有冲突', 'Merge conflict')} · {landing.member_names.map((n) => '@' + n).join(' ')}</b>
                <p className="swarm-mono">{(landing.conflict_files ?? []).slice(0, 4).join('、') || '—'}</p>
              </div>
            </div>
          ))}
          {pausedEdges.map((edge) => (
            <button key={edge.pair_key} type="button" className="swarm-card" data-tone="attention" onClick={() => onOpenBoard(null)}>
              <div>
                <b>{edge.pair_key.split('|').map((n) => '@' + n).join(' ↔ ')} {tr('已暂停互相唤醒', 'stopped waking each other')}</b>
                <p>{tr('连续没有实质进展的来回对话已被拦下，主控会接手。', 'Back-and-forth without progress was stopped; the coordinator takes over.')}</p>
              </div>
            </button>
          ))}
        </section>
      ) : null}

      {/* 2. GOAL card */}
      {goalTitle || goalText ? <GoalCard title={goalTitle} goal={goalText} /> : null}

      {/* 3 & 4. Collapsible Overall Progress Summary + Workstreams */}
      {workstreams.length ? (
        <section className="swarm-section">
          <button
            type="button"
            className="swarm-progress-toggle"
            aria-expanded={workstreamsOpen}
            data-done={wsAllDone ? 'true' : undefined}
            onClick={() => setWorkstreamsOpenOverride(!workstreamsOpen)}
          >
            <div className="swarm-progress-toggle-top">
              <span className="swarm-progress-toggle-label">
                {wsAllDone ? (
                  <Icon name="check" size={14} className="swarm-progress-toggle-check" />
                ) : (
                  <i className="swarm-progress-toggle-dot" data-tone={wsProgressDotTone} aria-hidden="true" />
                )}
                <b>{wsProgressLabel}</b>
              </span>
              <Icon
                name="chev"
                size={14}
                className="swarm-progress-toggle-chev"
                data-open={workstreamsOpen ? 'true' : undefined}
              />
            </div>
            <span className="swarm-progress-track" aria-hidden="true">
              <span
                className="swarm-progress-fill"
                data-done={wsAllDone ? 'true' : undefined}
                style={{ width: `${wsPct}%` }}
              />
            </span>
          </button>

          {workstreamsOpen ? (
            <div className="swarm-ws" role="list" aria-label={tr('工作流', 'Workstreams')}>
              {wsSummary.items.map(({ workstream: ws, owner, effectiveStatus, finished }) => {
                const summary = plainSummary(ws.summary);
                return (
                  <div
                    key={ws.id}
                    className="swarm-ws-row"
                    data-status={effectiveStatus}
                    data-finished={finished ? 'true' : undefined}
                    role="listitem"
                  >
                    <span className="swarm-ws-mark" aria-hidden="true">
                      {finished ? <Icon name="check" size={11} /> : <i className="swarm-ws-dot" data-status={effectiveStatus} />}
                    </span>
                    <span className="swarm-ws-text">
                      <span className="swarm-ws-title" title={ws.title}>{ws.title}</span>
                      {summary ? <span className="swarm-ws-summary" title={summary}>{summary}</span> : null}
                    </span>
                    {!finished ? (
                      <span className="swarm-ws-status" title={effectiveStatus}>{workstreamStatusLabel(effectiveStatus)}</span>
                    ) : null}
                    {ws.owner ? (
                      <button
                        type="button"
                        className="swarm-ws-owner-chip"
                        title={tr(`查看 @${ws.owner} 的看板消息`, `View @${ws.owner}'s board messages`)}
                        onClick={() => onOpenBoard(ws.owner ?? null)}
                      >
                        {owner ? (
                          <span className="swarm-ws-owner-avatar" aria-hidden="true">
                            <Avatar
                              seedId={owner.agent_profile_id}
                              provider={owner.provider}
                              state="standby"
                              size={18}
                              framing="portrait"
                              label={owner.name}
                            />
                          </span>
                        ) : null}
                        <span className="swarm-ws-owner-name">{ws.owner}</span>
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* 5. Team Spotlight + Compact Horizontal Avatar Switcher */}
      {team.length ? (
        <section className="swarm-section">
          <h3>{tr('团队', 'The team')}<small>{team.length}</small></h3>

          {focusedMember ? (() => {
            const focusedCalmStandby = isCoordinatorCalmStandby(focusedMember, data);
            const focusedModelEffort = formatMemberModelEffort(focusedMember.model, focusedMember.reasoning_effort);
            const focusedPendingLabel = formatPendingSwitchLabel(focusedMember.pending_model_switch, focusedMember.model);
            const canSwitchFocused = isSwarmOpen(swarm) && focusedMember.member_state !== 'killed';
            return (
            <div
              className="swarm-spotlight"
              onContextMenu={(e) => {
                // Right-clicking the portrait opens this member's status popover.
                const figure = (e.target as Element).closest('.swarm-figure');
                if (!(figure instanceof HTMLElement)) return;
                e.preventDefault();
                onOpenTelemetry(focusedMember.name, figure);
              }}
            >
              <div className="swarm-spotlight-top">
                <MemberFigure member={focusedMember} swarmStatus={swarm.status} size={74} calmStandby={focusedCalmStandby} />
                <div className="swarm-spotlight-meta">
                  <div className="swarm-spotlight-name">
                    <b>@{focusedMember.name}</b>
                    <span className="swarm-role-badge">{memberRoleLabel(focusedMember)}</span>
                    {focusedModelEffort ? (
                      <span className="swarm-model-badge" title={focusedModelEffort}>{focusedModelEffort}</span>
                    ) : null}
                    {focusedPendingLabel ? (
                      <span
                        className="swarm-pending-model-pill"
                        title={focusedMember.pending_model_switch?.reason || focusedPendingLabel}
                      >
                        {tr('下轮 → ', 'Next → ')}
                        {focusedPendingLabel}
                      </span>
                    ) : null}
                  </div>
                  <StateLine member={focusedMember} calmStandby={focusedCalmStandby} />
                </div>
              </div>
              {focusedError ? <p className="swarm-member-error">{focusedError}</p> : null}
              {focusedSummary?.active_workstream_title && !echoesGoal(focusedSummary.active_workstream_title) ? (
                <div className="swarm-spotlight-task">{focusedSummary.active_workstream_title}</div>
              ) : null}
              {focusedSummary?.brief_excerpt ? (() => {
                // A brief that only restates the goal says nothing the section above doesn't.
                const cleanBrief = parseSwarmBoardBodyPrefix(focusedSummary.brief_excerpt).body.trim();
                return cleanBrief && !echoesGoal(cleanBrief) ? <p className="swarm-spotlight-brief">{cleanBrief}</p> : null;
              })() : null}
              <div className="swarm-spotlight-foot">
                <button
                  type="button"
                  className="swarm-spotlight-action"
                  onClick={() => onOpenChat(focusedMember.name)}
                >
                  {tr('对话', 'Chat')}
                </button>
                <button
                  type="button"
                  className="swarm-spotlight-action"
                  onClick={(e) => onOpenTelemetry(focusedMember.name, e.currentTarget)}
                >
                  {tr('状态', 'Status')}
                </button>
                {canSwitchFocused ? (
                  <button
                    type="button"
                    className="swarm-spotlight-action"
                    onClick={() => onSwitchModel(focusedMember)}
                  >
                    {tr('切换模型', 'Model')}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="swarm-link-btn"
                  onClick={() => onOpenBoard(focusedMember.name)}
                >
                  <span>{tr('查看消息', 'View messages')}</span>
                  <span aria-hidden="true">→</span>
                </button>
              </div>
            </div>
            );
          })() : null}

          <div className="swarm-roster-strip" role="group" aria-label={tr('切换成员', 'Switch member')}>
            <button
              type="button"
              className="swarm-roster-all"
              title={tr('查看全部团队看板消息', 'View all team board messages')}
              onClick={() => onOpenBoard(null)}
            >
              <span className="swarm-roster-all-icon"><Icon name="squads" size={20} /></span>
              <span className="swarm-roster-name">{tr('全部', 'All')}</span>
            </button>
            {team.map((member) => {
              const selected = focusedMember?.name === member.name;
              const calmStandby = isCoordinatorCalmStandby(member, data);
              const tone = memberTone(member, { calmStandby });
              return (
                <button
                  key={member.name}
                  type="button"
                  className="swarm-roster-tile"
                  aria-pressed={selected}
                  title={memberErrorText(member) ?? data.member_summaries[member.name]?.brief_excerpt ?? `@${member.name}`}
                  onClick={() => setSelectedMemberName(member.name)}
                  onContextMenu={(e) => {
                    // Right-click (or the context-menu key) opens the member's status popover
                    // instead of the browser's native <video> menu on the animated avatar.
                    // It only peeks: the focused member, spotlight and board stay as they are.
                    e.preventDefault();
                    onOpenTelemetry(member.name, e.currentTarget);
                  }}
                >
                  <span className="swarm-roster-avatar">
                    <Avatar
                      seedId={member.agent_profile_id}
                      provider={member.provider}
                      size={52}
                      framing="portrait"
                      surface="board"
                      animated
                      label={member.name}
                      state={presenceOf(member, swarm.status, calmStandby)}
                      waitingForUser={member.member_state === 'waiting_for_user' && !calmStandby}
                    />
                    <i className="swarm-roster-dot" data-tone={tone} aria-hidden="true" />
                  </span>
                  <span className="swarm-roster-name">@{member.name}</span>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* 6. Decisions & Landings */}
      {swarm.overview.decisions.length ? (
        <section className="swarm-section">
          <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <h3 style={{ margin: 0 }}>{tr('关键决定', 'Decisions')}<small>{swarm.overview.decisions.length}</small></h3>
            <Button
              small
              variant="quiet"
              icon="memory"
              busy={action.busy === 'promote-memory'}
              disabled={!!action.busy}
              onClick={() =>
                void run(
                  'promote-memory',
                  async () => {
                    const promoted = await mutate(
                      'memory.promote_swarm_decisions',
                      {
                        project_id: host.projectId,
                        swarm_id: swarm.id,
                        ...(swarm.title ? { swarm_title: swarm.title } : {}),
                        decisions: swarm.overview.decisions,
                        idempotency_key: newId('memdec'),
                      },
                      tr('沉淀关键决定到项目记忆', 'Save decisions to project memory'),
                      scope,
                    );
                    bumpMemorySignal();
                    return promoted;
                  },
                  tr('已沉淀到项目长期记忆', 'Saved to project memory'),
                )
              }
            >
              {tr('沉淀到项目记忆', 'Save to Memory')}
            </Button>
          </div>
          <ul className="swarm-decisions">
            {swarm.overview.decisions.map((decision, i) => (
              <li key={i} className="swarm-md-compact">
                <Markdown text={decision} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {data.landings.length ? (
        <section className="swarm-section">
          <h3>{tr('落地记录', 'Landings')}<small>{data.landings.length}</small></h3>
          <div className="swarm-landings">
            {data.landings.map((l) => (
              <div key={l.id} className="swarm-landing-row" data-status={l.status}>
                <span className="swarm-ws-status" title={l.status}>{landingStatusLabel(l.status)}</span>
                <span className="swarm-landing-members">
                  {l.member_names.map((name) => (
                    <button
                      key={name}
                      type="button"
                      className="swarm-ws-owner"
                      onClick={() => onOpenBoard(name)}
                    >
                      @{name}
                    </button>
                  ))}
                </span>
                {l.landed_commit_oid ? <span className="swarm-mono">{l.landed_commit_oid.slice(0, 8)}</span> : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

const COLLAPSE_MAX_HEIGHT = 132;
const COLLAPSE_THRESHOLD = 158;
const INTERACTIVE_POST_SELECTOR = 'a, button, input, label, summary, select, textarea, [role="button"], [role="link"]';
/** Gap kept above a post when collapsing it scrolls its header back into view. */
const POST_COLLAPSE_SCROLL_GAP = 8;

/**
 * True when the click landed on something with its own behaviour (links, filter chips,
 * copy buttons…). The post body itself carries `data-post-toggle` and does not count.
 */
function isInteractivePostTarget(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (node && node !== boundary) {
    if (!node.hasAttribute('data-post-toggle') && node.matches(INTERACTIVE_POST_SELECTOR)) return true;
    node = node.parentElement;
  }
  return false;
}

interface SwarmBoardPostProps {
  message: SwarmBoardMessage;
  sender: SwarmMember | undefined;
  senderPresence: PresenceState;
  senderWaitingForUser: boolean;
  memberFilter: string | null;
  onToggleMemberFilter: (name: string) => void;
}

/**
 * One board post. Each post owns its collapse state and is memoized, so expanding or
 * collapsing a long post re-renders only that post — never the rest of the timeline.
 */
const SwarmBoardPost = memo(function SwarmBoardPost({
  message,
  sender,
  senderPresence,
  senderWaitingForUser,
  memberFilter,
  onToggleMemberFilter,
}: SwarmBoardPostProps) {
  const articleRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const keepHeaderInViewRef = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  const parsedBody = useMemo(() => parseSwarmBoardBodyPrefix(message.body), [message.body]);
  const body = parsedBody.body;
  // Markdown is the expensive part of a post; keep the same element so toggling skips it.
  const markdown = useMemo(() => (body ? <Markdown text={body} /> : null), [body]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;

    // scrollHeight reports the full content height whether or not the body is clamped.
    const measure = () => {
      const contentEl = el.firstElementChild as HTMLElement | null;
      const height = Math.max(el.scrollHeight, contentEl ? contentEl.scrollHeight : 0);
      const next = height > COLLAPSE_THRESHOLD;
      setOverflows((prev) => (prev === next ? prev : next));
    };

    measure();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const contentEl = el.firstElementChild;
    if (contentEl) observer.observe(contentEl);
    return () => observer.disconnect();
  }, [body]);

  // After collapsing a post that was read past its header, pull the header back into view
  // before the browser paints, so there is no frame showing the wrong part of the board.
  useLayoutEffect(() => {
    if (expanded || !keepHeaderInViewRef.current) return;
    keepHeaderInViewRef.current = false;
    const article = articleRef.current;
    if (!article) return;
    const scroller = article.closest<HTMLElement>('.swarm-body');
    if (!scroller) {
      article.scrollIntoView({ block: 'nearest' });
      return;
    }
    const offset = article.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (offset < 0) scroller.scrollTop += offset - POST_COLLAPSE_SCROLL_GAP;
  }, [expanded]);

  const collapsible = Boolean(body) && overflows;
  const isCollapsed = collapsible && !expanded;
  const isExpanded = collapsible && expanded;

  const collapse = () => {
    keepHeaderInViewRef.current = true;
    setExpanded(false);
  };

  // Antigravity-style: a click anywhere on a long post that isn't a link/button/text
  // selection toggles it, so an expanded post folds without scrolling to "Show less".
  const handleClick = (event: MouseEvent<HTMLElement>) => {
    if (!collapsible || event.defaultPrevented || event.button !== 0) return;
    // The 2nd/3rd click of a double/triple-click is selecting text, not toggling.
    if (event.detail > 1) return;
    if (isInteractivePostTarget(event.target, event.currentTarget)) return;
    if (window.getSelection?.()?.toString()) return;
    if (expanded) collapse();
    else setExpanded(true);
  };

  const handleCollapsedKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isCollapsed || event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setExpanded(true);
    }
  };

  const fullTime = formatFullTime(message.created_at);
  const replaceKindWithDone =
    parsedBody.done &&
    (message.kind === 'status_update' || message.kind === 'result' || message.kind === 'ack');

  return (
    <article
      ref={articleRef}
      data-seq={message.seq}
      className="swarm-post"
      data-kind={message.kind}
      data-done={parsedBody.done ? 'true' : undefined}
      data-urgent={message.priority === 'urgent' ? 'true' : undefined}
      data-collapsible={collapsible ? 'true' : undefined}
      data-expanded={isExpanded ? 'true' : undefined}
      onClick={handleClick}
    >
      <div className="swarm-post-avatar-col">
        {sender && message.sender_name ? (
          <button
            type="button"
            className="swarm-post-avatar-btn"
            data-active={memberFilter === message.sender_name ? 'true' : undefined}
            title={tr(`按 @${message.sender_name} 筛选`, `Filter by @${message.sender_name}`)}
            aria-label={tr(`按 @${message.sender_name} 筛选`, `Filter by @${message.sender_name}`)}
            onClick={() => onToggleMemberFilter(message.sender_name!)}
          >
            <Avatar
              seedId={sender.agent_profile_id}
              provider={sender.provider}
              size={52}
              framing="portrait"
              surface="board"
              animated
              label={sender.name}
              state={senderPresence}
              waitingForUser={senderWaitingForUser}
            />
          </button>
        ) : (
          <span className="swarm-post-sys" aria-hidden="true">
            <Icon name={message.sender_name ? 'person' : 'system'} size={18} />
          </span>
        )}
      </div>

      <div className="swarm-post-content">
        <header className="swarm-post-head">
          <div className="swarm-post-head-left">
            {message.sender_name ? (
              <button
                type="button"
                className="swarm-post-sender"
                data-active={memberFilter === message.sender_name ? 'true' : undefined}
                title={tr(`按 @${message.sender_name} 筛选`, `Filter by @${message.sender_name}`)}
                onClick={() => onToggleMemberFilter(message.sender_name!)}
              >
                @{message.sender_name}
              </button>
            ) : (
              <span className="swarm-post-sender-sys">
                <b>{tr('系统', 'System')}</b>
                <span className="swarm-sys-tag">{tr('自动', 'Auto')}</span>
              </span>
            )}
            {message.mentions.length ? (
              <span className="swarm-post-mentions">
                <span className="swarm-post-arrow" aria-hidden="true">→</span>
                {message.mentions.map((target) => (
                  <button
                    key={target}
                    type="button"
                    className="swarm-post-mention"
                    data-active={memberFilter === target ? 'true' : undefined}
                    title={target === 'all' ? tr('查看全部消息', 'Show all messages') : tr(`按 @${target} 筛选`, `Filter by @${target}`)}
                    onClick={() => onToggleMemberFilter(target)}
                  >
                    @{target}
                  </button>
                ))}
              </span>
            ) : null}
            {!replaceKindWithDone ? (
              <span className="swarm-post-kind" title={message.kind}>{boardKindLabel(message.kind)}</span>
            ) : null}
            {parsedBody.done ? (
              <span className="swarm-post-done-badge" title={tr('已完成并收口', 'Completed')}>
                <Icon name="check" size={11} />
                <span>{tr('已完成', 'Done')}</span>
              </span>
            ) : null}
          </div>
          <div className="swarm-post-head-right">
            {isExpanded ? (
              <button
                type="button"
                className="swarm-post-head-collapse"
                title={tr('收起（也可点击消息任意空白处）', 'Show less (or click anywhere on the message)')}
                onClick={collapse}
              >
                {tr('收起', 'Show less')}
              </button>
            ) : null}
            <span className="swarm-post-seq">#{message.seq}</span>
            <time dateTime={message.created_at} title={fullTime}>{ago(message.created_at)}</time>
          </div>
        </header>

        {body ? (
          <div className="swarm-post-body-wrap" data-collapsed={isCollapsed ? 'true' : undefined}>
            <div
              ref={bodyRef}
              className={`swarm-post-body${isCollapsed ? ' is-collapsed' : ''}`}
              style={isCollapsed ? ({ '--swarm-post-collapse-max': `${COLLAPSE_MAX_HEIGHT}px` } as CSSProperties) : undefined}
              data-post-toggle="true"
              role={isCollapsed ? 'button' : undefined}
              tabIndex={isCollapsed ? 0 : undefined}
              aria-expanded={isCollapsed ? false : undefined}
              aria-label={isCollapsed ? tr('展开全文', 'Show more') : undefined}
              onKeyDown={isCollapsed ? handleCollapsedKeyDown : undefined}
            >
              {markdown}
            </div>
            {isCollapsed ? (
              <span className="swarm-post-expand-hint" aria-hidden="true">
                {tr('展开全文', 'Show more')}
              </span>
            ) : null}
            {isExpanded ? (
              <button type="button" className="swarm-post-collapse-btn" onClick={collapse}>
                {tr('收起', 'Show less')}
              </button>
            ) : null}
          </div>
        ) : parsedBody.done ? (
          <p className="swarm-post-done-note">{tr('已标记本轮协作完成。', 'Marked this round complete.')}</p>
        ) : null}
      </div>
    </article>
  );
});

function BoardTab({
  data,
  memberFilter,
  onChangeMemberFilter,
}: {
  data: SwarmSnapshot;
  memberFilter: string | null;
  onChangeMemberFilter: (member: string | null) => void;
}) {
  const [filter, setFilter] = useState<'all' | 'attention'>('all');
  const [search, setSearch] = useState('');
  const [retainedState, setRetainedState] = useState<{ swarmId: string; messages: SwarmBoardMessage[] }>(() => ({
    swarmId: data.swarm.id,
    messages: data.recent_messages,
  }));
  const [noOlderForSwarm, setNoOlderForSwarm] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const boardRootRef = useRef<HTMLDivElement | null>(null);
  const pendingHistoryJump = useStore(historyJumpStore);
  const jumpAttemptsRef = useRef<{ nonce: number; count: number; gapTried: boolean }>({
    nonce: 0,
    count: 0,
    gapTried: false,
  });

  useEffect(() => {
    setRetainedState((current) => {
      if (current.swarmId !== data.swarm.id) {
        return { swarmId: data.swarm.id, messages: data.recent_messages };
      }
      return {
        swarmId: data.swarm.id,
        messages: mergeSwarmBoardMessages(current.messages, data.recent_messages),
      };
    });
  }, [data.swarm.id, data.recent_messages]);

  const providers = useMemo(() => new Map(data.members.map((m) => [m.name, m])), [data.members]);
  const messages = useMemo(() => {
    const base = retainedState.swarmId === data.swarm.id ? retainedState.messages : [];
    return mergeSwarmBoardMessages(base, data.recent_messages);
  }, [retainedState, data.swarm.id, data.recent_messages]);

  const totalAgentMessages = useMemo(
    () => messages.filter((m) => !(m.sender_name === null && m.kind === 'directive')).length,
    [messages],
  );
  const shown = useMemo(
    () => sortSwarmBoardMessagesNewestFirst(filterSwarmBoardMessages(messages, { mode: filter, member: memberFilter, query: search })),
    [messages, filter, memberFilter, search],
  );

  const hasActiveFilter = filter !== 'all' || Boolean(memberFilter) || Boolean(search.trim());
  const oldestSeq = messages[0]?.seq ?? 1;
  const hasOlder = oldestSeq > 1 && noOlderForSwarm !== data.swarm.id;

  const loadOlder = async () => {
    const query = computeSwarmBoardOlderPageQuery(oldestSeq, 50);
    if (!query) return;
    const swarmId = data.swarm.id;
    setLoadingOlder(true);
    try {
      const page = await read('swarm.board_read', { swarm_id: swarmId, ...query });
      if (page.messages.length === 0) {
        setNoOlderForSwarm(swarmId);
        return;
      }
      setRetainedState((current) => {
        if (current.swarmId !== swarmId) return current;
        return {
          swarmId,
          messages: mergeSwarmBoardMessages(page.messages, current.messages),
        };
      });
    } catch {
      toast(tr('读取更早的消息失败', 'Could not load older messages'), 'bad');
    } finally {
      setLoadingOlder(false);
    }
  };

  const loadSeqRange = async (fromSeq: number, toSeq: number) => {
    const swarmId = data.swarm.id;
    setLoadingOlder(true);
    try {
      const page = await read('swarm.board_read', {
        swarm_id: swarmId,
        from_seq: Math.max(1, fromSeq),
        to_seq: Math.max(1, toSeq),
        limit: 50,
      });
      if (page.messages.length > 0) {
        setRetainedState((current) => {
          if (current.swarmId !== swarmId) return current;
          return {
            swarmId,
            messages: mergeSwarmBoardMessages(page.messages, current.messages),
          };
        });
      }
    } catch {
      toast(tr('读取更早的消息失败', 'Could not load older messages'), 'bad');
    } finally {
      setLoadingOlder(false);
    }
  };

  const toggleMemberFilter = (name: string) => {
    if (name === 'all') {
      onChangeMemberFilter(null);
      return;
    }
    onChangeMemberFilter(memberFilter === name ? null : name);
  };

  const toggleMemberFilterStable = useEventCallback(toggleMemberFilter);
  const loadOlderStable = useEventCallback(loadOlder);
  const loadSeqRangeStable = useEventCallback(loadSeqRange);
  const onChangeMemberFilterStable = useEventCallback(onChangeMemberFilter);

  useEffect(() => {
    if (!pendingHistoryJump || pendingHistoryJump.swarmId !== data.swarm.id || pendingHistoryJump.boardSeq == null) {
      return;
    }
    const targetSeq = pendingHistoryJump.boardSeq;
    if (filter !== 'all' || search || memberFilter) {
      if (filter !== 'all') setFilter('all');
      if (search) setSearch('');
      if (memberFilter) onChangeMemberFilterStable(null);
      return;
    }
    const el = boardRootRef.current?.querySelector<HTMLElement>(`[data-seq="${targetSeq}"]`);
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.classList.add('history-jump-highlight');
      const timer = window.setTimeout(() => el.classList.remove('history-jump-highlight'), 2400);
      consumeHistoryJump(pendingHistoryJump.nonce);
      return () => window.clearTimeout(timer);
    }
    if (jumpAttemptsRef.current.nonce !== pendingHistoryJump.nonce) {
      jumpAttemptsRef.current = { nonce: pendingHistoryJump.nonce, count: 0, gapTried: false };
    }
    if (loadingOlder) return;
    const hasTarget = messages.some((m) => m.seq === targetSeq);
    if (targetSeq < oldestSeq && hasOlder && jumpAttemptsRef.current.count < 20) {
      jumpAttemptsRef.current.count += 1;
      void loadOlderStable();
      return;
    }
    if (!hasTarget && !jumpAttemptsRef.current.gapTried && targetSeq >= 1) {
      jumpAttemptsRef.current.gapTried = true;
      void loadSeqRangeStable(Math.max(1, targetSeq - 24), targetSeq + 25);
      return;
    }
    consumeHistoryJump(pendingHistoryJump.nonce);
  }, [
    pendingHistoryJump,
    data.swarm.id,
    filter,
    search,
    memberFilter,
    messages,
    oldestSeq,
    hasOlder,
    loadingOlder,
    shown.length,
    loadOlderStable,
    loadSeqRangeStable,
    onChangeMemberFilterStable,
  ]);

  return (
    <div className="swarm-board" ref={boardRootRef}>
      <div className="swarm-board-toolbar">
        <label className="swarm-board-search">
          <Icon name="search" size={14} className="swarm-board-search-icon" />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={tr('搜索消息、成员、文件…', 'Search messages, members, files…')}
            aria-label={tr('搜索看板消息', 'Search board messages')}
          />
          {search ? (
            <button
              type="button"
              className="swarm-board-search-clear"
              aria-label={tr('清空搜索', 'Clear search')}
              onClick={() => setSearch('')}
            >
              <Icon name="close" size={12} />
            </button>
          ) : null}
        </label>

        <div className="swarm-board-controls">
          <div className="swarm-board-filter" role="group" aria-label={tr('筛选类型', 'Filter messages')}>
            <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>{tr('全部', 'All')}</button>
            <button type="button" aria-pressed={filter === 'attention'} onClick={() => setFilter('attention')}>{tr('需关注', 'Attention')}</button>
          </div>
          {memberFilter ? (
            <span className="swarm-member-filter-chip">
              <span>@{memberFilter}</span>
              <button
                type="button"
                aria-label={tr('清除成员筛选', 'Clear member filter')}
                onClick={() => onChangeMemberFilter(null)}
              >
                <Icon name="close" size={11} />
              </button>
            </span>
          ) : null}
          {hasActiveFilter ? (
            <span className="swarm-board-count">
              {tr(`${shown.length} 条`, `${shown.length}`)}
            </span>
          ) : null}
        </div>
      </div>

      {shown.length ? (
        <div className="swarm-timeline">
          {shown.map((message) => {
            const sender = message.sender_name ? providers.get(message.sender_name) : undefined;
            const calmStandby = sender ? isCoordinatorCalmStandby(sender, data) : false;
            return (
              <SwarmBoardPost
                key={message.seq}
                message={message}
                sender={sender}
                senderPresence={sender ? presenceOf(sender, data.swarm.status, calmStandby) : 'standby'}
                senderWaitingForUser={sender?.member_state === 'waiting_for_user' && !calmStandby}
                memberFilter={memberFilter}
                onToggleMemberFilter={toggleMemberFilterStable}
              />
            );
          })}
        </div>
      ) : (
        <div className="swarm-empty-box">
          <p className="swarm-empty">
            {totalAgentMessages === 0
              ? tr('等待团队成员发布协作消息…', 'Waiting for team members to post collaboration messages…')
              : tr('没有匹配当前筛选条件的协作消息', 'No board messages match the current filters')}
          </p>
          {hasActiveFilter ? (
            <Button
              small
              variant="quiet"
              onClick={() => {
                setFilter('all');
                setSearch('');
                onChangeMemberFilter(null);
              }}
            >
              {tr('清除筛选', 'Clear filters')}
            </Button>
          ) : null}
        </div>
      )}

      {hasOlder ? (
        <div className="swarm-board-older">
          <Button small variant="quiet" busy={loadingOlder} onClick={() => void loadOlder()}>{tr('加载更早的消息', 'Load older messages')}</Button>
        </div>
      ) : null}
    </div>
  );
}

function MembersTab({
  data,
  host,
  onChanged,
  onOpenBoard,
  onOpenChat,
  onOpenTelemetry,
  onSwitchModel,
}: {
  data: SwarmSnapshot;
  host: SwarmHostConfig;
  onChanged: () => void;
  onOpenBoard: (memberName: string) => void;
  onOpenChat: (memberName: string) => void;
  onOpenTelemetry: (memberName: string, anchorEl: HTMLElement) => void;
  onSwitchModel: (member: SwarmMember) => void;
}) {
  const action = useAction();
  const [removing, setRemoving] = useState<SwarmMember | null>(null);
  const open = isSwarmOpen(data.swarm);
  const scope = { project_id: host.projectId };
  const members = [...data.members].sort((a, b) => a.depth - b.depth || Number(a.member_state === 'killed') - Number(b.member_state === 'killed'));
  const budget = data.budget;

  return (
    <div className="swarm-members">
      <ErrorNote error={action.error} onRetry={onChanged} />

      <div className="swarm-members-budget" data-warn={budget.warning_80pct || budget.exhausted ? 'true' : undefined}>
        <span>
          {tr(
            `第 ${budget.epoch} 轮 · 成员唤醒 ${budget.wake_count} / ${budget.wake_limit}（剩余 ${budget.remaining}）`,
            `Epoch ${budget.epoch} · Wakes ${budget.wake_count} / ${budget.wake_limit} (${budget.remaining} left)`,
          )}
        </span>
        {open && budget.exhausted ? (
          <Button
            small
            variant="quiet"
            busy={action.busy === 'refill'}
            disabled={!!action.busy}
            onClick={() =>
              void action
                .run(
                  'refill',
                  () =>
                    mutate(
                      'swarm.refill_budget',
                      { swarm_id: data.swarm.id, extra_wakes: 20, open_new_epoch: false },
                      tr('补充唤醒额度', 'Add wake budget'),
                      scope,
                    ),
                  tr('已补充 20 次', 'Added 20 wakes'),
                )
                .then(onChanged)
            }
          >
            {tr('补充 20 次', 'Add 20')}
          </Button>
        ) : null}
      </div>

      {members.map((member) => {
        const summary = data.member_summaries[member.name];
        const busy = member.member_state === 'working' || member.member_state === 'queued';
        const isFailed = member.member_state === 'failed';
        const calmStandby = isCoordinatorCalmStandby(member, data);
        const modelEffort = formatMemberModelEffort(member.model, member.reasoning_effort);
        const pendingLabel = formatPendingSwitchLabel(member.pending_model_switch, member.model);
        return (
          <div
            key={member.name}
            className="swarm-member"
            data-killed={member.member_state === 'killed' ? 'true' : undefined}
            onContextMenu={(e) => {
              const figure = (e.target as Element).closest('.swarm-figure');
              if (!(figure instanceof HTMLElement)) return;
              e.preventDefault();
              onOpenTelemetry(member.name, figure);
            }}
          >
            <MemberFigure member={member} swarmStatus={data.swarm.status} size={74} calmStandby={calmStandby} />
            <div className="swarm-member-copy">
              <span className="swarm-progress-name">
                <b>@{member.name}</b>
                <small>{memberRoleLabel(member)}</small>
                {modelEffort ? (
                  <small className="swarm-member-model" title={modelEffort}>{modelEffort}</small>
                ) : null}
                {pendingLabel ? (
                  <span
                    className="swarm-pending-model-pill"
                    title={member.pending_model_switch?.reason || pendingLabel}
                  >
                    {tr('下轮 → ', 'Next → ')}
                    {pendingLabel}
                  </span>
                ) : null}
              </span>
              <StateLine member={member} calmStandby={calmStandby} />
              {(member.member_state === 'failed' || member.member_state === 'unknown') && memberErrorText(member) ? (
                <span className="swarm-member-error">{memberErrorText(member)}</span>
              ) : null}
              {summary?.active_workstream_title ? <span className="swarm-progress-task">{summary.active_workstream_title}</span> : null}
              {summary?.brief_excerpt ? <span className="swarm-progress-brief">{summary.brief_excerpt}</span> : null}
              <span className="swarm-member-facts">
                <span title={member.workspace_mode}>{member.workspace_mode === 'worktree' ? tr('独立工作树', 'Own worktree') : member.workspace_mode === 'target_checkout' ? tr('指定工作区', 'Target checkout') : tr('共用工作区', 'Shared workspace')}</span>
                <span title={member.permission}>{member.permission === 'read_only' ? tr('只读', 'Read-only') : tr('可写', 'Can write')}</span>
                {member.spawned_by ? <span>{tr('由', 'by')} @{member.spawned_by}</span> : null}
              </span>
            </div>
            <div className="swarm-member-actions">
              <Button small variant="quiet" onClick={() => onOpenChat(member.name)}>
                {tr('对话', 'Chat')}
              </Button>
              <Button small variant="quiet" onClick={(e) => onOpenTelemetry(member.name, e.currentTarget)}>
                {tr('状态', 'Status')}
              </Button>
              <Button small variant="quiet" onClick={() => onOpenBoard(member.name)}>
                {tr('查看看板消息', 'Board')}
              </Button>
              {open && member.member_state !== 'killed' ? (
                <Button small variant="quiet" disabled={!!action.busy} onClick={() => onSwitchModel(member)}>
                  {tr('切换模型', 'Model')}
                </Button>
              ) : null}
              {open && isFailed ? (
                <Button
                  small
                  busy={action.busy === 'retry:' + member.name}
                  disabled={!!action.busy}
                  onClick={() => void retryMemberAction(action, data.swarm.id, member.name, scope, onChanged)}
                >
                  {tr('重试', 'Retry')}
                </Button>
              ) : null}
              {open && member.member_state !== 'killed' && busy ? (
                <Button small variant="quiet" busy={action.busy === 'cancel:' + member.name} disabled={!!action.busy}
                  onClick={() => void action.run('cancel:' + member.name, () => mutate('swarm.member_cancel', { swarm_id: data.swarm.id, target_name: member.name, idempotency_key: newId('swcan') }, tr('停止成员本轮', 'Stop member turn'), scope), tr('已停止本轮', 'Turn stopped')).then(onChanged)}>
                  {tr('停止本轮', 'Stop turn')}
                </Button>
              ) : null}
              {open && member.member_state !== 'killed' && member.role !== 'coordinator' ? (
                <Button small variant="quiet" disabled={!!action.busy} onClick={() => setRemoving(member)}>{tr('移除', 'Remove')}</Button>
              ) : null}
            </div>
          </div>
        );
      })}
      {removing ? (
        <RemoveMemberDialog member={removing} swarmId={data.swarm.id} scope={scope} hasChildren={data.members.some((m) => m.spawned_by === removing.name && m.member_state !== 'killed')}
          onClose={() => setRemoving(null)} onDone={() => { setRemoving(null); onChanged(); }} />
      ) : null}
    </div>
  );
}

function SwitchMemberModelDialog({
  member,
  swarmId,
  scope,
  onClose,
  onDone,
}: {
  member: SwarmMember;
  swarmId: string;
  scope: { project_id: string };
  onClose: () => void;
  onDone: () => void;
}) {
  const action = useAction();
  const profiles = useAgentProfiles(true);
  const profile = useMemo(
    () => profiles.data?.find((p) => p.id === member.agent_profile_id) ?? null,
    [profiles.data, member.agent_profile_id],
  );
  const fallbackLookup = useMemo<Params<'agent_profiles.models'>['profile']>(
    () => ({
      node_id: 'local',
      provider: member.provider,
      executable_args: [],
      web_search: 'disabled',
      environment_keys: [],
    }),
    [member.provider],
  );
  const lookupProfile = useMemo(
    () => (profile ? modelCatalogLookupProfile(profile) : fallbackLookup),
    [profile, fallbackLookup],
  );
  const { catalog, error: catalogError, loading: catalogLoading, reload: reloadCatalog } = useModelCatalog(
    lookupProfile,
    { enabled: Boolean(profile) },
  );

  const initialTarget = useMemo(() => resolveMemberSwitchInitialTarget(member), [member]);
  const [selectedModel, setSelectedModel] = useState<string>(() => initialTarget.model);
  const [selectedEffort, setSelectedEffort] = useState<string | null>(() => initialTarget.reasoning_effort);
  const [customMode, setCustomMode] = useState(false);
  const [cancelActiveTurn, setCancelActiveTurn] = useState(false);

  const choices = useMemo(() => catalog?.models ?? [], [catalog?.models]);
  const effectiveCustomMode = customMode || (!catalogLoading && choices.length === 0);
  const trimmedModel = selectedModel.trim();
  const modelInCatalog = choices.some((m) => m.id === trimmedModel);
  const modelValid = !trimmedModel || modelIdentifier.test(trimmedModel);

  const effortInfo = useMemo(
    () => resolveEffortOptionsForModel(choices, trimmedModel || profile?.model || '', selectedEffort),
    [choices, trimmedModel, profile?.model, selectedEffort],
  );

  const isWorking = member.member_state === 'working';
  const canCancelTurn = isWorking && member.role !== 'coordinator';
  const currentSummary = formatMemberModelEffort(member.model, member.reasoning_effort);
  const pendingSummary = formatPendingSwitchLabel(member.pending_model_switch, member.model);

  const previewPayload = useMemo(
    () =>
      buildMemberSwitchModelPayload({
        swarmId,
        member,
        nextModel: selectedModel,
        nextEffort: selectedEffort,
        cancelActiveTurn,
        reason: 'Switched from Swarm panel.',
        idempotencyKey: 'preview',
      }),
    [swarmId, member, selectedModel, selectedEffort, cancelActiveTurn],
  );

  const handleModelSelectChange = (nextValue: string) => {
    if (nextValue === '__custom') {
      setCustomMode(true);
      return;
    }
    setCustomMode(false);
    setSelectedModel(nextValue);
    setSelectedEffort((prev) => nextEffortForModelChange(choices, nextValue, prev));
  };

  const submit = async () => {
    const payload = buildMemberSwitchModelPayload({
      swarmId,
      member,
      nextModel: selectedModel,
      nextEffort: selectedEffort,
      cancelActiveTurn,
      reason: 'Switched from Swarm panel.',
      idempotencyKey: newId('swmod'),
    });
    if (!payload) return;
    const result = await action.run('switch-model', () =>
      mutate('swarm.member_switch_model', payload, tr('切换成员模型', 'Switch member model'), scope),
    );
    if (result) {
      toast(
        result.applied === 'deferred'
          ? tr('已预约下轮切换模型', 'Model switch queued for next turn')
          : tr('已切换模型', 'Model switched'),
        'ok',
      );
      onDone();
    }
  };

  const descriptionParts = [
    profile ? `${profile.name} (${member.provider})` : member.provider,
    currentSummary ? tr(`当前：${currentSummary}`, `Current: ${currentSummary}`) : null,
  ].filter(Boolean);

  return (
    <Dialog
      open
      onClose={onClose}
      title={tr(`切换 @${member.name} 的模型`, `Switch model for @${member.name}`)}
      description={descriptionParts.join(' · ')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {tr('取消', 'Cancel')}
          </Button>
          <Button
            variant="primary"
            busy={action.busy === 'switch-model'}
            disabled={!previewPayload || !modelValid || !!action.busy}
            onClick={() => void submit()}
          >
            {isWorking && !canCancelTurn
              ? tr('预约下轮生效', 'Queue for next turn')
              : isWorking && !cancelActiveTurn
                ? tr('预约下轮生效', 'Queue for next turn')
                : tr('确认切换', 'Switch model')}
          </Button>
        </>
      }
    >
      <div className="swarm-switch-form">
        <ErrorNote error={action.error} />

        {pendingSummary ? (
          <div className="swarm-switch-callout" data-tone="queued">
            <b>{tr('当前已预约下轮切换', 'Switch already queued for next turn')}</b>
            <span>{tr(`目标：${pendingSummary}`, `Target: ${pendingSummary}`)}</span>
          </div>
        ) : null}

        <Field label={tr('模型', 'Model')} group>
          {!effectiveCustomMode ? (
            <Select
              className="select"
              disabled={!!action.busy}
              value={trimmedModel}
              onChange={(event) => handleModelSelectChange(event.target.value)}
            >
              {!initialTarget.model ? (
                <option value="">
                  {profile?.model
                    ? tr(`跟随档案默认（${profile.model}）`, `Use profile default (${profile.model})`)
                    : tr('跟随档案默认', 'Use profile default')}
                </option>
              ) : null}
              {trimmedModel && !modelInCatalog ? (
                <option value={trimmedModel}>{trimmedModel}</option>
              ) : null}
              {choices.map((m) => (
                <option key={m.id} value={m.id}>
                  {catalogModelOptionText(m, tr(' · 默认', ' · Default'))}
                </option>
              ))}
              <option value="__custom">{tr('自定义模型 ID…', 'Custom model ID…')}</option>
            </Select>
          ) : (
            <input
              className="input mono"
              value={selectedModel}
              maxLength={200}
              placeholder={tr('输入模型 ID，例如 claude-sonnet-4-6', 'Enter model ID, e.g. claude-sonnet-4-6')}
              aria-invalid={!modelValid}
              disabled={!!action.busy}
              onChange={(event) => setSelectedModel(event.target.value)}
            />
          )}
          {!modelValid ? (
            <span className="err">
              {tr('请输入有效的模型 ID（支持原生 [1m] 后缀）。', 'Enter a valid model ID (native [1m] suffix supported).')}
            </span>
          ) : effortInfo.matchedModel && !effectiveCustomMode ? (
            <span className="hint" style={{ overflowWrap: 'anywhere' }}>
              {modelOptionDescription(effortInfo.matchedModel as CatalogModel)}
            </span>
          ) : null}
          <div className="swarm-switch-status">
            <span className="swarm-switch-status-text">
              {catalogLoading
                ? choices.length
                  ? tr(`${choices.length} 个模型 · 更新中…`, `${choices.length} models · Updating…`)
                  : tr('正在读取模型目录…', 'Loading model catalog…')
                : catalogError
                  ? catalogError
                  : !profile
                    ? profiles.loading
                      ? tr('正在读取成员档案…', 'Loading agent profile…')
                      : tr('未找到成员档案，可手动输入模型 ID。', 'Agent profile unavailable; enter a model ID manually.')
                    : choices.length
                      ? tr(`共 ${choices.length} 个可选模型`, `${choices.length} models available`)
                      : tr('模型目录为空，可手动输入模型 ID。', 'No catalog models available; enter a model ID manually.')}
            </span>
            <div className="swarm-switch-status-actions">
              {choices.length > 0 ? (
                <Button
                  small
                  variant="quiet"
                  disabled={!!action.busy}
                  onClick={() => setCustomMode((v) => !v)}
                >
                  {customMode ? tr('从列表选择', 'Use list') : tr('手动输入', 'Custom ID')}
                </Button>
              ) : null}
              {profile ? (
                <Button
                  small
                  variant="quiet"
                  icon="refresh"
                  busy={catalogLoading}
                  disabled={!!action.busy || catalogLoading}
                  onClick={reloadCatalog}
                >
                  {tr('刷新', 'Refresh')}
                </Button>
              ) : null}
            </div>
          </div>
        </Field>

        <Field label={tr('推理强度', 'Reasoning effort')} group>
          <div className="swarm-effort-pills" role="group" aria-label={tr('推理强度', 'Reasoning effort')}>
            <button
              type="button"
              className="swarm-effort-pill"
              aria-pressed={selectedEffort === null}
              disabled={!!action.busy}
              onClick={() => setSelectedEffort(null)}
            >
              {effortInfo.defaultEffort
                ? tr(`默认（${effortName(effortInfo.defaultEffort, effortInfo.options)}）`, `Default (${effortName(effortInfo.defaultEffort, effortInfo.options)})`)
                : tr('默认', 'Default')}
            </button>
            {effortInfo.options.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="swarm-effort-pill"
                aria-pressed={selectedEffort === opt.id}
                disabled={!!action.busy}
                onClick={() => setSelectedEffort(opt.id)}
              >
                {opt.name || opt.id}
              </button>
            ))}
          </div>
          {!effortInfo.fromCatalog ? (
            <span className="hint">
              {tr(
                '模型目录未提供该模型的推理强度列表，可使用默认或选择常用档位。',
                'Catalog lists no reasoning levels for this model; use Default or pick a standard preset.',
              )}
            </span>
          ) : null}
        </Field>

        {isWorking ? (
          <div className="swarm-switch-callout" data-tone="working">
            <span>
              {tr(
                '该成员正在执行当前轮次，默认将在本轮结束后自动生效（下轮生效）。',
                'This member is currently working. Changes will automatically apply on the next turn.',
              )}
            </span>
            {canCancelTurn ? (
              <label className="swarm-switch-check">
                <input
                  type="checkbox"
                  checked={cancelActiveTurn}
                  disabled={!!action.busy}
                  onChange={(event) => setCancelActiveTurn(event.target.checked)}
                />
                <span>{tr('立即停止当前轮次并马上切换', 'Stop current turn and switch immediately')}</span>
              </label>
            ) : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

function WorktreeChoice({ value, onChange }: { value: WorktreeAction; onChange: (next: WorktreeAction) => void }) {
  const options: Array<[WorktreeAction, string, string]> = [
    ['keep_branch', tr('保留分支', 'Keep branch'), tr('改动留在分支上，之后可以手动合并。', 'Changes stay on a branch you can merge later.')],
    ['require_landed', tr('必须已落地', 'Must be landed'), tr('还有未落地的改动时拒绝操作。', 'Refuse while changes are not landed.')],
    ['force_discard', tr('丢弃改动', 'Discard changes'), tr('删除工作树和未落地的改动，无法恢复。', 'Deletes the worktree and unlanded changes. Cannot be undone.')],
  ];
  return (
    <div className="swarm-choice" role="radiogroup">
      {options.map(([key, label, hint]) => (
        <label key={key} data-danger={key === 'force_discard' ? 'true' : undefined}>
          <input type="radio" checked={value === key} onChange={() => onChange(key)} />
          <span><b>{label}</b><small>{hint}</small></span>
        </label>
      ))}
    </div>
  );
}

function RemoveMemberDialog({ member, swarmId, scope, hasChildren, onClose, onDone }: {
  member: SwarmMember; swarmId: string; scope: { project_id: string }; hasChildren: boolean; onClose: () => void; onDone: () => void;
}) {
  const action = useAction();
  const [choice, setChoice] = useState<WorktreeAction>('keep_branch');
  const [key] = useState(() => newId('swkill'));
  const worktree = member.workspace_mode === 'worktree';
  const submit = async () => {
    const result = await action.run('kill', () => mutate('swarm.member_kill', { swarm_id: swarmId, target_name: member.name, worktree_action: worktree ? choice : 'keep_branch', idempotency_key: key }, tr('移除成员', 'Remove member'), scope), tr('已移除', 'Removed'));
    if (result) onDone();
  };
  return (
    <Dialog open onClose={onClose} title={tr(`移除 @${member.name}？`, `Remove @${member.name}?`)}
      description={hasChildren ? tr('它拉起的助手不会被一起移除，会交给主控接管。', 'Helpers it started stay and are handed to the coordinator.') : undefined}
      footer={<>
        <Button variant="quiet" onClick={onClose}>{tr('取消', 'Cancel')}</Button>
        <Button variant={worktree && choice === 'force_discard' ? 'danger' : 'primary'} busy={action.busy === 'kill'} onClick={() => void submit()}>{tr('移除', 'Remove')}</Button>
      </>}>
      <ErrorNote error={action.error} />
      {worktree ? <WorktreeChoice value={choice} onChange={setChoice} /> : <p>{tr('它当前的这一轮会被停止。', 'Its current turn will be stopped.')}</p>}
    </Dialog>
  );
}

function ShutdownDialog({ data, host, onClose, onDone }: { data: SwarmSnapshot; host: SwarmHostConfig; onClose: () => void; onDone: () => void }) {
  const action = useAction();
  const [choice, setChoice] = useState<WorktreeAction>('keep_branch');
  const [key] = useState(() => newId('swend'));
  const [memKey] = useState(() => newId('swmem'));
  const decisions = data.swarm.overview.decisions;
  const [saveDecisions, setSaveDecisions] = useState(() => decisions.length > 0);
  const worktreeMembers = data.members.filter((m) => m.workspace_mode === 'worktree' && m.member_state !== 'killed');
  const unknown = data.members.filter((m) => m.member_state === 'unknown');
  const submit = async () => {
    const worktree_actions = Object.fromEntries(worktreeMembers.map((m) => [m.name, choice]));
    const result = await action.run('end', () => mutate('swarm.shutdown', { swarm_id: data.swarm.id, worktree_actions, idempotency_key: key }, tr('结束协作编队', 'End swarm'), { project_id: host.projectId }), tr('协作编队已结束', 'Swarm ended'));
    if (result) {
      if (saveDecisions && decisions.length > 0) {
        try {
          await mutate(
            'memory.promote_swarm_decisions',
            {
              project_id: host.projectId,
              swarm_id: data.swarm.id,
              ...(data.swarm.title ? { swarm_title: data.swarm.title } : {}),
              decisions,
              idempotency_key: memKey,
            },
            tr('沉淀关键决定到项目记忆', 'Save decisions to project memory'),
            { project_id: host.projectId },
          );
          bumpMemorySignal();
          toast(tr('关键决定已沉淀到项目记忆', 'Key decisions saved to project memory'), 'ok');
        } catch {
          toast(tr('编队已结束，但沉淀关键决定失败', 'Swarm ended, but saving decisions to memory failed'), 'bad');
        }
      }
      onDone();
    }
  };
  return (
    <Dialog open onClose={onClose} title={tr('结束这个协作编队？', 'End this swarm?')}
      description={tr('所有成员停止工作。结束后可以在这个会话里用 /swarm 重新开始。', 'All members stop. You can start again in this conversation with /swarm.')}
      footer={<>
        <Button variant="quiet" onClick={onClose}>{tr('取消', 'Cancel')}</Button>
        <Button variant={choice === 'force_discard' && worktreeMembers.length ? 'danger' : 'primary'} busy={action.busy === 'end'} disabled={unknown.length > 0} onClick={() => void submit()}>{tr('结束', 'End')}</Button>
      </>}>
      <ErrorNote error={action.error} />
      {unknown.length ? (
        <p className="swarm-warn">{tr(`先处理状态未知的成员：${unknown.map((m) => '@' + m.name).join(' ')}`, `Resolve unknown members first: ${unknown.map((m) => '@' + m.name).join(' ')}`)}</p>
      ) : null}
      {worktreeMembers.length ? (
        <>
          <p>{tr(`${worktreeMembers.length} 位成员有独立工作树，它们的改动：`, `${worktreeMembers.length} members have their own worktree. Their changes:`)}</p>
          <WorktreeChoice value={choice} onChange={setChoice} />
        </>
      ) : null}
      {decisions.length > 0 ? (
        <div className="memory-promote-box">
          <label className="memory-promote-check">
            <input
              type="checkbox"
              checked={saveDecisions}
              onChange={(event) => setSaveDecisions(event.target.checked)}
            />
            <span>
              {tr(
                `将本次 ${decisions.length} 条关键决定沉淀到项目长期记忆`,
                `Save ${decisions.length} key decision(s) to Project Memory`,
              )}
            </span>
          </label>
        </div>
      ) : null}
    </Dialog>
  );
}

/** Live topology: who spawned whom — coordinator on top, workers below, helpers under their worker. */
function LiveTopology({
  data,
  onOpenBoard,
  onSwitchModel,
}: {
  data: SwarmSnapshot;
  onOpenBoard: (memberName: string) => void;
  onSwitchModel: (member: SwarmMember) => void;
}) {
  const open = isSwarmOpen(data.swarm);
  const members = data.members.filter((m) => m.member_state !== 'killed');
  const levels = [0, 1, 2].map((depth) => members.filter((m) => m.depth === depth));
  const maxLevelCount = Math.max(1, ...levels.map((row) => row.length));
  const hasHelpers = levels[2]!.length > 0;
  const hasWorkers = levels[1]!.length > 0;
  const rowY = hasHelpers ? [15, 50, 84] : hasWorkers ? [24, 72, 92] : [46, 75, 92];
  const minHeight = hasHelpers ? 440 : hasWorkers ? 320 : 220;
  const minWidth = Math.max(320, maxLevelCount * 116);
  const width = 100;
  const pos = new Map<string, { x: number; y: number }>();

  levels.forEach((row, depth) => {
    // Keep helpers under their parent where possible.
    const ordered = depth === 2
      ? [...row].sort((a, b) => (pos.get(a.spawned_by ?? '')?.x ?? 50) - (pos.get(b.spawned_by ?? '')?.x ?? 50))
      : row;
    ordered.forEach((member, i) => {
      pos.set(member.name, { x: ((i + 1) * width) / (ordered.length + 1), y: rowY[depth]! });
    });
  });
  const sizes = [58, 48, 38];

  return (
    <div className="swarm-graph-live">
      <div className="swarm-graph" style={{ minWidth: minWidth + 'px', minHeight: minHeight + 'px' }}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {members.map((member) => {
            const from = member.spawned_by ? pos.get(member.spawned_by) : undefined;
            const to = pos.get(member.name);
            if (!from || !to) return null;
            return (
              <path
                key={member.name}
                d={`M ${from.x} ${from.y + 7} C ${from.x} ${(from.y + to.y) / 2}, ${to.x} ${(from.y + to.y) / 2}, ${to.x} ${to.y - 7}`}
                data-tone={memberTone(member, { calmStandby: isCoordinatorCalmStandby(member, data) })}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
        </svg>
        {members.map((member) => {
          const p = pos.get(member.name)!;
          const calmStandby = isCoordinatorCalmStandby(member, data);
          return (
            <Fragment key={member.name}>
            <button
              type="button"
              className="swarm-node"
              style={{ left: p.x + '%', top: p.y + '%' }}
              title={tr(`点击查看 @${member.name} 的看板消息`, `Click to view @${member.name}'s board messages`)}
              onClick={() => onOpenBoard(member.name)}
            >
              <MemberFigure member={member} swarmStatus={data.swarm.status} size={sizes[member.depth] ?? 38} calmStandby={calmStandby} />
              <b>@{member.name}</b>
              <StateLine member={member} calmStandby={calmStandby} />
            </button>
            {open ? (
              <button
                type="button"
                className="swarm-node-switch"
                style={{ left: p.x + '%', top: p.y + '%' }}
                title={tr(`切换 @${member.name} 的模型或档案`, `Switch model or profile for @${member.name}`)}
                aria-label={tr(`切换 @${member.name} 的模型或档案`, `Switch model or profile for @${member.name}`)}
                onClick={() => onSwitchModel(member)}
              >
                <Icon name="manage" size={12} />
              </button>
            ) : null}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

type GraphMode = 'live' | 'orchestrate';
type SwarmSendSlot = NonNullable<Params<'swarm.send'>['authorized_slots']>[number];

const ORCH_NODE_HALF_WIDTH = 56;
const ORCH_NODE_HALF_HEIGHT = 56;
const ORCH_NODE_HALF = { width: ORCH_NODE_HALF_WIDTH, height: ORCH_NODE_HALF_HEIGHT };
const ORCH_EFFORT_PRESETS: ReadonlyArray<string> = ['low', 'medium', 'high'];

type OrchDrag =
  | {
      mode: 'node';
      pointerId: number;
      nodeId: string;
      startX: number;
      startY: number;
      origX: number;
      origY: number;
      moved: boolean;
    }
  | { mode: 'pan'; pointerId: number; startX: number; startY: number; origPanX: number; origPanY: number }
  | { mode: 'wire'; pointerId: number; sourceId: string };

function edgeKindLabel(kind: SwarmFlowEdgeKind): string {
  switch (kind) {
    case 'supervise':
      return tr('上级调度', 'Supervise');
    case 'handoff':
      return tr('顺序交接', 'Handoff');
    case 'review':
      return tr('审查把关', 'Review');
    case 'parallel':
      return tr('并行', 'Parallel');
  }
}

/** The topology graph, with a mode switch: live status, or the orchestrator on the very same canvas. */
function GraphTab({
  data,
  host,
  onOpenBoard,
  onSwitchModel,
  onChanged,
}: {
  data: SwarmSnapshot;
  host: SwarmHostConfig;
  onOpenBoard: (memberName: string) => void;
  onSwitchModel: (member: SwarmMember) => void;
  onChanged: () => void;
}) {
  const [mode, setMode] = useState<GraphMode>('live');
  return (
    <div className="swarm-graph-wrap">
      <div className="swarm-graph-head">
        <div className="swarm-seg" role="tablist" aria-label={tr('拓扑模式', 'Topology mode')}>
          <button type="button" role="tab" aria-selected={mode === 'live'} onClick={() => setMode('live')}>
            {tr('实时拓扑', 'Live')}
          </button>
          <button type="button" role="tab" aria-selected={mode === 'orchestrate'} onClick={() => setMode('orchestrate')}>
            {tr('编排模式', 'Orchestrate')}
          </button>
        </div>
      </div>
      {mode === 'live' ? (
        <LiveTopology data={data} onOpenBoard={onOpenBoard} onSwitchModel={onSwitchModel} />
      ) : (
        <OrchestrateTopology data={data} host={host} onChanged={onChanged} onSwitchModel={onSwitchModel} />
      )}
    </div>
  );
}

/**
 * Orchestrate mode, drawn on the same topology nodes: drag them, wire typed edges between their
 * ports, edit a node or an edge in the inspector, validate the DAG live, then preview the compiled
 * plan and dispatch it through `swarm.send`. Role / permission / workspace only shape the plan
 * that is dispatched; a running member's model or profile is switched through its own dialog.
 */
function OrchestrateTopology({
  data,
  host,
  onChanged,
  onSwitchModel,
}: {
  data: SwarmSnapshot;
  host: SwarmHostConfig;
  onChanged: () => void;
  onSwitchModel: (member: SwarmMember) => void;
}) {
  useLocale();
  const swarmId = data.swarm.id;
  const profilesRes = useAgentProfiles(false);
  const profiles = useMemo(() => profilesRes.data ?? [], [profilesRes.data]);
  const [state, dispatch] = useReducer(swarmFlowReducer, undefined, () =>
    createSwarmFlowState(
      loadSwarmFlowBlueprint(host.projectId, swarmId) ?? blueprintFromSwarmMembers(data.members),
    ),
  );
  const [wirePoint, setWirePoint] = useState<{ x: number; y: number } | null>(null);
  const [newEdgeKind, setNewEdgeKind] = useState<SwarmFlowEdgeKind>('handoff');
  const [templateId, setTemplateId] = useState<string>(SWARM_FLOW_TEMPLATES[0]!.id);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [sendError, setSendError] = useState<ApiError | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<OrchDrag | null>(null);
  const activeKeyRef = useRef(host.projectId + ':' + swarmId);
  const viewport = state.present.viewport;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  useEffect(() => {
    const key = host.projectId + ':' + swarmId;
    if (activeKeyRef.current === key) return;
    activeKeyRef.current = key;
    dispatch({
      type: 'load_blueprint',
      blueprint: loadSwarmFlowBlueprint(host.projectId, swarmId) ?? blueprintFromSwarmMembers(data.members),
      recordHistory: false,
    });
  }, [host.projectId, swarmId, data.members]);

  useEffect(() => {
    saveSwarmFlowBlueprint(host.projectId, swarmId, state.present);
  }, [host.projectId, swarmId, state.present]);

  // Ctrl / pinch zooms the canvas; a plain wheel keeps scrolling the pane.
  useEffect(() => {
    const node = canvasRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      dispatch({
        type: 'set_viewport',
        viewport: { zoom: clampFlowZoom(viewportRef.current.zoom + (event.deltaY < 0 ? 0.1 : -0.1)) },
      });
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, []);

  const liveByName = useMemo(() => {
    const map = new Map<string, SwarmMember>();
    for (const member of data.members) {
      if (member.member_state !== 'killed') map.set(member.name, member);
    }
    return map;
  }, [data.members]);

  const nodeById = useMemo(
    () => new Map(state.present.nodes.map((node) => [node.id, node])),
    [state.present.nodes],
  );

  const compiled = useMemo(
    () =>
      compileSwarmWorkflowPlan(state.present, {
        maxActiveWorkers: data.swarm.max_active_workers,
        coordinatorProvider: data.coordinator_profile?.provider ?? data.host_agent_profile?.provider ?? null,
        knownProfiles: profiles.map((profile) => ({ id: profile.id, name: profile.name, provider: profile.provider })),
        authorizedSlots: data.authorized_slots,
      }),
    [
      state.present,
      data.swarm.max_active_workers,
      data.coordinator_profile?.provider,
      data.host_agent_profile?.provider,
      profiles,
      data.authorized_slots,
    ],
  );

  const selectedNode = state.present.nodes.find((node) => node.id === state.selectedNodeId) ?? null;
  const selectedEdge = state.present.edges.find((edge) => edge.id === state.selectedEdgeId) ?? null;
  const wireSource = dragRef.current?.mode === 'wire' ? nodeById.get(dragRef.current.sourceId) ?? null : null;

  const toLayerPoint = (clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const current = viewportRef.current;
    return {
      x: (clientX - rect.left - current.panX) / current.zoom,
      y: (clientY - rect.top - current.panY) / current.zoom,
    };
  };

  const capturePointer = (pointerId: number) => {
    try {
      canvasRef.current?.setPointerCapture(pointerId);
    } catch {
      /* The pointer was already released. */
    }
  };

  const startNodeDrag = (event: PointerEvent<HTMLElement>, node: SwarmFlowNode) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    capturePointer(event.pointerId);
    dragRef.current = {
      mode: 'node',
      pointerId: event.pointerId,
      nodeId: node.id,
      startX: event.clientX,
      startY: event.clientY,
      origX: node.x,
      origY: node.y,
      moved: false,
    };
    dispatch({ type: 'select_node', id: node.id });
  };

  const startPan = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    capturePointer(event.pointerId);
    dragRef.current = {
      mode: 'pan',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origPanX: viewport.panX,
      origPanY: viewport.panY,
    };
  };

  const startWire = (event: PointerEvent<HTMLElement>, nodeId: string) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    capturePointer(event.pointerId);
    dragRef.current = { mode: 'wire', pointerId: event.pointerId, sourceId: nodeId };
    setWirePoint(toLayerPoint(event.clientX, event.clientY));
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.mode === 'node') {
      const zoom = viewportRef.current.zoom;
      const dx = (event.clientX - drag.startX) / zoom;
      const dy = (event.clientY - drag.startY) / zoom;
      if (!drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      if (!drag.moved) {
        drag.moved = true;
        dispatch({ type: 'push_checkpoint' });
      }
      dispatch({
        type: 'move_node',
        id: drag.nodeId,
        x: drag.origX + dx,
        y: drag.origY + dy,
        recordHistory: false,
      });
      return;
    }
    if (drag.mode === 'pan') {
      dispatch({
        type: 'set_viewport',
        viewport: {
          panX: drag.origPanX + (event.clientX - drag.startX),
          panY: drag.origPanY + (event.clientY - drag.startY),
        },
      });
      return;
    }
    setWirePoint(toLayerPoint(event.clientX, event.clientY));
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.mode !== 'wire') return;
    setWirePoint(null);
    const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-node-id]');
    const targetId = hit instanceof HTMLElement ? hit.dataset.nodeId : undefined;
    if (targetId && targetId !== drag.sourceId) {
      dispatch({ type: 'add_edge', sourceId: drag.sourceId, targetId, kind: newEdgeKind });
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      dispatch({ type: 'delete_selected' });
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      dispatch({ type: event.shiftKey ? 'redo' : 'undo' });
    }
  };

  const patchNode = (patch: Partial<SwarmFlowNode>) => {
    if (!selectedNode) return;
    dispatch({ type: 'update_node', id: selectedNode.id, patch });
  };

  const dispatchPlan = async () => {
    if (submitting) return;
    setSubmitting(true);
    setSendError(null);
    try {
      const authorized = new Set(data.authorized_slots.map((slot) => slot.agent_profile_id));
      const slots: SwarmSendSlot[] = [];
      for (const node of state.present.nodes) {
        if (node.role !== 'worker' || !node.profileId || authorized.has(node.profileId)) continue;
        const profile = profiles.find((candidate) => candidate.id === node.profileId);
        if (!profile) continue;
        authorized.add(profile.id);
        slots.push({
          agent_profile_id: profile.id,
          provider: profile.provider as SwarmSendSlot['provider'],
          node_id: profile.node_id,
          display_label: profile.name,
          ...(node.model ? { model: node.model } : {}),
          ...(node.reasoningEffort ? { reasoning_effort: node.reasoningEffort } : {}),
        });
      }
      await mutate(
        'swarm.send',
        buildSwarmWorkflowSendParams<SwarmSendSlot>({
          swarmId,
          text: compiled.dispatchPrompt,
          idempotencyKey: newId('swflow'),
          authorizedSlots: slots,
        }),
        tr('下发编排计划', 'Dispatch workflow plan'),
        { project_id: host.projectId },
      );
      toast(tr('已下发给主控', 'Dispatched to the coordinator'), 'ok');
      setPreviewOpen(false);
      onChanged();
    } catch (error) {
      setSendError(toApiError(error));
    } finally {
      setSubmitting(false);
    }
  };

  const selectedLive = selectedNode ? liveByName.get(selectedNode.name) ?? null : null;
  const nameValid = selectedNode
    ? isValidSwarmMemberName(selectedNode.name, selectedNode.role)
    : true;

  return (
    <div className="swarm-orch">
      <div className="swarm-orch-toolbar">
        <Select
          className="swarm-orch-select"
          value={templateId}
          aria-label={tr('编排模板', 'Template')}
          onChange={(event) => setTemplateId(event.currentTarget.value)}
        >
          {SWARM_FLOW_TEMPLATES.map((template) => (
            <option key={template.id} value={template.id}>
              {tr(template.titleZh, template.titleEn)}
            </option>
          ))}
        </Select>
        <Button small variant="quiet" onClick={() => dispatch({ type: 'apply_template', templateId })}>
          {tr('套用模板', 'Apply')}
        </Button>
        <Button small variant="quiet" icon="plus" onClick={() => dispatch({ type: 'add_node' })}>
          {tr('节点', 'Node')}
        </Button>
        <Button small variant="quiet" onClick={() => dispatch({ type: 'auto_layout' })}>
          {tr('自动布局', 'Auto layout')}
        </Button>
        <Button small variant="quiet" disabled={!state.past.length} onClick={() => dispatch({ type: 'undo' })}>
          {tr('撤销', 'Undo')}
        </Button>
        <Button small variant="quiet" disabled={!state.future.length} onClick={() => dispatch({ type: 'redo' })}>
          {tr('重做', 'Redo')}
        </Button>
        <span className="swarm-orch-zoom">
          <Button
            small
            variant="quiet"
            aria-label={tr('缩小', 'Zoom out')}
            onClick={() => dispatch({ type: 'set_viewport', viewport: { zoom: clampFlowZoom(viewport.zoom - 0.1) } })}
          >
            −
          </Button>
          <Button
            small
            variant="quiet"
            onClick={() => dispatch({ type: 'set_viewport', viewport: { zoom: 1, panX: 32, panY: 28 } })}
          >
            {Math.round(viewport.zoom * 100)}%
          </Button>
          <Button
            small
            variant="quiet"
            aria-label={tr('放大', 'Zoom in')}
            onClick={() => dispatch({ type: 'set_viewport', viewport: { zoom: clampFlowZoom(viewport.zoom + 0.1) } })}
          >
            +
          </Button>
        </span>
        <Select
          className="swarm-orch-select"
          value={newEdgeKind}
          aria-label={tr('新连线类型', 'New edge kind')}
          onChange={(event) => setNewEdgeKind(event.currentTarget.value as SwarmFlowEdgeKind)}
        >
          {SWARM_FLOW_EDGE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {edgeKindLabel(kind)}
            </option>
          ))}
        </Select>
        <Button small variant="primary" icon="send" onClick={() => setPreviewOpen(true)}>
          {tr('预览并下发', 'Preview & dispatch')}
        </Button>
      </div>

      <div
        className="swarm-graph swarm-orch-canvas"
        ref={canvasRef}
        tabIndex={0}
        role="application"
        aria-label={tr('编排画布', 'Orchestration canvas')}
        onPointerDown={startPan}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onKeyDown={onKeyDown}
      >
        <div
          className="swarm-orch-layer"
          style={{ transform: `translate(${viewport.panX}px, ${viewport.panY}px) scale(${viewport.zoom})` }}
        >
          <svg className="swarm-orch-edges">
            {state.present.edges.map((edge) => {
              const source = nodeById.get(edge.sourceId);
              const target = nodeById.get(edge.targetId);
              if (!source || !target) return null;
              const d = swarmFlowEdgePath(swarmFlowEdgeAnchors(source, target, ORCH_NODE_HALF));
              return (
                <g
                  key={edge.id}
                  className="swarm-orch-edge"
                  data-kind={edge.kind}
                  data-selected={state.selectedEdgeId === edge.id ? '1' : undefined}
                  role="button"
                  tabIndex={0}
                  aria-label={tr(
                    `${edgeKindLabel(edge.kind)}：@${source.name} → @${target.name}`,
                    `${edgeKindLabel(edge.kind)}: @${source.name} to @${target.name}`,
                  )}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => dispatch({ type: 'select_edge', id: edge.id })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      dispatch({ type: 'select_edge', id: edge.id });
                    }
                  }}
                >
                  <path className="swarm-orch-edge-hit" d={d} />
                  <path className="swarm-orch-edge-line" d={d} />
                </g>
              );
            })}
            {wirePoint && wireSource ? (
              <path
                className="swarm-orch-edge-line"
                data-draft="1"
                d={swarmFlowEdgePath({
                  sx: wireSource.x + ORCH_NODE_HALF_WIDTH,
                  sy: wireSource.y,
                  tx: wirePoint.x,
                  ty: wirePoint.y,
                  vertical: false,
                  flip: false,
                })}
              />
            ) : null}
          </svg>

          {state.present.nodes.map((node) => {
            const live = liveByName.get(node.name) ?? null;
            const calmStandby = live ? isCoordinatorCalmStandby(live, data) : false;
            return (
              <div
                key={node.id}
                className="swarm-orch-node"
                data-node-id={node.id}
                data-selected={state.selectedNodeId === node.id ? '1' : undefined}
                style={{ left: node.x, top: node.y }}
              >
                <button
                  type="button"
                  className="swarm-node"
                  onPointerDown={(event) => startNodeDrag(event, node)}
                  onClick={() => dispatch({ type: 'select_node', id: node.id })}
                >
                  {live ? (
                    <MemberFigure
                      member={live}
                      swarmStatus={data.swarm.status}
                      size={node.role === 'coordinator' ? 58 : 48}
                      calmStandby={calmStandby}
                    />
                  ) : (
                    <span className="swarm-orch-planned" aria-hidden="true">
                      {node.name.slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  <b>@{node.name}</b>
                  {live ? (
                    <StateLine member={live} calmStandby={calmStandby} />
                  ) : (
                    <span className="swarm-state" data-tone="idle">
                      <i aria-hidden="true" />
                      {tr('计划中', 'Planned')}
                    </span>
                  )}
                </button>
                <span className="swarm-orch-port" data-side="in" aria-hidden="true" />
                <span
                  className="swarm-orch-port"
                  data-side="out"
                  title={tr('拖出连线', 'Drag to connect')}
                  onPointerDown={(event) => startWire(event, node.id)}
                />
              </div>
            );
          })}
        </div>
      </div>

      <p className="swarm-orch-hint">
        {tr(
          '拖动节点调整位置，拖空白处平移，Ctrl + 滚轮缩放；从节点右侧圆点拖到另一个节点建立连线。Delete 删除，Ctrl+Z 撤销。',
          'Drag nodes to move, drag empty space to pan, Ctrl + wheel to zoom; drag from a node’s right port onto another node to connect. Delete removes, Ctrl+Z undoes.',
        )}
      </p>

      {compiled.validation.errors.length || compiled.validation.warnings.length ? (
        <div className="swarm-orch-issues">
          {compiled.validation.errors.slice(0, 3).map((issue, index) => (
            <p key={'e' + index} data-tone="error">
              {tr(issue.messageZh, issue.messageEn)}
            </p>
          ))}
          {compiled.validation.warnings.slice(0, 3).map((issue, index) => (
            <p key={'w' + index} data-tone="warn">
              {tr(issue.messageZh, issue.messageEn)}
            </p>
          ))}
        </div>
      ) : null}

      {selectedNode ? (
        <div className="swarm-orch-inspector">
          <div className="swarm-orch-inspector-head">
            <b>@{selectedNode.name}</b>
            <span className="swarm-orch-role">
              {selectedNode.role === 'coordinator' ? tr('主控', 'Coordinator') : tr('Worker', 'Worker')}
            </span>
            {selectedLive ? (
              <Button small variant="quiet" onClick={() => onSwitchModel(selectedLive)}>
                {tr('切换模型 / 档案', 'Switch model / profile')}
              </Button>
            ) : null}
            {selectedNode.role !== 'coordinator' ? (
              <Button small variant="quiet" icon="trash" onClick={() => dispatch({ type: 'delete_selected' })}>
                {tr('删除', 'Delete')}
              </Button>
            ) : null}
          </div>
          <div className="swarm-orch-fields">
            <Field
              label={tr('成员名', 'Member name')}
              error={nameValid ? undefined : tr('名称需为小写字母、数字、- 或 _，且不能与主控重名。', 'Use lowercase letters, digits, - or _, and never the coordinator name.')}
            >
              <input
                className="input mono"
                value={selectedNode.name}
                maxLength={24}
                disabled={selectedNode.role === 'coordinator'}
                aria-invalid={!nameValid}
                onChange={(event) => patchNode({ name: event.currentTarget.value })}
              />
            </Field>
            <Field label={tr('Agent 档案', 'Agent profile')}>
              <Select
                value={selectedNode.profileId ?? ''}
                onChange={(event) => {
                  const profile = profiles.find((candidate) => candidate.id === event.currentTarget.value);
                  patchNode(
                    profile
                      ? { profileId: profile.id, provider: profile.provider, model: profile.model ?? null }
                      : { profileId: null, provider: null, model: null },
                  );
                }}
              >
                <option value="">{tr('跟随主控档案', 'Follow the coordinator')}</option>
                {profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name} · {providerLabel(profile.provider)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={tr('模型', 'Model')} hint={tr('留空跟随档案默认。', 'Blank follows the profile default.')}>
              <input
                className="input mono"
                value={selectedNode.model ?? ''}
                maxLength={200}
                onChange={(event) => patchNode({ model: event.currentTarget.value.trim() || null })}
              />
            </Field>
            <Field label={tr('推理强度', 'Reasoning effort')} group>
              <div className="swarm-effort-pills">
                <button
                  type="button"
                  className="swarm-effort-pill"
                  aria-pressed={!selectedNode.reasoningEffort}
                  onClick={() => patchNode({ reasoningEffort: null })}
                >
                  {tr('默认', 'Default')}
                </button>
                {ORCH_EFFORT_PRESETS.map((effort) => (
                  <button
                    key={effort}
                    type="button"
                    className="swarm-effort-pill"
                    aria-pressed={selectedNode.reasoningEffort === effort}
                    onClick={() => patchNode({ reasoningEffort: effort })}
                  >
                    {effort}
                  </button>
                ))}
              </div>
            </Field>
            <Field label={tr('权限', 'Permission')} group>
              <div className="swarm-effort-pills">
                <button
                  type="button"
                  className="swarm-effort-pill"
                  aria-pressed={selectedNode.permission === 'workspace_full'}
                  onClick={() => patchNode({ permission: 'workspace_full' })}
                >
                  {tr('可写', 'Can write')}
                </button>
                <button
                  type="button"
                  className="swarm-effort-pill"
                  aria-pressed={selectedNode.permission === 'read_only'}
                  onClick={() => patchNode({ permission: 'read_only' })}
                >
                  {tr('只读', 'Read-only')}
                </button>
              </div>
            </Field>
            <Field label={tr('工作区', 'Workspace')} group>
              <div className="swarm-effort-pills">
                <button
                  type="button"
                  className="swarm-effort-pill"
                  aria-pressed={selectedNode.workspace === 'inherit'}
                  onClick={() => patchNode({ workspace: 'inherit' })}
                >
                  {tr('共用', 'Shared')}
                </button>
                <button
                  type="button"
                  className="swarm-effort-pill"
                  aria-pressed={selectedNode.workspace === 'worktree'}
                  onClick={() => patchNode({ workspace: 'worktree' })}
                >
                  {tr('独立工作树', 'Own worktree')}
                </button>
                <button
                  type="button"
                  className="swarm-effort-pill"
                  aria-pressed={selectedNode.workspace === 'target_checkout'}
                  onClick={() => patchNode({ workspace: 'target_checkout' })}
                >
                  {tr('指定工作区', 'Target checkout')}
                </button>
              </div>
            </Field>
            <Field label={tr('任务说明', 'Task brief')}>
              <textarea
                value={selectedNode.responsibility}
                maxLength={2000}
                onChange={(event) => patchNode({ responsibility: event.currentTarget.value })}
              />
            </Field>
            <Field label={tr('负责路径', 'Owned paths')} hint={tr('多个路径用逗号分隔。', 'Separate paths with commas.')}>
              <input
                className="input mono"
                value={selectedNode.ownedPaths.join(', ')}
                onChange={(event) =>
                  patchNode({
                    ownedPaths: event.currentTarget.value
                      .split(',')
                      .map((path) => path.trim())
                      .filter(Boolean),
                  })
                }
              />
            </Field>
          </div>
          <p className="swarm-orch-note">
            {tr(
              '权限、工作区与任务说明只决定下发的编排计划；已在运行的成员请用「切换模型 / 档案」立即生效。',
              'Permission, workspace and brief shape the dispatched plan only; use “Switch model / profile” to change a running member now.',
            )}
          </p>
        </div>
      ) : null}

      {selectedEdge ? (
        <div className="swarm-orch-inspector">
          <div className="swarm-orch-inspector-head">
            <b>{edgeKindLabel(selectedEdge.kind)}</b>
            <Button small variant="quiet" icon="trash" onClick={() => dispatch({ type: 'delete_selected' })}>
              {tr('删除连线', 'Delete edge')}
            </Button>
          </div>
          <div className="swarm-orch-fields">
            <Field label={tr('连线类型', 'Edge kind')}>
              <Select
                value={selectedEdge.kind}
                onChange={(event) =>
                  dispatch({
                    type: 'update_edge',
                    id: selectedEdge.id,
                    kind: event.currentTarget.value as SwarmFlowEdgeKind,
                    label: selectedEdge.label,
                  })
                }
              >
                {SWARM_FLOW_EDGE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {edgeKindLabel(kind)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={tr('备注', 'Note')}>
              <input
                className="input"
                value={selectedEdge.label ?? ''}
                maxLength={120}
                onChange={(event) =>
                  dispatch({
                    type: 'update_edge',
                    id: selectedEdge.id,
                    kind: selectedEdge.kind,
                    label: event.currentTarget.value,
                  })
                }
              />
            </Field>
          </div>
        </div>
      ) : null}

      {previewOpen ? (
        <Dialog
          open
          wide
          onClose={() => !submitting && setPreviewOpen(false)}
          title={tr('确认编排计划并下发', 'Confirm plan & dispatch')}
          description={tr(
            '计划不会自动越权起跑：先核对 DAG 校验与跨厂商槽位提示，再下发给主控。',
            'Nothing runs before you confirm: review DAG validation and cross-vendor slot notices, then dispatch.',
          )}
          footer={
            <>
              <Button variant="quiet" disabled={submitting} onClick={() => setPreviewOpen(false)}>
                {tr('返回画布修改', 'Back to canvas')}
              </Button>
              <Button
                variant="primary"
                busy={submitting}
                disabled={!compiled.valid || submitting}
                onClick={() => void dispatchPlan()}
              >
                {tr('确认下发给主控', 'Confirm & dispatch')}
              </Button>
            </>
          }
        >
          <div className="swarm-orch-preview">
            <ErrorNote error={sendError} onDismiss={() => setSendError(null)} />
            <div className="swarm-orch-preview-pills">
              <span className="swarm-hud-chip">
                {tr(
                  `Worker ${compiled.validation.workerCount}/${compiled.validation.maxActiveWorkers}`,
                  `Workers ${compiled.validation.workerCount}/${compiled.validation.maxActiveWorkers}`,
                )}
              </span>
              <span className="swarm-hud-chip">
                {tr(`连线 ${state.present.edges.length}`, `Edges ${state.present.edges.length}`)}
              </span>
              <span className="swarm-hud-chip" data-valid={compiled.valid ? '1' : '0'}>
                {compiled.valid ? tr('DAG 校验通过', 'DAG valid') : tr('存在阻断错误', 'Validation blocked')}
              </span>
            </div>
            {compiled.validation.errors.length ? (
              <div className="swarm-orch-issues">
                {compiled.validation.errors.map((issue, index) => (
                  <p key={'pe' + index} data-tone="error">
                    {tr(issue.messageZh, issue.messageEn)}
                  </p>
                ))}
              </div>
            ) : null}
            {compiled.validation.warnings.length ? (
              <div className="swarm-orch-issues">
                {compiled.validation.warnings.map((issue, index) => (
                  <p key={'pw' + index} data-tone="warn">
                    {tr(issue.messageZh, issue.messageEn)}
                  </p>
                ))}
              </div>
            ) : null}
            <pre className="swarm-orch-plan">{compiled.dispatchPrompt}</pre>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

function SchedulesSection({
  data,
  scope,
  onChanged,
}: {
  data: SwarmSnapshot;
  scope: { project_id: string };
  onChanged: () => void;
}) {
  const action = useAction();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const schedules = useMemo(() => sortSwarmSchedules(parseSwarmSchedules(data.schedules)), [data.schedules]);
  const liveCount = schedules.filter((view) => view.status === 'active' || view.status === 'paused').length;
  const swarmOpen = isSwarmOpen(data.swarm);
  const targets = useMemo(() => scheduleTargetOptions(data.members), [data.members]);
  const [sectionOpen, setSectionOpen] = useState(() => liveCount > 0);
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [draft, setDraft] = useState<SwarmScheduleDraft>(() => emptySwarmScheduleDraft());
  const issues = useMemo(() => validateSwarmScheduleDraft(draft), [draft]);
  const issueOf = (field: SwarmScheduleDraftField) =>
    issues.find((issue) => issue.field === field)?.message;

  // A countdown is only worth showing if it counts down: tick every second while one is armed.
  useEffect(() => {
    if (!liveCount) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [liveCount]);

  // Open once when the first wake-up appears; after that the reader's own fold choice stands.
  const hadLive = useRef(liveCount > 0);
  useEffect(() => {
    if (liveCount > 0 && !hadLive.current) setSectionOpen(true);
    hadLive.current = liveCount > 0;
  }, [liveCount]);

  if (!schedules.length && !swarmOpen) return null;

  const secondsMin = draft.trigger === 'interval' ? SCHEDULE_INTERVAL_MIN_SECONDS : SCHEDULE_DELAY_MIN_SECONDS;
  const secondsMax = draft.trigger === 'interval' ? SCHEDULE_INTERVAL_MAX_SECONDS : SCHEDULE_DELAY_MAX_SECONDS;

  return (
    <details
      className="swarm-schedules"
      open={sectionOpen}
      onToggle={(event) => setSectionOpen(event.currentTarget.open)}
    >
      <summary>
        <span>{tr('定时唤醒任务', 'Scheduled tasks')}</span>
        <small>{schedules.length}</small>
        {swarmOpen ? (
          <button
            type="button"
            className="swarm-schedules-add"
            onClick={(event) => {
              // A button inside <summary> must open the creator, not fold the section it sits in.
              event.preventDefault();
              event.stopPropagation();
              setSectionOpen(true);
              setCreatorOpen(true);
            }}
          >
            <Icon name="plus" size={12} />
            {tr('新建定时唤醒', 'New wake-up')}
          </button>
        ) : null}
      </summary>
      {schedules.length ? (
        <div className="swarm-schedules-list">
          {schedules.map((view) => {
            const next = scheduleNextRunView(view, nowMs);
            const countdown = scheduleCountdownText(view, nowMs);
            return (
              <div key={view.id} className="swarm-schedule" data-status={view.status}>
                <div className="swarm-schedule-main">
                  <div className="swarm-schedule-head">
                    <b>{view.name || scheduleTriggerText(view)}</b>
                    <span className="swarm-schedule-badge" data-kind="trigger">
                      {scheduleTriggerBadgeText(view)}
                    </span>
                    <span className="swarm-schedule-badge" data-status={view.status}>
                      {scheduleStatusText(view)}
                    </span>
                  </div>
                  <div className="swarm-schedule-meta">
                    <span className="swarm-schedule-target">@{view.targetName}</span>
                    <span>{scheduleTriggerText(view)}</span>
                    <span>{scheduleRunsText(view)}</span>
                  </div>
                  <p>{view.prompt}</p>
                </div>
                <div className="swarm-schedule-side">
                  {countdown ? (
                    <span
                      className="swarm-schedule-countdown"
                      data-overdue={next.overdue ? 'true' : undefined}
                      title={next.absolute ?? undefined}
                    >
                      {countdown}
                    </span>
                  ) : null}
                  {scheduleCanCancel(view) ? (
                    <Button small variant="quiet" disabled={!!action.busy} onClick={() => {
                      const method = view.status === 'paused' ? 'swarm.schedule.resume' : 'swarm.schedule.pause';
                      void action.run(method, () => mutate(method, buildScheduleCancelParams({
                        swarmId: data.swarm.id, scheduleId: view.id, idempotencyKey: newId('swsch'),
                      }), tr('更新定时唤醒', 'Update schedule'), scope), tr('已更新', 'Updated')).then(onChanged);
                    }}>
                      {view.status === 'paused' ? tr('恢复', 'Resume') : tr('暂停', 'Pause')}
                    </Button>
                  ) : null}
                  {scheduleCanCancel(view) ? (
                    <Button
                      small
                      variant="quiet"
                      busy={action.busy === 'cancel-schedule:' + view.id}
                      disabled={!!action.busy}
                      onClick={() =>
                        void action
                          .run(
                            'cancel-schedule:' + view.id,
                            () =>
                              mutate(
                                'swarm.schedule.cancel',
                                buildScheduleCancelParams({
                                  swarmId: data.swarm.id,
                                  scheduleId: view.id,
                                  idempotencyKey: newId('swsch'),
                                }),
                                tr('取消定时唤醒', 'Cancel scheduled wake-up'),
                                scope,
                              ),
                            tr('已取消', 'Cancelled'),
                          )
                          .then(onChanged)
                      }
                    >
                      {tr('取消', 'Cancel')}
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
      {creatorOpen && swarmOpen ? (
        <div className="swarm-schedule-creator">
          <div className="swarm-schedule-creator-row">
            <Field label={tr('触发方式', 'Trigger')}>
              <Select
                value={draft.trigger}
                onChange={(event) => {
                  const value = event.currentTarget.value as SwarmScheduleDraftTrigger;
                  setDraft((previous) => ({ ...previous, trigger: value }));
                }}
              >
                <option value="delay">{tr('倒计时（单次）', 'Countdown (once)')}</option>
                <option value="interval">{tr('周期（重复）', 'Interval (repeat)')}</option>
                <option value="cron">Cron</option>
              </Select>
            </Field>
            {draft.trigger === 'cron' ? (
              <Field
                label={tr('cron 表达式', 'Cron expression')}
                error={issueOf('cron')}
                hint={tr('5 段：分 时 日 月 周', '5 fields: minute hour day month weekday')}
              >
                <input
                  className="input mono"
                  value={draft.cron}
                  maxLength={100}
                  onChange={(event) => {
                    // React nulls `currentTarget` before the updater runs, so read the value first.
                    const value = event.currentTarget.value;
                    setDraft((previous) => ({ ...previous, cron: value }));
                  }}
                />
              </Field>
            ) : (
              <Field label={tr('秒数', 'Seconds')} error={issueOf('seconds')} hint={formatDurationSeconds(draft.seconds)}>
                <input
                  className="input mono"
                  type="number"
                  min={secondsMin}
                  max={secondsMax}
                  value={draft.seconds}
                  onChange={(event) => {
                    const value = Number(event.currentTarget.value);
                    setDraft((previous) => ({ ...previous, seconds: value }));
                  }}
                />
              </Field>
            )}
          </div>
          <div className="swarm-schedule-creator-row">
            <Field label={tr('唤醒目标', 'Target')}>
              <Select
                value={draft.targetName}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setDraft((previous) => ({ ...previous, targetName: value }));
                }}
              >
                {targets.map((option) => (
                  <option key={option.name} value={option.name}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
            {draft.trigger === 'delay' ? (
              <Field label={tr('提前收到消息取消', 'Cancel on earlier message')}>
                <Select value={draft.cancelOnMessage ?? 'never'} onChange={event => {
                  const cancelOnMessage = event.currentTarget.value;
                  setDraft(previous => ({ ...previous, cancelOnMessage }));
                }}>
                  <option value="never">{tr('从不', 'Never')}</option>
                  <option value="any">{tr('任意消息', 'Any message')}</option>
                  {targets.map(t => <option key={t.name} value={t.name}>{t.label}</option>)}
                </Select>
              </Field>
            ) : <>
            <label><input type="checkbox" checked={!!draft.exactTiming} onChange={event => {
              const exactTiming = event.currentTarget.checked;
              setDraft(previous => ({ ...previous, exactTiming }));
            }} /> {tr('精确定时', 'Exact timing')}</label>
            <label><input type="checkbox" checked={!!draft.daemon} onChange={event => {
              const daemon = event.currentTarget.checked;
              setDraft(previous => ({ ...previous, daemon }));
            }} /> {tr('跨回合持久常驻', 'Persistent across turns')}</label>
            <Field
              label={tr('最多运行次数（可选）', 'Max runs (optional)')}
              error={issueOf('maxRuns')}
              hint={tr('留空使用后端默认值', 'Blank keeps the backend default')}
            >
              <input
                className="input mono"
                type="number"
                min={1}
                max={SCHEDULE_MAX_RUNS}
                value={draft.maxRuns ?? ''}
                onChange={(event) => {
                  const raw = event.currentTarget.value.trim();
                  setDraft((previous) => ({ ...previous, maxRuns: raw ? Number(raw) : null }));
                }}
              />
            </Field>
            </>}
          </div>
          <Field label={tr('名称（可选）', 'Name (optional)')} error={issueOf('name')}>
            <input
              className="input"
              maxLength={SCHEDULE_NAME_MAX_CHARS}
              value={draft.name}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setDraft((previous) => ({ ...previous, name: value }));
              }}
            />
          </Field>
          <Field label={tr('唤醒提示词', 'Wake-up prompt')} error={issueOf('prompt')}>
            <textarea
              rows={3}
              maxLength={SCHEDULE_PROMPT_MAX_CHARS}
              placeholder={tr('到点后交给成员执行的内容…', 'What the member should do when it fires…')}
              value={draft.prompt}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setDraft((previous) => ({ ...previous, prompt: value }));
              }}
            />
          </Field>
          <div className="swarm-schedule-creator-actions">
            <Button
              small
              variant="primary"
              busy={action.busy === 'create-schedule'}
              disabled={!!action.busy || issues.length > 0}
              onClick={() =>
                void action
                  .run(
                    'create-schedule',
                    () =>
                      mutate(
                        'swarm.schedule.create',
                        buildScheduleCreateParams({
                          swarmId: data.swarm.id,
                          draft,
                          idempotencyKey: newId('swsch'),
                        }),
                        tr('新建定时唤醒', 'Create scheduled wake-up'),
                        scope,
                      ),
                    tr('定时唤醒已创建', 'Schedule created'),
                  )
                  .then((result) => {
                    if (!result) return;
                    setCreatorOpen(false);
                    setDraft(emptySwarmScheduleDraft(draft.targetName));
                    onChanged();
                  })
              }
            >
              {tr('创建', 'Create')}
            </Button>
            <Button small variant="quiet" onClick={() => setCreatorOpen(false)}>
              {tr('收起', 'Close')}
            </Button>
          </div>
        </div>
      ) : null}
      <ErrorNote error={action.error} onRetry={onChanged} />
    </details>
  );
}
