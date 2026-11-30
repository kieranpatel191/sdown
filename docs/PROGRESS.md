# sdown 研发进度与里程碑台账（PROGRESS）

> 本文档追踪 `sdown` 从上游基线演进至 `v0.3.0-phase1` 的真实交付状态、验证覆盖面、已知限制与下阶段路线图。

---

## 1. 版本演进总览

| 里程碑 | 版本 / 标签 | 核心主题 | 状态 |
|---|---|---|---|
| **M0 上游基线** | `Captae v0.2.0` | Tauri 2 + React 19 架构、多引擎下载、登录窗口安全模型、8 语种、MCP 初版、签名公证基线 | 已继承 |
| **M1 国内平台原生增强** | `sdown v0.3.0-alpha` | 品牌与图标重塑、小红书无水印全能、微信视频号纯 Rust ISAAC-64 + 选择性代理、抖音视频与图集、分享文案清洗 | 已完成 |
| **M2 Phase 1 创作闭环** | **`sdown v0.3.0-phase1`** | 9 大工作台、静默 Metal Whisper 索引、台词快切、WYSIWYG 双语 ASS + VideoToolbox 硬压、Local ACP 三模态网关、7 大师拉片与 Skill 工坊、18 CLI + 19 MCP | **已完成（当前）** |
| **M3 Phase 2 规划中** | `sdown v0.4.0`（规划） | 多片段智能混剪时间线、全语种词表收口、跨平台加速适配与扩展 Agent 生态 | 规划中 |

---

## 2. `v0.3.0-phase1` 交付清单

### 获取与平台适配
- [x] `yt-dlp` 目录版自动验签更新 + 内置 `deno`、`BBDown`、`N_m3u8DL-RE`、`gallery-dl`、`aria2c`/Rust 直链、M3U8 直播录制
- [x] 小红书无水印视频、无水印图集与实况照片（Live Photo），保留 `xsec_token`，直连 + 隐藏 WebView 双路径
- [x] 微信视频号纯 Rust ISAAC-64 前 128 KB 解密器 + 选择性本地 HTTPS 代理（`127.0.0.1:18888`）+ 停止/退出自动恢复系统代理
- [x] 抖音无水印视频与 `/note/` 图集、中文分享文案清洗、`?t=` 60 秒快切胶囊、重复守卫、下载后自动流与完成行接力胶囊
- [x] 订阅追更页（`#/subscriptions`）与视频号捕获工作台（`#/capture`）

### Phase 1 四大创作闭环
- [x] **静默后台台词索引**：`IdleTranscriptIndexer` + Apple Silicon Metal GPU `whisper-cli` + SQLite `asset_cues` / FTS5 trigram + `sdown://index-progress`（侧栏 `已懂 X/Y`）+ `idle_idx_done` 防重
- [x] **台词快切（`#/quotes`）**：全库台词秒搜、±3 秒快切、FCPXML v1.9 导出、1600px 电影台词分享卡 PNG
- [x] **所见即所得双语字幕（`#/subtitles`）**：16:9 画布纵坐标拖拽（`marginPct`）、4 套电影预设、>24 字智能换行、450ms 防抖 `library_save_cues`、Apple VideoToolbox（`h264_videotoolbox` / `libx264` 回退）1080p ASS 硬压 + `parent_id` 回库
- [x] **本机 ACP 三模态网关 & AI 拉片（`#/studio`）**：macOS GUI 安全 CLI 探测（11 类 Agent）、`acp-routes.json` 三模态路由（5 类驱动）、`ai-secrets.json`（`0600`）密钥隔离、7 大内置拉片 Skill + 自定义 Skill 工坊、GFM 报告 + 可点击 `▶ MM:SS` 跳转、AI 概念生图、2000px 3×4 导演联系表 PNG 与 `.md` 导出

### 原生 macOS HCI、双模 CLI & MCP、文档与发布卫生
- [x] `⌘K` 全局命令面板、`Space` QuickLook 影院预览 + `I/O` 裁切、`DropPortal` 全局磁吸拖入、`start_native_file_drag` 原生拖出至 Final Cut / 剪映、菜单栏微岛（`tray.rs`）、1 行可折叠上手指南
- [x] 18 条 CLI 子命令 + 19 个 MCP 工具，双模自动切换（`control.json` HTTP `/v1/call` vs 进程内 `Core`）
- [x] `skills/sdown/SKILL.md` 与 `skills/captae/SKILL.md` 1:1 同步覆盖全部 19 工具
- [x] 渐进披露文档体系（L0 `README` / `README.en` → L1 `docs/README` → L2 `PRD/HLD/CLI_AND_MCP/PROGRESS` → L3 基线文档）与 `.gitignore` 大文件/原型隔离

---

## 3. 验证状态摘要

| 验证维度 | 覆盖内容 | 当前状态 |
|---|---|---|
| **Rust 核心与桌面壳** | `cargo test -p captae-core` / `cargo test -p captae-desktop`（引擎、FTS5、ACP 网关、ISAAC-64 解密、路由白名单） | 已验证通过 |
| **前端类型与构建** | `npx tsc --noEmit -p .`、`npm run build`、`npm run build:popup`、`npm run build:mock` | 已验证通过 |
| **macOS 真机闭环** | 9 页导航、下载入库、静默 Whisper 索引、台词搜索快切、双语字幕拖拽与 VideoToolbox 硬压、Local ACP 探测与多角色拉片、CLI / MCP 双模调用 | Apple Silicon 实机验证通过 |
| **发版与分发** | `sdown.sopc.club` 官网分发渠道与 Apple Silicon `.dmg` 打包链 | 已就绪 |
| **多语言严格全量** | `zh-CN` / `en` 为主；其余 6 语种对 Phase 1 新增页的逐条润色 | 待 Phase 2 收口 |
| **Win / Linux / Mobile** | 沿用上游 v0.2.0 基线，Phase 1 新增硬件特性（Metal / VideoToolbox / 原生拖拽）暂聚焦 macOS | 延后至 Phase 2 |

---

## 4. 已知边界与 Phase 2 路线图

### 已知边界
1. **硬件加速平台限制**：`whisper-cli` Metal 后端与 `h264_videotoolbox` 面向 macOS Apple Silicon；非 macOS 路径自动回退 CPU / `libx264`。
2. **微信视频号捕获依赖本机桌面微信**：选择性代理模式需配合 macOS 微信桌面端播放流触发；分享链接直连解析需先在「设置 › 已登录的网站」登录腾讯元宝。
3. **非中英文词表**：Phase 1 新增工作室 UI 文案已覆盖中文与英文，其余 6 语种将在 Phase 2 统一导出校验。

### Phase 2 候选方向
- **智能混剪与多段编排**：从台词快切与 AI 高光结果直接进入可视化多片段排序、转场与一键成片时间线。
- **订阅自动化流水线**：订阅追更新视频自动执行「下载 → 静默转写 → 双语字幕 / 指定拉片 Skill → 归档通知」。
- **跨平台特性对齐**：将 Phase 1 字幕压制（NVENC/VAAPI）与 CLI/MCP 能力平滑扩展到 Windows / Linux。
- **Agent 生态深化**：支持外部工作流以标准 MCP Resources / Prompts 读取拉片报告与时间轴片段。
