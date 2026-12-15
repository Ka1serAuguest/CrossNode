# Crossnode / Codex 官方适配复盘进度

2026-12-13 Windows 桌面更新与历史续接。核对本机 0.177.1 和已生成的 `ThreadResumeParams`、`ConfigReadParams`，无协议变更。Store 通知组件版本迁移、默认目录显式绑定和已保存 CLI 迁移已实现。真实旧摘要和 25 份历史对话快照通过本地隔离回放，使用替代启动入口，不向线上模型发消息。见[配置兼容记录](CODEX_NATIVE_INTERFACES.md)。

2026-12-12 旧会话续接。已核对本机 0.177.1 的 `ThreadResumeParams` 和 `ConfigReadParams`。同档案已保存的新摘要可续接旧线程，覆盖受管理 CLI 同时升级。隔离测试及历史快照比对已通过，线上模型和运行中桌面端未验收。见[续接规则与验证](CODEX_NATIVE_INTERFACES.md)。

2026-12-12 原生配置摘要。已实现 [Codex 档案校验与旧摘要兼容](CODEX_NATIVE_INTERFACES.md)，没有新增 App Server 方法。已核对 0.177.1 生成的 schema。隔离测试覆盖项目记录、普通偏好、旧摘要、命名配置、提供商、MCP、权限、失败提示与重试。真实 0.177.1 在独立 CODEX_HOME 修改推理强度、追加项目后完成 initialize 和 config/read，读取到新值。未提交线上模型请求，未在用户运行中的桌面会话验收。

2026-12-12 首发计时。App Server 已有 `turn/started` 通知经当前主线程归属核对后，作为开工证据。与原生提交回执分别计时，未新增原生方法。见[首发优化及验收边界](AGENT_STARTUP_ROUNDS_1_2.md)。

2026-11-13 执行审批移除：Codex命令、文件和权限请求沿原App Server回调取得Host当前grant的即时决定；权限子集/turn作用域及用户提问/MCP elicitation保留，不强制把全部策略改成never。见 [执行审批移除](EXECUTION_APPROVAL_REMOVAL_20261113.md) 与 [原生通道说明](NATIVE_AUTOMATIC_EXECUTION_20261113.md)。

目标：按官方 SDK、App Server 与实际安装版本完整复盘 Crossnode 的 Codex 兼容实现，修复已证实缺口，避免重复能力实现，保留原会话、授权与恢复语义。当前整体目标仍在进行中。

基线与全部接口见 [原生接口档案](CODEX_NATIVE_INTERFACES.md)。280项协议方向/方法、两种SDK根导出和CLI帮助树各有唯一清单。没有精确源码引用不等于一定缺功能；有引用也不证明兼容，需要本台账逐类别收敛。

| 工作域 | 当前事实/缺口 | 实施与验证状态 |
|---|---|---|
| 原生线程预热（2026-12-12） | 开启和恢复线程前先核对目标、启动钩子与绑定，接管后才发送输入 | 0.177.1 schema、协议模拟、原生 CLI 和打包 Worker + 回环模拟端点验证见[第五轮记录](AGENT_STARTUP_ROUND_5.md)。用户长会话及真实云端耗时待验。 |
| 远端 Codex 网络策略（2026-12-12） | 节点隔离、后台诊断、Windows 系统代理、保留已成功回退的常驻进程 | 0.177.1 重新导出 schema。节点模拟、浏览器和组件打包验证见[第四轮记录](AGENT_STARTUP_ROUND_4.md)。云端真实模型验收待做。 |
| Windows 本机 Codex 网络策略（2026-12-12） | 档案级独立连接偏好、原生 doctor 后台检测、预热及常驻进程复用策略 | 0.177.1 实验 schema 和官方源码已核对。真实握手检测、隔离线程恢复、缓存与档案兼容验证见[原生档案](CODEX_NATIVE_INTERFACES.md)。真实模型长流与首响应 P95 待测。 |
| 预热与首响应（2026-12-12） | 分离 Worker 复用、CLI 接管、主线程恢复、配置检查、提交确认、连接回退和实际输出 | 0.177.1 schema 已核对。模拟协议验证历史子代理查询与配置检查并行且不提前发送。真实 CLI 与构建后 Worker 在本地回环完成 4 轮，每轮仅提交 1 次。工作台回放既有时间戳已确认重连区间。新版线上首次响应和 P95 待测。 |
| 接入架构 | 官方明确完整客户端使用App Server；TS exec SDK不能代替交互生命周期 | 已核对官方来源，保留App Server |
| 协议清单/版本 | 本机0.167.0-alpha.4.1，SDK发布包0.167.2 | 全量导出归档；未来版本不是本次已验证 |
| 启动与能力匹配 | fork/tools/controls分别生成全部schema；失败缓存会永久误判 | 已改共享一次成功结果，取消独立、失败可重查；真实CLI冷682ms、热3.4ms，旧三次1787ms |
| 模型目录 | model/list只读第一页、遗漏description | 已改完整游标分页与描述，失败不覆盖已有完整目录；回归通过 |
| GPT Fast（2026-12-04） | 模型能力和配置决定开关，同会话切换速度保留推理强度 | Windows CLI 0.167.0-alpha.4.1 回环检验 20 个请求，覆盖冷启动、热切换、恢复与原生目标。Astra 的 Fast 发送 `priority`，标准档省略 `service_tier`，全部保留 `max`。正式构建浏览器实测开关、刷新和 `/fast` 三种参数，模型消息数为 0。线上速度与计费未测量。 |
| GPT 会话标题（2026-12-04） | 接收空闲改名通知，成功轮次只读当前线程名称 | 真实 CLI 与回环服务验证首轮名称可为空，显式改名可按相同 ID 回读。正式前端及执行器在隔离 Edge 中通过晚到推送、仅补读得到名称、手动改名优先、持续无名称四种情形。每种仅提交一次用户回合。 |
| GPT 随正常回复取名（2026-12-04） | 普通用户回合可为未命名线程写入原生名称；支持旧工具目录 | Windows CLI 0.167.0-alpha.4.1 与本地 Responses 模拟服务完成 6 个用户回合，2 个线程各成功命名一次，通知与回读一致。旧线程保留 ID，超长候选跳过写入，下一个正常回合可重试。正式 Host、执行器和 Edge 在隔离项目验证首轮写名、侧栏刷新持久化、第二轮及手动名称跳过。 |
| GPT 输出速度（2026-12-04） | 按原生文本项时长估算非推理输出速度，保留调用样本并计算本轮加权平均 | 历史记录中 261 个非推理 token 的完整文本项时长为 5408 ms，折合 48.26 tok/s。旧收流分片计时为 5217 ms，折合 50.03 tok/s。后续以真实会话验证旧快照只读恢复，三个可测速响应总计 989 token、11.210 秒，加权平均 88.22 tok/s，近期峰值 147.87 tok/s。 | 
| 原生停止 | 旧路径总关进程，未复用turn/interrupt | 已接同轮终态证明、worker/Host复用、回调异常隔离；真实CLI中断后同进程下一轮及关闭后同ID恢复通过 |
| 恢复/分支响应 | resume返回整历史；目标恢复语义需独立核实 | 已补resume.excludeTurns；deferGoalContinuation只属于fork，未误加到resume；精确分支保留既有schema核实 |
| 原生历史/插话 | 旧文本投影重复计数、用turnId覆盖不同userMessage | 已改item.id去重；现代结构化投影保持原样，回归通过 |
| 退出/收尾 | stderr/close消费者异常可逃逸 | 已修局部隔离与完整收尾；旧行为独立子进程复现失败、新行为通过 |
| 停止后的持久闲置退休 | cancelled reusable及迟到interrupt回执未纳入退休核实 | 已修provider独立证据与同lease/native身份核实，48项退休回归通过，不以停止ACK当执行结束 |
| MCP表单/URL交互 | Codex原生elicitation未接，问答broker曾限Claude | 标准form/url已接，真实CLI+模拟MCP/Responses问答通过；未声明任意嵌套扩展表单/设备签名，暂无被动网页完成协议不伪造完成 |
| 运行中模型/思考强度 | 原先配置变化整进程替换 | 已接thread/settings/update并核对同线程设置通知；跟随默认真实新旧CLI验证，权限与规划保留 |
| 常驻模型/账号/诊断 | 原先多入口重开app-server | 模型目录、账号及工具状态已接实例复用；账号5h持久快照、file身份前后核验，keyring/auto走低频冷读；其余诊断按台账推进 |
| 配置范围 | 原先仅user home文件 | 已核对文件元数据与官方config/read layers、requirements摘要；keyring换号/非配置层插件脚本等仍待独立核实 |
| 分支后复用 | Codex成功fork后下一轮仍冷启动 | 已按原生thread/turn终态确认新分支身份并剥离一次性fork绑定，后续原线程/推理设置变化可复用 |
| 权限新接口 | permissions/requestApproval、原生profile/default与legacy权限分别处理 | 子集审批、分页目录、显式profile/跟随默认、完整policy收敛及UI生效回执已接；真实新旧CLI通过，managed/平台限制不凭名称推断 |
| MCP管理 | 原先仅Claude工具连接界面 | Codex同thread状态、全局配置reload、持久回执核对、原生OAuth及UI已接；真实新旧CLI OAuth隔离验收通过，未冒充单服务reconnect |
| 原生goal/plan状态 | 新Codex目标使用原生多轮执行；旧目标和显式轮数保持原控制器 | 原生状态、上下文输入、工具授权、多轮正文、暂停/停止、显式恢复及进程复用已接；真实新旧CLI与Linux+CNS断线目标验收通过 |
| 远端执行与断连 | 当前Linux普通Codex实际已进入共享durable链；此前“仍SSH关联”的台账结论不准确 | 已补Codex原输入/停止证明、图片/OAuth回收和wire摘要；真实Linux新旧CLI及0.167.2+常驻CNS断线隔离通过，见第五组 |
| 图像/输出/子任务 | 已复现的子图、原生错误、参数错误、旧子状态快照缺口 | 第五组已修并验证；独立subAgentActivity路径未真实触发，余下item按完整台账继续核对 |
| 登录/外部token | 当前调用既有CLI认证；外部token-refresh并非默认拥有 | 按配置模式决定，不能擅自接管/复制用户登录或虚造token |
| 平台和回归 | 已有Windows实际CLI、本机与受控协议夹具 | 新旧CLI/远端Linux、UI与构建分别验收；不把mock当真实模型 |

每条缺口在实际实现、相关回归及必要隔离证据齐备后再更新为完成。新增官方产品功能按与Crossnode支持范围的真实关系分类，不能把“不集成全部云端/企业管理功能”混同“遗漏了当前会话执行合同”。

首轮私有证据：`.scratch/codex-controls-audit-20261113/real-schema-report.json`、`.scratch/codex-sdk-review-20261113/runtime-BaNj4a/report.json`、`.scratch/codex-interrupt-coordinator-tests.log`。实际CLI验证全部使用独立home与loopback模拟Responses，真实模型调用为零。

## 2026-11-13 第一组集成验收

- 24个相关测试文件，249项全部通过，无跳过；日志 `.scratch/codex-review-first-batch-regression.log`。覆盖原生停止、worker到Host证明、持久闲置退休、MCP交互、权限子集、模型分页、schema缓存、图像输出、精确分支、旧Claude/DSH共享路径及错误恢复。
- 当前实际CLI `0.167.0-alpha.4.1` 与独立解包官方npm CLI `0.165.0` 均完成“保持响应未结束→原生中断→同进程第二轮→关闭→恢复第三轮”。第三轮实际送到本地模拟服务的输入包含此前助手内容，证明不只是ID相同。报告分别为 `runtime-dNjXA8`、`runtime-h7Mvu1`（均在上述私有目录）。
- 两个版本都通过真实App Server + 本地MCP stdio服务的标准form与URL elicitation往返。测试使用on-request策略；never策略由Codex自身拒绝交互，不把这种策略行为当适配故障。URL答复仅代表提交，不宣称网页业务完成。新版报告 `runtime-K2xDba`、`runtime-SWttlv`；旧版 `runtime-bzGmGJ`、`runtime-EqcSzt`。
- 权限请求通过实际CLI生成的JSON Schema验证，以及真实Host夹具验证：grant不变、只返回用户已看到的请求权限、scope为turn、取消后不接受迟到授权。没有声称调用了线上模型的权限工具。
- 独立审查纠正了一个实现错误：`deferGoalContinuation`仅是fork字段，不能加到resume。相关无效字段已移除，并加入回归；原生goal恢复安全仍单独待验。
- 接口清单验证无重复、无缺项、公开schema哈希一致；它只证明清单完整，不代表280项功能全部接入。

这一组完成不代表整体目标完成。后续依次推进有效配置与常驻设置/目录复用、MCP管理与权限profiles、goal和分支运行复用、Codex远端断线恢复，以及余下通知/平台覆盖。

构建记录：2026-11-13 07:54（Asia/Shanghai）远端组件、本机Host及桌面release均已构建，桌面编译退出码0。当前运行中的应用是否加载新版未做桌面重启验收；正常重新打开后使用这些产物。整个复盘目标保持active。

## 2026-11-13 第二组：配置、推理设置与常驻模型目录

本组117项综合回归通过（无跳过），类型检查通过；日志 `.scratch/codex-phase2-final-regression.log`。独立审查提出并修正：线程选择污染全局默认、恢复模型误当默认、plan权限确认使用旧初始值、目录控制仍只认Claude、手动/定时刷新仍重开CLI。既有Claude只支持热切换的测试前提已随Codex接入更新；完整runtime stamp仍区分推理选择，只有经原生确认的复用不变量排除它们。

实际安装Codex0.167与隔离0.165均通过同进程A/high→B/low→配置默认A/medium，核对的是发送到loopback Responses服务的实际参数。第三方配置/项目/managed变化触发原上下文冷恢复，未发送前的设置失败不重发模型消息。新目录读取前后核对官方有效配置、文件身份和实例归属；模型目录current_model保持配置默认，不能被某个聊天的选择覆盖。

一次本机新CLI实测：热切换两个设置组合约18.2ms、18.3ms；重新创建并恢复同线程约944.7ms，初始启动约626.2ms。只比较准备阶段，不包含真实模型网络时间；报告 `.scratch/codex-sdk-review-20261113/runtime-HPT2qy/report.json`。旧版同线程参数验收报告 `runtime-7YEU7N/report.json`，目录读取均为0次模型请求。

真实新旧App Server `config/read`验证trusted project文件修改后同进程立即反映新有效值与layer.version。新版配置+requirements核对约28ms（本机无模型），证据 `.scratch/codex-config-scope-20261113/inspect-lArFsI/report.json` 与旧版 `inspect-FmyaD7/report.json`。代码只保留摘要与来源路径，不将原始配置或凭据写入目录。

边界：文件与App Server当前可观测配置事实不能证明外部keyring账户、任意动态插件文件已重新加载。账号、MCP管理、permissions profiles、原生goal和远端耐久恢复仍在总目标内继续推进。

第二组构建：2026-11-13 08:29（Asia/Shanghai）Host、远端组件及桌面release构建通过。未操作正在运行的用户会话；整体目标仍active，下一组从MCP管理与账号/权限元数据开始。

## 2026-11-13 第三组：工具连接、账号与权限元数据

本组132项综合回归全部通过，无跳过；类型检查通过。日志 `.scratch/codex-phase3-final-regression.log`。独立审查与真实浏览器验收覆盖新Codex界面、旧Claude行为、缓存、未知请求对账及运行实例归属。

- `mcpServerStatus/list`完整分页发现服务后，以threadId+serverName读取实际连接，避免每次全目录查询启动额外discovery进程。认证有效、工具目录存在都不被推断成已连接，未知原生状态显示“状态未确认”。取消原有256项显示上限，分页300项回归通过；取消和无效分页仍正确处理。
- Codex只提供全局`config/mcpServer/reload`，因此UI明确“重新加载全部MCP配置”。RPC ACK仅accepted，后续状态仍另读；结果未知沿相同请求读取持久回执，不重发。旧Claude定向reconnect及其历史回执保持兼容。
- 显式reload可读取用户修改的MCP配置，但不会吸收全部新配置为已授权：后续模型输入仍走第二组配置/requirements与原grant核验。状态查询、reload、账号读取均不提交新对话消息。
- Codex账号使用独立`codex_account_read`来源与公有字段，缓存继续5h后台检查、本地快照优先及跨Host持久化；不把Codex数据伪装成Claude。不改登录、不调用refreshToken:true。file模式读取前后验证运行配置/认证文件；keyring/auto用低频冷读；ephemeral不伪称全局账号或未登录。
- 真实新旧CLI都证明同进程`account/read`不自动重新加载外部删除的auth.json，新进程才反映未登录。账号刷新据此处理，未触碰系统keyring或用户账号。
- 权限profile列表在当前实例cwd完整分页读取，显示官方id/description/allowed。profile读取失败不清除MCP状态；列表没有完整授权范围，不直接改造成授权选择器或扩大当前grant。

实际Codex0.167与独立0.165的无模型验收：MCP状态后续读取复用既有连接、磁盘增加服务后显式全局reload可见新服务且threadID不变；账号缓存边界；3个内置与1个自定义permission profile元数据。证据分别在 `.scratch/codex-mcp-phase3/adapter-{dDwtc3,5uKKmK}/report.json`、`.scratch/codex-account-phase3-20261113/fixture-{b1ezgk,6Rtfyo}/report.json`、`.scratch/codex-permission-profile-20261113/fixture-{iV3aOm,XAwWHv}/report.json`。真实Host/worker/pool测试验证没有新增模型输入或项目grant，截图 `.scratch/codex-ui-phase3/`。

仍未完成的整个目标项：MCP OAuth、权限profile选择语义与原生默认、Codex原生goal、远端耐久恢复、剩余通知/工具/平台覆盖。已完成元数据读取不等同这些流程完成。

第三组构建：2026-11-13 09:17（Asia/Shanghai）前端、Host、远端组件及桌面release全部通过，桌面编译退出码0。没有代用户中断原会话或重启应用；下一次正常启动加载最新产物。

末轮复核补齐账号读取的请求截止信号：Host 放弃等待后，worker 同步停止该只读等待及前后配置核对，不关闭会话进程、不占住后续插话收件箱。追加17项相关回归全部通过，类型检查通过，日志 `.scratch/codex-phase3-account-deadline-tests.log`；此补充与下一组一起重新构建。

## 2026-11-13 第四组：原生登录和事件展示纠错

- 接通 Codex 原生 MCP OAuth、worker 私有单次请求记录、异步完成持久化、Host 原请求查询、工具面板及全局未确认操作托盘。关闭/重开面板仍沿原 ID 查询，不自动再次登录。未知结果允许用户明确创建新授权请求，旧未知记录保留；不会因为无法读取某个请求而锁住所有服务。
- 原生授权 URL 保持原样；远端 loopback callback 复用 SSH 同端口转发，端口占用不偷偷换端口。授权完成先停止新连接，已有 HTTP 响应自然发送完；Host 关闭可强制收回自己的转发。新旧真实 CLI 均验证成功、拒绝、原生超时和结束等待后继续完成，外部模型0次、用户凭据0改动。真实原生证据在 `.scratch/codex-mcp-oauth-phase3/ACCEPTANCE.md`；SSH转发是实际本机 TCP + 受控 SSH 通道验收，没有宣称本组已在用户真实云节点运行OAuth。
- 原生命令、文件修改及MCP item的失败状态不再被可空exitCode/error覆盖成成功；失败修改不显示成功的文件变更统计。审批请求、真实决定和最终执行按原生身份合并，询问不再误报拒绝；取消/外来线程请求不产生假决定。
- 原生plan正文按item ID流式更新，终稿替换草稿而不重复；仅Codex展示缓存升级至8，从原始事件重建旧缓存，Claude/DSH缓存版本及原会话事件不变。
- Goal实际新旧CLI调查已完成：active会主动发起并连续运行，interrupt只停本轮，paused只改目标状态，冷resume可能马上发起执行。完整迁移仍待接入授权、原生多轮收尾及恢复，不能把调查完成标为适配完成。详见 `.scratch/codex-native-goal-20261113/REPORT.md`。

验证覆盖263个不同用例：输出/计划/权限/缓存/长会话91项（`.scratch/codex-phase4-output-regression.log`），OAuth、worker、Host、连接、插话及恢复综合170项（`.scratch/codex-phase4-integration-regression.log`），回调端口与响应排空2项（`.scratch/codex-phase4-callback-regression.log`）。综合运行最初有一项旧测试轮询瞬时状态失败；定位为5ms轮询漏过2ms写入窗口，改为显式hold/release，保留6MiB完整响应和SHA断言，受影响文件最终10/10通过（`.scratch/codex-phase4-forward-final.log`）。生产反向转发代码未因此改变，未靠扩大超时掩盖失败。

最终类型检查通过。所改UI lint无错误；`view-shell.tsx:634`既有`project.name`依赖告警未机械修改，日志 `.scratch/codex-phase4-lint.log`。原生协议清单仍280项，无缺项/重复且schema哈希一致；完整清单不是全部能力已完成的证明。

整体目标继续进行：下一组优先处理下列已复现输出/错误缺口，再落实原生goal、权限profile选择及Codex云端耐久恢复。当前未进行应用重启或用户会话的实际续聊。

第四组构建：2026-11-13 10:12（Asia/Shanghai）前端、CNS远端组件、Host及Windows桌面release构建通过，桌面编译退出码0（1m17s），已更新本源码目录的开发版产物。日志 `.scratch/codex-phase4-{workbench,remote,desktop}-build.log`。未重启当前应用，未宣称用户云端已加载新组件；正常重开本机后由既有CNS准备流程检查更新。

## 2026-11-13 第五组：输出、子任务和云端恢复

- 子任务生成图片在确认原生thread/turn归属后提取，图片身份包含子线程和轮次，复用既有sidecar、artifact、缓存和放大查看。图片卡保留子任务来源；原助手正文不改。外来线程、旧轮次、重复快照和取消均有回归。
- 原生工具请求、Host回执、dynamicToolCall最终项合并为同一步骤。参数错误在调用执行桥前明确记录未执行，并显示字段原因；不存在的请求、外来线程或普通failed结果不会被伪造为执行失败/未执行。原失败原因、权限拒绝和连接结果未确认保持区别，失败不重复计数。
- 官方Turn.error进入主错误卡和旧记录的只读展示修复，原status/error_json及原始事件不被改写。真实新旧CLI已验证401包装与400 JSON错误正文；正常后续回复不继承错误，willRetry不提前结束，用户取消语义不变。凭据只在展示投影遮罩，补了引号内空格/转义测试。
- 新旧真实子任务事件证明父turn结束后子工作仍可运行。修复sendInput旧completed覆盖新轮、closeAgent旧running覆盖真实终态；保留投递与执行区别。独立subAgentActivity路径在本轮实际CLI未触发，仍为待核实项，不用模拟事件冒称线上支持。
- currentTime/read按官方schema返回客户端整秒Unix时间，无模型调用、grant变更或线程附着。两版schema和模拟服务端请求通过；真实CLI主动触发尚未观察到。
- Codex原输入与停止上下文用threadId/turnId/prompt hash证明，沿旧Claude收据的独立兼容分支处理。Host重开补收旧OAuth回执及图片；图片先持久化来源，artifact与image.updated共同提交后才删除副本。项目尚未打开也只用保存配置接收图片，不因此打开Project Host或恢复grant。只有具体网络错误重试，认证、主机指纹和配置错误不反复转圈。
- 真实CNS controller验收暴露并修复一处兼容问题：worker曾对Zod正规化对象取摘要，controller却核原始JSON解析对象，合法键序或省略默认images会让下一轮误报BUSY。现在复用原本一次JSON.parse的wire对象做接受摘要，实际执行仍严格解析，不增加大payload解析；接受一次、旧文件篡改及重复ID检查仍成立。

真实服务器证据：官方Linux0.165.0和0.167.2各通过TCP reset、同上下文续轮、只读模拟Host重接及明确停止；0.167.2另经当前常驻CNS controller组合通过，使用修复前会失败的合法wire形状。最后组合恢复补收4451ms，热下一轮886ms（含受控回复），均为单次隔离测量，不能当真实模型延迟或统计性能基准。原消息各提交一次。所有测试使用独立/tmp、loopback推理，无用户账号/外部模型；临时worker、controller和安装树已清理。报告 `.scratch/codex-durable-20261113/REPORT.md`。

验证记录：输出/子任务/界面/普通会话135项通过（`.scratch/codex-phase5-output-regression.log`）；恢复、journal、worker、授权、OAuth和图片组合185项通过（`.scratch/codex-phase5-durable-regression.log`）；最后wire/闭项目图片改动的受影响41项通过（`.scratch/codex-phase5-final-affected.log`），追加preview恢复后图片文件10项通过（`.scratch/codex-phase5-preview-final.log`）。这些集合有交叉，不累加为不同用例数。类型检查通过；相关UI lint无错误，图片组件原有两条Hooks提示未机械修改。

实际原生错误验证：Windows0.167.0-alpha.4.1及0.165.0均依次经历认证失败、参数错误、同实例成功，native ID保持不变，原生信息经production adapter投影。报告 `.scratch/codex-native-failure-20261113/fixture-{Of06hU,zQ7eYX}/report.json`。权限profile选择/跟随默认和完整goal迁移仍在总目标内；已有新旧实测依据，尚未把调查当作生产接入完成。

第五组构建：2026-11-13 11:28（Asia/Shanghai）前端、Host、CNS远端组件和Windows桌面release均完成，桌面构建退出码0（1m26s）；开发版产物已更新，无pending替换文件。最终类型检查与280项接口清单核对通过。尚未重启用户应用加载新版；真实服务器验收仅运行隔离临时组件，既有用户CNS/会话没有被替换。总目标保持进行中。

## 2026-11-13 第六组：原生目标、权限选择与Windows关闭

### 实施结果

- 新Codex持续目标使用官方goal/set/get/clear，一个Host目标执行承接多原生turn。每轮有独立原生输入证明及输出，只有原生goal终态、最后轮次、子工作和工具请求共同结束后才结算并撤回本次grant。原生complete通知先到也继续收完最后正文；旧目标engine不自动迁移，明确max_rounds仍沿原Crossnode控制方式。
- goal_id是Host关联字段，SDK只有threadId/createdAt/objective；精确区分。正常暂停/停止可保留已核实闲置进程，不能拿普通turn的interrupt回执冒充目标停止。原生目标期间owner收据更新到最后一个同goal的turn，普通输入仍只认自身锚点。
- 冷resume前可只读查询磁盘目标并自动持久暂停active状态，不加载线程、不触发推理；用户明确恢复目标才重新激活。同上下文普通续聊不意外启动旧目标。interrupt:false只停止后续续行，立即确认已持久暂停且当前回复继续；interrupt:true还要等待原生中断/实际终态。
- 官方goal/set没有图片字段。完整编译prompt、权限/扩展说明或图片通过thread/inject_items一次追加到原上下文，收到原ACK才set goal。objective/resume状态先验证，不能先改历史再拒绝；丢失注入ACK不重发。items/list不投影此raw项，不将“列表看不到”误当未提交。
- 权限选择新增目录、手动原生ID和跟随原生配置，旧legacy存储及映射保持兼容。profile/default不改本地Project授权。原生默认来自实际临时thread的无模型回执；恢复完整legacy roots/network时在首条输入前设置并核对，不以resume参数或permissions:null冒充生效。
- 只有精确native/profile revision/mode/selection的回执才能在UI显示已确认。plan下保留原生profile及deny规则，Host工具read-only单独执行。权限准备失败唤醒等待，不再无谓等待完整8秒。默认probe的thread/started不污染用户会话。
- 原生通知按管道顺序消费；RPC响应独立响应，服务端交互只等待其前序通知、不堵塞后续通知。明确同chunk“旧turn完成+新turn开始”测试通过，避免多轮状态覆盖/死锁。
- 真实Windows测试暴露插件Git后代继承stdio导致close不返回，事后taskkill仍有竞态。新增专用crossnode-agent-process.exe，复用已有Job Object在CreateProcess时绑定全树，stdio透明传输。包装器/根进程/Host退出及EOF均停止owned后代，无关heartbeat继续。旧命令executor协议和当前持锁文件未替换，新helper已加入构建、安装及发布校验清单。

### 当前证据

- 最终32个相关测试文件300项全部通过，0跳过，`.scratch/codex-phase6-final-regression.log`。另新增原生目标完整输入前置检查6项全部通过（`.scratch/codex-phase6-input-final.log`）；这里与300项不重叠。
- 类型检查通过。相关UI lint 0错误，保留ui-native-controls两条、ui-session-controls一条既有Hooks警告，未机械补依赖。界面截图 `.scratch/codex-permissions-ui-p6/codex-permission-profile.png`。
- 新旧真实Windows0.167.0-alpha.4.1/0.165.0均验证权限完整切换、默认探测清理、plan/default与原上下文；每版5个主动loopback输入，未知profile未发模型输入。报告 `.scratch/codex-permission-adapter-20261113/ACCEPTANCE.md`。复杂legacy roots/network的精确收敛由4个production adapter受控协议用例验证，未冒称OS文件权限实测。
- 新旧目标生产adapter验证多轮、dynamic工具、完成后最后正文、pause/clear/resume、cold恢复、同上下文普通续聊；Job包装后stop-only再验无需手工进程清理。新旧完整输入各2次loopback请求，compiled说明和PNG均一次保留，提交回调一次。报告 `.scratch/codex-native-goal-adapter-20261113/REPORT.md`、`.scratch/codex-native-goal-input-20261113/REPORT.md`，其中早期失败和手动清理证据保留，不算通过。
- 真实Linux官方0.167.2+production CNS controller/worker，在第二轮强制TCP reset后6819ms补收；同worker/native/goal，接受目标命令一次、两轮workspace_info原grant保持；pausefalse/显式resume保createdAt和用量、普通续聊实际输入保留目标回复。4个owner命令、9个loopback模型请求、外部模型0。报告 `.scratch/codex-goal-cloud-20261113/REPORT.md`，测试临时进程/安装树全部清理，用户会话/登录/既有CNS未动。
- 老one-shot入口也已接goal_id/resume参数；源码runner真实spawn假AppServer的3项验证包括两轮、最终一次回执和EOF取消清理，已纳300项。

### 尚需完成的整体复盘

核心目标/权限改造完成不代表所有接口类别已收敛。下一组依据280项清单逐项复核剩余服务端审批决定集合、legacy请求、通知/item/子任务独立表面、配置/插件/诊断边界，并区分当前产品必须兼容与独立可选产品能力。真实CLI未主动触发的currentTime/read、独立subAgentActivity，以及未隔离注入的managed/平台复杂enforcement仍保留证据边界。macOS真实验收沿用户此前“目前无法测试，先算了”决定，不伪报已验证。总目标继续进行。

第六组构建：2026-11-13 12:37（Asia/Shanghai）前端、CNS、Host、Windows桌面release全部通过；新Windows进程Job helper已单独构建并进入发布清单。桌面编译退出码0（2m56s），本源码目录开发版已更新。接口清单280项无重复/缺项、schema哈希核对通过；这些是清单证据，不等于总目标完成。未重启用户应用加载本组，也未替换用户正在运行的CNS；云端验收为已清理的独立临时组件。

## 2026-12-14 额度重置与持续推理

本机 Codex CLI 0.177.1 的 App Server 生成合同确认了 `rateLimitResetCredits` 的计数和可空明细、核销参数与四种结果。计数可能大于明细条数。Workbench 仅在确认后发起核销，远程节点返回不支持。隔离测试覆盖本机进程协议、额度缓存、确认与取消。未对真实账号核销，未做线上模型验收。

`ReasoningEffort` 是非空字符串。隔离 App Server 测试验证了 `persistent` 在启动、线程设置变更和发起轮次时的传递。实际可用强度取决于模型目录。
