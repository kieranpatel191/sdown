# sdown CLI 与 MCP 接口参考（`v0.3.0-phase1`）

> 本文档是 `sdown` **18 条 CLI 子命令**与 **19 个 MCP 工具**的权威参考。
> 供外部 AI 助手直接加载的英文精简 Skill 位于 [`../skills/sdown/SKILL.md`](../skills/sdown/SKILL.md)（与 `skills/captae/SKILL.md` 1:1 同步）。

---

## 1. 双模运行机制与路径约定

`sdown` 可执行文件在 macOS 安装包内的默认路径为 `/Applications/sdown.app/Contents/MacOS/sdown`（本地源码编译产物为 `target/debug/sdown` 或 `target/release/sdown`）。

- **自动双模切换**：CLI 与 `sdown mcp --stdio` 默认读取 `~/Library/Application Support/app.sdown.sdown/control.json`（可用 `SDOWN_HOME=<dir>` 覆盖数据目录）：
  - **桌面端运行中**：自动通过 `127.0.0.1` HTTP `/v1/call` 转发至桌面端，实时同步下载队列、进度条与「AI 最近做了什么」审计日志。
  - **桌面端未运行**：自动在当前进程内懒加载同一个 `Core` 引擎并共享 `library.sqlite`。
  - `sdown mcp` 可显式传入 `--local`（强制本进程）或 `--remote`（仅转发桌面端）。
- **退出码约定（CLI）**：
  - `0`：成功
  - `1`：执行失败（带 `--json` 时返回结构化错误码 `code` / `fail`）
  - `2`：参数用法错误
  - `3`：链接为播放列表、多视频帖子或分 P 视频，需补充 `--items` 选择条目

---

## 2. 18 条 CLI 子命令一览

### 2.1 获取、解密与素材库（5 条）

| 命令 | 用法与常用选项 | 说明 |
|---|---|---|
| `probe` | `sdown probe <url> [--header 'K: V'] [--json]` | 探测标题、时长、站点、清晰度与体积；播放列表返回全部条目 |
| `download` | `sdown download <url> [--audio] [--format MP4] [--resolution 1080p] [--preset NAME] [--out DIR] [--items 1,3\|all] [--json]` | 下载视频/音频/图集并入库；支持 `--record-live [--max-minutes N]`（首次 `Ctrl-C` 停止并保存，二次直接退出）及 `--sample <MB>` 抽样校验 |
| `import` | `sdown import <file...> [--json]` | 原地导入本地音视频、图片或字幕文件（`.srt`/`.vtt`/`.ass`）入库，不复制原文件 |
| `query` | `sdown query [keyword] [--limit N] [--json]` | 按标题、标签、来源或字幕全文检索素材库（`limit` 1–200，默认 50） |
| `wechat-decrypt` | `sdown wechat-decrypt <file> --key <decode_key> [--len N] [--out <file>]` | 纯 Rust ISAAC-64 解密微信视频号加密视频（默认前 131,072 字节；省略 `--out` 则原地解密） |

### 2.2 双语字幕、台词检索与 AI 拉片（6 条）

| 命令 | 用法与常用选项 | 说明 |
|---|---|---|
| `quotes` | `sdown quotes <keyword> [--limit N] [--asset <id>] [--cut] [--pad 3] [--json]` | 跨全库 FTS5 检索台词时间点；加 `--cut` 按首条命中自动前后扩充 `--pad` 秒裁切片段入库 |
| `cues` | `sdown cues <asset_id\|file> [--save <json_or_srt>] [--json]` | 读取或写回素材的逐句时间轴字幕（支持 JSON 数组/对象、SRT、VTT，自动同步 FTS5） |
| `subtitle` | `sdown subtitle <asset_id\|file> [--source auto\|platform\|whisper] [--lang L] [--translate L] [--bilingual] [--format srt\|vtt\|txt] [--burn] [--ass <file.ass>] [--out <path>] [--json]` | 获取平台字幕或 Metal `whisper-cli` 本地转写、翻译双语字幕；传 `--ass` 直接调用 VideoToolbox 硬件压制 1080p 硬字幕 |
| `skills` | `sdown skills [--json]` | 列出全部内置与用户自定义多角色 AI 拉片技能 |
| `breakdown` | `sdown breakdown <asset_id\|file> [--skill <id>] [--mode skill\|cflim\|highlights] [--start S] [--end E] [--export-md] [--json]` | 运行多角色 Skill 拉片、CFLIM 证据拉片或 AI 高光切片，支持时间范围与 `.md` 报告导出 |
| `acp` | `sdown acp [--inspect <agent_id>] [--json]` | 查看本机探测到的 ACP CLI 智能体、三模态路由与台词索引统计；`--inspect` 深度体检单个 Agent |

### 2.3 桌面联动、MCP 与运维（7 条，合计 18 条子命令）

| 命令 | 用法与常用选项 | 说明 |
|---|---|---|
| `open` | `sdown open [downloads\|capture\|subscriptions\|library\|quotes\|subtitles\|studio\|agent\|extension] [--asset <id>] [--json]` | 唤起或聚焦 `sdown` 桌面端到指定工作台或具体素材 |
| `mcp` | `sdown mcp --stdio [--local \| --remote]` | 启动 JSON-RPC 2.0 over stdio MCP Server（协议版本 `2025-06-18` / `2025-03-26` / `2024-11-05`） |
| `native-host` | `sdown native-host` | Chromium 浏览器插件 Native Messaging 宿主（由浏览器自动拉起） |
| `install-native-host` | `sdown install-native-host [--extension-id ID]` | 为已安装的 Chromium 系浏览器写入 Native Messaging 宿主清单 |
| `update` | `sdown update [--force] [--json]` | 检查官方签名目录版 `yt-dlp` 更新，验签 + SHA256 + 自检通过后原子切换 |
| `engine` | `sdown engine [--health] [--json]` | 查看下载引擎版本、来源与自动更新状态；`--health` 执行自检 |
| `status` | `sdown status [--json]` | 一览桌面端运行态、数据目录、MCP/高级模式、外置工具版本、Metal Whisper 模型、台词索引进度、三模态 ACP 路由与代理状态 |

---

## 3. 19 个 MCP 工具参考

在 `sdown` 桌面端「AI 助手」页面中，可一键启停总开关、精细关闭单个工具（变动时自动推送 `notifications/tools/list_changed`）。调用时使用下表中的 `snake_case` 名称；多数处理类工具同时接受 `asset_id`（推荐）或本地 `path`。

### 3.1 媒体获取与素材库（4 个）
| 工具名 | 读写 | 关键参数 | 返回与用途 |
|---|---|---|---|
| `download` | 写 | `url`（必填）, `resolution`, `format`, `audio_only`, `output_dir`, `preset`, `wait`（默认 `true`）, `items`, `record_live`, `max_minutes`（1–180，默认 10） | 下载全网/国内平台视频、图集或录制直播；多条目返回 `status: "choose"` + `entries` |
| `import_media` | 写 | `paths: string[]`（必填） | 原地导入本地音视频/图片/字幕文件，返回 `{ count, items }` |
| `library_query` | 只读 | `q`, `type`（`video\|audio\|image`）, `source`, `format`, `days`, `since`（`YYYY-MM-DD`）, `tags`, `limit`（默认 20，最大 200） | 检索标题、标签、来源与字幕全文 |
| `library_add_tag` | 写 | `asset_id \| path`, `tags: string[]`（必填） | 为素材添加整理标签 |

### 3.2 字幕、台词检索与双语硬压闭环（5 个）
| 工具名 | 读写 | 关键参数 | 返回与用途 |
|---|---|---|---|
| `subtitle` | 写 | `asset_id \| path`, `source`（`auto\|platform\|whisper`）, `language`, `format`（`srt\|vtt\|txt`）, `translate_to`, `bilingual`, `burn`, `output` | 拉取平台字幕或本地 Metal `whisper-cli` 转写、翻译双语、可选硬压并写入 FTS5 |
| `search_cues` | 只读 | `query`（必填）, `max_per_asset`（默认 5，最大 50） | 跨全库台词原句检索，按 `asset_id` 分组返回精确 `startS` / `endS` |
| `get_cues` | 只读 | `asset_id \| path` | 读取指定素材的逐句时间轴 `[{ start, end, text }]` |
| `save_cues` | 写 | `asset_id \| path`, `cues: [{ start, end, text }]`（必填） | 回写精修/双语字幕（译文与原文用 `\n` 分隔）并实时刷新 FTS5 索引 |
| `burn_ass` | 写 | `asset_id \| path`, `ass_content \| ass_path \| cues` | 免重转写，调用 Apple VideoToolbox（回退 `libx264`）硬压 1080p ASS 字幕 MP4 并回库 |

### 3.3 AI 理解、多角色拉片与生图（5 个）
| 工具名 | 读写 | 关键参数 | 返回与用途 |
|---|---|---|---|
| `share_video` | 写 | `asset_id \| path \| url`, `max_frames`（1–20）, `language` | 生成带时间戳 Markdown 文稿 + 关键帧（MCP 响应直接内联 Base64 图像）与 `bundle_dir` |
| `skills_list` | 只读 | 无 | 列出全部内置 7 大角色与自定义拉片 Skill |
| `analyze_video` | 写 | `asset_id \| path`, `mode`（`skill\|cflim\|highlights`）, `skill_id`（默认 `director-dp`）, `start_s`, `end_s`, `export_markdown` | 执行多角色拉片、CFLIM 证据拉片或 AI 高光切片，持久化 `SkillReport` |
| `generate_image` | 写 | `prompt`（必填）, `reference_path`, `asset_id`, `import_to_library` | 通过 `imageRoute`（Codex 原生生图或 HTTP Image API）生成分镜/概念图 |
| `acp_status` | 只读 | 无 | 查看本机探测的 ACP Agent 列表、三模态路由与后台台词索引进度 `idle_index` |

### 3.4 剪辑与预设工作流（5 个）
| 工具名 | 读写 | 关键参数 | 返回与用途 |
|---|---|---|---|
| `convert` | 写 | `asset_id \| path`, `format`（必填）, `output_dir`, `output` | 转码/无损换封装（MP4/WebM/MOV/ProRes 422/MP3/AAC/FLAC/WAV/PNG/JPG/WebP/AVIF） |
| `trim` | 写 | `asset_id \| path`, `start`（必填）, `end`（必填）, `precise`, `mute`, `height`, `replace_audio`, `output_dir`, `output` | 关键帧快切或帧精准裁切，支持静音、缩分辨率与替换音轨 |
| `concat` | 写 | `inputs: (number \| string)[]`（必填，至少 2 项）, `output_dir` | 按序无损拼接或自动对齐首片段规格重编码合并为 MP4 |
| `preset_list` | 只读 | 无 | 列出允许 AI 调用的用户自定义工作流预设 |
| `preset_run` | 写 | `name`（必填）, `url \| asset_id \| path` | 运行指定预设（传 `url` 从下载开始，传素材则从后处理开始） |

---

## 4. AI 客户端接入示例

### Claude Code
```bash
claude mcp add sdown -- /Applications/sdown.app/Contents/MacOS/sdown mcp --stdio
```

### Claude Desktop / Cursor / 支持标准 MCP 的客户端（JSON）
```json
{
  "mcpServers": {
    "sdown": {
      "command": "/Applications/sdown.app/Contents/MacOS/sdown",
      "args": ["mcp", "--stdio"]
    }
  }
}
```

> 桌面端「AI 助手」页内置一键写入与配置预览，也会自动导出 Skill 文件（内容同 [`skills/sdown/SKILL.md`](../skills/sdown/SKILL.md)）。

---

## 5. 基础模式、高级模式与错误码

- **基础模式（默认）**：仅开放安全的高层参数，严禁覆写已有文件。
- **高级模式（需用户在「AI 助手」页手动开启）**：额外解锁 `download.ytdlp_args`、`download.aria2_args`、`download.aria2_threads`、`convert.ffmpeg_args`、`trim.ffmpeg_args`，以及配合显式 `output` 的 `overwrite: true`（依然禁止覆写源文件本身）。

| 错误码（`error`） | 含义与处理策略 |
|---|---|
| `ACCESS_OFF` / `TOOL_OFF` | 用户关闭了 AI 总开关或单个工具；告知用户，不要重试 |
| `ADVANCED_MODE_OFF` | 基础模式下传入了高级参数；去掉高级参数或提示用户开启高级模式 |
| `BAD_ARGS` / `BAD_OUTPUT` / `OUTPUT_EXISTS` / `OUTPUT_NOT_WRITABLE` | 按 `message` 修正参数或输出路径 |
| `FILE_NOT_FOUND` | 本地文件不存在；先用 `library_query` 核对 `asset_id` 或路径 |
| `DOWNLOAD_FAILED` | 查看细分 `code`（`need_login`, `need_verify`, `drm`, `geo`, `blocked`, `live`, `live_upcoming`, `rate_limited`, `network`, `unsupported`, `unavailable`, `no_media`, `disk`, `tool`, `unknown`）并将 `message` 与 `next` 转告用户 |
| `PRESET_NOT_FOUND` / `PRESET_NOT_ALLOWED` / `PRESET_FAILED` | 先调用 `preset_list` 确认可用预设 |
| `CANCELLED` | 用户在 `sdown` 界面取消了该任务，停止重试 |
