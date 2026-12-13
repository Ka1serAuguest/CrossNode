# 06 并发、Checkout 租约与多成员协作

> 适用范围：
> - 同一目录里多个会话并行
> - checkout 写锁和排队
> - 命令与文件写入的并发
> - worktree 和子目录提交
> - Swarm、Team、Squad 的成员隔离与清理
>
> 主要文件：`packages/coordinator/src/` 下的 `checkout-leases.ts`、`checkout-status-cache.ts`、`sessions.ts`（`requiresExclusiveCheckoutLease`）、`execution-scheduler.ts`、`swarm-service.ts`、`team-scheduler.ts`、`squad-service.ts`，以及 `packages/swarm`、`packages/teams`、`packages/squads`。
>
> 通用原则见 [README](README.md) 第 3 节。本模块最容易违反三条：
> - G2：用模式标签判断“会不会写”。
> - G5：一个成员出问题，整体停摆。
> - G8：原生客户端不加锁，我们却加了。

## 1. 本模块的判据

- **写冲突靠写入前的版本校验来发现，不靠提前锁住整轮对话来预防。** 版本校验指 `changes_apply` 的 `expected_hash`、节点配置的 `expected_revision`。
- **排他锁只用于两种情况：** 用户明确选择了隔离（绑定 worktree，或把项目设为 `exclusive`）；或者确实无法用版本校验发现冲突。
- **状态未知时只隔离出问题的那一份。** 按成员和它的 `physical_checkout_key` 隔离，不让整个编队停下。

## 2. 规则

### CC-1 锁的粒度跟着实际行为走，不跟着模式标签走

- 反例：`isWriter = turnGrant.modes.some(m => m !== 'read')`。这样 full access 永远算写入者，整轮都持有锁，包括纯问答和模型思考的时间。结果是只有两个对话时，另一个排队排了 284 秒。
- 正例：
  - 主目录默认并行：`primary_write_policy` 默认 `parallel`，可以设为 `exclusive`。
  - 只有绑定了 worktree，或项目设为 exclusive 时，写入轮才拿整轮的排他锁。
  - 运行中如果同目录还有别的写入者，只显示软提示，并给出“在新工作树开对话”的入口。
- 依据：Claude Code 和 Codex 都不给同一目录的多个会话加锁。
- 出处：`docs/CHECKOUT_LEASE_QUEUE_HANDOFF_20261124.md` §5。

### CC-2 每把锁都要有可见的原因和释放路径

- 排队时要说清楚在等谁。`blocked_by` 里带上：持锁的会话、对话标题、已占用的时长。
- 提供三个操作：“查看对方”“停止对方”“确认并释放”。做破坏性操作之前要先确认。
- 不要只显示一句笼统的“等待资源”。新增等待原因时，要同步补上 `CHECKOUT_*` 的文案。

### CC-3 判断“已经安静、可以释放”时，只看会产生冲突的东西

- 反例：要求所有后台命令都结束才算安静。结果一个常驻的 dev server 就让同一对话的下一轮也排不上。
- 正例：只看是否还有正在进行的 Crossnode 写操作（`isCheckoutBusy`）。

### CC-4 释放操作要能自己重试

- 反例：`completeRelease` 只调用一次，失败了就永远停在 `draining`。
- 正例：加一个每 2 秒运行一次的 sweeper。
- 例外：结果为 `unknown` 的会话不自动释放。这是有意保留的保护，见第 3 节。

### CC-5 并发判定的宽严跟着权限等级走

- 读命令可以和无关的受控写入并行。
- full_access 下，无法证明写入范围的命令不再被整个 workspace 的锁挡住，而是走 `optimistic:true` 的哈希保护路径，并在事件里记录 “command writes are not bounded”。
- 非 full_access 下，下面这些写命令仍然阻断：
  - unknown、lifecycle、shell-control-flow 类的写命令；
  - 涉及 package metadata、lockfile、依赖目录的命令。
- 出处：`docs/RESTRICTIONS_REVIEW.md` §1.3。

### CC-6 失败只隔离到最小的一片

- Swarm 中某个成员的状态变成 `unknown` 时，只锁住这个成员和它的 `physical_checkout_key`，其他健康的成员照常推进。
- 锁住的成员通过 `swarm.reconcile_unknown` 核对后释放。
- 出处：`docs/SWARM_COLLABORATION_DESIGN_20261201.md`。

### CC-7 破坏性清理要有护栏，也要有显式的逃生口

- `swarm_kill` 和 `swarm.shutdown` 默认带 `require_landed`。如果独立 worktree 里还有未合流的提交或脏文件，就拒绝执行并返回 `UNLANDED_WORKTREE_CHANGES`。
- 用户可以显式传 `keep_branch` 或 `force_discard` 来绕过。
- 护栏和逃生口必须同时存在。只有护栏而没有逃生口，就是过度防御。

### CC-8 辅助步骤失败只给 warning，不影响主流程

- worktree 创建中已经放宽的几项：
  - sparse 建树不再要求先 `workspaces.authorize_repo`。
  - 仓库本地的 Git filter 不再导致建树失败，改为给出 `warnings`。
  - `.worktreeinclude` 复制超过上限时只给 warning。
- 出处：`docs/CHECKOUT_LEASE_QUEUE_HANDOFF_20261124.md` §5.1。

### CC-9 只拦真正会污染结果的操作

- 设计稿（`docs/PROJECT_GIT_WORKTREE_BACKEND_SPEC_20261124.md`）规定：在子目录里调用 `git.commit` 时，如果发现 `subproject_prefix` 之外还有已暂存的路径，就拒绝并返回 `OUT_OF_SUBPROJECT_STAGED_FILES`，防止把别人暂存的文件一起提交。
- **现状（2026-12-13 检索）：这个错误码在 `packages/` 下还没有实现。** 属于欠防御，已列入第 5 节。
- 实现时，拒绝的理由应当是“提交内容会被污染”。不要把它扩大成“子目录外有任何变化就拒绝”。另外要在拒绝结果里附上越界路径的列表，让用户能自己去取消暂存。

### CC-10 同一个配置档案可以被多个会话同时使用

- 互相独立的会话共用同一份档案并发运行，已经放开。出处：`docs/RESTRICTIONS_REVIEW.md`。
- 例外：只有能力表里声明了 `requires_exclusive_home` 的 provider，才对同一个 home 做互斥。

## 3. 必须保留的防线

- **结果为 `unknown` 的会话不自动释放租约。** 文档明确写了“这个保护是故意的，不要去掉”。
- **`expected_hash` 和 `expected_revision` 的写前校验。** 这是主目录能并行的前提。
- **非 full_access 下未知写命令的阻断。** 包括 lockfile 和依赖目录相关的命令。
- **`require_landed`。** 另外，`OUT_OF_SUBPROJECT_STAGED_FILES` 实现以后也属于必须保留的防线。
- **执行排他锁或停止对方会话前先确认。**

## 4. 已修复案例

| 现象 | 原写法 | 修复 | 出处 |
|---|---|---|---|
| 只有两个对话，其中一个排队 284 秒 | full access 整轮持锁 | 主目录默认并行（CC-1） | `docs/CHECKOUT_LEASE_QUEUE_HANDOFF_20261124.md` |
| 界面只显示“等待资源” | 不说明在等谁 | `blocked_by` 加三个操作（CC-2） | 同上 §2.1 |
| 已经收尾的锁卡在 `draining` | 释放只调用一次；“安静”要求所有后台命令结束 | 加 sweeper；只看写操作（CC-3、CC-4） | 同上 §2.2、§5.1 |
| 一个运行中的命令让所有文件写入失败 | workspace 级别的锁 | 按权限分级（CC-5） | `docs/RESTRICTIONS_REVIEW.md` §1.3 |
| Git filter 或复制超限导致建树失败 | 硬拒绝 | 改为 warning（CC-8） | `docs/CHECKOUT_LEASE_QUEUE_HANDOFF_20261124.md` §5.1 |
| 同一档案不能同时开两个会话 | 档案级互斥 | 允许并发（CC-10） | `docs/RESTRICTIONS_REVIEW.md` |

## 5. 现存疑点和已知缺口

1. **（欠防御，不属于过度防御）** 重启后恢复的 durable turn 不带写锁，`restoreRecovered()` 没有调用方。出处：`docs/CHECKOUT_LEASE_QUEUE_HANDOFF_20261124.md` §3.4。修复时不要顺手把主目录的默认值改回排他锁。
2. **（欠防御）** 子目录提交护栏 `OUT_OF_SUBPROJECT_STAGED_FILES` 还没有实现，见 CC-9。
3. Swarm worker 的 `workspace_jailed` 是否偏紧。见 [04](04-permissions-tool-gates.md) 第 5 节第 3 条。

## 6. 测试要求

- 并行要测三种情况：
  - 两个对话同时在主目录写入不同文件，应当不排队。
  - 写入同一个文件时，应当由 `expected_hash` 报冲突。
  - exclusive 模式下应当排队，并且能看到 `blocked_by`。
- 释放要测两种情况：第一次释放失败后能自动恢复；有常驻后台命令时下一轮不会被挡住。
- 参考：`tests/checkout-lease-authority.test.ts`、`tests/checkout-lease-queue-visibility.test.ts`、`tests/host-command-concurrency.test.ts`、`tests/batch-b-checkout-isolation.test.ts`、`tests/batch-a-git-worktree.test.ts`、`tests/dsh-concurrent-conversations.test.ts`。

## 7. 评审自查（本模块特有）

- [ ] 这把锁在纯问答和模型思考的时候也持有吗？
- [ ] 同样的场景，原生客户端会加锁吗？
- [ ] 排队的人能看到在等谁、等了多久、可以做什么吗？
- [ ] 释放失败一次以后，还能自己恢复吗？
- [ ] 一个成员或一个命令出问题时，会不会拖住其他人？
- [ ] 破坏性护栏有没有配上显式的逃生参数？
