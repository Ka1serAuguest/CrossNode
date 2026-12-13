import { localizeZh, t, liveMessages, subscribeLocale } from './lib-i18n.ts';
import type { PresenceState } from './lib-types.ts';

/**
 * Tones are semantic, not decorative. `ended` (an execution reached a terminal success)
 * is deliberately different from `accepted` (the owner reviewed and accepted).
 */
export type Tone =
  | 'active'
  | 'wait'
  | 'ended'
  | 'accepted'
  | 'bad'
  | 'unknown'
  | 'muted'
  | 'plum';

export const teamStatus: Record<string, [string, Tone]> = liveMessages(() => ({
  draft: [t("草稿", "Draft"), 'muted'],
  running: [t("进行中", "In progress"), 'active'],
  paused: [t("已暂停", "Paused"), 'muted'],
  cancelled: [t("已取消", "Cancelled"), 'muted'],
  needs_attention: [t("需要处理", "Needs attention"), 'wait'],
  review_required: [t("待你验收", "Awaiting your review"), 'plum'],
  accepted: [t("已验收", "Accepted"), 'accepted'],
  changes_requested: [t("已要求修改", "Changes requested"), 'wait'],
}));

export const jobStatus: Record<string, [string, Tone, string]> = liveMessages(() => ({
  queued: [t("排队", "Queued"), 'muted', t("已登记，尚未启动模型", "Registered; model has not started")],
  starting: [t("启动中", "Starting"), 'active', t("正在校验并创建会话", "Validating and creating a session")],
  running: [t("执行中", "Running"), 'active', t("关联会话或其工具仍在运行", "The linked session or its tools are still running")],
  succeeded: [t("会话已结束", "Session ended"), 'ended', t("会话确定成功终止；不等于测试通过或验收", "Session completed successfully; tests and acceptance are separate")],
  failed: [t("失败", "Failed"), 'bad', t("会话或启动失败", "Session or startup failed")],
  cancelled: [t("已取消", "Cancelled"), 'muted', t("已确认取消", "Cancellation confirmed")],
  unknown: [t("结果未知", "Outcome unknown"), 'unknown', t("结果未确认", "Outcome unconfirmed")],
}));

export const presenceLabel: Record<PresenceState, [string, Tone]> = liveMessages(() => ({
  standby: [t("待命", "Standby"), 'muted'],
  queued: [t("排队中", "Queued"), 'muted'],
  starting: [t("启动中", "Starting"), 'active'],
  working: [t("工作中", "Working"), 'active'],
  waiting_dependency: [t("等前置任务", "Waiting for dependencies"), 'wait'],
  waiting_approval: [t("核对执行权限", "Checking execution permissions"), 'active'],
  blocked: [t("需要处理", "Needs attention"), 'wait'],
  stale: [t("暂无新活动", "No recent activity"), 'wait'],
  disconnected: [t("已断联", "Disconnected"), 'unknown'],
  completed: [t("执行已结束", "Execution ended"), 'ended'],
  failed: [t("失败", "Failed"), 'bad'],
  cancelled: [t("已取消", "Cancelled"), 'muted'],
  unknown: [t("状态未知", "Status unknown"), 'unknown'],
  paused: [t("已暂停", "Paused"), 'muted'],
}));

/** States where decorative lines must never be shown next to the fact. */
export const FLAVOR_SUPPRESSED = new Set<PresenceState>([
  'waiting_approval',
  'blocked',
  'disconnected',
  'failed',
  'unknown',
  'stale',
]);

export const presenceReason: Record<string, string> = liveMessages(() => ({
  member_binding_mismatch: t("成员绑定不一致", "Member binding mismatch"),
  job_binding_mismatch: t("任务绑定不一致", "Task binding mismatch"),
  session_binding_mismatch: t("会话绑定不一致", "Session binding mismatch"),
  team_status_unrecognized: t("无法识别编队状态", "Unrecognized squad status"),
  job_status_unrecognized: t("无法识别任务状态", "Unrecognized task status"),
  session_status_unrecognized: t("无法识别会话状态", "Unrecognized session status"),
  runtime_disconnected: t("运行连接已断开，结果未确认", "Runtime disconnected; outcome unconfirmed"),
  session_outcome_unknown: t("会话结果未确认", "Session outcome unconfirmed"),
  job_outcome_unknown: t("任务结果未确认", "Task outcome unconfirmed"),
  terminal_job_has_active_session: t("任务已结束但会话仍在活动（快照矛盾）", "Task ended but session is active (conflicting snapshots)"),
  execution_failed: t("执行失败", "Execution failed"),
  execution_cancelled: t("执行已取消", "Execution cancelled"),
  execution_completed_not_acceptance: t("执行已结束，不等于验收", "Execution ended; acceptance is separate"),
  runtime_node_disconnected: t("运行节点未连接", "Execution node disconnected"),
  cancellation_pending: t("已请求停止，等待确认终止", "Stop requested; waiting for confirmation"),
  waiting_for_local_approval: t("正在本机核对执行权限", "Checking local execution permissions"),
  invalid_observation_clock: t("观测时钟无效", "Invalid observation clock"),
  invalid_freshness_policy: t("新鲜度策略无效", "Invalid freshness policy"),
  connection_observation_stale: t("连接观测已过期", "Connection observation is stale"),
  session_activity_stale: t("一段时间未观察到新活动（会话仍在运行）", "No recent activity observed (session is still running)"),
  linked_session_running: t("关联会话运行中", "Linked session running"),
  linked_session_starting: t("关联会话启动中", "Linked session starting"),
  session_snapshot_missing: t("缺少会话快照", "Session snapshot missing"),
  running_job_without_session_evidence: t("任务显示运行但缺少会话证据", "Task reports running but no session evidence is available"),
  job_starting: t("任务启动中", "Task starting"),
  dependency_binding_invalid: t("依赖绑定无效", "Invalid dependency binding"),
  dependency_status_unrecognized: t("依赖状态无法识别", "Unrecognized dependency status"),
  dependency_has_no_successful_outcome: t("前置任务没有成功结果", "Dependency has no successful outcome"),
  team_paused_before_dispatch: t("编队已暂停，尚未派发", "Squad paused; not dispatched"),
  team_cancelled_before_dispatch: t("编队已取消，未派发", "Squad cancelled; not dispatched"),
  team_needs_attention: t("编队需要处理", "Squad needs attention"),
  dependencies_pending: t("等待前置任务", "Waiting for dependencies"),
  job_queued: t("已排队，等待调度", "Queued for scheduling"),
  team_paused: t("编队已暂停", "Squad paused"),
  team_cancelled: t("编队已取消", "Squad cancelled"),
  no_assigned_job: t("暂无分配的任务", "No assigned tasks"),
  snapshot_unrecognized: t("无法识别的快照", "Unrecognized snapshot"),
}));

export const roleLabel: Record<string, string> = liveMessages(() => ({
  builder: t("构建", "Build"),
  reviewer: t("审阅", "Review"),
  tester: t("测试", "Test"),
}));

export const providerLabel: Record<string, string> = {
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
  dsh: 'DeepseekHarness',
  minimax: 'MiniMax',
  zcode: 'ZCode',
  grok: 'Grok',
};

export const sessionStatus: Record<string, [string, Tone]> = liveMessages(() => ({
  accepted: [t("已受理", "Accepted"), 'muted'],
  preparing: [t("准备中", "Preparing"), 'active'],
  running: [t("运行中", "Running"), 'active'],
  cancelling: [t("停止中", "Stopping"), 'wait'],
  succeeded: [t("成功结束", "Completed successfully"), 'ended'],
  failed: [t("失败", "Failed"), 'bad'],
  cancelled: [t("已取消", "Cancelled"), 'muted'],
  unknown: [t("未知", "Unknown"), 'unknown'],
}));

export const opStatus: Record<string, [string, Tone]> = liveMessages(() => ({
  accepted: [t("已受理", "Accepted"), 'muted'],
  running: [t("运行中", "Running"), 'active'],
  succeeded: [t("成功", "Succeeded"), 'ended'],
  failed: [t("失败", "Failed"), 'bad'],
  awaiting_approval: [t("未执行", "Not executed"), 'wait'],
  denied: [t("已拒绝", "Denied"), 'muted'],
  cancelled: [t("已取消", "Cancelled"), 'muted'],
  unknown: [t("结果未知", "Outcome unknown"), 'unknown'],
  partial: [t("部分生效", "Partially applied"), 'unknown'],
}));

export const toolLabel: Record<string, string> = liveMessages(() => ({
  agent_native_approval: t('Agent 原生操作','Native Agent operation'),
  images_read: t('查看图片', 'View images'),
  documents_read: t('读取文档', 'Read document'),
  video_frames: t('提取视频帧', 'Extract video frames'),
  media_read: t('读取媒体', 'Read media'),
  changes_apply: t("写入文件", "Write files"),
  changes_restore: t("恢复文件", "Restore files"),
  changes_preview: t("预览修改", "Preview changes"),
  commands_start: t("运行命令", "Run command"),
  commands_exec: t("执行命令", "Execute command"),
  commands_cancel: t("停止命令", "Stop command"),
  browser_action: t("浏览器操作", "Browser action"),
  browser_navigate: t("浏览器导航", "Browser navigation"),
  browser_open: t("打开任务浏览器", "Open task browser"),
  browser_tabs: t("查看任务标签页", "View task tabs"),
  browser_snapshot: t("读取页面", "Read page"),
  browser_screenshot: t("页面截图", "Page screenshot"),
  service_start: t("启动服务", "Start service"),
  mcp_call: t("外部工具调用", "External tool call"),
  workspace_integrate: t("整合工作区", "Integrate workspace"),
}));

export const attentionReason: Record<string, string> = liveMessages(() => ({
  VALIDATION_REJECTED: t("派发前校验被拒绝", "Pre-dispatch validation rejected"),
  LAUNCH_REJECTED: t("会话启动被拒绝", "Session startup rejected"),
  PROJECT_RECONCILIATION_REQUIRED: t("存在结果未确认的历史操作", "Project has unconfirmed operations"),
  PROJECT_CLOSED: t("项目已关闭", "Project closed"),
  SUPERVISOR_ROUND_NEEDS_OWNER_REVIEW: t("主管回合需要你查看", "Supervisor turn needs your review"),
  TEAM_COORDINATION_BUDGET_EXHAUSTED: t("协调预算已用尽", "Coordination budget exhausted"),
  TEAM_BUDGET_EXHAUSTED: t("任务预算已用尽", "Task budget exhausted"),
  TEAM_PROFILE_CHANGED: t("Agent 运行档案已变化", "Agent runtime profile changed"),
  TEAM_EXTENSIONS_CHANGED: t("扩展配置已变化", "Extension configuration changed"),
  STATE_UNKNOWN: t("有结果未确认", "Some outcomes are unconfirmed"),
}));

export const errorHint: Record<string, string> = liveMessages(() => ({
  CONVERSATION_CONTEXT_UNAVAILABLE: t("原会话上下文不可用，请开启新上下文后继续。", "The previous native context is unavailable. Start a new context to continue."),
  CONVERSATION_RESULT_UNKNOWN: t("上一条消息结果尚未确认，请先核对结果或开启新上下文。", "The previous message outcome is unknown. Reconcile it or start a new context."),
  AGENT_PROFILE_CHANGED: t("本轮未能通过配置兼容检查。可先重试续接，或选择新上下文。", "Configuration compatibility check failed. Retry resuming or start a new context."),
  VERSION_CONFLICT: t("数据已更新，请重新读取后再操作。", "Data changed. Refresh it before continuing."),
  IDEMPOTENCY_CONFLICT: t("这个编号已绑定不同内容，原记录未被覆盖。", "This ID is associated with different content. The original record was not overwritten."),
  SCOPE_DENIED: t("权限或绑定不匹配，未放宽权限。", "Permission or binding mismatch. Permissions were not expanded."),
  TEAM_NOT_DRAFT: t("编队已启动或已有规划任务，名单与权限不能原地修改。", "This squad run has started or has planning tasks. Its roster and permissions cannot be edited in place."),
  TEAM_NOT_RUNNING: t("编队未在运行，不接受这个操作。", "The squad is not running and cannot accept this action."),
  TEAM_CLOSED: t("编队已验收或取消，不再接受指令。", "The squad run has been accepted or cancelled and no longer accepts instructions."),
  STALE_SUPERVISOR_TERM: t("主管任期已更替。", "The supervisor term has changed."),
  TEAM_BUDGET_EXHAUSTED: t("任务或主管回合预算已用尽，需要新的计划。", "Task or supervisor-turn budget exhausted. A new plan is needed."),
  TEAM_UNRESOLVED: t("有结果未确认的任务。", "Some tasks have unconfirmed outcomes."),
  TEAM_PROFILE_CHANGED: t("Agent 档案在组队后发生实质变化，需要新建经确认的编队任务。", "An Agent profile changed materially after setup. Start a new confirmed squad run."),
  TEAM_EXTENSIONS_CHANGED: t("冻结的扩展版本或工具目录已变化。", "A pinned extension version or tool catalogue changed."),
  TEAM_BINDING_INVALID: t("缺少有效的运行快照。", "A valid runtime snapshot is missing."),
  TEAM_REVIEW_REQUIRED: t("父任务仍有未验收或未取消的编队任务。", "The parent task still has squad runs awaiting acceptance or cancellation."),
  BUSY: t("资源忙（容量、成员或写入占用）。稍后再试，不会复制同一意图。", "Resources are busy (capacity, members, or writes). Retry later; the same request will not be duplicated."),
  STATE_UNKNOWN: t("上次操作结果未确认，可直接继续或重试。", "The previous outcome was unconfirmed. You can continue or retry."),
  TRANSPORT_UNKNOWN: t("没有收到确认响应，操作可能已执行，也可能没有。", "No confirmation received. The operation may or may not have run."),
  RESPONSE_UNREADABLE: t("收到无法解析的响应，结果未确认。", "The response could not be parsed. Outcome unconfirmed."),
  INVALID_RESPONSE: t("响应不是完整的接口回包，结果未确认。", "An incomplete API response was received. Outcome unconfirmed."),
  HTTP_ERROR: t("代理或服务返回了非接口错误，结果未确认。", "A proxy or service returned a non-API error. Outcome unconfirmed."),
  INTERNAL_ERROR: t("后端内部错误。请先检查本机状态，不要盲目重试。", "Internal backend error. Check the local state before retrying."),
  PROJECT_CLOSED: t("项目已关闭，需要先明确打开。", "Open the project before continuing."),
  NOT_FOUND: t("未找到对应记录。", "Record not found."),
  INVALID_REQUEST: t("请求不符合接口约束。如果是新增参数，可能是运行中的后端尚未重启载入新版。", "Invalid request. If it uses new parameters, restart the backend to load the update."),
  INVALID_CONFIG: t("配置无效。", "Invalid configuration."),
  AUTH_REQUIRED: t("需要认证。", "Authentication required."),
  DISCONNECTED: t("节点未连接。", "Node disconnected."),
  NODE_DISCONNECTED: t("节点未连接。", "Node disconnected."),
  GRANT_EXPIRED: t("授权已过期。", "Grant expired."),
  NATIVE_CONFIG_CHANGED: t("原生配置摘要与固定值不一致。", "Native configuration digest differs from the pinned value."),
  NATIVE_CONFIG_UNPINNED: t("原生配置尚未固定摘要。", "Native configuration digest is not pinned."),
  NODE_IDENTITY_CONFIRMATION_REQUIRED: t("服务器身份变化需要确认。", "Confirm the server identity change."),
  MCP_CATALOG_CHANGED: t("MCP 工具目录已变化，本次调用未提交。", "MCP tool catalogue changed. This call was not submitted."),
  EXTENSIONS_CHANGED: t("扩展配置已变化，需新建会话。", "Extensions changed. Start a new session."),
  EXTENSIONS_NOT_READY: t("扩展配置未能就绪（可能超出数量或体积上限），请调整扩展选择后重试。", "Extensions could not be prepared (they may exceed count or size limits). Adjust your selection and try again."),
  EXTENSIONS_BLOCKED: t("扩展配置存在阻塞项，请检查扩展状态后重试。", "Extension resolution is blocked. Check extension status and try again."),
  EXTENSION_BLOCKED: t("扩展配置存在阻塞项，请检查扩展状态后重试。", "Extension resolution is blocked. Check extension status and try again."),
  UNSUPPORTED: t("当前后端不支持这个操作。", "This backend does not support the operation."),
  OUTPUT_LIMIT: t("内容超出预算，请拆小。", "Content exceeds the budget. Split it into smaller parts."),
  SSH_HOST_KEY_MISMATCH: t("服务器主机密钥与固定指纹不符，已拒绝连接。", "The server host key does not match the pinned fingerprint. Connection refused."),
  SSH_AUTH_FAILED: t("服务器拒绝了提供的凭据。已保存的认证不会被错误密码覆盖。", "The server rejected these credentials. Saved credentials were not overwritten."),
  SSH_PRIVATE_KEY_NOT_FOUND: t("在这台电脑上找不到填写的 SSH 私钥文件，请检查路径是否正确。", "The configured SSH private key file was not found on this computer. Check the path."),
  SSH_PRIVATE_KEY_UNREADABLE: t("无法读取填写的 SSH 私钥文件，请检查路径与读取权限。", "The configured SSH private key file could not be read. Check the path and permissions."),
  SSH_TIMEOUT: t("SSH 连接超时。", "SSH connection timed out."),
  SSH_CONNECTION_REFUSED: t("服务器拒绝 SSH 连接。", "The server refused the SSH connection."),
  SSH_NETWORK_UNREACHABLE: t("无法到达服务器。", "Server unreachable."),
  SSH_CONNECTION_RESET: t("SSH 连接被重置。", "SSH connection reset."),
  SSH_CONNECT_FAILED: t("SSH 连接失败。", "SSH connection failed."),
  CREDENTIAL_BINDING_MISMATCH: t("已保存的认证属于另一个 SSH 身份，不能复用。请输入当前密码或忘记旧认证。", "Saved credentials belong to a different SSH identity. Enter the current password or forget the old credentials."),
  CREDENTIAL_STORAGE_UNAVAILABLE: t("本机加密存储不可用或无法解密；没有降级为明文。", "Encrypted storage is unavailable or cannot be decrypted. Credentials were not stored as plain text."),
  CREDENTIAL_STORAGE_UNSUPPORTED: t("这个平台不支持加密保存认证。", "Encrypted credential storage is not supported on this platform."),
  RECONNECT_REQUIRED: t("节点已在连接中，新密码未被验证；请先断开再重新连接。", "The node is already connected; the new password was not verified. Disconnect and reconnect first."),
  SERVICE_UPGRADE_REQUIRED: t("后台服务是旧版，不支持可靠续接；等当前工作结束后重启服务。", "The background service is outdated and cannot resume reliably. Restart it after current work finishes."),
  GIT_UNAVAILABLE: t("Git 仓库状态不满足要求，无法完成工作树操作。", "Git repository state does not allow this worktree operation."),
  CHECKOUT_UNAVAILABLE: t("目标工作树当前不可用，请检查工作区目录是否仍在磁盘上。", "The bound worktree is currently unavailable. Check whether its directory still exists."),
  CHECKOUT_MOVED: t("工作树目录身份已变化，请在工作区页面重新绑定。", "The worktree directory identity changed. Rebind it in the Workspaces view."),
  REPO_SCOPE_REQUIRED: t("完整检出父仓库需要先授予父仓库工作树权限。", "Checking out the full parent repository requires repository-scope authorization."),
  LEASE_FENCED: t("工作区写租约已被更新的会话接管，本次写入未生效。", "The workspace write lease was superseded by a newer session; this write did not apply."),
  BOOTSTRAP_FAILED: t("工作树初始化命令执行失败，请检查项目的工作区初始化脚本。", "Worktree bootstrap command failed. Check your project's bootstrap command profile."),
  ABORTED: t("请求已中止。", "Request aborted."),
}));

/** Translate common backend Git/worktree English messages for Chinese locale while preserving specifics. */
export function localizeBackendErrorMessage(code: string, message: string): string {
  if (!message) return message;
  if (/does not have any commits yet/i.test(message)) {
    return t(
      "当前 Git 仓库还没有任何提交，请先做一次初始提交再创建工作树。",
      message,
    );
  }
  if (/not inside a Git repository/i.test(message)) {
    return t("当前项目不在 Git 仓库中，无法创建工作树。", message);
  }
  const branchExists = /^Git branch already exists:\s*(.+?)\.?$/i.exec(message);
  if (branchExists) {
    return t("Git 分支已存在：{branch}。", message, { branch: branchExists[1] });
  }
  if (/Worktree has uncommitted changes/i.test(message)) {
    return t("该工作树还有未提交的改动，确认强制删除才会丢弃它们。", message);
  }
  if (/currently running in the primary directory or this worktree/i.test(message)) {
    return t("主目录或该工作树中仍有会话正在运行，请等待结束后再合并。", message);
  }
  if (/currently running in this worktree.*before committing/i.test(message)) {
    return t("该工作树中仍有会话正在运行，请等待结束后再提交。", message);
  }
  if (/currently running in this worktree/i.test(message)) {
    return t("该工作树中仍有会话正在运行，请先停止后再删除。", message);
  }
  if (/active write lease.*before merging/i.test(message)) {
    return t("主目录或该工作树仍有活跃的写租约，请等待完成或先释放后再合并。", message);
  }
  if (/active write lease.*before committing/i.test(message)) {
    return t("该工作树仍有活跃的写租约，请等待完成或先释放后再提交。", message);
  }
  if (/active write lease/i.test(message)) {
    return t("该工作树仍有活跃的写租约，请等待完成或先释放后再删除。", message);
  }
  if (/No (uncommitted|staged) changes to commit/i.test(message)) {
    return t("该工作树目前没有可提交的改动。", message);
  }
  if (/Git user\.name and user\.email are not configured/i.test(message)) {
    return t("本机 Git 尚未配置 user.name 和 user.email，请先配置后再提交。", message);
  }
  if (/No new commits on this worktree branch yet/i.test(message)) {
    return t("工作树分支还没有新的提交，请先在工作树中提交改动（或使用「带回主目录」直接复制文件）。", message);
  }
  if (/Primary directory has uncommitted tracked changes/i.test(message)) {
    return t("主目录存在未提交的已跟踪改动，请先提交或暂存主目录改动后再合并分支。", message);
  }
  const mergeConflict = /^Git (?:squash )?merge conflicted on (.+?)\. Merge was aborted cleanly\.$/i.exec(message);
  if (mergeConflict) {
    return t("Git 合并在 {path} 上发生冲突，已自动中止以保护主目录。", message, { path: mergeConflict[1] });
  }
  if (/Binary or non-UTF-8 files cannot be integrated/i.test(message)) {
    return t("二进制或非 UTF-8 文件无法按文本复制带回，请取消勾选它们或改用「Git 提交与合并」。", message);
  }
  if (/detached and has no branch to merge/i.test(message)) {
    return t("该工作树处于游离 HEAD 状态，没有可合并的分支。", message);
  }
  if (code === "GIT_UNAVAILABLE" && /timed out/i.test(message)) {
    return t("Git 工作树操作超时，请检查仓库体积或 Git LFS 配置后重试。", message);
  }
  if (code === "SSH_HOST_KEY_MISMATCH" && /Server host key does not match the pinned fingerprint/i.test(message)) {
    return t("服务器主机密钥与固定指纹不符，已拒绝连接且未发送凭据。", message);
  }
  if (code === "SSH_AUTH_FAILED" && /SSH server rejected the supplied credentials/i.test(message)) {
    return t("SSH 服务器拒绝了所提供的凭据。请核对密码以及服务器是否允许密码登录。", message);
  }
  if (code === "VERSION_CONFLICT" && /already registered as a project/i.test(message)) {
    return t("这个文件夹已经作为项目打开了。", message);
  }
  return localizeZh(message);
}

/** Scope denials inside the isolated acceptance fixture are a test boundary, not a bug. Shown under a 「验收范围限制」 title. */
export let FIXTURE_DENIED = t("隔离验收环境不访问真实节点、认证、本机 Agent 或模型。这不是功能故障，也未放宽权限。", "This isolated preview cannot access real nodes, credentials, local agents, or models. No permissions were expanded.");
subscribeLocale(() => { FIXTURE_DENIED = t("隔离验收环境不访问真实节点、认证、本机 Agent 或模型。这不是功能故障，也未放宽权限。", "This isolated preview cannot access real nodes, credentials, local agents, or models. No permissions were expanded."); });

export const telemetryReason: Record<string, string> = liveMessages(() => ({
  NODE_DISCONNECTED: t("节点未连接，尚未采集", "Node disconnected; no samples collected"),
  NODE_STOPPED: t("节点已暂停，重新连接后恢复采集", "Node paused; reconnect to resume sampling"),
  NODE_STATE_UNKNOWN: t("暂时无法确认节点连接状态", "Node connection status cannot be confirmed"),
  TELEMETRY_CONNECTING: t("正在准备采集通道", "Preparing telemetry channel"),
  SSH_AUTH_FAILED: t("采集通道认证失败，请重新连接节点", "Telemetry authentication failed; reconnect the node"),
  SSH_AUTH_REQUIRED: t("采样通道需要登录，请连接节点", "Telemetry requires authentication; connect the node"),
  SSH_TIMEOUT: t("采集通道连接超时，稍后重试", "Telemetry connection timed out; retry later"),
  SSH_NETWORK_UNREACHABLE: t("采集通道网络不可达，请检查网络", "Telemetry channel unreachable; check the network"),
  SSH_HOST_KEY_MISMATCH: t("服务器身份已变化，请核对后重新连接", "Server identity changed; verify it before reconnecting"),
  SSH_CONNECTION_REFUSED: t("服务器拒绝采集连接，请检查 SSH 服务", "Telemetry connection refused; check SSH"),
  SSH_CONNECT_FAILED: t("采集通道连接失败，稍后重试", "Telemetry connection failed; retry later"),
  SSH_CONNECTION_RESET: t("采集通道中断，稍后重试", "Telemetry channel interrupted; retry later"),
  TELEMETRY_TIMEOUT: t("采集超时（8 秒）", "Telemetry timed out (8 seconds)"),
  TELEMETRY_UNAVAILABLE: t("采集程序未能正常运行", "The telemetry collector did not run successfully"),
  INVALID_TELEMETRY: t("采集器输出无效或超限", "Invalid or oversized telemetry output"),
  BACKEND_CLOSING: t("后端正在关闭", "Backend shutting down"),
  TELEMETRY_BUSY: t("同时采集的节点已达上限，稍后再读", "Concurrent sampling limit reached; retry later"),
}));

export const telemetryWarning: Record<string, string> = liveMessages(() => ({
  MEMORY_UNAVAILABLE: t("内存信息不可用", "Memory information unavailable"),
  DISKS_UNAVAILABLE: t("磁盘信息不可用", "Disk information unavailable"),
  DISK_LIST_TRUNCATED: t("文件系统超过 32 个，列表已截断", "More than 32 filesystems; list truncated"),
  NON_LINUX: t("此系统的部分硬件数据不可用", "Some hardware data is unavailable on this system"),
  LINUX_MEMORY_AND_DISKS_ONLY: t("此系统的内存和磁盘数据不可用", "Memory and disk data are unavailable on this system"),
  SWAP_UNAVAILABLE: t("交换空间数据不可用", "Swap data unavailable"),
  DISK_STAT_UNAVAILABLE: t("部分磁盘信息不可读", "Some disk information is unavailable"),
  CPU_USAGE_UNAVAILABLE: t("CPU 占用无法计算", "CPU usage unavailable"),
}));

export const credentialReason: Record<string, string> = liveMessages(() => ({
  NOT_SAVED: t("未保存", "Not saved"),
  BINDING_MISMATCH: t("已保存的认证属于修改前的服务器身份，不会被复用", "Saved credentials belong to the previous server identity and will not be reused"),
  CORRUPT: t("已保存的密文无法读取", "Saved encrypted credentials cannot be read"),
  UNSUPPORTED_PLATFORM: t("这个功能不支持当前运行平台", "This feature is not supported on the current runtime platform"),
  NATIVE_PERMISSION_UNAVAILABLE: t('当前 Agent 不支持所选权限模式，请选择受支持的模式', 'This agent does not support the selected permission mode. Choose a supported mode.'),
  NOT_CONFIGURED: t("这个后端没有启用认证保存", "Credential storage is disabled on this backend"),
  RECONNECT_REQUIRED: t("节点本来就已连接，新密码未验证，没有保存", "Node already connected; the new password was neither verified nor saved"),
  NO_CREDENTIALS_TO_SAVE: t("没有可保存的密码或口令", "No password or passphrase to save"),
  CREDENTIAL_STORAGE_UNSUPPORTED: t("这个平台不支持加密保存", "Encrypted storage is not supported on this platform"),
  CREDENTIAL_STORAGE_UNAVAILABLE: t("本机加密存储不可用", "Local encrypted storage unavailable"),
}));

export const testState: Record<string, [string, Tone]> = liveMessages(() => ({
  accepted: [t("已受理", "Accepted"), 'active'],
  checking: [t("检查 CLI", "Checking CLI"), 'active'],
  running: [t("等待模型响应", "Waiting for model"), 'active'],
  cancelling: [t("正在取消", "Cancelling"), 'wait'],
  succeeded: [t("完成", "Done"), 'ended'],
  failed: [t("失败", "Failed"), 'bad'],
  unknown: [t("结果未知", "Outcome unknown"), 'unknown'],
  cancelled: [t("已取消", "Cancelled"), 'muted'],
}));

export const testReason: Record<string, string> = liveMessages(() => ({
  AUTHENTICATION_REQUIRED: t("Agent 在运行用户下未登录或缺少 API 配置；请在它的原生环境里处理", "The Agent is not signed in or lacks API configuration for its runtime user. Configure it in its native environment."),
  RATE_LIMITED: t("被限流或额度不足", "Rate limited or quota exhausted"),
  MODEL_UNAVAILABLE: t("模型不可用或名称不对", "Model unavailable or incorrect model name"),
  NETWORK_UNAVAILABLE: t("运行环境无法访问模型服务", "Runtime cannot reach the model service"),
  NETWORK_UNREACHABLE: t("无法连接 Google 服务；请开启代理软件的系统代理后重试", "Cannot reach Google services. Turn on your proxy app's system proxy and retry."),
  SESSION_CONTROL_UNSUPPORTED: t("所选模型不支持这个推理强度", "The selected model does not support this reasoning level"),
  ANTIGRAVITY_VERSION_TOO_OLD: t("当前 Antigravity CLI 版本过旧，请升级到 1.4 或更高版本。", "Upgrade Antigravity CLI to version 1.4 or later."),
  ANTIGRAVITY_AGENT_MISMATCH: t("所选程序不是 Antigravity ACP Server，请重新选择 Antigravity CLI。", "The selected program is not Antigravity ACP Server. Select the Antigravity CLI."),
  ANTIGRAVITY_TOOL_POLICY_BYPASSED: t("Antigravity CLI 未按预期拦截原生工具，已停止本轮。部分操作可能已执行，请先核对结果，再切换到已验证的 1.5.x 版本或等待 Crossnode 适配。", "Antigravity CLI allowed a blocked native tool. The turn stopped, but some operations may have run. Check the results, then switch to a verified 1.5.x release or wait for a Crossnode update."),
  ACP_PROTOCOL_UNSUPPORTED: t("所选程序不支持所需的 ACP 协议版本。", "The selected program does not support the required ACP protocol version."),
  INVALID_TEST_INPUT: t("测试程序拒绝了测试参数；可能是程序版本过旧，请重启 Crossnode", "The test program rejected its input; it may be outdated. Restart Crossnode."),
  CLI_ARGUMENTS_UNSUPPORTED: t("这个 CLI 版本不支持测试所需参数", "This CLI version does not support the test arguments"),
  CODEX_CONFIG_UNREADABLE: t("当前所选 Codex CLI 无法读取本地配置（常见原因是选中的 CLI 版本过旧，与现有 config.toml 不兼容；请切换到较新版本的 Codex CLI 或检查配置）", "The selected Codex CLI could not read the local Codex configuration (often because an older CLI cannot parse the current config.toml; switch to a newer Codex CLI or check the config)"),
  CLI_PROTOCOL_UNSUPPORTED: t("当前所选 CLI 版本过旧或不支持所需协议接口；请切换到较新版本的 CLI", "The selected CLI is too old or does not support the required protocol method; switch to a newer CLI"),
  NATIVE_CONFIG_UNPINNED: t("原生配置未固定摘要", "Native configuration digest not pinned"),
  NATIVE_CONFIG_CHANGED: t("原生配置与固定摘要不一致", "Native configuration differs from the pinned digest"),
  TEST_TIMEOUT: t("超过测试时限", "Test timed out"),
  TEST_CANCELLED: t("已按你的要求取消", "Cancelled at your request"),
  CANCEL_REQUESTED: t("已请求取消，等待进程退出", "Cancellation requested; waiting for process exit"),
  TEST_RESULT_UNCONFIRMED: t("没有收到可信的测试结果", "No verified test result received"),
  COORDINATOR_RESTARTED: t("后端在测试期间重启", "Backend restarted during the test"),
  MODEL_RESPONSE_NOT_VERIFIED: t("模型响应未通过随机校验", "Model response failed challenge verification"),
  CLI_UNAVAILABLE: t("CLI 不可用", "CLI unavailable"),
  DISCONNECTED: t("节点未连接；先到「节点」连接", "Node disconnected; connect it under Nodes first"),
  NODE_DISCONNECTED: t("节点未连接；先到「节点」连接", "Node disconnected; connect it under Nodes first"),
}));

export const discoveryReason: Record<string, string> = liveMessages(() => ({
  UNSUPPORTED_PLATFORM: t('当前适配不支持此节点平台', 'This adapter is not supported on this node platform'),
  NATIVE_FILENAME_ONLY: t("按文件名和格式识别；未验证版本、账号或模型", "Identified by filename and format; version, account, and model not verified"),
  KNOWN_NODE_PACKAGE: t("按 npm 包元数据识别，用 Node 直接启动入口脚本", "Identified from npm metadata; Node launches the entry script directly"),
  UNSUPPORTED_WRAPPER: t("是无法安全解析的包装脚本，不猜测启动参数", "Wrapper script could not be safely parsed; launch arguments were not guessed"),
  NODE_RUNTIME_UNAVAILABLE: t("找到了入口脚本，但本机缺少 Node 运行时", "Entry script found, but Node is unavailable locally"),
  UNRECOGNIZED_NODE_PACKAGE: t("不是已知的 Agent 包", "Not a recognized Agent package"),
  DSH_CONFIGURATION_REQUIRED: t("还需要补充模型、专用 DSH 目录与 provider", "Model, dedicated DSH directory, and provider are still required"),
  NOT_FOUND_IN_SEARCH_LOCATIONS: t("在 PATH 和常见安装位置里没有找到", "Not found in PATH or common installation locations"),
  UNSUPPORTED_DISCOVERED_WRAPPER: t("只发现了不支持的包装脚本", "Only unsupported wrapper scripts were found"),
}));

export const teamEventLabel: Record<string, string> = liveMessages(() => ({
  'team.created': t("创建草稿", "Draft created"),
  'team.started': t("开始运行", "Run started"),
  'team.paused': t("暂停派发", "Dispatch paused"),
  'team.resumed': t("恢复运行", "Run resumed"),
  'team.cancelled': t("编队取消", "Squad cancelled"),
  'team.supervisor_changed': t("交接主管", "Supervisor handed over"),
  'team.needs_attention': t("需要处理", "Needs attention"),
  'team.recovered': t("恢复", "Restore"),
  'team.review_requested': t("申请提交", "Submission requested"),
  'team.review_required': t("进入待验收", "Ready for review"),
  'team.owner_reviewed': t("你已审阅", "Reviewed by you"),
  'team.message': t("信箱消息", "Inbox message"),
  'job.queued': t("任务排队", "Task queued"),
  'job.starting': t("任务启动", "Task started"),
  'job.running': t("任务执行", "Task running"),
  'job.succeeded': t("会话结束", "Session ended"),
  'job.failed': t("任务失败", "Task failed"),
  'job.cancelled': t("任务取消", "Task cancelled"),
  'job.unknown': t("结果未知", "Outcome unknown"),
  'job.reported': t("提交报告", "Report submitted"),
  'job.cancellation_requested': t("请求停止", "Stop requested"),
  'job.owner_reconciled': t("你已核对", "Reconciled by you"),
  'member.presence_changed': t("成员状态变化", "Member status changed"),
}));

export function label<T extends [string, ...unknown[]]>(map: Record<string, T>, key: string) {
  return map[key]?.[0] ?? key;
}
export function tone(map: Record<string, [string, Tone, ...unknown[]]>, key: string): Tone {
  return map[key]?.[1] ?? 'unknown';
}
