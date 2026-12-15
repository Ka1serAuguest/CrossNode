# 覆盖检查与版本差异

2026-12-12 [历史预热](../AGENT_STARTUP_ROUND_4.md)仍使用原有的正式 CLI 恢复方法，不新增 SDK 条目。已验证打包 Worker 配合模拟 CLI 只在正式领取后恢复原 ID。跨 Host 活进程写权交接与云端模型时延仍待验证。

2026-12-12 首发计时沿用已接入的 `command_lifecycle`，未增加 SDK 接口。时间来自与当前输入匹配的开始事件。未获得该事件的实例仅显示可证实的阶段，未做真实云端开工验收。

2026-12-12 后台子代理：使用清单已收录的 `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`、`SDKSessionStateChangedMessage`、`SDKMessageOrigin`，未新增原生接口。Windows CLI 2.1.337 与 SDK 0.3.312 的 9 组隔离协议验收（含无状态帧和后续复用）见[主档案](../CLAUDE_NATIVE_INTERFACES.md)，不代表线上模型或其他节点验收。

2026-11-12 完成后只读回执修复：公开接口清单未变。退休守卫正确接受同 lease/session 的元数据、模型目录和 MCP 状态查询回执，仍拒绝新的执行活动。相关 6 个测试文件 90 项通过；美5 CLI 2.1.311 节点完成 Linux 隔离日志验证及已确认闲置原会话恢复。见 [记录](../CLAUDE_IDLE_METADATA_RECOVERY_20261112.md)。

2026-11-11 内存管理接入：Claude 公开接口清单未变；Crossnode/CNS 新增租约绑定的安全退休与新进程启动预算。原生子代理、后台任务、原生交互及未知状态参与保护，恢复仍使用已确认的原 native ID。自动预热到期按云端实际闲置判断，未设置子代理并发限制。代码、两节点测量与验收边界见 [内存管理记录](../CNS_MEMORY_MANAGEMENT_20261111.md)。

[返回主档案](../CLAUDE_NATIVE_INTERFACES.md)

本报告由 node scripts/claude-reference-check.mjs 从最终清单生成。它验证集合唯一性、来源哈希、关键易漏接口、表格映射及本地链接；不声称对未公开接口或未来版本完成证明。

## 本次结果

- 检查通过：true
- 官方目录唯一页面：228；实际Markdown快照：202。
- 其余页面为周报导航与Claude Tag独立产品入口，分类见 sources.json。
- 本机 CLI：2.1.316；固定 SDK：0.3.312；Python为官方文档快照。

| 类别 | 数量 |
| --- | ---: |
| cli_commands | 65 |
| cli_root_flags | 84 |
| cli_scoped_flags | 248 |
| cli_slash_commands | 117 |
| cli_keybinding_actions | 144 |
| cli_keybinding_contexts | 27 |
| sdk_definitions | 431 |
| sdk_exported | 378 |
| sdk_exported_members | 3634 |
| sdk_dependency_members | 186 |
| python_records | 850 |
| config_entries | 2197 |
| config_examples | 602 |

配置示例字段单独计数，不能当作与正式schema同级的API。SDK成员包含嵌套对象、重载与联合分支，不是独立可调用函数数。Root flags在不同子命令作用域可重名，按作用域分别定义；别名不重复计作能力。

## 完整性的具体口径

- CLI：官方参数表＋本机根与子命令帮助＋官方交互命令、键位目录。文档公开但当前平台帮助失败的入口保留，不以失败删除。
- TypeScript：package.json所有导出入口、公开声明及本包依赖形状。第三方和标准库类型只保留引用，非导出形状不冒充公共方法。
- Python：官方参考页的API章节、声明及表格，另加存储专页函数；不是未安装Python包的全导出审计。
- 配置：核心规范页的设置／变量／工具／Hook及扩展表、限定成员。每张表的纳入或排除理由在config-inventory.json中；其它官方页面作为导航，不把整个产品说明当接口。

## 版本差异

固定SDK与当前文档的差异由生成器保存，以下差异不自动解释成不可用或已支持：

- options：仅官方网页 ["outputStyle"]；仅当前安装包 ["onUserDialog","supportedDialogKinds","perTaskStopAffordance","pluginDelivery"]。
- query：仅官方网页 []；仅当前安装包 ["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"]。

本机帮助的不可验证入口见 cli-inventory.json 的 help_failures；运行文件有导出但公开类型未声明的项，见 SDK.md 中的内部／未稳定清单。Windows帮助不代表Linux实际支持情况，云端2.1.311验收也不代表2.1.316所有接口都已测试。

## 更新步骤

1. 先保存现有清单，确定新的核对日期与CLI／SDK目标版本；脚本当前快照路径固定为20261109，更新时同步调整，不能让新数据冒用旧日期。
2. 获取官方llms目录及参考页快照：node scripts/claude-reference-sources.mjs；不采集账号、认证值或用户会话。
3. 分别运行CLI、SDK、Python、配置枚举脚本。CLI帮助采集命令见CLI.md；只运行--help。
4. 运行 node scripts/claude-reference-index.mjs，再运行 node scripts/claude-reference-check.mjs。
5. 比较新增、删除、类型和默认值变化；对目标功能做隔离验证后才能修改Crossnode。更新本档案不等于升级CLI／SDK。

## 校验错误

~~~json
[]
~~~

## Crossnode 适配实施附注（2026-11-10）

本节记录实现与验收边界，不增加或改写上述官方枚举集合。原始文档快照仍为 2026-11-09，以下实现核对不能冒充重新采集全部官方资料。

- 已实现 Claude 原生 `elicitation` 的 form／url 入口和 typed `{action, content?}` 答复；支持 MCP 公开的平面表单类型与约束。信息请求独立于 `can_use_tool` 审批和 `AskUserQuestion`，提交信息不扩张本地 grant。
- `control_cancel_request` 关联相同请求并终止等待；已撤销或已结束轮次的晚到答复不得进入下一轮。重复答案保留原操作，校验期间撤销优先于后到答案。
- URL accept 与 `elicitation_complete` 分开记录语义：同意进入外部流程不代表完成；补充信息及 URL 均不自动触发浏览器导航。
- 不声明未知 `supportedDialogKinds`，不宣称已支持任意 `request_user_dialog`。锁定 SDK 对未知 dialog 的部分注释存在差异；采用具体控制请求契约，不发送代表用户操作的假取消响应。
- 证据范围：SDK **0.3.312**／MCP SDK **1.32.1** 类型已核对；真实 Linux/dev、CLI **2.1.311** 原生协议及生产 adapter → 真实临时 Host／Backend 的隔离 **6** 场景通过，待答时实际断开 SSH 后恢复同一问题，无工具重发。外部模型调用、真实网页访问均为 0。本地 **201** 项回归通过；不可变云端组件已发布，新版本地 Host 已启动。隔离 daemon／relay 验收不等于全量生产 controller 恢复验收，具体范围见 [报告](../../.scratch/claude-elicitation-20261110/REPAIR_REPORT.md)。

实现边界见[主档案原生交互请求章节](../CLAUDE_NATIVE_INTERFACES.md#原生-mcp-交互请求的适配2026-11-10)。官方依据：[Agent SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript)、[MCP elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)、[URL 完成通知](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#completion-notifications-for-url-mode-elicitation)。

### 完整交互链与原生 MCP 维护补充（2026-11-10）

- 已接入 `mcpServerStatus()` 对应的 `mcp_status` 和 `reconnectMcpServer()` 对应的 `mcp_reconnect`；不请求 `liveReply`，不输出原始连接配置、URL、凭据或错误文本。Owner 控制接口只维护已绑定原生运行器，模型工具无权调用。
- 定向重连限唯一 `failed` 服务和可确认的空闲实例；保持原 session／native ID／配置、凭据、项目设置及授权边界。ACK 后重新读取状态，再区分 connected、not_connected、rejected、unknown。
- 私有独占 claim 与脱敏结果阻止重复执行；结果查询仅核对原收据。维护操作本身不新建 grant、不登录或更改服务集合。未知维护结果阻止热复用；下一次明确的新输入按既有规则独立授权并冷恢复原 ID，不重发旧消息／工具。
- 第一阶段已通过真实 production controller／SSH／durable worker／gate／Host／Backend 和真实 WorkbenchServer 浏览器交互验收；测试数据、配置、目录与凭据独立，使用回环合成模型，并非内核网络命名空间隔离。
- 第二阶段真实 CLI **2.1.311** 的 failed → 定向重连 → connected、同 CLI／原生 ID、相同请求 ID 幂等与只读结果查询已通过。最终构建的服务初始化期间真实 SSH TCP 断线补测也通过；成功服务仅启动一次，没有新增模型请求或工具重放。**189** 项联合回归通过，云端不可变组件已发布；本机加载状态以 [总报告](../../.scratch/claude-mcp-recovery-20261110/REPAIR_REPORT.md) 为准。

说明见[原生 MCP 维护章节](../CLAUDE_NATIVE_INTERFACES.md#原生-mcp-状态诊断和定向重连2026-11-10)，证据范围见[第一阶段](../../.scratch/claude-mcp-recovery-20261110/SERVER_PHASE1_REPORT.md)和[第二阶段](../../.scratch/claude-mcp-recovery-20261110/SERVER_PHASE2_REPORT.md)。本附注不改变官方枚举清单，不把原生接口档案的集合校验当成运行行为验证。


### SDK 运行适配与新会话预热补充（2026-11-10）

官方SDK接口清单和固定版本没有变化。新增公开 prewarm/claim/Query 到既有回合状态机的运行适配；fresh-only、无grant停放、同worker认领、精确拒绝回退及SDK中断边界见 [SDK适配](SDK.md#crossnode-的-sdk-预热接入2026-11-10)。隔离服务器权限、交互、停止、原路径恢复和断线对账的验收范围见 [接入报告](../../.scratch/claude-sdk-prewarm-integration-20261110/REPAIR_REPORT.md)。源码、候选测试、发布及运行中Host加载状态分别记录，不能以本枚举检查代替行为验收。


### 五项适配优化补充（2026-11-10）

独立第三方工具schema、明确范围内历史原生分支与增量尾扫、统一单次运行器、常驻标题/账号元数据及URL完成通知的实现边界见[主档案](../CLAUDE_NATIVE_INTERFACES.md#五项适配优化2026-11-10)。原始官方枚举与固定SDK版本没有改写，真实行为与加载状态另由本次隔离验收记录确认。


### 配置、轻量目录与观测补充（2026-11-10）

普通复用与维护配置范围已统一；工具调用改为准确别名与轮次校验；已选空会话触发一次准备提示；标题命中与回退使用实际观测统计。原生 SDK 枚举未增加虚构接口，未声明具体契约尚未核实的 dialog kind。前端完整说明见 [重构交接档案](../CLAUDE_SDK_FRONTEND_REFACTOR_HANDOFF.md)，实际平台验收与未验证部分见 [兼容档案](../CLAUDE_NATIVE_COMPATIBILITY.md)。官方快照仍与当前实现/服务器证据分别记录。

### 单类型原生 dialog 接入补充（2026-11-10）

已核实并接入 `refusal_fallback_prompt`；使用公开 SDK 的 `supportedDialogKinds` / `onUserDialog`，具体 kind 的 payload/result 来自固定安装版本描述和 Windows 2.1.316 / Linux 2.1.311 的 22 项协议检查，不能冒充公共网页完整 schema 或未来版本承诺。未知 kind 仍不声明、不假取消。

真实生产服务链的回退、编辑、取消、待答 SSH 断线、答复丢回执、停止后晚答六场景通过，后续轮保留同一原生上下文；授权未扩张，原生指名的撤回输出按 UUID 处理。类型检查、必要回归、构建及云端发布完成，本机新版 Host 和原会话显示已确认。macOS 经用户明确暂缓，未记为通过。范围和证据见 [单类型契约](../CLAUDE_NATIVE_DIALOG_CONTRACT.md) 与 [接入报告](../../.scratch/claude-dialog-macos-20261110/REPAIR_REPORT.md)。本附注不改写官方枚举集合。

### 模型目录持久缓存与后台检查（2026-11-10）

模型目录改为本机成功快照优先，Host 启动后台检查一次，此后每 5 小时检查，内容变化才通知菜单。固定 SDK `supportedModels()` 返回初始化快照；周期/手动检查不假称它能重新查询上游，而使用既有无用户输入的独立 CLI 初始化读取器。普通会话初始化可经已绑定 worker 的全局范围与身份核对回填展示目录，新帧由 bootstrap 显式启用以兼容旧 Host。快照不替代授权/认证验证，不修改会话上下文或断线恢复流程。详情见 [主档案](../CLAUDE_NATIVE_INTERFACES.md#crossnode-的常驻复用边界2026-11-09)、[前端交接](../CLAUDE_SDK_FRONTEND_REFACTOR_HANDOFF.md) 与 [分阶段验收报告](../../.scratch/model-catalog-background-20261110/REPAIR_REPORT.md)。原官方枚举和版本锁定不变。

### ModelInfo 显示与 [1m] 兼容（2026-11-10）

Crossnode 补齐 description 的目录/缓存/UI传递，统一模型标识校验支持末尾原生 [1m]，value 与 resolvedModel 各司其职。美国9区 CLI2.1.322 原生元数据和隔离设置回执已验证；未进行模型推理。见 [现场记录](../CLAUDE_MODEL_METADATA_FIX_20261110.md)。

### CNS协调层更新（2026-11-10）

注册/预准备/发送共用CNS准备结果，新增控制启动内的组件校验能力。没有新增或替换Claude原生接口，没有取消会话授权或原生恢复约束。实现与真实节点验证见 [CNS记录](../CNS_PREPARATION_20261110.md)。

### MCP 结果及错误文本（2026-11-10）

成功观察失败操作不再误报 MCP 调用失败；目标 Linux CLI 2.1.311 错误文本中段截断已通过原生事件和可执行文件实现定位。未将该内部机制作为新协议依赖；保留标准结构化结果及本机 Host 生命周期回执。105 项相关回归与原历史只读重算见 [修复记录](../TOOL_RESULT_ERRORS_20261110.md)。

### 仅原生标题（2026-11-10）

已删除智能标题设置、额外模型生成和首消息截取。原生事件及同一上下文元数据读取保留，手动名称与迟到回执保护保持。详见 [标题规则](../NATIVE_TITLES_ONLY_20261110.md)。

### 已确认退出持久化（2026-11-10）

确认停止的空闲 durable owner 精确标记 retired；未确认停止、活跃/不确定、新 owner 与非手动断连保留路径不变。前端拆分核对和关闭。113 项回归通过，非真实用户任务中断实验。见 [记录](../RUNTIME_RETIREMENT_20261110.md)。

### root 执行身份与权限能力（2026-11-10）

CLI/SDK 预热按执行端 UID 统一 allow-bypass 声明；root 普通模式可启动，显式 Bypass 在 fork 或用户输入前拒绝。拆分 root 与沙箱失败。104 项针对性回归、真实美9区 CLI 2.1.322 initialize-only（dev Bypass/root default）及 dev CNS 控制连接重连通过；未发送模型任务。迁移和验收边界见 [执行用户修复记录](../CLAUDE_ROOT_EXECUTION_20261110.md)。

### 原生标题有限重读（2026-11-10）

原生元数据首读后，尚无标题可按2/5/10秒最多追加3读；不新增Claude接口或模型任务。晚到标题沿既有会话更新事件立即同步。14项新计时用例通过，权限/恢复与旧会话回归见 [记录](../NATIVE_TITLE_RETRY_20261110.md)。

### Claude额度标识归一（2026-11-11）

原生seven_day_overage_included与明确Fable模型族周额度归一，extra_usage独立显示支出。范围身份、币种、空/零上限和禁用状态都有测试；185项中184通过、1项真实DSH环境条件跳过。SDK接口不变，原型使用固定0.3.312声明。见 [记录](../CLAUDE_QUOTA_IDENTITY_20261111.md)。

### 首次输入前的初始上下文（2026-11-11）

使用现有公开 `SpareProcess.claim/claimed` 和 `Query.getContextUsage({detail:'summary'})`，没有新增原生 wire 接口。空会话提前绑定实际运行目录，以估算质量展示初始 token 数和原生窗口容量；首轮输入复用同一 Query，仍执行原授权和身份校验。只读 dashboard 不启动进程，配置失效或断线不沿用旧读数。美9区 CLI **2.1.322**／SDK **0.3.312** 的原生、公开 SDK、生产方法和完整 CNS 隔离链路均有证据；没有真实用户消息或模型推理。回归、资源边界和实际加载状态见 [记录](../CLAUDE_INITIAL_CONTEXT_20261111.md)。

## 2026-12-14 补充验证

Claude Code 2.1.340 本机 `--help` 确认 `--autocompact <auto|tokens>` 的数值下限为 100000。CLI 及 SDK 0.3.312 预热路径按帮助探测结果传参。隔离用例覆盖新旧帮助、未设置和阈值边界。未进行线上压缩验收。
