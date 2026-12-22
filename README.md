# NEXUS

**NEXUS** is a standalone, local-first, multi-engine AI Agent Desktop & Web Workbench built with **Rust**, **React / TypeScript**, and **Electron**.

It decouples the workbench host completely from any bundled CLI source tree — external agent engines such as official **Codex CLI** (`codex app-server`) and **Antigravity CLI** (`agy acp`) plug in cleanly as external subprocesses over standard JSON-RPC / ACP protocols, while NEXUS owns the UI, SQLite persistence, approvals, sandboxing, Git review/worktrees, PTY terminals, MCP, Skills, Plugins, Browser automation, Computer Use, and Multi-Agent Orchestration.

---

## Key Capabilities

- **Multi-Engine Runtime & Orchestrator**
  - **Three-Tier Automatic Routing (`auto` default, configurable in Model Settings or via `NEXUS_ENGINE=auto|native|codex`)**:
    - **Antigravity models** → external **Antigravity CLI** (`agy acp`).
    - **OpenAI Native / Codex models** → external **Codex CLI** (`codex app-server`) when installed, with **graceful fallback** to NEXUS's built-in Rust native agent loop when absent.
    - **All other OpenAI-compatible API providers** → **NEXUS Built-in Native Rust Agent Loop** (zero external CLI required, supporting Chat Completions / Responses API streaming deltas, tool calling, approvals, attachments, and live steering).
  - **Multi-Agent Orchestrator (`Run -> Task -> Dispatch`)**: coordinates heterogeneous engines across isolated Git worktrees with blind review, bounded rework loops, line-level human diff annotations, and host-owned Git integration.
  - Multi-provider model manager supporting OpenAI-compatible Chat Completions / Responses APIs and native OpenAI / Antigravity authentication.
- **Rich Workspace & Developer Tools**
  - Built-in CodeMirror editor with multi-file drafts, conflict detection, and Git diff / hunk staging / PR review.
  - Real interactive PTY terminals (`portable-pty`) with scoped read-only Agent inspection.
  - Isolated Git worktree creation, snapshots, preview, and host-controlled merge/archive.
  - Office & rich document artifact preview/editing (Markdown, Mermaid, Math, PDF, XLSX/IronCalc, PPTX, Yjs collaborative drafts).
- **Host-Controlled Safety, Extensibility & Automation**
  - Explicit approval workflows, temporary path/network permission grants, and macOS Seatbelt (`sandbox-exec`) command sandboxing.
  - Native **MCP** client (Streamable HTTP & stdio with elicitation and isolated OAuth token store).
  - Project **Skills**, **SkillHub** integration, declarative **Plugins**, and host-verified **Hooks** (sync/async command, MCP, and model checks).
  - **Browser Automation**: Playwright-backed browser service with live preview, human takeover, multi-tab isolation, and screenshot input.
  - **macOS Computer Use**: explicit per-app permission grants for window inspection and desktop control.
  - **Mobile & Remote Channels**: companion iOS app (`ios/`), outbound-only `task-relay/`, and optional channel integrations.

---

## Repository Structure

```text
nexus/
├── Cargo.toml             # Standalone Rust workspace (zero embedded codex-rs crates)
├── backend/               # Rust HTTP/WS server, orchestrator, runtime adapters, SQLite store
│   ├── src/
│   └── crates/            # Domain crates (artifacts, compat, config, error, events, receipts, sandbox, store, types)
├── web/                   # React + Vite + TypeScript frontend
├── desktop/               # Electron desktop host and packaging scripts
├── browser/               # Playwright browser automation service
├── computer-use/          # macOS native Computer Use helper
├── ios/                   # Companion Swift/iOS app (NexusCore + NexusMobile)
├── task-relay/            # Outbound task relay server
├── evals/                 # Evaluation harnesses
├── docs/                  # Architecture, runtime, desktop, and testing documentation
└── scripts/               # Build, run, and packaging scripts
```

---

## Quick Start

### Prerequisites

- **Rust** toolchain (`1.95.0`, see `rust-toolchain.toml`)
- **Node.js** `22.12+` and `npm`
- **Git**
- *(Optional, for Codex engine chats)* Official **Codex CLI** installed on `PATH` (e.g. `npm i -g @openai/codex`) or specified via `NEXUS_CODEX_BIN=/path/to/codex`
- *(Optional, for Antigravity engine chats)* `agy` CLI installed on `PATH`

### Build & Run (Web Mode)

```bash
# 1. Build backend, web UI, browser service (and macOS helper on Darwin)
./scripts/build.sh

# 2. (Optional) Install Chromium for browser automation
(cd browser && npm run install:browser)

# 3. Start NEXUS server on http://127.0.0.1:8001
./scripts/start.sh
```

For frontend hot-reload development:

```bash
cd web && npm run dev   # http://127.0.0.1:5175 proxying backend :8001
```

### Run & Package Desktop App (Electron)

```bash
./scripts/start-desktop.sh

# Package macOS arm64 desktop app
./scripts/package-desktop.sh release
```

### Backend CLI Options

```bash
nexus [--data DIR] [--workspace DIR] [--web DIST] [--port 8001] [--align-integrations]
```

Environment variables:

- `NEXUS_CODEX_BIN`: Explicit path to the external `codex` CLI binary (falls back to `WORKBENCH_CODEX_BIN` and `PATH`).
- `WORKBENCH_BROWSER_HEADLESS=0`: Show the Chromium window for debugging.
- `WORKBENCH_BROWSER_EXECUTABLE_PATH`: Use a custom Chromium/Chrome executable.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) and `licenses/` for third-party attributions.
