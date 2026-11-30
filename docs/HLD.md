# sdown 高层架构设计文档（HLD · `v0.3.0-phase1`）

> 本文档描述 **`sdown v0.3.0-phase1`** 的端到端系统架构、模块职责、关键数据流与安全边界。
> 历史基线机制（登录窗口双 WebView 隔离、macOS 公证与 dmgbuild、Win/Linux 打包细节）见 [`docs/DESIGN.md`](DESIGN.md)。

---

## 1. 系统总体架构

`sdown` 坚持 **单核心库多入口（Single Core, Multi-Surface）** 架构：桌面端、命令行、MCP Server 与 Chromium 浏览器扩展宿主全部复用 `crates/captae-core`，保证 UI 操作与自动化调用在下载策略、入库模型、字幕索引与 AI 拉片上行为完全一致。

```mermaid
flowchart LR
    UI["Desktop UI (React 19 + Vite, 9 Pages)"]
    Ext["Chrome Extension (MV3)"]
    CLI["sdown CLI (18 subcommands)"]
    Agent["External AI Clients (Claude / Cursor / Codex / AGY)"]

    Tauri["Tauri 2 Shell (apps/desktop/src-tauri)"]
    Control["Local Control API (127.0.0.1 + control.json)"]
    Core["Rust Core (crates/captae-core)"]

    DB["SQLite + FTS5 trigram (library.sqlite)"]
    Engines["Media Engines (yt-dlp+deno / BBDown / N_m3u8DL-RE / gallery-dl / aria2c / HLS / ffmpeg / whisper-cli)"]
    ACP["Local ACP 3-Modality Gateway (5 Drivers)"]
    WxProxy["Selective HTTPS Proxy (127.0.0.1:18888)"]

    UI -->|Tauri IPC| Tauri
    Tauri --> Core
    Tauri --> WxProxy
    Tauri --> Control

    Ext -->|Native Messaging| CLI
    Agent -->|MCP stdio JSON-RPC| CLI
    CLI -->|Desktop Running: HTTP /v1/call| Control
    CLI -->|Desktop Closed: In-Process Core| Core

    Core --> DB
    Core --> Engines
    Core --> ACP
```

---

## 2. 分层与模块映射

### 2.1 Rust 核心库（`crates/captae-core/src/`）
| 子系统 | 核心模块 | 职责说明 |
|---|---|---|
| **多引擎采集** | `engine/{ytdlp,bbdown,re,gallery_dl,gallery,aria2,direct,hls,remux,pot}.rs` | 统一路由 1500+ 站点、B 站、M3U8、图集、直链与直播流；统一归类 15 类结构化错误码（`errors.rs`） |
| **国内平台原生解析** | `xiaohongshu.rs`, `wechat_channels.rs`, `douyin.rs`, `detect.rs` | 分享口令清洗、`xsec_token` 保留、小红书无水印视频/图集/Live Photo、微信视频号纯 Rust ISAAC-64 头部解密、抖音视频与 `/note/` 图集 |
| **素材库与检索** | `library.rs`, `subtitle.rs`, `recordings.rs`, `subscriptions.rs` | `library.sqlite` 持久化、`asset_cues` 时间轴表、FTS5 trigram 全文索引（中文免分词）、直播防重与订阅追更 |
| **本地转码与字幕** | `ffmpeg.rs`, `whisper_setup.rs`, `tasks.rs`, `presets.rs` | 硬件加速 ASS 硬字幕烧录（`h264_videotoolbox` + `libx264` 回退）、Metal `whisper-cli` 管理、裁切/拼接/转码与预设流 |
| **AI 与三模态网关** | `acp_gateway.rs`, `ai_studio.rs`, `share.rs` | GUI 安全本机 CLI 探测、三模态路由、5 类执行驱动、7 大内置拉片 Skill + 自定义工坊、CFLIM 证据拉片、高光切片与概念生图 |
| **自动化与控制面** | `agent.rs`, `mcp.rs`, `api.rs`, `native_host.rs` | 19 个 MCP 工具注册与执行、stdio JSON-RPC 2.0、本地 `127.0.0.1` HTTP `/v1/call` 与浏览器 Native Messaging 桥接 |

### 2.2 Tauri 2 桌面外壳（`apps/desktop/src-tauri/src/`）
- **交互与系统集成**：`wow_cmds.rs`（`IdleTranscriptIndexer` 静默索引循环、`sdown://index-progress` 推送、`start_native_file_drag` 原生拖拽、剪贴板文件复制）、`tray.rs`（菜单栏微岛）、`menu.rs`（多语言原生菜单）、`asset_scope.rs`（按需放行本地媒体资产）。
- **捕获与防风控页面**：`wx_proxy.rs`（选择性 HTTPS 代理，仅拦截视频号域名并在退出路径恢复系统代理）、`page_reader.rs` / `sniffer_browser.rs`（隐藏 WebView 读取实时 `__INITIAL_STATE__` 与加密接口）、`login.rs`（隔离登录窗口）。
- **领域 IPC 命令**：`acp_cmds.rs`、`ai_cmds.rs`、`subs_cmds.rs`、`library_cmds.rs`、`task_cmds.rs`、`agent_cmds.rs`、`ext_cmds.rs`。

### 2.3 桌面前端（`apps/desktop/src/`）
- React 19 + Vite + TypeScript，采用轻玻璃设计语言与 affectUI MIT 免费组件。
- 9 个一级页面位于 `pages/{Downloads,Capture,Subscriptions,Library,Quotes,Subtitles,Studio,Extension,Agent}.tsx`，辅以全局 `⌘K` 命令面板、`Space` QuickLook 影院预览、`DropPortal` 磁吸拖入与 3D `EngineOrb`。

---

## 3. 关键子系统设计

### 3.1 静默后台台词索引与 FTS5 台词快切
1. **空闲感知调度**：桌面端在 `wow_cmds.rs` 中维护后台 `IdleTranscriptIndexer`，按空闲窗口扫描库内尚无 `idle_idx_done` 缓存标记的音视频。
2. **原生 Metal GPU 转写**：调用本机/随包 `whisper-cli`（Apple Silicon 启用 Metal GPU 加速 + GGML 模型）生成逐句时间轴。
3. **索引写入与实时反馈**：写入 SQLite `asset_cues` 表并同步 FTS5 trigram 虚拟表；标记 `idle_idx_done = "1"` 避免重复转写；通过 Tauri 事件 `sdown://index-progress` 推送给侧栏显示 `已懂 X/Y`。
4. **跨库秒搜与输出**：`#/quotes` 与 CLI `sdown quotes` / MCP `search_cues` 共享同一 FTS5 查询逻辑（<3 字自动回退 `LIKE`），支持直接 ±3 秒裁切、FCPXML v1.9 生成与 1600px 台词分享卡渲染。

### 3.2 所见即所得双语字幕与 VideoToolbox 硬压闭环
1. **无损时间轴回写**：用户在 `#/subtitles` 编辑单句译文/原文或做 >24 字智能换行时，前端以 450ms 防抖调用 `library_save_cues`（等价 MCP `save_cues`），原子更新 `asset_cues` 与 FTS5。
2. **画布坐标同步**：16:9 预览区拖拽字幕纵坐标实时计算 `marginPct`，连同 4 套电影排版预设直接编译为 1080p 标准 ASS 脚本（无需重新跑语音识别）。
3. **硬件加速压制与谱系关联**：`task_burn_ass`（及 MCP `burn_ass`）在 macOS 优先使用 `h264_videotoolbox` 压制（编码失败时自动降级 `libx264`），输出 MP4 自动入库并写入 `parent_id` 指向源视频。

### 3.3 本地 ACP 三模态网关与多角色 AI 拉片（`acp_gateway.rs` + `ai_studio.rs`）
1. **GUI 沙盒安全探测**：从访达启动的 macOS `.app` 不继承用户的 Shell `PATH`。`scan_extra_bin_dirs` 主动扫描 `/opt/homebrew/bin`、`~/.local/node-*/bin`（优先高版本）、`~/.nvm/versions/node/*/bin`、`~/.fnm/node-versions/*/installation/bin`、`~/.local/bin`、`~/.cargo/bin`、`~/.bun/bin`、`~/.npm-global/bin`、`~/.volta/bin` 等目录，并在启动子进程时注入干净 `PATH`，保证 `#!/usr/bin/env node` 稳定命中。
2. **支持探测的 11 类本机 Agent**：`dsh`、`agy`、`codex`、`claude`、`gemini`、`kimi`、`qwen`、`opencode`、`cursor-agent`、`traecli`、`custom`。
3. **三模态独立路由（`<data>/acp-routes.json`）**：
   - `textRoute`：字幕翻译、润色、纯文本归纳与报告总结。
   - `visionRoute`：多帧抽帧 + 字幕对齐后的多角色视频拉片（`director-dp`、`cflim-evidence`、`viral-operator`、`screenwriter-beat`、`art-colorist`、`sound-rhythm`、`knowledge-essay` + 自定义 `breakdown-skills.json`）。
   - `imageRoute`：概念分镜图生成（支持 `reference_path` 参考图与可选入库）。
4. **5 类真实执行驱动**：
   - **标准 ACP JSON-RPC 2.0 over stdio**：`agy acp`、`kimi acp`、`traecli acp serve` 及自定义 ACP 进程（`agy` 支持 `-p` 极速回退）。
   - **Headless Harness**：`dsh --profile headless --approval-policy never`。
   - **Codex Exec**：原生 `--image` 多帧视觉输入 + `--enable image_generation` 沙盒生图。
   - **非交互 CLI 管道**：`claude -p`、`gemini -p`、`qwen`、`opencode`、`cursor-agent`。
   - **OpenAI 兼容 HTTP API**：支持 Ollama/vLLM（Loopback `127.0.0.1` / `localhost` / `::1` 强制 `no_proxy` 防代理 502）、DeepSeek、DashScope、SiliconFlow、OpenRouter、OpenAI、Gemini，自动剥离思考模型 `<think>...</think>` 区块与代码围栏。

### 3.4 微信视频号纯 Rust 解密与选择性代理
- **纯 Rust ISAAC-64**：`wechat_channels.rs` 原生实现 ISAAC-64 伪随机密钥流，对加密视频前 128 KB（131,072 字节）执行流异或解密，零外部 WASM/Node 依赖，支持原地或另存解密。
- **最小面选择性代理（`wx_proxy.rs`）**：仅当用户主动开启捕获模式时监听 `127.0.0.1:18888`；SNI/Host 仅对 `channels.weixin.qq.com` 与 `res.wx.qq.com` 执行本地解包提取流地址与 `decode_key`，其余全部域名原生 TCP 透传；启动前备份原系统代理（支持串联 Clash/Surge 上游），在停止、窗口关闭及信号退出路径中无条件恢复系统代理。

### 3.5 双模控制面（桌面联动 vs 离线直跑）
- 桌面端启动后在随机本地端口监听 `127.0.0.1`，将端口、随机 Token 与 PID 写入 `~/Library/Application Support/app.sdown.sdown/control.json`（Unix `0600` 权限，可通过 `SDOWN_HOME` 重定向）。
- CLI 与 MCP Server 采用 `Auto` 后端：
  - **桌面端运行中**：经 HTTP `POST /v1/call` 携带 Token 转发至桌面端，队列进度、Toast 与「AI 最近做了什么」审计日志实时同步。
  - **桌面端关闭时**：懒加载进程内 `Core`（`restore: false`，避免覆盖桌面端未完成队列 `queue.json`），直接共享同一份 `library.sqlite` 与 `settings.json`。

---

## 4. 数据目录与安全边界

默认数据目录（macOS）：`~/Library/Application Support/app.sdown.sdown/`（开发隔离时设 `SDOWN_HOME=/tmp/sdown-dev`）。

| 文件 / 目录 | 权限 / 隔离策略 | 用途 |
|---|---|---|
| `library.sqlite` | 本地单文件 SQLite + WAL | 素材元数据、`asset_cues` 字幕表、FTS5 trigram 虚拟表、缓存标记 |
| `settings.json` | 桌面端与 CLI/MCP 共享 | 通用设置、代理、MCP 开关与工具白名单、Whisper 与静默索引开关 |
| `control.json` | `0600`（退出即删） | 本地控制端口与单次启动随机认证 Token |
| `ai-secrets.json` | `0600` 原子写入 | HTTP LLM / Image API Key 隔离存储，状态接口仅返回掩码（如 `sk-…xxxx`） |
| `acp-routes.json` | 本地 JSON | 三模态路由配置（`textRoute` / `visionRoute` / `imageRoute`） |
| `breakdown-skills.json` | 本地 JSON | 用户自定义与覆写的拉片角色技能 |
| `skill-reports/<id>.json` | 本地 JSON | 多角色 AI 拉片报告持久化缓存 |
| `mcp_clients/<pid>.json` | 运行期状态 | 实时追踪已连接的 MCP 客户端名称、版本与最近调用 |

**核心安全红线**：
- 外部 AI 客户端永不可见用户站点 Cookies 与明文 API Key；
- 常规模式下所有导出工具永不覆写已有文件（`OUTPUT_EXISTS`），绝不覆盖源文件；
- 外部下载/转码工具一律子进程调用并追踪整棵进程树，退出或收到 `SIGTERM`/`SIGINT`/`SIGHUP` 时统一 `kill_all()`，不留孤儿进程。
