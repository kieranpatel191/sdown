---
name: sdown
description: Use sdown on the user's computer to download web videos/audio/galleries, import local media, search dialogue quotes across the library, transcribe with Metal-accelerated whisper-cli, edit and burn 1080p bilingual ASS subtitles, cut/join/convert clips, run multi-role AI film breakdown skills, or generate storyboard concept images via Local ACP routing.
---

# sdown

`sdown` is an all-in-one local media acquisition, bilingual subtitle studio, quote search engine, and AI film-breakdown workstation on the user's computer. All media, SQLite FTS5 indexes, and generated assets stay on the user's own disk.

You call it through the MCP server `sdown`, started with `sdown mcp --stdio`. When the `sdown` desktop app is running, calls are forwarded to the live app so queues, task progress, and call logs update in real time; when the desktop app is closed, the CLI process runs the same core engine directly against the shared library.

## Tools

### 1. Media Acquisition & Library

| Tool | When to use it |
|---|---|
| `download` | Save a video, audio, gallery or live stream from YouTube, Bilibili, Xiaohongshu (watermark-free video/gallery/live-photo), Douyin, WeChat Channels, direct links or M3U8 streams. Waits by default (`wait: true`) and returns `path`, `asset_id` and `type` (`video` / `audio` / `image`) |
| `import_media` | Import existing local media or subtitle files (`paths: string[]`) into the `sdown` library in place without copying or moving them. Returns `{ count, items }` |
| `library_query` | Search the local `sdown` library by keyword `q` (matches titles, descriptions, tags, sources and full speech transcripts), filtered by `type`, `source`, `format`, `days`, `since` and `tags` |
| `library_add_tag` | Add organizational tags (`tags: string[]`) to an item in the library |

### 2. Subtitles, Dialogue Search & Bilingual Hardsub Closed Loop

| Tool | When to use it |
|---|---|
| `subtitle` | Fetch platform captions first or transcribe speech locally with native Metal-accelerated `whisper-cli` (GGML models). Exports `srt` / `vtt` / `txt`, supports `translate_to` + `bilingual`, optionally burns subtitles (`burn: true`), and indexes cues into SQLite FTS5 |
| `search_cues` | Full-text dialogue quote search across all indexed videos/audio in the library (`query`, `max_per_asset`), returning exact `startS` / `endS` cue timestamps grouped by `asset_id` |
| `get_cues` | Read timestamped subtitle cues (`{ start, end, text }` in seconds) stored in the library for `asset_id` or `path` |
| `save_cues` | Persist edited, polished or bilingual subtitle cues (`cues: [{ start, end, text }]`) back to the library and update FTS5 search indexes. Separate translated top line and original bottom line with `\n` |
| `burn_ass` | Burn styled 1080p ASS subtitles (`ass_content`, `ass_path`, or `cues` rendered via `sdown`'s bilingual ASS typographic template) into an MP4 using Apple VideoToolbox hardware acceleration on macOS (with automatic `libx264` fallback), importing the burned video into the library |

### 3. AI Understanding, Multi-Role Film Breakdown & Concept Image Generation

| Tool | When to use it |
|---|---|
| `share_video` | Turn a video into AI-ready material: full timestamped Markdown transcript, key frame images (attached directly in MCP responses) and metadata in `bundle_dir` |
| `skills_list` | List all built-in and custom film breakdown skills (`director-dp`, `cflim-evidence`, `viral-operator`, `screenwriter-beat`, `art-colorist`, `sound-rhythm`, `knowledge-essay`, plus user-created skills) |
| `analyze_video` | Run AI Studio analysis on a library video: `mode: "skill"` executes a multi-role Breakdown Skill (`skill_id`, default `"director-dp"`, optional `start_s` / `end_s` and `export_markdown: true`) via Local ACP / Vision route and saves `SkillReport` to `skill-reports/<id>.json`; `mode: "cflim"` runs sliding-window CFLIM evidence breakdown; `mode: "highlights"` extracts standalone viral clip timestamps and scores |
| `generate_image` | Generate a storyboard frame or visual concept image (`prompt`, optional `reference_path`, `asset_id`, `import_to_library`) through `sdown`'s configured Image Route (Local ACP Codex image gen or HTTP Image API) |
| `acp_status` | Inspect detected Local ACP CLI agents (Codex, Claude Code, Antigravity, Gemini CLI, DeepSeek Harness, Kimi Code, Qwen, etc.), active 3-modality routes (`textRoute`, `visionRoute`, `imageRoute`), and background silent transcript index progress (`idle_index`) |

### 4. Editing & Preset Workflows

| Tool | When to use it |
|---|---|
| `convert` | Remux or transcode local video/audio/images (`MP4`, `WebM`, `MOV`, `ProRes 422`, `MP3`, `AAC`, `FLAC`, `WAV`, `PNG`, `JPG`, `WebP`, `AVIF`) |
| `trim` | Cut a clip by `start` and `end` (seconds or `mm:ss` / `hh:mm:ss`), with optional `precise: true`, `mute: true`, `height`, or `replace_audio` |
| `concat` | Join 2+ videos (`inputs`: array of `asset_id` integers or file paths) in playback order, losslessly when codecs/resolutions match or auto-normalized to MP4 |
| `preset_list` / `preset_run` | List or run user-defined multi-step presets allowed for AI use |

Most tools accept either `asset_id` (preferred) or a local `path`. In the `sdown` UI, tools are displayed as `sdown.download`, `sdown.library.query`, `sdown.burn.ass`, etc.; in MCP `tools/call`, invoke them by their snake_case names above.

## Recommended Workflows

- **Check before downloading**: Try `library_query` or `search_cues` first in case the media is already in the user's library.
- **Closed-loop bilingual subtitle polish & burn**:
  1. Run `subtitle` (with `source: "auto"` or `"whisper"`) if the video has no cues yet.
  2. Read cues with `get_cues`, refine terminology / translate into `"Translated Line\nOriginal Line"` cues, and persist with `save_cues`.
  3. Call `burn_ass` (passing `asset_id` and `cues` or custom `ass_content`) to produce a hardware-accelerated hardsub MP4 in the library.
- **Quote-driven supercut**: Search exact spoken lines across all videos with `search_cues`, cut matching segments with `trim` (adding 2–3s padding), and assemble them with `concat`.
- **Multi-role film breakdown**: Call `skills_list` to inspect available lenses, then call `analyze_video` with `mode: "skill"`, `skill_id` (e.g. `"director-dp"` or `"viral-operator"`), and `export_markdown: true`. Follow up with `generate_image` when the user wants visual concept frames.
- **Safe file handling**: Never overwrite existing files in normal mode (`output` fails with `OUTPUT_EXISTS` if taken). Describe saved paths naturally (e.g. “Movies › sdown”) unless the user asks for full paths.

## Playlists and Live Streams

- Multi-video posts, Bilibili multi-part videos, and playlists first return `status: "choose"` with `entries`. Ask which entries the user wants (unless specified), then call `download` again with the same `url` and `items` (`["1", "3"]` or `["all"]`).
- Active live streams fail with `code: "live"` unless `record_live: true` is passed (`max_minutes` defaults to 10, max 180). Upcoming streams return `code: "live_upcoming"` with `startsAt`.

## Basic Mode vs. Advanced Mode

Basic mode is on by default. When the user enables **Advanced mode** on the “AI 助手” page in `sdown`, these extra parameters unlock:

- `download.ytdlp_args` (page URLs), `download.aria2_args` & `download.aria2_threads` (direct file links)
- `convert.ffmpeg_args`, `trim.ffmpeg_args`
- `convert.overwrite`, `trim.overwrite`, `subtitle.overwrite` (with explicit `output`, never overwriting the source file itself)

If rejected with `ADVANCED_MODE_OFF`, tell the user where to enable it and do not retry with advanced flags automatically.

## Common Error Codes

| `error` | Meaning & Next Step |
|---|---|
| `ACCESS_OFF` / `TOOL_OFF` | AI access or this specific tool is turned off in `sdown`; inform the user and do not retry |
| `ADVANCED_MODE_OFF` | Advanced parameters were passed while Basic mode is active; retry without them or ask the user to enable Advanced mode |
| `BAD_ARGS` / `BAD_OUTPUT` / `OUTPUT_EXISTS` / `OUTPUT_NOT_WRITABLE` | Adjust arguments or output path according to `message` |
| `FILE_NOT_FOUND` | Local path does not exist; verify with `library_query` |
| `DOWNLOAD_FAILED` | Inspect `code` (`need_login`, `need_verify`, `drm`, `geo`, `blocked`, `live`, `rate_limited`, `network`, `unsupported`) and relay `message` + `next` to the user |

Every MCP call is logged in “AI 最近做了什么” inside `sdown` for full transparency.
