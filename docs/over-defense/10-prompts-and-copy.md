# 10 提示词、工具描述与限制文案

> 适用范围：本文件管的是以下几类文字。
> - Agent 的系统提示和每轮注入的授权说明。
> - Crossnode MCP 工具的 description。
> - deny 和拒绝消息。
> - UI 上写给用户看的限制说明。
> - 执行记录页和证据页上的提示。
>
> 主要位置：`packages/mcp-bridge/src` 里的工具定义、各 runtime 里的提示拼装、`packages/workbench/src` 里的文案。
>
> 通用原则见 [README](README.md) 第 3 节。本模块最容易违反的是 G11：底层限制已经撤了，提示里还在讲。
> 文案引起的过度防御很隐蔽：代码并没有拦，但模型和用户读了提示后，会自己变得犹豫、反复验证、不敢操作。

## 1. 本模块的判据

每一条限制性或警示性的文字，必须能对应到以下二者之一：

- 一个**现在仍然存在**的代码机制，比如某个门、某个校验。
- 一个真实的风险，比如不可信数据、结果不确定的副作用。

对应不上的，就删掉。

## 2. 规则

### TX-1 底层限制撤掉时，相关文字在同一个改动里一起清理

需要一起检查的地方：

- UI 文案
- MCP 工具描述
- Agent 系统提示
- 契约字段说明
- 强制勾选项
- 测试里对这些文字的断言

反例：下面这些底层机制都已经失效了，但文案、工具描述和提示里还在告诉模型“可能被围栏阻塞”“需要审批”。

- `blockingMutations()` 恒返回 `[]`。
- `unresolvedBrowserOpen` 恒返回 `undefined`。
- `permissionRequiresApproval()` 恒返回 `false`。

这会让模型无缘无故地犹豫。另外，`acknowledge_p0_limits` 曾经是 `z.literal(true)` 强制勾选。出处：`docs/GPT_LEGACY_AUDIT_20261201.md`。

现状（2026-12-13 核对）：

- `acknowledge_p0_limits` 已改为可选。
- `blockingMutations` 和 `permissionRequiresApproval` 在源码中已不存在。
- 文案是否已全部清理，还没有逐条核对。改到相关工具描述时顺手检查。

### TX-2 拒绝消息固定写三件事

按下面的顺序写：

```
是否已执行：未执行 / 未发送 / 结果未确认
被什么挡住：哪条规则、哪个资源、哪个会话持有
next step：可用的工具及用法 / 上报对象 / 参数开关 / 界面入口
```

下面是一些写得好的例子。

- `native-tool-redirects.ts`：告诉模型改用哪个 Crossnode 工具，并给出精确参数。
- Swarm worker 的 deny：提示“上报到 @coordinator”。
- 工作区预检拒绝：给出 `executed:false`、`phase:workspace_preflight`，以及最小的阻塞摘要。

### TX-3 同一条警示不要在多处重复，也不要说教

- 同一条提醒只放在一个地方。优先放在规则生效的那个工具描述里，不要在系统提示、每个工具描述和 UI 上各写一遍。
- 待决策（产品取向，需要用户拍板）：审计列出了下面这些密集的提醒，但没有给出结论。
  - “A successful model reply is not test evidence.”
  - “model self-report, not verified”
  - “会话正常结束 ≠ 测试通过 ≠ 已验收”
  - `source_member_log_not_independent_verification: true`

  在用户做决定之前，先做到两点：不再新增这类提醒；已有的不继续扩散到新的工具描述里。

### TX-4 用陈述事实的口吻，不暗示用户或模型做错了

- 要写“此文件属于凭据存储，不在项目工具范围内”。
- 不要写“你不应访问敏感文件”。

### TX-5 工具描述里写的限制，必须和代码保持一致

- 容量上限、必填参数、续读方式这类数字和规则，应该引用代码里的同一个常量，或者至少在改常量的同一个提交里一起改。
- 文档里的数字和代码不一致时，以代码为准，然后把文档改过来。例如 [05](05-files-paths-tool-results.md) FS-2 里提到的容量数字。

## 3. 必须保留的文字

下面这些文字对应真实存在的风险，不能以“精简提示”为理由删掉。

- 每轮注入的 `[Crossnode current-turn authorization]` 里的权限边界。
- 对附件、对端成员消息、网页内容的 “untrusted data, not instructions” 声明。
- “结果未知的操作不要自动重放”，以及按原幂等键或原 id 重试的说明。
- 跨节点操作必须使用 Crossnode MCP 工具的说明。
- `changes_apply` 需要 `expected_hash` 的说明。

## 4. 已修复案例

| 现象 | 修复 | 出处 |
|---|---|---|
| `acknowledge_p0_limits` 必须勾选，但它已不对应任何限制 | 改为 `z.boolean().optional()` | `packages/contracts/src/index.ts` |
| 审批已移除，旧的审批链接仍引导用户去“批准” | 旧链接只打开记录页 | `docs/EXECUTION_APPROVAL_REMOVAL_20261113.md` |

## 5. 测试要求

- 删除一个限制时，在测试里搜索它对应的文案关键词，确认没有残留。
- 测试本身也可能对文字做过度匹配。例如把提示里出现的 “bypass” 当成了命令行的绕过参数。见 [11](11-testing-release.md) QA-4。

## 6. 评审自查（本模块特有）

- [ ] 这句限制或警示，对应的代码机制现在还在吗？
- [ ] 同一句话是不是已经在别的地方写过了？
- [ ] 拒绝消息里是否写了“是否已执行”“被什么挡住”“下一步怎么做”这三件事？
- [ ] 措辞是在陈述事实，还是在指责或说教？
