# Antigravity CLI 接口档案

2026-12-12 补录。agy 1.5.27 通告 `sessionCapabilities.resume`，隔离空会话的 `session/resume({sessionId,cwd,mcpServers})` 返回原会话 ID。常规续接优先该方法，禁止因超时或身份不符改为再次加载。详见[验证边界](../AGENT_STARTUP_ROUNDS_1_2.md)。

2026-11-11 补充：独立 Windows CLI 1.5.4 的 ACP 已进行真实模型隔离验收，认证/恢复/原生 edit 审批/停止/图片识别通过；MCP 审批回调和客户端工具图片载荷未通过。见 [验收报告](../ANTIGRAVITY_ACP_ACCEPTANCE_20261111.md)。本机原安装 1.3.2 与下面的帮助采集证据不因此改写。

快照：2026-11-10。CLI 命令名 `agy`。本机 Windows `agy.exe` 1.3.2 收集版本/帮助输出，并记录子命令把 `--help` 当位置参数的探测异常；官网为滚动文档，包含 1.3.5 / 1.4.4 等更新边界，两者不能混成一个版本保证。未登录、未调用模型、未运行服务器验收。

## 1. 启动参数

来源：[官方命令表](https://antigravity.google/docs/cli/reference/)。以下为语法与默认值清单，重复说明统一到协议章节。

| 规范项 | 语法/别名 | 文档默认值 |
| --- | --- | --- |
| `--mode` | `--mode` | `""` |
| `--model` | `--model` | `—` |
| `--effort` | `--effort` | `—` |
| `--agent` | `--agent` | `—` |
| `--add-dir` | `--add-dir` | `[]` |
| `--continue` | `-c , --continue` | `false` |
| `--conversation` | `--conversation` | `—` |
| `--prompt-interactive` | `-i , --prompt-interactive` | `—` |
| `--print` | `-p , --print , --prompt` | `—` |
| `--output-format` | `--output-format` | `text` |
| `--input-format` | `--input-format` | `text` |
| `--json-schema` | `--json-schema` | `—` |
| `--print-timeout` | `--print-timeout` | `0s` |
| `--disable-slash-commands` | `--disable-slash-commands` | `false` |
| `--sandbox` | `--sandbox` | `false` |
| `--dangerously-skip-permissions` | `--dangerously-skip-permissions` | `false` |
| `--remote-control` | `--remote-control` | `false` |
| `--remote-agent` | `--remote-agent` | `false` |
| `--project` | `--project` | `—` |
| `--new-project` | `--new-project` | `false` |
| `--log-file` | `--log-file` | `—` |

## 2. TUI 交互命令

这些入口属于交互界面，不自动等价于 JSON 控制消息或 SDK 方法。

| 命令语法 | 别名 |
| --- | --- |
| `/add-dir <path>` | `—` |
| `/agents` | `—` |
| `/artifact` | `—` |
| `/boost <task>` | `—` |
| `/browser <task>` | `—` |
| `/btw <query>` | `—` |
| `/changelog` | `—` |
| `/clear` | `/new` |
| `/compact [message]` | —（[命令说明](https://antigravity.google/docs/commands/compact/)，2026-11-23 补录；Crossnode 控制轮仅裸命令） |
| `/codesearch <query>` | `/cs , /search` |
| `/config` | `/settings` |
| `/context` | `—` |
| `/copy [n\|btw]` | `—` |
| `/credits` | `—` |
| `/diff` | `—` |
| `/effort [level]` | `—` |
| `/exit` | `/quit` |
| `/feedback` | `—` |
| `/fork` | `/branch` |
| `/goal <objective>` | `—` |
| `/grill-me [task]` | `—` |
| `/help` | `—` |
| `/hooks` | `—` |
| `/keybindings` | `—` |
| `/learn [instruction]` | `—` |
| `/logout` | `—` |
| `/mcp` | `—` |
| `/model` | `—` |
| `/open <path>` | `—` |
| `/permissions` | `—` |
| `/plan [task]` | `—` |
| `/plugin` | `/plugins` |
| `/rename <name>` | `—` |
| `/remote-control [on/off]` | `—` |
| `/resume` | `/switch , /conversation` |
| `/rewind` | `/undo` |
| `/schedule <when> <task>` | `—` |
| `/skills` | `—` |
| `/statusline` | `—` |
| `/tasks` | `—` |
| `/teamwork <task>` | `—` |
| `/title [on/off]` | `—` |
| `/usage` | `/quota` |
| `/voice` | `—` |

## 3. 本机子命令帮助证据

| 入口 | 证据 |
| --- | --- |
| `agy agents` | .scratch/antigravity-reference-20261110/cli-help-agents.txt |
| `agy changelog` | .scratch/antigravity-reference-20261110/cli-help-changelog.txt |
| `agy install` | .scratch/antigravity-reference-20261110/cli-help-install.txt |
| `agy mcp add` | .scratch/antigravity-reference-20261110/cli-help-mcp-add.txt |
| `agy mcp disable` | .scratch/antigravity-reference-20261110/cli-help-mcp-disable.txt |
| `agy mcp enable` | .scratch/antigravity-reference-20261110/cli-help-mcp-enable.txt |
| `agy mcp list` | .scratch/antigravity-reference-20261110/cli-help-mcp-list.txt |
| `agy mcp remove` | .scratch/antigravity-reference-20261110/cli-help-mcp-remove.txt |
| `agy mcp` | .scratch/antigravity-reference-20261110/cli-help-mcp.txt |
| `agy mic serve` | .scratch/antigravity-reference-20261110/cli-help-mic-serve.txt |
| `agy models` | .scratch/antigravity-reference-20261110/cli-help-models.txt |
| `agy plugin` | .scratch/antigravity-reference-20261110/cli-help-plugin.txt |
| `agy remote control start` | .scratch/antigravity-reference-20261110/cli-help-remote-control-start.txt |
| `agy remote control status` | .scratch/antigravity-reference-20261110/cli-help-remote-control-status.txt |
| `agy remote control stop` | .scratch/antigravity-reference-20261110/cli-help-remote-control-stop.txt |
| `agy remote control` | .scratch/antigravity-reference-20261110/cli-help-remote-control.txt |
| `agy update` | .scratch/antigravity-reference-20261110/cli-help-update.txt |
| `agy agent` | .scratch/antigravity-reference-20261110/cli-help-root.txt |
| `agy help` | .scratch/antigravity-reference-20261110/cli-help-root.txt |
| `agy mic-serve` | .scratch/antigravity-reference-20261110/cli-help-root.txt |
| `agy plugins` | .scratch/antigravity-reference-20261110/cli-help-root.txt |
| `agy remote-control` | .scratch/antigravity-reference-20261110/cli-help-root.txt |

**1.3.2 帮助陷阱**：`agy plugin --help` 返回总帮助，但其子命令不一定解析 `--help`。本次 `plugin install/import/enable/disable/validate --help` 将其当位置参数并返回目标错误；`plugin list --help` 列出空插件清单；`plugin uninstall --help` 打印卸载名为 `--help` 的插件，不能据此认为有此插件或验证了卸载。后续不要批量对任意子命令加 `--help`。这些输出未纳入有效帮助清单。

## 4. ACP 启动参数

来源：[官方 ACP 接入指南](https://antigravity.google/docs/ide/extensions/acp)。本机 1.3.2 的根帮助未列出 ACP；本轮未用该安装启动 ACP，不能据此断言新 CLI 不支持。

| 参数 | 默认值 |
| --- | --- |
| `--add-dir` | `—` |
| `--agent` | `—` |
| `--sandbox` | `false` |
| `--dangerously-skip-permissions` | `false` |
| `--process-per-session` | `false` |
| `--ide-mcp-port` | `—` |
| `--login` | `false` |
| `--log-file` | `—` |
| `--disable-telemetry` | `false` |


## 5. Headless 单轮与常驻输入协议

官方：[Headless](https://antigravity.google/docs/cli/headless/)。`-p` 单轮；`--input-format stream-json --output-format stream-json` 多轮复用。stdout 是结果，stderr 是诊断，必须分别读取。不要等待整个进程退出才读当前轮结果。

输入仅使用 `{"event":"user","message":{"content":"..."}}`；content 也可为 `[{"type":"text","text":"..."}]`。这不是 Claude 的 `type:user` 帧。以下是重要的协议限制：

- stream 输入必须搭配 stream 输出；此模式中 `-p` 的提示会被忽略，应只从 stdin 发送。
- 当前文档只允许 text block；图片等其它 block 导致错误退出。不能静默剥离附件继续执行。
- `control_request`、`control_response` 与 CLI 自己处理的 slash 命令导致 ERROR/退出 2；缺失 event、非法 JSON、非 text block 导致退出 1。未知 event 会警告并忽略，不能把无响应当已受理。
- 一个进程只产生一次 `init`；每轮都有自己的 `result`。上轮 result 到达后再提交下一轮。
- EOF 是“结束输入并等当前轮完成”，不是立即中断；没有在本协议文档中确认保留进程的 interrupt RPC。
- 恢复指定会话用 `--conversation <id>`；`--continue` 选择最近记录，不适合 Crossnode 多会话精确恢复。

### 输出字段索引

| 对象 | 字段 |
| --- | --- |
| event | `init` / `step_update` / `result` |
| init | `conversation_id` 在事件外层；payload 包含 `cwd`,`tools`,`permission_mode`，可选 `model`,`agent`,`json_schema` |
| step_update | `conversation_id`,`step_index`,`state`,`step_type`,`tool_name`,`text_delta`,`duration_seconds`,`usage`,`tool_info`,`subagent_info` |
| step.state | `ACTIVE`,`DONE`；本文列举不等于跨版本封闭枚举 |
| step.step_type | 文档示例含 `user_input`,`agent_response`,`tool`,`checkpoint` |
| tool_info | `name`,`parameters`,`output`；失败含 `error.type`,`error.message` |
| subagent_info.subagents[] | `type_name`,`role`,`conversation_id`,`log_uri`,`workspace_uris` |
| result | `conversation_id`,`status`,`response`,`error`,`duration_seconds`,`num_turns`,`structured_output`,`json_schema`,`usage` |
| usage | `input_tokens`,`output_tokens`,`thinking_tokens`,`cache_read_tokens`,`total_tokens` |
| status | `SUCCESS`,`ERROR`,`CANCELED`,`INTERRUPTED`,`INVALID`,`WAITING`,`RUNNING` |

同一常驻会话中 `result.response` 属于当前轮，但 `num_turns`、`usage`、`duration_seconds` 是累计值。Crossnode 需要记录基线后计算差量，不能每轮累加原值。工具步骤可能多次更新；用 conversation/step 身份更新展示，避免把最终 result.response 与 text_delta 重复追加。

未知模型的 headless 选择返回 ERROR，而不是可靠地自动回退。`--print-timeout` 默认 0（无限等待），应由 Host 的生命周期区分等待、网络丢失与模型失败。Ask 类操作在 headless 无法审批时可能被软拒绝，CLI 仍退出 0；所以 exit 0 不等于工具任务完成。

## 6. ACP 与 headless 必须分别适配

官方：[ACP 简介](https://antigravity.google/docs/cli/acp/)、[完整编辑器指南](https://antigravity.google/docs/ide/extensions/acp)。`agy acp` 提供 stdio JSON-RPC、协议 v1；官方描述支持会话 load/resume/list/close、审批请求、取消、运行中 steering、图片与嵌入资源，以及支持的客户端上的 elicitation 表单。恢复会话不用重新发送历史。

这些是当前官网的能力陈述，不是本机 1.3.2 的功能验收。ACP 方法名、协商能力与协议版本还应按 [ACP 官方规范](https://agentclientprotocol.com/) 核实，不能从以上自然语言能力直接发明 RPC 名。文档没有承诺 native fork/任意消息锚点编辑都可通过 ACP 完成；TUI `/fork`、`/rewind` 不能直接当 ACP 方法。

`--process-per-session` 为编辑器配置 HTTP MCP 时所需；`--ide-mcp-port` 依赖 PATH 中的 `nc`。模型与 thinking pickers 由服务端暴露；第三方模型有明确客户端名单，不保证自建 Crossnode 客户端自动获得同样目录。不得伪装成受支持编辑器以扩大模型权限。

认证方法 ID：`oauth-personal`,`oauth-business`,`gemini-api-key`,`agent-platform`,`terminal-login`；无缓存认证可返回 `Authentication required`，code `-32000`。终端登录只对声明相应能力的客户端提供。取消会结束打开的工具调用并放弃待处理审批；必须实测 tool result/最终状态，不能把请求发出当取消已完成。

2026-12-13 补录。[ACP 会话配置规范](https://agentclientprotocol.com/protocol/v1/session-config-options) 允许 `select` 的选项按 `group` 分组。切换时用 `session/set_config_option` 提交实际的 `sessionId`、`configId` 和叶子选项的 `value`，以返回的配置选项更新本地状态。仅通告模式选择器的 agy 路径已经模拟 ACP 验证，真实新版 CLI 未实测。

## 7. 会话、分支和中断待验项

| 需求 | 已有资料 | 接入前还需核实 |
| --- | --- | --- |
| 常驻多轮 | headless stream 输入 | 输入接受证据、重连后的投递状态、累计计数 |
| 指定恢复 | --conversation / ACP resume | 用户/HOME/workspace 绑定、目标版本 |
| 分支 | TUI `/fork` (`/branch`)；ACP `session/fork`（`agy >= 1.5.23`，`sessionCapabilities.fork`） | ACP `session/fork` 仅支持整会话最新位置分支；历史中间轮次精确锚点分支与 headless `-p /fork` 仍未开放，不得复制历史冒充 |
| 编辑重发 | TUI /rewind (/undo) | 对话回退与文件撤销边界、API 可用性 |
| 原生停止复用 | ACP cancel / TUI Esc | 当前轮停止后进程是否可复用、pending approval 清理 |
| 运行中模型强度切换 | TUI /model,/effort；ACP pickers | headless 禁止这些控制消息；需独立协议验证 |
| 断线续接 | native session ID + CNS | CLI 进程并不天然脱离 SSH；仍需 CNS journal/游标/对账 |

机器清单 `cli-inventory.json` 使用 kind+对象路径作为唯一键，别名不伪装为独立能力。它覆盖已枚举文档与帮助，不承诺全部内部/隐藏参数。
