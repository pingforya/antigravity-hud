# Antigravity HUD & Client Enhancement Suite

[![CI](https://github.com/pingforya/antigravity-hud/actions/workflows/ci.yml/badge.svg)](https://github.com/pingforya/antigravity-hud/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/pingforya/antigravity-hud)](https://github.com/pingforya/antigravity-hud/releases) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[简体中文](./README.md) | **English**

Real-time telemetry HUD (topbar token summary capsule + composer context meter), Thinking Chain sidecar inspector, per-chat persona switcher, client memory auto-release patcher, Go backend 1M context & 1 MiB rule budget binary patcher, and optional Simplified Chinese localization modules for Google Antigravity IDE.

> **Standalone `--hud-only` Mode for English / International Users**: All HUD telemetry, Thinking Chain inspection, client memory optimization, and Go 1M context binary patching features work out of the box without [antigravity-chinese](https://github.com/yiheng8023/antigravity-chinese). If `antigravity-chinese` is not cloned locally — or when `--hud-only` is passed explicitly — your client UI remains in English with zero external dictionary dependencies. Set `AGY_HUD_DEFAULT_PERSONA=normal` if you want new chats to default to standard assistant mode without custom persona prompts.

## Screenshots

### HUD Telemetry Overview & Composer Context Capsule
![HUD Telemetry Overview & Composer Context Capsule](docs/images/hud-overview.png)
*Topbar multi-window token summary popover, inline composer context watermark capsule, and per-chat persona switcher*

### Sidecar Telemetry & Thinking Chain Inspector
![Sidecar Telemetry & Thinking Chain Inspector](docs/images/sidecar-thinking.png)
*Auxiliary sidecar panel with live context watermark, step latency breakdown, and full Thinking Chain monitor*

### Offline Simplified Chinese Swarm Board (Optional)
![Offline Simplified Chinese Swarm Board](docs/images/swarm-zh-board.png)
*Optional 100% offline Simplified Chinese localization for the multi-agent Swarm Board*

---

## Key Features

### 1. Topbar Token Capsule
- **Multi-Horizon Usage Breakdown**: Displays live token consumption in a centered topbar capsule across **Today / Last 7 Days / Last 28 Days / All-Time**, broken down by model, cache hit rate, and main session vs. subagent usage.
- **On-Demand IPC Queries**: Reads local session logs and SQLite metadata on demand through Electron main-process IPC without continuous renderer polling overhead.

### 2. Composer Context HUD & Per-Chat Persona Switcher (`packages/hud/`)
- **Inline Composer Footer Capsule** (`.agy-composer-footer`): Displays the active conversation's live context usage (`currentContext / contextLimit` and percentage), cache hit rate, latest generation throughput (`tok/s`), model reasoning vs. tool execution timing split, and compaction count.
- **Isolated Per-Chat Persona Switcher** (`packages/hud/runtime/new-chat-persona.js` + `persona-mode.cjs`):
  - Adds a native-styled capsule selector in the new-chat composer (`hakimi` / `normal`), bound via `StartCascade` request/response correlation and Turn-0 ticket queueing so concurrent new chats across multiple windows never cross-contaminate, while strictly isolating Worker subagents and Side-Question threads.

### 3. Thinking Chain Sidecar Inspector (`packages/hud/plugin/`)
- **Zero-ASAR Standalone Plugin Option**: Deploying `packages/hud/plugin` to `~/.gemini/config/plugins/agy-hud` enables millisecond-level step timing via `hooks.json` (`PreInvocation` / `PostInvocation` / `Stop`) and provides a Sidecar Web UI (`ui.html`) showing context watermarks, top token-consuming steps, and the full Thinking Chain — even without patching `app.asar`.
- **Lightweight Conditional Polling**: Uses `/api/hud/live` with `ETag` (`304 Not Modified`) and automatic pause when hidden, avoiding `EventSource` connection-pool exhaustion.

### 4. In-Memory ASAR Patcher & Client Memory Auto-Release (`packages/asar-patcher/`)
- **Millisecond In-Memory Repacking (`fast-patch.cjs`)**: Parses Chromium Pickle headers directly in memory to rewrite target entries and recompute SHA-256 block integrity hashes without full disk extraction. Preserves `app.asar.unpacked`, maintains a pristine `app.asar.bak` baseline, and swaps atomically with automatic rollback on verification failure.
- **Client Memory Auto-Release (`memory-patch.cjs`)**: Injects soft Go runtime memory defaults (`GOMEMLIMIT=512MiB`, `GOGC=50`) for the backend language server, closes the hidden Splash renderer process once startup completes, and applies two-tier idle hibernation and disposal to background browser tabs while protecting active agent step tabs.
- **Gated Upstream Dictionary Sync (`bg-sync-i18n.cjs`)**: Optionally integrates with `antigravity-chinese` only when the local `HEAD` matches a user-approved commit (`--apply <sha>`), falling back safely to built-in rules otherwise.

### 5. Go Backend 1M Context & 1 MiB Rule Budget Patcher (`packages/backend-1m/`)
- **Cross-Platform Go `pclntab` Symbol Resolution (`backend-patcher.cjs`)**: Pure Node.js binary analyzer and patcher supporting `language_server` / `agy` binaries across Windows PE (`x86_64` / `arm64`), macOS Mach-O (`arm64`), and Linux ELF (`x86_64` / `arm64`).
- **Trampoline Threshold & Rule Budget Expansion**:
  - Raises the default `256,000`-token auto-compaction threshold to a custom limit (default `512,000`, preset `734,000`, or any integer in `256,001..1,048,576`).
  - Expands single rule-file byte cap from `24 KB` to `1 MiB` (`1,048,576` bytes) and total rules/custom config token budget from `20,000` to `131,072` tokens.
- **Verified Reversible Backups**: Saves checksum-verified original binaries and manifests in `~/.gemini/agy-patches` prior to first patch, with one-command lossless restore (`restore-backend`).

### 6. Optional Offline Swarm Board Chinese Patch (`packages/swarm-zh/`)
- **100% Offline Localization**: Optional Simplified Chinese patch for the built-in `swarm_board` sidecar (Overview, Board, Members, Graph, Raw tabs, filters, replay controls, and deterministic Tier-1 protocol badges), managed with SHA-256 manifest verification (`patch-swarm` / `verify-swarm` / `sync-swarm` / `restore-swarm`) and external backups in `~/.gemini/agy-patches/swarm-zh`.

---

## Directory Structure

```text
antigravity/
├── cli.js                                 # Unified cross-platform CLI entry point
├── patch.ps1 / patch.bat                  # Windows interactive one-click patcher (process check + frontend/backend patch)
├── packages/
│   ├── hud/                               # [1] Topbar & composer HUD capsules + Thinking Chain sidecar + persona switcher
│   │   ├── index.cjs                      #     Plugin deployment, ASAR discovery, and preload/IPC bundle assembly
│   │   ├── runtime/                       #     Renderer-injected hud-runtime.js and new-chat-persona.js
│   │   ├── plugin/                        #     Global plugin package agy-hud (plugin.json / hooks.json / scripts / sidecars)
│   │   └── test/                          #     HUD, persona isolation, and sidecar server test suites
│   ├── asar-patcher/                      # [2] In-memory app.asar patcher + memory auto-release + optional i18n sync
│   │   ├── fast-patch.cjs                 #     In-memory ASAR repacking engine & post-write integrity verification
│   │   ├── memory-patch.cjs               #     GOMEMLIMIT=512MiB, Splash teardown, and background tab hibernation patch
│   │   ├── bg-sync-i18n.cjs               #     Read-only fetch & SHA approval gate for optional antigravity-chinese
│   │   ├── paths.cjs                      #     Shared path resolution (supports AGY_CHINESE_ROOT override)
│   │   └── test/                          #     Memory patch unit tests & dry-run ASAR tests
│   ├── swarm-zh/                          # [3] Optional offline Simplified Chinese patch for Swarm Board
│   │   ├── swarm-zh-patch.cjs             #     Patch, SHA-256 verification, sync, and external backup restore engine
│   │   ├── assets/                        #     manifest.json and 7 managed swarm_board files
│   │   └── test/                          #     Patch/translator/UI unit tests and e2e/ Chromium regression suite
│   └── backend-1m/                        # [4] Go backend 1M context & 1 MiB rule budget binary patcher
│       ├── backend-patcher.cjs            #     Cross-platform Go pclntab binary patcher (PE / ELF / Mach-O)
│       └── reference/                     #     Python reference tools (fix_antigravity_context.py, verify_session.py)
├── docs/images/                           # UI preview screenshots
├── package.json
├── README.md / README_EN.md
└── LICENSE
```

---

## Requirements

- **Node.js**: **Node.js >= 22.5** recommended (includes built-in `node:sqlite` for lock-free `.db` session metadata inspection and full test coverage); core plugin and ASAR patcher support **Node.js >= 18.0.0**.
- **Optional Chinese Dictionary Repository (`antigravity-chinese`)**:
  - **Not required for English / international users**: Pass `--hud-only` (or simply run without cloning `antigravity-chinese`) to inject only the HUD capsules, persona switcher, and memory auto-release patches while keeping the client in English.
  - **Optional Chinese UI integration**: If `../antigravity-chinese` exists alongside this repo (or `AGY_CHINESE_ROOT` is set), `cli.js install` and `patch.ps1` can merge Chinese UI translations automatically.

---

## Quick Start & CLI Reference

### Cross-Platform CLI (`cli.js` — Windows / macOS / Linux)

```bash
# 1. Install HUD + memory auto-release in English / standalone mode (close Antigravity first)
node cli.js install --hud-only
node cli.js install --hud-only --path /path/to/Antigravity

# 2. Patch Go backend for 512K / 734K / custom context threshold & 1 MiB rule budget
node cli.js patch-backend --context-limit 512000
node cli.js patch-backend --path /path/to/language_server --context-limit 734000
node cli.js restore-backend

# Alternative: deploy ONLY the standalone hooks + Thinking Chain sidecar plugin (zero app.asar changes)
node cli.js install-plugin

# Inspect plugin, ASAR, Go backend patch status, and live telemetry for the latest session
node cli.js inspect
node cli.js inspect <conversation-uuid> --path /path/to/Antigravity

# View daily / multi-day per-model token usage report
node cli.js daily
node cli.js daily --days 14 --date 2026-11-05

# Full installation (auto-detects optional antigravity-chinese if present)
node cli.js install

# Optional: apply / verify / sync / restore offline Simplified Chinese Swarm Board patch
node cli.js verify-swarm --json
node cli.js patch-swarm
node cli.js sync-swarm
node cli.js restore-swarm

# Show full CLI help
node cli.js --help
```

### Windows One-Click Patcher (`patch.bat` / `patch.ps1`)

Double-click `patch.bat`, or run in PowerShell:

```powershell
.\patch.ps1
```

Common flags:
- `-CustomAsarPath <path>`: Specify a custom Antigravity install directory or `app.asar` path
- `-ContextLimit <tokens>`: Set a custom backend auto-compaction threshold (e.g. `512000` or `734000`, valid range `256001..1048576`)
- `-SkipBackendPatch` / `-RestoreBackend`: Skip Go backend binary patching or restore the original 256K binary
- `-Force` / `-SkipProcessCheck`: Close running client processes non-interactively or skip process detection
- `-ApplyUpdates` / `-NoUpdateCheck`: Apply pending upstream dictionary updates or skip update checks

### npm Scripts

```bash
npm run inspect
npm run daily
npm run install-plugin
npm run install-all
npm run patch-backend
npm run restore-backend
npm run patch-swarm
npm run verify-swarm
npm run sync-swarm
npm run restore-swarm
```

---

## Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `AGY_HUD_DEFAULT_PERSONA` | Default persona for new and untagged chats (`normal` for standard assistant mode, or `hakimi`) | `hakimi` |
| `AGY_HUD_PLUGIN_DIR` | Target directory for global plugin deployment and main-process hot-reload | `~/.gemini/config/plugins/agy-hud` |
| `AGY_HUD_DATA_DIR` | Directory for step timing logs (`timing_*.jsonl`) and per-chat persona state (`persona_*.json`) | `~/.gemini/antigravity/sidecar_data/agy-hud/telemetry/data` |
| `AGY_BRAIN_DIR` | Root directory for Antigravity session transcripts (`brain/`) | `~/.gemini/antigravity/brain` |
| `AGY_HUD_MEMORY_FILE` | Custom path override for `hakimi-memory` prompt file | `assets/hakimi-memory.local.md` or `hakimi-memory.md` inside plugin dir |
| `AGY_HUD_SIDECAR_TOKEN` | Custom auth token for standalone sidecar API mode (host mode reuses `ANTIGRAVITY_SIDECAR_UI_TOKEN`) | Empty (protected by host gateway) |
| `AGY_CHINESE_ROOT` | Custom local path to optional `antigravity-chinese` repository | Auto-detects `../antigravity-chinese` or `../1/antigravity-chinese` |

---

## Security & Privacy Model

1. **Loopback-Only Sidecar (`127.0.0.1`)**: `server.mjs` binds exclusively to an OS-assigned ephemeral loopback port, validates the `Host` header against DNS rebinding attacks, and never emits `Access-Control-Allow-Origin` CORS headers.
2. **Token Authentication & Write Guards**: Sidecar API reads and mutations require a random startup token (`X-Sidecar-Token`), an explicit mutation header (`X-AGY-Persona: 1`), and strict UUID validation on `conversationId` to prevent path traversal.
3. **In-Process Electron IPC Only**: Renderer HUD scripts (`hud-runtime.js` / `new-chat-persona.js`) communicate solely via `ipcRenderer.invoke('agy-hud:*')`. The main process enforces `isTrustedTopSender`, rejecting calls from `<webview>` guests or subframes.
4. **No Redundant Thinking Chain Disk Snapshots**: `hud-hook.cjs` logs lightweight millisecond timestamp events without duplicating full Thinking Chain text into `live_telemetry.json` or `conv_*.json`.
5. **Isolated Local Overrides**: `packages/hud/plugin/assets/hakimi-memory.local.md` is gitignored, and `cli.js install-plugin` preserves existing `.local.md` user files across upgrades.

---

## Testing

Install development dependencies (`jsdom`, `@electron/asar`) and run the test suite (host-dependent checks automatically `[SKIP]` with zero failures in CI environments without a local Antigravity installation):

```bash
npm install
npm test
```

Targeted test commands:

```bash
npm run test:ci
npm run test:hud
npm run test:swarm
npm run test:e2e-swarm
```

---

## License

[MIT](./LICENSE) - Copyright (c) 2026 Antigravity Community
