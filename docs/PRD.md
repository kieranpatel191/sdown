# sdown 产品需求文档（PRD · `v0.3.0-phase1`）

> 版本：`v0.3.0-phase1` · 目标平台：macOS Apple Silicon 桌面端 + 双模 CLI / MCP Server
> 官网：[sdown.sopc.club](https://sdown.sopc.club) · 架构实现见 [`docs/HLD.md`](HLD.md) · 接口细节见 [`docs/CLI_AND_MCP.md`](CLI_AND_MCP.md)

---

## 1. 产品定位与核心价值

`sdown` 是一款**本地优先（Local-First）的媒体获取、台词检索、双语字幕精修与多角色 AI 拉片工作台**。

传统视频下载器止步于「把文件存到本地文件夹」，创作者后续仍需在剪辑软件、语音转写工具、字幕压制器和多个 AI 聊天窗口之间频繁切换。`sdown` 将整条链路收拢进一个轻量的原生桌面工作台与统一的本地 SQLite 素材库，做到：
- **本地隐私**：所有媒体文件、登录态、Whisper 识别、FTS5 索引与拉片报告均落盘在用户本机。
- **即下即懂**：下载完成即可触发静默转写与索引，视频不再是「黑盒文件」，而是可按台词秒级检索、可裁切、可拉片的活素材。
- **人机同构**：用户在桌面端点击的每一项核心能力，外部 AI 助手均可通过 19 个 MCP 工具或 18 条 CLI 命令以同一套引擎驱动。

---

## 2. 信息架构：9 大一级工作台（3 组导航）

侧栏遵循「低噪、直达、无空态装饰」原则，按创作流划分为 3 组共 9 个一级页面，底部常驻 3D `EngineOrb`（引擎/任务状态指示）与 `设置 (⌘,)`：

| 分组 | 页面 | 路由 | 核心职责 |
|---|---|---|---|
| **获取** | `下载` | `#/downloads` | 粘贴链接/分享口令、清晰度与片段选择、并发队列、直播录制、下载后自动流与完成行接力胶囊 |
| **获取** | `视频号与嗅探` | `#/capture` | 微信视频号选择性 HTTPS 捕获代理控制台、实时流列表、清晰度选择与手动 ISAAC-64 解密工具箱 |
| **获取** | `订阅追更` | `#/subscriptions` | 频道/创作者更新追踪与批量入队 |
| **整理与智剪** | `素材库` | `#/library` | 网格/列表管理、标签筛选、QuickLook 影院快览（`I/O` 裁切）、格式转换、拼接与原生拖出至剪辑软件 |
| **整理与智剪** | `台词快切` | `#/quotes` | 全库 FTS5 台词原句检索、±3 秒快切、FCPXML v1.9 导出、1600px 电影台词分享卡 PNG |
| **整理与智剪** | `双语字幕` | `#/subtitles` | 所见即所得 16:9 字幕排版、画布纵坐标拖拽、4 套电影预设、实时回写 FTS5 与 1080p 硬件硬压 |
| **整理与智剪** | `AI 拉片` | `#/studio` | 7 大内置大师拉片角色 + 自定义 Skill 工坊、GFM 报告与 `▶ MM:SS` 时间跳点、AI 概念分镜生图、3×4 导演联系表 PNG |
| **连接与扩展** | `浏览器插件` | `#/extension` | Chromium MV3 插件连接状态、一键安装指引与网页嗅探近期记录 |
| **连接与扩展** | `AI 助手` | `#/agent` | MCP Server 总开关、单工具权限、Basic/Advanced 模式、一键写入配置、实时客户端连接与「AI 最近做了什么」审计日志 |

---

## 3. 核心功能规格

### 3.1 全网与国内高频平台获取
- **多引擎覆盖 1500+ 站点**：支持 `yt-dlp`（官方签名目录版自动更新 + 内置 `deno` 解决 JS 校验）、`BBDown`、`N_m3u8DL-RE`、`gallery-dl`、`aria2c` / Rust 原生断点续传引擎与自研 M3U8 直播录制引擎。
- **小红书（Xiaohongshu / RedNote）原生无水印**：
  - 直接粘贴中文分享口令、`xhslink.com` 短链或完整笔记链接，自动保留 `xsec_token`。
  - 支持无水印视频（优先 `originVideoKey`）、无水印图集与实况照片（Live Photo）归档入库；遇风控自动切入桌面端隐藏 WebView 解析。
- **微信视频号（WeChat Channels）全链路**：
  - 纯 Rust ISAAC-64 头部解密器（前 128 KB），零外部依赖、零 WASM，下载完自动解密入库。
  - 按需启停本地选择性 HTTPS 捕获代理（默认 `127.0.0.1:18888`），仅拦截 `channels.weixin.qq.com` 与 `res.wx.qq.com`，其余流量原生 TCP 透传；停止或退出时无条件恢复系统代理（兼容 Clash/Surge 链式转发）。
- **抖音与智能粘贴增强**：
  - 支持抖音无水印高清视频与 `/note/` 图集下载。
  - 自动清洗中文 App 复制出来的杂乱分享文案；识别 `?t=` 时间戳并提供 60 秒快切胶囊；提供全库查重守卫（已录直播不计入重复）；支持下载后自动触发 `subs_bilingual` / `burn_bilingual` / `highlights` 流水线，以及完成行一键接力胶囊（直达台词/字幕/拉片）。

### 3.2 Phase 1 四大创作闭环

#### 闭环 A：静默后台台词索引（`IdleTranscriptIndexer`）
- **目标**：让用户素材库在无感状态下具备全文台词可检索能力。
- **行为**：桌面端空闲时后台调度 Apple Silicon Metal GPU `whisper-cli` 转写尚未建立索引的音视频，将结果写入 SQLite `asset_cues` 与 FTS5 trigram 索引；通过 `sdown://index-progress` 在侧栏展示 `已懂 X/Y` 徽章，并用 `idle_idx_done` 标记防重复执行。

#### 闭环 B：台词快切（`#/quotes`）
- **目标**：从「记得哪句台词」到「剪出片段或分享金句」控制在 3 步以内。
- **行为**：基于 FTS5 trigram 毫秒级跨全库命中台词时间点 -> 点击即刻定位播放 -> 支持 ±3 秒快切片段入库、导出 Final Cut Pro `FCPXML v1.9` 时间线，或渲染 1600px 电影感台词分享卡 PNG。

#### 闭环 C：所见即所得双语字幕（`#/subtitles`）
- **目标**：免重新转写、所见即所得调校并高速硬压 1080p 双语字幕成片。
- **行为**：
  - 编辑任意单句译文/原文，450ms 防抖调用 `library_save_cues` 同步回写 SQLite 与 FTS5。
  - 16:9 预览画布直接上下拖拽调整字幕纵坐标（`marginPct`），提供 4 套电影排版预设与超过 24 字智能换行。
  - 调用 `task_burn_ass` 通过 Apple VideoToolbox（`h264_videotoolbox`，失败自动回退 `libx264`）压制 1080p ASS 硬字幕 MP4，成片自动回库并关联 `parent_id`。

#### 闭环 D：本机 ACP 三模态网关 & 多角色 AI 拉片（`#/studio`）
- **目标**：直接复用用户本机已安装、已登录的 AI CLI 智能体与视觉/生图能力，零重复配置即可做专业级视频拆解。
- **行为**：
  - 在 `设置 › 字幕与 AI` 中自动探测本机 CLI 智能体（`dsh`、`agy`、`codex`、`claude`、`gemini`、`kimi`、`qwen`、`opencode`、`cursor-agent`、`traecli`、`custom`），独立配置 `textRoute` / `visionRoute` / `imageRoute` 三模态路由。
  - 内置 7 套大师拉片角色（`cflim-evidence`、`director-dp`、`viral-operator`、`screenwriter-beat`、`art-colorist`、`sound-rhythm`、`knowledge-essay`）并开放自定义 Skill 工坊（增删改与恢复出厂）。
  - 输出 GFM 深度拉片报告，自动把文中时间戳渲染为可点击的 `▶ MM:SS` 跳转胶囊；支持按段落/灵感直接触发 AI 概念分镜生图、生成 2000px 3×4 导演联系表 PNG 与导出 `.md` 文件。

### 3.3 原生 macOS 200 分交互标准
- **全局效率**：`⌘K` Omni-Command Palette 全局命令面板、`Space` QuickLook 影院级预览（含 `I/O` 区间裁切）。
- **物理隐喻拖拽**：`DropPortal` 全局磁吸拖入（本地音视频/字幕直接原地导入）、素材库原生拖出至 Final Cut Pro / 剪映（`start_native_file_drag`）。
- **轻量常驻**：菜单栏微岛快速查看任务与唤起窗口；主界面保留 1 行可折叠「上手指南」胶囊，侧栏保持零空态噪音。

---

## 4. 明确非目标与边界（Non-Goals）

- **不绕过 DRM**：遇到 DRM 加密内容（Netflix、Disney+、Spotify 等）明确返回 `drm` 错误码，不提供任何破解逻辑。
- **不自动破解验证码**：遇到人机验证时打开登录/验证窗口交由用户本人完成。
- **不上传隐私数据**：不自建云端媒体存储或账号托管；所有登录态、API Key（`0600` 权限）、媒体和索引仅留存本机。
- **不以牺牲核心可靠度换取跨端进度**：`v0.3.0-phase1` 优先打磨 macOS Apple Silicon 极致体验，Windows/Linux 与移动端保持上游基线，后续阶段按需演进。
