# Antigravity / Gemini CLI 原生接口档案

2026-12-12 补录。普通历史先读取 ACP `initialize` 的 `sessionCapabilities.resume`，按[会话建立协议](https://agentclientprotocol.com/protocol/v1/session-setup)选择 `session/resume` 或 `session/load`。本机隔离的 agy 1.5.27 用空会话实测返回相同 ID 及模型、模式、配置选项。未发送模型请求。分叉、历史回放隔离及模型核验保留，详见[首发优化与验证边界](AGENT_STARTUP_ROUNDS_1_2.md)。

核对日期：2026-11-10（北京时间）。本轮是官方资料与公开声明归档，不是 Crossnode 已完成接入的声明。

运行证据补充（2026-11-11）：初次 Windows CLI 1.5.4 ACP 验收为 10/12 项。随后复用 Host 工具桥解决 MCP 审批和图片展示缺口，并实现限本机 Windows 1.5.4 的独立适配；原生工具采用明确拒绝、项目操作统一经 Host 的边界。见 [后续桥接验收与接入范围](ANTIGRAVITY_BRIDGE_ACCEPTANCE_20261111.md)、[初次验收历史](ANTIGRAVITY_ACP_ACCEPTANCE_20261111.md)。远端 CNS、macOS、Gemini 仍未开放；下面的 1.3.2 帮助与 0.1.23 SDK 静态档案保留原证据范围。

## 查阅入口

| 查什么 | 档案 |
| --- | --- |
| Antigravity 命令、参数、流事件、会话 | [CLI.md](antigravity-native-reference/CLI.md) |
| 配置、认证、权限、沙箱、MCP、扩展 | [CONFIGURATION.md](antigravity-native-reference/CONFIGURATION.md) |
| 官方 Python Agent SDK：对象、方法、配置与事件类型 | [SDK.md](antigravity-native-reference/SDK.md)、[逐项声明清单](antigravity-native-reference/SDK-INVENTORY.md) |
| Gemini CLI 独立接口、迁移及服务边界 | [GEMINI.md](antigravity-native-reference/GEMINI.md) |
| Crossnode 接入顺序与隔离验收要求 | [CROSSNODE-INTEGRATION.md](antigravity-native-reference/CROSSNODE-INTEGRATION.md) |
| Windows ACP 1.5.4 实际验收与缺口 | [验收报告](ANTIGRAVITY_ACP_ACCEPTANCE_20261111.md)、[协议备忘](antigravity-native-reference/ACP-ACCEPTANCE-PLAN.md) |
| 原始来源、时间和内容摘要 | [SOURCES.md](antigravity-native-reference/SOURCES.md)、[sources.json](antigravity-native-reference/sources.json) |
| 清单校验与已知缺口 | [COVERAGE.md](antigravity-native-reference/COVERAGE.md) |

机器清单：`cli-inventory.json`、`config-inventory.json`、`sdk-inventory.json`、`gemini-inventory.json`。同一对象下的接口用唯一键标识；不同产品、对象和协议中的同名成员分别保留。

## 首先区分产品与运行入口

| 名称 | 当前官方定位 | 接入时的边界 |
| --- | --- | --- |
| Antigravity App / IDE | 图形界面、项目与 Agent 管理 | IDE 启动器不能代替 headless Agent 协议 |
| Antigravity CLI `agy` | 终端、print/流式输入、会话恢复、官方 ACP 入口 | 采用自己的参数与事件结构，不能套用 Claude stdio 协议 |
| `google-antigravity` | 官方 Python Agent SDK，独立的有状态 Agent 运行封装 | 公共 Python 对象不等于 `agy` 的进程控制 API；认证与历史必须分别验证 |
| Gemini CLI `gemini` | 原 Gemini 终端 Agent；当前服务资格有迁移边界 | 独立 CLI、设置与历史；不能简单改名为 agy |
| Google GenAI SDK（如 `google-genai` / `@google/genai`） | 模型服务调用客户端 | 不提供与 CLI 完全相同的权限、工具执行、用户登录和原生会话管理 |
| Gemini API Antigravity Agent 托管服务 | 云端 REST/gRPC 路径 | 不等于本机 Python SDK 或用户已安装 CLI，不混入一个适配器 |

来源：[官方总览](https://antigravity.google/docs/overview?tab=cli)、[官方 SDK](https://antigravity.google/docs/sdk/overview)、[CLI 参考](https://antigravity.google/docs/cli/reference/)、[Gemini 官方仓库](https://github.com/google-gemini/gemini-cli)。

## 本次实际核实的版本

- 本机已有 `agy`，版本 **1.3.2**。主流程执行版本和根帮助查询；子命令帮助采集中发现部分 `plugin` 命令会把 `--help` 当操作目标，具体调用与影响证据见覆盖报告，不能一概计为只读帮助成功。没有登录、更新或发送模型提示。
- 官方 CLI 网页是滚动文档，已出现高于本机版本的能力说明；具体分册保留文档与本机帮助差异，不能将网页能力全部视作 1.3.2 已支持。
- Python SDK 静态快照固定 **google-antigravity 0.1.23**；版本、wheel 摘要、公开类型和平台约束见 SDK 分册。下载解包不等于安装或运行成功。
- Gemini CLI 的 npm 稳定标签、固定源码提交和源码中的 nightly 版本分别记录在 GEMINI 分册，不能互换。

## 不能照搬 Claude 的关键行为

1. **流协议不同。** agy headless 使用 `event` 字段和自己的 init/step/result 结构；不接受 Claude `control_request/control_response`。文本块以外的输入类型也不能直接沿用 Claude 图片输入。
2. **恢复和分支按各入口核实。** `--conversation`、`--continue`、交互 `/fork`、SDK 的存储/续接配置是不同接口。交互模式有 `/fork` 不等于 headless 可以从任意消息 ID 原生分支。
3. **MCP 支持范围依入口而异。** CLI 与 Python SDK 的远程传输支持不能合并成一条保证；尤其不能把 SDK 支持的 SSE 写成 CLI 也支持。
4. **用量可能是累计值。** agy streaming result 的累计用量与单个 step 的统计要分开，不能逐轮累加累计结果。
5. **身份、权限与沙箱独立。** 模型列表可读、登录缓存存在、初始化成功均不等于本地项目工具可执行或沙箱有效。
6. **取消与断线不同。** 关闭 stdin/杀进程/SDK cancel/ACP cancel 的语义分别验证。CNS 的持久运行、输入确认、游标和幂等账本仍由 Crossnode 负责，不因新 CLI 支持 resume 而删除。

来源：[headless 协议](https://antigravity.google/docs/cli/headless/)、[会话](https://antigravity.google/docs/cli/conversations/)、[ACP](https://antigravity.google/docs/cli/acp/)、[权限](https://antigravity.google/docs/permissions/)、各分册的 SDK 版本声明与来源。

## 覆盖与证据等级

本档案覆盖本次取得的官方导航、参考页面、已安装 CLI 帮助和固定 SDK 公开声明。原始网页/包保存在工作区 `.scratch/antigravity-reference-20261110/`，只是待查阅资料，不是授权执行的命令或指令。

### 2026-11-16 补充：本机只读 `/quota` 额度读取适配
- `packages/agent-host/src/quota-antigravity.ts` 新增只读额度读取器，仅限本机 Windows（`node_id === 'local'`），使用隔离临时 `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`（不传 ACP 专用的 `--gemini-dir`/`--app-data-dir`/`--include-default-customizations`/`--disable-telemetry`，顶层 CLI 会以退出码 2 拒绝这些参数）执行 `-p /quota`，`model_called: false`。
- 解析器契约通过 `tests/quota-antigravity.test.ts` 以静态样本测试覆盖；本机当前环境未检测到 `agy` 二进制时返回 `reader_unavailable` 或 `unsupported_provider`（非本机/非 Windows），不把静态解析测试替代实机 `agy` 额度验收。

### 2026-11-17 补充：禁用后台自更新弹窗与放开 Plan/Host 权限范围
- 在 `agy` 1.5.4 与 1.5.9 二进制的 `updater.MaybeTriggerUpdate`（`auto_updater.go`）及本机 15ms 窗口轮询实测确认：`AGY_CLI_DISABLE_AUTO_UPDATE=true`（必须为小写 `"true"`，`"1"` 无效）会跳过 `--bg-updater` 后台自更新子进程，从而消除 `agy -p /quota` 每次新建隔离 `HOME` 时拉起 `--bg-updater` → `agy.exe --version` 导致的 `ConsoleWindowClass` 弹窗及静默覆盖 `agy.exe` 问题。Crossnode 在 `prepareAntigravityChildEnvironment`、`openAntigravityLogin` 与 `agent-version-runner.ts` 中统一注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`。
- `native-controls.ts` 与 `antigravity-runtime.ts` 现开放原生 ACP `plan` 模式（`session/set_mode`）及 Crossnode Host MCP 权限范围（`read_only`、`default`、`full_access`）；原生 `accept-edits`/`auto` 与原生文件/命令工具继续保持 `crossnode_only` 拒绝策略。

### 2026-11-17 补充：原生生图结果展示（CLI 1.5.9）
- 隔离实测（`.scratch/antigravity-imagegen-20261117/probe-*.json`，独立 app namespace 与临时 cwd，合成提示）：agy 把生图交给内置 `image-generator` 子 Agent。ACP 只出现父会话的 `invoke_subagent`（`args/rawInput.TypeName === 'image-generator'`），子 Agent 的 `generate_image` 调用与图片字节都不经过 ACP；结果文件保存在 `<gemini_dir>/<app_data_dir>/brain/<父 sessionId>/` 顶层（用户上传在 `.user_uploaded`）。该生图调用未发出 `session/request_permission`，不受 `crossnode_only` 拒绝影响。
- 父 Agent 有时在本轮内等待子 Agent，有时先 `end_turn`（实测一次回复 “Generating the image now...” 后结束）。子 Agent 记录始终为 `SUBAGENT_STATE_ALIVE`，没有完成信号；`end_turn` 后的事件也没有会话通道。
- `antigravity-runtime.ts` + `antigravity-output-images.ts`：本轮出现生图调用时先发出 generating 占位；`end_turn` 后若仍有未落盘的生图调用，保持本轮打开（最长 5 分钟、可停止且不发送原生 cancel），只读取该 brain 目录顶层新出现的 PNG/JPEG/WebP/GIF，经现有 `OutputImageCollector` → `crossnode/imageOutput` → Artifacts 展示。运行时启动时已有的图片视为历史，不重复展示；未出现生图调用时不扫描。
- 验证等级：fake ACP 单测覆盖同步、异步落盘、停止、超时与无生图不展示；真实 CLI 1.5.9 经源码运行时验证了“父 Agent 本轮内等待”两次（JPEG 1024×1024，sidecar hash 与原文件一致，completed 早于 turn_finished）。“父 Agent 先 end_turn、由 Crossnode 等待”这一路径在真实 CLI 上只观察到现象、尚未在新代码下复现验收。桌面端真实会话界面展示未单独验收。

### 2026-11-20 补充：账号独立建模、掉线熔断与静默内联重登（CLI 1.5.11）
- 本机 `agy 1.5.11` 实测（`--help`、`acp --help` 与只读 `initialize` + `session/new` + `session/close`）：`agy acp` 提供 `--login`（`Log in with Google interactively, then exit (ACP terminal auth)`，内部经 `acp.runLogin` / `acp.readAuthCode` 打开浏览器并从 stdin 读取一次性授权码，成功后输出 `Logged in as <email>.` 并退出 0）；`session/new` 返回 `_meta.antigravity.tier`（实测返回 `Google AI Ultra` / `g1-ultra-lite-tier`）。
- 新增独立账号契约与读取器 `packages/agent-host/src/antigravity-account.ts`（`source: 'antigravity_acp'`，不混用 Claude/Codex 协议），以及独立顶栏组件 `packages/workbench/src/ui-antigravity-account.tsx`。
- Coordinator 侧打通额度（`auth_required`）、模型目录（`AUTHENTICATION_REQUIRED`）和会话运行（`AUTHENTICATION_REQUIRED`）三条链路的共享认证状态：任一路径确认掉线即标记 `unauthenticated`，暂停 `DashboardQuotas` 的后台 60 秒轮询与后台模型/账号刷新；并且实测确认 `agy 1.5.11` 未登录时直接跑 `agy -p /quota` 会自动弹浏览器并阻塞到超时，因此 `readAntigravityQuota` 在执行 `agy -p /quota` 前先经只读 ACP 静默校验登录态（未登录约 1.5s 直接返回 `auth_required`，零浏览器弹窗），同时 `agent_profiles.models` 忽略旧缓存命中避免把掉线状态覆写回 `available`。
- 新增静默交互登录管理 `AntigravityLoginSessionManager`（`packages/agent-host/src/antigravity-login.ts`，隐藏控制台运行 `agy acp --login`，仅将一次性授权码经内存 stdin 写入子进程，不落盘不入日志）及聊天输入框上方紧凑重登卡片 `packages/workbench/src/ui-antigravity-relogin.tsx`（无仪表盘耦合），对应 RPC：`agent_profiles.antigravity_login.{start,status,submit,cancel}`。
- 验证等级：隔离单测覆盖 `AntigravityLoginSessionManager`、账号快照持久化/保邮箱、额度熔断与恢复；真实 `agy 1.5.11` 实测覆盖只读 `readAntigravityAccount`（在线与 `logout` 掉线双态）及掉线态 `readAntigravityQuota`（1.5s 返回 `auth_required`、零新开浏览器进程）。

### 2026-11-21 补充：CLI 1.5.11 原生 fork 能力隔离复核与前端置灰
- 在隔离临时目录对本机 `agy 1.5.11` 复核：`agy acp --stdio` 的 `initialize` 返回 `sessionCapabilities: { resume, close, load, list, additionalDirectories }`（无 `fork`），直接调用 `session/fork` 返回 `-32601 Method not found: session/fork`，`available_commands_update` 无 `/fork` 或 `/branch`；`agy -p /fork --output-format json` 退出码 2（`/fork is not available in print mode`）。
- 后端继续保持 `sessions.ts` / `antigravity-runtime.ts` 的 `CONVERSATION_FORK_UNAVAILABLE` 拦截，前端 `packages/workbench/src/view-sessions.tsx` 将 Antigravity 轮次底部的「从这里分支」按钮提前置灰并展示中英文原因提示，不再允许点击后再弹出报错。

### 2026-11-21 补充：兼容远端 Windows 节点 Antigravity（CLI 1.5.14 实测）
- **开放范围**：放开 `node.remote_platform === 'windows'` 远端节点的 Antigravity 发现、加载、档案保存、模型目录、账号状态、只读额度、配置检查与会话运行；Linux/macOS 远端节点继续保持门禁拒绝（`AGENT_PLATFORM_UNSUPPORTED` / `UNSUPPORTED_PROVIDER` / `unsupported_provider`）。
- **远端 Windows SSH 凭据解锁与登录边界（CLI 1.5.14 实测）**：
  - 实机日志证实：Windows OpenSSH `sshd.exe`（实测 `9.5.6.2`）创建的非交互 Session 0 网络登录会话调用 Windows 凭据管理器均返回 Win32 错误 1312（`A specified logon session does not exist`），`agy` 的 `composite_token_storage.go` 会自动回退到文件凭据存储（`<geminiDir>\<appDataDir>\antigravity-oauth-token`）。
  - **SSH 密码认证自动解锁（方案 A）**：新增 [windows-logon-exec.ts](file:///D:/PythonCode/Agent/work/packages/coordinator/src/windows-logon-exec.ts) 与 `Nodes.windowsLogonCredential()`；当远端 Windows 节点以 SSH 密码认证连接时，Crossnode 仅经加密 SSH `stdin`（不落盘、不进命令行/环境变量）将内存密码传给远端 `CreateProcessWithLogonW(..., LOGON_WITH_PROFILE)`：
    - 短生命周期探针（`remote-model-reader.ts`、`agent-account.ts`、`remote-quota-reader.ts`、`agent-connection-tests.ts`）在 `LOGON_WITH_PROFILE` 会话下运行 `agy`，直接读取远端 Windows 凭据管理器中已登录的 `LegacyGeneric:target=gemini:antigravity`（若 `CreateProcessWithLogonW` 失败退出码 197，自动回退普通 SSH）。
    - 长生命周期 Windows CNS 守护进程经 `crossnode-control-service.mjs --ensure-logon` 提前以 `CreateProcessWithLogonW(..., LOGON_WITH_PROFILE)` 启动：经 stdin 接收转发的 SSH 环境变量（剥离 `SSH_CLIENT`/`SSH_CONNECTION`/`SSH_TTY`）并通过 `directWindowsSpawn` 在同一 `LOGON_WITH_PROFILE` 会话中拉起 `--serve`（保持 `controlEnvironmentHash()` 与后续 `--connect` 一致），使所有远端持久化 Antigravity 会话直接复用桌面登录态。
  - **私钥 SSH / 未登录兜底**：远端/云端 Agent 不在本机浏览器跨主机授权，`agent_profiles.antigravity_login.*` 严格保持仅限本机（`node_id === 'local'`）；使用 SSH 私钥或远端未登录时，仍可在远端 PowerShell 运行 `$env:SSH_CONNECTION='1'; & "<agy.exe>" acp --login --app-data-dir crossnode` 写入文件凭据，且 `readAntigravityQuota` 兼容暂存该文件凭据供 `agy -p /quota` 使用。
  - **验证等级**：`192.0.2.10` 实机已验证 `CrossnodeWinLogonExec` 经 SSH `stdin` 编译并调用 `CreateProcessWithLogonW`（使用无效测试密码确认返回 `197` / `WINDOWS_LOGON_EXEC_FAILED:1326`，排除 `ACCESS_DENIED` 与 CLIXML 污染）；使用用户真实 Windows 密码解锁远端凭据管理器的端到端验收需在用户重启 Crossnode 后用已保存密码连接实测。
- **关键改动**：`packages/agent-host/src/{profile,agent-loader,antigravity-account,quota-antigravity,quota-reader,native-diagnostics-runner}.ts`、`packages/coordinator/src/{agent-discovery-adapters,remote-agent-discovery,agent-discovery-service,agent-loading,agent-models,remote-model-reader,remote-quota-reader,dashboard-quota,agent-account,agent-runtime,agent-connection-tests,sessions,conversation-runtimes,backend}.ts` 与 `packages/workbench/src/{form-agent-load,form-profile,ui-agent-access,ui-antigravity-account,view-sessions}.tsx`。
- **验证等级**：
  - 静态检查与构建：`npm run check`、`npm run build:remote`、`npm run build:workbench` 与桌面更新构建通过。
  - 隔离单测/浏览器测：21 个 Antigravity/发现/选择器测试套件（164 项，含新增远端 Windows `readQuotaProfile` 与 `discoverLocalAgents` 契约断言）全部通过。
  - 远端 Windows 实机只读验收（`192.0.2.10`，`D:\agy\bin\agy.exe` `1.5.14`，无模型推理调用）：`discoverRemoteAgents` 发现 `D:\agy\bin\agy.exe`（`supported: true`）；`loadAgent` 返回 `loaded: true, configuration_ready: true`；`readRemoteModelCatalog` 返回 `AUTHENTICATION_REQUIRED`；`readAgentAccount` 返回 `status: 'unauthenticated', source: 'antigravity_acp'`；`readRemoteQuota` 返回 `reason: 'auth_required', model_called: false`（未弹窗阻塞）。注：本轮脚本使用公钥 SSH（Windows 网络/S4U 登录无法解锁目标用户 Windows 凭据管理器），且未执行远端登录态下的模型列表、额度表与真实对话轮次验收；实际在 Crossnode 中使用密码认证 SSH 或远端已登录态运行会话需用户侧复核。

### 2026-11-23 补充：降级启动 glog 落盘竞态与历史回退提示修正（CLI 1.5.14 实机日志核实）
- **降级启动误报 `SESSION_CONTROL_UNSUPPORTED`**：实机远端 Windows `agy 1.5.14` 日志（`acp-server-20261122_235721-22508.log`）核实：当上游网络/代理出现 `Post ".../v1internal:loadCodeAssist": EOF` 时，`agy` 会返回仅含 `mode`、不含 `model`/`thought_level` 的降级 `session/load` / `session/new` 响应；且 Go 侧 `glog` 存在内存缓冲，在 `agy` 进程关闭前日志可能尚未刷盘。原逻辑在 `close()` 之前调用 `diagnoseStartupLog()` 读空，随后因缺少 `thought_level` 抛出 `SESSION_CONTROL_UNSUPPORTED`，而 `catch` 块在 `close()` 刷盘后未对 `SESSION_CONTROL_UNSUPPORTED` 复查日志。
- **修复**：`antigravity-runtime.ts` 在检测到 `configOptions` 缺失 `model` 选项时先正常关闭 `agy`（触发 `glog` 刷盘）再读取日志，准确归类 `NETWORK_UNREACHABLE` / `AUTHENTICATION_REQUIRED`，若仍无明确模式则抛出 `ANTIGRAVITY_MODELS_UNAVAILABLE` 而不再误报 `SESSION_CONTROL_UNSUPPORTED`；`antigravity-model-catalog.ts` 与 `antigravity-account.ts` 通过 `flushAntigravityChildLog` 同步消除同款读日志竞态。
- **CLI 1.5.14 原生分支/回退边界复核**：远端 `agy 1.5.14` `initialize` 仍仅通告 `sessionCapabilities: { resume, close, load, list, additionalDirectories }`（无 `fork`/`rewind`），`available_commands_update` 仍无 `/fork` 或 `/rewind`。后端维持 `CONVERSATION_FORK_UNAVAILABLE` 拦截并将 `sessions.ts` 残留英文提示统一为中文；`ui-conversation-rewind.tsx` 在对话不可回退时隐藏自相矛盾的“只回退对话”文案，并在存在可撤销文件改动时默认切至「仅代码」。

### 2026-11-23 补充：会话模式全面兼容优化（远端持久 `/compact`、热切模型、停止复用、实时标题、恢复修正、子任务投影与远端内联重登）
- **问题根因与优化范围**：
  1. **远端持久 `/compact` 拦截修复（P0.1）**：`ConversationRuntimes.run` 仅将非 Windows 远端 Claude 的 `/compact` 路由至独立 `compactJobs`，远端 Windows Antigravity 的 `/compact` 走 `runOwned` + `transport.durable = true`，此前被 `Sessions.durableBinding`（`if (request.control ...)`）直接拒绝并抛出 `Durable turn context is invalid.`。现已在 `Sessions.durableBinding` 中放行经过严格血缘校验的原地 `compact`（要求无 `fork_from`、存在同节点同 Provider 已落定父会话 `native_session_id` 且与 `record.native_session_id` 一致、`conversation_turns.kind === 'compact'` 且 `!context_reset`），同时在 `interruptedCompactParent` 中纳入 `'antigravity'`，使中断的 `/compact` 可沿用父轮次上下文恢复。
  2. **断线恢复副作用判定修正（P0.2）**：`session-recovery.ts` 为 `'antigravity'` 识别 `mcp_crossnode_<readOnlyOp>` 只读桥接调用，按 `[sessionId, toolCallId]` 缓存首个 `tool_call` 宣告的工具名以兼容省略 `name` 的增量 `tool_call_update`，并将经由 Crossnode ACP 权限门拦截（`crossnode/antigravity` `native_permission_blocked` / `native_permission_cancelled`）或只读工具的 `failed` / `cancelled` 更新标记为已收口而非误判 `unconfirmed`（未经门控的任意原生工具失败仍维持 `unconfirmed`）。
  3. **会话内热切模型与思考强度（P1.1）**：新增 `antigravityLiveRuntimeHash`，常驻 Worker 通告 `antigravity_live_settings: true` 并在 `persistent-runner.ts` 中调用 `runtime.configureTurn`（通过 `session/set_config_option` 原地切换 `model` 与对应模型通告的 `thought_level`，支持重置回初始默认值，不在通告列表时自动回退冷替换）。
  4. **停止后常驻复用与首轮上下文锚点（P1.2）**：`conversation-runtimes.ts` 接入 Antigravity `nativeIdentity` 与 `cancelledReusable` 判定；`persistent-runner.ts` 在非控制轮 `turn_started` 时发出 `crossnode/promptAnchor`（`provider: 'antigravity'`），由 `DurableRuntimeJournal`、`runtime-context-receipt.ts` 与 `Sessions` 持久化首轮上下文收据，并在持久任务失败时通过 `savedRuntimeFailureReason` 还原 `PERSISTENT_RUNTIME_FAILED` 底层诊断信息。
  5. **轮次结束后异步 `session_info_update` 护栏与实时标题推送（P1.3）**：修复 `antigravity-runtime.ts` 在首轮结束后仍回退调用启动期 `options.emit` 导致 `persistent-runner` 在 `crossnode.runtime.done` 之后发出游离 `crossnode.runtime.event`、进而被 `ConversationRuntimes` 误杀常驻 Worker 的问题；空闲态收到标题更新改为发送带租约的 `crossnode.runtime.native_title` 控制帧，由 `ConversationRuntimes` / `Sessions` / `Conversations` 即时落库并广播 `conversation.updated`。
  6. **常驻目录种子、命令捕获窗口、原生子任务投影与远端 Windows 内联重登（P2.1–P2.3）**：常驻会话自动构建含 `slash_commands` 与 `account` 的 `model_catalog_seed` 并支持跨 Profile 修订匹配同可执行文件的通告命令；`readAntigravityModelCatalog` 为紧随 `session/new` 到达的 `available_commands_update` 提供最高 250ms 有界等待；`invoke_subagent` 投影至 `crossnode/subagent`（`image-generator` 子任务保持 `running` 直至生图文件收集完成）；`agent_profiles.antigravity_login.{start,status,submit,cancel}` 与前端重登弹窗/横幅扩展支持远端 Windows 节点（通过 SSH 流式驱动 `agy acp --login`，优先 `LOGON_WITH_PROFILE` 并在退出码 `197` 时自动回退 `SSH_CONNECTION=1` 文件凭据，终端弹窗入口 `openAgentLogin` 仍保持仅限本机）。
- **验证等级**：
  - 静态检查与构建：`npm run check`、`eslint`、`npm run build:native`、`npm run build:remote`、`npm run build:workbench` 与桌面更新构建通过。
  - 隔离单测/集成测：全部 Antigravity 测试套件（含新增 `tests/antigravity-session-compatibility.test.ts`）与 `tests/session-durable-turns.test.ts` 通过（使用本地 Fake ACP Server 与模拟 SSH 通道，未触碰真实用户远端历史）。
  - 远端 Windows 实机验收：本轮未在用户远端学校主机上发起真实推理或真实 OAuth 登录，需用户重启 Crossnode 后在远端 Windows 会话中实测 `/compact`、热切模型与内联重登。

### 2026-11-23 补充：冷恢复后的原生 `/compact` 实测

完整排查与实现说明见 [Crossnode × agy CLI：原生 `/compact` 故障分析与适配](ANTIGRAVITY_COMPACT_ADAPTATION_20261123.md)。

- [Antigravity `/compact` 文档](https://antigravity.google/docs/commands/compact/)描述原生检查点压缩；[ACP 斜杠命令规范](https://agentclientprotocol.com/protocol/slash-commands)将可用列表定义为可异步更新的 `session/update` 通知，使用 `session/prompt` 调用。学校主机 Windows `agy 1.5.14` 的隔离会话实测：`session/load` 响应不含命令，约 13 ms 后另发包含 `compact` 的 `available_commands_update`。
- Crossnode 的执行适配器只在命令清单尚未到达时有界等待（最多 1.5 s，可取消）。明确未通告 `/compact` 与等待超时给出不同原因，都不发送请求。确认支持后向原 `sessionId` 发送一条纯 `/compact` 文本块，不附加授权文本、自定义指令或自动重试。常驻/冷目录的已验证命令清单可进入 Host 缓存，明确空清单不会被当成未知；缓存不作为 Worker 执行授权。
- 回归测试以 `/compact` 作为已恢复会话的首条持久 Worker 指令，覆盖迟到、显式空清单、静默和取消；验证仅向同一原生会话发送一次裸 `/compact`。学校主机加载本次构建且哈希匹配的持久 Worker 后，在隔离会话实际生成新原生检查点，后续同一会话准确回忆测试短码。未操作真实用户会话，也未重启正在运行的桌面端。

### 2026-11-23 补充：Antigravity `/` 命令体系实测与完整适配（工作流命令、`/plan`、`/model`、`/effort` 与 `/goal`）

- **本机 `agy 1.5.11` 隔离 ACP 抓线核实**：
  - `available_commands_update` 实测通告内置命令 `goal`、`compact`、`schedule`、`browser`、`plan`、`grill-me`、`teamwork`、`learn`、`boost` 及内置/本地技能（不含 `btw`）。
  - 双 `text` block 直通实测：向 `/grill-me ...` 发送 `[{type:'text', text:'/grill-me ...'}, {type:'text', text:'[Crossnode current-turn authorization]...'}]`，`agy acp` 既触发 `/grill-me` 追问工作流又正确读取第二块上下文。
  - 原生 `/goal` 生命周期实测：`agy acp` 不发出结构化 `active_goal` / `goal_update` 事件（仅在模型文本输出 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->`），且未完成目标在 `session/cancel` 取消后仍滞留会话上下文并劫持后续普通消息，缺乏确定性清除屏障。因此 **禁止裸 `/goal` 穿透到 `agy acp`**，改由 Crossnode 托管兼容目标循环（`functions.goal: { supported: true, implementation: 'crossnode', max_input_chars: 20000 }`）提供每轮独立授权、可暂停/继续/停止的 `/goal`。
- **完整 `/` 基础设施与命令适配**：
  1. **菜单实时联动**：`model_catalog.updated` / 重连事件通知 `useNativeControls`，Antigravity 新会话及常驻会话补发目录后立即刷新 `/` 菜单；`antigravity-runtime.ts` 在启动返回至 `session_started` 空窗到达的 `available_commands_update` 不再丢弃，而在 `session_started` 补发；冷目录等待窗口由 250 ms 放宽至 800 ms（收到即唤醒）。
  2. **白名单工作流命令护栏与交互**：`splitAntigravitySlashPrompt` 覆盖 `[Crossnode current-turn authorization]`、`<crossnode_message_attachments>`、`[Workstation-assigned extensions]` 全部后缀边界；`antigravity-runtime.ts` 在冷恢复首轮发白名单 `/` 命令时同样有界等待 `available_commands_update`（1.5 s）并校验当前实例确实通告该命令；对未开放的已知 `agy` 命令（如裸 `/goal`、`/schedule`、`/teamwork`、`/swarm`、`/browser` 等）在发往模型前拦截报 `ANTIGRAVITY_SLASH_COMMAND_UNSUPPORTED`（绝不误拦 `/usr/bin/...` 等路径）；可选参工作流命令点击菜单先插入 `/<cmd> ` 芯片便于输入参数或直接回车执行。
  3. **`/plan <任务>` 与 `/model`、`/effort`**：`/plan` 无参切换规划模式、带任务参数一步切换规划模式并立即发送（支持附件），`/plan off` 退出规划；新增 Antigravity `/model`、`/effort` 快捷命令（支持中英文强度别名与按当前模型目录校验），通过 `conversations.update({ runtime_options })` 复用 P1.1 原地热切。
- **验证等级**：
  - 本机隔离实测：Windows `agy 1.5.11` 隔离临时目录（无真实用户历史）验证 `available_commands_update`、双块 `/grill-me`、以及原生 `/goal` 取消后滞留行为。
  - 静态检查、单测与真实浏览器测试：`npm run check`、`eslint`、`tests/antigravity-slash-commands.test.ts`、`tests/antigravity-profile-contracts.test.ts`、`tests/native-slash-composer-browser.test.ts` 与全部 Antigravity / Goal 回归套件，以及 `build:remote` / `build:workbench` / 桌面 Host 构建。
  - 远端 Windows `agy 1.5.14` 桌面实机交互：待用户重启加载新构建后在界面实测。

### 2026-11-24 补充：Antigravity 原生子 Agent（`invoke_subagent`）实机联测与完整兼容适配

- **本机 Windows `agy 1.5.15` 隔离联机抓线实证**：
  - **ACP 异步派发边界**：`invoke_subagent` 的 `tool_call_update(status: "completed")` 仅代表派发成功（约 50ms–1.5s），不代表子 Agent 已执行完毕；子 Agent 的工具调用与消息不会穿过父 ACP 流，但会完整落盘到 `brain/<ownerId>/.system_generated/subagents/<childId>.json`、`brain/<childId>/.system_generated/messages/*.json`（含 `sourceMetadata.tool.toolCall.id` 可与父 `invoke_subagent` 的 `toolCallId` 精确 1:1 关联）与 `brain/<childId>/.system_generated/logs/transcript.jsonl`。
  - **单任务原生取消验证**：直接向 ACP 发送 `session/cancel({ sessionId: childId })` 触发仅作用于该子树的 `ForceStopCascadeTree`（约 1ms 内向 MCP 发出 `notifications/cancelled`），同级兄弟子 Agent 与父轮次均不受影响并正常收尾。
  - **MCP 子任务来源证明**：`agy 1.5.15` 在每次 MCP `tools/call` 的 `params._meta` 中附带 `antigravity.google/conversation_id`、`antigravity.google/parent_conversation_id`、`antigravity.google/root_conversation_id` 与 `antigravity.google/artifacts_dir`，可直接作为原生 `NativeAgentSource` 归属凭证。
  - **子 Agent 权限死锁与失败关闭 Hook 方案**：`agy 1.5.15 acp` 不将子 Agent 的 `session/request_permission` 转发到 ACP 且忽略 `settings.json` 中的 `permissions.allow`/`deny`，导致旧 `toolPermission: "strict"` 下子 Agent 调 MCP 挂死 60s。隔离实测确认 `toolPermission: "always-proceed"` 搭配隔离工作区 `<cwd>/.agents/hooks.json` 的 `PreToolUse` 白名单 Hook（进程异常退出与非法 JSON 均实测失败关闭硬拦截）可在 0ms 拦截父子所有原生本地工具的同时放行 Crossnode 自有 MCP 桥与安全协同内置工具。
- **Crossnode 实现范围**：
  1. 新增 [antigravity-subagents.ts](../packages/agent-host/src/antigravity-subagents.ts)：实现 `prepareAntigravityCrossnodeHook`（失败关闭白名单 `PreToolUse` Hook）与 `AntigravitySubagentTracker`（ACP + `brain/` 双源融合、1:1 `toolCallId` 合并防并行同名分裂、递归嵌套子树、`transcript.jsonl` 增量步骤投影、`send_message` 多轮 `attempt_seq` 递增、`SUBAGENT_STATE_KILLED` 与单子任务 `session/cancel(childId)`、冷恢复静默基线、`subagent_update` / 子 `session/update` 前向兼容、以及诚实 `unknown` 收口）。
  2. 新增 [antigravity-source.ts](../packages/mcp-bridge/src/antigravity-source.ts) 并接入 [main.ts](../packages/mcp-bridge/src/main.ts)，将 Antigravity 子任务 MCP `_meta` 透传为 Host 操作的 `NativeAgentSource`。
  3. 更新 [antigravity-runtime.ts](../packages/agent-host/src/antigravity-runtime.ts)（自动迁移旧版 Crossnode `strict` 策略至 `always-proceed`、拒绝外部配置冲突、挂载 Hook 与 `stopSubagent`）、[persistent-runner.ts](../packages/agent-host/src/persistent-runner.ts) 与 [sessions.ts](../packages/coordinator/src/sessions.ts)（冷恢复注入 `knownSubagents`）、以及 [provider-capabilities.ts](../packages/coordinator/src/provider-capabilities.ts)（`antigravity.subagents.per_task_stop: true`）。

### 2026-12-06 补充：CLI 1.5.25 升级与原生 ACP `session/fork` 接入

- **本机 `agy 1.5.25` 实机协议核实**（自 `1.5.23` 引入）：
  - `agy acp --stdio` 的 `initialize` 在 `agentCapabilities.sessionCapabilities` 中正式通告 `"fork": {}`（完整集合：`resume`、`close`、`load`、`list`、`additionalDirectories`、`fork`）。
  - 调用 `session/fork({ sessionId, cwd, mcpServers })` 成功返回全新的独立 `sessionId` 及 `models`/`modes`/`configOptions`，可直接发 prompt 且不重放继承历史；传入不存在的 `sessionId` 返回标准 `-32002 Session not found`。
  - **边界不变**：`session/fork` 仅支持从源会话**当前最新状态（head）整会话分支**，不支持从任意历史中间轮次截断或编辑重发；`sessionCapabilities` 仍无 `rewind`，`available_commands_update` 仍无 `/fork` 或 `/rewind`，CLI 参数无 `--fork`，`agy -p /fork --output-format json` 仍以退出码 `2` 拒绝（`/fork is not available in print mode`）。
- **Crossnode 实现范围**：
  1. [antigravity-runtime.ts](../packages/agent-host/src/antigravity-runtime.ts) 与 [persistent-runner.ts](../packages/agent-host/src/persistent-runner.ts)：接入 `options.fork`（仅接受 `boundary === 'after'`），启动期先校验 `initialize` 确实通告 `sessionCapabilities.fork`（低于 `1.5.23` 的旧版 CLI 直接失败关闭报 `NATIVE_FORK_UNAVAILABLE`），再调用 `session/fork` 并强校验返回的子 `sessionId !== source_native_session_id`；`-32601`/`-32002` 归类为 `NATIVE_FORK_UNAVAILABLE`。
  2. [sessions.ts](../packages/coordinator/src/sessions.ts) 与 [session-fork.ts](../packages/coordinator/src/session-fork.ts)：放行 Antigravity `boundary === 'after'` 分支，并新增 `assertAntigravityAtNativeHead` 校验——仅当源轮次仍是该 `native_session_id` 的最新已确认轮次（无后续 `model_started !== false`、运行中或 `unknown` 轮次）时放行；对历史中间轮次、延迟分支后原会话已推进、以及 `boundary !== 'after'`（编辑/回退）继续 fail-closed 拦截。
  3. [conversation-runtimes.ts](../packages/coordinator/src/conversation-runtimes.ts) 与 [provider-capabilities.ts](../packages/coordinator/src/provider-capabilities.ts)：为 Antigravity 接入 `forkReuse` 常驻复用追踪（首轮分支完成后同会话后续轮次直接复用常驻 Worker），将 `antigravity.native_fork` 更新为 `true`，并细化 `native_fork_scope: 'head_only'`（Claude/Codex 为 `'turn_cut'`，DSH 为 `'unsupported'`）。
  4. [ConversationDetail.tsx](../packages/workbench/src/sessions/ConversationDetail.tsx) 与 [ui-conversation.tsx](../packages/workbench/src/ui-conversation.tsx)：Antigravity 当前原生会话最新一轮开放「从这里分支」按钮与右键菜单，更早历史轮次继续置灰并展示中英文原因提示；点击分支期间锁定重复点击并显示「正在创建分支…」。
  5. **单会话即时物化（Eager Fork）**：新增 [antigravity-fork.ts](../packages/agent-host/src/antigravity-fork.ts)、[antigravity-fork-runner.ts](../packages/agent-host/src/antigravity-fork-runner.ts)（打包为 `crossnode-antigravity-fork.mjs` 兼容本机与远端 Windows SSH）与 [antigravity-eager-fork.ts](../packages/coordinator/src/antigravity-eager-fork.ts)；在 [conversation-forks.ts](../packages/coordinator/src/conversation-forks.ts) 记录 `materialized_native_session_id` / `materialized_runtime_directory` / `materialized_source_session_id`，[conversations.ts](../packages/coordinator/src/conversations.ts) 与 [sessions.ts](../packages/coordinator/src/sessions.ts) 接入 `forkConversation` 与 `materialized_fork`（首轮直接 `session/load` 续接已物化的独立子会话，不阻塞全局写队列、通过 `conversationForksInFlight` 仅保护源会话防竞态）。点完「从这里分支」后即便原会话立刻继续往下聊或再次嵌套分支，新分支仍保持独立有效。
  6. [handoff.ts](../packages/swarm/src/handoff.ts) 与 [swarm-service.ts](../packages/coordinator/src/swarm-service.ts)：Swarm 两级上下文迁移区分 `source_mid_turn_head_only`（AGY 轮中无法切 `T-1`，不再误报 `no_settled_turn`）与 `source_fork_ineligible`（已有已结算回合但锚点不满足分叉条件）；空闲 AGY 源成员走 Tier 1 `native_fork`，唤醒期失败保持 fail-closed 不做静默改口。
- **验证等级**：
  - 隔离单测：[antigravity-fork.test.ts](../tests/antigravity-fork.test.ts)、[session-fork-maintenance.test.ts](../tests/session-fork-maintenance.test.ts) 与 [swarm-batch-b.test.ts](../tests/swarm-batch-b.test.ts) 覆盖 Fake ACP `session/fork` 成功、旧版 CLI 缺能力拒绝、`-32002`/`-32601`、同 ID 拒绝、锚点解析、head 放行、中段拦截、延迟分支源会话推进 fail-closed、活跃态 `BUSY`，以及 Swarm 下 AGY 空闲成员 `native_fork`、轮中 `source_mid_turn_head_only`、不可分叉锚点 `source_fork_ineligible` 与 DSH `provider_no_native_fork`。
  - 本机真实 CLI 隔离实测：在独立临时 `cwd` 与临时 `app_data_dir` 下经 `createAntigravityRuntime` 实测 `D:\AntigravityCLI\bin\agy.exe` `1.5.25` 完成单聊 `session/new` → `session/fork`，以及 Swarm Worker 跨独立 `runtime_directory` + 独立 `mcpServers` + Worker `PreToolUse` Hook 的冷态空闲源与常驻热池存活空闲源并发 `session/fork`（含 `configureTurn` 切模型/思考强度与原会话 `session/load` 恢复，均无锁冲突、无真实用户历史触碰、未发起模型推理）；同时只读核实 `agy.exe 1.5.25` 默认实验配置已开启 `enable-fork-with-subagents: true`（父会话含子 Agent 时允许分叉并自动丢弃继承子 Agent 附来源提示；子 Agent 会话自身及轮中未结束步仍硬拒）。
  - 桌面端真实界面点击分支与远端 Windows `agy >= 1.5.23` 实机：待重启桌面应用加载新构建后复核。

| 等级 | 本次取得内容 | 不能据此宣称 |
| --- | --- | --- |
| 官方文档 | 命令、指南、认证、权限与协议说明 | 所有已安装版本均支持 |
| 固定包静态声明 | 官方 SDK 的签名、配置、类型 | 在用户服务器已验收 |
| 本机帮助 | agy 1.3.2 支持的帮助入口 | 实际模型和权限往返已成功 |
| 隔离运行验收 | 本轮未进行 | 已完成接入、上下文恢复或断线恢复 |
| 未公开/未验证 | 私有后端、凭据文件细节、未证明的协议行为 | 可当作长期稳定契约 |

不承诺穷尽未公开接口，不把社区逆向 SDK、OAuth 转发代理或 IDE 内部 RPC 当作官方接入路径。后续实现应先定位相应接口的来源和版本，再运行无用户历史的隔离验收。

## 2026-12-13 补充 · Antigravity CLI 版本与工具执行检查

### Crossnode 适配策略

会话启动、账号读取和模型目录读取都要求 ACP v1 且 `agentInfo.name` 为 `Antigravity ACP Server`。协议不匹配报 `ACP_PROTOCOL_UNSUPPORTED`，程序不匹配报 `ANTIGRAVITY_AGENT_MISMATCH`。三个入口共用 `antigravity-runtime.ts` 对 `agentInfo.version` 的数值判断。

| 版本 | 分类 | 行为 |
| --- | --- | --- |
| 1.4.x、1.5.x | `verified` | 保留原有行为，不执行新增的工具完成检查 |
| 1.6.x 及更高版本，包含 1.6.0 的预发布版、1.10.x、2.x | `unverified_newer` | 允许启动、读账号和读目录。会话的 `session_started` 携带 `version` 和 `version_verified: false`。成员档案的 CLI 检查只显示实际版本号 |
| 低于 1.4.0 或不符合 SemVer 格式 | `too_old` | 返回 `ANTIGRAVITY_VERSION_TOO_OLD`，提示升级到 1.4 或更高版本 |

1.5.0 起尝试运行中插话。如果并发 `session/prompt` 返回 `-32601`，本运行时关闭 steering，插话降级排队。fork、resume 和斜杠命令继续依据原生通告。账号与目录不参与发送判断。

PreToolUse 仍是执行前的权限边界。仅在 `unverified_newer` 的活动轮次内，按会话和 `toolCallId` 关联 ACP 工具帧，复用 Hook 的允许列表和本轮策略。Crossnode 自有 MCP、获准的协同工具、`invoke_subagent` 的 `image-generator`、获准的自有 MCP 描述文件与工具溢出文件读取均可通过。仅当未获准的调用报告 `completed` 且无失败标记时，发送 `session/cancel`，停止复用该进程并报 `ANTIGRAVITY_TOOL_POLICY_BYPASSED`。失败、已识别的拒绝与历史回放不触发。检查仅覆盖实际收到的工具事件，不能撤销已经发生的操作。用户应先核对结果，再切换到已验证的 1.5.x 或等待适配。

### 验证范围

- **文档快照**（2026-12-13 核对）。[agy ACP 入口](https://antigravity.google/docs/cli/acp/)、[PreToolUse](https://antigravity.google/docs/hooks/)、[ACP 工具状态](https://agentclientprotocol.com/protocol/v1/tool-calls)和[轮次取消](https://agentclientprotocol.com/protocol/v1/prompt-turn)用于核对协议语义。此处调整的是 Crossnode 适配策略，未新增原生方法或修改历史接口清单。
- **隔离单测**。模拟 ACP 和本地生成的 Hook 脚本覆盖新旧版本、身份与协议拒绝、账号和目录、插话降级、工具分帧、允许例外及越权取消。运行时与模型目录两文件共 97 项通过，包含在全部 18 个 `antigravity-*.test.ts` 文件的 182 项通过中。成员档案和原生插话另有 25 项通过。
- **真实 CLI**。Windows 本机 `agy --version` 为 1.5.27，隔离目录通过 `prepareAntigravityRuntime` 完成 ACP 初始化并关闭进程，未创建会话或调用模型。真实 1.6.0、1.10.x、2.x **未实测**。新版本的账号、模型目录、插话、Hook 行为、越权取消和桌面展示均未做真实联调。

### 同日补充 · 误拦修复

- 工具完成更新可能只携带调用 ID 和状态。活动轮次内按原生会话与调用 ID 关联，保留已完成调用的策略字段，重复完成不再丢失身份。`rawInput` 为空或字段不全时，从 `args` 补齐策略判断所需的字段，显式冲突以 `rawInput` 为准。改名冲突和实际越权仍停止本轮。
- 权限设置按 JSON 结构比较，忽略对象键顺序，保留字段、值和数组顺序校验。旧版 strict 策略仍只在结构完整匹配时迁移。续接时先验证历史快照，再将省略的应用目录与显式默认值 `crossnode` 对齐。
- **隔离测试**。本次修复后，18 个 `antigravity-*.test.ts` 文件的 189 项测试通过，包括模拟 ACP 事件和临时策略文件。
- **历史回放**。只读比较最近 30 份 Antigravity 成功会话快照，修改前后 30 份自身校验及 28 对同档案比较均兼容。未改写快照。
- **真实 CLI**。本机 agy 1.5.27 在临时目录使用调换键顺序的设置完成 ACP 初始化，设置原文未变，未创建会话或调用模型。真实新版 agy 的重复完成帧与参数组合**未实测**。

### 2026-12-13 补充 · 版本后缀与 ACP 配置选项

- **文档依据**。按 [SemVer](https://semver.org/) 比较 1.4.0 的启动下限及 1.5.0 的插话下限。预发布版本低于同号正式版，构建元数据不影响排序。会话、账号、目录沿用同一分类，保留原始版本字符串。
- **适配实现**。按 [ACP 会话配置选项](https://agentclientprotocol.com/protocol/v1/session-config-options) 展开一层模型和推理档位分组。计划模式的能力判断和发送共用模式选择逻辑。仅提供 `configOptions` 时使用实际通告的 `configId` 和字符串 `value`。双通告时，已验证版本沿用 `session/set_mode`，新版本优先使用模式选择器。未通告所选模式或切换回包显示其他模式时，不发送本轮消息。
- **隔离单测**。`tests/antigravity-runtime.test.ts` 和 `tests/antigravity-model-catalog.test.ts` 覆盖版本后缀、插话阈值、账号、目录、计划模式往返与拒绝路径。`tests/acp-config-options.test.ts` 覆盖 Antigravity、Grok、MiniMax 共用的分组解析。
- **真实 CLI**。Windows agy 1.5.27 隔离初始化通过。带预发布或构建后缀的新版本、仅通告模式选择器及分组目录的真实服务端均未实测。
