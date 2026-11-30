# sdown

简体中文 | [English](README.en.md)

**把全世界都down下来 — 最易用的视频下载工具。**

面向创作者与视频研究者的本地优先 macOS（Apple Silicon）媒体获取、静默台词索引、台词快切、双语字幕与多角色 AI 拉片工作台。

官网下载：[sdown.sopc.club](https://sdown.sopc.club) · 开源仓库：[github.com/kieranpatel191/sdown](https://github.com/kieranpatel191/sdown) · 当前版本：`v0.3.0-phase1`

---

## 核心能力一览

### 1. 9 大一级工作台（3 组导航）
- **获取**：`下载`（`#/downloads`）、`视频号与嗅探`（`#/capture`）、`订阅追更`（`#/subscriptions`）
- **整理与智剪**：`素材库`（`#/library`）、`台词快切`（`#/quotes`）、`双语字幕`（`#/subtitles`）、`AI 拉片`（`#/studio`）
- **连接与扩展**：`浏览器插件`（`#/extension`）、`AI 助手`（`#/agent`），底部集成 3D `EngineOrb` 状态球与 `设置 (⌘,)`

### 2. 全网与国内高频平台原生采集
- **1500+ 站点与多引擎协同**：内置自动验签更新的目录版 `yt-dlp` + `deno`、`BBDown`、`N_m3u8DL-RE`、`gallery-dl`、`aria2c` / Rust 原生断点续传引擎与自研 M3U8 直播录制器。
- **小红书（Xiaohongshu / RedNote）**：直贴中文分享口令或短链，自动保留 `xsec_token`，支持无水印原片视频、无水印图集与实况照片（Live Photo）归档入库。
- **微信视频号（WeChat Channels）**：纯 Rust ISAAC-64 头部解密引擎（零 WASM / 零外链，毫秒解密前 128 KB）+ 选择性本地 HTTPS 捕获代理（`127.0.0.1:18888`，仅拦截视频号流量，其余原生 TCP 透传，停止即恢复系统代理）。
- **抖音 & 智能粘贴增强**：支持抖音无水印视频与 `/note/` 图集、乱码分享文案自动清洗、`?t=` 时间戳 60 秒快切胶囊、全库查重保护、下载后自动流（双语字幕 / 硬压 / 高光）与完成行接力胶囊。

### 3. Phase 1 四大创作闭环
- **静默后台台词索引（`IdleTranscriptIndexer`）**：空闲时自动调用 Apple Silicon Metal GPU `whisper-cli` 转写本地素材，写入 SQLite `asset_cues` 与 FTS5 trigram 全文索引，侧栏实时展示 `已懂 X/Y` 索引进度。
- **台词快切（`#/quotes`）**：跨全库秒级检索任意台词原句，一键裁切 ±3 秒片段、导出 FCPXML v1.9 时间线，或生成 1600px 电影台词分享卡 PNG。
- **所见即所得双语字幕工作台（`#/subtitles`）**：16:9 画布直接拖拽字幕纵坐标（`marginPct`）、4 套电影级排版预设、超过 24 字智能换行、450ms 防抖实时回写 SQLite & FTS5；通过 Apple VideoToolbox（`h264_videotoolbox`，自动回退 `libx264`）免重转写硬压 1080p 双语 ASS 成片并自动回库关联 `parent_id`。
- **本机 ACP 三模态网关 & 多角色 AI 拉片（`#/studio`）**：自动探测本机 CLI 智能体（`dsh`、`agy`、`codex`、`claude`、`gemini`、`kimi`、`qwen`、`opencode`、`cursor-agent`、`traecli` 等），独立配置 `textRoute` / `visionRoute` / `imageRoute` 三模态路由（支持 5 类真实驱动）；内置 7 位大师拉片角色技能 + 自定义 Skill 工坊，输出带可点击 `▶ MM:SS` 时间跳转胶囊的 GFM 报告、AI 概念分镜图、2000px 3×4 导演联系表 PNG 与 `.md` 导出。

### 4. 原生 macOS 交互与自动化双模入口
- **原生桌面体验**：`⌘K` 全局命令面板、`Space` QuickLook 影院级快览与 `I/O` 裁切、`DropPortal` 全局磁吸拖入、原生拖出至 Final Cut Pro / 剪映（`start_native_file_drag`）、菜单栏微岛与单行可折叠「上手指南」。
- **18 条 CLI 命令 + 19 个 MCP 工具**：自动检测 `~/Library/Application Support/app.sdown.sdown/control.json`——桌面端运行时通过 `127.0.0.1` HTTP `/v1/call` 实时同步 UI，关闭时自动降级为进程内 `Core` 共享同一份 `library.sqlite`。

---

## 快速安装与使用

### 正式版（macOS Apple Silicon）
1. 前往 [sdown.sopc.club](https://sdown.sopc.club) 或 [GitHub Releases](https://github.com/kieranpatel191/sdown/releases) 下载最新 `sdown_<version>_aarch64.dmg`。
2. 将 `sdown.app` 拖入「应用程序」，内置 `yt-dlp`、`deno`、`ffmpeg`、`aria2c`、`whisper-cli` 等核心组件，开箱即用。
3. 命令行与 MCP 接入（详情见 [`docs/CLI_AND_MCP.md`](docs/CLI_AND_MCP.md)）：
   ```bash
   # 查看桌面端、Metal Whisper、台词索引与三模态 ACP 状态
   /Applications/sdown.app/Contents/MacOS/sdown status

   # 为 Claude Code 接入 MCP Server（19 个工具）
   claude mcp add sdown -- /Applications/sdown.app/Contents/MacOS/sdown mcp --stdio
   ```

### 本地开发与隔离运行

编译依赖：Rust、Node.js（前端构建）与 FFmpeg（推荐通过 Homebrew 安装 `ffmpeg`、`aria2`、`yt-dlp` 用于端到端测试）。

```bash
# 1. 构建桌面端前端、浏览器扩展面板与无后端演示页
cd apps/desktop && npm ci && npm run build && npm run build:popup && npm run build:mock

# 2. 使用隔离标识编译开发版（避免与正式版单实例锁及数据目录冲突）
cd ../..
TAURI_CONFIG='{"identifier":"app.sdown.dev"}' cargo build -p captae-desktop
cargo build -p captae-cli

# 3. 隔离数据目录启动开发版
mkdir -p /tmp/sdown-dev/data && echo '{"autoUpdate":false}' > /tmp/sdown-dev/data/settings.json
SDOWN_HOME=/tmp/sdown-dev target/debug/sdown-desktop

# 4. 运行核心测试与 CLI
cargo test -p captae-core
target/debug/sdown status
```

---

## 文档导航（渐进披露）

| 层级 | 文档 | 面向读者与内容 |
|---|---|---|
| **L1 索引** | [`docs/README.md`](docs/README.md) | 完整文档地图与阅读路径 |
| **L2 产品** | [`docs/PRD.md`](docs/PRD.md) | `sdown v0.3.0-phase1` 产品定位、9 页工作台与四大创作闭环规格 |
| **L2 架构** | [`docs/HLD.md`](docs/HLD.md) | Rust/Tauri 分层架构、ACP 三模态网关、FTS5 索引、视频号解密与双模控制面 |
| **L2 接口** | [`docs/CLI_AND_MCP.md`](docs/CLI_AND_MCP.md) | 18 条 CLI 命令、19 个 MCP 工具 Schema、客户端配置与错误码参考 |
| **L2 进度** | [`docs/PROGRESS.md`](docs/PROGRESS.md) | 里程碑台账、Phase 1 交付清单、验证状态与 Phase 2 规划 |
| **L2 协作** | [`AGENTS.md`](AGENTS.md) / [`HANDOFF.md`](HANDOFF.md) | AI 编程协作规范、隔离运行纪律与工程交接状态 |
| **L3 基线** | [`docs/DESIGN.md`](docs/DESIGN.md) / [`docs/I18N.md`](docs/I18N.md) / [`docs/MOTION.md`](docs/MOTION.md) / [`docs/LICENSING.md`](docs/LICENSING.md) | 上游基线设计细节、8 语种规范、动效数值与合规说明 |

---

## 许可与致谢

请仅下载、备份与分析你拥有合法权利的内容，并遵守目标站点条款及当地法律法规。

基于 [sol1560/Captae](https://github.com/sol1560/Captae) 二次开发，遵循原项目 [AGPL-3.0-or-later](LICENSE) 开源协议。
