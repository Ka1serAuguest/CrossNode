# 覆盖报告与已知缺口

[返回总档案](../ANTIGRAVITY_NATIVE_INTERFACES.md)。快照日期 2026-11-10。

后续运行证据（2026-11-11）：[初次 Windows ACP 1.5.4 验收](../ANTIGRAVITY_ACP_ACCEPTANCE_20261111.md) 为 10/12；两项桥接缺口随后已完成真实 Host/MCP/图片验证，见[后续接入范围与验收](../ANTIGRAVITY_BRIDGE_ACCEPTANCE_20261111.md)。下文“本轮”指原始资料采集；coverage.json 的 runtime_acceptance=false 仅表示档案静态校验，不覆盖后续真实分项结果。远端、macOS 与 Hook 正对照不足仍分别保留边界。

## 已取得的接口清单

| 清单 | 唯一条目 | 范围 |
| --- | ---: | --- |
| Antigravity CLI | 240 | 官方参数、交互命令、键位、headless 输入输出、ACP 参数、命令通告、配置选择、分支和恢复、本机帮助（截至 2026-12-13 补录） |
| Antigravity 配置 | 161 | 官方设置 schema（包含 defs）、MCP、Hooks、公开环境变量与工具标识 |
| Python Agent SDK 0.1.23 | 865 | 43 个非测试非生成 Python 文件的非私有声明；重载归组 |
| Gemini CLI | 397 | 固定源码文档的参数、配置、环境变量、命令拼写、事件、退出码及 ACP dispatcher方法 |
| 合计 | 1663 | 按各产品及所属对象的唯一键计数，不代表 1663 种独立用户功能 |

SDK 根显式导出 39 项；声明表含 156 classes、263 fields、181 methods、56 properties、72 functions、47 aliases、90 values。Pydantic 自动生成成员、生成 protobuf、私有继承实现不扩展成手写公共清单，继承字段按 bases 和 SDK 分册查看。Gemini core 全部导出类型尚未逐个静态枚举，本次列为资料范围外，不能宣称已覆盖整个 npm 包。

官方网页索引与参考页导航合并采集，内容摘要见 [来源目录](SOURCES.md) 和 [sources.json](sources.json)。索引并非官方发布的完整API schema，抓取成功也不代表页面的每个例子都已成为稳定接口。

## 版本和资料漂移

- 本机 agy 1.3.2、滚动官方页面的1.3.5/1.4.4等能力边界分别标记。尚未升级本机CLI。
- `google-antigravity==0.1.23` 是 Alpha；wheel 平台/内置运行时要求见 SDK.md，不用纯 Python外观推断三平台都能运行。
- SDK PyPI 概述与固定配置默认值有差异，固定版本声明优先用于设计，不能靠概述推断“默认只读”。
- Gemini npm stable 与固定 main/nightly 分别记录。旧认证指南的个人订阅说明与当前迁移公告冲突；旧 ACP 文件路径及部分方法位置也存在漂移。
- Antigravity旧安装/IDE launcher文档、现代 agy CLI 与新版ACP分别看待；根帮助没有列出某命令，不直接证明所有版本都没有。

## 本轮运行范围与帮助解析陷阱

主流程读取了已安装 agy 的版本与帮助。CLI分册另记录子命令帮助查询：部分 `plugin` 子命令将 `--help` 当作目标位置参数，出现操作型输出，其中 `plugin uninstall --help` 打印了卸载该字面名称的消息。此前插件列表为空，未取得真实插件被卸载的证据；此调用不能计为只读帮助成功，也不能用打印成功反推真实操作成功。后续帮助采集应先核实该子命令的解析语法，避免机械组合 `--help`。

没有登录、更新CLI、安装插件、发送模型提示或操作用户服务器。SDK仅下载、静态解包和AST分析；未安装、导入或执行SDK/其内置运行时。Crossnode运行代码及现有会话未作接入改造。

## 2026-11-23 `/compact` 实机补录

补录 [Antigravity `/compact` 文档](https://antigravity.google/docs/commands/compact/)与 [ACP 命令通告规范](https://agentclientprotocol.com/protocol/slash-commands)，不改写 11 月 10 日的原始网页快照。学校主机 Windows `agy 1.5.14` 实机确认冷 `session/load` 后可异步通告 `/compact`；本次 Crossnode 持久 Worker 已在隔离会话中生成原生检查点，并在相同会话续聊。这个分项不代表其他斜杠命令、真实工程历史或桌面重启生命周期都已验收。

## 2026-12-13 ACP 配置选项补录

补录 `acp-method:session/set_config_option`。依据[配置选项协议](https://agentclientprotocol.com/protocol/v1/session-config-options)和隔离测试记录分组及模式选择。真实新版 agy 仅通告配置选项的路径未实测。保留原始网页采集统计。

## 2026-12-12 ACP `session/resume` 补录

新增 `acp-method:session/resume`。[会话建立协议](https://agentclientprotocol.com/protocol/v1/session-setup)规定该可选方法可恢复会话而不向客户端回放全部历史。Windows agy 1.5.27 临时空目录实测同进程和跨进程均可用原 ID 恢复空会话。模拟 ACP 覆盖旧端、方法不存在和拒绝恢复。真实长会话与云端时延待验。

## 2026-12-06 ACP `session/fork` 实机补录

补录 `acp-method:session/fork`（自 `agy 1.5.23` 引入，`initialize` 通告 `sessionCapabilities.fork: {}`）。本机 Windows `agy 1.5.25` 隔离命名空间实测确认 `session/fork({ sessionId, cwd, mcpServers })` 可从源会话最新位置分叉出独立子 `sessionId` 且不重放历史；但仍不支持任意历史中间轮次截断、`rewind` 或 headless `-p /fork`。Crossnode 已按 head-only 约束接入并在旧版 CLI / 非最新轮次 / 源会话已推进场景保持 fail-closed。

## 仍需补齐的隔离验收

1. 目标 Linux/Windows/macOS 上的实际 CLI/SDK 版本与认证路径；未取得的网页原文在来源清单保留失败状态。
2. ACP握手、能力协商、会话准确恢复、工具审批与取消；文档描述不能代替本机1.3.2支持证据。
3. CLI OAuth/订阅与SDK API/ADC路径的关系；SDK存储与CLI原生历史是否互通。
4. 任意旧输入位置的精确原生分支、编辑重发、文件回滚；没有依据时不虚构方法。
5. 模型/effort运行中切换、用户补充信息、MCP连接复用及图片往返。
6. 本地工具授权、CNS持久任务、断线/重启恢复、未知结果对账与停止后的进程复用。

具体验收计划见 [Crossnode接入准备](CROSSNODE-INTEGRATION.md)。本轮验证只检查JSON可解析、清单唯一键、官方快照摘要及本地文档链接；结果见 [coverage.json](coverage.json)。不能将这些档案校验升级为模型、权限或断线恢复已经验证。

## 2026-12-14 补充验证

agy 1.5.30 仅发送 ACP initialize，返回 image、audio、embeddedContext 均为 true。按 [ACP 内容块](https://agentclientprotocol.com/protocol/v1/content) 构造音频和嵌入资源，隔离脚本验证 session/prompt 与附件引用回退。单文件上限 20 MiB，合计 50 MiB。未实测旧版本或线上模型对各媒体类型的解析。
