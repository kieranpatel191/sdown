# sdown 文档中心（L1 导航）

本仓库采用 **L0 → L1 → L2 → L3 渐进披露文档架构**：先用最短篇幅建立全局心智，再按角色（用户、贡献者、AI 编程助手、架构师）按需深入。

---

## 文档分层地图

| 层级 | 文档 | 定位与内容 | 推荐场景 |
|---|---|---|---|
| **L0 门户** | [`../README.md`](../README.md) · [`../README.en.md`](../README.en.md) | 3 分钟了解 `sdown v0.3.0-phase1`、安装方式与隔离运行 | 新用户上手、仓库主页 |
| **L1 索引** | [`docs/README.md`](README.md)（本文档） | 全局文档地图与按角色阅读路径 | 查找任意专题文档 |
| **L2 产品** | [`docs/PRD.md`](PRD.md) | 产品定位、9 大一级工作台、国内平台采集、Phase 1 四大创作闭环、macOS HCI 标准 | 产品评审、需求对齐 |
| **L2 架构** | [`docs/HLD.md`](HLD.md) | Rust/Tauri 分层架构、Local ACP 三模态网关、静默索引、VideoToolbox ASS 压制、视频号解密与代理、双模控制面 | 架构评审、核心模块开发 |
| **L2 接口** | [`docs/CLI_AND_MCP.md`](CLI_AND_MCP.md) | 18 条 CLI 子命令、19 个 MCP 工具 Schema、双模转发机制、客户端接入配置与错误码 | 自动化脚本、AI Agent 集成 |
| **L2 进度** | [`docs/PROGRESS.md`](PROGRESS.md) | 里程碑台账、`v0.3.0-phase1` 验收清单、已知边界与 Phase 2 演进规划 | 版本追踪、发版与复盘 |
| **L2 协作** | [`../AGENTS.md`](../AGENTS.md) · [`../HANDOFF.md`](../HANDOFF.md) | AI 编程红线、隔离开发规范、当前工程交接状态 | 日常开发与交接 |
| **L2 Skill** | [`../skills/sdown/SKILL.md`](../skills/sdown/SKILL.md) | 供外部 AI 助手直接加载的 19 工具操作手册（与 `skills/captae/SKILL.md` 同步） | 接入 Claude / Cursor / Codex / Antigravity |
| **L3 基线** | [`docs/DESIGN.md`](DESIGN.md) | 上游 Captae v0.2.0 底层基线（登录窗口安全模型、打包签名公证、调试开关、跨平台细节） | 排查历史机制或打包签名 |
| **L3 视觉** | [`docs/design/README.md`](design/README.md) · [`docs/MOTION.md`](MOTION.md) | 轻玻璃视觉规范、动效曲线与逐帧时长标定 | UI 与动效打磨 |
| **L3 国际化** | [`docs/I18N.md`](I18N.md) | 8 语种词表结构、`t()`/`tr!` 写法、术语表与校验命令 | 文案新增与翻译校对 |
| **L3 合规** | [`docs/LICENSING.md`](LICENSING.md) · [`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) | AGPL-3.0-or-later 许可边界、子进程调用原则与第三方声明 | 依赖引入与发版审计 |

---

## 按角色快速入口

- **我要直接下载并使用 `sdown`**：读 [`../README.md`](../README.md) → 访问 [sdown.sopc.club](https://sdown.sopc.club)。
- **我要用 CLI 或把 `sdown` 接入 Claude / Cursor / Codex / Antigravity**：读 [`docs/CLI_AND_MCP.md`](CLI_AND_MCP.md) 与 [`../skills/sdown/SKILL.md`](../skills/sdown/SKILL.md)。
- **我要参与代码开发或接手任务**：依次读 [`../AGENTS.md`](../AGENTS.md) → [`../HANDOFF.md`](../HANDOFF.md) → [`docs/HLD.md`](HLD.md) → [`docs/PROGRESS.md`](PROGRESS.md)。
- **我要调整界面样式、文案或打包发版**：分别查阅 [`docs/design/README.md`](design/README.md)、[`docs/MOTION.md`](MOTION.md)、[`docs/I18N.md`](I18N.md) 与 [`docs/DESIGN.md`](DESIGN.md) 第 11–12 节。
