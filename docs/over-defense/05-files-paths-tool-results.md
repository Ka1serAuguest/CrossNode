# 05 文件、路径与工具结果

> 适用范围：
> - 项目文件工具：`files_read`、`files_list`、`files_search`、`changes_apply`、`changes_preview`。
> - 命令工具：`commands_exec` 的参数与可执行文件解析。
> - 敏感路径规则、容量上限。
> - 工具结果的 `isError` 与截断。
> - MCP 工具发现。
>
> 主要文件：
> - `packages/p0-host/src/files.ts`
> - `packages/mcp-bridge/src/`，尤其是 `content.ts`
> - `packages/coordinator/src/` 下的 `file-preview-read.ts`、`project-file-preview.ts`
>
> 通用原则见 [README](README.md) 第 3 节。本模块最容易违反的是：
> - G2：按“名字像不像”判断敏感，而不是看它实际是不是存放凭据的文件。
> - G6：容量超限时只报一句拒绝，不给出路。

## 1. 本模块的判据

| 问题 | 正确依据 | 错误依据 |
|---|---|---|
| 是否敏感 | 对单个路径段做全锚定匹配（`^...$`），并按段的位置（叶子还是中间目录）、扩展名和项目声明区分 | 文件名里包含 `credentials`、`secret`、`key` 这类子串；在文件内容里扫关键词 |
| 本次操作是否失败 | 这次读取、执行、写入本身有没有出错 | 被读取的那个对象的状态是不是“失败” |
| 是否超限 | 容量。这属于资源问题 | 权限。不要把容量超限报成 `SCOPE_DENIED` |

## 2. 规则

### FS-1 敏感规则只拦真正存放凭据的文件，不拦“名字看起来像”的文件

以下是 `files.ts` 的现状，可以作为正例。

- `forbidden` 正则对每个路径段做全锚定匹配，覆盖以下名字：
  - `.env*`
  - `.git`
  - `.ssh`、`.aws`、`.azure`、`.gnupg`、`.kube`、`.crossnode`
  - `id_rsa`、`id_ed25519`
  - `credentials(.*)`
- 以下情况只在该段是**叶子**（路径最后一段）时放行：
  - 带源码扩展名的 `credentials.ts`、`credentials.test.py` 等文件，由 `credentialSource` 判定。
  - `.env.example`、`.env.sample`、`.env.template` 等模板文件，由 `safeEnvTemplate` 判定。
  - 项目显式声明允许的 `.env*`，由 `allowProjectEnvFiles` 判定。
- `.git/HEAD`、`packed-refs`、`refs/**`、`info/exclude` 等安全元数据走白名单。
- `.git/config`、`.git/hooks`、`.git/objects` 仍然禁止访问。

要新增敏感名时，先回答两个问题：
1. 是否存在同名的普通源码或模板文件？
2. 是否需要叶子例外，或者需要项目级的声明开关？

### FS-2 容量上限不是权限边界，超限时必须给出路

- 当前代码里的上限（2026-12-13 读自 `files.ts`）：
  - 单文件 2 MiB
  - 批量读取最多 30 个文件
  - 搜索最多扫描 10000 个文件、共 64 MiB
- `docs/RESTRICTIONS_REVIEW.md` 里的数字是旧值，以代码为准。
- 超限时，报错里要写明可用的替代方式：按行范围续读（`start_offset` 加 `expected_hash`）、用分页游标、用 artifact、用命令工具。
- 不要用 `SCOPE_DENIED` 或“不允许”之类的措辞。

### FS-3 新建操作自动补齐前置条件；失败时只清理自己创建的东西

- 用 `changes_apply` 以 `expected_hash:null` 新建文件时，逐级创建缺失的普通父目录。
- `changes_preview` 允许目录不存在，但不会创建目录。
- 以下检查保持不变：路径规范化、敏感目录、越界、链接。
- 写入失败时，只逆序移除同时满足以下三点的目录，不做递归清理：
  1. 是本次创建的；
  2. 身份没有变；
  3. 仍然是空目录。
- 出处：`docs/PARENT_DIRECTORIES_AND_PATH_20261110.md`。

### FS-4 输入格式正常但实现处理不了时，按用户的意图处理，不要直接拒绝

例子：`commands_exec` 传入裸程序名 `node`。

- 在实际执行命令的 Host 上，用 PATH 和 PATHEXT 解析这个名字。
- 相对路径的 PATH 项、空项、隐式当前目录都不参与解析。
- 首次解析出的绝对路径会冻结进快照。之后即使 PATH 变了，也不会改去运行别的程序。
- `.cmd`、`.bat`、`.ps1` 不会自动交给 shell 执行，但报错信息要告诉用户该如何显式传入 shell。
- 出处同 FS-3。

### FS-5 “读到了一个失败的结果”不等于“这次读取失败”

- `commands_output`、`commands_status`、`operations_get` 读取的目标操作如果处于失败、未知、部分完成或被拒绝状态，这些状态应当**作为数据**完整返回。此时不设 `isError:true`。
- 只有下列情况才走失败路径：读取本身出了异常、权限被拒、本次执行失败。
- 为什么要这样处理：原生 CLI 遇到 `isError` 会把文本从中间截断（前后各保留 5000 字符），并丢掉 `structuredContent`，导致 JSON 无法解析。前端也会把两次成功的日志读取各自计为一次失败。
- 出处：`docs/TOOL_RESULT_ERRORS_20261110.md`。

### FS-6 结构化结果不按字符串截断

- 日志、游标和结构化结果需要控制大小时，用分页或游标，不要对序列化以后的文本直接切一刀。
- 前端优先读取 `structuredContent`。
- 并发请求无法确定对应关系时，不要猜测哪个结果属于哪个请求。

### FS-7 批量操作里单项的限制只作用于那一项

- 普通的行范围参数可以同时应用到多个路径。
- 带 `start_offset` 或 `expected_hash` 的续读仍限单个文件。报错时要提示“请分别调用”，不要让整个批量请求失败。
- 批量读取时可以传 `continue_on_error`，让单个文件失败只体现在这一项的结果里。

### FS-8 列表和发现类接口超量时，用分页、截断或只列出有权限的部分，不要整体拒绝

- 反例：未授权的工具也被计入总数，总数超过 200 后 MCP 发现整体拒绝。已修复，出处 `docs/RESTRICTIONS_REVIEW.md`。
- Antigravity 的工具列表超出预算时，只省略超长的 `ext_*` 别名，并保护内置工具不被挤出。参考提交 `0fd82ce` 和 `df8f2da`。

### FS-9 不要把一种错误伪装成另一种

- 文件权限或 I/O 错误不能报成“文件不存在”。已修复，出处 `docs/RESTRICTIONS_REVIEW.md`。
- 敏感路径的拒绝要单独给出措辞，不要和“路径格式不合法”混在一起。

## 3. 必须保留的防线

- **凭据存储。** FS-1 列出的 `forbidden` 名单、私钥扩展名、浏览器凭据库（`externalBrowserSecret`），以及 `.git/config`、`.git/hooks`、`.git/objects`。
- **路径安全。**
  - 工作区工具拒绝绝对路径和控制字符。
  - 拒绝 `.` 和 `..` 段、以点或空格结尾的段，以及 Windows 保留名（`CON`、`NUL`、`COM1` 等）。
  - 路径层级上限为 50。
  - 检查链接是否越界。
- **写入时的乐观并发校验。** 即 `expected_hash`。并发写入依赖它来发现冲突。
- **工作区外的写入。** 在 ask 和 auto 模式下，需要所有者单次批准。
- **真正的读取异常、权限拒绝和执行失败。** 这些仍然走 `isError` 失败路径。

## 4. 已修复案例

| 现象 | 原写法 | 修复 | 出处 |
|---|---|---|---|
| `credentials.ts` 这类源码文件无法读取 | `credentials(.*)` 一律禁止 | 放行叶子位置上带源码扩展名的文件（FS-1） | `docs/RESTRICTIONS_REVIEW.md` |
| 写入 `_ref/preview/preview.ts` 时因父目录不存在而失败 | 不创建父目录 | 逐级创建（FS-3） | `docs/PARENT_DIRECTORIES_AND_PATH_20261110.md` |
| 传入 `node` 被拒绝 | 只接受绝对路径 | 在实际执行的 Host 上解析并冻结（FS-4） | 同上 |
| 读取一个失败命令的日志，结果被当成本次读取失败，且 JSON 被截断 | 被读对象失败就设 `isError` | 将状态作为数据返回（FS-5、FS-6） | `docs/TOOL_RESULT_ERRORS_20261110.md` |
| 多路径批量按行范围读取被拒绝 | 范围读取只允许单文件 | 只有续读类操作限单文件（FS-7） | 同上 |
| 工具总数超过 200 后 MCP 发现整体拒绝 | 未授权的工具也计入总数 | 不再整体拒绝（FS-8） | `docs/RESTRICTIONS_REVIEW.md` |
| 权限或 I/O 错误显示为“文件不存在” | 错误被归并 | 分开报告（FS-9） | 同上 |
| 轻量 Skill 超过 256 项或绑定超过 1000 条时会话失败 | 在请求、依赖解析和快照中重复按数量拒绝 | 移除计数上限，保留字节预算、固定版本、逐次授权与撤权检查，目录按页读取（FS-8） | `tests/extension-snapshot-storage.test.ts` |

## 5. 现存疑点和待决策

1. **私钥扩展名规则没有叶子限定，也没有例外。**
   - 现状（2026-12-13 读代码确认）：`isSensitiveSegment` 的第一行是 `/\.(pem|key|pfx|p12)$/i`，作用于路径中的任意一段，包括中间目录。它不受 `credentialSource` 或项目声明的影响。
   - 可能误伤的情况：名为 `*.key` 的目录；非密钥用途的 `.key` 文件，例如某些 i18n 键文件或 Keynote 文档。
   - 目前没有用户反馈。优先级低，等有真实反馈后再处理。
   - 若要修改，只放宽“中间目录”这一种情况，或者增加项目级声明。不要整体移除这条规则。
2. **`mcp-bridge/src/content.ts` 里识别图片载荷的正则。**
   - 它会在工具结果文本里寻找 `image_base64`、`mimeType`、`"type":"image"` 等键名。
   - 普通 JSON 碰巧包含这些键时会发生什么，还没有核实。需要确认命中后只是改用图片渲染，还是会丢弃或拒绝内容。（状态：未核实）

## 6. 测试要求

- 敏感规则要成对测试。
  - 应放行的情况：`credentials.ts`、`.env.example`、声明允许后的 `.env`、`.git/HEAD`。
  - 应拦截的情况：`credentials`、`credentials.json`、`.env`、`.ssh/id_rsa`、`.git/config`、`server.pem`。
  - 参考：`tests/host-restriction-regressions.test.ts`、`tests/file-tools-p0-p1.test.ts`。
- 前置条件自动补齐时，要测失败后的清理：只删除本次创建的空目录。参考：`tests/files-create-parents.test.ts`、`tests/node-command-path.test.ts`。
- 工具结果要测“读取一个失败的操作”：返回的 `isError` 应为 false，且 `structuredContent` 完整。参考：`tests/files-read-batch-range.test.ts`、`tests/command-status-bridge-wait.test.ts`。

## 7. 评审自查（本模块特有）

- [ ] 新增的敏感名，是否可能与普通源码或模板文件重名？
- [ ] 这个拒绝属于权限问题，还是容量问题？措辞和错误码有没有用对？
- [ ] 超限时有没有告诉调用方如何分页、续读，或改用别的工具？
- [ ] `isError` 反映的是“这次调用失败”，还是“被读取的对象失败”？
- [ ] 有没有对结构化结果做字符串截断？
