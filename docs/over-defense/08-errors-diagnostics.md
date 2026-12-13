# 08 错误呈现与诊断

> 适用范围：错误码的设计、成功与失败的判定、`outcome` 字段、前端 reason 和文案映射、诊断信息与脱敏。主要文件：
> - `packages/agent-host/src/runtime-failure.ts`、`packages/agent-host/src/*-errors.ts`、`packages/agent-host/src/*-diagnostics.ts`
> - `packages/coordinator/src/` 下的错误包装
> - `packages/client`
> - `packages/workbench/src/` 下的 `lib-connections.ts`、`lib-agent-activity.ts`、`ui-session-controls.tsx`，以及各处的错误展示组件
>
> 通用原则见 [README](README.md) 第 3 节。本模块最容易违反的是：
> - G2：用错误码白名单来判断操作有没有执行。
> - G6：只报一个笼统的失败，不说明已执行到哪一步、接下来该怎么做。
>
> 错误本身不是防御手段，但错误呈现的方式会产生两类过度防御的后果：
> - **误导用户重做**：操作其实已执行，却报成“失败”。
> - **误导用户放弃**：只给一个笼统的错误码，用户无从判断。

## 1. 本模块的判据

对外呈现的每一个错误，都要能回答以下三个问题：

1. **是否已经执行？** 分三种情况：
   - rejected：可以证明没有执行。
   - unknown：无法证明是否执行。
   - 已执行但失败。
2. **具体原因是什么？** 要给出稳定的错误码，再加上不含敏感信息的分类。
3. **下一步怎么做？** 例如：重试、先核对再重试、升级、重新登录、切换 CLI、联系对方。

## 2. 规则

### ER-1 判定成败依据执行证据，不依据错误码白名单
- 要求：RPC 的错误 envelope 带上 `error.outcome: 'rejected' | 'unknown'`。前端只看这个字段，不自己维护一份“哪些错误码代表没执行”的名单。
- 原因：同一个错误码可能在副作用发生之前出现，也可能在之后出现。
- 旧服务没有返回 `outcome` 时，按 `unknown` 保守处理。
- 出处：`docs/FRONTEND_CONTRACT_FIXES_20261025.md` 第 1 节。

### ER-2 保留具体原因，不要压成一个通用码
- 反例：原生结果同时带有 `subtype: success` 和 `is_error: true`。判为失败本身没错，但处理时把 `authentication_failed`、`OAuth session expired` 这类具体原因丢掉，只剩下通用的 `SESSION_FAILED`。网络错误也被统称为“后端拒绝”。
- 正例：按类别展示。
  - 参数格式错误：显示 JSON 语法错误的位置。
  - 命令失败：显示退出码和 stderr。
  - 认证失败：用独立的 `CLAUDE_*` 展示码，不要当作 Host 的授权被撤销。
- 出处：`docs/ERROR_PRESENTATION_20261111.md`。

### ER-3 错误分类只用于展示，不增加限制
- 分类结果是展示用的元数据，不能引入新的阻断、审批或重试。
- 不要先修剪错误的 JSON 再拿去执行。
- 以下内容不参与当前这一轮的失败判定：普通的模型正文、其他输入、子 Agent 的错误。
- 整体成功时，不要附带前面步骤里已经过时的失败原因。

### ER-4 结果未知时，不要说“未执行”，也不要自动重试
- 连接中断、结果为 unknown 或 partial、响应无法解析时，一律保持 unknown。
- 保留原来的 requestId，用它先去核对。不要重新生成 id 再发一次。
- 文案用“结果未确认”或“结果无法核实”，不要写“失败”。
- 网络错误和不可解析的成功响应，都保持 unknown。
- 401 映射为 `AUTH_REQUIRED`，403 映射为 `SCOPE_DENIED`。出处：`docs/BACKEND_FEEDBACK_FIXES.md` 第 5 节。

### ER-5 遇到未知原因，不要拿一个具体含义的文案兜底
- 映射表没有命中时，显示“未知原因”加上原始的 code，不要写成“等待资源”这类具体说法。否则新增的原因会被误读成在排队拿资源。
- 现状见第 5 节第 1 条。

### ER-6 诊断信息保留阶段和关联字段，只对内容脱敏
- 要保留：阶段（phase）、稳定的错误码、请求 id、epoch、耗时（queue_ms、server_ms）。
- 不要记录：凭据、提示词、环境变量、用户配置原文、provider 的错误原文和堆栈。
- HTML 或代理返回的正文不要直接拼进错误消息。
- 反例：只有安全白名单内的错误码会透传，其他一律折叠成 `RUNTIME_CONTROL_FAILED`。磁盘满、权限不足、文件读写失败的展示完全一样。出处：`docs/CNS_DESIGN_REVIEW_20261123.md` R5。
- 现状（2026-12-13）：`remote-control-service.ts` 的 `recordDiagnostic` 已经会记录 method、phase、code 和耗时。对用户展示的那一层有没有用上这些字段，还待核实。

### ER-7 旧数据在读取时补全，不回写
- 旧的 `SESSION_FAILED` 会话在读取时补全原因，不迁移、不回写历史记录。
- 历史回放要保留原始的状态、输入、结果和审计事件。错误展示信息只作为附加元数据。
- 改分类规则后，用真实事件做只读重算来验证。参考：这类改动用 575 条真实事件做过一次重算。

### ER-8 错误文案的组成

按顺序写三部分：

```
[发生了什么]，[本次执行状态：未发送 / 未执行 / 结果未确认 / 已执行但失败]。[下一步：具体动作]。
```

例子：

> 当前 MiniMax Code CLI 版本尚未验证，本轮消息未发送；请检查或升级已安装的 mcode 版本。

（引自 `runtime-failure.ts`，这里只用来展示文案的结构。注意：代码里实际没有任何地方抛出这个错误码，详见 [03](03-provider-adapters.md) 第 5 节。）

写文案时避免：
- 暗示用户做错了什么。
- 堆砌内部术语，例如 grant、lease、epoch。这些放到可以展开的诊断区里。
- 只写“请重试”，却不说明重试是否安全。

## 3. 必须保留的防线

- 结果为 unknown 或 partial 时，不显示“未执行”，也不自动重试。
- 错误和诊断信息中不含用户配置、凭据、原始输出和 provider 堆栈。
- 历史记录不因为错误展示方式的改进而被改写。
- 停止校验无法确认时，报 `RUNTIME_TERMINATION_UNCONFIRMED` 并附带 `[stage errno]`，不声称停止成功。

## 4. 已修复案例

| 现象 | 原写法 | 修复 | 出处 |
|---|---|---|---|
| 认证过期时只显示通用失败 | 压成 `SESSION_FAILED` | 按类别展示；旧数据在读取时补全（ER-2、ER-7） | `docs/ERROR_PRESENTATION_20261111.md` |
| 前端靠错误码白名单判断是否执行过 | 错误码白名单 | 改用 `outcome` 字段（ER-1） | `docs/FRONTEND_CONTRACT_FIXES_20261025.md` |
| 读取一个已失败的操作，被当成本次读取失败 | 见 [05](05-files-paths-tool-results.md) FS-5 | — | `docs/TOOL_RESULT_ERRORS_20261110.md` |
| 权限或 I/O 错误显示成“文件不存在” | 不同错误被归并 | 分开报告 | `docs/RESTRICTIONS_REVIEW.md` |

## 5. 现存疑点和待决策

1. **未知的等待原因会被显示成“等待资源”。**（2026-12-13 已核实代码写法）
   - `lib-connections.ts` 中有 `WAIT_REASON_SHORT[reason] ?? ["等待资源", "Awaiting slot"]`。
   - `lib-agent-activity.ts` 的 `conversationActivity` 默认 `queueLabel` 是“等待资源”。
   - `ConversationDetail.tsx` 和 `QueueBlockerNotice.tsx` 也以“等待资源”作为兜底。
   - 建议：映射表没有命中时，显示“正在等待（原因：<code>）”。如果确实是在排队拿资源，再显示“等待资源”。
   - 状态：待改。新增 reason 时要同时补上映射表。
2. **CNS 诊断对外展示的粒度。** 见 ER-6 的现状，待核实。

## 6. 测试要求

- 对同一个错误码，要分别测试副作用之前和之后两种情况，确认 `outcome` 不同。
- unknown 时要确认不会自动重试，并且使用的是原来的 requestId。
- 改分类规则后，用真实的历史事件做只读重算，对比改前和改后的展示结果。
- 参考测试：`tests/claude-native-failure.test.ts`、`tests/codex-native-failure.test.ts`、`tests/dsh-errors.test.ts`、`tests/browser-tool-error.test.ts`、`tests/client-reliability.test.ts`。

## 7. 评审自查（本模块特有）

- [ ] 这个错误有没有说明“是否已经执行”？这个判断的依据是执行证据还是错误码？
- [ ] 具体原因有没有在某一层被压成了通用码？
- [ ] 映射表没有命中时，展示的是“未知 + 原始 code”，还是一个带具体含义的说法？
- [ ] 文案里有没有下一步该做什么？如果写了“重试”，重试是否安全？
- [ ] 有没有把敏感内容或 provider 的原文拼进了消息？
