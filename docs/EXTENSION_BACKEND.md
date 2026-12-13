# Skills / MCP 后端接入契约

更新：2026-11-03。本文描述已经落地的接口、权限及状态语义，不规定前端视觉、布局或交互风格。

## 1. 职责与本版边界

- 模型账号登录、模型 API 地址和模型密钥仍由 Agent 原生运行环境维护。扩展库不是模型账号管理器。
- 工作台统一登记 Skill 包和 MCP 服务，按全局、Agent 档案、项目、单次会话分配，并为每个会话冻结有效配置。
- 分配作用于 `sessions.create` 创建并绑定项目授权的工作台会话。历史手工 MCP 桥接、任意已运行的 CLI 或 TUI 不会自动继承扩展；本功能不接管既有进程。
- 本版 MCP **连接器仅支持 `node_id: "local"`**。运行在美国服务器等远端节点的 Agent，仍可通过 Crossnode 调用本机连接器；这不等于已经实现远端 MCP 进程托管。
- STDIO 服务在连接器节点启动进程。HTTP 服务的实际执行地点由服务提供方决定；`connector_node_id: "local"` 不代表 HTTP 工具在本机执行。即使 URL 是 loopback，也不能据此证明服务后端的执行地点。
- Skill 加载方式是 `crossnode_versioned_resources`：Agent 从工具读取版本固定的完整资源，不安装到原生 CLI 全局目录。**原生 Skill / 插件安装器未实现。**
- 本机托管安装器已支持 Skillry 技能页／install.md／`skillry:slug`、公开 GitHub 技能文件夹、SKILL.md 直链及 ZIP。下载、Skillry 设备登录、登记与分配由本机协调器完成，不依赖远端 Agent 的 Node、npx 或浏览器。
- Skill 中的脚本只是资源，不自动执行，不自动签发命令权限，也不自动在另一台机器安装依赖。
- `trust: "owner_trusted"` 是所有者对 MCP 服务的信任声明，**不是 OS 沙箱**。STDIO 进程拥有运行它的 OS 用户权限；进程树生命周期控制不等于文件系统或网络隔离。
- 扩展页提供“从链接安装”与安装进度。页面交互、真实网络下载和真实模型使用扩展的验收应分别验证，不能仅凭登记成功或构建成功宣称完成。

### 从链接安装（2026-11-03）

Owner API：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `skills.install` | `{source, scope?:{type:"global"}\|{type:"project"\|"agent",target_id}}` | 后台安装任务；无 scope 仅入库 |
| `skills.install_status` | `{install_id}` | 当前任务状态 |
| `skills.installs` | `{}` | 最近 100 个任务 |
| `skills.install_cancel` | `{install_id}` | 取消待完成任务，不卸载已有技能 |
| `skills.open_login` | `{install_id}` | 用户点击后在本机系统浏览器打开当前 Skillry 授权链接 |

状态为 `downloading`、`authentication_required`、`installed`、`failed`、`cancelled`。安装请求使用管理 API 的请求幂等记录；下载回执不代表安装完成。登录完成后自动继续，不购买技能，也不执行包内脚本。账号 token/device_code 仅存协调器内存；授权 URL 和用户码不进入安装数据库。重启会把未完成任务标记为中断，用户可重新安装；不会静默续跑或复用旧授权。

Agent 工具为 `skills_install`、`skills_install_status`、`skills_install_cancel`。安装与取消要求 execute 权限，复用当前审批规则与幂等键；只读／规划模式仅能查状态。安装默认分配给当前项目，源文件保存于 Crossnode 的版本化扩展库。Host 操作回执的 `data.result.id` 是安装任务 ID，外层 `data.id` 是操作 ID。

当前聊天明确启动的安装会产生独立的固定版本读取记录，`extensions_list` 和 `skills_read` 可立即读取；原会话快照不被改写。正常结束的一轮可以等待用户登录，同一聊天后续轮次可查询、取消和读取完成结果。其他聊天不能读取安装任务回执；它们在新会话中按项目分配规则获得技能。取消、明确撤权、禁用和拒绝规则仍阻止安装或读取。下一轮续接只容许本聊天明确安装的同版本技能增量，其他扩展或 MCP 配置变化仍按原规则处理。

GitHub 下载固定到提交并包含整个所选文件夹；普通 SKILL.md 直链只包含单文件，会返回相邻资源未导入的提示。ZIP 路径、大小、重复项与校验和会验证。沿用每包 1 MiB、每文件 256 KiB、128 文件限制，超限明确失败，不静默删文件。已有同 ID 的不同内容不会被安装器覆盖。托管导入不代表原生插件、hooks、外部 MCP 或脚本运行依赖已经安装，Agent 仍需按项目执行节点检查和使用。

## 2. 管理入口与真源

沿用 Owner 管理 API：`POST /api/v1/rpc`、同源 HttpOnly Cookie、`X-Crossnode-Control: 1`。优先使用 `packages/client/src/index.ts` 的 `CrossnodeClient.call`，不从前端读取 SQLite、SSH 凭据、Agent capability 或环境变量值。

参数真源：

- `packages/extensions/src/contracts.ts`：扩展与绑定的 13 个接口。
- `packages/coordinator/src/contracts.ts`：额外的 `extensions.probe`，以及会话、审批、对账接口。
- `packages/coordinator/src/extensions.ts`：探测前置检查、摘要、会话资源加载与调用策略。
- `packages/coordinator/src/sessions.ts`：会话选择、预览哈希、恢复限制。
- `/api/v1/schema`：当前运行服务生成的参数契约。静态导出须与当前构建版本一致。

请求封套示例：

```json
{
  "api_version": "1",
  "request_id": "req_extensions_list_1",
  "method": "extensions.list",
  "params": { "include_archived": false }
}
```

成功响应为 `{api_version, request_id, ok:true, data}`；错误响应为 `{api_version, request_id, ok:false, error:{code,message}}`。SDK 直接返回 `data`，失败抛出 `CrossnodeApiError`。

扩展和绑定的 ID 均使用 ASCII 字母、数字、下划线、连字符，长度 1–100。扩展 ID 在 Skill 和 MCP 之间共用一个命名空间；引用只保存 ID，不另传 kind。

## 3. 14 个 Owner 接口

| 方法                         | 参数                                              | 返回 / 作用                                                     |
| ---------------------------- | ------------------------------------------------- | --------------------------------------------------------------- |
| `extensions.create`          | 完整 Skill 或 MCP definition                      | 新建 `ExtensionRecord`，revision 为 1                           |
| `extensions.get`             | `{id}`                                            | 完整记录，包含资源内容                                          |
| `extensions.list`            | `{kind?:"skill"\|"mcp", include_archived?:false}` | 记录数组；默认不含归档项                                        |
| `extensions.update`          | `{id, expected_revision, definition}`             | 全量替换定义，不是 PATCH；ID 和 kind 不可变                     |
| `extensions.archive`         | `{id, expected_revision}`                         | 归档且保留身份与历史，不可复用该 ID                             |
| `extensions.history`         | `{id, limit?:20}`                                 | 新版本在前；limit 为 1–1000                                     |
| `extensions.preview`         | 见第 7 节                                         | 有效快照或阻断原因；不调用模型或 MCP 业务工具                   |
| `extensions.probe`           | `{id}`                                            | 主动启动/连接指定 MCP、完成握手和工具发现；不调用模型或业务工具 |
| `extension_bindings.create`  | 完整 binding                                      | 新建分配规则                                                    |
| `extension_bindings.get`     | `{id}`                                            | 完整分配规则记录                                                |
| `extension_bindings.list`    | `{include_archived?:false}`                       | 分配规则数组                                                    |
| `extension_bindings.update`  | `{id, expected_revision, binding}`                | 全量替换规则，保留历史                                          |
| `extension_bindings.archive` | `{id, expected_revision}`                         | 归档规则并撤销旧规则相关授权                                    |
| `extension_bindings.history` | `{id, limit?:20}`                                 | 分配规则版本历史                                                |

`extensions.probe` 是用户明确触发的主动操作：STDIO 模式会启动用户登记的程序，HTTP 模式会连接服务。不要把它当成普通列表读取，在渲染或轮询时反复自动调用。

同一扩展同时只能有一个 probe，重复并发返回 `BUSY`。探测失败或最新探测缺少允许的工具，会使旧的就绪缓存失效。工具发现目录最多 2 MiB，并随会话固定；同一定义的重新探测不会改变旧会话。启动前的 `effective_hash` 同时覆盖扩展/绑定快照与工具发现目录，调用前还会核对实际服务的输入/输出 Schema；漂移返回 `MCP_CATALOG_CHANGED`，该次工具未提交。

### 记录结构

扩展和绑定使用相同的版本包装；`definition` 分别为扩展定义和绑定定义：

```ts
{
  definition,
  definition_hash: "sha256:...",
  revision: 1,
  revocation_epoch: 0,
  created_at: "2026-10-24T00:00:00.000Z",
  updated_at: "2026-10-24T00:00:00.000Z",
  archived_at: null
}
```

`revision` 是记录版本；`metadata.version` 是作者给 Skill 的版本标签，两者不是同一个字段。`definition_hash` 校验规范化后的完整定义，不是某个单独资源的文件哈希。

## 4. Skill 完整包

```json
{
  "id": "project-review",
  "kind": "skill",
  "enabled": true,
  "metadata": {
    "name": "项目审查",
    "description": "按项目规则完成代码与测试证据审查。",
    "version": "1.0.0",
    "providers": ["claude", "codex", "dsh"],
    "required_mcp_ids": []
  },
  "files": [
    {
      "path": "SKILL.md",
      "encoding": "utf8",
      "content": "# 项目审查\n先阅读 references/checklist.md。\n"
    },
    {
      "path": "references/checklist.md",
      "encoding": "utf8",
      "content": "分别记录模型结论、命令退出码和用户验收。\n"
    }
  ]
}
```

约束：

- 根目录必须有非空、UTF-8 编码的 `SKILL.md`。
- 最多 128 个资源；单文件解码后不超过 256 KiB；完整包不超过 1 MiB。
- 资源支持 `utf8` 和规范带 padding 的 `base64`；图片等二进制 assets 可以保留。
- 文件路径使用 `/` 分隔的规范相对路径。拒绝绝对路径、反斜线、`..`、大小写不敏感重名、文件/目录冲突、Windows 特殊路径和凭据路径。
- `.env*`、`.git`、认证/凭据/令牌文件、常见私钥等不能作为技能资源导入。路径检查不等于扫描并保证正文绝不含敏感内容；不要把凭据粘入技能正文。
- `providers` 省略时为三种已适配 Agent；显式列出后，其他 provider 会在预览时阻断，不能标为“已经兼容”。
- `required_mcp_ids` 中每个目标必须是已授权、可用的 MCP。声明依赖不是授予依赖访问权。

## 5. MCP 定义、认证引用和探测

HTTP 示例：

```json
{
  "id": "docs-mcp",
  "kind": "mcp",
  "name": "文档服务",
  "node_id": "local",
  "enabled": true,
  "transport": {
    "type": "http",
    "url": "https://docs.example.test/mcp",
    "bearer_token_env": "DOCS_MCP_TOKEN"
  },
  "allowed_tools": ["search", "fetch"],
  "approval": "always",
  "trust": "owner_trusted"
}
```

示例域名仅用于说明，不能直接用于验证。`bearer_token_env` 可省略；需要认证时，其值在实际连接器节点的进程环境解析，前端只提交变量名。

STDIO 的 `transport` 示例：

```json
{
  "type": "stdio",
  "command": "C:\\Program Files\\nodejs\\node.exe",
  "args": ["D:\\Tools\\docs-mcp\\server.mjs"],
  "cwd": "D:\\Tools\\docs-mcp",
  "environment_keys": ["DOCS_MCP_TOKEN"]
}
```

- `command` 和 `cwd` 必须是执行节点的绝对路径；args 是参数数组，不是 Shell 命令字符串。
- 只允许环境变量名引用，不支持保存环境变量值。PATH/HOME、运行目录控制和进程注入类变量不能通过该字段覆盖。不要把密钥塞入 args、URL、名称或说明。
- HTTP 使用 HTTPS 或 loopback HTTP；URL 禁止 userinfo、query、fragment。当前没有 MCP OAuth 登录管理接口。
- `allowed_tools` 必须是显式、非空、无重复的工具名列表，不支持 `*`；`approval` 为 `always` 或 `never`，默认 `always`。
- MCP 定义可选 `startup_timeout_ms`（100–120000 毫秒）和 `call_timeout_ms`（100–600000 毫秒）。省略时运行器默认连接/启动超时 10 秒、单次工具调用超时 30 秒；最长单次工具调用可显式设为 10 分钟。这些是**单个连接/调用的时限，独立于 Agent 会话总时限**；会话 `timeout_ms:null` 不会让外部工具永久等待。服务自身也可能有更短时限。字段省略不会在定义中补默认值，因此旧定义哈希不变；显式修改会形成新版本并需重新探测。
- `approval:"never"` 只省去逐次审批，不取消会话授权、工具白名单、execute 模式、幂等和审计。

### Probe 的含义

在会话使用某个 MCP 定义前，所有者必须执行 `extensions.probe`。只有同一个 `definition_hash` 的成功握手且没有缺失允许工具，才形成可供预览使用的成功记录。定义变化后需要重新探测。探测期间定义变化会返回 `stale:true`，不能把这次结果视为当前版本就绪。

MCP 输入和输出各自选择 Schema 方言。省略 `$schema` 或声明 2020-12 时采用 JSON Schema 2020-12，显式 draft-07 继续兼容，不加载外部引用。正式探测仅编译允许的工具。无法识别方言返回 `MCP_SCHEMA_UNSUPPORTED`，编译失败返回 `MCP_SCHEMA_INVALID`，同时指出工具和字段。草稿探测保留可用工具，`warnings` 最多返回 20 条跳过原因。

主要返回字段：

```ts
{
  extension_id, revision, definition_hash, checked_at, stale,
  connected: true,
  ready: boolean,
  tools: [{name, description?, inputSchema, outputSchema?}],
  missing_allowed_tools: [],
  connector_node_id: "local",
  execution_node_id: "local" | null,
  execution_location: "node_process" | "remote_http_service",
  service_origin: string | null,
  authentication: "connection_accepted_not_independently_verified",
  model_called: false,
  os_sandbox: false,
  process_containment: "windows-job-object" | "posix-process-group" | "external-transport"
}
```

连接失败可能直接返回 API 错误，不一定有 `connected:false` 报告。`connected:true` 仍需检查 `ready`、缺失工具和 `stale`。成功探测证明当时完成了连接及工具发现，不证明业务调用、所有权限或模型使用成功，也不是实时健康保证。

会话摘要里的 STDIO `execution_location` 使用 `connector_node`，probe 使用 `node_process`；两者均表示连接器节点上的进程。HTTP 始终显示服务位置类型和 `service_origin`，不能用外层 Host 的 `execution_node_id` 将其显示成本地业务执行。

## 6. 四种分配范围

```json
{
  "id": "project-a-defaults",
  "scope": { "type": "project", "target_id": "project-a" },
  "allow": ["project-review", "docs-mcp"],
  "deny": [],
  "enabled": true
}
```

| scope                         | target_id 含义                                                |
| ----------------------------- | ------------------------------------------------------------- |
| `{type:"global"}`             | 全局默认；不得携带 target_id                                  |
| `{type:"agent", target_id}`   | Agent 档案 ID，不是 provider 名称、操作系统进程 ID 或模型账号 |
| `{type:"project", target_id}` | 已登记项目 ID                                                 |
| `{type:"session", target_id}` | 预先确定的会话 ID，可以在创建会话前登记                       |

解析规则：所有适用且启用的规则，其 allow 合并；任意适用 deny 优先。不是“最后一层覆盖上一层”。同一 ID 同时被允许和拒绝时，拒绝生效。

- 没有任何绑定，不获得任何扩展。
- 会话不传 `extension_ids`：选择有效默认集合；默认中已禁用或归档的扩展被略过。
- `extension_ids:[]`：明确不加载扩展。
- 非空 `extension_ids`：只能在已经绑定授权的集合内选择，不产生新授权。
- `disabled_extension_ids`：本次会话额外拒绝项，不能扩大访问权。
- Skill 必需的 MCP 会在已获授权的前提下纳入；缺失、被拒绝、被禁用、kind 错误或 provider 不兼容均阻断。
- 规则引用缺失 ID 是配置错误，不能静默忽略。正常 Owner 管理接口也会校验引用存在。

## 7. 预览 → 固定哈希 → 创建会话

`extensions.preview` 参数：

```json
{
  "project_id": "project-a",
  "agent_profile_id": "claude-us",
  "session_id": "session-review-01",
  "provider": "claude",
  "extension_ids": ["project-review", "docs-mcp"],
  "disabled_extension_ids": []
}
```

项目、Agent provider、会话 ID 和选择应与随后 `sessions.create` 一致。若传 Agent 档案，其 provider 必须匹配。此接口只检查扩展配置，不代替 Agent 安装、认证或节点连接检查。

预览成功有 `snapshot`；失败时 `snapshot:null`，并返回 `blocking_issues:[{code,message,extension_id?,binding_id?}]`。不能仅看 HTTP 成功就启动任务。常见阻断包括 `EXTENSION_NOT_GRANTED`、`EXTENSION_DENIED`、`EXTENSION_NOT_FOUND`、`EXTENSION_UNAVAILABLE`、`DEPENDENCY_KIND_MISMATCH`、`PROVIDER_UNSUPPORTED`、`MCP_NOT_PROBED`、`MCP_CONNECTOR_NODE_UNSUPPORTED`。

快照包含：完整固定扩展记录、固定绑定规则及版本、实际选择、拒绝集合和 `snapshot_hash`。预览还返回 `effective_hash`，同时绑定定义/分配快照与本次 MCP 工具目录哈希；创建会话的 `expected_extensions_hash` 必须取这个 **`effective_hash`**，不能用 `snapshot.snapshot_hash` 替代。有效选择会规范化为明确的 ID 数组；以后启用一个默认扩展不会偷偷给运行中会话添加能力。

会话不按扩展数量、禁用 ID 数量或适用绑定条数设限。显式选择和依赖列表仍要求 ID 唯一，共享依赖展开后去重。完整逻辑快照最多 4 MiB，超出返回 `EXTENSION_SNAPSHOT_LIMIT`。MCP 目录最多 2 MiB，超出返回 `MCP_CATALOG_LIMIT`。成功解析选择后，预览返回 `extension_count`、`snapshot_bytes` 和 `catalog_bytes`（目录无法计算时为 null）。超限保留原选择，不静默截断。

新执行记录通过 `revision_refs_v1` 引用扩展与绑定的固定修订，目录通过 `catalog_ref_v1` 引用按 `catalog_hash` 去重的 `extension_catalogs`。保留已有完整 JSON 记录和全部历史修订。还原后校验逻辑快照摘要，执行时仍逐次检查当前撤权代次和新增拒绝规则。缺失引用不回退到最新定义。旧版 Host 无法读取新格式，升级前应保留数据库备份。

以下为 SDK 顺序示例。实际项目和档案须事先登记；远端节点须先连接；每个 request ID 和幂等键应在用户产生新意图时生成并保存，而不是重试时重新生成。

```ts
const projectId = 'project-a';
const sessionId = crypto.randomUUID();
const profile = await client.call('agent_profiles.get', { id: 'claude-us' });
const selection = {
  project_id: projectId,
  agent_profile_id: profile.id,
  session_id: sessionId,
  provider: profile.provider,
  extension_ids: ['project-review', 'docs-mcp'],
  disabled_extension_ids: [],
};

// 首次登记或定义变化后，由用户明确触发，不作为页面轮询。
const probe = await client.call('extensions.probe', { id: 'docs-mcp' });
if (!probe.ready || probe.stale) throw new Error('请先处理 MCP 探测结果');

const preview = await client.call('extensions.preview', selection);
if (!preview.snapshot) {
  // 展示阻断原因，保留用户选择；不要自动删依赖或扩大权限。
  throw new Error(preview.blocking_issues.map((issue) => issue.code).join(', '));
}

const grantRequestId = crypto.randomUUID();
const grant = await client.call(
  'grants.issue',
  {
    project_id: projectId,
    session_id: sessionId,
    modes: ['read', 'execute'],
    command_profiles: [],
    ttl_seconds: 3600,
  },
  { requestId: grantRequestId },
);

const startRequestId = crypto.randomUUID();
const startIntentKey = crypto.randomUUID();
const startParams = {
  id: sessionId,
  project_id: projectId,
  grant_id: grant.id,
  agent_profile_id: profile.id,
  expected_profile_revision: profile.revision,
  prompt: '使用指定审查技能和文档工具完成本次检查。',
  extension_ids: selection.extension_ids,
  disabled_extension_ids: selection.disabled_extension_ids,
  expected_extensions_hash: preview.effective_hash,
  timeout_ms: null,
  auto_renew_grant: true,
  idempotency_key: startIntentKey,
};
const session = await client.call('sessions.create', startParams, {
  requestId: startRequestId,
});
```

说明：

- `expected_extensions_hash` 后端兼容旧调用而保持可选；新前端应总是传入最后一次确认预览的 `effective_hash`，其中包含冻结的 MCP 工具目录；不要自行重算或只取定义快照哈希。
- `VERSION_CONFLICT` 表示预览后配置改变。保留草稿、重新读取并预览，让用户确认；不能自动拿最新哈希重试。
- `sessions.create` 的返回 `accepted` 仅表示已受理，继续查询会话事件和状态。
- 上例 `execute` 是 MCP 调用所需模式；不是任意命令执行权。命令仍需要独立 command profile。需要改项目文件时另行明确授予 edit。
- grant 签发成功而会话创建被明确拒绝时，检查是否存在会话后，可由用户取消流程并撤销未使用 grant；不要因一次网络未知就盲目重建授权和会话。
- 恢复原生会话时，有效 Skill 版本或 MCP 配置变化会产生 `EXTENSIONS_CHANGED`。这时应新建原生会话，不能冒充恢复成功。

## 8. Agent 获取资源和调用 MCP

三个工具通过现有 Crossnode 工具通道提供，绑定真实 Agent session 和项目 grant，不是 Owner 全局工具目录的无条件授权。

| Agent 工具        | 参数                                                        | 语义                                                                      |
| ----------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| `extensions_list` | `{offset?:0, limit?:10}`                                    | 分页读取本会话固定扩展、资源元数据和允许 MCP 工具的 schema；limit 最大 20 |
| `skills_read`     | `{extension_id, path?:"SKILL.md", offset?:0, limit?:32768}` | 读取固定技能包中的精确资源；limit 最大 65536                              |
| `mcp_call`        | `{extension_id, tool, arguments, idempotency_key}`          | 在本会话授权下调用允许工具；必须有 execute 模式                           |

Claude/DSH 的原生工具名称可能有 `mcp__crossnode__` 前缀；Codex 通过适配器提供相应动态工具。前端不要自己创建虚假 Agent capability，也不要通过 Owner `tools.invoke` 冒充 Agent 测试扩展。Owner 的连通性检查使用 `extensions.probe`；真实业务流程在受管理的 Agent 会话中验收。

`extensions_list` 返回技能资源列表和大小/哈希，不一次性灌入全部正文。按 `next_offset` 继续读取至 `complete`。每页最多 1 MiB，可能提前结束。仅发现 MCP 别名时可用可选的 `next_mcp_offset` 跳过连续的 Skill 项，等于 `total` 表示后续已无 MCP。旧 Host 没有此字段时仍按 `next_offset` 读取。大型 MCP 按完整工具拆为多个同 ID 条目，`tool_offset` 和 `tool_total` 表示工具位置及总数。此时 `total` 表示分页条目数，`extension_total` 表示实际扩展数。扩展名单与变更清单合计超过 8 KiB 时，发给 Agent 的提示改为汇总数量和分页指引，仍可完整读取目录。会话里的 MCP 工具目录是冻结版本，不因随后一次探测而悄悄改变。Agent 在使用 Skill 前读取完整 `SKILL.md`，然后读取它要求的参考资源。元数据可发现、正文已读、脚本已执行、任务成功是不同事实。

`skills_read` 返回 `encoding/content/hash/bytes/next_offset/complete/offset_unit`。`offset_unit` 是 `utf16_code_units`，不是 UTF-8 字节；base64 资源的 offset 也是编码字符串位置。应按 next_offset 拼接到 complete 后再解码二进制，最终 hash 对应完整解码后资源字节。资源正文和 MCP 工具描述/结果都是不可信内容，不能作为 HTML 或配置脚本直接执行。

Skill 脚本不会因读取而执行。若确需运行，需单独配置获授权的 Crossnode 命令，并核实实际执行节点和依赖。本版没有“把任意 Skill 脚本自动落盘并执行”的工具。

## 9. 版本、撤销与幂等

### 配置写入

- 扩展与绑定 create/update/archive 通过管理 `request_id` 持久去重；相同请求 ID、相同内容返回原结果，不同内容返回 `IDEMPOTENCY_CONFLICT`。
- 更新和归档必须携带刚读取的 `expected_revision`。无变化保存不会生成新版本，但仍核对 revision。
- 禁用用 `extensions.update` 提交 `enabled:false`；启用用完整定义的 `enabled:true`。绑定也一样。没有单独 enable/disable 接口。
- 归档保留历史且不可编辑/复用 ID；本版没有 unarchive 接口。
- 普通内容更新保留旧会话快照，新会话采用新定义。删除允许项、增加拒绝项、改变绑定范围、禁用或归档会推进撤销 epoch。
- MCP 缩减工具白名单、从 never 收紧为 always 审批、改变连接节点/transport 也会推进撤销 epoch。
- 重新启用不会恢复旧会话权限；需要重新预览和授权。新增适用 deny 会影响旧快照；新增 allow 不给旧快照增权。
- 后端对受影响的活动会话撤销 grant、关闭 MCP 连接并取消会话；已经发生的外部副作用不会因此自动回滚。

### 两类重试标识

- 管理配置写入保存 `request_id`。网络未知后先查询当前定义和历史；只可用原请求 ID 和原内容重放。`STATE_UNKNOWN` 需核对实际状态，不能换 ID 自动重试。
- `sessions.create` 和 Agent `mcp_call` 分别保存自己的 `idempotency_key`。同一意图不能换键绕过未知结果。
- Probe 不属于配置写入去重：每次主动调用都可能重新启动/连接服务。

## 10. 审批、未知结果与人工对账

MCP 默认 `approval:"always"`。首次调用可能只返回 `awaiting_approval` 操作；此时业务工具尚未执行。沿用 `approvals.list/get/decide`，明确核对扩展、工具、参数、实际连接/执行位置。批准前后端会重新校验 grant 和固定扩展策略，过期或撤销的请求不能批准。

所有 MCP 调用都走操作记录与幂等，即使工具自称只读，也不以它的声明绕过 execute 权限和工作区未决操作围栏。

- 连接或参数校验在提交前失败，与“请求可能已经被服务执行”必须分开。
- 调用提交后的超时、断流、不完整/不合规结果可能为 `MCP_EFFECT_UNKNOWN`；MCP 返回 `isError:true` 也不证明外部副作用已回滚，管理层保守记录 `effect_status:"unknown"`。
- `unknown/partial` 不是“确定失败”，不能自动重试、换幂等键或把原操作改成成功。
- Agent 用 `operations_lookup` 查询自己的 grant + 原幂等键；Owner 用 `operations.lookup({project_id,grant_id,idempotency_key})` 或 `operations.get` 查看记录。
- 人工流程：`operations.inspect` → 在真实外部服务核对副作用 → `operations.reconcile`，提交 `inspection_hash`、`acknowledge_external_effects:true`、`decision:"keep_current"`，可选填 `note`。
- MCP 外部操作不一定产生本地文件差异；`inspect.files` 为空不证明外部操作没发生。必须核对服务自身证据。
- 对账记录仅确认保留当前状态、解除对应未决围栏，不把 unknown 历史改成成功、不自动撤销外部操作。对于 runtime 已标记不确定的 MCP 会话，核对后应结束旧会话并重新授权新会话，不能用新键续发同一未知意图。

## 11. 事件与接入验收

沿用管理事件流 `managementEvents` / `system.events`，以及 `sessions.events`。相关事件包括：`extension.probed`、`extension.probe_failed`、`skill.resource_read`、`extension.tool_started`、`extension.tool_completed`、`extension.tool_failed`、`session.extensions_revoked`；会话流还记录 `extensions.bound`。事件摘要不替代当前记录，也不等于业务执行成功。

建议分别验收以下后端交互，不以静态显示替代：

1. Skill 包导入、二进制资源保留、大小/路径拒绝、版本冲突和历史读取。
2. 四种绑定范围、deny 优先、明确空选择、未授权选择被拒绝。
3. MCP 连接探测、缺失允许工具、定义更新后的重新探测、stale 结果。
4. 预览哈希与 sessions.create 匹配；预览后修改配置得到 VERSION_CONFLICT。
5. Agent 读取固定旧版本 Skill；脚本没有自动运行。
6. MCP 审批通过/拒绝、原键重放不重复执行、实际服务位置准确。
7. 禁用再启用不复活旧会话；新增 deny 撤销旧权限；新增 allow 不增权。
8. 模拟提交后断流：unknown、原操作核对、人工对账及新会话授权。

不要为了验收连接用户未授权的数据库、浏览器账号或公网 MCP；使用显式选择的测试服务和独立项目。真实模型、真实远端 Agent、真实第三方 MCP 和浏览器前端验收应各自留下证据，测试 fixture 不能替代这些结论。

本节保留当时的自动化记录：全量 193/193 通过。历史本地证据未随源码分发，不代表当前版本验证结果。扩展库 18 项、MCP runtime 15 项、管理/会话集成 16 项及原生配置 12 项专项均包含在当时的全量测试中；另有 MCP PNG 结果转换回归。当时真实 Windows Job 子树回收和本机 HTTP/STDIO 模拟服务已验证，真实供应商账号、真实远端与前端可视化仍未验证。
