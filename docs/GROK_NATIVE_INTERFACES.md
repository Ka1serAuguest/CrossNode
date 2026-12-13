# Grok (Grok Build) 官方原生接口与 Crossnode 接入档案

核对日期：2026-12-09（Asia/Shanghai）。本文遵循 Crossnode 工程规范，分别记录官方公开文档、本机安装二进制帮助、真实登录态隔离协议验证与 Crossnode 接入映射；文档核对、静态探测与实机线缆验证分开标注，不互相替代。本文未记录任何凭据原文。

## 1. 产品与版本边界

**Grok Build** 是 SpaceXAI（xAI）官方编程智能体套件（包含原 Cursor 桌面端升级更名后的 Agents Window，以及终端 TUI / ACP 运行时 `grok`）。在 Crossnode 中统一采用 `provider: 'grok'`（展示名 `Grok`）。

| 层级 | 用途 | 与 Crossnode 的关系 |
|---|---|---|
| Grok API (`api.x.ai`) | 模型推理 HTTP API | 不负责本地项目执行、Agent 进程或完整会话生命周期 |
| **Grok Build CLI (`grok`)** | 终端 TUI + **原生 ACP v1 (stdio / WebSocket)** + Headless CLI + 账号/额度查询 | **Crossnode `provider: 'grok'` 的核心接入对象** |
| Grok Build Desktop (`Cursor.exe`, 原 Cursor) | 桌面 IDE + Agents Window | 同属 The X Subscription 共享额度池，不是 Crossnode 的子进程运行时 |
| `agent-host` 内部 Daemon | CLI/Desktop 内部 Node.js ConnectRPC / Protobuf 服务（Windows Named Pipe / Unix Socket） | 无公开外部集成文档，不作为 Crossnode 协议入口 |
| Grok Bot (`xAI.GrokBot`) | 24/7 云端自主办公队友（需 Premium 及以上） | 独立产品线，不属于本次编程 Agent 接入范围 |

本机核对版本证据（2026-12-09）：

- **Grok Build CLI**：`D:\GrokCLI\bin\grok.exe --version` → `grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]`；原生单文件可执行程序（293,966,992 bytes，`grok.exe` / `agent.exe` / `agent-host.exe` / `gork.exe` 为同体二进制），可直接 `shell: false` 启动，无 `.cmd` / Node shim 包装层。
- **配置与数据目录**：默认 `%USERPROFILE%\.grok`，支持 `GROK_HOME` 环境变量重定向（本机已设为 `D:\GrokCLI`）。`auth.json`、`config.toml`、`sessions/` 随 `GROK_HOME` 落盘；解包的内置 Node/Deno 运行时 `runtime/<sha>/` 位于 `%USERPROFILE%\.grok\runtime`。
- **Grok Build Desktop**：`D:\GrokBuild\Cursor.exe`（`3.33.23`），仅作对照参考。
- **官方公开文档快照**：`https://docs.x.ai/build/overview.md`、`cli/reference.md`、`cli/headless-scripting.md`、`settings/reference.md`、`agents-window/models-and-pricing.md` 及本机随包解包的 `D:\GrokCLI\docs\user-guide\01-*.md` ~ `29-*.md`。

## 2. 推荐接入协议：原生 ACP v1 (`grok agent stdio`)

Crossnode 接入 `grok` 采用**常驻 ACP v1 进程**路径（与 `minimax-runtime.ts` / `antigravity-runtime.ts` 同构）：

- **启动命令**：`grok.exe agent --no-leader stdio`（`shell: false`）。
- **传输层**：NDJSON JSON-RPC 2.0 over stdin/stdout。
- **代理与环境隔离（实机验证结论）**：
  - **Windows 代理透传（必须）**：`grok models` 与子进程内部 Node/网络请求不会可靠继承 Windows 系统代理；未设置 `HTTP_PROXY` / `HTTPS_PROXY` 时 `grok models` 会超时，显式注入系统代理后全部命令与 ACP 握手均在秒级完成。Crossnode 必须像 Antigravity 一样在 Windows 探测系统代理并注入 `HTTP_PROXY` / `HTTPS_PROXY`。
  - **外部 MCP / Hooks / Skills 隔离（实机验证结论）**：`grok` 默认会自动读取 `~/.claude.json`、`~/.cursor/mcp.json`、`~/.claude/settings.json`（hooks）与 `~/.agents/skills`。实机探针证实，注入 `GROK_CLAUDE_MCPS_ENABLED=false`、`GROK_CURSOR_MCPS_ENABLED=false`、`GROK_CLAUDE_HOOKS_ENABLED=false`、`GROK_CLAUDE_SKILLS_ENABLED=false` 可阻断外部全局 stop hook 与未受控 MCP 的自动加载，避免绕过 Crossnode 权限与 MCP 边界。
  - **保留 `GROK_HOME`**：若用户通过 `GROK_HOME` 将 CLI 装在自定义路径（如 `D:\GrokCLI`），需保持环境变量透传或通过 Profile `native_config.grok_home` 覆盖。

## 3. 实机线缆验证清单（2026-12-09，Plus 账号，真机 `grok 2.0.15`）

以下均已在真实登录态（`A_ttack` / `Plus`）下通过隔离临时目录实机验证：

### 3.1 CLI 账号、套餐与每周额度查询（无需调用模型）

| 命令 | 实机退出码 | 实测返回结构（脱敏） | 用途 |
|---|---|---|---|
| `grok whoami --format json` | `0` | `{ status: "authenticated"\|"unauthenticated", isAuthenticated, hasAccessToken, hasRefreshToken, userInfo: { email, userId, firstName, createdAt } }` | 账号与登录态探测 |
| `grok about --json` | `0` | `{ cliVersion, latestStatus, latestVersion, agentHost, model, subscriptionTier, osPlatform, osArch, userEmail, ... }` | 套餐档位（如 `"Plus"`）与版本核对 |
| `grok usage --json` | `0`（需已登录） | `{ status: "ok", plan: "Plus", period: "weekly", usedPercent: 0.0, resetsAt: "2026-12-15T06:22:31Z", payAsYouGo: { mode, usedCents }, partialFailure: null }` | 独立进程额度读取（首次冷启动 daemon 约需 5-25s） |
| `grok models` | `0`（需代理） | 文本列表（`grok-4.7`, `grok-4.6`, `composer-2.5`, `grok-4.5`） | 辅助参考；优先走 ACP `initialize` / `_x.ai/models/list` |

### 3.2 ACP JSON-RPC 方法实测矩阵

| 方向 | 方法 | 实测状态 | 精确线缆合同与已踩坑记录 |
|---|---|---|---|
| Host → Grok | `initialize` | **已实测通过** | 参数 `{ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo }`。返回 `agentCapabilities`（`loadSession: true`, `promptCapabilities: { image: true, audio: false, embeddedContext: true }`, `mcpCapabilities: { http: true, sse: true }`, `sessionCapabilities: { list, resume, close }`）、`authMethods`（`cached_token`, `grok.com`）与 `_meta.modelState.availableModels`（含 `totalContextTokens`）。 |
| Host → Grok | `authenticate` | **已实测通过** | `{ methodId: "cached_token", _meta: { headless: true } }` → 返回 `{ _meta: { auth_mode, backend_billed, ... } }`。 |
| Host → Grok | `_x.ai/account/usage` | **已实测通过** | **注意前导下划线 `_x.ai/`**（不带下划线返回 `-32601`）。返回 `{ kind: "planUsage", plan: "Plus", period: "weekly", usedPercent: 0, resetsAtMs: 1797315751570, onDemand: { mode: "unlimited", usedCents: 0 }, partialFailure: null }`。常驻会话中可毫秒级刷新额度。 |
| Host → Grok | `_x.ai/models/list` | **已实测通过** | 注意前导下划线。返回 `{ result: { currentModelId, availableModels: [{ modelId, name, description, _meta: { agentType, totalContextTokens } }], _meta: { acceptsUnlistedModelIds } } }`。 |
| Host → Grok | `session/new` | **已实测通过** | `{ cwd, mcpServers, _meta?: { yoloMode, autoMode, rules, systemPromptOverride } }` → 返回 `{ sessionId, modes: { currentModeId, availableModes: [default, plan, ask] }, models, configOptions: [{ id: "model", ... }] }`。支持动态注入 Stdio/HTTP/SSE `mcpServers`。 |
| Host → Grok | `session/set_config_option` | **已实测通过（有文档坑）** | **实测坑**：`value` 必须传**纯字符串**（`{ sessionId, configId: "model", value: "composer-2.5" }`）；按文档传 `{ value: "..." }` 对象会报 `-32602 Invalid params`！Plus 账号在 `configOptions` 中仅暴露 `model`（固定 medium effort）；Premium+ 账号可能额外暴露 `reasoning_effort`，代码需按 `configOptions` 动态检测。 |
| Host → Grok | `session/set_mode` | **已实测通过** | `{ sessionId, modeId: "plan" \| "default" \| "ask" }` → `{}`。 |
| Host → Grok | `session/prompt` | **已实测通过** | `{ sessionId, prompt: [{ type: "text", text }] }`（支持 `image` 块，由 `promptCapabilities.image: true` 确认）→ 返回 `{ stopReason: "end_turn", _meta: { sessionId, requestId, promptId, modelId, totalTokens, inputTokens, outputTokens, cachedReadTokens, reasoningTokens, usage: { ..., modelUsage } } }`。 |
| Host → Grok | `/compact` via `session/prompt` | **已实测通过** | 发送文本 `"/compact"`，依次触发 `_x.ai/session_notification` (`auto_compact_started` → `session_summary_generated` → `auto_compact_completed` → `turn_completed`) 与 `session/update` (`session_info_update`)。 |
| Host → Grok | `session/resume` | 本机握手已通告，模拟恢复已通过 | 2026-12-12 普通历史优先免回放。隔离空环境 `session/new` 返回 -32000，尚无真实 Grok 恢复结果。见[首发优化](AGENT_STARTUP_ROUNDS_1_2.md)。 |
| Host → Grok | `session/load` | **已实测通过** | 关闭后重新 `{ sessionId, cwd, mcpServers }` 加载成功，`_meta["x.ai/resumeQuality"].replay_disposition === "full"`，后续轮次准确保留上下文。**注意**：加载期间会推送 `user_message_chunk` / `agent_thought_chunk` / `agent_message_chunk` 重放通知，Runtime 必须在 `session/load` 期间置 `replaying = true` 屏蔽重复投递。 |
| Host → Grok | `_x.ai/session/fork` | **已实测通过（有参数坑）** | 标准 `session/fork` 返回 `-32601`；原生扩展为 **`_x.ai/session/fork`**，必填参数 `{ sourceSessionId, sourceCwd, newCwd, mcpServers }`，返回 `{ newSessionId, chatMessagesCopied, updatesCopied, planStateCopied, newCwd, parentSessionId }`（注意字段名为 `newSessionId` 而非 `sessionId`，分叉后需 `session/load` 激活）。 |
| Host → Grok | `session/close` | **已实测通过** | `{ sessionId }` → `{ _meta: { "x.ai/closeOutcome": "closed" } }`。 |
| Grok → Host | `session/request_permission` | **已实测通过（MCP 匹配坑）** | **关键实测发现**：当 Grok 调用通过 `mcpServers` 注入的 MCP 工具时，`toolCall._meta["x.ai/tool"].name` 为 `"use_tool"`，而真正的 MCP 工具名位于 `toolCall.title`（如 `"probe_mcp__ping_probe"`）与 `toolCall.rawInput.tool_name`（且 `rawInput.variant === "MCPTool"`）。Crossnode Bridge 工具白名单放行必须检查 `rawInput.variant === "MCPTool"` + `rawInput.tool_name` / `title` 匹配 `crossnode__` 前缀！响应格式为 `{ outcome: { outcome: "selected", optionId: "allow-once" \| "always-allow" \| "reject-once" } }`。 |
| Grok → Host | `session/update` 通知 | **已实测通过** | `agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`、`plan`、`available_commands_update`、`config_option_update`、`session_info_update`（自动生成会话标题）。 |
| Grok → Host | `_x.ai/session_notification` 通知 | **已实测通过** | `model_changed`、`session_summary_generated`、`auto_compact_started`、`auto_compact_completed`、`turn_completed`（含完整 `usage` 和 `elapsed_ms`）、`hook_run_started`、`hook_execution`。 |

### 3.3 待后续验证项（台账保留）

- `session/cancel` 在流式生成中取消的精确 `stopReason` 与进程恢复状态。
- `ask_user_question` 工具触发时在 ACP 通道的帧格式（是走 `session/request_permission` 还是专用请求）。
- 轮内插话（steering / `_x.ai/queue/*`）是否支持在 `session/prompt` 进行中追加消息。
- Premium+ 账号下 `reasoning_effort` 与第三方模型在 `configOptions` 中的精确字段与切换表现。
- Linux / macOS 远端节点上 `grok` 的路径发现与 ACP 行为验收。

## 4. Crossnode 能力映射设计

| Crossnode 能力 | Grok 映射方案 |
|---|---|
| `provider` ID / 展示名 | `grok` / `Grok` |
| 运行时模式 | `persistent-runner.ts` 常驻 ACP v1（`grok-runtime.ts`，无独立 one-shot runner） |
| 权限模式映射 | `read_only`: `yoloMode: false, autoMode: false` + 拒绝所有非 bridge 原生工具；`default`: `yoloMode: false, autoMode: false` + 非 bridge 工具走 Crossnode 审批/自动回应；`plan`: `session/set_mode('plan')`；`auto`: `autoMode: true`；`full_access`: `yoloMode: true`（或 `--always-approve`） |
| Crossnode MCP 透传 | `RuntimeBridgeGate` scoped `.mcp.json` → 解析为 ACP `mcpServers` 传入 `session/new`、`session/resume` 或 `session/load`；`session/request_permission` 识别 `rawInput.variant === 'MCPTool'` 且 `tool_name` / `title` 匹配 Crossnode bridge 前缀自动 `allow-once` |
| 账号与额度读取 | 账号：`grok-account.ts`（`grok whoami --format json` + `grok about --json` + `auth.json` / `XAI_API_KEY`）；额度：`quota-grok.ts`（优先常驻 ACP `_x.ai/account/usage` 或 `grok usage --json`，返回标准 `weekly` 窗口 `used_percent` + `resets_at` + `plan_type`） |
| 模型目录与热切换 | `grok-model-catalog.ts`（ACP `initialize` / `_x.ai/models/list` + 静态 fallback）；运行中通过 `session/set_config_option`（纯字符串 `value`）原地切换，支持 `grok_live_settings: true` |
| 会话恢复 / 分叉 / 压缩 | 恢复优先 `session/resume`，旧端使用 `session/load`，保留 `replaying` 保护；分叉：`_x.ai/session/fork` + `session/load`；压缩：`session/prompt('/compact')` |
| 二进制发现 | `agent-discovery-adapters.ts` 注册 `grokAdapter`：`binaries: ['grok']`，扫描 `GROK_HOME/bin`、`D:\GrokCLI\bin`、`~/.grok/bin`、`PATH` |

## 5. 2026-12-13 目录容错与模型热切换

`availableModels` 与 `configOptions` 按模型 ID 逐项过滤，保留合法条目、有效默认模型及最终目录校验。模型与推理档位接受 ACP 分组。启动及热切换使用同一个选择规则。模型选择器可用且 `initialize._meta.modelState._meta.acceptsUnlistedModelIds` 为 `true` 时，允许提交符合模型 ID 契约的自定义值。推理档位仍需实际通告。

- **真实 CLI**。Windows Grok 2.0.15 隔离执行 `initialize`，协议为 1，上述能力值为 `true`。未发起认证、会话或模型请求。
- **隔离测试**。模拟 ACP 覆盖混合非法条目、启动自定义模型、切回列表内模型、再切回自定义模型，以及未通告、缺少选择器和 RPC 拒绝。真实自定义模型切换未实测。
