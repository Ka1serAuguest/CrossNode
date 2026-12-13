# Crossnode 开发入口

## Codex 原生能力设计入口

- 修改 Codex 启动、会话、权限、工具、配置或恢复前，查阅 [Codex 原生接口档案](docs/CODEX_NATIVE_INTERFACES.md) 与 [适配进度](docs/CODEX_ADAPTATION_PROGRESS.md)，核对选定CLI生成的schema及官方来源。
- 区分 TypeScript SDK、Python SDK、App Server 和托管 API。完整客户端优先官方 App Server，不为使用SDK名称丢失原生交互能力。
- 方法清单、静态实现、隔离协议验证、真实CLI验证和线上模型验收分别记录；未完成项保留在台账中。

## Claude 原生能力设计入口

- 修改 Claude CLI／Agent SDK 的启动、会话、权限、工具、配置或恢复逻辑前，先查阅 [Claude 原生接口档案](docs/CLAUDE_NATIVE_INTERFACES.md)，再核对相关官方来源、锁定 SDK 和目标节点 CLI 版本。
- 优先验证现有公开原生能力；自建替代实现须说明原生能力不适用的具体条件。不得仅因 --help 未列某参数，就判定该能力不存在。
- 接口变更后同步对应档案清单和覆盖报告；文档快照、类型声明和实测结果分别标注，不能互相代替。

## Antigravity / Gemini 原生能力设计入口

- 接入或修改 Antigravity CLI、Antigravity Python Agent SDK、Gemini CLI 前，先查阅 [原生接口档案](docs/ANTIGRAVITY_NATIVE_INTERFACES.md) 与对应分册，再核对目标版本及官方来源。
- Antigravity CLI、Gemini CLI、Python Agent SDK、Google GenAI SDK 和托管 Agent 服务分别建模；不得把 Claude 控制帧、登录状态或原生历史格式视作通用接口。
- 文档、静态声明、本机帮助和隔离运行证据分开标注。接口变化同步机器清单与覆盖报告，不将尚未验收的能力标成已兼容。

## DeepSeek Harness 原生能力设计入口

- 修改 DeepSeek Harness 的 SDK、会话和控制适配前，查阅 [DeepSeek 原生接口档案](docs/DEEPSEEK_NATIVE_INTERFACES.md)，核对官方接口与实际安装版本。
- DeepSeek 官方 API、Harness API-key 路由和账号路由分别处理。保留现有会话恢复及本地权限执行；记录旧版本兼容扩展与公开原生接口的区别。

## 防止过度防御

- 新增或修改校验、拦截、锁、确认、审批、超时或重试上限、摘要或版本比较、按关键词决定 allow/deny、能力或版本门、错误分类、限制类文案之前，先读 [docs/over-defense/README.md](docs/over-defense/README.md) 的通用原则，然后按其中“按改动定位模块”一节只读自己负责的那一个模块文件。
- 每条拦截规则都要有双向测试：正常操作不被拦，真实风险仍会被拦。不要为了让测试全部通过而删除测试或放宽断言。用户反馈“被误拦”时，按 `11-testing-release.md` 中的 QA-7 处理。

## 唯一源码目录

用户于 2026-11-01 明确规定：Crossnode 今后的修改统一在 `D:/PythonCode/Agent/work` 进行，这是唯一开发与发布源码目录。

- 此规则适用于 Codex、DSH、Claude 及其子 Agent，涵盖前端、后端、原生桌面、资源、测试、脚本和文档。
- 开工前确认实际工作目录和目标文件绝对路径位于本目录；若从旧目录进入，先切换到 work 再修改。
- 前端源码为 `packages/workbench/src`，桌面版加载本目录 `dist/workbench`；Host 加载本目录 `dist/native/workbench-host.mjs`。
- `../crossnode-dev` 与原 AppData 托管前端仅供历史查阅；不再在那里修改 Crossnode，不从它们构建或部署，也不再把新改动同步回这些旧副本。只有用户后续明确指定例外时才改变此规则。
- 融合时保留 dev 新界面，以及 work 的原生分支、额度缓存、归档回收站、插话展示、项目恢复和互动胶囊功能；不要用旧目录整包覆盖当前源码。
- `npm run check` 与受影响功能的测试用于代码验证；`npm run build:workbench` 构建前端，后端改动还需构建桌面 Host。源码、构建、运行中的应用是不同状态，报告时说明实际生效状态。
- 融合前源码快照和逐文件合并记录在 `.scratch/merge-work-dev-20261101/`。
