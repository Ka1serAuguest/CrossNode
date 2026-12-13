import { claudeStartupCauses } from './claude-startup.ts';
import { dshFailureDiagnostic } from './dsh-errors.ts';
import { classifyZcodeRpcError, classifyZcodeText } from './zcode-diagnostics.ts';
import { classifyGrokRpcError, classifyGrokText } from './grok-diagnostics.ts';

/** Public runtime diagnostics are fixed descriptions, never provider error text or stacks. */
export type RuntimeFailurePhase =
  | 'preparing_bridge'
  | 'forking_session'
  | 'checking_configuration'
  | 'preparing_agent'
  | 'starting_cli'
  | 'initializing_agent'
  | 'restoring_session'
  | 'validating_message'
  | 'configuring_permissions'
  | 'submitting_message'
  | 'waiting_model'
  | 'running';

export type RuntimeFailureProvider = 'dsh' | 'codex' | 'claude' | 'antigravity' | 'minimax' | 'zcode' | 'grok';
const phases = new Set<RuntimeFailurePhase>([
  'preparing_bridge', 'forking_session', 'checking_configuration', 'preparing_agent', 'starting_cli',
  'initializing_agent', 'restoring_session', 'validating_message', 'configuring_permissions', 'submitting_message', 'waiting_model', 'running',
]);

/** Only recorded adapter lifecycle notifications can advance the diagnostic stage. */
export function runtimeFailurePhase(current: RuntimeFailurePhase, event: Record<string, any>): RuntimeFailurePhase {
  const phase = event.method === 'crossnode/runtimeProgress' ? event.params?.phase : undefined;
  return phases.has(phase) ? phase : current;
}

export const antigravityStartupMessages = {
  ANTIGRAVITY_AGENT_MISMATCH: '所选程序不是 Antigravity ACP Server，请重新选择 Antigravity CLI；本轮消息未发送',
  ANTIGRAVITY_VERSION_TOO_OLD: '当前 Antigravity CLI 版本过旧，请升级到 1.4 或更高版本；本轮消息未发送',
};

const antigravityPolicyMessage = (version?: string) =>
  `当前 Antigravity CLI 版本${version ? '（' + version + '）' : ''}未按预期拦截原生工具，已停止本轮。部分操作可能已执行，请先核对结果，再切换到已验证的 1.5.x 版本或等待 Crossnode 适配。`;

/** Only constructed with the validated ACP release. Never interpolate provider error text. */
export class AntigravityToolPolicyError extends Error {
  readonly code = 'ANTIGRAVITY_TOOL_POLICY_BYPASSED';
  constructor(version: string) {
    super(antigravityPolicyMessage(version));
  }
}

const causes: Record<string, {reason: string; message: string}> = {
  ...claudeStartupCauses,
  ANTIGRAVITY_VERSION_TOO_OLD: {reason:'antigravity_version_too_old',message:antigravityStartupMessages.ANTIGRAVITY_VERSION_TOO_OLD},
  ANTIGRAVITY_AGENT_MISMATCH: {reason:'antigravity_agent_mismatch',message:antigravityStartupMessages.ANTIGRAVITY_AGENT_MISMATCH},
  ANTIGRAVITY_TOOL_POLICY_BYPASSED: {reason:'antigravity_tool_policy_bypassed',message:antigravityPolicyMessage()},
  ANTIGRAVITY_POLICY_CONFLICT: {reason:'antigravity_policy_conflict',message:'Antigravity 的 Crossnode 专用配置与工具权限策略不同，已保留原文件并停止启动。请选择独立的数据目录。'},
  ANTIGRAVITY_MCP_CONFLICT: {reason:'antigravity_mcp_conflict',message:'Antigravity 配置中存在与 Crossnode 自有 MCP 同名或前缀冲突的外部服务，已停止启动以防劫持。请停用该外部 MCP 或为 Crossnode 配置独立 gemini_dir。'},
  MINIMAX_MODELS_UNAVAILABLE: {reason:'minimax_models_unavailable',message:'MiniMax 启动会话时未加载到可用模型，请检查认证信息及执行节点的网络设置后重试。本轮消息未发送。'},
  CODEX_CONFIG_UNREADABLE: {reason:'codex_config_unreadable',message:'当前所选 Codex CLI 无法读取本地 Codex 配置，本轮消息未发送。常见原因是选中的 CLI 版本过旧，与现有 config.toml 不兼容；请切换到较新版本的 Codex CLI 或检查配置文件。'},
  CLI_PROTOCOL_UNSUPPORTED: {reason:'cli_protocol_unsupported',message:'当前所选 Codex CLI 版本过旧，不支持所需协议接口，本轮消息未发送；请切换到较新版本的 Codex CLI。'},
  AUTHENTICATION_REQUIRED: {reason:'native_authentication_required',message:'请先在该执行用户下登录 Antigravity CLI，再重试。本轮消息未发送。'},
  NETWORK_UNREACHABLE: {reason:'network_unreachable',message:'无法连接到 Antigravity 服务，请检查执行节点的网络或代理设置后重试。本轮消息未发送。'},
  ANTIGRAVITY_MODELS_UNAVAILABLE: {reason:'antigravity_models_unavailable',message:'Antigravity 启动会话时未加载到可用模型，请检查执行节点的网络或代理设置后重试。本轮消息未发送。'},
  ANTIGRAVITY_COMMANDS_UNAVAILABLE: {reason:'antigravity_commands_unavailable',message:'Antigravity 尚未通告此会话的命令清单，本轮命令未发送。'},
  ANTIGRAVITY_SLASH_COMMAND_UNSUPPORTED: {reason:'antigravity_slash_command_unsupported',message:'当前 Antigravity 斜杠命令未在 Crossnode 中开放，本轮消息未发送。请输入 / 查看支持的命令。'},
  ACP_PROTOCOL_UNSUPPORTED: {reason:'acp_protocol_unsupported',message:'Antigravity 未提供已验证的 ACP 协议，本轮消息未发送。'},
  ACP_PROTOCOL_ERROR: {reason:'acp_protocol_invalid',message:'Antigravity 返回了无效的 ACP 消息，本轮交付状态需要核实；不会自动重发。'},
  ACP_FRAME_LIMIT: {reason:'acp_frame_limit',message:'Agent 返回的单条 ACP 消息体积超出传输上限，连接已中断。'},
  ACP_REQUEST_TIMEOUT: {reason:'acp_request_timeout',message:'等待 Agent ACP 请求响应超时。'},
  RUNTIME_TRANSPORT_LOST: {reason:'runtime_transport_lost',message:'Agent 进程在完成当前步骤前意外断开连接。'},
  NATIVE_GOAL_CLEAR_UNCONFIRMED:{reason:'native_goal_clear_unconfirmed',message:'Claude 未确认原生目标已停止。你的这条消息尚未发送，内部目标操作的结果未确认。'},
  NATIVE_PERMISSION_REJECTED: {reason:'native_permission_rejected',message:'Agent 拒绝了所选原生权限模式，本轮消息尚未提交。请检查该模式是否受当前 Agent、账号或管理员策略支持。'},
  NATIVE_PERMISSION_ACK_TIMEOUT: {reason:'native_permission_timeout',message:'Agent 未确认权限模式，本轮消息尚未提交。'},
  NATIVE_IMAGE_INVALID: {reason:'image_validation_failed',message:'图片未通过格式、大小或完整性检查，本轮消息尚未提交。请重新选择附件。'},
  NATIVE_INPUT_UNAVAILABLE: {reason:'native_input_unavailable',message:'Agent 的消息通道已关闭，本轮消息尚未提交。'},
  NATIVE_INITIALIZATION_REJECTED: {reason:'native_initialization_rejected',message:'Agent 拒绝了初始化请求，本轮消息尚未提交。'},
  NATIVE_INITIALIZATION_TIMEOUT: {reason:'native_initialization_timeout',message:'Agent 初始化未完成，本轮消息尚未提交。'},
  NATIVE_INPUT_IO_FAILED: {reason:'native_input_transport_failed',message:'Agent 的消息传输通道发生错误。'},
  NATIVE_RUNTIME_CLOSED: {reason:'native_runtime_closed',message:'Agent 运行环境已关闭。'},
  NATIVE_RUNTIME_EXITED: {reason:'native_runtime_exited',message:'Agent 进程在返回结果前退出。'},
  NATIVE_INPUT_UNACKNOWLEDGED: {reason:'native_input_unacknowledged',message:'Agent 返回了结果，但未确认当前消息的接收记录，本轮结果无法核实。'},
  NATIVE_SESSION_MISMATCH: {reason:'native_session_mismatch',message:'Agent 返回了不同的原生会话编号，已停止本轮处理。'},
  NATIVE_SESSION_UNCONFIRMED: {reason:'native_session_unconfirmed',message:'Agent 的结果缺少可核实的原生会话编号。'},
  NATIVE_PROTOCOL_INVALID: {reason:'native_protocol_invalid',message:'Agent 返回的消息不符合当前协议。'},
  SESSION_CONTROL_UNSUPPORTED: {reason:'session_control_unsupported',message:'当前 Agent 版本未提供这项会话控制能力，本次未向模型提交请求。'},
  BUSY: {reason: 'runtime_in_use', message: 'Agent 运行环境被占用，暂时无法启动。'},
  DSH_HOME_BUSY: {reason: 'runtime_in_use', message: 'Agent 运行环境被占用，暂时无法启动。'},
  ENOENT: {reason: 'resource_unavailable', message: 'Agent 所需的程序或配置文件不存在，请检查登记路径。'},
  EACCES: {reason: 'access_denied', message: '无法访问 Agent 所需的程序或配置，请检查文件权限。'},
  EPERM: {reason: 'access_denied', message: '无法访问 Agent 所需的程序或配置，请检查文件权限。'},
  AGENT_UNAVAILABLE: {reason: 'executable_unavailable', message: '无法启动 Agent 程序，请检查登记路径和运行环境。'},
  NATIVE_CONFIG_UNAVAILABLE: {reason: 'configuration_unavailable', message: 'Agent 的原生配置不可用，请检查登记的配置位置。'},
  NATIVE_FORK_UNAVAILABLE: {reason: 'native_fork_unavailable', message: '无法从所选消息前建立会话分支。本轮消息尚未发送，原会话历史保留。'},
  NATIVE_FORK_TIMEOUT: {reason: 'helper_timeout', message: '准备会话分支超时，本轮消息尚未发送，原会话上下文仍保留。可以重试编辑并重发。'},
  CANCELLED: {reason: 'cancelled', message: '本次操作已取消。'},
  NATIVE_PROVIDER_UNAVAILABLE: {reason: 'configuration_unavailable', message: 'Agent 选定的模型服务配置不可用，请重新加载 Agent。'},
  ENVIRONMENT_UNAVAILABLE: {reason: 'environment_unavailable', message: 'Agent 所需的认证环境不可用，请检查其原生配置。'},
  NATIVE_CONFIG_INVALID: {reason: 'configuration_invalid', message: 'Agent 的原生配置无法读取，请检查配置内容。'},
  NATIVE_CONFIG_UNPINNED: {reason: 'configuration_changed', message: 'Agent 的原生配置已经变更，请重新加载 Agent。'},
  VERSION_CONFLICT: {reason: 'configuration_changed', message: 'Agent 的配置已经变更，请重新加载 Agent。'},
  INVALID_CONFIG: {reason: 'configuration_invalid', message: 'Agent 的运行配置不完整或不兼容，请重新加载 Agent。'},
  MODEL_REQUIRED: {reason: 'model_required', message: 'Agent 未配置可用模型，请选择模型或设置其原生默认模型。'},
  SCOPE_DENIED: {reason: 'scope_denied', message: 'Agent 的工具或配置未通过当前运行范围检查。'},
  AUTH_REQUIRED: {reason: 'authorization_unavailable', message: '本轮会话的授权不可用。'},
  GRANT_REVOKED: {reason: 'authorization_unavailable', message: '本轮会话的授权已结束。'},
  ETIMEDOUT: {reason: 'runtime_timeout', message: '等待 Agent 响应超时。'},
};
const grokCauses: Record<string, {reason: string; message: string}> = {
  AUTHENTICATION_REQUIRED: {reason:'native_authentication_required',message:'请先在该执行用户下登录 Grok Build CLI（grok login）或配置 XAI_API_KEY，再重试。本轮消息未发送。'},
  NETWORK_UNREACHABLE: {reason:'network_unreachable',message:'无法连接到 Grok / xAI 服务，请检查执行节点的网络或代理设置后重试。本轮消息未发送。'},
  GROK_RATE_LIMITED: {reason:'grok_rate_limited',message:'已达到 Grok 每周使用额度或频率限制，请等待额度重置或升级套餐后重试。'},
  ACP_PROTOCOL_UNSUPPORTED: {reason:'acp_protocol_unsupported',message:'当前 Grok CLI 未提供已验证的 ACP v1 协议，本轮消息未发送。'},
};
const minimaxCauses: Record<string, {reason: string; message: string}> = {
  AUTHENTICATION_REQUIRED: {reason:'native_authentication_required',message:'请先在该执行用户下登录 MiniMax Code CLI（mcode）或配置认证信息，再重试。本轮消息未发送。'},
  NETWORK_UNREACHABLE: {reason:'network_unreachable',message:'无法连接到 MiniMax 服务，请检查执行节点的网络或代理设置后重试。本轮消息未发送。'},
  ACP_PROTOCOL_UNSUPPORTED: {reason:'acp_protocol_unsupported',message:'MiniMax Code CLI 未提供已验证的 ACP 协议，本轮消息未发送。'},
  ACP_PROTOCOL_ERROR: {reason:'acp_protocol_invalid',message:'MiniMax Code CLI 返回了无效的 ACP 消息，本轮交付状态需要核实；不会自动重发。'},
  ACP_FRAME_LIMIT: {reason:'acp_frame_limit',message:'MiniMax Code CLI 返回的单条 ACP 消息体积超出传输上限，连接已中断。'},
  ACP_REQUEST_TIMEOUT: {reason:'acp_request_timeout',message:'等待 MiniMax Code CLI 响应超时。'},
  RUNTIME_TRANSPORT_LOST: {reason:'runtime_transport_lost',message:'MiniMax Code CLI 进程在完成当前步骤前意外退出或断开连接。'},
};
const zcodeCauses: Record<string, {reason: string; message: string}> = {
  AUTHENTICATION_REQUIRED: {reason:'native_authentication_required',message:'请先在该执行用户下登录 ZCode CLI（zcode login）或配置 API Key，再重试。本轮消息未发送。'},
  NETWORK_UNREACHABLE: {reason:'network_unreachable',message:'无法连接到 ZCode 服务，请检查执行节点的网络或代理设置后重试。本轮消息未发送。'},
  ZCODE_RATE_LIMITED: {reason:'rate_limited',message:'ZCode 账号额度不足或触发限流，请检查账户余额或稍后重试。'},
  CONFIGURATION_ERROR: {reason:'configuration_invalid',message:'ZCode 模型或供应商配置无效，请检查 ZCode 本地配置与所选模型后重试。'},
  ZCODE_PROTOCOL_ERROR: {reason:'zcode_protocol_invalid',message:'ZCode app-server 返回了无效的协议消息，本轮交付状态需要核实；不会自动重发。'},
  ZCODE_FRAME_LIMIT: {reason:'zcode_frame_limit',message:'ZCode app-server 返回的单条消息体积超出传输上限，连接已中断。'},
  ZCODE_RPC_ERROR: {reason:'zcode_rpc_error',message:'ZCode app-server 执行请求时返回错误。'},
  SESSION_UNAVAILABLE: {reason:'native_session_unavailable',message:'ZCode 原生会话已失效或不可用，请重新开始会话。'},
  CONVERSATION_BUSY: {reason:'conversation_busy',message:'ZCode 会话当前正在处理另一条消息，请稍后重试。'},
  REQUEST_TIMEOUT: {reason:'runtime_timeout',message:'等待 ZCode app-server 响应超时。'},
  RUNTIME_TRANSPORT_LOST: {reason:'runtime_transport_lost',message:'ZCode app-server 进程在完成当前步骤前意外退出或断开连接。'},
};
const unavailable = new Set([
  'DSH executable unavailable.', 'Codex executable unavailable.', 'Claude executable unavailable.', 'MiniMax executable unavailable.', 'ZCode executable unavailable.',
]);
const busyReasons: Record<string, {reason: string; message: string}> = {
  lease_in_use: {reason: 'lease_in_use', message: 'DSH 运行目录仍被占用，暂时无法启动。'},
  owner_unverified: {reason: 'owner_unverified', message: '无法确认 DSH 旧进程已结束，运行目录暂时无法恢复。'},
  recovery_in_progress: {reason: 'recovery_in_progress', message: 'DSH 运行目录正在恢复，请稍后重试。'},
};
const forkReasons: Record<string, string> = {
  history_read_failed: '无法读取原会话历史，本轮消息尚未发送。请检查会话执行用户的历史读取权限；原会话上下文仍保留。',
  history_unavailable: '未找到可用于建立分支的原会话历史，本轮消息尚未发送，原会话记录保留。',
  anchor_not_found: '原会话历史中未找到这条消息的分支位置，本轮消息尚未发送。请重新选择分支位置；原会话上下文仍保留。',
  anchor_ambiguous: '无法唯一确认这条消息在原会话历史中的分支位置，本轮消息尚未发送，原会话上下文仍保留。',
  fork_copy_failed: '复制会话历史失败，本轮消息尚未发送。请检查会话运行主机的可用空间和写入权限；原会话上下文仍保留。',
  invalid_result: '会话分支准备结果未通过校验，本轮消息尚未发送，原会话上下文仍保留。可以重试编辑并重发。',
  helper_start_failed: '会话分支准备程序未能启动，本轮消息尚未发送。请检查会话运行环境；原会话上下文仍保留。',
  helper_timeout: causes.NATIVE_FORK_TIMEOUT.message,
};
const forkStages = new Set(['reading_history', 'locating_anchor', 'copying_history']);
const fallback: Record<RuntimeFailurePhase, {reason: string; message: string}> = {
  preparing_bridge: {reason: 'bridge_preparation_failed', message: '本轮会话的工具连接准备失败。'},
  forking_session: {reason: 'native_fork_preparation_failed', message: '准备会话分支时发生错误，本轮消息尚未发送，原会话上下文仍保留。'},
  checking_configuration: {reason: 'configuration_check_failed', message: '无法检查 Agent 的运行配置。'},
  preparing_agent: {reason: 'agent_preparation_failed', message: 'Agent 运行环境准备失败。'},
  starting_cli: {reason: 'agent_start_failed', message: 'Agent 程序启动失败。'},
  initializing_agent: {reason: 'agent_initialization_failed', message: 'Agent 初始化失败。'},
  restoring_session: {reason: 'native_session_restore_failed', message: 'Agent 无法恢复原生会话。'},
  validating_message: {reason:'message_preparation_failed',message:'准备消息时发生运行错误，具体交付状态以本轮结果为准。'},
  configuring_permissions: {reason:'native_permission_configuration_failed',message:'Agent 的原生权限设置失败，本轮消息尚未提交。'},
  submitting_message: {reason: 'message_submission_failed', message: '向 Agent 发送消息失败，本轮结果尚未确认。'},
  waiting_model: {reason: 'agent_response_failed', message: '等待模型回复时发生运行错误。'},
  running: {reason: 'agent_execution_failed', message: 'Agent 执行期间发生错误，本轮结果尚未确认。'},
};

export function runtimeFailure(error: unknown, context: {
  code: 'PERSISTENT_RUNTIME_FAILED' | 'DSH_SESSION_FAILED' | 'CODEX_SESSION_FAILED';
  provider: RuntimeFailureProvider;
  phase: RuntimeFailurePhase;
}) {
  const dsh = context.provider === 'dsh' ? dshFailureDiagnostic(error) : undefined;
  const record = error && typeof error === 'object' ? error as {code?: unknown; message?: unknown; reason?: unknown; stage?: unknown} : {};
  const zcodeClassified = context.provider === 'zcode'
    ? (classifyZcodeRpcError(error) ?? (typeof record.message === 'string' ? classifyZcodeText(record.message) : null))
    : null;
  const grokClassified = context.provider === 'grok'
    ? (classifyGrokRpcError(error) ?? (typeof record.message === 'string' ? classifyGrokText(record.message) : null))
    : null;
  // Native adapters intentionally replace spawn exceptions with these exact fixed strings.
  const code = typeof record.code === 'string' && (Object.hasOwn(causes, record.code) || (context.provider === 'zcode' && Object.hasOwn(zcodeCauses, record.code)) || (context.provider === 'grok' && Object.hasOwn(grokCauses, record.code))) ? record.code
    : zcodeClassified ?? grokClassified ?? (typeof record.message === 'string' && unavailable.has(record.message) ? 'AGENT_UNAVAILABLE' : undefined);
  const fork = code === 'NATIVE_FORK_UNAVAILABLE' || code === 'NATIVE_FORK_TIMEOUT';
  const forkReason = fork && typeof record.reason === 'string' && Object.hasOwn(forkReasons, record.reason) ? record.reason : undefined;
  return {
    type: 'crossnode.error' as const,
    code: context.code,
    diagnostic_version: 1 as const,
    provider: context.provider,
    phase: context.phase,
    ...(code ? {underlying_code: code} : {}),
    ...(fork && typeof record.stage === 'string' && forkStages.has(record.stage) ? {fork_stage: record.stage} : {}),
    ...(context.provider === 'dsh' && (code === 'BUSY' || code === 'DSH_HOME_BUSY')
      && typeof record.reason === 'string' && Object.hasOwn(busyReasons, record.reason)
      ? busyReasons[record.reason] : forkReason ? {reason: forkReason, message: forkReasons[forkReason]} : context.provider === 'minimax' && code && Object.hasOwn(minimaxCauses, code) ? minimaxCauses[code] : context.provider === 'zcode' && code && Object.hasOwn(zcodeCauses, code) ? zcodeCauses[code] : context.provider === 'grok' && code && Object.hasOwn(grokCauses, code) ? grokCauses[code] : code ? causes[code] : fallback[context.phase]),
    ...(error instanceof AntigravityToolPolicyError ? { message: error.message } : {}),
    ...dsh,
  };
}
