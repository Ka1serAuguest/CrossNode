<div align="center">

<img src="docs/assets/logo.svg" width="88" height="88" alt="Crossnode Logo" />

# Crossnode

**Your agents. Your projects. One workbench.**

**English (Current)** | [简体中文](./docs/README.zh-CN.md)

Multi-Agent Desktop Workbench · Local & SSH Execution Nodes · Multi-Agent Swarm · Collectible Member Cards · Interactive Task Browser · Native Terminal & Auditable Diffs

[Windows Installer](https://github.com/ATtacK030130/CrossNode/releases/latest) · [Quick Start](#quick-start) · [macOS Preview](docs/MACOS.md) · [v0.3.0 Demo](#visual-overview) · [First Project](#configure-your-first-project) · [Development](#development-and-validation) · [MIT License](LICENSE)

<p>
  <img src="https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20Preview-c96442?style=flat-square&labelColor=171717" alt="Platform: Windows x64 and macOS Preview" />
  <img src="https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20DeepSeek%20%C2%B7%20Antigravity%20%C2%B7%20MiniMax%20%C2%B7%20Grok%20%C2%B7%20ZCode-7c5cc4?style=flat-square&labelColor=171717" alt="Supported Agents" />
  <img src="https://img.shields.io/badge/stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Node%2024-2f8a57?style=flat-square&labelColor=171717" alt="Tech Stack" />
  <img src="https://img.shields.io/badge/bridge-MCP%20%C2%B7%20SSH2%20%C2%B7%20CDP-343434?style=flat-square&labelColor=171717" alt="Protocols: MCP, SSH2, CDP" />
  <img src="https://img.shields.io/badge/version-v0.4.0-c98a1c?style=flat-square&labelColor=171717" alt="Version v0.4.0" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4d4c48?style=flat-square&labelColor=171717" alt="MIT License" /></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.webp" />
  <img src="docs/assets/hero-dark.webp" width="100%" alt="Crossnode — Real three-pane React workbench cycling unified Changes Diff, Live Task Browser, and native xterm.js Terminal" />
</picture>

<sub>Captured directly from Crossnode's real React workbench (Obsidian Dark &amp; Warm Ivory Light) cycling Changes Diff, Live Task Browser, and xterm.js Terminal. All workspaces and repositories shown are fictional.</sub>

</div>

---

> **Crossnode connects local and SSH-connected coding agents to your execution host through one MCP bridge.** Keep conversations beside the files, diffs, terminals, browser previews, and verifiable operation receipts they produce.

## Highlights

- **Seven coding agents** — Work with Claude Code, Codex, DeepSeek Harness, Antigravity, MiniMax Code, Grok, and ZCode in up to four panes. Switch between English, 简体中文, and 繁體中文.
- **Local & SSH remote execution over one MCP bridge** — Separate where an agent runs from where code executes, with pinned `SHA256` SSH host-key verification, optional HTTP CONNECT proxy routing, and strict credential-vault isolation.
- **Multi-agent Swarm in isolated Git worktrees** — Spawn cross-vendor workers into isolated worktrees, coordinate over a shared `@mention` board, inspect live topology and evidence before landing cleanly on `main`.
- **Interactive embedded task browser** — Live CDP screencast (`1x`–`3x` HiDPI), compact ARIA snapshots (`e1`/`e2` refs), atomic `browser_batch` steps, a non-destructive **Element Picker**, and OS-verified local preview ownership.
- **Native PTY terminal & auditable rollback** — Windows ConPTY (`crossnode-terminal`) and macOS POSIX PTY with automatic SSH loopback port-forwarding, paired with SQLite operation receipts (`op_...`) and hash-checked `changes_restore` undo.
- **Cross-session memory & scoped extensions** — Revisioned Markdown memory across `project` / `profile` / `global` scopes, full-text history search over conversations and Swarm decisions, plus per-project Skills and MCP servers.

---

## Visual Overview

### New in v0.3.0 · Edit a follow-up while the agent works

While the agent adds offline reading, you remember a test case. Press **Enter** to queue it. Press **↑** in an empty composer to revise the latest pending message. For a change that affects the current task, press **Alt+Enter** to steer the running turn. If the agent cannot accept the update, it moves to the front of the queue.

![Crossnode showing prompt cache hits, a context breakdown, and a queued test request being revised during a reply](docs/assets/v030-queue-en.webp)

<sub>Recorded on Windows in the v0.3.0 workbench. The project, agent replies, and usage readings are examples. The recording shows the actual queue and keyboard interactions.</sub>

| Where | What you can do |
| --- | --- |
| Overview | Type `/context` to inspect the space used by messages, tools, and memory. Compact the conversation here when `/compact` is supported. |
| Status bar | Check context usage on the ring. Expand it for prompt cache hits, output speed, and available quota. |
| Swarm | Send text, images, or files to one member. Right-click a portrait to see its status and retry a failed member independently. |
| Composer | Choose **+ → Add folder** to reference a path in a local project. On Windows desktop you can also drop a folder into the chat. |
| Settings → Preferences | Choose and preview separate fonts for replies, the interface, and code. |

Crossnode prepares eligible sessions when you reopen a conversation. Startup timing separates submission, acceptance, and execution where the agent reports them. Codex profiles now include per-node connection checks. DeepSeek Harness accepts a native profile directory or a provider JSON file.

### 1. Collectible 3D Member Archive Cards

Explore six interactive card designs inspired by Claude’s ginkgo leaves, the Codex orrery, DeepSeek sonar, Antigravity’s periodic table, the MiniMax voiceprint, and Grok’s orbital motif. Move the pointer to tilt a card and flip it to read the back.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/member-cards-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/member-cards-light.webp" />
    <img src="docs/assets/member-cards-dark.webp" width="100%" alt="Crossnode four real 3D interactive collectible member archive cards: Claude Ginkgo, Codex Celestial, DeepSeek DeepThink, and Antigravity Elements with holographic tilt and flipped collector backs" />
  </picture>
</p>

### 2. Seven agents, one workbench

Each CLI uses its own session adapter. Characters react as agents think, edit, test, and review. You can also import your own animation packs.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents-live-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/agents-live-light.webp" />
    <img src="docs/assets/agents-live-dark.webp" width="100%" alt="Crossnode four-agent live animated roster: Claude Code, Codex, DeepSeek Harness, and Antigravity" />
  </picture>
</p>

| Agent | Provider Adapter | Highlights |
| :--- | :--- | :--- |
| **Claude Code** | `claude` · Native CLI / SDK | Native permission modes, effort & output controls, session fork & interrupt recovery |
| **Codex** | `codex` · App Server | Reasoning effort tiers, fast parallel read-only scouts, live quota tracking |
| **DeepSeek Harness** | `dsh` · Harness CLI | Off / Low / High / Max thinking tiers, full MCP & browser workspace recovery |
| **Antigravity** | `antigravity` · ACP Bridge | Model catalog & quota sync, native steering & subagent compatibility |
| **MiniMax Code** | `minimax` · ACP (`mcode`) | Native steering, `/compact`, voiceprint account card, `~/.minimax` Skills/MCP import |
| **Grok** | `grok` · ACP | Model and account discovery, reasoning effort, quota tracking, and compaction |
| **ZCode** | `zcode` · App Server | BigModel and Z.AI Coding Plan, bring your own API key, live model and effort changes |

<sub>Agent CLIs, provider accounts, and model subscriptions are configured separately. Crossnode never bundles credentials; character illustrations and collectible card artwork are original project assets under MIT and do not imply vendor endorsement.</sub>

### 3. Multi-Agent Swarm Workspace

Fan out complex changes across cross-vendor workers in isolated Git worktrees (`workspace="worktree"`). Track goals and workstreams in **Overview**, follow `@mention` handoffs on the **Board**, inspect live workers in **Members**, and visualize active flows in **Graph** before landing verified diffs on `main`.

Open a member’s conversation to inspect its steps and replies. Send a screenshot directly to the member handling that task. If a task fails, the coordinator can see a short error summary and you can retry just that member.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/swarm-relay-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/swarm-relay-light.webp" />
    <img src="docs/assets/swarm-relay-dark.webp" width="100%" alt="Crossnode real SwarmPane cycling Overview, shared @mention Board, Members in isolated Git worktrees, and live Topology Graph" />
  </picture>
</p>

### 4. Local & SSH Remote Nodes Over One MCP Bridge

Whether an agent runs locally on your desktop or remotely on a cloud Linux box, every file edit, command, terminal, and browser action flows through `crossnode-p0` with verified SSH fingerprints and zero credential exposure to the model.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/nodes-topology-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/nodes-topology-light.svg" />
    <img src="docs/assets/nodes-topology-dark.svg" width="100%" alt="Animated Crossnode execution topology: Desktop Workbench connected through crossnode-p0 MCP Bridge to Local Windows/macOS and SSH Remote Linux/Windows execution nodes" />
  </picture>
</p>

### 5. Warm Ivory & Obsidian Dual Themes (Real Workbench Split)

Built around **The Graphite Dispatch Desk** aesthetic — calm Warm Ivory (`#f0eee6` / `#faf9f5`) for daylight and deep Obsidian (`#0a0a0a` / `#111111`) for focus, paired with semantic Persimmon, Moss, Saffron, and Plum state accents and live `zh` / `en` switching.

<p align="center">
  <img src="docs/assets/themes-and-tools.webp" width="100%" alt="Crossnode 2x Retina split comparison of the real workbench in Warm Ivory Light and Obsidian Dark themes" />
</p>

| Surface | Light · Warm Ivory | Dark · Obsidian | Semantic Accents |
| :--- | :--- | :--- | :--- |
| Canvas / Paper | `#f0eee6` · `#faf9f5` | `#0a0a0a` · `#111111` | Active / Focus: `#c96442` / `#d97757` (Persimmon) |
| Tonal Panel / Hairline | `#f5f3ec` · `#e2dfd5` | `#171717` · `#232323` | Healthy / Done: `#2f8a57` / `#4bb678` (Moss) |
| Primary / Muted Ink | `#141413` · `#696862` | `#ededed` · `#8c8c88` | Review / Wait: `#7c5cc4` · `#c98a1c` (Plum / Saffron) |

---

## Quick Start

> [!NOTE]
> **Windows x64** is the primary release target with signed installer updates. **macOS (`arm64` & `x64`, macOS 13.5+)** ships as an experimental ad-hoc preview build — see [docs/MACOS.md](docs/MACOS.md) for Mac build instructions and Gatekeeper notes.

### Option A · Windows Installer (Recommended)

Download the latest installer from [**Releases**](https://github.com/ATtacK030130/CrossNode/releases/latest). Existing source-build users should review the [data adoption instructions](docs/APP_UPDATES.md) before their first installed launch.

### Option B · macOS Preview (`arm64` & `x64`, macOS 13.5+)

Download `Crossnode_<version>_arm64.app.zip` (Apple Silicon M1–M4) or `Crossnode_<version>_x64.app.zip` (Intel) from [**Releases**](https://github.com/ATtacK030130/CrossNode/releases/latest), unzip it, and move `Crossnode.app` into `/Applications`.

> [!WARNING]
> **First-launch Gatekeeper notice (macOS):** Preview builds are **ad-hoc signed** and not yet Apple-notarized. After unzipping, macOS may block launch with **"Apple could not verify 'Crossnode'"** or **"Crossnode is damaged and can't be opened"** — this is expected Gatekeeper quarantine behavior, not a corrupted download. Allow **only** `Crossnode.app` without disabling Gatekeeper globally:
>
> 1. **Terminal (recommended, also resolves the "damaged" prompt on macOS 15 Sequoia+):**
>    ```sh
>    xattr -dr com.apple.quarantine /Applications/Crossnode.app
>    ```
> 2. **Or via System Settings:** Double-click `Crossnode.app` once to trigger the prompt, then open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway**.
>
> See [docs/MACOS.md](docs/MACOS.md) for full macOS details.

### Option C · Build from Source (Windows)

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
<summary><strong>Prerequisites & browser-mode fallback (click to expand)</strong></summary>

| Requirement | Used for |
| :--- | :--- |
| **Windows**, Git, **Node.js 24.x** (`>=24 <25`) with npm | Source checkout and application runtime |
| **Rust MSVC toolchain** and Cargo (Rust edition 2024) | Native helpers and Tauri 2 desktop shell |
| **Visual Studio Build Tools** (Desktop C++ & Windows SDK) | Native Windows compilation |
| **Microsoft Edge WebView2 Runtime** & **Microsoft Edge** | Desktop shell, live task browser, and browser tests |
| OpenSSH · optional | SSH-connected execution nodes |
| FFmpeg + FFprobe · optional | Local media processing & custom character animation packs |

**Prefer running in your system browser instead of the Tauri desktop shell?**

```powershell
npm run workbench
```

`npm run workbench` starts the local workbench on `127.0.0.1` and opens your default browser.

</details>

---

## Configure Your First Project

**01 · Open a project** — Add a local project directory, or register an SSH execution node and select a remote workspace path.

**02 · Optional SSH proxy routing** — Add a `"host:port"` mapping in `.crossnode/ssh-http-proxies.json` (for example `{"203.0.113.20:22":"http://127.0.0.1:8080"}`). Unlisted destinations connect directly; Crossnode keeps the original host fingerprint and never falls back to a direct dial for a mapped destination.

**03 · Sign in to your agent CLI** — Complete each provider CLI's own authentication (`claude`, `codex`, `dsh`, `agy`, `mcode`, `grok`, or `zcode`) and choose its model inside Crossnode.

**04 · Start working** — Create a conversation, pick your permission mode, and keep chat, diffs, terminal, and task browser side-by-side.

<details>
<summary><strong>Data storage & execution boundaries</strong></summary>

- **Local application state**: Stored outside the repository under `%LOCALAPPDATA%/CrossnodeWorkstation/workbenches/` (Windows) or `~/Library/Application Support/CrossnodeWorkstation/` (macOS). Back up this directory to preserve conversations and settings; never commit it to Git.
- **Operating-system privileges**: Commands execute with your OS user's privileges. Permission scopes and project path checks are workflow guardrails, not an OS sandbox against malicious code running as that same user.
- **Configured providers**: Files, tool outputs, and messages may be sent to your chosen model provider. Review each provider's terms and data policies before connecting private projects.

</details>

---

## Development and Validation

```powershell
npm run check
npm test
```

<details>
<summary><strong>Build scripts, repository map & clean source packaging (click to expand)</strong></summary>

### Key Commands

| Command | Purpose |
| :--- | :--- |
| `npm run build:native` | Platform-native execution, file-picker, and ConPTY/POSIX terminal helpers |
| `npm run build:remote` | MCP bridge and remote agent runners (`dist/remote/*.mjs`) |
| `npm run build:workbench` | React frontend (`dist/workbench/`) |
| `npm run build:desktop` | Desktop host (`dist/native/workbench-host.mjs`) and Tauri 2 shell |
| `npm run doctor` | Check local runtime and CLI tool availability |
| `npm run smoke:desktop` | Isolated native desktop smoke check on Windows or macOS |
| `npm run build:macos` | Experimental ad-hoc signed Mac `.app.zip` for the current architecture |
| `npm run contracts` | Regenerate tool and API contract schemas |

> For frontend edits, rebuild `build:workbench`. For backend/host edits, rebuild `build:desktop` (plus `build:native` / `build:remote` as needed) before restarting.

### Repository Map

```text
packages/contracts/     Tool and API contracts
packages/p0-host/       Local file/command execution and SQLite operation ledger
packages/coordinator/   Projects, SSH nodes, profiles, conversations, memory, and browsers
packages/swarm/         Multi-agent Swarm board, worktree dispatch, and evidence tools
packages/squads/        Persistent Squads and supervisor workflows
packages/extensions/    Scoped Skills and third-party MCP servers
packages/mcp-bridge/    MCP-to-host bridge
packages/agent-host/    Agent runners and provider protocols
packages/workbench/     React 19 desktop frontend
native/                 Rust native helpers and Tauri 2 desktop shell
scripts/                Build, packaging, and acceptance utilities
tests/                  Unit, integration, and real-browser tests
```

### Clean Source Packaging & Advanced CLI

Run `npm run package:source -- --output <new-directory>` (add `--zip` on Windows) to export an allowlisted, secret-scanned source copy with a `SHA-256` manifest.

The advanced `frontend:connect` CLI requires explicit SSH targets (`--host`, `--user`, `--remote-root`, `--remote-claude`); pass `--plan` to inspect without connecting.

</details>

---

## License

**MIT** — Crossnode source code and its included project character illustrations, state animations, and collectible card artwork are licensed under the [MIT License](LICENSE).

Third-party dependencies retain their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Product and company names identify integrations and do not imply endorsement.

---

<p align="center">
  <img src="docs/assets/logo.svg" width="32" height="32" alt="Crossnode" /><br>
  <strong>Crossnode</strong><br>
  <sub>Your agents. Your projects. One workbench.</sub>
</p>
