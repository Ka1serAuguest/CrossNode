# DeepSeek 官方原生接口与 Crossnode 接入档案

2026-12-12 首发优化。远端受管 Linux 节点可复用按摘要校验的两个只读检查程序。每次提交仍用当前配置及历史续接证据重新验证。Harness 返回当前 messageId 后记录接收，只有对应的持久事件才作为开工证据。未改 Harness 方法或授权范围。见[测试与边界](AGENT_STARTUP_ROUNDS_1_2.md)。

2026-11-13 执行审批移除：原生approval/request通过现有Host授权回执自动回应；user-question/ask仍为真实问题通道，取消、sandbox和会话身份继续沿原协议。见 [执行审批移除](EXECUTION_APPROVAL_REMOVAL_20261113.md)。

核对日期：2026-11-12（Asia/Shanghai）。本文分别记录官方公开接口、本机安装内容、Crossnode 适配现状；文档/源码核对不等于运行验收。本文没有调用模型，也没有读取或写出凭据。

## 1. 产品与版本边界

**DeepSeek Harness（DSH）是 DeepSeek AI 官方开源 Agent Harness，不是第三方 CLI。** 官方仓库为 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)，采用 MIT；README 标明仍处于开发预览并可能破坏兼容。其 TypeScript SDK 为 `@deepseek-ai/dsh-sdk-client`，Python SDK 位于同仓库 `python/sdk`。官方文档站由仓库 README 链接至 [DeepSeek Harness 文档](https://deepseek-harness.github.io/deepseek-harness/)。

| 层级 | 用途 | 与 Crossnode 的关系 |
|---|---|---|
| DeepSeek API | 模型推理、工具调用等 HTTP 服务，提供 OpenAI/Anthropic 兼容格式 | 不负责本地项目执行、Agent 进程或完整会话生命周期 |
| DeepSeek Harness + SDK | 管理 Agent、插件、持久会话、进程与 SDK 协议 | Crossnode 的 `provider: dsh` 当前接入对象 |
| Harness 的 `deepseek-official` | 官方 API-key 模型路由 | 使用官方 Messages 适配器，不应退回第三方模型路由 |
| Harness 的 `deepseek-account` | Harness 账号授权路由 | 与 API-key 路由独立，不可混用凭据、额度或登录状态 |
| OpenCode 等服务/客户端 | 独立的第三方产品 | 可作为配置的模型服务，但不能标成 DeepSeek 原生 SDK |

API 官方入口：[首次调用](https://api-docs.deepseek.com/)、[Anthropic 兼容接口](https://api-docs.deepseek.com/guides/anthropic_api/)。API 兼容不意味着可以借用 Claude CLI 会话 ID、协议或取消语义。

本次版本证据：

- GitHub 公共 API 查询官方 `master`：`e8f7b93a344964de3dca1ace9e72b6e4d6de87cb`，提交日期 2026-11-11 UTC。官方 [SDK package.json](https://github.com/deepseek-ai/deepseek-harness/blob/e8f7b93a344964de3dca1ace9e72b6e4d6de87cb/packages/sdk/client/package.json) 为 `0.2.2-rc.2`。这不是对 npm 最新发布标签的断言。
- 本机只读核对 `D:/PythonCode/Agent/deepseek-harness`：根包 `0.2.1-rc.2`，HEAD `687f282e8625c6b8d11ff58211a90524be2e4317`。
- 本机 SDK client/protocol/server 存在未提交修改，含 `session/fork` 与 capability 扩展。不得通过整仓升级覆盖；运行程序可能加载构建产物，还须核对实际启动位置与产物。
- 官方当前文档新增的问答、审批、`session/query` 等接口在上述本机源码中不存在；不能只发送新增参数就宣称已支持。

## 2. 官方 SDK 的调用层次

官方 [TypeScript SDK 说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/client/README.md) 提供两个层次：

- `DeepSeekHarness` / `HarnessSession`：高层 `run()`、恢复会话和结果收集。
- `HarnessClient`：初始化、低层请求、通知订阅、子进程拥有和关闭。

会话恢复应使用 `resumeSession()` / `session/resume`，保留同一 home、workspace、session ID；普通 `session(id)` 只是句柄，不能代替恢复。普通输入先得到队列回执，再观察持久事件与整个 Agent 空闲。结果可能包含插话带来的活动，不能认定每条最终回复只属于一条 prompt。超时不代表运行撤销，不能自动重发。

本机现有 Crossnode 已调用官方 `initialize`、`session/prompt`、`session/resume`、`session/wait`、`shutdown`；不是全靠文本模拟。主要重复实现位于宿主侧 RPC、错误与进程管理，以及官方旧版本未覆盖的控制扩展。

## 3. 官方协议接口清单

本节以官方 [协议类型](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/protocol/src/types.ts) 和 [协议说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/protocol/README.md) 为准。

| 方向 | 方法 | 关键合同 |
|---|---|---|
| Host → Harness | `initialize` | `cwd`、`provider`、`model`，可选 reasoning effort/output cap；等待初始化成功才发送输入 |
| Host → Harness | `session/prompt` | `{sessionId, contentBlocks}` → `{messageId}`；入队回执不是执行完成 |
| Host → Harness | `session/query` | 文本/内容块统一入口，识别已支持的原生命令 |
| Host → Harness | `session/resume` | `{sessionId}` → `{}`，恢复持久上下文，不提交新输入 |
| Host → Harness | `session/wait` | 等待指定 SDK 会话及受管子任务完成；不会创建未知会话 |
| Host → Harness | `session/working-directory/get` | 返回当前 `{cwd}` |
| Host → Harness | `session/working-directory/set` | `{sessionId,path}` → `{cwd}` |
| Host → Harness | `shutdown` | 确认协议应答后排空并退出 |
| Harness → Host 请求 | `approval/request` | 单次授权结果；须在初始化显式启用 |
| Harness → Host 请求 | `user-question/ask` | 结构化问题与原请求 ID，支持回答或明确取消 |
| Harness → Host 通知 | `user-question.cancelled` | 原请求被取消，迟到答案不能生效 |
| Harness → Host 通知 | `session.event` | 持久事件；客户端按会话/子任务归属过滤 |
| Harness → Host 通知 | `session.status` | 整个 Agent 的 `running` / `idle` |
| Harness → Host 通知 | `session.query.completed` | 原生命令完成与对应 command ID |
| Harness → Host 通知 | `subagent.started` / `subagent.finished` | 子任务身份、关系与终止信息 |

Crossnode 本机扩展 `session/fork`、`session/steer` 与 `crossnode/*` 不在本次官方协议清单中。它们必须保留扩展标识和能力检查，不能伪装成所有官方发行版共有的接口。

### 问答与审批的精确形状

依据官方 [协议类型定义](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/protocol/src/types.ts)：

- 初始化 `capabilities: { userQuestions: true }`；请求为 `{requestId, sessionId, questions}`；结果为 `{answers:[{id, selected, custom?}]}` 或 `{cancelled:true}`。
- 初始化 `approvalRequests: true`；请求为 `{sessionId, toolName, callId?, reason?}`；结果为 `{outcome:'allowed-once'|'rejected'|'cancelled'}`。
- 主动声明支持之前，必须有对应 UI、取消处理及会话归属核验。没有声明不应被解释为默认同意。

原有本机版本的 `InitializeParams` 不含这两项。Crossnode 现在同时支持官方请求及旧版 `crossnode/userInput` / `crossnode/nativeApproval`。官方 server 先注册，兼容 answerer 后注册，遵循 Cordis waterfall：原生已处理的请求不再交给兼容处理器；旧版及官方未拥有的子任务通过 next 交给原有处理器。实际新旧版本验证见第9节。

## 4. 原生命令与限制

官方 [SDK server](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/server/README.md) 当前通过 `session/query` 处理 compact、permission、plan、goal 的已声明命令；`session/prompt` 保留低层字面输入用途。不能将全部斜杠文本均视为控制命令，也不能在已选命令处理失败后回退为普通模型输入。

当前官方 SDK 没有公开的运行取消 RPC：SDK 请求超时只结束本地等待；停止运行依靠关闭所拥有的 Harness。不能照搬 Claude 原生 interrupt 后保留进程的合同。已有 Crossnode 取消路径需要维持“实际退出已确认”与“仅发出停止请求”的区别。

官方 [进程关闭实现](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/client/src/dispose.ts) 使用 EOF、必要时终止、确认实际退出的步骤；Windows 的 Node SIGTERM/SIGKILL 都为强制终止语义。父窗口、Host 和子 Agent 退出必须分层处理。

## 5. 官方模型和认证适配

官方 [API-key 插件](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/llm-deepseek-api-key/README.md) 负责 `deepseek-official` 的凭据和模型目录；[账号插件](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/llm-deepseek-account/README.md) 负责 `deepseek-account`。登录失效不应被推断成 API-key 失效；API 余额与账号套餐不是同一额度。

[Messages 传输](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/llm-deepseek/README.md) 负责原生思考、图像、工具和消息序列化。Crossnode 应传递模型选择和经过授权的配置，复用该适配器，避免自行重建 DeepSeek HTTP、思考签名和图片重传。OpenAI/pi-ai 兼容路径只用于确实选择了相应第三方路由的配置。

Crossnode 已有 `adapter:'deepseek-native'` → `@deepseek-ai/dsh-llm-deepseek-api-key` 映射，测试 `tests/dsh-official-runtime.test.ts` 覆盖路由、模型配置与凭据选择。这是已实现的测试覆盖；本文未执行这些用例，也未据此声称本次现场模型调用成功。

## 6. Crossnode 源码核对结果与本轮实施边界

以下行号为核对时位置，后续修复可能移动。

| 优先级 | 当前代码事实 | 建议及必要边界 |
|---|---|---|
| P0 | `dsh.ts` `createDshRuntime` 自建子进程、pending RPC、stdout 解析；不能把任何底层异常直接泄漏到桌面 Host | 先按闪退日志修复确切异常传播路径；用子进程故障隔离验证 Host 存活，不用模型付费调用代替故障验证 |
| P0 | `dsh.ts` 约789行把 RPC 错误变成通用 `DSH rejected a protocol request.`；stderr 只保留开头64KiB | 按官方 typed error 的做法保留脱敏的 code/message 和尾部诊断；区分协议拒绝、模型失败、进程退出与传输中断 |
| P1 | 官方 SDK 协议已被使用，宿主 transport/进程层仍重复实现 | 优先复用可用版本公开 `HarnessClient` 或 `JsonRpcLineTransport`；不要丢失本机定制分支、持久回执和受控权限功能；独立验证后替换 |
| P1 | `dsh-session-controls.ts` 直接使用安装版本 `HarnessSdkJsonRpcServer`/`JsonRpcLineTransport`，补旧版本所缺控制能力 | 这层不是模拟模型文字，但属于兼容扩展；版本升级要核对实际 API，不能重复安装新旧审批/问答处理器 |
| 已迁移 | 当前0.2.1原生缺少部分新版能力；官网0.2.2有 | 原生问答/审批、query、compact、plan/permission/goal已实现并完成新旧版隔离验收；旧版本保留相应兼容流程。未覆盖本机未提交修改 |
| 已迁移 | 旧版 `crossnode/setMode` 兼容规划提示；新版提供原生 plan/permission/goal | 已按官方服务、命令和持久状态接入，验收见第11节 |
| 保留 | 原 native session ID、home、prompt回执、grant/工具执行端核验、分支边界 | 不是重复造轮子；SDK 替换不得删除。第三方SDK不能替代 Crossnode 的本地权限执行边界 |

`JsonRpcLineTransport` 复用还需要注意通知消费者的异常边界。本机实现异步解析后调用通知回调；直接安装可能抛错的消费者仍会产生未处理 Promise 拒绝。仅把手写 RPC 换一个类名，不足以证明闪退已修复。

## 7. 接入验收应记录什么

1. 实际执行的 CLI/SDK 路径、版本和协议 identity；官方master、安装源码和产物分别记录。
2. 隔离 home 中初始化、新输入入队回执、持久完成事件、再次恢复原 session ID。
3. 取消、SDK子进程提前退出、stdin/stdout断开、通知消费者失败时，Host继续存活并给出准确状态；不自动重发。
4. 原生/兼容问答与审批各只处理一次，取消后不接纳迟到答复；未授权本地操作保持拒绝。
5. 原生 fork/steer 扩展按已确认 capability 验证；既有用户会话不作为故障注入对象。

本档案提供官方接口和源码差距；实际闪退原因、修复提交、回归数量及部署生效状态由本轮故障报告另行记录。不能把上述待验收项目标记为已经完成。

## 8. 2026-11-12 实施结果

- 保留已经接入的官方初始化、输入、持久回执、恢复、等待和关闭协议；使用官方 `dsh-llm-deepseek-api-key` / Messages 模型传输。
- 新增 `dsh-errors.ts`：保存 SDK 方法、JSON-RPC 数值错误码、进程退出码/信号及实际输入回执状态，经过 runner 和 coordinator 后仍保留这些诊断。任意响应正文、凭据和 stderr 不直接投影到界面；stderr 尾部收集尚未在本次替换。
- DSH 输出消费者/退出通知消费者抛错时，失败留在所属运行中，继续回收子进程和租约，不从 `close` 事件处理器逸出导致 Host 退出。消息不自动重放。
- 桌面浏览器原先超过128条排队事件就退出整个应用；现仅以原有字节容量管理排队，故障明确断开浏览器并拒绝待办，保留主窗口及正常退出/更新控制。新增原因/时间日志。历史闪退未有足够日志证明唯一触发原因。
- `tests/fixtures/dsh-official-messages-probe.ts` 使用本机实际 Harness 0.2.1-rc.2 和官方原生 Messages 插件，在独立 home 运行新输入与恢复输入；请求全部指向 loopback 模拟服务，真实模型调用为零。两次均收到实时文本和持久完成事件，恢复前后 session ID 相同，第二次请求包含第一轮上下文；每轮一次请求，没有标题生成请求。

没有直接替换宿主侧传输的具体原因：现有官方 `JsonRpcLineTransport` 仅提供异步请求结果，没有同步响应钩子。Crossnode 必须在同一 stdout 数据块的后续大量事件被处理前绑定原生 prompt receipt；直接替换会丢失已经验证的回执归属保证。保留低层协议适配属于有据的兼容实现，不声称已迁移到新版 `HarnessClient`。后续完成的原生问答/审批及query入口见第9、10节。没有覆盖本机未提交的 DSH 修改，也没有改用户选择的模型服务路由。

完整本轮记录见 [Claude / DeepSeek 故障修复](CLAUDE_DEEPSEEK_RELIABILITY_20261112.md)。

## 9. 官方SDK逐步适配：原生交互与执行器（2026-11-12）

已实现：

- `initialize.capabilities.userQuestions`，原生工具模式的 `approvalRequests`；旧版忽略新参数，继续已有兼容链路，不依据 serverInfo.version 拦截。
- 原生 `user-question/ask`、`user-question.cancelled` 的回答、取消及迟到答案处理；请求取消按 session ID + request ID 匹配，避免子任务串线。
- `approval/request` 的 allowed-once / rejected / cancelled 映射；按同一 callId 补齐审批操作详情，保持原有本轮授权判断。官方与旧处理器只响应一次。
- 0.2.2 已移除 `tools.mode`。改为在选定CLI安装中解析并挂载官方 `dsh-tool-executor-native`，旧版没有该模块时保留原配置。没有修改并发数、审批策略、执行时限或模型路由。

验收：

- 73项回归通过，覆盖新旧交互、权限、启动、原生回执、恢复和官方模型配置；类型检查通过。
- 独立审查代理运行34项测试并复核剩余审批及真实SDK证据，无剩余实质问题。审批详情和测试类型问题已修正。
- 官方npm `@deepseek-ai/dsh@0.2.2-rc.2` 仅安装于 `.scratch/dsh-sdk-022-20261112/`。其真实SDK server + Cordis + JsonRpcLineTransport 验证根会话原生问答、取消、一次审批、工具详情及子任务兼容回落；Agent/LLM服务为隔离夹具。
- 真实安装旧0.2.1及隔离新0.2.2均通过 `dsh-official-messages-probe.ts --questions`：两轮四次loopback模拟推理请求、每问题恰好一次回答，恢复前后native session ID相同。没有真实模型调用，也没有在用户原会话注入测试消息。
- 新版完整启动在修复执行器配置之前真实失败，修复后通过。原生问答旧行为也经隔离回退用例证实失败，新实现通过。

用户原DSH安装尚未升级；这次交付的是Crossnode新旧版本兼容适配。query入口随后完成，见第10节。后续还需迁移规划/权限的持久状态、核实目标执行和持久输入/分支扩展与公开SDK的对应边界，再评估可替换的宿主传输和关闭实现。各阶段以实际接口和回归结果为准，不将目录整理或类型声明视为运行验收。

## 10. 官方 session/query 与原生压缩（2026-11-12）

按选定安装中 SDK server 的公开 `query` 方法及命令服务协商能力，不依赖版本号。新版普通输入走 `session/query`，区分 `{kind:'prompt',messageId}` 与 `{kind:'command',execution}`；旧版仍用 `session/prompt`。同一输出块中大量事件不能挤掉原生消息回执，原恢复ID、目录及权限保持不变。

压缩使用官方 `dsh-commands` + `dsh-command-compact`，控制请求核验已恢复会话及官方命令定义身份，随后发送 `/compact`。依据 `commandId` 匹配 `session.query.completed` 才判完成，通知先于或晚于RPC回执均支持；不把入队、idle或仅命令应答当作最终成功。`sourceEventSeq` 决定是否真正压缩，不解析英文状态文字。空历史正常返回未压缩。

命令错误、RPC拒绝、断线及取消均不降级为模型消息、不自动重放。只有匹配后的命令结果进入 `crossnode/queryCompleted`，并投影到实际聊天正文；失败原因可见，重复通知不生成重复正文，未匹配的原始完成通知不作为回复显示。

本轮只挂载已有压缩能力的官方命令。plan、permission仍保留Crossnode现有模式/授权路径，goal仍未启用；直接挂载这三类命令可能被下一轮已有模式/权限设置覆盖，或开启尚未验收的持续执行，所以没有将它们冒称为已迁移。普通未注册斜杠输入遵循官方SDK的普通消息语义。

验证结果：

- 119项相关回归全部通过，含新增11项query时序/错误/取消测试和两项输出投影回归，类型检查通过。
- 独立审查代理运行最终query及输出投影52项、控制兼容11项均通过。审查发现的结果显示缺口已修复，补齐了RPC已应答但命令未完成时取消的验收，无剩余实质问题。
- 真实安装旧0.2.1与隔离官方npm新0.2.2均完成三轮对话，第二轮后压缩、关闭进程，再恢复原native ID继续对话。各只产生三次普通模拟推理和一次压缩模拟推理，没有额外标题或重发请求。
- 新版另验证普通输入中的中文 `/压缩`：收到关联的原生命令完成结果，实际聊天输出投影显示压缩说明，压缩后原上下文恢复正常。
- 入口：`tests/fixtures/dsh-official-messages-probe.ts --compact`（两版本），`--query-compact`（新版原生命令）。全部使用loopback模拟Messages服务，真实模型调用为零，不触碰用户原会话。

本地私有证据目录：旧版 `.crossnode/dsh-latency-native-Nbiudf/`；新版控制 `.crossnode/dsh-latency-native-6IRc4H/`；新版中文命令及显示 `.crossnode/dsh-latency-native-bUAu3j/`。这些证据不随源码发布。

## 11. 原生 plan、permission 与 goal（2026-11-13）

第10节记录迁移前状态；本节为后续最终实现。

- 新版按选定安装的公开能力加载官方 plan-mode、permission-presets、goal、goal-round-driver、command-goal、tool-goal。旧版不加载不存在的原生控制能力，保留兼容行为；没有覆盖原DSH安装或会话。
- 原生plan与sandbox、approval独立，退出规划保留原权限。Host已确认的nativePlan使用该语义；能力尚未确认的旧式规划仍受原只读授权约束，即使实际运行了新版也不能突破它。
- 显式设置意图、先前已应用意图、原生实际状态分别处理。原生命令的持久状态不会被下一轮旧设置覆盖；UI同值重选、连续不同字段更新、冷恢复、分支和新上下文均有回归覆盖。实际权限送回Host按原授权验证，不能以状态快照扩大当前grant。
- 原生goal创建、编辑、暂停、清除和显式恢复走SDK命令。恢复后保持disarmed，不自动重发objective。目标命令等待关联完成通知；模型在普通消息内创建目标时，也等待跨轮首终态和收尾输出，避免低层wait在轮间idle提前结束。
- 目标暂停/停止由独立控制通道发送原生pause/clear，确认回执或同目标状态后更新；未知不重发或假报成功。尚未启动的排队目标仍可按原流程取消。显式轮数上限继续使用原Crossnode控制器，不忽略用户上限。
- 新版子任务等待兼容公开waitForTreeWork，旧版保留waitForChildren。未关闭子任务来绕过兼容问题。
- 界面显示原生实际状态和待应用选择；原生英文plan参数与goal状态子命令保留准确语义，菜单补全发送所选命令，SDK支持的目标图片输入不被旧快捷限制拦截。成功、取消和失败说明准确投影。

隔离运行使用真实安装旧SDK0.2.1和独立npm新SDK0.2.2，推理服务全部为loopback模拟Messages，无真实模型调用：

1. 新版原生plan、permission后关闭进程，恢复同一native ID；规划和权限保存，plan off不改变权限。
2. 原生goal暂停后关闭，恢复保持disarmed；明确resume继续同一goal ID并完成，完成后重启无重放。证据 `.crossnode/dsh-latency-native-YY4tzN/state-report.json`。
3. 普通消息内模型create_goal跨轮执行，update_goal完成后展示最后一轮正文；证据 `.crossnode/dsh-latency-native-S38GK5/state-report.json`。
4. 旧版规划只读、退出恢复、原上下文重开后继续对话通过。入口 `tests/fixtures/dsh-native-state-probe.ts --legacy`。

独立审查发现的意图覆盖、权限边界、跨轮完成、首次终态、暂停及UI路由问题均已修复。最终222项回归全部通过（无跳过），类型检查通过；其中真实浏览器验收命令补全、完整参数和SDK入口。前一轮状态字段新增导致严格解析忽略快照的问题也已通过最终真实SDK暂停/恢复验证修正。Windows本地新旧SDK的这些结果不替代macOS或远端网络故障现场验收。

## 12. 实际会话的浏览器/命令阻塞（2026-11-13）

用户后续真实会话出现多条STATE_UNKNOWN，已定位为旧公网导航unknown被Host扩大为全项目阻塞，SDK仍已发现并调用浏览器工具。现按可信创建范围保护原浏览器/URL，保留unknown证据，同时补执行前未执行标识、最小阻塞摘要、模型指引和UI分类。73项相关回归及最后Task Browser组合22项通过（集合交叉不累加），实际生产数据库只读验证全局阻塞从1条变0条，原未知记录和同资源保护仍保留。详见 [实际会话修复记录](DSH_BROWSER_WORKSPACE_RECOVERY_20261113.md)。源码、构建及当前Host加载状态分别记录，不以SDK隔离回归冒称实际应用已更新。

## 13. macOS 桌面版内置 CLI（2026-12-10）

- **官方文档和静态实现**。发现通过应用的标识和固定布局识别内置 `dsh`，扫描期间不执行启动器。读取器使用应用内的 Electron 解析 `app.asar` 中的档案依赖和 SDK 控制模块。受保护包向 Host 和持有 `index`、`runners` 密钥的 runner 提供同一读取器。参见[内置命令运行时](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md#bundled-command-runtime)。
- **隔离测试**。Node 替身覆盖档案解析、按清单定位 SDK、控制能力验证、带噪声的标准输出、诊断脱敏、取消和缓存失效。CNPK 测试覆盖 runner 与 Host 的读取权限。
- **真实桌面运行时验证**。本机 `DeepSeek Harness.app 0.2.2-rc.5` 的内置 Electron 从实际 ASAR 解析出两个模型和原生状态控制能力，验证期间没有发出模型请求。

## 14. 2026-12-13 指定路由的模型目录读取

`dshModels(input, selectedProvider)` 只遍历 `providers` 中的指定路由，其他路由的嵌套内容不会消耗该次读取的深度和对象预算，也不会覆盖默认模型或推理档位。未指定路由时继续读取全部可用路由。选中分支与全量读取保留原有限制，超限仍返回 `MODEL_CATALOG_LIMIT`。

此项只调整 Crossnode 的目录投影。隔离测试使用合成配置，覆盖未选路由过深、对象过多、嵌套模型及预算拒绝。未在真实 DSH 大型配置上实测。

## 15. 2026-12-13 Swarm 长流进度与错误摘要（#22）

DSH SDK 的 `session.event` 提供持久事件。当前受控适配器通过插件的 `agent/assistant-stream` 观察实时增量，沿用 Crossnode 私有的 `crossnode/activity` 通知。未新增或改变官方 SDK 方法、工具授权和恢复条件。

- `reasoning-delta.text` 与 `tool-call-delta.argumentsDelta` 仅在字符串非空时更新进度。会话及尝试切换后立即上报，连续同阶段最多每 15 秒一帧，结束时清理。没有后台定时心跳，通知只包含会话 ID 和阶段。正文增量仍按原协议转发，空正文跳过。
- `swarm_status` 与 Watchdog 使用同一组数据，公开 `last_activity_age_ms`、`activity_phase`、`activity_source`、`waiting_for`、`running_commands_count`、`local_process_alive`。未观测到本机进程时返回 null。成员各自的命令输出参与进度统计，其他成员在同工作目录执行的命令、尚未送达的催促不刷新该成员的时间。
- 普通静默告警维持 180 / 360 秒。考虑到构建和外部工具可能长时间没有输出，等待工具或命令的提示阈值分别为原强告警阈值的 2 倍和 4 倍，默认 12 / 24 分钟。等待用户输入或审批期间不催促。提醒不终止任务。
- 请求失败保留主码 `NATIVE_PROVIDER_FAILED`，只对结构化的 `TRANSPORT` 与 `MALFORMED_RESPONSE` 提供 `subcode`。未知类型仍使用通用摘要。原始错误正文不进入转发的终态事件，未增加模型重试或工具重放。

证据分层：本机相邻源码版本为 0.2.3-alpha.2。另从官方 npm 的 [dsh-llm 0.2.2-rc.5](https://www.npmjs.com/package/@deepseek-ai/dsh-llm/v/0.2.2-rc.5) 完整性校验包静态核对了两种增量字段和错误码。实际隔离运行使用已安装的 DSH 0.2.2-rc.2，对本地回环服务完成了首轮与原生会话恢复。长流和真实停流对照使用模拟时钟，见 `tests/dsh-swarm-progress.test.ts`。未获取报告人原始会话，未在其真实模型环境复现。

## 16. 2026-12-13 Command Code 第三方额度（#23 补充）

DSH 选择 Command Code 官方推理地址时，在执行节点沿用已选择的 API Key 引用，只读查询 `https://api.commandcode.ai/alpha/billing/credits`。只取 `windowLimits.fiveHour` 与 `windowLimits.weekly` 的用量、上限及重置时间。保留 DeepSeek API、账号模式与 OpenCode Go 的原有分流。参考 [Command Code 用量说明](https://commandcode.ai/docs/resources/usage-limits)。该查询属于 alpha 接口，字段解析和目标选择使用模拟响应验证，没有使用真实账户。
