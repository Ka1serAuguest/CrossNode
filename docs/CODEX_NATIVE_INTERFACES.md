# Codex 官方 SDK / App Server 接口与 Crossnode 适配档案

### 2026-12-13 Windows Store 更新与默认目录续接

- [官方配置参考](https://developers.openai.com/codex/config-reference/)将 `notify` 定义为命令。用户层若指向 WindowsApps 下固定包身份、架构和内部路径的 Codex 通知程序，且执行文件存在、真实路径一致，仅把包版本移出绑定，使用独立 v3 摘要。保留参数、其他命令、MCP、权限、命名覆盖层和未知字段。其他配置继续使用 v2。
- 旧 v1/v2 通过原摘要、已有备份、同一配置的包版本或本机缓存的版本号来核对。缓存位于 `%LOCALAPPDATA%/Crossnode/cache/codex-store-versions`，按旧摘要索引，只记录数字版本号。任何线索都必须能复算原摘要，并且配置语义仅允许上述版本变化。无法验证时保留原判断。不修改原生配置或历史档案。
- 同一档案向前保存后，本机无参数启动可将隐式默认目录补全为同一 `.codex`。只在历史兼容性比较中接受本用户 OpenAI Codex 和 Crossnode 的版本化 CLI 路径迁移，当前文件须真实存在且未被重定向。运行中的实例仍按精确绑定决定能否复用。不会自行选用其他程序或沿用旧授权。
- 核对本机 0.177.1 已导出的 [App Server](https://developers.openai.com/codex/app-server/) 恢复与配置读取参数。隔离 SQLite 回放 25 份真实会话配置，每份仅抵达一次模拟启动入口，保留对应线程和旧快照。没有向模型提交消息，未验证运行中的桌面端。

### 2026-12-12 原生配置变更与档案校验

- 续接时先验证两端历史快照及各自的摘要。对同一个 Codex 档案，若新修订和旧修订都绑定了配置文件，允许保存后的摘要变化。目录、命名档案、执行参数、环境引用、节点仍独立比较。受管理 CLI 路径恢复也使用同一规则。启动时校验当前配置，常驻进程仍按实际运行配置决定能否复用。
- 已核对 [App Server 的 thread/resume](https://learn.chatgpt.com/docs/app-server) 与 0.177.1 实验 schema。回归用隔离目录和 SQLite 模拟重启、原生配置变化、用户保存与旧线程续接，替换模型启动入口并检查只调用一次。另有历史快照只读比对，未向线上模型重发用户输入。
- 按[配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)忽略已知终端显示偏好及提示确认记录。保留影响恢复工作目录的 `tui.resume_cwd`，不整体跳过 `tui`。兼容旧文件尾部连续追加的多条项目信任记录。

- [官方配置分层说明](https://learn.chatgpt.com/docs/config-file/config-basic)区分用户配置、命名档案及受信任的项目层。已用本机 0.177.1 重新生成实验 schema，核对 `ConfigReadParams` 的 `cwd`、`includeLayers` 和 `ConfigReadResponse`。本次没有新增协议方法。
- Crossnode 的 `config_sha256` 是启动前校验，独立于 App Server 的有效配置和进程复用检查。新版分别解析用户文件与命名文件，忽略注释、表键顺序、仅含信任等级的项目记录、推理与显示偏好及用户层默认模型。命名档案中的模型、提供商、认证选项、权限、MCP、通知命令与未知字段仍参与摘要。解析不支持的语法时保留原字节校验。项目层仍由 Codex 决定是否加载，配置变化仍会使旧的进程复用证据失效。
- 旧摘要可由当前原文、追加项目记录前的原文或同目录 `config.toml.bak` 核实。后两种情况还要求新旧绑定一致。无法核实时，用户可从失败消息重新加载并保存档案。保存会生成新修订，原有会话的兼容性检查仍生效。不会覆写原生文件、历史快照或重发消息。

2026-12-12 补录。保留 App Server 的 `turn/start` 和 `turn/started`，在现有主回合通知上标记开工。子线程、重放和未匹配的帧不能作为本轮开工证据。见[首发优化](AGENT_STARTUP_ROUNDS_1_2.md)。

核对日期：2026-11-13（Asia/Shanghai）。本档案区分公开文档、安装版本导出、现有代码、回归测试和实际运行证据。接口存在、类型检查通过、模型真正执行成功是不同结论。

### 2026-12-12 补充核对 · 原生线程待命

本机 0.177.1 重新生成实验 schema，核对 `hooks/list`、`thread/read`、`thread/goal/get`、`thread/start`、`thread/resume`。沿用[官方 App Server 的线程生命周期](https://learn.chatgpt.com/docs/app-server)及[选定版本协议](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/README.md)。恢复支持 `excludeTurns`，不支持 `deferGoalContinuation`。只对有明确无目标证据的待机线程提前恢复。首次输入、授权确认和发送仍在正式回合中。新验证没有新增原生方法。见[第五轮隔离实测与边界](AGENT_STARTUP_ROUND_5.md)。

### 2026-12-12 补充核对 · 远端连接

已将同一版原生 doctor 和 App Server 的系统代理选项用于远端 Windows 节点。程序、账号环境与系统代理均在执行节点解析。Linux 保留原生网络设置，按主线程已证实的回退结果调节常驻进程的留存优先级。未新增原生协议方法。适用条件、验证范围及缺口见[第四轮记录](AGENT_STARTUP_ROUND_4.md)。

### 2026-12-12 补充核对 · 本机 Codex 网络连接策略

Windows 桌面档案的「概况」提供自动选择、跟随 Codex 默认设置、使用系统代理。偏好按档案独立保存。原生账号、配置文件、历史修订、会话权限和用户环境变量保持不变。设置影响新启动的本机 Codex 进程，活动轮次继续使用原进程。恢复会话时保留原线程 ID。

- 官方实现核对：[0.177.1 的功能表](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/features/src/lib.rs#L1797-L1810) 将 `respect_system_proxy` 列为默认关闭的实验功能。`system_proxy_fallback` 是单独的选项。选择系统代理时在 App Server 启动参数中增加 `-c features.respect_system_proxy=true`。跟随默认设置时省略该参数。
- 官方诊断：[doctor 的 Responses 连接检查](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/cli/src/doctor.rs#L2236-L2363) 调用[原生握手探测](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L712-L777)。执行 `doctor --network-only --json`，只有状态成功且握手结果为 HTTP 101 才算 WebSocket 可达。连接升级后只短暂观察立即关闭，不能推断长回复稳定性。手动检测比较两条路径，不提交模型输入。
- 自动检测限本机 Windows 的原生 codex.exe、启用的回环代理、未显式传入代理环境变量的档案。默认握手失败且系统代理的 HTTP 与 WebSocket 检查都成功时，才自动改用系统代理。其他情形保留原生默认设置。宿主在后台监测本地设置和可执行文件信息，相同条件的结果复用 24 小时。短期内多次回退可提前复查。发送不等待检测，不重新提交输入。
- 证据分层：0.177.1 的实验 schema 核对了 `config/read`、`experimentalFeature/list` 和 `warning`。隔离 App Server 读取功能状态为关、开、关。实际档案原生网络对照中，默认握手 0/5，启用系统代理 5/5，均为检测时点的结果。构建后 Worker 加真实 CLI 连接本地模拟服务，覆盖预热、常驻、切回默认、再次启用系统代理。4 次用户输入均单次交付并沿用同一线程。线上首响应分位数及长回复稳定性待实际使用验证。

### 2026-12-12 补充核对 · 预热与首段响应

- Windows 选定 CLI `0.177.1` 重新导出实验 schema。核对了 `ThreadListParams.ancestorThreadId`、`ConfigRequirementsReadResponse.requirements`、`ErrorNotification.willRetry`、`WarningNotification.message` 和线程标识。保留原 0.167 系列归档，这次没有新增协议方法。
- [官方 App Server](https://learn.chatgpt.com/docs/app-server) 的 `turn/start` 应答可以确定原生接收时间。Worker 的交接、配置、线程创建或恢复、子代理查询、消息提交和确认用进程内时钟测量。工作台从同轮事件分别计算首次活动和首段正文，计入工具执行的总时长不直接归因于模型。
- 只在主线程恢复成功且支持按祖先查询时，让持久 Worker 的初次配置证据读取和 `thread/list` 并行。两项完成后才提交输入。缺少原始配置证据或热切换已拒绝时，放弃旧进程上的多余查询，新进程仍执行完整检查。验证见 `tests/codex-live-worker.test.ts`。
- [0.177.1 的内置提供方合并规则](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/model-provider-info/src/lib.rs#L772-L803) 对 OpenAI 只合并目录 URL。不能把[自定义提供方的 WebSocket 设置](https://learn.chatgpt.com/docs/config-file/config-reference)套到内置通道上。[该版本的连接状态](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/core/src/client.rs#L838-L860)在当前模型客户端内保留。Crossnode 保持原路由、账号、权限和重试策略，不代发探测消息。
- 诊断使用原生 `error` 的 `willRetry` 和 `responseStreamDisconnected`。该版本只用 `warning.message` 提示改走 HTTPS，按已核对的固定前缀识别。首条重连通知至该提示的间隔不含更早的连接等待。缺少边界就不显示该间隔，不复制原始错误或请求内容。验证见 `tests/bridge-startup.test.ts`。
- 真实 CLI 与构建后的持久 Worker 连接本地模拟 Responses 服务，服务拒绝 WebSocket 升级。新建、常驻续聊、重启 Worker 恢复、再次续聊共 4 次输入，同一个原生线程，每轮恰好 1 次本地 Responses 提交。首轮和恢复轮各收到 4 条重连通知，常驻轮均为 0 条。这是隔离验证，尚无新版线上推理延迟对照。

## 1. 接入层的选择

官方 [Codex SDK 文档](https://learn.chatgpt.com/docs/codex-sdk) 和 [App Server 文档](https://learn.chatgpt.com/docs/app-server) 将非交互任务与完整客户端分开。Crossnode需要持久会话、流式事件、审批和运行中交互，因此继续使用官方 App Server 是匹配的原生接入，不必为名称包含“SDK”而改成更窄的执行封装。

| 层 | 本次版本 / 证据 | 职责与适用范围 |
|---|---|---|
| Codex CLI / App Server | 实际本机 `0.167.0-alpha.4.1`；版本输出及两种schema导出 | JSONL双向请求/通知、线程/轮次/工具、权限、原生历史和控制 |
| TypeScript `@openai/codex-sdk` | npm发布包 `0.167.2`；声明及源码只读核对 | 通过exec JSONL包装普通启动、续聊、恢复、流式运行；不等同完整客户端请求处理器 |
| Python `openai-codex` | PyPI发布包 `0.167.2`；wheel AST核对 | 同步/异步App Server封装、高层Thread/TurnHandle及低层协议对象 |
| OpenAI API / Agents SDK / 托管Agents API | 独立产品，不纳入本地CLI版本号 | 不能替代既有Codex本地历史、登录或执行权限合同 |
| Crossnode Host / CNS | 本仓库实现 | 本地项目工具授权、连接、UI状态和结果持久化；不能因原生SDK存在而取消执行端权限判断 |

既有用户Codex安装、配置、账号和原会话不能作为升级试验场。新旧版本验收使用独立目录与受控模拟推理服务；一次生成schema不启动模型。

## 2. 不重不漏的有界清单

完整条目由实际导出的联合类型生成，而不是从手写文档标题猜测：

| 分类 | 全量方法数 | 默认生成表面 | 仅实验导出 |
|---|---:|---:|---:|
| Host → Codex 请求 | 182 | 108 | 74 |
| Host → Codex 通知 | 1 | 1 | 0 |
| Codex → Host 请求 | 11 | 10 | 1 |
| Codex → Host 通知 | 86 | 86 | 0 |
| 合计（方向+方法唯一） | 280 | 205 | 75 |

另记录TS SDK全部34项根导出、Python SDK全部37项根导出及172个公开方法定义，CLI公开帮助树75个节点。同步/异步包装和CLI入口作为调用表面记录；底层同一个协议方法不重复计作不同能力。默认方法也可能包含实验字段。

- [方法覆盖表](codex-native-reference/METHOD_COVERAGE.md)
- [协议机器清单](codex-native-reference/app-server-inventory.json)
- [SDK机器清单](codex-native-reference/sdk-inventory.json)
- [CLI机器清单](codex-native-reference/cli-inventory.json)
- [各类别产品关联与待办决定](codex-native-reference/category-decisions.json)
- [完整schema与重建说明](codex-native-reference/README.md)

“不漏”限定为上述版本、发布包根导出与公开帮助/协议表面。不能据此声称覆盖未来版本、隐藏内部入口或所有产品功能均已实现。所有条目都有复盘分类，未集成项必须保留原因与状态，不能为提高覆盖率删除。

## 3. 当前核心合同

### 连接与结果

App Server先 `initialize`，等待应答后发 `initialized`。客户端请求带ID；通知不带ID；服务端请求仍需Host准确响应。初始化不是模型完成。`turn/start`应答仅绑定轮次；只有同一thread/turn的终态才能结束该轮。`turn/interrupt`应答也是受理取消，仍须等待实际轮次终止。未知交付不能自动重放。

连接复用、原生进程复用、线程上下文复用分别验收。意外断线时必须核对原生线程和已确认操作，不以新建线程代替恢复。正常停止、Host关闭与网络丢失的合同不可混为一谈。

### 会话、分支和历史

`thread/start`、`thread/resume`、`thread/fork`是原生边界。本机fork schema具有 `beforeTurnId`、`lastTurnId`、`deferGoalContinuation` 和 `excludeTurns`；resume支持 `excludeTurns`，没有 `deferGoalContinuation`，不能发送一个被忽略的字段就声称目标不会自动恢复。响应不携带历史与模型失去上下文无关。恢复/分支同样不能假设 `dynamicTools` 字段存在：本机版本只有新线程支持，需依选定版本判断。

`thread/read`、`thread/turns/list`、`thread/items/list/read`提供读取表面。Crossnode自身的分支、归档、回收站和重发记账具有本地产品语义；不能直接使用原生删除/回滚去悄悄撤销已执行的文件操作。

2026-12-04 实测 Windows CLI `0.167.0-alpha.4.1` 的裸 App Server 普通首轮结束后，`thread/read` 可以返回空的 `thread.name`，同时 `thread.preview` 已含首条输入和宿主注入的上下文。Crossnode 读取当前线程的 `thread.name`，并在回复中或空闲时消费同线程的 `thread/name/updated`。成功轮次沿用现有的有限重读预算，手动标题继续优先。原生名称尚空时显示「新会话」。[OpenAI App Server 线程接口](https://learn.chatgpt.com/docs/app-server#threads)

按用户于 2026-12-04 的选择，Host 仅为仍待命名的普通 GPT 用户回合传递命名意图。适配器通过 `turn/start.additionalContext` 提示 GPT 在本轮取名。新工具目录提供 `crossnode_set_thread_title`；恢复旧线程且 CLI 无法刷新工具时，适配器识别本轮专用的一条 commentary，从 Crossnode 的展示事件中移除命名标记，保留正常回答。此兼容消息属于该轮的原生记录。新工具的调用和随后的续答属于同一个用户回合，可能分为两次模型请求。两条路径均先用 `thread/read(includeTurns:false)` 复核身份和空名称，再对同一 ID 调用 `thread/name/set`。侧栏沿用已确认的原生名称；模型略过命名或写入失败时，后续普通用户回合可再次尝试。

### 模型与配置

`model/list`包含分页和模型能力，必须消费全部游标，描述/推理强度应来自模型条目。列表是目录，不是实际推理权限证明。`config/read`、requirements、用户配置、项目配置、managed配置与选定可执行文件共同影响运行。只查全局文件不足以判断常驻实例是否仍可复用。

模型/思考强度、权限、规划模式变更要区分本轮与持久设置，核对服务端回执后再更新本地表示。账号信息和额度不是同一个频率/缓存合同；登录凭据只能经现有受保护通路读取，不应写入诊断档案。

#### Fast 速度档（2026-12-04）

Crossnode 在推理强度面板独立选择 Fast。`model/list` 的 `serviceTiers[].id` 可返回 `priority`，旧目录也会在 `additionalSpeedTiers` 中返回 `fast`。若 `config/read` 返回 `features.fast_mode=false`，模型仍可能公布这些档位，界面应禁用开启。会话未指定速度时，界面读取 `config.service_tier`。仅凭 `defaultServiceTier` 判断 Fast 已开启会误报。[OpenAI 速度设置](https://learn.chatgpt.com/docs/agent-configuration/speed) · [配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)

`native_controls.fast_mode=true` 映射到 App Server 的 `serviceTier="priority"`，`false` 映射到 `"default"`。未设置的新会话省略该字段，交由原生配置决定。同一线程的显式选择适用于后续轮次，恢复默认时释放先前覆盖。原生目标自主发起推理，速度变化需先经 `thread/settings/update` 及其设置通知确认。推理强度仍由独立字段控制。[App Server 轮次设置](https://learn.chatgpt.com/docs/app-server#start-a-turn)

#### GPT 输出速度（2026-12-04）

每次模型响应以 `thread/tokenUsage/updated.tokenUsage.last.outputTokens - reasoningOutputTokens` 计非推理输出。纯文本响应可以包含多个 `agentMessage`。优先取各文本项的 `startedAtMs` 至 `completedAtMs`，合并重叠时段，排除项间空档。原生时间不完整时，全部文本项均有可测分片才改用执行器接收分片的单调时钟。工具参数混入用量或时长无法确认的响应跳过；独立的 `subAgentActivity` 状态通知不计作工具调用。这个速率是客户端对文本输出的估算，非推理输出仍可能含通道格式 token。[OpenAI 输出计数说明](https://developers.openai.com/api/docs/guides/token-counting#understand-output-token-counts)

最近速度取最后一个合格响应。本轮平均为当轮所有可测响应的非推理输出之和除以相应时长之和。近期峰值取最近最多 24 个合格响应的最高平均速率。旧快照只有一个速率时，Host 可按保存的原生文本项时间和用量只读恢复已完成回合的统计。近期样本只从当前模型和所选分支的原生续聊链补齐。新一轮尚无可测速输出时，面板将保留最近一次有样本的平均并标为「上次平均」。

### 工具、权限与交互

当前schema导出的服务端请求全部为：

| 请求 | 需要核对的边界 |
|---|---|
| `item/tool/call` | dynamic tool namespace/name、thread/turn/call归属、参数schema、工具结果/图像、当前grant |
| `item/commandExecution/requestApproval` | 原生命令、实际可用决定、附加权限、原执行范围、取消与迟到结果 |
| `item/fileChange/requestApproval` | 文件修改范围、单次决定、原轮次归属 |
| `item/permissions/requestApproval` | 请求权限子集、批准范围与保存期限；不能用布尔接受扩大原权限 |
| `item/tool/requestUserInput` | 原问题ID、选项/自定义答案、blocking/auto-resolution和取消 |
| `mcpServer/elicitation/request` | form/url及扩展form能力声明、请求关联、取消、浏览器完成反馈 |
| `account/chatgptAuthTokens/refresh` | 仅在集成自己拥有外部token生命周期时提供，不能臆造或泄漏凭据 |
| `attestation/generate` | 可选能力；仅真实支持时声明并返回真实材料 |
| `currentTime/read` | 请求线程对应执行环境的时间信息，准确响应schema |
| `applyPatchApproval` | 旧协议审批兼容面，不能混用新协议返回结构 |
| `execCommandApproval` | 旧协议命令审批兼容面，不能混用新协议返回结构 |

本机生成的动态工具定义、结果和图片schema与公开文档一起作为源。未实现的请求应准确报告未支持；不声明支持、不默认批准、不把所有请求误判成MCP故障。

### 规划、目标、子任务与后台操作

原生规划使用 `collaborationMode/list` 与 `turn/start.collaborationMode`，不要只追加“请规划”文本冒称原生模式。目标API有set/get/clear及更新通知；仅元数据读写不等于跨轮目标执行、取消、额度与Host grant续期已经正确集成。

子任务的身份、实际活跃轮次、父子关系与结束确认由原生事件核实。后台终端、命令执行和shellCommand各有不同权限合同；尤其不能把脱离线程sandbox的入口用作无差别执行捷径。它们作为完整复盘项记录，不因官方提供就自动启用所有表面。

2026-11-13 新旧真实 CLI 进一步确认：标准子任务调用通过 `collabAgentToolCall` 和子线程 `turn/started/completed` 建立生命周期，不一定有子线程 `thread/started`。`sendInput` 的完成回执可能仍带上一轮的 completed，`closeAgent` 的完成回执可能带关闭前的 running；不能用这些快照覆盖已经观察到的新轮或真实终态。Crossnode已按原调用、原子线程与轮次区别投递和执行，子任务生成图片也保留独立来源与图片身份。独立 `subAgentActivity` 路径在本轮真实场景未触发，不能把手写事件当真实验收。

### 失败、工具参数和客户端时间

原生 `turn/completed.error` 的公开信息进入会话错误展示，`willRetry:true` 的 error 通知不会提前终止会话。真实0.165/0.167中，HTTP401可能表现为 `httpConnectionFailed{httpStatusCode:401}`，HTTP400可能是 `other` 加 JSON message；展示按实际公开原因处理，保留字段说明、过滤凭据、不把原生中断改造成用户取消或成功。

动态工具请求、Crossnode回执及原生 `dynamicToolCall` 最终项按thread/turn/call身份合并。参数校验前记录请求事实，只有校验明确未执行时附 `executed:false,phase:input_validation`；普通failed/INVALID_REQUEST不被猜成从未执行。旧结果先到或缺少请求记录时仍显示错误，避免失败消失或重复计数。

`currentTime/read` 已按两个版本的实际schema实现：请求为threadId字符串，回应 `currentTimeAt` 为客户端所在运行节点的整秒Unix时间。该只读请求不建立线程所有权、不签发grant、不做时区转换，可在初始化过程中回答。模拟原生请求回归通过，实际CLI在本轮场景未主动触发该请求，证据不混用。

### Linux云端耐久运行

当前普通Linux Codex已进入Crossnode共用的独立worker、事件日志和常驻CNS控制服务；旧台账“仅Claude durable、Codex仍绑SSH”已更正。本轮补齐Codex thread/turn/prompt原输入证明、停止收据、Host重启后的OAuth回执和图片导入。旧Claude收据仍按原格式处理，Codex不冒用Claude消息UUID。

Host重启只读补收既有输出，不自动重发prompt或恢复旧工具grant；短暂SSH断线在同Host下保留原grant，是不同路径。原生终态和worker终态必须对应后才结算。图片来源先持久化，artifact与图片状态共同提交后才删除传输副本，缺文件不会伪造成功。

官方Linux0.165与0.167.2通过独立/tmp、loopback模型、真实SSH reset；0.167.2也通过当前常驻CNS controller组合验收。只读模拟Host重接、明确停止和控制权核对均有证据，未触碰用户原会话或账号。详见 `.scratch/codex-durable-20261113/REPORT.md`；不是Mac验收或真实线上模型负载基准。

### MCP OAuth 原生合同（2026-11-13 隔离核实）

`mcpServer/oauth/login` 返回授权 URL 与可选 `loginId`，最终结果由 `mcpServer/oauthLogin/completed` 通知确定。以请求、原线程、服务和原生登录 ID 关联；URL 不是登录成功，登录成功也不是 MCP 已连接。旧版本缺失或 null 登录 ID 时，只能关联同线程同服务的唯一未确认请求。

实际 0.165 与 0.167 均无 MCP OAuth 取消 RPC；账号登录的 cancel 属于另一套流程，不能代用。关闭界面或结束本地等待不等于取消原生授权。未知请求沿原 ID 读取记录；用户明确重新授权时使用独立新请求，保留旧未知事实。

原生回调监听位于执行 CLI 的节点。默认实测为 `http://127.0.0.1:<动态端口>/callback/<随机路径>`；远端需建立同端口 loopback 转发，不能改写原始 URL、state、redirect_uri 或 PKCE 参数。完成时停止接受新连接，已有回调响应自然结束；Host 退出强制清理自己的转发。凭据存储、授权码交换与 PKCE 均交给原生实现，Crossnode不代存 token。

真实新旧 Windows CLI + 独立 home/loopback OAuth 证明成功、拒绝、原生超时、放弃等待后继续完成；外部模型调用为0。私有证据 `.scratch/codex-mcp-oauth-phase3/ACCEPTANCE.md`。Host/worker/UI及转发验收另列在进度文档，不把本机原生协议验收当真实远端服务器验收。

### 原生目标运行的已验证边界

真实 0.165/0.167 中，`goal/set(active)` 会直接发起推理，普通回复结束后自动续行；`turn/interrupt` 停止当前轮但仍保留 active goal，`goal/set(paused)` 保存暂停却不停止在途轮。冷 `thread/resume` 也可能立即恢复 active goal。因此这些不是纯元数据调用。第六组已接入一个Host授权目标承接多个原生turn，最后原生goal状态、原轮次、子工作及工具请求一起结算后才发布聚合结果。旧Crossnode控制的目标不会自动迁移。

冷进程可在加载线程前 `goal/get` 磁盘状态并 `goal/set(paused,origin:automatic)`，新旧实际验证此过程不推理、不加载线程。Crossnode先暂停原active状态再恢复原线程，普通输入不会意外激活旧目标；明确继续目标才 `goal/set(active,origin:user)`。`interrupt:false` 仅持久暂停未来续行，当前回复自然结束；`interrupt:true` 还需原生interrupt及真实终态。只有fork支持deferGoalContinuation，resume从未传入该无效参数。

原生goal没有独立SDK id；Host自己的goal_id与原生threadId、createdAt、objective分别保存，不混作SDK字段。自动目标首轮没有userMessage UUID，按goal/set回执及对应turn/started建立目标输入证明。每轮原锚点更新最新turn，完整目标只接受一个Host命令，未知交付不自动重放。

原生objective最大4000字符（真实4001拒绝）。goal/set不接受图片或额外输入；Crossnode完整编译prompt含权限、扩展、附件说明时，先在原thread通过`thread/inject_items`注入一次raw user message（input_text及input_image），ACK后才激活目标。注入前先验证objective及resume状态，失败不改变历史。SDK的items/list不显示此raw项，不能用列表推断注入失败后重试；丢ACK保持未确认，不重新inject/set。用户输入和上下文不因原生目标路径丢失。

新旧Windows官方CLI已验证目标多轮、dynamic工具、complete通知后的最后正文、pause/clear/resume、同上下文普通续聊、图片与编译上下文一次注入。Linux0.167.2+常驻CNS+production worker通过目标中途断TCP、同grant两轮工具、恢复及自然结束暂停。原生plan也按collaborationMode保持。证据见 `.scratch/codex-native-goal-adapter-20261113/REPORT.md`、`.scratch/codex-native-goal-input-20261113/REPORT.md`、`.scratch/codex-goal-cloud-20261113/REPORT.md`；没有调用外部模型或修改用户任务。

### 原生权限配置的选择和默认

NativeControls可选`codex_permissions:{mode:'profile',id}`或`{mode:'default'}`，与旧sandbox字段互斥。实际原生字段是`permissions`，不是command/exec的permissionProfile。用户目录、手动ID和跟随默认接同一运行合约；profile名称、allowed与extends不用于推断或扩大Crossnode本机grant。

`permissions:null`不重置默认，已加载线程的resume也不能用作热更新。Crossnode在发送输入前使用`thread/settings/update`并核对精确通知；相同已确认策略直接复用，不等待无变化时可能不存在的通知。原生拒绝不降级放宽策略。

已有线程选择“跟随默认”时，以无prompt的ephemeral新线程取得实际默认基线并unsubscribe，不从当前线程的持久override猜默认。完整legacy policy含roots/network时，冷resume回执先作为观测值，首个输入前再以完整policy收敛确认；profile/default的plan保留原policy及deny规则，Crossnode计划模式项目grant单独只读。源码测试、真实新旧CLI和平台原生实际enforcement边界分别见 `.scratch/codex-permission-adapter-20261113/ACCEPTANCE.md`。

### Windows进程拥有与原生关闭

真实验收发现Codex插件Git子进程会继承stdio；仅杀父进程或事后taskkill可能使close永远等不到输出管道关闭。Windows版本现复用既有native executor的Job Object机制，专用`crossnode-agent-process.exe --stdio-agent`在创建时绑定整个子树、原样传输stdio、透传exitCode。父进程、包装器、Host退出或输入EOF均回收该Job内的后代，不操作其他进程。旧命令executor协议和已运行helper未被替换；新helper进入安装/发布清单。新旧真实Codex主动关闭以及6项真实进程树故障回归通过，未把关掉读管道当作子进程已停止。

## 4. 首轮代码复盘：事实与待验证项

本节保留首轮定位时的待办，不是最新完成状态；各组已经完成的实现与剩余项以 [适配进度](CODEX_ADAPTATION_PROGRESS.md) 为准。测试文件存在只代表可用检查入口，实际通过证据由独立运行报告给出。

| 优先级 | 核对点 | 代码 / 验收入口 | 状态与下一步 |
|---|---|---|---|
| P0 | 服务端交互请求只覆盖部分公开请求 | `codex.ts`、`native-user-input.ts`、`native-codex-dsh-permissions.test.ts` | 补MCP elicitation、权限请求子集等实际产品缺口；保留归属与取消语义 |
| P0 | 停止复用和上层入口不一致 | `codex.ts`、`persistent-runner.ts`、`conversation-runtimes.ts` | 必须贯通上层取消、原生interrupt、终态、可复用判断，不能只新增方法 |
| P0 | 配置恢复复用依据不足 | `runtime-config-stamp.ts`、`native-config.ts` | 核对项目/managed与可执行文件/凭据变化；避免旧权限和旧模型设置继续复用 |
| P1 | 恢复响应携带不必要历史 | `codex.ts` thread/resume、`codex-fork.ts` | 使用选定版本公开excludeTurns/deferGoalContinuation并实测原上下文不丢 |
| P1 | schema探测重复、失败缓存和取消污染 | `codex-fork.ts`、`codex-session-controls.ts` | 统一成功缓存、按binary指纹失效；失败可重试，单调用取消不能破坏其他调用 |
| P1 | 模型目录分页/描述 | `model-catalog.ts`、`codex-catalog-compat.test.ts` | 消费nextCursor并投影完整元数据；避免仍只取第一页 |
| P1 | 常驻模型目录、账号、MCP状态复用 | `conversation-runtimes.ts`、`conversation-mcp.ts`、读器 | 查重复子进程和串行往返，优先公开原生只读接口，保持可见状态准确 |
| P1 | 插话与输出投影 | `conversation-output.ts`、`assistant-output.ts` | 原生userMessage身份去重、不同输入锚点不碰撞；原始事件持久化不等于UI正确 |
| P2 | 原生goal及更多线程管理表面 | 方法台账所有goals/lifecycle条目 | 与Crossnode既有目标/回收站合同对照，未验收不启用自主执行或破坏性操作 |
| P2 | 插件/skills/app、文件/进程/realtime等公开表面 | 方法台账其余分类 | 每项保留未接入/本地替代/独立产品判定，按当前产品收益决定必要实现；不机械开全API |

## 5. 验收要求与报告位置

1. 先固定被测CLI/SDK路径、版本及schema SHA；官方网页与实际安装版本有差异时逐项记录。
2. 新会话、重复续聊、明确恢复、编辑分支、压缩、模型/强度/权限变更分别验收原native ID与消息次数。
3. 工具调用、原生审批、用户问题、MCP form/url、图片结果与子任务按真实协议验证；错误与取消不能被标成成功。
4. 断线、Host重启、子进程提前退出、已提交未回执场景验证不自动重发、不扩大grant、可核对并恢复。
5. 测量冷启动、同节点新线程、复用、目录读取与恢复响应的耗时；正确性证据与性能证据分别报告。
6. 新旧版本独立运行；跨平台结论只覆盖实际执行过的平台。隔离模拟模型验收不等于用户账号/线上模型验收。
7. 最后根据本目录280条方法台账逐项更新覆盖状态。默认导出、静态字面量、mock通过和真实版本通过不能互相替代。

本档案的机器采集已经完成；功能修复及整体验收仍由本轮活动目标持续推进，不能据此宣称全部兼容复盘已完成。私有采集物在 `.scratch/codex-native-archive-20261113/`，不随源码发布；公开schema与机器清单在本目录固定保存。

持续实施进度与最终验收状态由 [Codex适配进度](CODEX_ADAPTATION_PROGRESS.md) 跟踪；该文件的结果必须基于本轮实际执行证据，不能仅依据本档案的静态引用。
