# sdown 工程交接文档

> 当前版本：**`v0.3.0-phase1`**（macOS Apple Silicon 桌面端 + 双模 CLI / MCP 工作台）
> 官网：[sdown.sopc.club](https://sdown.sopc.club) · 仓库：[github.com/kieranpatel191/sdown](https://github.com/kieranpatel191/sdown)
> 完整文档索引见 [`docs/README.md`](docs/README.md)；细项规格分拆在 [`docs/PRD.md`](docs/PRD.md)、[`docs/HLD.md`](docs/HLD.md)、[`docs/CLI_AND_MCP.md`](docs/CLI_AND_MCP.md) 与 [`docs/PROGRESS.md`](docs/PROGRESS.md)。

---

## 1. 当前形态

`sdown` 是基于上游 `sol1560/Captae` v0.2.0（AGPL-3.0-or-later）深度演进而来的本地优先媒体采集与 AI 创作工作台。桌面端、CLI、MCP Server 与浏览器插件宿主共享同一个 Rust 核心库（`crates/captae-core`）：

- **桌面端（Tauri 2 + React 19 + TypeScript）**：9 个一级工作台页面分为 3 组侧栏（`获取`：`下载 / 视频号与嗅探 / 订阅追更`；`整理与智剪`：`素材库 / 台词快切 / 双语字幕 / AI 拉片`；`连接与扩展`：`浏览器插件 / AI 助手`），配 3D `EngineOrb` 与 `设置 (⌘,)`。
- **双模命令行 & MCP Server（`sdown` / `crates/captae-cli`）**：提供 **18 条 CLI 子命令**与 **19 个 MCP 工具**；自动检测 `~/Library/Application Support/app.sdown.sdown/control.json`，桌面端运行时经 `127.0.0.1` HTTP `/v1/call` 实时联动 UI，关闭时降级为本进程 `Core` 共享同一份 `library.sqlite`。
- **AI Skill 契约**：`skills/sdown/SKILL.md` 与 `skills/captae/SKILL.md` 已 1:1 同步覆盖全部 19 个工具与推荐闭环工作流。
- **浏览器插件（Chromium MV3）**：保留上游 `extension/` 架构与 React 弹窗产物（`extension/popup/`），联动下载、清晰度探测、登录态透传与直播录制。

---

## 2. Phase 1（`v0.3.0-phase1`）已交付核心闭环

1. **国内高频平台原生获取与增强下载流**
   - 小红书无水印视频 + 图集 + Live Photo（直连 + 隐藏 WebView 兜底 + `xsec_token` 保留）。
   - 微信视频号纯 Rust ISAAC-64 头部解密器（前 128 KB）+ 选择性本地 HTTPS 代理（`127.0.0.1:18888`，仅拦截视频号域名，其余 TCP 透传，停止/退出自动恢复系统代理）。
   - 抖音高清视频 + `/note/` 图集、中文分享文案清洗、`?t=` 60 秒快切胶囊、全库查重守卫、下载后自动流水线（`subs_bilingual` / `burn_bilingual` / `highlights`）与完成行接力胶囊。
   - 多引擎接入：自动更新目录版 `yt-dlp` + `deno`、`BBDown`、`N_m3u8DL-RE`、`gallery-dl`、`aria2c`/Rust 直链、自研 M3U8 引擎。
2. **静默后台台词索引（`IdleTranscriptIndexer`）**
   - 空闲感知调度 Apple Silicon Metal GPU `whisper-cli` 自动转写未索引素材，写入 SQLite `asset_cues` + FTS5 trigram 全文表，经 `sdown://index-progress` 事件推送侧栏 `已懂 X/Y` 徽章，并用 `idle_idx_done` 缓存标记防重复转写。
3. **台词快切闭环（`#/quotes`）**
   - 全库 FTS5 台词全文检索 -> 毫秒跳转原片段 -> ±3 秒快速裁切、FCPXML v1.9 导出、1600px 电影台词分享卡 PNG 生成。
4. **所见即所得双语字幕闭环（`#/subtitles`）**
   - 16:9 画布直接拖拽字幕纵坐标（`marginPct`）、4 套电影级排版预设、超过 24 字智能换行、450ms 防抖 `library_save_cues` 回写 SQLite & FTS5。
   - `task_burn_ass` 通过 Apple VideoToolbox（`h264_videotoolbox`，失败自动回退 `libx264`）直接硬压 1080p 双语 ASS 成片，无需二次转写，成片自动回库并关联 `parent_id`。
5. **本机 ACP 三模态网关 & 多角色 AI 拉片工作台（`#/studio`）**
   - `acp_gateway.rs` 实现 macOS `.app` GUI 沙盒安全的本机 CLI 探测（覆盖 `/opt/homebrew/bin`、`~/.local/node-*/bin`、nvm、fnm、volta、cargo、bun 等），支持 `dsh`、`agy`、`codex`、`claude`、`gemini`、`kimi`、`qwen`、`opencode`、`cursor-agent`、`traecli`、`custom`。
   - 独立三模态路由（`<data>/acp-routes.json`：`textRoute` / `visionRoute` / `imageRoute`）与 5 类执行驱动（ACP JSON-RPC 2.0 stdio、`dsh --profile headless`、`codex exec` + `--image`/`image_generation`、`claude -p`/`gemini -p` 等非交互管道、OpenAI 兼容 HTTP API）；密钥独立存于 `0600` 权限 `<data>/ai-secrets.json`。
   - 7 套内置大师拉片角色（`cflim-evidence`、`director-dp`、`viral-operator`、`screenwriter-beat`、`art-colorist`、`sound-rhythm`、`knowledge-essay`）+ 自定义 Skill 工坊 CRUD（`breakdown-skills.json`）+ GFM 预览（含可点击 `▶ MM:SS` 时间跳点）+ AI 概念生图 + 2000px 3×4 导演联系表 PNG + `.md` 导出。
6. **原生 macOS 200 分交互打磨**
   - `⌘K` 全局命令面板、`Space` QuickLook 影院预览 + `I/O` 裁切、`DropPortal` 全局磁吸拖入、原生拖出至 Final Cut / 剪映（`start_native_file_drag`）、菜单栏微岛（`tray.rs`）、1 行可折叠「上手指南」、无噪音极简侧栏。

---

## 3. 代码目录速览

```text
crates/captae-core/src/      核心库（引擎、SQLite+FTS5、acp_gateway、ai_studio、wechat_channels、xiaohongshu、douyin、mcp、api 等）
crates/captae-cli/src/       sdown CLI（18 条子命令 + 双模 Auto 转发 + MCP stdio + Native Host）
apps/desktop/src-tauri/src/  Tauri 2 壳层（wx_proxy、wow_cmds 静默索引/原生拖拽、acp_cmds、ai_cmds、subs_cmds、tray 等）
apps/desktop/src/pages/      9 大一级 React 页面（Downloads/Capture/Subscriptions/Library/Quotes/Subtitles/Studio/Extension/Agent）
extension/                   Chromium MV3 浏览器插件（popup/ 为构建产物）
skills/sdown/                AI 助手 Skill 定义（19 工具，与 skills/captae/ 同步）
docs/                        渐进披露文档体系（L1 README -> L2 PRD/HLD/CLI_AND_MCP/PROGRESS -> L3 历史基线）
scripts/                     打包、验签、公证、词表校验与许可证汇总脚本
```

---

## 4. 构建、测试与发布流程

### 日常本地构建与隔离运行
```bash
# 前端类型检查与构建
cd apps/desktop && npx tsc --noEmit -p . && npm run build && npm run build:popup && npm run build:mock

# Rust 测试与隔离开发包
cd ../..
cargo test -p captae-core
cargo test -p captae-desktop
TAURI_CONFIG='{"identifier":"app.sdown.dev"}' cargo build -p captae-desktop
cargo build -p captae-cli

# 隔离数据目录运行
mkdir -p /tmp/sdown-dev/data && echo '{"autoUpdate":false}' > /tmp/sdown-dev/data/settings.json
SDOWN_HOME=/tmp/sdown-dev target/debug/sdown-desktop
```

### 版本号与 macOS 打包发布
- 版本号同步四处：`Cargo.toml`（`[workspace.package]`）、`apps/desktop/src-tauri/tauri.conf.json`、`apps/desktop/package.json`、`extension/manifest.json`。
- macOS 签名与公证打包：`scripts/build-release.sh`（拉取 sidecar → `cargo tauri build` → Developer ID 签名与 Apple 公证 → `dmgbuild` → `scripts/check-bundle.sh`）。
- 官网分发与更新：`https://sdown.sopc.club`（发版大文件 `.dmg` / `.zip` 不提交至 Git 仓库，由发布流水线上传分发）。

---

## 5. 已知边界与下阶段重点（Phase 2）

- **平台聚焦**：`v0.3.0-phase1` 的 Metal GPU `whisper-cli`、VideoToolbox 硬件压制与原生拖拽已在 macOS Apple Silicon 完整打通；Windows / Linux 桌面与移动端（`apps/ios`、`apps/android`）仍停留在上游 v0.2.0 基线，将在后续阶段按需跟进。
- **多语言补齐**：Phase 1 新增页面与 AI 工作室文案以简体中文与英文为主，其余 6 种语言词表将在进入全面多语言收尾时批量校验（`python3 scripts/i18n.py check --strict`）。
- **Phase 2 候选方向**：详见 [`docs/PROGRESS.md`](docs/PROGRESS.md)（含多片段智能混剪时间线、跨平台加速适配、订阅自动化规则增强与更多外部 Agent 生态接入）。
- **上游 v0.2.0 历史细节**：登录窗口安全模型、682 条站点回归记录、Win/Linux 打包坑点与旧版迁移细节保留在 [`docs/DESIGN.md`](docs/DESIGN.md) 与 git 历史中。
