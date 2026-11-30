# sdown

[简体中文](README.md) | English

**Local-first macOS (Apple Silicon) workstation for media acquisition, silent transcript indexing, quote-to-clip editing, WYSIWYG bilingual ASS subtitles, and multi-role AI film breakdown.**

Website: [sdown.sopc.club](https://sdown.sopc.club) · GitHub: [github.com/kieranpatel191/sdown](https://github.com/kieranpatel191/sdown) · Version: `v0.3.0-phase1`

---

## Highlights

### 1. Nine First-Class Workspaces in Three Sidebar Groups
- **Acquire**: `Downloads` (`#/downloads`), `Capture & Sniff` (`#/capture`), `Subscriptions` (`#/subscriptions`)
- **Organize & Studio**: `Library` (`#/library`), `Quotes` (`#/quotes`), `Subtitles` (`#/subtitles`), `AI Breakdown` (`#/studio`)
- **Connect & Extend**: `Browser Extension` (`#/extension`), `AI Assistant` (`#/agent`), anchored by the 3D `EngineOrb` status indicator and `Settings (⌘,)`

### 2. Multi-Engine Web & Chinese Platform Acquisition
- **1,500+ Sites**: Auto-updating signed directory-mode `yt-dlp` + bundled `deno`, `BBDown`, `N_m3u8DL-RE`, `gallery-dl`, `aria2c` / native Rust resumable HTTP engine, and built-in HLS live stream recorder.
- **Xiaohongshu (RedNote)**: Paste messy share text or short links with automatic `xsec_token` retention for watermark-free video, image galleries, and Live Photos.
- **WeChat Channels**: Pure-Rust ISAAC-64 128 KB head decryptor (zero WASM/external binaries) paired with an on-demand selective local HTTPS capture proxy (`127.0.0.1:18888`) that intercepts only Channels traffic, tunnels all other HTTPS natively, and restores system proxy settings unconditionally on stop/exit.
- **Douyin & Smart Paste**: Watermark-free video and `/note/` gallery support, messy share-text sanitization, `?t=` timestamp 60s slice pill, duplicate guard, post-download auto-pipelines (`subs_bilingual` / `burn_bilingual` / `highlights`), and finished-row relay pills.

### 3. Phase 1 Creative Closed Loops
- **Silent Background Indexing (`IdleTranscriptIndexer`)**: Idle-aware Metal GPU `whisper-cli` transcription writes into SQLite `asset_cues` + FTS5 trigram index, surfacing live `已懂 X/Y` progress in the sidebar.
- **Quote-to-Clip (`#/quotes`)**: Instant full-text dialogue search across the entire library with ±3s clip trimming, FCPXML v1.9 timeline export, and 1600px Movie Quote Share Card PNG generation.
- **WYSIWYG Bilingual Subtitles (`#/subtitles`)**: Direct 16:9 on-canvas vertical drag (`marginPct`), 4 cinema presets, >24-char smart line wrapping, 450ms debounced SQLite & FTS5 sync, and hardware-accelerated 1080p ASS burn via Apple VideoToolbox (`h264_videotoolbox` with `libx264` fallback) without re-transcribing, auto-reimported with `parent_id`.
- **Local ACP 3-Modality Gateway & Multi-Role AI Breakdown (`#/studio`)**: GUI-safe local CLI agent discovery (`dsh`, `agy`, `codex`, `claude`, `gemini`, `kimi`, `qwen`, `opencode`, `cursor-agent`, `traecli`, `custom`), independent `textRoute` / `visionRoute` / `imageRoute` routing across 5 real drivers, 7 built-in Master Role Breakdown Skills + custom Skill Workshop CRUD, GFM reports with clickable `▶ MM:SS` seek chips, AI concept frames, 2000px 3×4 Director Contact Sheet PNG, and `.md` export.

### 4. Native macOS HCI & Dual-Mode Automation
- **Native Desktop Ergonomics**: `⌘K` Omni-Command Palette, `Space` QuickLook cinema preview with `I/O` trim, `DropPortal` global magnetic drag-in, native drag-out to Final Cut Pro / Jianying (`start_native_file_drag`), Menu Bar Micro-Island, and collapsible 1-line Getting Started pill.
- **18 CLI Subcommands + 19 MCP Tools**: Automatically detects `~/Library/Application Support/app.sdown.sdown/control.json` — forwards to the live desktop app over `127.0.0.1` HTTP `/v1/call` when running, or runs an in-process `Core` sharing `library.sqlite` when closed.

---

## Quick Start

### Install (macOS Apple Silicon)
1. Download `sdown_<version>_aarch64.dmg` from [sdown.sopc.club](https://sdown.sopc.club) or [GitHub Releases](https://github.com/kieranpatel191/sdown/releases).
2. Drag `sdown.app` into Applications. Core binaries (`yt-dlp`, `deno`, `ffmpeg`, `aria2c`, `whisper-cli`) are bundled.
3. Connect CLI & MCP (see [`docs/CLI_AND_MCP.md`](docs/CLI_AND_MCP.md) for full schemas):
   ```bash
   # Inspect desktop status, Metal Whisper, transcript index, and 3-modality ACP routes
   /Applications/sdown.app/Contents/MacOS/sdown status

   # Register the 19-tool MCP server in Claude Code
   claude mcp add sdown -- /Applications/sdown.app/Contents/MacOS/sdown mcp --stdio
   ```

### Build & Run Isolated Dev Build

Prerequisites: Rust, Node.js, and FFmpeg (plus `aria2` / `yt-dlp` for end-to-end tests).

```bash
# 1. Build desktop frontend, extension popup, and mock UI preview
cd apps/desktop && npm ci && npm run build && npm run build:popup && npm run build:mock

# 2. Build desktop app with an isolated bundle identifier and CLI
cd ../..
TAURI_CONFIG='{"identifier":"app.sdown.dev"}' cargo build -p captae-desktop
cargo build -p captae-cli

# 3. Launch against an isolated data directory
mkdir -p /tmp/sdown-dev/data && echo '{"autoUpdate":false}' > /tmp/sdown-dev/data/settings.json
SDOWN_HOME=/tmp/sdown-dev target/debug/sdown-desktop

# 4. Run core tests and CLI check
cargo test -p captae-core
target/debug/sdown status
```

---

## Documentation (Progressive Disclosure)

| Layer | Document | Scope |
|---|---|---|
| **L1 Hub** | [`docs/README.md`](docs/README.md) | Master documentation map and reading paths |
| **L2 Product** | [`docs/PRD.md`](docs/PRD.md) | `sdown v0.3.0-phase1` positioning, 9-page IA, and 4 creative closed loops |
| **L2 Architecture** | [`docs/HLD.md`](docs/HLD.md) | Rust/Tauri architecture, Local ACP 3-modality gateway, FTS5 indexer, WeChat decryptor, dual-mode control plane |
| **L2 Reference** | [`docs/CLI_AND_MCP.md`](docs/CLI_AND_MCP.md) | All 18 CLI subcommands, 19 MCP tool schemas, client configs, and error codes |
| **L2 Ledger** | [`docs/PROGRESS.md`](docs/PROGRESS.md) | Delivery milestones, verification summary, known limits, and Phase 2 roadmap |
| **L2 Engineering** | [`AGENTS.md`](AGENTS.md) / [`HANDOFF.md`](HANDOFF.md) | AI contributor guidelines, isolated dev rules, and current handoff |
| **L3 Baseline** | [`docs/DESIGN.md`](docs/DESIGN.md) / [`docs/I18N.md`](docs/I18N.md) / [`docs/MOTION.md`](docs/MOTION.md) / [`docs/LICENSING.md`](docs/LICENSING.md) | Upstream v0.2.0 deep internals, 8-language rules, motion curves, and licensing notes |

---

## License & Attribution

Only download, archive, and analyze media you have the legal right to use.

Derived from [sol1560/Captae](https://github.com/sol1560/Captae) under the original [AGPL-3.0-or-later](LICENSE) license.
