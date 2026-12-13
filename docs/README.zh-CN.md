<div align="center">

<img src="assets/logo.svg" width="88" height="88" alt="Crossnode Logo" />

# Crossnode

**你的 Agent，你的项目，尽在同一工作台。**

[English](../README.md) | **简体中文（当前）**

多 Agent 桌面工作台 · 本地与 SSH 远端执行节点 · 多 Agent Swarm 协同 · 收藏级成员档案卡 · 内嵌实时任务浏览器 · 原生终端与可审计 Diff 回滚

[Windows 安装包](https://github.com/ATtacK030130/CrossNode/releases/latest) · [快速开始](#快速开始) · [macOS 预览版](./MACOS.md) · [v0.3.0 实机演示](#动态视觉总览) · [配置首个项目](#配置你的第一个项目) · [开发与验证](#开发与验证) · [MIT 协议](../LICENSE)

<p>
  <img src="https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20Preview-c96442?style=flat-square&labelColor=171717" alt="支持平台：Windows x64 与 macOS 预览版" />
  <img src="https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20DeepSeek%20%C2%B7%20Antigravity%20%C2%B7%20MiniMax%20%C2%B7%20Grok%20%C2%B7%20ZCode-7c5cc4?style=flat-square&labelColor=171717" alt="支持七种 Agent" />
  <img src="https://img.shields.io/badge/stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Node%2024-2f8a57?style=flat-square&labelColor=171717" alt="技术栈" />
  <img src="https://img.shields.io/badge/bridge-MCP%20%C2%B7%20SSH2%20%C2%B7%20CDP-343434?style=flat-square&labelColor=171717" alt="协议：MCP、SSH2、CDP" />
  <img src="https://img.shields.io/badge/version-v0.4.0-c98a1c?style=flat-square&labelColor=171717" alt="版本 v0.4.0" />
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-4d4c48?style=flat-square&labelColor=171717" alt="MIT 开源协议" /></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.webp" />
  <img src="assets/hero-dark.webp" width="100%" alt="Crossnode 真实 React 三栏工作台实录：实时切换统一 Diff 收据、内嵌任务浏览器与原生 xterm 终端" />
</picture>

<sub>直接由 Crossnode 真实 React 前端逐帧实录（自动适配 Obsidian 深色 / Warm Ivory 浅色双主题），完整演示文件 Diff 收据、实时任务浏览器与原生 xterm 终端切换；画面中展示的工作区与仓库均为虚构演示数据。</sub>

</div>

---

> **Crossnode 通过统一的 MCP 桥接层，把本机及 SSH 远端的编程 Agent 直接连接到你的项目执行宿主机。** 让对话与它产出的文件改动、命令输出、原生终端、实时浏览器预览和可追溯执行收据并排呈现。

## 核心亮点

- **七种编程 Agent** — 使用 Claude Code、Codex、DeepSeek Harness、Antigravity、MiniMax Code、Grok 和 ZCode，在最多四个窗格内并排跟进任务。支持简体中文、繁體中文和 English。
- **本地 + SSH 远端执行节点统一 MCP 桥接** — 将“Agent 思考位置”与“代码执行位置”彻底解耦，内置 `SHA256` 主机指纹固定校验、HTTP CONNECT 代理隧道支持与凭据库严格隔离。
- **多 Agent Swarm 与独立 Git Worktree 协同** — 跨厂商并发派发 Worker 到独立 Worktree，在共享 `@mention` 讨论板、成员列表与实时拓扑图中协同推进，完成证据校验后干净合入 `main`。
- **内嵌实时交互任务浏览器** — 基于 CDP 实时推流（支持 `1x`–`3x` HiDPI）、紧凑 ARIA 语义树快照（`e1`/`e2` 精准引用）、原子化 `browser_batch` 编排、无误触 **元素拾取器（Element Picker）** 以及基于进程归属校验的本地预览识别。
- **原生 PTY 终端与可审计回滚收据** — Windows ConPTY（`crossnode-terminal`）与 macOS POSIX PTY 原生终端，点击远端 `localhost` 链接自动建立绑定生命周期的 SSH 端口转发；每次改动生成 SQLite 持久化收据（`op_...`），支持哈希校验的 `changes_restore` 一键还原。
- **跨会话持久记忆与作用域扩展** — 支持 `project` / `profile` / `global` 三级版本化 Markdown 持久记忆（可随时撤销），支持跨项目检索历史对话与 Swarm 决策，并可按项目挂载 Skills 与第三方 MCP 服务。

---

## 动态视觉总览

### v0.3.0 实机演示 · 排队、插话与上下文

给阅读应用加离线模式时，你想起还要补一个断网测试。按 **Enter** 把新要求排到下一轮，输入框为空时按 **↑** 修改最近一条待发消息。想让 Agent 优先看到补充信息，按 **Alt+Enter**。当前轮次无法接收时，消息会排到队首。

![Crossnode 实机录屏，展开缓存命中率、查看右侧上下文分类，再编辑队列里的一条测试要求](assets/v030-queue-zh.webp)

<sub>在 Windows 上运行 v0.3.0 工作台录制。对话、模型回复和用量读数使用演示数据，快捷键与队列操作由工作台实际执行。</sub>

| 在哪里 | 可以做什么 |
| --- | --- |
| 右侧「概览」 | 输入 `/context` 查看消息、工具和记忆各占多少空间。支持 `/compact` 的会话可在这里压缩上下文。 |
| 底栏用量面板 | 圆环显示上下文占用，展开查看缓存命中率、输出速度与可用额度。 |
| Swarm 成员 | 打开成员对话发送文字、图片和文件。右键头像查看状态，失败时可以单独重试。 |
| 主输入框 | 在本机项目中点「＋」引用文件夹路径。Windows 桌面版也可以直接拖入文件夹。 |
| 设置 → 偏好设置 | 分别选择并预览回复正文、界面和代码字体。 |

打开历史会话时，工作台会提前准备符合条件的原生会话。「启动耗时」按阶段展示提交、接收和开工信息。Codex 档案可按节点检测连接，DeepSeek Harness 可选原生配置目录或 provider JSON 文件。

### 1. 收藏级 3D 人物档案卡（真组件实录）

六套交互式档案卡分别以 Claude 的银杏、Codex 的星盘、DeepSeek 的声呐、Antigravity 的元素周期表、MiniMax 的声纹和 Grok 的轨道为主题。移动指针查看卡面的光泽，点击翻面查看收藏信息。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/member-cards-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/member-cards-light.webp" />
    <img src="assets/member-cards-dark.webp" width="100%" alt="Crossnode 四张真实 3D 收藏级人物档案卡动态展示：Claude 银杏、Codex 星体、DeepSeek 深度思考与 Antigravity 四元素，含全息扫光、系列切换与翻转卡背" />
  </picture>
</p>

### 2. 七种 Agent 的会话与状态

不同 Agent 使用各自的原生会话适配器。思考、编辑、测试和审查时，角色会切换对应动画，也可以导入自定义角色包。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/agents-live-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/agents-live-light.webp" />
    <img src="assets/agents-live-dark.webp" width="100%" alt="Crossnode 四大 Agent 动态角色展示：Claude Code、Codex、DeepSeek Harness、Antigravity" />
  </picture>
</p>

| Agent | 原生适配器 | 核心能力 |
| :--- | :--- | :--- |
| **Claude Code** | `claude` · Native CLI / SDK | 原生权限模式、推理强度与输出风格控制、会话分叉与中断恢复 |
| **Codex** | `codex` · App Server | 多档推理深度、高速只读侦察并发、实时额度监控 |
| **DeepSeek Harness** | `dsh` · Harness CLI | Off / Low / High / Max 四档思考强度、完整 MCP 与浏览器工作区恢复 |
| **Antigravity** | `antigravity` · ACP Bridge | 模型目录与额度同步、原生引导控制与子代理兼容 |
| **MiniMax Code** | `minimax` · ACP (`mcode`) | 原生插话与 `/compact`、声纹签名账号卡、`~/.minimax` Skill/MCP 导入 |
| **Grok** | `grok` · ACP | 读取模型与账号、调节推理强度、查看额度和压缩会话 |
| **ZCode** | `zcode` · App Server | 支持 BigModel 与 Z.AI Coding Plan、自带 API Key、切换模型与思考强度 |

<sub>各 Agent CLI、账号与模型订阅需由用户自行配置。Crossnode 不内置或分发任何模型凭据；角色插画、状态动画与档案卡素材为本项目基于 MIT 协议发布的原创作品，不代表对应厂商官方背书。</sub>

### 3. 多 Agent Swarm 协同工作区（真组件实录）

面对跨模块复杂任务，可将不同厂商的 Worker 并行派发至独立 Git Worktree（`workspace="worktree"`）。在真实的 Swarm 面板中随时切换 **Overview（目标与进度）**、**Board（共享 `@mention` 讨论板）**、**Members（成员与 Worktree 状态）** 与 **Graph（实时调度拓扑）**，交叉验证后再稳妥合入主分支。

从成员列表直接查看某一位 Agent 的执行步骤和回复。需要补充截图时，把附件发给负责这个任务的成员。协调者可以看到失败摘要，其他成员不必从头再来。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/swarm-relay-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/swarm-relay-light.webp" />
    <img src="assets/swarm-relay-dark.webp" width="100%" alt="Crossnode 真实 SwarmPane 实录：依次切换 Overview 概览、共享 @mention 讨论板、独立 Git worktree 成员列表与实时调度拓扑图" />
  </picture>
</p>

### 4. 本地与 SSH 远端节点 · 统一 MCP 路由拓扑

无论 Agent 运行在本机还是云端 Linux/Windows 服务器，所有文件读写、命令执行、终端会话与浏览器交互都经由 `crossnode-p0` 统一路由：固定主机指纹、细粒度作用域校验、隔离本地凭据库，模型全程接触不到你的 SSH 私钥或宿主 Cookie。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/nodes-topology-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/nodes-topology-light.svg" />
    <img src="assets/nodes-topology-dark.svg" width="100%" alt="Crossnode 动态矢量执行拓扑：桌面工作台经由 crossnode-p0 MCP 桥接层连接本地与 SSH 远端执行节点" />
  </picture>
</p>

### 5. Warm Ivory 与 Obsidian 双主题真机对比

遵循 **Graphite Dispatch Desk（石墨调度台）** 视觉体系——日间使用温润的 **Warm Ivory（暖纸浅色）**，夜间切换沉静的 **Obsidian（黑曜石深色）**，配合克制的柿红（Persimmon）、苔绿（Moss）、藏红花（Saffron）、梅紫（Plum）状态语义色，支持中英界面实时切换。

<p align="center">
  <img src="assets/themes-and-tools.webp" width="100%" alt="Crossnode 2x Retina 真实工作台对切展示：Warm Ivory 暖纸浅色主题与 Obsidian 黑曜石深色主题" />
</p>

| 界面层级 | 浅色 · Warm Ivory | 深色 · Obsidian | 状态语义色 |
| :--- | :--- | :--- | :--- |
| 画布 / 卡片纸面 | `#f0eee6` · `#faf9f5` | `#0a0a0a` · `#111111` | 活跃 / 焦点：`#c96442` / `#d97757`（柿红 Persimmon） |
| 次级面板 / 分割线 | `#f5f3ec` · `#e2dfd5` | `#171717` · `#232323` | 健康 / 完成：`#2f8a57` / `#4bb678`（苔绿 Moss） |
| 主墨 / 弱化文字 | `#141413` · `#696862` | `#ededed` · `#8c8c88` | 审查 / 等待：`#7c5cc4` · `#c98a1c`（梅紫 / 藏红花） |

---

## 快速开始

> [!NOTE]
> **Windows x64** 为当前主力发布平台（支持签名安装包与自动更新）。**macOS（Apple Silicon `arm64` 与 Intel `x64`，要求 macOS 13.5+）** 目前提供实验性 ad-hoc 预览构建，详见 [macOS 适配与体验指南](./MACOS.md)。

### 方式一 · Windows 安装包（推荐）

前往 [**Releases**](https://github.com/ATtacK030130/CrossNode/releases/latest) 下载最新 Windows 安装包。如果你此前使用源码构建版本，首次切换安装包前请先阅读 [数据迁移说明](./APP_UPDATES.md)。

### 方式二 · macOS 预览版（Apple Silicon `arm64` & Intel `x64`，macOS 13.5+）

前往 [**Releases**](https://github.com/ATtacK030130/CrossNode/releases/latest) 下载对应架构的压缩包——M 芯片 Mac 选择 `Crossnode_<version>_arm64.app.zip`，Intel Mac 选择 `Crossnode_<version>_x64.app.zip`——解压后将 `Crossnode.app` 拖入 `/Applications` 目录。

> [!WARNING]
> **macOS 首次打开提示“不受信任”或“已损坏”说明：** 当前 macOS 预览版仅使用 **ad-hoc 临时签名**，尚未进行 Apple Developer ID 公证。浏览器下载解压后会自带隔离属性，首次双击若提示 **“Apple 无法验证 / 不受信任”** 或 **“Crossnode 已损坏，无法打开”** 均属正常 Gatekeeper 拦截，并非文件损坏。请使用以下任一方式**仅放行本应用**（切勿全局关闭 Gatekeeper）：
>
> 1. **终端一行命令（推荐，遇到 macOS 15 Sequoia 及更新系统的“已损坏”提示时请直接用此方式）：**
>    ```sh
>    xattr -dr com.apple.quarantine /Applications/Crossnode.app
>    ```
>    （若未移入 `/Applications`，将路径替换为实际解压路径，如 `~/Downloads/Crossnode.app`。）
> 2. **系统设置放行：** 先双击 `Crossnode.app` 一次触发提示 → 打开 **系统设置 → 隐私与安全性** → 滚到底部安全性区域点击 **“仍要打开”** 并输入密码确认。
>
> 更多说明详见 [macOS 适配与体验指南](./MACOS.md)。

### 方式三 · Windows 源码构建

```powershell
git clone https://github.com/ATtacK030130/CrossNode.git
cd CrossNode
npm ci --ignore-scripts
npm run check
npm run build:native
npm run build:remote
npm run build:workbench
npm run build:desktop
.\Start-Crossnode.vbs
```

<details>
<summary><strong>环境依赖与浏览器运行模式（点击展开）</strong></summary>

| 依赖项 | 用途 |
| :--- | :--- |
| **Windows**、Git、**Node.js 24.x**（`>=24 <25`）与 npm | 源码拉取与应用运行时 |
| **Rust MSVC 工具链** 与 Cargo（Rust edition 2024） | 原生辅助程序与 Tauri 2 桌面壳 |
| **Visual Studio Build Tools**（使用 C++ 的桌面开发 + Windows SDK） | Windows 原生编译 |
| **Microsoft Edge WebView2 Runtime** 与 **Microsoft Edge** | 桌面宿主、实时任务浏览器与浏览器测试 |
| OpenSSH（可选） | 连接 SSH 远端执行节点 |
| FFmpeg + FFprobe（可选） | 本地媒体处理与自定义角色动画包 |

**如果只想在系统浏览器里体验工作台（不启 Tauri 桌面壳）：**

```powershell
npm run workbench
```

`npm run workbench` 会在 `127.0.0.1` 启动本地工作台并自动打开默认浏览器。

</details>

---

## 配置你的第一个项目

**01 · 打开项目** — 添加本地项目目录，或登记一台 SSH 远端执行节点并选择远端工作目录。

**02 · 可选 SSH HTTP 代理路由** — 如需通过代理连接指定 SSH 主机，可在 `.crossnode/ssh-http-proxies.json` 中配置 `"host:port"` 映射（如 `{"203.0.113.20:22":"http://127.0.0.1:8080"}`）。未列出的目标默认直连；已映射目标保留原始主机指纹且绝不静默回退直连。

**03 · 完成 Agent 登录** — 按需完成本机或远端对应 CLI（`claude`、`codex`、`dsh`、`agy`、`mcode`、`grok`、`zcode`）自身的登录认证，随后在工作台选择模型。

**04 · 开始协作** — 新建会话、选择合适权限档位，在同一窗口内把对话、文件 Diff、原生终端与任务浏览器连成闭环。

<details>
<summary><strong>数据存储位置与执行安全边界</strong></summary>

- **本地应用数据**：默认存放在代码仓库之外——Windows 位于 `%LOCALAPPDATA%/CrossnodeWorkstation/workbenches/`，macOS 位于 `~/Library/Application Support/CrossnodeWorkstation/`。请单独备份以保留对话与设置，切勿提交到 Git。
- **操作系统权限**：命令均以当前操作系统用户权限运行。权限档位与项目路径校验属于工作流护栏，不能替代操作系统级别的恶意代码沙箱。
- **模型提供商策略**：文件片段、工具输出和对话内容会发送给你所选的模型服务商，接入私密项目前请先确认对应厂商的数据政策。

</details>

---

## 开发与验证

```powershell
npm run check
npm test
```

<details>
<summary><strong>常用构建命令、仓库结构与纯净源码打包（点击展开）</strong></summary>

### 常用命令

| 命令 | 作用 |
| :--- | :--- |
| `npm run build:native` | 构建平台原生执行、文件选择器与 ConPTY/POSIX 终端 helper |
| `npm run build:remote` | 构建 MCP 桥接与远端 Agent runner（`dist/remote/*.mjs`） |
| `npm run build:workbench` | 构建 React 前端（`dist/workbench/`） |
| `npm run build:desktop` | 构建桌面 Host（`dist/native/workbench-host.mjs`）与 Tauri 2 桌面壳 |
| `npm run doctor` | 检查本机运行时与工具链就绪状态 |
| `npm run smoke:desktop` | 在 Windows 或 macOS 上执行隔离桌面冒烟验证 |
| `npm run build:macos` | 为当前 Mac 架构构建实验性 ad-hoc 签名 `.app.zip` |
| `npm run contracts` | 重新生成工具与 API 契约产物 |

> 修改前端后重新执行 `build:workbench`；修改后端/宿主代码后请重新执行 `build:desktop`（及按需 `build:native` / `build:remote`）并重启桌面端生效。

### 仓库目录

```text
packages/contracts/     工具与 API 契约定义
packages/p0-host/       本地文件/命令执行与 SQLite 操作账本
packages/coordinator/   项目、SSH 节点、档案、会话、持久记忆与任务浏览器
packages/swarm/         多 Agent Swarm 讨论板、Worktree 调度与证据审查
packages/squads/        常驻 Squad 编队与主管调度工作流
packages/extensions/    作用域 Skills 与第三方 MCP 服务管理
packages/mcp-bridge/    MCP 到宿主机的桥接层
packages/agent-host/    各厂商 Agent runner 与协议适配
packages/workbench/     React 19 桌面前端
native/                 Rust 原生辅助程序与 Tauri 2 桌面壳
scripts/                构建、打包与验收脚本
tests/                  单元测试、集成测试与真实浏览器测试
```

### 纯净源码导出与高级连接

运行 `npm run package:source -- --output <新目录>`（Windows 可加 `--zip`）可按白名单导出带 `SHA-256` 清单且经敏感信息扫描的纯净源码副本。

高级 `frontend:connect` CLI 需显式指定 SSH 目标参数（`--host`、`--user`、`--remote-root`、`--remote-claude`），附加 `--plan` 可在不建立连接的情况下预览计划。

</details>

---

## 开源协议

**MIT** — Crossnode 源代码及其内置的原创角色插画、状态动画与人物档案卡素材均基于 [MIT 协议](../LICENSE) 开源。

第三方依赖沿用其原有开源协议，详见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。文中提及的产品与公司名称仅用于标示集成能力，不代表官方背书。

---

<p align="center">
  <img src="assets/logo.svg" width="32" height="32" alt="Crossnode" /><br>
  <strong>Crossnode</strong><br>
  <sub>Your agents. Your projects. One workbench.</sub>
</p>
