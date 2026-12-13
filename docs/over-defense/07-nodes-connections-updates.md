# 07 节点、连接、CNS 与应用更新

> 适用范围：节点登记与编辑、执行用户选择、SSH 与主机指纹、凭据保存与复用、连接生命周期、CNS 安装与清单、远端运行时部署、桌面启动、应用更新。主要文件：
> - `packages/coordinator/src/`：`nodes.ts`、`node-onboarding.ts`、`onboarding-*.ts`、`node-connections.ts`、`node-recovery.ts`、`node-share.ts`、`ssh-*.ts`、`connection-authentication.ts`、`cns-*.ts`、`remote-*.ts`、`runtime-bundle-*.ts`、`update-coordinator.ts`、`client-instance.ts`
> - `packages/connection-service`、`native/`（桌面外壳）
>
> 通用原则见 [README](README.md) 第 3 节。本模块最容易违反的是：
> - G2：靠单一安装标记或计数来做判断。
> - G9：保护手段导致无限等待或整条连接断开。
> - G11：同一条规则在部署、校验、发布三处各写一份。

## 1. 本模块的判据

**节点身份**由以下字段共同决定：主机、端口、SSH 登录账号、执行用户、已确认的主机指纹、私钥引用。

以下字段变化时，可以要求确认，并撤销历史会话的授权：
- 主机、端口
- SSH 账号、执行用户
- 指纹

以下字段变化时，不影响运行环境的绑定，也不撤销授权：
- 节点名称
- 认证方式
- 节点 ID（本来就不变）

出处：`docs/NODE_EDIT.md`。

## 2. 规则

### ND-1 登录身份和执行身份分开处理
- 登录之后再让用户选择执行用户。普通账户放在前面展示，系统账户可以展开查看。
- 不要因为 UID 低或属于 sudo 组就把账户隐藏。
- 用户选择 root 时，只提示“Claude 的 bypass 模式在 root 下有限制”这一条，不要把它扩大成对整个节点的禁令。
- 出处：`docs/NODE_EXECUTION_USER_SELECTION_20261113.md`。

### ND-2 识别现有安装时，兼容所有历史布局；“没识别出来”和“不是 Crossnode”是两回事
- 反例：旧的检查只认顶层安装标记和 `crossnode-mcp.mjs`，漏掉了 `runtime-bundles/<摘要>/` 这种布局。结果美9区的旧目录被显示成“不是 Crossnode”，用户被引导去重装。
- 正例：检测到已有 CNS 时生成 `update_runtime`，复用原路径，不重装 Node。
- 结果没识别出来时，提示用户“未识别”，并给出两个选项：采用现有安装，或换一个目录。不要直接下结论。

### ND-3 同一份凭据只存一次，按完整的身份元组复用
- 反例：节点已经保存了密码，桥接通道仍要求再输一次，重启后一直停在“等待认证”。另外还有独立的“授权”标签页，要求用户自己管理内部 grant。
- 正例：
  - 按 host、port、登录用户、已确认指纹、执行用户、私钥引用精确匹配。匹配上以后，在本机解密，经 IPC 交给连接服务。
  - 内部授权在后台自动签发、续期和收回。前端只保留一个按需展开的只读诊断。
- 出处：`docs/CONNECTION_AUTH_REUSE_20261026.md`、`docs/EXECUTION_CREDENTIAL_DIAGNOSTICS_20261113.md`。

### ND-4 默认的生命周期要符合用户的预期
- 用户没有选“限时”，就不要默认限时。
- 新登记的连接默认 `lifetime: application`，跟随桌面应用的生命周期：
  - 桌面端每 5 秒续一次 30 秒的存活租约，应用异常退出后约 30 秒停止。
  - 用户看到的 `effective_expires_at` 为 `null`。
- 旧记录没有 `lifetime` 字段时仍按 `timed` 解释，不批量转换（对应 G12）。
- 节点是否已连接，由统一的生命周期入口给出。前端不要自己拼出一个可能自相矛盾的状态。
- 出处：`docs/CONNECTION_LIFETIME_20261025.md`、`docs/NODE_CHANNEL_LIFECYCLE_20261026.md`。

### ND-5 判断是否卡死，看真实进度，不看计数
- 正例：`ssh-health.ts` 只把已认证的确认帧（`REQUEST_SUCCESS`、`CHANNEL_WINDOW_ADJUST` 等）算作进度，连续 90 秒没有进度才断开。
- 这样可以同时避免两种误判：
  - 慢速上传仍在收到窗口确认时，不会因为 ping 计数被断开。
  - 只有下行心跳时，也不会无限期地托住一个已经卡死的上传。

### ND-6 同一条规则只在一处定义
- 反例：部署模块会生成 `<root>/runtime-bundles/<version>-repair-<UUID>` 目录，但清单 schema 只接受根目录或精确的标准目录。结果组件修好了，清单发布却被拒，CNS 始终进不了 ready。出处：`docs/CNS_DESIGN_REVIEW_20261123.md` R1。
- 正例：schema 改为调用共享的 `isValidCnsBundleDirectory`。
- 待收口的地方见第 5 节第 1 条。

### ND-7 只有影响运行身份的编辑才需要确认；保存冲突时保留草稿
- 改主机、端口、SSH 账号、执行用户或指纹时，弹窗展示新旧值，要求确认，并撤销历史会话的授权。
- 只改名称或认证方式时，直接保存。
- 保存时带 `expected_revision`。发生冲突时保留用户的草稿，不要丢弃。

### ND-8 更新前的忙碌检查只列清单，不替用户停掉正在进行的工作
- 更新前要检查这些对象是否空闲：会话、队列、目标、命令、终端、浏览器预览、项目服务、连接服务。
- 只要有一项忙，就立即释放更新闸，并列出忙的原因，让用户通过正常入口去完成或停止这些工作。
- 更新器不暂停目标，也不杀 Agent。
- 预备租约 120 秒后自动取消。
- 出处：`docs/APP_UPDATES.md`。

### ND-9 启动卡顿先测量再优化，不靠删除校验来提速
- 处理窗口出现前的同步子进程、全局统计、遗留标记等待等问题时，先测中位数和 P95，再决定并行化、延后执行还是加缓存。
- 保留这些校验：规范化、摘要、已有客户端 ID 的校验。Windows 应用独占锁返回 BUSY 时只退避 1.8 秒；如果一直被占用，仍然报冲突。
- 长对话的预载超过预算时，按预算保留最新的几轮。不要整页丢弃后再让前端重新取。
- 出处：`docs/DESKTOP_STARTUP_REVIEW_20261212.md`。

### ND-10 并发上限可以有，但要限制的是“同时进行中的数量”，并且要说明原因
- 登记流程同时最多 2 个，指纹探测同时最多 4 个，超出时返回 `BUSY`。这是合理的。
- 指纹探测记录 10 分钟后过期。
- 不要设“累计次数”类的上限。参见 [02](02-runtime-lifecycle.md) 的 LC-6。

## 3. 必须保留的防线

- **主机指纹**
  - 探测时使用 `authHandler: () => false`：不发送密码，也不写 known_hosts。
  - 首次连接时要求确认指纹。指纹变化时要求显式确认。指纹被标为 `@revoked` 时直接拒绝。
- **不自动重试的情况**：密码被 SSH 拒绝、指纹变化、手动停止、授权被撤销、身份错误。
- **凭据的去向**：凭据不回传前端，不在用户之间复制。用户选择“忘记凭据”时，要提示影响范围。
- **创建执行用户**：必须经用户确认后才创建。已有同名账户时，不覆盖，也不擅自采用。
- **CNS 清单校验**：
  - 版本必须是 64 位十六进制。
  - repair 后缀的格式要严格。
  - 路径必须位于 `runtime-bundles/<version>` 之下。
  - 还要校验组件哈希、执行身份和租约。
- **更新时的数据版本**：数据 schema 未知或比当前版本更新时，在打开 Host 之前就报错失败。不自动回滚数据库。
- **节点分享**：覆盖更新时如果会改变服务器身份，必须勾选确认。导入分享包时，必须勾选“信任来源”。见 [09](09-workbench-ui.md) 的 UI-4。

## 4. 已修复案例

| 现象 | 原写法 | 修复 | 出处 |
|---|---|---|---|
| 节点内存只差 81 MiB，进程一直被拒绝 | 内存门槛配合无限重试 | 整套删除。见 [02](02-runtime-lifecycle.md) LC-9 | `docs/CNS_MEMORY_OPTIMIZATION_REMOVAL_20261113.md` |
| DSH 在已确认的主机密钥轮换后仍拒绝续接 | 读取路由证据后遗漏了轮换检查 | 两次检查共用节点绑定逻辑，读取证据后重新核实已确认的修订链。未确认轮换、目标或连接变化仍拒绝 | 2026-12-13，`tests/host-key-rotation-continuity.test.ts` |
| 组件修好后清单仍被拒，CNS 进不了 ready | schema 不认 repair 目录 | 改用共享校验函数（ND-6） | `docs/CNS_DESIGN_REVIEW_20261123.md` R1 |
| 重启后连接一直停在“等待认证” | 每个通道各自向用户索要凭据 | 按身份元组复用凭据（ND-3） | `docs/CONNECTION_AUTH_REUSE_20261026.md` |
| 用户要自己管理内部 grant | 独立的“授权”标签页和续期配置 | 后台自动管理，前端只留只读诊断（ND-3） | `docs/EXECUTION_CREDENTIAL_DIAGNOSTICS_20261113.md` |
| 连接到期后桥接断开 | 默认限时 | 默认跟随应用生命周期（ND-4） | `docs/CONNECTION_LIFETIME_20261025.md` |
| 节点页和连接页对“是否已连接”各说各的 | 前端自行拼接状态 | 统一的生命周期入口（ND-4） | `docs/NODE_CHANNEL_LIFECYCLE_20261026.md` |
| 用 root 登录就直接以 root 执行；旧目录被判为“不是 Crossnode” | 登录身份等同于执行身份；只认单一标记 | ND-1、ND-2 | `docs/NODE_EXECUTION_USER_SELECTION_20261113.md` |
| 共享控制连接累计处理 65536 个请求后断开 | 对累计数设上限 | 见 [02](02-runtime-lifecycle.md) LC-6 | `docs/CNS_DESIGN_REVIEW_20261123.md` R2 |
| 桌面启动慢、输入框可用得晚 | 窗口出现前同步执行子进程、等待全局统计和关闭标记 | 先测量，再并行化或延后（ND-9） | `docs/DESKTOP_STARTUP_REVIEW_20261212.md` |

## 5. 现存疑点和待决策

1. **repair 目录规则仍有重复定义。** Windows 和 Linux 两个发布程序是内联脚本，各自写了一份相同的 `repairSuffix` 正则。以后可能再次和 schema 不一致。建议改为从共享模块注入同一份规则。目前也没有核对“repair 目录写入清单后能被重新发现”的完整测试。
2. **root 是否允许作为执行用户，两处口径不一致。** `node-onboarding.ts` 里 `EXECUTION_USER_UNSAFE` 的文案要求“非 root、有自己的 /home、不属于 root/sudo/wheel/admin 组”，但 `docs/NODE_EXECUTION_USER_SELECTION_20261113.md` 说可以选 root 作为执行账户。可能是两条不同路径各自的规则（新建用户和选择已有用户），需要核实。（状态：未核实）

## 6. 测试要求

- **编辑节点**：只改名称时不撤销授权，改主机时要求确认并撤销授权。参考 `tests/node-edit.test.ts`。
- **凭据复用**：身份元组中任一字段不同，都不应复用。参考 `tests/connection-authentication.test.ts`、`tests/node-credentials.test.ts`。
- **生命周期**：旧记录缺少字段时仍按原语义解释。参考 `tests/connection-application.test.ts`、`tests/connection-metadata-compat.test.ts`。
- **指纹**：变化时要求确认，轮换后旧会话仍可继续。参考 `tests/node-host-key-recovery.test.ts`、`tests/host-key-rotation-continuity.test.ts`。
- **CNS 清单**：标准目录和 repair 目录都能通过，格式不对的后缀仍被拒绝。参考 `tests/cns-installation-manifest.test.ts`。

## 7. 评审自查（本模块特有）

- [ ] 这次改动的字段属于节点身份，还是只是展示和偏好？
- [ ] 旧版本留下的安装布局、连接记录、清单，还能识别吗？
- [ ] 等待和重试有没有总上限？判断依据是真实进度吗？
- [ ] 同一条路径或后缀规则，是不是在别处还有一份？
- [ ] 忙碌、排队、拒绝的时候，有没有告诉用户原因和下一步该做什么？
