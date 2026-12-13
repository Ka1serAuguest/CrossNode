import { t as tr } from './lib-i18n.ts';
import { codexTransportNotice } from './lib-codex-transport.ts';
import { liveLabels } from './lib-chat-i18n.ts';
import type { Tone } from './lib-labels.ts';
import { bytes } from './lib-format.ts';
import { queueShortLabel } from './lib-connections.ts';

/** `short` is the narrow status-strip copy; `label` stays the complete wording for timelines and badges. */
export type ActivityView = { phase: string; label: string; short?: string; pending: string; tone: Tone; detail?: string; stage?:string; started_at?:string; elapsed_ms?:number; transport?: 'https' | 'retry'; noticeExpiresAt?: number };
export type StartupEvent={sequence:number;session_id:string;kind:string;payload:unknown;created_at:string};
type Turn = {
  status: string;
  timing?: { cleanup_pending?: boolean; response_status?: string | null; response_completed_at?: string | null };
  session?: { id?:string; runtime?: unknown; scheduling?: { state: string; reason?: string | null } | null } | null;
};
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
// Pending text is followed by the chat's animated dots; labels also serve nonanimated badges.
const phases: Record<string, [string, string, Tone]> = liveLabels(() => ({
  starting: [tr("准备中", "Preparing"), tr("准备中", "Preparing"), 'active'],
  queued: [tr("等待调度", "Waiting for scheduling"), tr("等待调度", "Waiting for scheduling"), 'wait'],
  connecting_node: [tr("准备 SSH 连接", "Preparing SSH connection"), tr("准备 SSH 连接", "Preparing SSH connection"), 'active'],
  preparing_runtime: [tr("准备运行环境", "Preparing runtime"), tr("准备运行环境", "Preparing runtime"), 'active'],
  validating_message: [tr('检查消息','Checking message'),tr('检查消息','Checking message'),'active'],
  configuring_permissions: [tr('应用 Agent 权限','Applying agent permissions'),tr('应用 Agent 权限','Applying agent permissions'),'active'],
  preparing_bridge: [tr("连接 MCP 工具", "Connecting MCP tools"), tr("连接 MCP 工具", "Connecting MCP tools"), 'active'],
  forking_session: [tr('准备会话分支', 'Preparing conversation branch'), tr('准备会话分支', 'Preparing conversation branch'), 'active'],
  starting_cli: [tr("启动 Agent", "Starting agent"), tr("启动 Agent", "Starting agent"), 'active'],
  initializing_agent: [tr("初始化 Agent", "Initializing agent"), tr("初始化 Agent", "Initializing agent"), 'active'],
  restoring_session: [tr("恢复会话", "Restore conversation"), tr("恢复会话", "Restore conversation"), 'active'],
  submitting_message: [tr("发送消息", "Send message"), tr("发送消息", "Send message"), 'active'],
  reusing_runtime: [tr("复用已有进程", "Reusing process"), tr("复用已有进程", "Reusing process"), 'active'],
  compacting_context: [tr('压缩上下文','Compacting context'),tr('正在压缩上下文','Compacting context'),'active'],
  recovering_compact: [tr('恢复压缩连接','Reconnecting to compact job'),tr('云端压缩继续，正在恢复连接','Cloud compact continues; reconnecting'),'wait'],
  recovering_runtime: [tr('正在重连云端','Reconnecting to server'),tr('连接中断，正在接回原任务','Connection lost; reattaching to the original task'),'wait'],
  syncing_runtime: [tr('正在补齐云端输出','Catching up on server output'),tr('正在补齐云端输出','Catching up on server output'),'active'],
  transferring_images: [tr('正在回传图片','Transferring images'),tr('正在回传图片','Transferring images'),'active'],
  waiting_model: [tr("等待模型", "Waiting for model"), tr("等下一步回复", "Waiting for the next reply"), 'wait'],
  thinking: [tr("思考中", "Thinking"), tr("理一理思路", "Thinking it through"), 'active'],
  responding: [tr("正在回答", "Responding"), tr("把答案整理好", "Putting the answer together"), 'active'],
  reading: [tr("读取文件", "Reading files"), tr("翻翻项目文件", "Looking through project files"), 'active'],
  searching: [tr("查找内容", "Searching"), tr("找找线索", "Looking for clues"), 'active'],
  editing: [tr("修改代码", "Editing code"), tr("动手改代码", "Making changes"), 'active'],
  running_command: [tr("执行命令", "Running command"), tr("命令执行中", "Command running"), 'active'],
  testing: [tr("运行测试", "Running tests"), tr("跑一遍测试", "Giving it a test run"), 'active'],
  building: [tr("构建中", "Building"), tr("正在打包构建", "Putting the build together"), 'active'],
  browsing: [tr("查看网页", "Browsing"), tr("看看页面", "Checking the page"), 'active'],
  waiting_approval: [tr("核对执行权限", "Checking execution permissions"), tr("正在核对操作权限", "Checking operation permissions"), 'active'],
  waiting_input: [tr('等待你的回答', 'Waiting for your answer'), tr('等待你的回答', 'Waiting for your answer'), 'wait'],
  cancelling: [tr("正在停止", "Stopping"), tr("正在停止", "Stopping"), 'wait'],
  finishing: [tr("收尾中", "Finishing up"), tr("正在收尾", "Finishing up"), 'wait'],
}));
// Status-strip copy must fit beside a running clock: at most 7 Han characters or 16 Latin characters.
// Phases absent here already fit and use their label.
const shortPhases: Record<string, string> = liveLabels(() => ({
  queued: tr('等待调度', 'Queued'),
  connecting_node: tr('准备 SSH 连接', 'Connecting SSH'),
  preparing_runtime: tr('准备运行环境', 'Preparing env'),
  validating_message: tr('检查消息', 'Checking input'),
  configuring_permissions: tr('应用 Agent 权限', 'Applying perms'),
  preparing_bridge: tr('连接 MCP 工具', 'Connecting MCP'),
  forking_session: tr('准备会话分支', 'Branching chat'),
  initializing_agent: tr('初始化 Agent', 'Initializing'),
  restoring_session: tr('恢复会话', 'Restoring chat'),
  submitting_message: tr('发送消息', 'Sending'),
  reusing_runtime: tr('复用已有进程', 'Reusing worker'),
  compacting_context: tr('压缩上下文', 'Compacting'),
  recovering_compact: tr('恢复压缩连接', 'Reattaching'),
  recovering_runtime: tr('重连云端', 'Reconnecting'),
  syncing_runtime: tr('补齐输出', 'Catching up'),
  transferring_images: tr('回传图片', 'Sending images'),
  waiting_model: tr('等待模型', 'Awaiting model'),
  waiting_approval: tr('核对执行权限', 'Checking perms'),
  waiting_input: tr('等待你的回答', 'Waiting on you'),
}));
/** Present only when the strip wording actually differs from the label. */
const shortPhase = (phase: string, label: string) =>
  shortPhases[phase] && shortPhases[phase] !== label ? {short: shortPhases[phase]} : {};
/** Strip-width byte counts: 512K, 1.2M, 123M, 1.5G. */
const compactBytes = (value: number) => value < 1024 ? `${value}B`
  : value < 1048576 ? `${Math.round(value / 1024)}K`
  : value < 10485760 ? `${(value / 1048576).toFixed(1)}M`
  : value < 1073741824 ? `${Math.round(value / 1048576)}M` : `${(value / 1073741824).toFixed(1)}G`;

/** Only backend-recorded phases are displayed. Unknown values retain the old-server fallback. */
export function recordedActivity(value: unknown): ActivityView | null {
  const activity = record(value);
  if (typeof activity.phase !== 'string' || !phases[activity.phase]) return null;
  const [label, pending, tone] = phases[activity.phase];
  if (activity.phase === 'transferring_images') {
    const waiting = activity.transfer_state === 'waiting_connection';
    const document = activity.tool === 'documents_read';
    const base = document
      ? waiting ? tr('等待文档内容传输恢复', 'Waiting to resume document content transfer') : tr('正在传输文档内容', 'Transferring document content')
      : waiting ? tr('等待图片传输恢复', 'Waiting to resume image transfer') : label;
    const received = activity.received_bytes, total = activity.total_bytes;
    const validBytes = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    const progress = validBytes(received) && (total === undefined || validBytes(total) && total >= received)
      ? `${bytes(received)}${total === undefined ? '' : ` / ${bytes(total)}`}` : undefined;
    const text = base + (progress ? ` · ${tr('已接收', 'Received')} ${progress}` : '');
    const amount = !progress || !validBytes(received) ? undefined
      : validBytes(total) && total > 0 ? `${Math.floor(received / total * 100)}%` : compactBytes(received);
    const short = waiting ? tr('等待传输恢复', 'Transfer paused')
      : document ? amount ? tr('传输文档 {0}', 'Doc {0}', {0: amount}) : tr('传输文档', 'Sending doc')
      : amount ? tr('回传图片 {0}', 'Images {0}', {0: amount}) : tr('回传图片', 'Sending images');
    return { phase: activity.phase, label: text, short, pending: text, tone: waiting ? 'wait' : 'active',
      ...(progress ? {detail: `${tr('云端已接收', 'Received by the server')} ${progress}`} : {}) };
  }
  if (activity.phase === 'reading' && activity.tool === 'documents_read')
    return { phase: activity.phase, label: tr('读取文档', 'Read document'), short: tr('读取文档', 'Reading doc'), pending: tr('读取文档', 'Read document'), tone };
  if (activity.phase === 'reading' && ['images_read', 'video_frames', 'media_read'].includes(String(activity.tool))) {
    const mediaLabel =
      activity.tool === 'images_read'
        ? tr('查看图片', 'View images')
        : activity.tool === 'media_read'
          ? tr('读取媒体', 'Read media')
          : tr('提取视频帧', 'Extract video frames');
    const short =
      activity.tool === 'images_read'
        ? tr('查看图片', 'Viewing images')
        : activity.tool === 'media_read'
          ? tr('读取媒体', 'Reading media')
          : tr('提取视频帧', 'Reading frames');
    return { phase: activity.phase, label: mediaLabel, short, pending: mediaLabel, tone };
  }
  return { phase: activity.phase, label, ...shortPhase(activity.phase, label), pending, tone,
    ...(activity.phase === 'forking_session' ? {detail: tr('正在会话运行主机上整理历史并建立分支，原会话历史保留。', 'Preparing a branch from the history on the session host. The original conversation history is preserved.')} : {}),
    ...(isStartupActivity(activity.phase)&&validTimestamp(activity.updated_at)?{started_at:activity.updated_at as string}:{}) };
}
const validTimestamp=(value:unknown)=>typeof value==='string'&&Number.isFinite(Date.parse(value));

/** Only session-scoped backend preparation/activity events can refine a coarse startup label. */
export function preparationActivity(base:ActivityView,sessionId:string|undefined,events:readonly StartupEvent[]):ActivityView{
  if(base.phase!=='preparing_runtime'||!sessionId)return base;
  const labels:Record<string,string>={
    checking_previous_runtime:tr('核对上次运行状态','Checking previous runtime state'),
    previous_runtime_checked:tr('上次运行状态已核对','Previous runtime state checked'),
    replacing_runtime:tr('关闭上一运行进程','Closing previous runtime process'),
    previous_runtime_stopped:tr('上一运行进程已关闭','Previous runtime process stopped'),
    checking_execution_environment:tr('检查执行用户和目录','Checking execution user and directory'),
    checking_components:tr('检查并准备组件','Checking and preparing components'),
    uploading_components:tr('正在更新云端组件','Updating server components'),
    verifying_components:tr('正在校验云端组件','Verifying server components'),
    components_reused:tr('组件已复用','Components reused'),
    components_uploaded:tr('云端组件更新完成','Server components updated'),
    preparing_remote_runtime:tr('准备远端连接与运行目录','Preparing remote connections and runtime directory'),
    starting_worker:tr('启动运行进程','Starting runtime process'),
    waiting_worker_ready:tr('等待运行进程就绪','Waiting for runtime process'),
    worker_ready:tr('运行进程已就绪','Runtime process ready'),
    preparing_turn_files:tr('准备本轮配置与授权','Preparing turn configuration and authorization'),
    turn_files_ready:tr('本轮配置与授权已就绪','Turn configuration and authorization ready'),
  };
  const shortLabels:Record<string,string>={
    checking_previous_runtime:tr('核对上次运行','Checking worker'),
    previous_runtime_checked:tr('上次运行已核对','Worker checked'),
    replacing_runtime:tr('关闭旧进程','Closing worker'),
    previous_runtime_stopped:tr('旧进程已关闭','Worker closed'),
    checking_execution_environment:tr('检查执行环境','Checking env'),
    checking_components:tr('准备组件','Checking bundle'),
    uploading_components:tr('更新组件','Uploading bundle'),
    verifying_components:tr('校验组件','Verifying bundle'),
    components_reused:tr('组件已复用','Bundle reused'),
    components_uploaded:tr('组件已更新','Bundle updated'),
    preparing_remote_runtime:tr('准备远端环境','Remote setup'),
    starting_worker:tr('启动进程','Starting worker'),
    waiting_worker_ready:tr('等待进程就绪','Awaiting worker'),
    worker_ready:tr('进程已就绪','Worker ready'),
    preparing_turn_files:tr('准备本轮配置','Loading config'),
    turn_files_ready:tr('本轮配置就绪','Config ready'),
  };
  // Parallel completion facts belong in timing details. They cannot replace the
  // current main stage with a completed child task while other work still waits.
  const event=events.filter(item=>item.session_id===sessionId&&item.kind==='session.preparation'&&
    typeof record(item.payload).stage==='string'&&labels[String(record(item.payload).stage)]&&validTimestamp(item.created_at))
    .sort((a,b)=>b.sequence-a.sequence)[0];
  if(!event)return base;
  const payload=record(event.payload),stage=String(payload.stage);
  const completed=['previous_runtime_checked','previous_runtime_stopped','components_reused','components_uploaded','worker_ready','turn_files_ready'].includes(stage);
  const elapsed=typeof payload.elapsed_ms==='number'&&Number.isFinite(payload.elapsed_ms)&&payload.elapsed_ms>=0?payload.elapsed_ms:undefined;
  const progressStage = stage === 'uploading_components' || stage === 'verifying_components';
  const total = payload.total_bytes, transferred = payload.transferred_bytes;
  const validBytes = typeof total === 'number' && Number.isSafeInteger(total) && total > 0 &&
    typeof transferred === 'number' && Number.isSafeInteger(transferred) && transferred >= 0 && transferred <= total;
  const label = labels[stage] + (stage === 'uploading_components' && validBytes
    ? ` · ${Math.floor(transferred / total * 100)}%` : '');
  const bytes = (value:number) => value < 1048576 ? `${(value / 1024).toFixed(0)} KB` : `${(value / 1048576).toFixed(1)} MB`;
  const short = stage === 'uploading_components' && validBytes
    ? tr('更新组件 {0}%', 'Bundle {0}%', {0: Math.floor(transferred / total * 100)}) : shortLabels[stage];
  return {...base,stage,label,short,pending:label,
    started_at:completed?undefined:progressStage&&elapsed!==undefined
      ?new Date(Date.parse(event.created_at)-elapsed).toISOString():event.created_at,
    elapsed_ms:completed?elapsed:undefined,detail:completed?tr('后端记录的阶段耗时','Stage duration recorded by the backend')
      :validBytes&&stage==='uploading_components'?`${bytes(transferred)} / ${bytes(total)}`:undefined};
}

export function startupActivityElapsed(activity:ActivityView,now=Date.now()):number|null{
  if(!isStartupActivity(activity.phase))return null;
  if(typeof activity.elapsed_ms==='number'&&Number.isFinite(activity.elapsed_ms)&&activity.elapsed_ms>=0)return activity.elapsed_ms;
  if(!validTimestamp(activity.started_at))return null;
  const elapsed=now-Date.parse(activity.started_at!);return Number.isFinite(elapsed)&&elapsed>=0?elapsed:null;
}

/** A ready process has not started model work while these startup facts are current. */
export function isStartupActivity(phase: string | undefined): boolean {
  return ['starting', 'queued', 'connecting_node', 'preparing_runtime', 'validating_message', 'configuring_permissions', 'preparing_bridge', 'forking_session', 'starting_cli',
    'initializing_agent', 'restoring_session', 'submitting_message', 'reusing_runtime'].includes(phase ?? '');
}

/** The supervisor's reply uses the same execution labels as an ordinary conversation. */
export function teamConversationActivity(item: { state: string; activity?: unknown }): ActivityView | null {
  if (item.state !== 'running' && item.state !== 'queued') return null;
  if (item.state === 'queued')
    return { phase: 'queued', label: tr("等待主管处理", "Waiting for supervisor"), pending: tr("等待主管处理", "Waiting for supervisor"), tone: 'wait' };
  return recordedActivity(item.activity);
}

export type SpinnerActivityLike = {
  transport?: ActivityView['transport'];
  phase?: string | null;
  label?: string | null;
  stage?: string | null;
};

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;

const ENGLISH_PHASE_LABELS: Record<string, string> = {
  connecting: 'Connecting',
  starting: 'Preparing',
  queued: 'Waiting for scheduling',
  connecting_node: 'Preparing SSH connection',
  preparing_runtime: 'Preparing runtime',
  validating_message: 'Checking message',
  configuring_permissions: 'Applying agent permissions',
  preparing_bridge: 'Connecting MCP tools',
  forking_session: 'Preparing conversation branch',
  starting_cli: 'Starting agent',
  initializing_agent: 'Initializing agent',
  restoring_session: 'Restoring conversation',
  submitting_message: 'Submitting message',
  reusing_runtime: 'Reusing process',
  compacting_context: 'Compacting context',
  recovering_compact: 'Reconnecting to compact job',
  recovering_runtime: 'Reconnecting to server',
  syncing_runtime: 'Catching up on server output',
  transferring_images: 'Transferring images',
  waiting_model: 'Waiting for model',
  thinking: 'Thinking',
  responding: 'Responding',
  reading: 'Reading files',
  searching: 'Searching',
  editing: 'Editing code',
  running_command: 'Running command',
  testing: 'Running tests',
  building: 'Building',
  browsing: 'Browsing',
  waiting_approval: 'Checking execution permissions',
  waiting_input: 'Waiting for your answer',
  cancelling: 'Stopping',
  finishing: 'Finishing up',
};

const ENGLISH_PREPARATION_LABELS: Record<string, string> = {
  checking_previous_runtime: 'Checking previous runtime state',
  previous_runtime_checked: 'Previous runtime state checked',
  replacing_runtime: 'Closing previous runtime process',
  previous_runtime_stopped: 'Previous runtime process stopped',
  checking_execution_environment: 'Checking execution user and directory',
  checking_components: 'Checking and preparing components',
  uploading_components: 'Updating server components',
  verifying_components: 'Verifying server components',
  components_reused: 'Components reused',
  components_uploaded: 'Server components updated',
  preparing_remote_runtime: 'Preparing remote connections and runtime directory',
  starting_worker: 'Starting runtime process',
  waiting_worker_ready: 'Waiting for runtime process',
  worker_ready: 'Runtime process ready',
  preparing_turn_files: 'Preparing turn configuration and authorization',
  turn_files_ready: 'Turn configuration and authorization ready',
};

const ZH_DYNAMIC_PREFIX_TO_EN: ReadonlyArray<readonly [string, string]> = [
  ['等待文档内容传输恢复', 'Waiting to resume document content transfer'],
  ['正在传输文档内容', 'Transferring document content'],
  ['等待图片传输恢复', 'Waiting to resume image transfer'],
  ['正在回传图片', 'Transferring images'],
  ['正在更新云端组件', 'Updating server components'],
  ['读取文档', 'Read document'],
  ['查看图片', 'View images'],
  ['提取视频帧', 'Extract video frames'],
  ['等待新活动', 'Waiting for activity'],
  ['Codex 正在重连', 'Codex reconnecting'],
  ['已切换到 HTTPS，等待回复', 'Switched to HTTPS, waiting for reply'],
  ['等待主管处理', 'Waiting for supervisor'],
  ['主管正在处理', 'Supervisor working'],
];

function translateDynamicZhLabel(label: string): string | null {
  for (const [zh, en] of ZH_DYNAMIC_PREFIX_TO_EN) {
    if (label === zh) return en;
    if (label.startsWith(`${zh} · `)) {
      const suffix = label.slice(zh.length + 3).replace(/^已接收\s+/u, 'Received ');
      return `${en} · ${suffix}`;
    }
  }
  return null;
}

/**
 * Resolves a live status/spinner label strictly in English regardless of the
 * user's configured UI language. Preserves dynamic English labels (such as
 * upload percentages or byte counters) and maps localized labels back to their
 * canonical English phase/stage equivalents.
 */
export function resolveEnglishSpinnerLabel(activity?: SpinnerActivityLike | null): string | null {
  const phase = activity?.phase?.trim() ?? '';
  const stage = activity?.stage?.trim() ?? '';
  const label = activity?.label?.trim() ?? '';
  if (label && !CJK_RE.test(label)) return label;
  if (label) {
    const dynamic = translateDynamicZhLabel(label);
    if (dynamic) return dynamic;
  }
  if (stage && ENGLISH_PREPARATION_LABELS[stage]) return ENGLISH_PREPARATION_LABELS[stage];
  if (phase && ENGLISH_PHASE_LABELS[phase]) return ENGLISH_PHASE_LABELS[phase];
  return null;
}

/** Always-English pending status text for generic `.msg-pending` rows. */
export function englishPendingLabel(
  activity?: SpinnerActivityLike | null,
  fallback = 'Responding',
): string {
  return resolveEnglishSpinnerLabel(activity) ?? fallback;
}

const HTTPS_NOTICE_MS = 5000;

/** Presentation uses recorded activity only. Silence and prose never imply thinking or tests. */
export function conversationActivity(turn: Turn, queueLabel = tr("等待资源", "Waiting for resources"), events: readonly StartupEvent[] = [], now = Date.now()): ActivityView {
  if (turn.status === 'unknown') return { phase: 'unknown', label: turn.timing?.cleanup_pending ? tr("结果未确认 · 收尾中", "Outcome unconfirmed · Finishing up") : tr("结果未确认", "Outcome unconfirmed"), pending: '', tone: 'unknown' };
  if (turn.status === 'failed') return { phase: 'failed', label: turn.timing?.cleanup_pending ? tr("失败 · 收尾中", "Failed · Finishing up") : tr("失败", "Failed"), pending: '', tone: 'bad' };
  if (turn.status === 'cancelling') return { phase: 'cancelling', label: tr("正在停止", "Stopping"), pending: tr("正在停止", "Stopping"), tone: 'wait' };
  if (turn.timing?.cleanup_pending)
    return { phase: 'finishing', label: turn.timing.response_status === 'completed' ? tr("回复完成 · 收尾中", "Reply complete · Finishing up") : tr("回复已结束 · 收尾中", "Reply ended · Finishing up"), pending: tr("正在收尾", "Finishing up"), tone: 'wait' };
  if (turn.status === 'succeeded') return { phase: 'idle', label: tr("已结束", "Ended"), pending: '', tone: 'ended' };
  if (turn.status === 'cancelled') return { phase: 'cancelled', label: tr("已停止", "Stopped"), pending: '', tone: 'muted' };
  if (turn.session?.scheduling?.state === 'queued')
    return { phase: 'queued', label: queueLabel, short: queueShortLabel(turn.session.scheduling), pending: queueLabel.replace(/(?:…|\.{3,})\s*$/u, ''), tone: 'wait' };
  const runtime = record(turn.session?.runtime);
  if (runtime.waiting_for_input === true)
    return { phase: 'waiting_input', label: tr('等待你的回答', 'Waiting for your answer'), ...shortPhase('waiting_input', tr('等待你的回答', 'Waiting for your answer')), pending: tr('等待你的回答', 'Waiting for your answer'), tone: 'wait' };
  if (runtime.waiting_for_approval === true)
    return { phase: 'waiting_approval', label: tr("核对执行权限", "Checking execution permissions"), ...shortPhase('waiting_approval', tr("核对执行权限", "Checking execution permissions")), pending: tr("正在核对操作权限", "Checking operation permissions"), tone: 'active' };
  if (runtime.inactivity_warning === true)
    return { phase: 'waiting_model', label: tr("等待新活动", "Waiting for activity"), short: tr('等待新活动', 'No new activity'), pending: tr("还在等新活动", "Still waiting for activity"), tone: 'wait' };
  let activity = record(runtime.activity);
  const latest=events.filter(event=>event.session_id===turn.session?.id&&event.kind==='session.activity').sort((a,b)=>b.sequence-a.sequence)[0];
  if(latest&&recordedActivity(latest.payload)&&validTimestamp(latest.created_at)
    &&(!validTimestamp(activity.updated_at)||Date.parse(latest.created_at)>=Date.parse(activity.updated_at as string)))activity=record(latest.payload);
  const observed = recordedActivity(activity) ?? recordedActivity({phase: ['preparing', 'accepted'].includes(turn.status) ? 'starting' : 'waiting_model'})!;
  if (observed.phase === 'waiting_model' && turn.session?.id) {
    const notice = events.filter(e => e.session_id === turn.session?.id && e.sequence > (latest?.sequence ?? 0) &&
      e.kind === 'native.event' && validTimestamp(e.created_at) &&
      (!validTimestamp(activity.updated_at) || Date.parse(e.created_at) >= Date.parse(activity.updated_at as string)) &&
      codexTransportNotice(e)).sort((a,b)=>b.sequence-a.sequence)[0];
    if (notice) {
      const transport = codexTransportNotice(notice)!;
      if (transport.kind === 'retry') {
        const label = tr('Codex 正在重连','Codex reconnecting');
        return { ...observed, transport: 'retry', label, short: tr('正在重连','Reconnecting'), pending: label };
      }
      const label = tr('已切换到 HTTPS，等待回复','Switched to HTTPS, waiting for reply');
      const detail = transport.sizeLimit
        ? tr('请求超过 WebSocket 消息大小限制，已改用 HTTPS。若频繁出现，可在本轮结束后用 /compact 压缩上下文。',
             'The request exceeded the WebSocket message size limit and switched to HTTPS. If this recurs, use /compact after the turn ends.')
        : label;
      // Expire only the banner. Replaying this warning must not restart it or expose an older retry.
      const noticeExpiresAt = Date.parse(notice.created_at) + HTTPS_NOTICE_MS;
      const waiting: ActivityView = { ...observed, transport: 'https', detail };
      return now >= noticeExpiresAt ? waiting
        : { ...waiting, label, short: tr('已切换 HTTPS','Using HTTPS'), pending: label, noticeExpiresAt };
    }
  }
  const profile = typeof activity.command_profile === 'string'
    ? activity.command_profile.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 100) : '';
  return preparationActivity({...observed,detail:observed.detail??(profile?`${observed.label} · ${profile}`:undefined)},turn.session?.id,events);
}
