# 01 会话续接与运行时兼容

> 适用范围：决定“旧对话还能不能续接、能不能自动重发、从哪里分支”的全部逻辑。主要文件：
> - `packages/coordinator/src/` 下的 `runtime-compatibility.ts`、`runtime-compatibility-reader.ts`、`agent-runtime.ts`、`session-recovery.ts`、`conversation-branches.ts`、`conversation-forks.ts`、`session-fork.ts`
> - `packages/agent-host/src/` 下的 `codex-config-binding.ts`、`dsh-resume-compatibility.ts`、`runtime-compatibility-runner.ts`、`runtime-config-stamp.ts`
>
> 通用原则见 [README](README.md) 第 3 节。本模块最容易违反的是 G2（用表面特征判断）、G3（把版本变化当身份变化）和 G12（不兼容旧数据）。

## 1. 本模块的判据：什么才算“换了运行环境”

**参与绑定。** 下列内容发生变化时，可以拒绝续接或要求确认：

- provider，以及 `profile_id`。注意比较的不是 revision。
- 执行节点和它的运行身份：主机、端口、SSH 账号、执行用户、主机指纹。主机密钥轮换有单独的处理，见第 4 节。
- 可执行程序的真实启动目标和启动参数。区分主动保存受管理 CLI 的路径与程序自行寻找替代目标。
- 账号、凭据来源、account home。
- 权限相关配置，包括 `approval_policy` 和沙箱。
- 端点和路由，例如 `base_url`，以及 DSH 在节点上解析出的实际 connection/model 指纹。
- 生效的环境变量键。
- 可执行的配置项：`notify`、命令、`mcp_servers`、provider 定义。
- **未知配置项。** 不认识的一律保守地计入。

**不参与绑定。** 下列内容变化时应静默放行：

- 档案的 revision 和保存时间。
- 配置文件的格式：注释、空白、键顺序，以及引用顺序（`environment_keys` 先排序再比较）。
- 偏好类项目：推理强度（`model_reasoning_*`）、`service_tier`、`model_verbosity`、`personality`、上下文窗口、自动压缩阈值、`[tui]` 主题、`[notice]` 提示开关。
- Codex 自己追加的 `[projects.*]`，前提是该节只包含 `trust_level`。
- 档案的名称、显示名和描述。
- Windows 本机 Codex 同一档案向前保存时，隐式使用默认 `.codex` 后显式绑定同一目录和摘要，不算换账号。无额外参数且目录一致时，允许从本用户 OpenAI Codex 版本目录迁到已保存的 Crossnode Codex CLI 目录，以及这些受管理目录间的版本迁移。不得据此自行替换启动文件。
- Windows Store 官方 Codex 通知程序在受保护安装根下仅包版本变化，包身份、架构、程序相对路径和参数不变。旧摘要须能由旧版本号完整复算，版本号线索本身不能用于放行。
- 基础层的 `model`。具名 overlay 里指定的 `model` 仍然参与绑定。
- 调用方显式允许（`allowInferenceChange`）时的推理控制项：model、reasoning_effort、subagent_policy、model_provider。
- 同一安装根目录下的版本化目录与稳定启动器之间的切换（Claude 自动更新属于这种情况）。

要新增或调整上面两张清单时，先改本节，再改代码。

## 2. 规则

### RS-1 摘要只覆盖语义，不覆盖字节
- 要求：先解析配置，再规范化（表键排序、数组保持原序、区分 TOML 类型），剔除偏好字段后取摘要。
- 反例：对整个 `config.toml` 的原始字节取 sha256。
- 正例：`codex-config-binding.ts` 的 v2 语义摘要。

### RS-2 偏好字段按白名单剔除，未知键保留
- 要求：只剔除“已经确认是偏好”的键，其余全部保留在摘要里。不认识的键按保守处理。
- 反例：反过来只比较几个“已知重要”的键。这样会把上游新增的执行类配置（比如新的命令钩子）静默放过，变成欠防御。

### RS-3 同一个 id 加上 revision 递增，就是同一配置的后续版本
- 要求：同一 provider、同一 `profile_id`、当前 revision 大于快照里的 revision 时，把旧摘要当作同一配置的旧版本。
- 只修改用于比较的临时副本，不改写持久化的快照。
- revision 倒序不适用这条规则，仍然拒绝。
- 正例：`runtime-compatibility.ts` 的 `alignSavedCodexPin`。

### RS-4 补全不是变更
- 要求：字段从 `null` 变成确定值，或从隐式变成显式时，先判断这是不是“同一对象的确定化”。满足确定化条件的放行。
- 案例：插话触发 `ensureBranch()` 后，`branch_id: null` 变成 `branch-original-*`。只有同时满足以下条件才当作同一个 owner：无父分支、没有其他分支、路径一致、最后一轮仍是当前运行、其余绑定字段完全一致。详见 `docs/INTERJECTION_BRANCH_IDENTITY_20261111.md`。
- 不适用：字段从一个确定值变成另一个确定值。

### RS-5 比较实际生效的内容，不比较引用名
- 要求：路由、安装、节点这类“引用”，要在执行节点上解析成实际生效的对象后再比较。
- 正例：
  - DSH 比较的是 `connection_hash`、`model_hash` 和生效的 env key，不比较路由名。`name`、`displayName`、`description` 不进入摘要。
  - Claude 的可执行路径不同但安装根相同，且两边都没有启动参数时，当作同一安装（`managedAgentInstallation`）。
  - 节点运行哈希不同时，如果当前配置哈希能验证，就当作同一节点（`nodeRuntimeMatches`）。

### RS-6 改格式时旧格式必须继续可用，但只接受能证明是“前身”的数据
- 要求：摘要算法或快照格式升级后，旧格式必须仍能匹配。如果旧数据和当前状态之间只有“已知的无害追加”，也要接受。
- 正例：Codex v1 字节摘要仍然有效。“旧文件末尾追加若干条 `[projects.*]` 信任记录”的情况，先用增量哈希逐点校验前缀，再用语义层确认一致。
- DSH 旧快照里只有 `provider_sha256`。只有能复算出同一指纹时才迁移，否则返回 `null`，不改写任何已存设置（`restoreLegacyDshResumeEvidence`）。

### RS-7 解析失败时退回旧的判断方式
- 要求：TOML 或 JSON 解析失败时，退回原来的字节摘要。既不放宽，也不新增拦截。
- 报错信息里不能带用户配置的原文。解析器抛出的异常不要直接向外传。

### RS-8 缺证据时可以 fail-closed，但必须有补证据的渠道
- 要求：要求证据的拒绝（如 `DSH_EVIDENCE_REQUIRED`）必须配一个可以自动或手动补采证据的入口。不能让用户只剩“新建上下文”这一条路。
- 换路由需要 `allowInferenceChange` 和 `allowProviderChange` 两个显式选项同时为真。这是有意设计的双闸，不要合并成一个。

### RS-9 恢复分类保守一些没问题，但只用来决定“是否自动重发”
- 要求：`unconfirmed` 只影响能否自动重发，不影响用户继续这段对话。
- 下列调用不应让整段会话变成 `unconfirmed`：
  - 只读工具。判定依据是 `mcp_crossnode_<op>` 中的 `<op>` 精确属于 `readOnlyOperations`。
  - 被 Crossnode 权限门拦下的调用（`native_permission_blocked/cancelled`）。
- 工具名按 `[sessionId, toolCallId]` 记住首次宣告的名字。后续的 update 没带名字时，仍能识别出来。
- 同一个 id 前后出现不同名字时，降为未知，防止改名借用只读身份。
- 正例：`session-recovery.ts`。

### RS-10 维护轮不是用户输入
- 要求：`control:compact`、`resume_from` 这类维护轮不作为分支或重发的锚点。
- 案例：压缩轮被当成 `fork_from`，云端找不到锚点，报 `NATIVE_FORK_UNAVAILABLE`。详见 `docs/RESEND_COMPACTION_BOUNDARY_20261113.md`。

### RS-11 新增 runtime 字段时，必须登记它是否参与绑定
- 现状：`runtime-compatibility.ts` 的 `binding()` 遇到 `runtimeFieldsV1` 以外的字段时会报 `UNSUPPORTED_COMPATIBILITY_VERSION`。这是有意为之，防止旧版本静默忽略新的执行字段。
- 要求：
  - 纯偏好字段不要放进 runtime 快照。否则用户回退到旧版本后，会因为一个偏好字段而续接不了整段对话。
  - 新增执行字段时，在 `binding()` 和本文件第 1 节同步登记。

### RS-12 改比较逻辑前后，都用真实快照做只读回放
- 拿真实对话最近几次成功运行时的配置快照，分别在修改前和修改后回放。
- 不改写历史，也不向模型发消息。
- 人造的数据很难碰到“重新保存同一配置”这类问题。

## 3. 必须保留的防线

- 下列情况仍然拒绝续接：换了 `home` 或账号、换了 profile、revision 倒序、缺少摘要、快照被篡改（`exactHashMatches` 或 `binding_hash` 复算不等）。
- 下列变化仍然报 `NATIVE_CONFIG_CHANGED`：改 `base_url`、添加或替换 `notify` 命令、改变参数（仅上述官方版本目录变化除外）、改 `approval_policy`、新增 `mcp_servers`、出现未知键、TOML 损坏。
- `NATIVE_SESSION_MISMATCH`：会话 ID 不同会导致上下文串线，必须保留。
- 恢复分类的保守默认：数据被截断、payload 不是对象、解析失败、缺少 `sessionId`、未被权限门拦下的 `failed` 调用，都算 `unconfirmed`。
- 下列变化仍然报 `VERSION_CONFLICT`：真实的分支切换、新轮次，以及 grant、profile、node、lease、native ID 任一变化。
- 同一 profile 的 revision 或 model 变了以后，允许只读历史，但不继承旧的执行权限。详见 `docs/RESTRICTIONS_REVIEW.md`。

## 4. 已修复案例

| 现象 | 位置 | 原写法 | 修复 | 来源 |
|---|---|---|---|---|
| Store 升级后普通聊天和 Swarm 同时失败，较早的默认档案无法续接 | `codex-config-binding.ts`、`runtime-compatibility.ts` | 把通知程序的包版本、默认目录显式化和已保存的 CLI 升级当成身份变化 | 仅对齐确认过的版本路径和同一默认目录。保留命令、参数、跨账号和快照校验 | 2026-12-13，`tests/native-agent-config.test.ts`、`tests/codex-runtime-update-recovery.test.ts` |
| 重新保存同一份 Codex 档案后，旧对话报 `AGENT_PROFILE_CHANGED` | `runtime-compatibility.ts`、`agent-runtime.ts` | 档案每保存一次 revision 就变，摘要也跟着变 | `alignSavedCodexPin`（RS-3） | 提交 `82c76e9`，发布于 v0.3.1 |
| 注释、空白、信任记录或偏好一变，续接就失效 | `codex-config-binding.ts` | 对原始字节取哈希 | v2 语义摘要，并兼容 v1（RS-1、RS-6） | 同上 |
| Claude 自动更新后可执行路径变了，报 `RUNTIME_CHANGED` | `runtime-compatibility.ts` | 直接比较 `executable` 字符串 | 安装根相同且无启动参数时对齐（RS-5） | 代码注释 |
| 节点配置重新保存或主机密钥轮换后，旧会话全部失效 | `nodeRuntimeMatches` | 哈希不同就拒绝 | 当前哈希可验证时当作同一节点 | `tests/host-key-rotation-continuity.test.ts` |
| 插话以后报 `VERSION_CONFLICT: Durable turn owner changed` | 持久运行的 owner | `branch_id` 从 `null` 变成 `branch-original-*` 被当作换了 owner | 确定化时放行（RS-4） | `docs/INTERJECTION_BRANCH_IDENTITY_20261111.md` |
| 压缩之后重发，报 `NATIVE_FORK_UNAVAILABLE` | `resumeBoundary()` | 压缩轮被当成用户输入的分支点 | 排除维护轮（RS-10） | `docs/RESEND_COMPACTION_BOUNDARY_20261113.md` |
| 一次被权限门拒绝的调用，让整段会话“无法恢复” | `session-recovery.ts` | 只要出现 `failed` 就是 `unconfirmed` | 只读调用和被门拦下的调用不计为副作用（RS-9） | `docs/ANTIGRAVITY_SESSION_COMPAT_REVIEW_20261123.md` |
| 档案只改了名字、或别的 provider 用不到的路径变了，就不能续聊 | 续接比较 | 整份档案参与比较 | 不再阻断 | `docs/RESTRICTIONS_REVIEW.md` |
| agy 档案补齐默认目录后无法续接 | `runtime-compatibility.ts` | 比较省略值和显式值 | 先验证原始快照及 v1 摘要，仅在比较副本补齐默认应用目录。更换目录仍拒绝 | 2026-12-13，`tests/runtime-compatibility.test.ts` |

## 5. 现存疑点和待决策

改到相关代码时顺手核实，并更新这里的状态。

1. **其他 provider 是否也有“重存档案导致摘要变化”的问题？** 目前 `alignSavedCodexPin` 只覆盖 `native_config.kind === 'codex'`。修改其他 provider 的档案保存逻辑时，先用“保存两次同一档案再续接”的真实快照验证一遍。（状态：未核实）
   - **部分核实（2026-12-13）**。已修复 Antigravity 的 `app_data_dir` 从省略到显式 `crossnode` 的续接误拦。其余 Provider 仍按各自的执行身份判断。
2. **版本回退时的报错文案。** 新版本写入新的 runtime 字段后，旧版本打开会话会报 `UNSUPPORTED_COMPATIBILITY_VERSION`。拦截本身应保留，但提示文案应该说“需要较新版本的 Crossnode”，而不是让人误以为“快照损坏”。（状态：建议，未改）

## 6. 测试要求

每条比较规则都要双向测试，放行和拒绝两个方向成对新增。现有参考：

- `tests/native-agent-config.test.ts`
  - 放行：注释和换行、基础层 `model`、`model_reasoning_effort`、`service_tier`、`trust_level`、`[tui]`、`[notice]`。
  - 仍拦：`base_url`、`notify`、`approval_policy`、`mcp_servers`、未知键、TOML 损坏。
- `tests/runtime-compatibility.test.ts`
  - 放行：同一档案 revision 递增，且不改写快照。
  - 仍拦：revision 倒序、换 `home`、换 profile、缺摘要、快照被篡改。
- `tests/codex-runtime-update-recovery.test.ts`：重启并保存档案后能续接一次；之后再追加 `args` 仍报 `NATIVE_CONFIG_CHANGED`。
- `tests/dsh-resume-compatibility.test.ts`、`tests/antigravity-session-compatibility.test.ts`、`tests/host-key-rotation-continuity.test.ts`、`tests/conversation-resend.test.ts`。

## 7. 评审自查（本模块特有）

- [ ] 这次加入或移出比较的字段，在第 1 节的哪一列？是否已经同步登记？
- [ ] 用户点一次“保存”但内容没变，续接还能成功吗？
- [ ] CLI 自动升级、节点主机密钥轮换、应用升级之后，续接还能成功吗？
- [ ] 拒绝时，用户除了新建上下文，还有没有别的出路（补证据、只读查看历史、切回原配置）？
- [ ] 比较时有没有改写持久化的快照？应该没有。
