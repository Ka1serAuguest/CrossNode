# 02 运行时生命周期：退休、租约、超时与重试

> 适用范围：持久运行时从启动、待命、退休到停止的判断，内部授权的期限，以及各类超时、重试、等待预算和队列容量。主要文件：
> - `packages/agent-host/src/`：`durable-runtime*.ts`、`runtime-idle-retirement.ts`、`runtime-lease.ts`、`runtime-shutdown.ts`、`runtime-prewarm.ts`、`session-time-limit.ts`、`agent-test-timeout.ts`、`native-title.ts`
> - `packages/coordinator/src/`：`remote-durable-*.ts`、`remote-runtime-stop-verification.ts`、`runtime-transport-loss.ts`、`model-catalog-deadline.ts`、`conversation-runtimes.ts`
>
> 通用原则见 [README](README.md) 第 3 节。本模块最容易违反的是 G5（影响范围过大）、G9（保护机制自己闯祸）和 G10（隐藏上限、无限等待）。

## 1. 本模块的判据

| 问题 | 正确的依据 | 错误的依据 |
|---|---|---|
| 运行时是否空闲、能否退休 | 完成游标之后，是否出现了**有状态的**新活动（新输入、模型或工具输出、MCP 重连） | 游标之后有没有任何新帧 |
| 进程是否已停止 | 停止校验的证据（`verifiesStop`） | 通道已关闭、收到了确认（仅有 acknowledgement 不是退出回执） |
| 是否卡死 | 对端是否在确认进度（窗口确认、请求回执） | ping 次数、固定时长 |
| 内部任务的授权是否有效 | 当前 grant 加上精确的 session ID，以及是否已完成、停止或清理 | 滚动的墙钟截止时间 |
| 队列是否过载 | 字节容量、同时在进行的请求数 | 累计帧数、累计请求数 |

## 2. 规则

### LC-1 只读回执不算活动
- 要求：判断“能否退休”时，把只读查询的回执和有状态的操作分开。只读回执可以放行，但必须同时满足：同一个 lease、同一个 `session_id`、带有关联 id。
- 当前放行的回执类型：`native_metadata`、`model_catalog`、`mcp_status`、`quota_read`。以 `remote-durable-retirement.ts` 的代码为准，文档里只写了前三类。
- 每新增一种只读帧类型，都要在这里登记，并同时补一正一反两条测试。
- 案例：上一轮已完成，之后只多了一条标题元数据回执，下一条消息就在模型启动前失败，报 `RUNTIME_IDLE_UNCONFIRMED`。详见 `docs/CLAUDE_IDLE_METADATA_RECOVERY_20261112.md`。

### LC-2 只在有停止证明时写 retired；写了以后不再反复检查
- 要求：只有 `verifiesStop` 确认进程已停止，才写 retired。写入 retired 后，重启时不再逐个核对旧进程。
- 下列情况不能写 retired：关闭失败、只关了通道、没有停止证明、轮次仍在进行或状态不确定、迟到的回执遇上了新的 owner。
- 旧版本留下的、没有退出标记的记录，不要批量推断或回填，仍需核对一次。详见 `docs/RUNTIME_RETIREMENT_20261110.md`。

### LC-3 内部托管执行不用滚动的墙钟租约
- 要求：内部托管的执行绑定“当前 grant + 精确 session ID”，生命周期随任务完成、停止或清理而结束。
- 反例：每 5 分钟滚动续期一次。电脑休眠、时钟跳变或续期调度被阻塞时，正在跑的任务会被撤权；还没派发的任务也可能因为初始凭据过期而失败。
- 保留：外部独立接入的凭据仍然有固定到期时间；Host 崩溃重开后，旧的托管凭据失效；每次工具调用仍校验身份、范围和撤销状态。详见 `docs/SESSION_LIFECYCLE_AUTHORITY_20261113.md`。
- 残留：`auto_renew_grant` 只是历史兼容字段，不要再以它为依据写新的逻辑。

### LC-4 结果未知的操作，只锁它自己的范围
- 要求：一个 `unknown` 操作只锁定能证明相关的资源。拒绝时要明确写出 `executed:false`、发生在哪个阶段（如 `phase:workspace_preflight`）、被什么阻塞。
- 案例：一条旧的公网 `browser_navigate` 结果未知，被当作“整个 workspace 的未知修改”，导致另一个会话的 `commands_exec` 也被拒。修复后只锁原 browser 和原 URL。详见 `docs/DSH_BROWSER_WORKSPACE_RECOVERY_20261113.md`。
- `workspace_info.recovery` 要给出最小的阻塞摘要，让模型和用户知道卡在哪里。

### LC-5 保护机制自己失败时，只影响被保护的那个子系统
- 反例：浏览器事件队列超过 128 帧，就让整个应用退出。
- 正例：去掉帧数阈值，保留 16 MiB 的字节容量；过载时只断开浏览器并明确拒绝待办。详见 `docs/CLAUDE_DEEPSEEK_RELIABILITY_20261112.md`。

### LC-6 限制同时在进行的量，不限制累计量
- 反例：CNS 控制连接上的 `requests` 集合从不删除已完成的 id，累计到 65536 个就抛 `BUSY` 并断开连接，这条共享连接上所有会话的订阅一起中断。详见 `docs/CNS_DESIGN_REVIEW_20261123.md` R2。
- 现状（2026-12-13 核实）：`remote-control-service.ts` 已改为三层。
  - 进行中的请求有上限，`maxInFlightRequests` 默认 256。
  - 最近完成的 id 放在有界 FIFO 里去重，`completedRequestWindow` 默认 65536。
  - 永久的副作用幂等由磁盘上的 launch/accept 文件保证。
  - 这是本条规则的正例。

### LC-7 超时时长要配得上任务性质
- 元数据读取（模型目录、账号、额度）可以设硬截止，因为它不影响用户任务。`model-catalog-deadline.ts` 默认 45 秒，超时报 `MODEL_CATALOG_TIMEOUT`。
- 用户任务和模型调用不设隐藏的总时长。新的委派默认“运行到完成”。空闲提醒默认 15 分钟，**只提醒、不终止**，在等待审批或工具执行期间暂停计时。详见 `docs/LONG_RUNNING_SESSIONS.md`。
- 可以由用户配置的超时要允许设为“不限”，并说明含义。正例：`agent-test-timeout.ts` 默认 300000 ms，范围 1000 到 1800000 ms，可设为 `null` 表示不限。

### LC-8 自动重试要有预算；预算用完就停，不升级为错误
- 正例：原生标题在 2、5、10 秒各重读一次，三次后停止并保留占位。重读时不创建 CLI、不发模型提示、不签发授权。迟到的结果必须通过最新轮次、会话 ID、版本、归档、删除这几项检查。详见 `docs/NATIVE_TITLE_RETRY_20261110.md`。
- 不写固定的“最多 N 轮”作为用户任务的终止条件。反例：后台命令续接曾经有固定 4 轮上限，已移除，改为在用户停止、新消息、撤销、分支、配置变化或结果未知时终止。详见 `docs/RESTRICTIONS_REVIEW.md`。

### LC-9 资源门槛不能变成无限等待
- 反例：启动策略要求系统至少留有 512 MiB 余量再加 512 MiB 启动空间，不够就每 2 秒重试一次，没有总上限。一台只差 81 MiB 的节点因此永远启动不了。
- 处理：按用户要求整套删除，没有用调阈值或加开关的方式代替。保留普通的资源读数和固定 5 分钟的未使用预热清理。详见 `docs/CNS_MEMORY_OPTIMIZATION_REMOVAL_20261113.md`。
- 规则：凡是“资源不够就等”的逻辑，必须同时有总等待上限、可回收的资源来源和可见的原因。更稳妥的做法是只报告资源情况，不设强制门槛。

### LC-10 超时以后的状态是 `unknown`，不是“成功”也不是“失败”
- 空闲退休协议超时返回 `'unknown'`，不返回 `'stopped'`。
- 停止校验遇到确定性的拒绝（平台不支持、`EACCES` 或 `EPERM`）只复查一次就失败。进程仍在或状态不确定时，按 100、250、500、1000、2000 ms 退避，轮询到调用方的截止时间，并保留原来的归属记录。

## 3. 必须保留的防线

- 退休守卫（`remote-durable-retirement.ts`）：
  - 校验 owner、lease 哈希、进程起始时间、日志序号和偏移。
  - 发布 close 之前复核文件身份。
  - 日志序号和字节偏移必须连续，文件 stat 前后必须一致。
  - 出现新输入、模型输出、不同的 lease 或会话时，一律拒绝。
- 空闲退休协议（`runtime-idle-retirement.ts`）：
  - 请求文件必须是私有文件：`nlink===1`、不是软链、属主和权限正确。
  - 回执必须匹配 `id`、`lease`、`session_id`、`native_session_id`。
  - 只有 acknowledgement 不算退出回执。
- 停止校验失败时，保留原来的归属记录，不声称已经停止（`RUNTIME_TERMINATION_UNCONFIRMED`）。
- 拥有关系、lease、幂等键、停止和恢复机制。删除内存门槛时这些都保留了。
- CNS 的组件哈希、执行身份、租约，以及“请求结果不明时不自动重放”。`docs/CNS_DESIGN_REVIEW_20261123.md` 明确不建议为了速度删掉这些。

## 4. 已修复案例

| 现象 | 原写法 | 修复 | 来源 |
|---|---|---|---|
| 只多了一条元数据回执，新消息就报 `RUNTIME_IDLE_UNCONFIRMED` | 游标之后只接受 dashboard 帧 | 放行只读回执（LC-1） | `docs/CLAUDE_IDLE_METADATA_RECOVERY_20261112.md` |
| 正常退出后，每次重启仍反复检查旧进程 | 没有 retired 标记 | 有停止证明时写 retired（LC-2） | `docs/RUNTIME_RETIREMENT_20261110.md` |
| 休眠或时钟跳变后，内部任务被撤权 | 滚动 5 分钟租约 | 改为生命周期授权（LC-3） | `docs/SESSION_LIFECYCLE_AUTHORITY_20261113.md` |
| 一条旧的导航结果未知，导致整个 workspace 被锁 | `unknown` 按整个 workspace 处理 | 收窄到同一 browser 加同一 URL（LC-4） | `docs/DSH_BROWSER_WORKSPACE_RECOVERY_20261113.md` |
| 浏览器队列超过 128 帧，整个应用退出 | 帧数阈值 | 只保留字节容量，过载时只断开浏览器（LC-5） | `docs/CLAUDE_DEEPSEEK_RELIABILITY_20261112.md` |
| 共享控制连接累计 65536 个请求后断开 | 已完成的 id 从不删除 | 进行中请求设上限，完成的 id 放进有界 FIFO（LC-6） | `docs/CNS_DESIGN_REVIEW_20261123.md` R2 |
| 内存只差 81 MiB，节点永远启动不了 | 内存门槛加无限重试 | 整套删除（LC-9） | `docs/CNS_MEMORY_OPTIMIZATION_REMOVAL_20261113.md` |
| 后台命令续接到第 4 轮就停 | 固定轮数上限 | 改为由用户可见的事件终止（LC-8） | `docs/RESTRICTIONS_REVIEW.md` |
| 委派任务 10 分钟就被终止 | 默认总时长 10 分钟 | 默认运行到完成，空闲只提醒（LC-7） | `docs/LONG_RUNNING_SESSIONS.md` |

## 5. 现存疑点和待决策

1. **各入口的会话时限默认值不一致。** `docs/GPT_LEGACY_AUDIT_20261201.md` 记录：`session-time-limit.ts` 在会话省略时长时取 600000 ms，而对话、编队、Swarm 默认是 `null`。维护会话时限时，先核实哪些入口仍会在 10 分钟后终止用户任务。（状态：未核实代码）
2. **空闲退休请求文件的 5 秒过期窗口。** 繁忙的远端上可能偏短。不过超时只会回到 `unknown`，不会误杀进程，所以优先级低。没有数据之前不要改。

## 6. 测试要求

- 只读回执放行要成对测试。
  - 正向：同一 lease、同一会话、带关联 id 的回执，可以退休。
  - 反向：新输入、模型或工具输出、不同 lease、不同会话、缺少关联 id，仍然拒绝。
  - 参考：`tests/durable-idle-retirement.test.ts`、`tests/claude-runtime-idle.test.ts`、`tests/longevity-caches-and-idle-retirement.test.ts`。
- 超时类改动要覆盖三种结果：按时完成、超时后状态为 `unknown`、依赖忽略取消时仍能结束。参考 `tests/model-catalog-deadline.test.ts`、`tests/agent-loading-deadline.test.ts`。
- 休眠和时钟跳变要有用例。凡是依赖墙钟的机制，都要测“时钟向前跳 1 小时”的场景。
- 重试预算要测耗尽后的状态：保留占位、不报错、不再发起请求。参考 `tests/native-title-retry.test.ts`。

## 7. 评审自查（本模块特有）

- [ ] 这个超时、上限或等待，在机器休眠一夜后会怎样？
- [ ] 累计量会不会在长期运行后触顶？
- [ ] 触发保护时，影响范围是一个子系统，还是整个连接或整个应用？
- [ ] 超时后报的是 `unknown`，还是错报成了成功或失败？
- [ ] 新增的帧或回执类型，是否已经登记为只读或有状态？
