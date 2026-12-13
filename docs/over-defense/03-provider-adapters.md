# 03 Provider 适配与能力门

> 适用范围：Claude、Codex、Antigravity、DSH/DeepSeek、Grok、MiniMax、ZCode 各家的适配代码，包括启动、版本门、能力探测、账号/额度/模型目录读取、斜杠命令、插话和子代理。主要文件：
> - `packages/agent-host/src/` 下的 `*-runtime.ts`、`*-account.ts`、`*-model-catalog.ts`、`quota-*.ts`、`dashboard-*.ts`、`runtime-failure.ts`
> - `packages/coordinator/src/` 下的 `provider-capabilities.ts`、`model-catalog-*.ts`、`dashboard-quota.ts`
>
> 通用原则见 [README](README.md) 第 3 节。本模块最容易违反的是 G8（不看上游）、G13（把展示数据当成发送门槛）和 G4（不支持一项能力就全盘拒绝）。
>
> 开工前先读对应的原生接口档案（参见 `AGENTS.md`）。本文件只管“拦不拦、拦多重”。

## 1. 本模块的判据

| 要判断的事 | 优先依据 | 仅作兜底 | 不能作为依据 |
|---|---|---|---|
| 某能力是否支持 | `initialize` 里的能力通告、SDK 协商结果（如 `supportedSubagents()`、`capabilities.sessionSteer`）、RPC 返回 `-32601` | 已验证的版本号范围 | `--help` 没有列出、文档里没写 |
| 能否向该 provider 发消息 | 执行身份、权限、运行时已就绪 | — | 账号展示快照、额度读数、模型目录是否新鲜 |
| 工具或事件的含义 | 结构化字段：工具标识符、`kind`、`toolCallId` | 已知的显示名 | 标题和参数里的自由文本 |

## 2. 规则

### PV-1 原生能力优先；自己实现替代品要写理由
- 要求：先验证公开的原生能力。如果要自建替代实现、或要屏蔽原生能力，必须写明“原生能力在什么具体条件下不适用”。
- 不得仅因 `--help` 没列出某个参数，就判定该能力不存在（`AGENTS.md`）。
- 反例：为了省事，把所有 Codex 审批选择强制改成 `never`。实测这样做会拒绝 MCP elicitation。详见 `docs/NATIVE_AUTOMATIC_EXECUTION_20261113.md`。

### PV-2 版本白名单只管依赖具体行为的那部分能力
- 要求：只有“确实依赖某个版本的具体行为”的能力才按版本门控。比如 steering 只在 Antigravity 1.5.x 上实测可用，就由 `isAntigravitySteeringVersion` 单独控制。
- 遇到没验证过的新版本时，优先用下面两种办法，而不是拒绝整个 provider：
  - 放行，并在界面上标注“未验证”。
  - 只关掉依赖具体行为的那部分能力。
- 例外：如果错误的帧解析会破坏权限门或恢复判定，可以保留硬门。但要在代码注释里写明依赖的是哪种帧格式，并在第 5 节登记。
- 现状见第 5 节第 1 条。

### PV-3 不支持某项能力时，降级而不是失败
- 正例：
  - 不支持 steering 时，返回 `{supported:false}` 或 `rejectedInterjection`，上层改走排队。涉及 `NATIVE_STEERING_UNSUPPORTED` 和 `GROK_INTERJECTION_UNSUPPORTED`。
  - 账号探测返回 `unsupported` 时，只影响展示，不阻断会话。
  - `dashboard-codex.ts` 里的 `unsupported_provider` 只是一个显示标签（“Codex · 自定义渠道”）。
- 反例：子代理、插话、fork 中任何一项不支持，就让整个会话启动失败。

### PV-4 展示数据不进入发送路径
- 要求：账号、套餐、额度、标题、模型目录都属于展示数据。它们过期、读取失败或不支持时，不能成为发送前的检查条件。
- 正例：账号展示只读本地快照，不启动 CLI，也不连节点，明确“不作为认证有效、权限或可发送消息的依据”，五小时后在后台更新。详见 `docs/ACCOUNT_SNAPSHOT_CACHE_20261111.md`。
- 正例：模型目录过期时，先返回旧目录，再在后台刷新；刷新失败就保留旧目录并短暂退避。展示名、会话模型、推理强度的变化不会让缓存失效。详见 `docs/MODEL_CATALOG_CACHE.md`。
- 进一步：只用原生标题，删掉了“智能标题”。智能标题要额外跑一个模型任务，还附带本地启发式生成。详见 `docs/NATIVE_TITLES_ONLY_20261110.md`。

### PV-5 能力只在一张表里声明
- 要求：各 provider 支持哪些能力、支持到什么范围，写在 `provider-capabilities.ts` 的不可变快照里。少写散落各处的 `provider === ...` 判断。
- 修改能力表时，要同步更新对应的原生接口档案和覆盖报告。两边不一致时，以实测为准，并记入第 5 节。

### PV-6 错误文案要说清“本轮消息有没有发出去”
- 要求：拒绝类错误要写“本轮消息未发送”。无法核实的错误写“结果无法核实”，不要写“失败”。可恢复的错误要给出具体动作：升级、切换 CLI、停用冲突的 MCP、换数据目录。
- 公开的诊断信息使用固定描述，不透传 provider 的错误原文或堆栈。正例：`runtime-failure.ts`。

### PV-7 各家的能力、控制帧和登录状态分别建模
- 不要把某一家（常见的是 Claude）的控制帧、登录状态或历史格式当作通用接口，再拿它去拒绝别家（`AGENTS.md`）。
- DSH 的官方 API、API-key 路由和账号路由分别处理。某一条路由不可用，不影响另外两条。

### PV-8 用户自己的配置与 Crossnode 的配置冲突时，保留原文件并给出解决办法
- 正例：`ANTIGRAVITY_POLICY_CONFLICT`、`ANTIGRAVITY_MCP_CONFLICT`。不改用户的文件，停止启动，并给出两个出路：停用同名的外部 MCP，或配置独立的 `gemini_dir`。
- 这里用阻断是恰当的：同名 MCP 可能劫持 Crossnode 的工具。但必须满足两点：不自动改写用户配置；文案要说清楚怎么解决。

## 3. 必须保留的防线

- 会话 ID 不匹配（`NATIVE_SESSION_MISMATCH`）时拒绝，否则上下文会串线。
- ACP 协议版本协商失败（`ACP_PROTOCOL_UNSUPPORTED`）时拒绝。
- 斜杠命令必须同时满足两点才放行：在白名单内；运行时确实通告了该命令。拒绝时明确说“本轮消息未发送”。
- Codex 权限请求只授予所请求的子集，scope 固定为 turn，不提升到 session。见 [04-permissions-tool-gates.md](04-permissions-tool-gates.md)。
- 自己的 MCP 与外部 MCP 同名或前缀冲突时，停止启动，防止劫持。
- 诊断信息里不带 provider 的错误原文、堆栈和凭据。

## 4. 已修复案例

| 现象 | 原写法 | 修复 | 来源 |
|---|---|---|---|
| DSH 连续生成时 Swarm 报静默（2026-12-13） | 同阶段去重，工具实参增量不可见 | 仅用非空增量节流上报，保留真正停流告警、会话隔离和推理内容保护 | [#22 验证记录](../DEEPSEEK_NATIVE_INTERFACES.md#15-2026-12-13-swarm-长流进度与错误摘要22) |
| 打开账号面板时要启动 CLI、连接节点，很慢 | 展示时实时读取 | 只读本地快照，后台更新（PV-4） | `docs/ACCOUNT_SNAPSHOT_CACHE_20261111.md` |
| 模型目录过期或刷新失败，选择器里没有模型 | 过期即失效 | 先给旧目录、后台刷新，失败就保留旧目录（PV-4） | `docs/MODEL_CATALOG_CACHE.md` |
| 智能标题额外跑模型任务 | 自建标题生成 | 只用原生标题，重读有预算 | `docs/NATIVE_TITLES_ONLY_20261110.md` |
| Codex 审批设为 `never` 后，MCP elicitation 被拒 | 统一用最严的策略 | 不强制改审批方式（PV-1） | `docs/NATIVE_AUTOMATIC_EXECUTION_20261113.md` |
| agy 重复完成帧或空 `rawInput` 导致合法工具被误停 | 首个完成帧后丢弃工具身份，空对象遮蔽 `args` | 同轮按会话与调用 ID 保留策略字段，按字段补齐输入，仍检查新身份和越权完成 | 2026-12-13，`tests/antigravity-runtime.test.ts` |
| agy 配置文件键顺序变化导致会话、账号、目录全部报冲突 | 序列化 JSON 后逐字比较 | 深比较当前策略和旧 strict 策略，保留数组顺序、额外字段、文件归属与真实策略冲突检查 | 2026-12-13，`tests/antigravity-runtime.test.ts` |
| agy 带版本后缀时误报过旧 | 只解析纯数字三段版本 | 按 SemVer 接受合法后缀，保留启动与插话各自的最低版本 | 2026-12-13，`tests/antigravity-runtime.test.ts` |
| 仅通告配置选项时 agy 无法发消息，三家分组目录为空 | 仅检查旧模式和扁平列表 | 模式根据实际通告选择接口。Antigravity、MiniMax、Grok 的模型及推理选项共用一层分组解析，权限选项不变 | 2026-12-13，`tests/acp-config-options.test.ts` |
| Grok 单个错误模型 ID 造成整表失效 | 只做整表校验 | 两路模型来源先逐项过滤，再校验整表。保留有效默认值 | 2026-12-13，`tests/grok-profile-contracts.test.ts` |
| Grok 热切换自定义模型时重建进程 | 热切换只检查枚举 | 与启动共用原生自定义模型能力判断。未通告或 RPC 拒绝不能视为切换成功 | 2026-12-13，`tests/grok-runtime.test.ts` |
| DSH 未选路由过深导致选中目录清空 | 提取时过滤，递归时仍访问所有路由 | 选定路由时统一限定提取和遍历范围，保留原有预算及全量读取 | 2026-12-13，`tests/agent-models.test.ts` |

## 5. 现存疑点和待决策

1. **Antigravity 的版本硬门。已修复（2026-12-13）**
   - 会话、账号和模型目录共用 `antigravity-runtime.ts` 的三档判断。1.4.x / 1.5.x 为 `verified`，沿用原行为。更高版本为 `unverified_newer`，正常放行，成员档案只显示实际版本号。低于 1.4.0 或无法解析为 SemVer 的版本为 `too_old`，提示升级。程序身份和 ACP v1 仍分别校验。
   - 1.5.0 起尝试 steering，收到 `-32601` 后降级排队。仅在未验证的新版本上监测本轮 ACP 工具完成事件，复用 PreToolUse 白名单。非允许工具成功完成时发送 `session/cancel`，以 `ANTIGRAVITY_TOOL_POLICY_BYPASSED` 停止本轮并提醒可能已有操作执行。Hook 拒绝、失败和历史回放不触发。证据范围见[原生接口档案](../ANTIGRAVITY_NATIVE_INTERFACES.md)。
   - 以下保留修复前的记录与建议。（2026-12-13 核实仍存在；本机 agy 为 1.5.27，目前未触发）
   - `antigravity-runtime.ts` 的 `isVerifiedAntigravityAcpVersion` 只接受 `/^1\.[45]\.\d{1,4}$/`。不匹配时，会话启动报 `ANTIGRAVITY_VERSION_UNVERIFIED`。同一个门还影响账号读取（`antigravity-account.ts`）和模型目录读取（`antigravity-model-catalog.ts`）。
   - 风险：agy 1.6.0 一发布，即使协议没有变化，会话、账号和模型目录也会全部不可用。这很容易发生：
     - agy 默认会在后台自动更新并覆盖 `agy.exe`。Crossnode 只在自己启动的子进程里用 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 关掉了自动更新。用户在终端里直接用 agy 时仍会触发更新。
     - 版本更新很快。从 2026-11-11 的 1.5.4 到 2026-12-12 的 1.5.27，一个月内发了 23 个补丁版本。
   - 这个门的由来：接入时（`docs/ANTIGRAVITY_BRIDGE_ACCEPTANCE_20261111.md`）定下了“发现程序不等于已验证兼容”的原则。Crossnode 对 agy 的权限边界依赖多条未公开、只在特定版本上实测过的行为：
     - 子 Agent 的权限请求不转发到 ACP。因此改用 `toolPermission: "always-proceed"`，再配合 `PreToolUse` 白名单 Hook 拦截原生本地工具（在 1.5.15 上实测）。
     - MCP 同名冲突护栏（在 1.5.25 上实测）。
     - 生图和子 Agent 结果的落盘目录布局。
     - 降级启动时响应里缺少字段（在 1.5.14 上实测）。
   - 评估：
     - **会话启动**保留门是有依据的（见 PV-2 的例外以及 G7 的安全钩子）。如果 Hook 语义变了，原生工具可能绕过 Crossnode 的权限边界。
     - **账号和模型目录**只是只读展示，不依赖 Hook 边界。把它们也套上同一个门属于过度防御（PV-4）。
     - fork、斜杠命令、resume 已经按能力通告来判断；steering 也已单独设了版本门。
   - **这是产品决策，需要用户拍板。** 建议的方向（尚未改）：
     - 账号和模型目录不受版本门影响。
     - 会话遇到未验证的版本时仍然拦住，但提供两个入口：“切换到已验证的 CLI”；以及先对新版本跑一遍隔离自检（验证 Hook 拦截和关键帧格式），通过后再放行。
2. **更正（2026-12-13）：MiniMax 实际上没有版本门。** `MINIMAX_VERSION_UNVERIFIED` 只出现在 `runtime-failure.ts` 的文案表和 `agent-test-runner.ts` 的错误码列表里，没有任何代码抛出它。MiniMax 启动时只校验 ACP 的 `protocolVersion === 1`。这条文案是一个无人使用的残留，可以在清理文案时删掉（见 [10](10-prompts-and-copy.md) TX-1）。
   - **已清理（2026-12-13）**。全局检索确认没有抛出点，已删除上述两处残留。以下保留原建议，Antigravity 的实际处理见第 1 条。
   - **这是产品决策，需要用户拍板。** 建议的方向（尚未改）：
     - 至少让账号和模型目录这类只读展示不受版本门影响（PV-4）。
     - 会话启动改为“放行 + 标注未验证 + 关闭 steering 等行为依赖的能力”。
     - 或者保留硬门，但在界面上提供“切换到已验证的 CLI”的直接入口。
3. **Antigravity 的 fork 能力：已核实，文档和能力表一致。** `docs/ANTIGRAVITY_SESSION_COMPAT_REVIEW_20261123.md` 的结论是在 1.5.14 上得出的。从 1.5.23 起，`initialize` 通告了 `sessionCapabilities.fork`，并且已经接入，只允许从 head 分支。详见 `docs/ANTIGRAVITY_NATIVE_INTERFACES.md` 中 2026-12-06 的补充。这是“按能力通告判断”的正例。
4. **其他 provider 的 `*_UNSUPPORTED` 和 `*_UNVERIFIED`。** 还没有逐个审查它们会不会导致整个会话失败（应当只降级单项能力）。下次改到 Grok、ZCode、MiniMax 的适配代码时顺手过一遍。

## 6. 测试要求

- 能力门要测三种情况：通告了该能力、没有通告、未知新版本。新版本的预期结果要在测试里写明。
- 降级路径要有测试。例如不支持 steering 时，插话要进入队列，而不是报错。参考 `tests/native-interjection.test.ts`。
- 展示数据要测不阻塞发送：账号、额度、模型目录读取失败或过期时，发送仍能成功。参考 `tests/model-catalog-cache.test.ts`、`tests/account-snapshot-persistence.test.ts`。

## 7. 评审自查（本模块特有）

- [ ] 这个“不支持”的判断，依据是能力通告，还是版本号或 `--help`？
- [ ] 升级 CLI 以后，是只有一项能力不可用，还是整个 provider 不可用？
- [ ] 有没有把账号、额度、模型目录这类展示数据当成发送前的门槛？
- [ ] 错误文案是否说了“本轮是否已发送”和“怎么解决”？
- [ ] 能力表、原生接口档案和覆盖报告是否已同步？
