# sdown · AI 协作与工程指南

> 本文档是 AI 编程助手进入本仓库的入口规范，遵循 **L0 → L1 → L2 → L3** 渐进披露阅读顺序，避免一次性吞入过时基线造成上下文偏移。

## 1. 文档阅读顺序（先读什么）

1. **当前交接与里程碑**：先读 [`HANDOFF.md`](HANDOFF.md) 与 [`docs/PROGRESS.md`](docs/PROGRESS.md)，确认当前版本（`v0.3.0-phase1`）已交付范围与待办边界。
2. **产品与架构设计**：做功能开发前读 [`docs/PRD.md`](docs/PRD.md) 与 [`docs/HLD.md`](docs/HLD.md)；涉及 CLI / MCP 变更读 [`docs/CLI_AND_MCP.md`](docs/CLI_AND_MCP.md) 并保持 `skills/sdown/SKILL.md` 与 `skills/captae/SKILL.md` 同步。
3. **视觉、动效与多语言规范**：
   - 界面视觉：[`docs/design/README.md`](docs/design/README.md)
   - 动效曲线与时长：[`docs/MOTION.md`](docs/MOTION.md)
   - 多语言写法（代码里写简体中文原文，用 `t()` / `tr!` / `tr()` 包裹）：[`docs/I18N.md`](docs/I18N.md)
4. **底层历史基线（按需查阅）**：[`docs/DESIGN.md`](docs/DESIGN.md)（上游 Captae v0.2.0 进程模型、登录窗口安全、打包签名细节）与 [`docs/LICENSING.md`](docs/LICENSING.md)（许可证合规与子进程边界）。

> 注意：Rust Cargo workspace 内部 crate 沿用上游包名（`captae-core`、`captae-cli`、`captae-desktop`），对外产品名、桌面应用、CLI 命令、环境变量与数据目录统一为 `sdown`（`SDOWN_HOME`、`app.sdown.sdown`、`sdown` CLI）。

## 2. 隔离开发与测试红线

- **开发版桌面端必须隔离标识与数据目录**：
  ```bash
  TAURI_CONFIG='{"identifier":"app.sdown.dev"}' cargo build -p captae-desktop
  mkdir -p /tmp/sdown-dev/data && echo '{"autoUpdate":false}' > /tmp/sdown-dev/data/settings.json
  SDOWN_HOME=/tmp/sdown-dev target/debug/sdown-desktop
  ```
  严禁直接运行未隔离的开发版，否则会触发正式版单实例锁、读写用户真实 `~/Library/Application Support/app.sdown.sdown` 数据并覆盖浏览器 Native Messaging 宿主登记。
- **测试防污染开关**：
  - 测试数据目录 `data/settings.json` 固定写 `"autoUpdate": false`。
  - 测试「发给 AI」时设置 `CAPTAE_TEST_NO_CLIPBOARD=1`（兼容环境变量），避免改动系统剪贴板。
  - 在他人正在使用的机器上自动化验收时，按 [`docs/DESIGN.md`](docs/DESIGN.md) 第 11 节使用隐藏窗口模式并正常退出（勿 `kill -9`）。
- **常用本地验证命令**：
  ```bash
  cargo test -p captae-core                        # 核心库单元测试
  cargo test -p captae-desktop                     # 桌面壳层规则与白名单测试
  cd apps/desktop && npx tsc --noEmit -p .         # TypeScript 严格类型检查
  cd apps/desktop && npm run build                 # 生产前端构建
  cd apps/desktop && npm run build:mock            # 无后端演示构建
  cd apps/desktop && npm run build:popup           # 浏览器插件弹窗构建（产物在 extension/popup/）
  python3 scripts/i18n.py check                    # 英文词表对齐检查（发版前加 --strict）
  ```
- **双语 README 与 Skill 同步**：
  - 修改 `README.md` 时同步更新 `README.en.md`（界面术语对齐 `docs/I18N.md`）。
  - 修改 MCP 工具集或参数时，同步更新 `docs/CLI_AND_MCP.md`、`skills/sdown/SKILL.md` 与 `skills/captae/SKILL.md`。

## 3. 仓库卫生与许可证纪律

- **严禁修改 `LICENSE`**：本仓库严格遵循根目录 `LICENSE`（**AGPL-3.0-or-later**），对外公开仓库保持精简清晰的上游归属声明。
- **禁止提交隐私与大体积产物**：
  - 严禁在文档、代码或配置中写入个人主目录绝对路径、API 密钥、私钥或公证凭据（`keys/`、`*.pem`、`*.p8`、`ai-secrets.json` 均已忽略或仅存用户数据目录 `0600`）。
  - 临时视觉原型 `/design-demos/` 与大体积发版包 `/site/downloads/*.dmg`、`/site/downloads/*.zip` 已纳入 `.gitignore`，不得入库。
- **依赖与打包检查**：
  - 依赖变更后运行 `python3 scripts/gen-licenses.py` 更新 `licenses/`。
  - macOS 正式打包使用 `scripts/build-release.sh`（自动 `--remap-path-prefix` 清除本机路径并执行 `scripts/check-bundle.sh`）。

## 4. UI 与跨端约束

- **开源 UI 组件边界**：仅使用免费开源组件（affectUI 免费 MIT 组件、Sonner MIT、Hugeicons Free、Motion、按需 HeroUI 开源版）；付费 Pro 组件库仅作参考，代码绝不入库。
- **桌面交互基线**：保持无空态噪音的极简侧栏、1 行可折叠上手指南、原生拖拽与 QuickLook 体验；视频号 HTTPS 代理必须在停止/崩溃/退出路径中无条件恢复系统代理。
- **移动端参考**：`apps/ios`（SwiftUI Liquid Glass）与 `apps/android`（Compose + `io.github.kyant0:backdrop`）仍属上游跨端框架，当前 `sdown v0.3.0-phase1` 聚焦 macOS Apple Silicon 桌面端与 CLI/MCP 闭环。
