<div align="center">

<p>🌐 &nbsp; <a href="README.md">简体中文</a> &nbsp;·&nbsp; <strong>English</strong></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-en-dark.svg">
  <img src="assets/readme/hero-en-light.svg" alt="Azure Compass — Agent Presets &amp; Context Monitor" width="100%">
</picture>

<p>
  <a href="https://github.com/A16Nights/antigravity-azure-compass/releases"><img src="https://img.shields.io/github/v/release/A16Nights/antigravity-azure-compass?style=flat-square&label=Release&color=60a5fa&labelColor=1e293b" alt="Release"></a>
  <a href="https://github.com/A16Nights/antigravity-azure-compass/stargazers"><img src="https://img.shields.io/github/stars/A16Nights/antigravity-azure-compass?style=flat-square&label=Stars&color=f59e0b&labelColor=1e293b" alt="Stars"></a>
  <img src="https://img.shields.io/badge/Google_Antigravity-Native_Plugin-60a5fa?style=flat-square&labelColor=1e293b" alt="Antigravity">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.0.0-10b981?style=flat-square&labelColor=1e293b" alt="Node.js">
  <img src="https://img.shields.io/badge/Dependencies-Zero-06b6d4?style=flat-square&labelColor=1e293b" alt="Zero Deps">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-6366f1?style=flat-square&labelColor=1e293b" alt="License"></a>
</p>

<p>
  <strong>Azure Compass — Agent Presets &amp; Context Monitor · One-click Agent mode presets, per-turn Token &amp; 5H/weekly quota tracking, lossless global AGENTS.md hot-sync, context &amp; media payload anti-hang guard, and Azure Suite sidebar hub</strong>
</p>

<p>
  <a href="#preview">🖼️ Preview</a> &nbsp;·&nbsp; <a href="#features">✨ Features</a> &nbsp;·&nbsp; <a href="#architecture">🧩 Architecture</a> &nbsp;·&nbsp; <a href="#installation">🚀 Quick Start</a> &nbsp;·&nbsp; <a href="#storage">📂 Storage</a> &nbsp;·&nbsp; <a href="#azure-suite">🌌 Azure Suite</a>
</p>

</div>

Agent mode preset center, real-time context watermark monitor, and global Azure Suite sidebar hub for **Google Antigravity**. Combines **static rules (`rules/AGENTS.md`) + lifecycle hooks (`SessionStart` & `PreInvocation`) + Sidecar/Web UI** to eliminate instruction drift and integrate deeply with **[Soul.md](https://github.com/A16Nights/antigravity-soul-md)**, **[Lanxi Memory](https://github.com/A16Nights/antigravity-lanxi-memory)**, and native `/compact`.

<table>
<tr>
<td width="50%" valign="top">
<h4>🧭 4 Built-in + Custom Presets</h4>
Includes <code>standard</code>, <code>orchestrator</code>, <code>minimal</code>, and <code>review</code> plus unlimited custom presets with optional <code>soul-md</code> persona binding.
</td>
<td width="50%" valign="top">
<h4>🛡️ Smart External-Model Guard</h4>
Built-in <code>external-model-guard</code> injects per-turn anchors only when an external custom model is active—zero extra token overhead on native models.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<h4>📈 Context Telemetry & Media Anti-Hang Guard</h4>
Tracks active <code>transcript.jsonl</code> token fill (55%/72% auto <code>/compact</code>) and post-<code>CHECKPOINT</code> binary media payload (12MB warn / 20MB hard deny) to prevent infinite <code>working</code> hangs.
</td>
<td width="50%" valign="top">
<h4>🎛️ Azure Suite Sidebar Hub</h4>
Lists all installed Azure Suite plugins in one place and lets you toggle each plugin's global Antigravity left-sidebar shortcut independently.
</td>
</tr>
</table>

<h2 id="preview">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-preview-en-dark.svg">
  <img src="assets/readme/sec-preview-en-light.svg" alt="Interface Preview" width="100%">
</picture>
</h2>

<p align="center">
  <a href="assets/readme/preview-panel.png"><img src="assets/readme/preview-panel.png" alt="Azure Compass Panel Preview" width="90%"></a>
  <br><strong>Azure Compass · Mode Presets, Live Context Telemetry &amp; Suite Sidebar Hub</strong>
  <br><sub>External-model PreInvocation toggle, 55%/72% auto /compact monitor, built-in &amp; custom presets, and 9-plugin sidebar toggles</sub>
</p>

<h2 id="features">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-features-en-dark.svg">
  <img src="assets/readme/sec-features-en-light.svg" alt="Feature Overview" width="100%">
</picture>
</h2>

### 1. Four Core Built-in Agent Mode Presets
- **`standard`**: Balanced engineering mode for daily coding, file editing, commands, and documentation.
- **`orchestrator`**: Instructs the primary agent to focus on planning and verification while delegating multi-file searches, >15-line edits, log diagnostics, and text generation to **[External Orchestrator](https://github.com/A16Nights/antigravity-external-orchestrator)**.
- **`minimal`**: Minimizes tool round-trips and prose, going straight to conclusions and essential code.
- **`review`**: Strict read-only code review, architecture audit, and bug hunting—prohibits modifying business files.

### 2. Custom Preset Management (Create / Edit / Delete)
- Click **`＋ New Preset`** in the Custom section to craft your own workflow mode:
  - Configure **Preset ID**, **Display Name**, and **Summary**;
  - Author full **Static Rules** (atomically written to `rules/AGENTS.md` on switch) and a **Per-Turn PreInvocation Anchor**;
  - **Soul.md Persona Binding**: Bind a `soul-md` persona card so switching modes automatically switches the active global persona;
  - Edit anytime or delete safely via an in-panel glass confirmation modal (deleting the active preset smoothly reverts to `standard`).

### 3. Smart External-Model Detection & Anti-Drift Hooks
- **`SessionStart` Anchoring**: Injects active mode boundaries at the start of every new conversation.
- **`PreInvocation` Guard (`external-model-guard`)**: Injects per-turn anchor reinforcement only for external custom models, skipping native Antigravity models automatically to save tokens. Toggleable from the top bar.

### 4. Live API Token Telemetry, Post-`/compact` Rehydration & Media Guard
- **Real API Token Usage, Cache Hit Rate & Auto-Follow**: Reads actual `input_tokens + cache_read_tokens` and KV-Cache hit rate from the latest post-`CHECKPOINT` `PLANNER_RESPONSE` in `transcript.jsonl` (falling back to byte estimation when unavailable). Via native `/preload.js`, the side panel automatically follows the active conversation tab and resets cleanly on `+ New Conversation`.
- **Official Live Model Window Sync & Two-Tier Thresholds**: Defaults to **Auto by Model**, querying Antigravity's local Language Server for the active conversation's live `maxContextTokens` so switching to any model (Gemini / Claude / GPT / future models) stays 100% aligned with Antigravity's native context popover (with local model-table fallback and manual `128k` / `200k` / `256k` / `512k` / `1M` overrides), paired with stage notice (55%) and redline warning (72%).
- **Pre-`/compact` Extraction + Post-`/compact` Lossless Auto-Rehydration**: Distills incremental progress into Lanxi Memory before triggering native `/compact`, and automatically injects a single redacted rehydration block (key bullets, recently modified files, latest verification step, and recent user intents) on the very first turn after any manual or automatic `/compact` without polluting subsequent turns.
- **Media Payload Guard (Anti-`working` Hang Protection)**:
  - **Exact Byte Accounting & `CHECKPOINT` Reset**: Scans user-uploaded (`.user_uploaded/*`) and tool-loaded (`.system_generated/logs/media/*`) images, videos, audio, and PDFs accumulated since the latest `CHECKPOINT`.
  - **Dual-Layer Defense**:
    - **`PreToolUse` Hard Block**: Zero-overhead passthrough for code/text files; blocks oversized single media reads (default `> 10 MB`) or cumulative reads exceeding the redline (default `> 20 MB`) with actionable guidance (compress, delegate to a subagent, or `/compact`).
    - **`PreInvocation` Deduplicated Alerts**: Injects yellow (`12 MB`) / red (`20 MB`) warnings and warns against mid-session model switching when heavy media is loaded (preventing cold cache re-uploads).

### 5. Per-Turn Token Breakdown & Live 5H / Weekly Quota Tracking (New in `v1.5.0`)
- **Pure Native Local Quota Polling (Zero Client Patching)**: Queries Antigravity's local `daemon/hub_*.json` (`RetrieveUserQuotaSummary`, falling back to `GetUserStatus`) to display high-precision **5-hour rolling quota** and **weekly quota** remaining/used percentages and reset countdowns for both **Gemini** and **Claude / GPT** model groups, plus a clickable summary strip on the home monitor card.
- **Exact Per-Turn API Token Accounting**: Splits `transcript.jsonl` by `USER_INPUT` turns to aggregate total tokens, uncached input, KV-Cache reads, output tokens, cache hit rate, LLM/tool call counts, and end-of-turn context peak—available immediately even for historical turns.
- **Automatic Turn-Level Quota Delta Ledger (`PreInvocation` + `Stop`)**: Captures a deduplicated pre-turn quota snapshot on turn entry and settles `Δ5H%` and `ΔWeekly%` on turn end into `~/.gemini/agent-presets/turn-usage-ledger.json` alongside the active preset mode (automatically marks external custom models as `0%` official quota, guards against negative deltas across reset boundaries, and flags concurrent sessions).
- **Dedicated `📈 Quota & Turns` Tab**: Topbar live badge, auto-follow for the active conversation, dropdown switcher for the 25 most recent conversations, ascending/descending sort, one-click Markdown report copy, and safe per-session delta reset.

### 6. Global `AGENTS.md` Editor & Lossless Multi-Session Hot-Sync
- **Dual-Tab In-Panel Editor**: Switch between `🧭 Mode Presets & Monitor` and `📜 Global AGENTS.md`, with `Ctrl+S` save, `Tab` indentation, and symlink-safe writing (resolves real target path without breaking `~/.gemini/config/AGENTS.md` symlinks).
- **24 KB Size Guard & Live Diff Preview**: Tracks exact UTF-8 byte usage against Antigravity's 24 KB native cap with 85% / 100% warnings, plus a built-in zero-dependency line-level Diff preview before saving.
- **Automatic Snapshots & One-Click Rollback**: Automatically keeps up to 20 snapshots in `~/.gemini/agent-presets/agents-snapshots/` on save, rollback, or external edits, with per-snapshot Diff inspection and one-click restore.
- **Zero-Waste Hot-Sync Across All Models**: `SessionStart` and `PreInvocation` track content hashes per conversation for both native and external models—returning empty `{}` (zero tokens, Prompt Cache intact) when unchanged, and injecting the diff summary + latest rules once on the next turn of existing sessions when modified.

### 7. Azure Suite Left-Sidebar Shortcut Hub
- Displays all 10 installed Azure Suite plugins (including Azure Drop) at the bottom of the panel with individual switches to show or hide each plugin's left-sidebar shortcut.

### 8. Unified Azure Suite UI
- **Neko Glass UI & Shared Theme Center**: Dark/light mode, custom glass dropdowns (`AzureSelect`), 6 official theme presets + dual custom pickers + 4 shared custom slots, standalone `Web UI`, and GitHub Release update checks.


### First-Run Interactive Onboarding (`? Guide`)
- **5-Step Walkthrough & Live UI Spotlighting**: Opens automatically on first launch to walk through mode presets, context/media guard, quota & per-turn analytics, global rules editor, and plugin update hub, with one-click spotlight buttons that pulse-highlight the real controls on screen plus a floating return bar.
- **Persisted Across Restarts**: Completion state is stored in `~/.gemini/azure-onboarding.json` (survives sidecar port changes), and can be reopened anytime from the topbar **`? Guide`** button.

<h2 id="architecture">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-arch-en-dark.svg">
  <img src="assets/readme/sec-arch-en-light.svg" alt="How It Works" width="100%">
</picture>
</h2>

```mermaid
flowchart TD
  A["Azure Compass Sidecar"] -->|"Switch Preset"| B["Atomic Write rules/AGENTS.md"]
  A -.->|"Bound Persona"| S["Soul.md Persona Switch"]
  A -->|"Toggle Visibility"| N["~/.gemini/azure-sidebar-nav.json<br/>9-Plugin Sidebar Control"]
  H["SessionStart / PreInvocation"] -->|"external-model-guard"| M{"External Model Active?"}
  M -->|"Yes"| I["Inject Per-Turn Anchor"]
  M -->|"No (Native)"| K["Skip · Zero Overhead"]
  T["Active transcript.jsonl"] -->|"55% / 72% Telemetry"| C["Manual or Auto /compact"]
  T -->|"Post-CHECKPOINT Media"| G["PreToolUse / PreInvocation<br/>12MB Warn · 20MB Hard Block"]
```

<h2 id="installation">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-install-en-dark.svg">
  <img src="assets/readme/sec-install-en-light.svg" alt="Installation & Setup" width="100%">
</picture>
</h2>

> **Prerequisite**: **Node.js >= 22.0.0** (zero third-party npm dependencies, pure native ESM).

### Option 1 · Let Antigravity Install It for You (Recommended)

Copy and send the following prompt directly to Antigravity:

> Please clone `https://github.com/A16Nights/antigravity-azure-compass.git` into my Antigravity global plugins directory as `agent-presets`, verify the directory structure, and tell me once it is ready so I can press `Ctrl+R` to reload.

### Option 2 · Manual Git Clone

```powershell
# Windows (PowerShell)
git clone https://github.com/A16Nights/antigravity-azure-compass.git "$env:USERPROFILE\.gemini\config\plugins\agent-presets"

# macOS / Linux
git clone https://github.com/A16Nights/antigravity-azure-compass.git ~/.gemini/config/plugins/agent-presets
```

Restart or reload Antigravity (`Ctrl+R`), enable **Azure Compass** in **Plugins**, and open it from the left sidebar or right-hand panel.

<h2 id="storage">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-storage-en-dark.svg">
  <img src="assets/readme/sec-storage-en-light.svg" alt="Data & Configuration" width="100%">
</picture>
</h2>

<details open>
<summary><strong>Click to inspect local data paths & shared Azure Suite configs</strong></summary>

<br>

- **Presets & Context Telemetry Config**: `~/.gemini/agent-presets/config.json`
- **Global AGENTS.md Hot-Sync State & Snapshots**: `~/.gemini/agent-presets/agents-sync-state.json`, `~/.gemini/agent-presets/agents-snapshots/`
- **Azure Suite Sidebar Visibility**: `~/.gemini/azure-sidebar-nav.json`
- **Shared Azure Suite Theme**: `~/.gemini/azure-theme.json`

> All user data is isolated from the plugin directory so upgrades never overwrite your custom presets.

</details>

<h2 id="azure-suite">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/sec-suite-en-dark.svg">
  <img src="assets/readme/sec-suite-en-light.svg" alt="Azure Suite Ecosystem" width="100%">
</picture>
</h2>

All **11 Azure Suite plugins** share a unified **Neko Glass UI**, synchronized **Azure Theme Center** (`~/.gemini/azure-theme.json`), and customizable **Sidebar Navigation Hub** (`~/.gemini/azure-sidebar-nav.json`):

| Plugin | Repository | Core Capability |
| --- | --- | --- |
| ✦ **External Orchestrator — Multi-Model Worker Router** | [antigravity-external-orchestrator](https://github.com/A16Nights/antigravity-external-orchestrator) | Multi-provider external worker routing, custom profiles, circuit breaker, live monitor & onboarding guide |
| 🪐 **Azure Orbit — Native Custom Model Mount** | [antigravity-azure-orbit](https://github.com/A16Nights/antigravity-azure-orbit) | Mount external LLM APIs directly into Antigravity's native bottom-left model selector |
| 🧭 **Azure Compass — Agent Presets & Context Monitor** &nbsp;`✦ This Repo` | [antigravity-azure-compass](https://github.com/A16Nights/antigravity-azure-compass) | Agent mode presets, live context telemetry with auto /compact & Azure Suite sidebar hub |
| 🏛️ **Azure Corridor — Conversation & Workspace Manager** | [antigravity-azure-corridor](https://github.com/A16Nights/antigravity-azure-corridor) | Pure-native conversation & workspace sync, FTS5 search, custom quick tags, cross-workspace transfer & onboarding |
| 🌌 **Lanxi Memory — Cognitive Graph Memory** | [antigravity-lanxi-memory](https://github.com/A16Nights/antigravity-lanxi-memory) | 5-layer Markdown cognitive graph, CJK FTS5, tidal forgetting curves & starfield UI |
| 💎 **Soul.md Studio — Persona Cards & Memory** | [antigravity-soul-md](https://github.com/A16Nights/antigravity-soul-md) | Hot-swappable persona cards, workspace binding, external-model anchor & layered memory |
| 💭 **Think-ZH — Chinese Reasoning Switcher** | [antigravity-think-zh](https://github.com/A16Nights/antigravity-think-zh) | Simplified Chinese / English reasoning switcher with dual-channel anti-drift hooks |
| 🔮 **Azure Prism — Chain-of-Thought Translator** | [antigravity-azure-prism](https://github.com/A16Nights/antigravity-azure-prism) | Native MCP App Chain-of-Thought viewer with keyless zero-token MT & LLM translation |
| 🪄 **Azure Wand — Windows Desktop & Web Automation** | [antigravity-azure-wand](https://github.com/A16Nights/antigravity-azure-wand) | Low-intrusion Windows desktop & web automation with 15-state independent AI cursor, pack gallery & importer |
| 🍃 **Azure Drop — Drag-Drop Files & Screenshot Helper** | [antigravity-azure-drop](https://github.com/A16Nights/antigravity-azure-drop) | Zero-`app.asar` drag/paste native mention pills, lossless PNG capture, image thumbnails/lightbox & breadcrumb context menu |
| 🔭 **Azure Lens — Multi-Account Gemini Sidekick** &nbsp;`Beta` | [antigravity-azure-lens](https://github.com/A16Nights/antigravity-azure-lens) | 1:1 native dual-state Gemini sidebar, dual-tab isolation, multi-account auto-detect, in-app modals & MCP research/review |

---

<div align="center">

📄 Released under the <a href="./LICENSE"><strong>MIT License</strong></a> · Crafted for <strong>Google Antigravity</strong>

</div>
