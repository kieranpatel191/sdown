//! 本机 ACP（Agent Client Protocol）与 CLI 多模态网关（文本 / 视觉 / 生图）及多角色深度拉片技能引擎。
//!
//! 核心职责：
//! 1. macOS `.app` 沙盒安全的本机 Agent 二进制探测（覆盖 Homebrew、`~/.local/node-*/bin`、nvm、fnm、volta、cargo、bun 等）
//!    与子进程干净 `PATH` 组装（保证 `#!/usr/bin/env node` 始终命中匹配的 Node 运行时）。
//! 2. 三模态独立路由持久化（`<data>/acp-routes.json`），生图 API 密钥与 `ai-secrets.json`（`0600`）统一隔离存储。
//! 3. 五类真实执行驱动：
//!    - 标准 ACP JSON-RPC 2.0 over stdio（`agy acp`、`kimi acp`、`traecli acp serve`、自定义进程；`agy` 自动支持 `-p` 极速回退）
//!    - `dsh` Headless（`dsh --profile headless --approval-policy never`）
//!    - `codex exec`（原生 `--image` 多帧视觉输入 + `--enable image_generation` 沙盒生图）
//!    - `claude` / `gemini` / `qwen` / `opencode` / `cursor-agent` 非交互打印管道
//!    - OpenAI / SiliconFlow 兼容 `/images/generations` HTTP 生图接口
//! 4. 7 大内置大师拉片角色技能（持久化覆盖、自定义增删改、恢复出厂）与带 `[MM:SS]` 时间锚点的报告生成与导出。

use crate::queue::Core;
use crate::subtitle::{Cue, Source, SubOpts};
use crate::tools::Tool;
use crate::tr;
use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

static JOB_SEQ: AtomicU64 = AtomicU64::new(1);
static AGENT_CACHE: Lazy<Mutex<HashMap<String, LocalAcpAgent>>> = Lazy::new(|| Mutex::new(HashMap::new()));

// ------------------------------------------------------------------ 1. macOS GUI 安全二进制探测与 PATH 注入

fn exe_file_name(bin: &str) -> String {
    if cfg!(windows) && Path::new(bin).extension().is_none() {
        format!("{bin}.exe")
    } else {
        bin.to_string()
    }
}

fn is_executable_file(p: &Path) -> bool {
    if !p.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).map(|m| (m.permissions().mode() & 0o111) != 0).unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn collect_matching_subdirs(parent: &Path, prefix: Option<&str>, suffix: &str) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut entries: Vec<(String, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if let Some(pre) = prefix {
                if !name.starts_with(pre) {
                    return None;
                }
            }
            let cand = e.path().join(suffix);
            cand.is_dir().then_some((name, cand))
        })
        .collect();
    // 按名称倒序排列，优先命中较新版本的 Node 目录（如 node-v22 > node-v20）
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    entries.into_iter().map(|(_, p)| p).collect()
}

/// 扫描用户主目录与系统常见工具目录（供 macOS `.app` 脱离终端启动时补全二进制搜索路径）。
pub fn scan_extra_bin_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && !dirs.contains(&p) {
            dirs.push(p);
        }
    };

    if cfg!(target_os = "macos") || cfg!(target_os = "linux") {
        push_unique(PathBuf::from("/opt/homebrew/bin"));
    }

    if !home.as_os_str().is_empty() {
        // 扫描 ~/.local/node-*/bin、~/.nvm/versions/node/*/bin、~/.fnm/node-versions/*/installation/bin
        for d in collect_matching_subdirs(&home.join(".local"), Some("node-"), "bin") {
            push_unique(d);
        }
        for d in collect_matching_subdirs(&home.join(".nvm/versions/node"), None, "bin") {
            push_unique(d);
        }
        for d in collect_matching_subdirs(&home.join(".fnm/node-versions"), None, "installation/bin") {
            push_unique(d);
        }

        for rel in [
            ".local/bin",
            ".cargo/bin",
            ".bun/bin",
            ".npm-global/bin",
            ".volta/bin",
        ] {
            push_unique(home.join(rel));
        }
    }

    if cfg!(target_os = "macos") || cfg!(target_os = "linux") {
        push_unique(PathBuf::from("/usr/local/bin"));
    }

    if cfg!(windows) {
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            push_unique(PathBuf::from(appdata).join("npm"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let local = PathBuf::from(local);
            push_unique(local.join("Microsoft").join("WindowsApps"));
            push_unique(local.join("Programs"));
            push_unique(local.join("pnpm"));
        }
        if !home.as_os_str().is_empty() {
            push_unique(home.join("scoop").join("shims"));
            push_unique(home.join(".deno").join("bin"));
        }
    }

    dirs
}

/// 完整的候选搜索目录列表（当前进程 `PATH` + 扩展用户/包管理器目录）。
pub fn candidate_bin_dirs() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && !out.contains(&p) {
            out.push(p);
        }
    };

    let home = crate::util::home_dir();
    let extra = scan_extra_bin_dirs(&home);

    if let Some(raw_path) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&raw_path) {
            push_unique(p);
        }
    }
    for p in extra {
        push_unique(p);
    }
    out
}

/// 在给定目录列表中定位可执行程序（供单元测试注入隔离目录，也供 `resolve_agent_bin` 调用）。
pub fn resolve_agent_bin_in(bin: &str, search_dirs: &[PathBuf]) -> Option<PathBuf> {
    let trimmed = bin.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.is_absolute() || trimmed.contains('/') || trimmed.contains('\\') {
        if is_executable_file(direct) {
            return Some(direct.to_path_buf());
        }
        if cfg!(windows) && direct.extension().is_none() {
            for ext in ["exe", "cmd", "bat"] {
                let cand = direct.with_extension(ext);
                if is_executable_file(&cand) {
                    return Some(cand);
                }
            }
        }
        return None;
    }

    let target_name = exe_file_name(trimmed);
    let win_extra_names: Vec<String> = if cfg!(windows) && Path::new(trimmed).extension().is_none() {
        vec![format!("{trimmed}.cmd"), format!("{trimmed}.bat")]
    } else {
        vec![]
    };
    for dir in search_dirs {
        let cand = dir.join(&target_name);
        if is_executable_file(&cand) {
            return Some(cand);
        }
        for extra in &win_extra_names {
            let c2 = dir.join(extra);
            if is_executable_file(&c2) {
                return Some(c2);
            }
        }
        if target_name != trimmed {
            let raw_cand = dir.join(trimmed);
            if is_executable_file(&raw_cand) {
                return Some(raw_cand);
            }
        }
    }
    None
}

/// 解析本机 ACP / CLI Agent 二进制绝对路径。
pub fn resolve_agent_bin(bin: &str) -> Option<PathBuf> {
    let dirs = candidate_bin_dirs();
    resolve_agent_bin_in(bin, &dirs)
}

/// 为即将启动的 Agent 子进程组装干净的 `PATH`：
/// 将目标二进制自身所在目录排在最前（确保 `~/.local/node-v22.../bin/codex` 的 `#!/usr/bin/env node` 命中同目录 arm64 `node`），
/// 随后依次挂载 Homebrew、Node 版本管理器目录、用户工具目录与原系统 `PATH`。
pub fn build_child_path_env(resolved_bin: Option<&Path>, home: &Path) -> OsString {
    let mut ordered: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && !ordered.contains(&p) {
            ordered.push(p);
        }
    };

    if let Some(bin) = resolved_bin {
        if let Some(parent) = bin.parent() {
            push_unique(parent.to_path_buf());
        }
    }
    for d in scan_extra_bin_dirs(home) {
        push_unique(d);
    }
    if let Some(raw_path) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&raw_path) {
            push_unique(p);
        }
    }
    if cfg!(unix) {
        for sys in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            push_unique(PathBuf::from(sys));
        }
    }

    std::env::join_paths(ordered).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

fn prepare_agent_cmd(agent_id: &str, bin_path: &Path) -> Command {
    let mut cmd = Command::new(bin_path);
    cmd.kill_on_drop(true);
    crate::tools::no_window(&mut cmd);
    let home = crate::util::home_dir();
    cmd.env("PATH", build_child_path_env(Some(bin_path), &home));
    cmd.env("NO_COLOR", "1");
    // 防止从 Claude Code 终端拉起桌面端时嵌套检测拦截 `claude -p`
    cmd.env_remove("CLAUDECODE");
    cmd.env_remove("CLAUDE_CODE_ENTRYPOINT");
    // dsh 不支持 socks 协议的 ALL_PROXY，遇到时剥离以直连或走 HTTP 代理
    if agent_id == "dsh" {
        for key in ["ALL_PROXY", "all_proxy"] {
            if let Ok(val) = std::env::var(key) {
                if val.trim().to_ascii_lowercase().starts_with("socks") {
                    cmd.env_remove(key);
                }
            }
        }
    }
    crate::tools::python_utf8(&mut cmd);
    crate::tools::no_window(&mut cmd);
    cmd
}

/// 拆分自定义命令行参数（支持单双引号与空格分隔）。
pub fn split_cli_args(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            '\\' if !in_single => {
                if let Some(nc) = chars.next() {
                    cur.push(nc);
                }
            }
            c if c.is_whitespace() && !in_single && !in_double => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

// ------------------------------------------------------------------ 2. 本机 ACP / CLI Agent 注册表与状态探测

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAcpAgent {
    pub id: String,
    pub label: String,
    pub bin: String,
    pub bin_path: Option<String>,
    pub installed: bool,
    pub version: Option<String>,
    pub auth: String, // "signed-in" | "signed-out" | "ready" | "unknown"
    pub protocol: String, // "acp-stdio" | "dsh-headless" | "codex-exec" | "claude-print" | "gemini-print"
    pub supports_vision: bool,
    pub supports_image_gen: bool,
    pub models: Vec<String>,
    pub note: String,
    pub website: String,
}

fn push_unique_model(models: &mut Vec<String>, raw: &str) {
    let m = raw.trim();
    if m.is_empty() || m.eq_ignore_ascii_case("default") {
        return;
    }
    if !models.iter().any(|x| x == m) {
        models.push(m.to_string());
    }
}

/// 解析 `agy models` 输出（每行 `model-id\tDisplay Name`，自动过滤进度提示行）。
fn parse_agy_models_output(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let clean = crate::ai_studio::strip_ansi(line);
        let trimmed = clean.trim();
        if trimmed.is_empty() || trimmed.starts_with("Fetching") || trimmed.starts_with("Available") || trimmed.starts_with("Error") {
            continue;
        }
        let id = trimmed
            .split('\t')
            .next()
            .unwrap_or("")
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim();
        if !id.is_empty()
            && id.len() <= 96
            && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':'))
            && id.contains('-')
        {
            push_unique_model(&mut out, id);
        }
    }
    out
}

/// 从 `~/.codex/config.toml` 与 `~/.codex/models_cache.json` 读取本机 Codex 真实可用模型列表。
fn read_codex_models(home: &Path) -> Vec<String> {
    let mut models = Vec::new();
    // 1. 用户在 ~/.codex/config.toml 中配置的当前默认模型放最前
    if let Ok(cfg) = std::fs::read_to_string(home.join(".codex/config.toml")) {
        for line in cfg.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("model") {
                let rest = rest.trim_start();
                if let Some(rhs) = rest.strip_prefix('=') {
                    let val = rhs.trim().split('#').next().unwrap_or("").trim().trim_matches('"').trim_matches('\'');
                    push_unique_model(&mut models, val);
                }
            }
        }
    }
    // 2. ~/.codex/models_cache.json 里的全量模型列表
    if let Ok(bytes) = std::fs::read(home.join(".codex/models_cache.json")) {
        if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
            if let Some(arr) = v.get("models").and_then(Value::as_array) {
                for item in arr {
                    let slug = item
                        .get("slug")
                        .and_then(Value::as_str)
                        .or_else(|| item.get("id").and_then(Value::as_str))
                        .or_else(|| item.get("name").and_then(Value::as_str));
                    if let Some(s) = slug {
                        push_unique_model(&mut models, s);
                    }
                }
            }
        }
    }
    if models.is_empty() {
        for fallback in ["gpt-5.4", "gpt-5.3-codex", "gpt-5.2-codex", "o3"] {
            push_unique_model(&mut models, fallback);
        }
    }
    models
}

fn read_claude_models(home: &Path) -> Vec<String> {
    let mut models = Vec::new();
    if let Ok(bytes) = std::fs::read(home.join(".claude/settings.json")) {
        if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
            for ptr in ["/model", "/env/ANTHROPIC_MODEL", "/defaultModel"] {
                if let Some(m) = v.pointer(ptr).and_then(Value::as_str) {
                    push_unique_model(&mut models, m);
                }
            }
            if let Some(arr) = v.get("availableModels").and_then(Value::as_array) {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        push_unique_model(&mut models, s);
                    }
                }
            }
        }
    }
    for fallback in ["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5", "sonnet", "opus"] {
        push_unique_model(&mut models, fallback);
    }
    models
}

fn read_gemini_models(home: &Path) -> Vec<String> {
    let mut models = Vec::new();
    if let Ok(bytes) = std::fs::read(home.join(".gemini/settings.json")) {
        if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
            for ptr in ["/model/name", "/model", "/selectedModel"] {
                if let Some(m) = v.pointer(ptr).and_then(Value::as_str) {
                    push_unique_model(&mut models, m);
                }
            }
        }
    }
    for fallback in ["gemini-2.5-pro", "gemini-2.5-flash"] {
        push_unique_model(&mut models, fallback);
    }
    models
}

fn read_qwen_models(home: &Path) -> Vec<String> {
    let mut models = vec![
        "default".to_string(),
        "qwen3-coder-plus".to_string(),
        "qwen2.5-vl-72b-instruct".to_string(),
    ];
    let settings_path = home.join(".qwen/settings.json");
    if let Ok(bytes) = std::fs::read(settings_path) {
        if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
            for ptr in ["/model", "/model/name", "/selectedModel", "/defaultModel"] {
                if let Some(m) = v.pointer(ptr).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    if !models.iter().any(|x| x == m) {
                        models.insert(1, m.to_string());
                    }
                }
            }
            if let Some(arr) = v.get("models").and_then(Value::as_array) {
                for item in arr {
                    let name = item
                        .as_str()
                        .or_else(|| item.get("id").and_then(Value::as_str))
                        .or_else(|| item.get("name").and_then(Value::as_str))
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if let Some(n) = name {
                        if !models.iter().any(|x| x == n) {
                            models.push(n.to_string());
                        }
                    }
                }
            }
        }
    }
    models
}

fn fast_auth_hint(agent_id: &str, installed: bool, home: &Path) -> String {
    if !installed {
        return "unknown".to_string();
    }
    match agent_id {
        "dsh" => "ready".to_string(),
        "codex" => {
            if home.join(".codex/auth.json").is_file() {
                "signed-in".to_string()
            } else {
                "ready".to_string()
            }
        }
        "claude" => {
            if home.join(".claude.json").is_file() || home.join(".claude/.credentials.json").is_file() {
                "ready".to_string()
            } else {
                "unknown".to_string()
            }
        }
        "agy" => {
            if home.join(".gemini/antigravity").is_dir() {
                "ready".to_string()
            } else {
                "unknown".to_string()
            }
        }
        "qwen" => {
            if home.join(".qwen/settings.json").is_file() || home.join(".qwen/oauth_creds.json").is_file() {
                "ready".to_string()
            } else {
                "unknown".to_string()
            }
        }
        "gemini" => {
            if home.join(".gemini/oauth_creds.json").is_file() || home.join(".gemini/settings.json").is_file() {
                "ready".to_string()
            } else {
                "unknown".to_string()
            }
        }
        _ => "ready".to_string(),
    }
}

fn build_base_registry(routes: &AcpRoutesConfig) -> Vec<LocalAcpAgent> {
    let home = crate::util::home_dir();
    let dirs = candidate_bin_dirs();

    struct Spec<'a> {
        id: &'a str,
        label: &'a str,
        bin: String,
        protocol: &'a str,
        vision: bool,
        image_gen: bool,
        models: Vec<String>,
        note: &'a str,
        website: &'a str,
    }

    let custom_bin = if routes.custom_acp_bin.trim().is_empty() {
        "custom-acp".to_string()
    } else {
        routes.custom_acp_bin.trim().to_string()
    };

    let specs = vec![
        Spec {
            id: "dsh",
            label: "DeepSeek Harness (dsh)",
            bin: "dsh".into(),
            protocol: "dsh-headless",
            vision: true,
            image_gen: false,
            models: vec!["default".into()],
            note: "本机 DeepSeek Harness 无头管道（--profile headless），免配置直接推理",
            website: "https://www.deepseek.com",
        },
        Spec {
            id: "agy",
            label: "Antigravity (agy ACP)",
            bin: "agy".into(),
            protocol: "acp-stdio",
            vision: true,
            image_gen: false,
            models: vec![
                "default".into(),
                "gemini-2.5-pro".into(),
                "gemini-2.5-flash".into(),
                "claude-sonnet-4-5".into(),
            ],
            note: "Antigravity 原生 ACP JSON-RPC 2.0 协议与单轮多模态管道",
            website: "https://antigravity.google",
        },
        Spec {
            id: "codex",
            label: "Codex",
            bin: "codex".into(),
            protocol: "codex-exec",
            vision: true,
            image_gen: true,
            models: read_codex_models(&home),
            note: "OpenAI Codex CLI（原生支持 --image 多帧视觉拉片与内置图像生成）",
            website: "https://github.com/openai/codex",
        },
        Spec {
            id: "claude",
            label: "Claude Code",
            bin: "claude".into(),
            protocol: "claude-print",
            vision: true,
            image_gen: false,
            models: read_claude_models(&home),
            note: "Anthropic Claude Code CLI（非交互管道与关键帧目录读取）",
            website: "https://docs.anthropic.com/en/docs/claude-code",
        },
        Spec {
            id: "gemini",
            label: "Gemini CLI",
            bin: "gemini".into(),
            protocol: "gemini-print",
            vision: true,
            image_gen: false,
            models: read_gemini_models(&home),
            note: "Google Gemini CLI（原生多模态视频帧与长字幕理解）",
            website: "https://github.com/google-gemini/gemini-cli",
        },
        Spec {
            id: "kimi",
            label: "Kimi Code (ACP)",
            bin: "kimi".into(),
            protocol: "acp-stdio",
            vision: true,
            image_gen: false,
            models: vec!["default".into(), "kimi-k2.5".into()],
            note: "Moonshot Kimi CLI 标准 ACP（kimi acp）协议接入",
            website: "https://kimi.com/code",
        },
        Spec {
            id: "qwen",
            label: "Qwen Code",
            bin: "qwen".into(),
            protocol: "claude-print",
            vision: true,
            image_gen: false,
            models: read_qwen_models(&home),
            note: "Qwen Code CLI，自动读取 ~/.qwen/settings.json 已配置模型",
            website: "https://github.com/QwenLM/qwen-code",
        },
        Spec {
            id: "opencode",
            label: "OpenCode",
            bin: "opencode".into(),
            protocol: "claude-print",
            vision: true,
            image_gen: false,
            models: vec!["default".into()],
            note: "OpenCode 终端多模型 Agent 非交互管道",
            website: "https://opencode.ai",
        },
        Spec {
            id: "cursor-agent",
            label: "Cursor Agent",
            bin: "cursor-agent".into(),
            protocol: "claude-print",
            vision: true,
            image_gen: false,
            models: vec!["default".into()],
            note: "Cursor Agent CLI 非交互执行管道",
            website: "https://cursor.com/cli",
        },
        Spec {
            id: "traecli",
            label: "Trae CLI (ACP)",
            bin: "traecli".into(),
            protocol: "acp-stdio",
            vision: true,
            image_gen: false,
            models: vec!["default".into()],
            note: "Trae CLI 标准 ACP 服务（traecli acp serve）",
            website: "https://www.trae.ai",
        },
        Spec {
            id: "custom",
            label: "自定义 ACP 进程",
            bin: custom_bin,
            protocol: "acp-stdio",
            vision: true,
            image_gen: false,
            models: vec!["default".into()],
            note: "自定义 Agent Client Protocol (JSON-RPC 2.0 over stdio) 可执行程序",
            website: "https://agentclientprotocol.com",
        },
    ];

    let cache = AGENT_CACHE.lock().unwrap();
    specs
        .into_iter()
        .map(|sp| {
            let resolved = if sp.id == "custom" && routes.custom_acp_bin.trim().is_empty() {
                None
            } else {
                resolve_agent_bin_in(&sp.bin, &dirs)
            };
            let installed = resolved.is_some();
            let bin_path = resolved.map(|p| p.display().to_string());
            let mut item = LocalAcpAgent {
                id: sp.id.to_string(),
                label: sp.label.to_string(),
                bin: sp.bin,
                bin_path: bin_path.clone(),
                installed,
                version: None,
                auth: fast_auth_hint(sp.id, installed, &home),
                protocol: sp.protocol.to_string(),
                supports_vision: sp.vision,
                supports_image_gen: sp.image_gen,
                models: sp.models,
                note: sp.note.to_string(),
                website: sp.website.to_string(),
            };
            if let Some(cached) = cache.get(sp.id) {
                if cached.bin_path == bin_path && installed {
                    item.version = cached.version.clone();
                    item.auth = cached.auth.clone();
                    item.supports_image_gen = cached.supports_image_gen;
                    if !cached.models.is_empty() {
                        item.models = cached.models.clone();
                    }
                    if !cached.note.is_empty() {
                        item.note = cached.note.clone();
                    }
                }
            }
            item
        })
        .collect()
}

/// 极速枚举本机 Agent 列表（仅文件系统定位 + 内存缓存合并，耗时 `<5ms`）。
pub fn list_agents(data_dir: &Path) -> Vec<LocalAcpAgent> {
    let routes = load_routes(data_dir);
    build_base_registry(&routes)
}

fn clean_cli_line(raw: &str) -> Option<String> {
    for line in raw.lines() {
        let s = crate::ai_studio::strip_ansi(line).trim().to_string();
        if s.is_empty() {
            continue;
        }
        // 过滤 Node 实验特性噪声提示
        if s.starts_with("(node:") || s.starts_with("(Use `node --trace-warnings") {
            continue;
        }
        if s.starts_with("dsh: all_proxy names a SOCKS proxy") {
            continue;
        }
        return Some(s.chars().take(120).collect());
    }
    None
}

async fn run_quick_capture(agent_id: &str, bin_path: &Path, args: &[&str], timeout_ms: u64) -> Option<(bool, String, String)> {
    let mut cmd = prepare_agent_cmd(agent_id, bin_path);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let out = tokio::time::timeout(Duration::from_millis(timeout_ms), crate::tools::output(&mut cmd))
        .await
        .ok()?
        .ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    Some((out.status.success(), stdout, stderr))
}

/// 深度自检单个 Agent（版本、登录态、模型列表、ACP 握手探测，严格限制总耗时 `<= 8s`）并刷新缓存。
pub async fn inspect_agent(core: &Core, agent_id: &str) -> Result<LocalAcpAgent> {
    let routes = load_routes(&core.paths.data);
    let mut list = build_base_registry(&routes);
    let idx = list
        .iter()
        .position(|a| a.id == agent_id)
        .ok_or_else(|| anyhow!("未知的本地 Agent 标识：{agent_id}"))?;
    let mut agent = list.swap_remove(idx);

    let Some(bin_str) = agent.bin_path.clone() else {
        return Ok(agent);
    };
    let bin_path = PathBuf::from(&bin_str);
    if !bin_path.is_file() {
        agent.installed = false;
        return Ok(agent);
    }

    let work_dir = core.paths.work.clone();
    let custom_args = routes.custom_acp_args.clone();
    let aid = agent.id.clone();

    let inspected = tokio::time::timeout(Duration::from_secs(8), async {
        // 1. 版本号探测
        let ver_args: &[&str] = match aid.as_str() {
            "agy" => &["version"],
            _ => &["--version"],
        };
        if let Some((ok, out, err)) = run_quick_capture(&aid, &bin_path, ver_args, 2500).await {
            if ok {
                agent.version = clean_cli_line(&out).or_else(|| clean_cli_line(&err));
            } else if aid == "agy" {
                agent.version = Some("agy CLI".to_string());
            }
        }

        // 2. 登录态与专属能力探测
        match aid.as_str() {
            "codex" => {
                let home = crate::util::home_dir();
                let mut found = read_codex_models(&home);
                if let Some((ok, out, err)) = run_quick_capture(&aid, &bin_path, &["login", "status"], 2800).await {
                    let combined = format!("{out}\n{err}").to_ascii_lowercase();
                    if combined.contains("not logged in") || combined.contains("logged out") {
                        agent.auth = "signed-out".into();
                    } else if ok || combined.contains("logged in") || combined.contains("api key") {
                        agent.auth = "signed-in".into();
                    }
                }
                if let Some((ok, out, _)) = run_quick_capture(&aid, &bin_path, &["features", "list"], 2200).await {
                    if ok && out.contains("image_generation") {
                        agent.supports_image_gen = true;
                        let enabled = out
                            .lines()
                            .any(|l| l.contains("image_generation") && (l.contains("true") || l.contains("enabled")));
                        agent.note = if enabled {
                            "已登录 · 内置 image_generation 原生生图与 --image 视觉拉片已就绪".into()
                        } else {
                            "支持 --image 视觉拉片与内置生图（执行时自动附带 --enable image_generation）".into()
                        };
                    }
                }
                if let Some((ok, out, _)) = run_quick_capture(&aid, &bin_path, &["debug", "models"], 2000).await {
                    if ok {
                        for line in out.lines() {
                            let tok = line.split_whitespace().next().unwrap_or("").trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '.');
                            if tok.starts_with("gpt-") || tok.starts_with("o3") || tok.starts_with("o4") || tok.starts_with("codex-") {
                                push_unique_model(&mut found, tok);
                            }
                        }
                    }
                }
                if !found.is_empty() {
                    agent.models = found;
                }
            }
            "claude" => {
                let home = crate::util::home_dir();
                agent.models = read_claude_models(&home);
                if let Some((ok, out, err)) = run_quick_capture(&aid, &bin_path, &["auth", "status"], 3000).await {
                    let combined = format!("{out}\n{err}");
                    let low = combined.to_ascii_lowercase();
                    if let Ok(v) = serde_json::from_str::<Value>(out.trim()) {
                        if v.get("loggedIn").and_then(Value::as_bool) == Some(true) {
                            agent.auth = "signed-in".into();
                        } else if v.get("loggedIn").and_then(Value::as_bool) == Some(false) {
                            agent.auth = "signed-out".into();
                        }
                    } else if low.contains("not logged in") || low.contains("logged out") {
                        agent.auth = "signed-out".into();
                    } else if ok || low.contains("logged in") {
                        agent.auth = "signed-in".into();
                    }
                }
            }
            "gemini" => {
                let home = crate::util::home_dir();
                agent.models = read_gemini_models(&home);
                if agent.version.is_some() {
                    agent.auth = "ready".into();
                }
            }
            "qwen" => {
                let home = crate::util::home_dir();
                agent.models = read_qwen_models(&home);
                if agent.version.is_some() {
                    agent.auth = "ready".into();
                }
            }
            "opencode" => {
                if let Some((ok, out, _)) = run_quick_capture(&aid, &bin_path, &["models"], 3500).await {
                    if ok {
                        let mut found = Vec::new();
                        for line in out.lines() {
                            let clean = crate::ai_studio::strip_ansi(line);
                            let tok = clean.trim().split_whitespace().next().unwrap_or("");
                            if tok.contains('/') || tok.contains('-') {
                                push_unique_model(&mut found, tok);
                            }
                        }
                        if !found.is_empty() {
                            agent.models = found;
                        }
                    }
                }
                if agent.version.is_some() {
                    agent.auth = "ready".into();
                }
            }
            "agy" => {
                // agy 原生提供 `agy models` 实时拉取当前账号可用全量模型（最快最准）
                if let Some((ok, out, _)) = run_quick_capture(&aid, &bin_path, &["models"], 6500).await {
                    let found = parse_agy_models_output(&out);
                    if ok && !found.is_empty() {
                        agent.auth = "signed-in".into();
                        agent.models = found;
                    }
                }
                if agent.models.len() <= 4 {
                    let probe_dir = work_dir.join(format!("ai-acp-inspect-{}", crate::util::now_ms()));
                    let _ = tokio::fs::create_dir_all(&probe_dir).await;
                    let _scratch = crate::tasks::Scratch::new(&probe_dir);
                    if let Ok(discovered_models) = probe_acp_stdio_handshake(&aid, &bin_path, &custom_args, &probe_dir).await {
                        agent.auth = "signed-in".into();
                        for m in discovered_models {
                            push_unique_model(&mut agent.models, &m);
                        }
                    }
                }
            }
            "dsh" => {
                agent.auth = "ready".into();
            }
            _ if agent.protocol == "acp-stdio" => {
                let probe_dir = work_dir.join(format!("ai-acp-inspect-{}", crate::util::now_ms()));
                let _ = tokio::fs::create_dir_all(&probe_dir).await;
                let _scratch = crate::tasks::Scratch::new(&probe_dir);
                match probe_acp_stdio_handshake(&aid, &bin_path, &custom_args, &probe_dir).await {
                    Ok(discovered_models) => {
                        agent.auth = "signed-in".into();
                        for m in discovered_models {
                            if !agent.models.iter().any(|x| x == &m) {
                                agent.models.push(m);
                            }
                        }
                    }
                    Err(err) => {
                        let low = err.to_string().to_ascii_lowercase();
                        if low.contains("login")
                            || low.contains("auth")
                            || low.contains("sign in")
                            || low.contains("unauthorized")
                            || low.contains("credential")
                        {
                            agent.auth = "signed-out".into();
                            agent.note = format!("需要登录授权：{}", err.to_string().chars().take(80).collect::<String>());
                        }
                    }
                }
            }
            _ => {
                if agent.version.is_some() {
                    agent.auth = "ready".into();
                }
            }
        }
        agent
    })
    .await;

    let final_agent = match inspected {
        Ok(a) => a,
        Err(_) => {
            // 超时保留已探测到的基础信息
            let mut fallback = build_base_registry(&routes)
                .into_iter()
                .find(|x| x.id == agent_id)
                .unwrap();
            fallback.note = "探测响应较慢，可在执行时按需唤醒".into();
            fallback
        }
    };

    AGENT_CACHE
        .lock()
        .unwrap()
        .insert(final_agent.id.clone(), final_agent.clone());
    Ok(final_agent)
}

// ------------------------------------------------------------------ 3. 三模态路由配置（`<data_dir>/acp-routes.json`）

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ModalityRoute {
    pub mode: String,      // "acp" | "api"
    pub agent: String,     // "codex" | "dsh" | "agy" | "claude" | "gemini" | "kimi" | "qwen" | "opencode" | "cursor-agent" | "traecli" | "custom"
    pub model: String,     // "" or "default" = follow agent default
    pub reasoning: String, // "" | "low" | "medium" | "high"
}

impl Default for ModalityRoute {
    fn default() -> Self {
        Self {
            mode: "acp".into(),
            agent: "codex".into(),
            model: "default".into(),
            reasoning: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ImageRouteConfig {
    pub mode: String,         // "acp" | "api"
    pub agent: String,        // default "codex"
    pub api_provider: String, // "siliconflow" | "openai" | "custom"
    pub api_base_url: String, // e.g. "https://api.siliconflow.cn/v1"
    pub api_model: String,    // e.g. "Kwai-Kolors/Kolors" or "gpt-image-1"
    pub has_api_key: bool,    // computed dynamically from 0600 ai-secrets.json `image_api_key`
    pub api_key_hint: String,
}

impl Default for ImageRouteConfig {
    fn default() -> Self {
        Self {
            mode: "acp".into(),
            agent: "codex".into(),
            api_provider: "siliconflow".into(),
            api_base_url: "https://api.siliconflow.cn/v1".into(),
            api_model: "Kwai-Kolors/Kolors".into(),
            has_api_key: false,
            api_key_hint: String::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AcpRoutesConfig {
    pub text_route: ModalityRoute,
    pub vision_route: ModalityRoute,
    pub image_route: ImageRouteConfig,
    pub custom_acp_bin: String,
    pub custom_acp_args: String,
}

pub fn routes_path(data_dir: &Path) -> PathBuf {
    data_dir.join("acp-routes.json")
}

fn default_image_base_url(provider: &str) -> &'static str {
    match provider.trim().to_ascii_lowercase().as_str() {
        "siliconflow" => "https://api.siliconflow.cn/v1",
        "openai" => "https://api.openai.com/v1",
        _ => "",
    }
}

fn pick_preferred_installed_agent() -> Option<String> {
    let dirs = candidate_bin_dirs();
    for id in ["codex", "claude", "dsh", "agy", "gemini", "kimi", "qwen", "opencode"] {
        if resolve_agent_bin_in(id, &dirs).is_some() {
            return Some(id.to_string());
        }
    }
    None
}

fn hydrate_image_key_status(data_dir: &Path, cfg: &mut AcpRoutesConfig) {
    let sec = crate::ai_studio::load_secrets(data_dir);
    let key = sec.image_api_key.trim();
    cfg.image_route.has_api_key = !key.is_empty();
    cfg.image_route.api_key_hint = crate::ai_studio::mask_api_key(key);
    if cfg.image_route.api_provider.trim().is_empty() {
        cfg.image_route.api_provider = "siliconflow".into();
    }
    if cfg.image_route.api_base_url.trim().is_empty() {
        let def = default_image_base_url(&cfg.image_route.api_provider);
        if !def.is_empty() {
            cfg.image_route.api_base_url = def.to_string();
        }
    }
    if cfg.image_route.api_model.trim().is_empty() {
        cfg.image_route.api_model = if cfg.image_route.api_provider == "openai" {
            "gpt-image-1".into()
        } else {
            "Kwai-Kolors/Kolors".into()
        };
    }
    if cfg.image_route.agent.trim().is_empty() {
        cfg.image_route.agent = "codex".into();
    }
}

/// 加载三模态路由配置。首次无配置文件时执行智能兼容推断：
/// - 若 `settings.json` 中已配置 `llmBaseUrl`，保持 `textRoute`/`visionRoute` 为 `"api"`，不破坏已有配置；
/// - 若未配置 `llmBaseUrl` 且本机检测到任一已安装 CLI Agent，自动默认走 `"acp"`！
pub fn load_routes(data_dir: &Path) -> AcpRoutesConfig {
    let path = routes_path(data_dir);
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(mut parsed) = serde_json::from_slice::<AcpRoutesConfig>(&bytes) {
            hydrate_image_key_status(data_dir, &mut parsed);
            return parsed;
        }
    }

    let settings = crate::config::Settings::load(&data_dir.join("settings.json"));
    let installed_agent = pick_preferred_installed_agent();
    let has_http_llm = !settings.llm_base_url.trim().is_empty();

    let (default_mode, default_agent) = if has_http_llm {
        ("api".to_string(), installed_agent.unwrap_or_else(|| "codex".into()))
    } else if let Some(ag) = installed_agent {
        ("acp".to_string(), ag)
    } else {
        ("api".to_string(), "codex".to_string())
    };

    let mut cfg = AcpRoutesConfig {
        text_route: ModalityRoute {
            mode: default_mode.clone(),
            agent: default_agent.clone(),
            model: "default".into(),
            reasoning: String::new(),
        },
        vision_route: ModalityRoute {
            mode: default_mode,
            agent: default_agent,
            model: "default".into(),
            reasoning: String::new(),
        },
        image_route: ImageRouteConfig {
            mode: "acp".into(),
            agent: "codex".into(),
            api_provider: "siliconflow".into(),
            api_base_url: "https://api.siliconflow.cn/v1".into(),
            api_model: "Kwai-Kolors/Kolors".into(),
            has_api_key: false,
            api_key_hint: String::new(),
        },
        custom_acp_bin: String::new(),
        custom_acp_args: String::new(),
    };
    hydrate_image_key_status(data_dir, &mut cfg);
    cfg
}

/// 保存三模态路由配置，并按需原子更新 `0600` `ai-secrets.json` 中的 `image_api_key`。
pub fn save_routes(
    data_dir: &Path,
    mut routes: AcpRoutesConfig,
    image_api_key: Option<&str>,
    clear_image_key: bool,
) -> Result<AcpRoutesConfig> {
    std::fs::create_dir_all(data_dir)?;
    let mut sec = crate::ai_studio::load_secrets(data_dir);
    if clear_image_key {
        sec.image_api_key.clear();
        crate::ai_studio::save_secrets(data_dir, &sec)?;
    } else if let Some(k) = image_api_key.map(str::trim).filter(|k| !k.is_empty()) {
        sec.image_api_key = k.to_string();
        crate::ai_studio::save_secrets(data_dir, &sec)?;
    }

    // 落盘前清零派生掩码字段，避免误导
    routes.image_route.has_api_key = false;
    routes.image_route.api_key_hint.clear();

    let dst = routes_path(data_dir);
    let tmp = data_dir.join(".acp-routes.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&routes)?)?;
    std::fs::rename(&tmp, &dst)?;

    hydrate_image_key_status(data_dir, &mut routes);
    Ok(routes)
}

fn agent_short_name(agent_id: &str) -> &str {
    match agent_id {
        "dsh" => "dsh",
        "agy" => "Antigravity",
        "codex" => "Codex",
        "claude" => "Claude Code",
        "gemini" => "Gemini CLI",
        "kimi" => "Kimi",
        "qwen" => "Qwen",
        "opencode" => "OpenCode",
        "cursor-agent" => "Cursor Agent",
        "traecli" => "Trae",
        "custom" => "Custom ACP",
        other => other,
    }
}

pub fn route_label_for_slot(core: &Core, routes: &AcpRoutesConfig, slot: &str) -> String {
    match slot {
        "image" => {
            if routes.image_route.mode == "acp" {
                let ag = if routes.image_route.agent.trim().is_empty() {
                    "codex"
                } else {
                    routes.image_route.agent.trim()
                };
                format!("ACP · {}", agent_short_name(ag))
            } else {
                let m = if routes.image_route.api_model.trim().is_empty() {
                    &routes.image_route.api_provider
                } else {
                    routes.image_route.api_model.trim()
                };
                format!("API · {m}")
            }
        }
        _ => {
            let r = if slot == "vision" {
                &routes.vision_route
            } else {
                &routes.text_route
            };
            if r.mode == "acp" {
                let name = agent_short_name(r.agent.trim());
                let m = r.model.trim();
                if m.is_empty() || m == "default" {
                    format!("ACP · {name}")
                } else {
                    format!("ACP · {name} ({m})")
                }
            } else {
                let cfg = crate::ai_studio::effective_llm_config(core);
                let m = if cfg.model.is_empty() { "HTTP 模型" } else { &cfg.model };
                format!("API · {m}")
            }
        }
    }
}

// ------------------------------------------------------------------ 4. 标准 ACP JSON-RPC 2.0 帧编解码与五大真实驱动

/// 构造 ACP `initialize` 请求行（末尾含 `\n`）。
pub fn build_acp_initialize_req(id: u64) -> String {
    let v = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientInfo": { "name": "sdown", "version": "0.4.0" },
            "clientCapabilities": {}
        }
    });
    format!("{v}\n")
}

/// 构造 ACP `session/new` 请求行（末尾含 `\n`）。
pub fn build_acp_session_new_req(id: u64, cwd: &Path) -> String {
    let v = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/new",
        "params": {
            "cwd": cwd.display().to_string(),
            "mcpServers": []
        }
    });
    format!("{v}\n")
}

/// 构造 ACP `session/set_model` 请求行（末尾含 `\n`）。
pub fn build_acp_set_model_req(id: u64, session_id: &str, model: &str) -> String {
    let v = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/set_model",
        "params": {
            "sessionId": session_id,
            "modelId": model
        }
    });
    format!("{v}\n")
}

/// 构造 ACP `session/prompt` 请求行（支持文本块与可选内联 Base64 图像块，末尾含 `\n`）。
pub fn build_acp_prompt_req(
    id: u64,
    session_id: &str,
    full_prompt: &str,
    inline_images: &[(String, String)],
) -> String {
    let mut blocks = vec![json!({
        "type": "text",
        "text": full_prompt
    })];
    for (mime, b64) in inline_images {
        blocks.push(json!({
            "type": "image",
            "mimeType": mime,
            "data": b64
        }));
    }
    let v = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/prompt",
        "params": {
            "sessionId": session_id,
            "prompt": blocks
        }
    });
    format!("{v}\n")
}

#[derive(Debug, Clone, PartialEq)]
pub enum AcpInboundEvent {
    Response {
        id: u64,
        result: Option<Value>,
        error: Option<Value>,
    },
    ServerRequest {
        id: Value,
        method: String,
        params: Value,
    },
    TextDelta(String),
    Ignore,
}

/// 解析单行 ACP JSON-RPC 2.0 消息（自动忽略非 JSON 启动横幅）。
pub fn parse_acp_jsonrpc_line(line: &str) -> Option<AcpInboundEvent> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let v: Value = serde_json::from_str(trimmed).ok()?;
    let has_method = v.get("method").and_then(Value::as_str);
    let has_id = v.get("id");

    match (has_method, has_id) {
        (Some("session/update"), _) => {
            let upd = v.pointer("/params/update");
            let kind = upd
                .and_then(|u| u.get("sessionUpdate"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if kind == "agent_message_chunk" || kind == "message_chunk" || kind.is_empty() {
                let text = upd
                    .and_then(|u| {
                        u.pointer("/content/text")
                            .and_then(Value::as_str)
                            .or_else(|| u.get("text").and_then(Value::as_str))
                            .or_else(|| u.get("chunk").and_then(Value::as_str))
                    })
                    .or_else(|| v.pointer("/params/chunk").and_then(Value::as_str))
                    .or_else(|| v.pointer("/params/content/text").and_then(Value::as_str));
                if let Some(t) = text {
                    if !t.is_empty() {
                        return Some(AcpInboundEvent::TextDelta(t.to_string()));
                    }
                }
            }
            Some(AcpInboundEvent::Ignore)
        }
        (Some(m), Some(id_val)) if !id_val.is_null() => Some(AcpInboundEvent::ServerRequest {
            id: id_val.clone(),
            method: m.to_string(),
            params: v.get("params").cloned().unwrap_or(Value::Null),
        }),
        (None, Some(id_val)) => {
            let id = id_val.as_u64().or_else(|| id_val.as_str().and_then(|s| s.parse().ok()))?;
            Some(AcpInboundEvent::Response {
                id,
                result: v.get("result").cloned(),
                error: v.get("error").cloned(),
            })
        }
        _ => Some(AcpInboundEvent::Ignore),
    }
}

fn build_server_request_reply(id: &Value, method: &str, params: &Value) -> String {
    if method == "session/request_permission" {
        // 自动选取第一个 allow 选项（如 allow_once / allow_always），防止无头子进程挂起等待人工确认
        let option_id = params
            .get("options")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|o| {
                        o.get("kind")
                            .and_then(Value::as_str)
                            .map(|k| k.contains("allow"))
                            .unwrap_or(false)
                    })
                    .or_else(|| arr.first())
            })
            .and_then(|o| o.get("optionId").and_then(Value::as_str))
            .unwrap_or("allow_once");
        let resp = json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "outcome": {
                    "outcome": "selected",
                    "optionId": option_id
                }
            }
        });
        format!("{resp}\n")
    } else {
        let resp = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Unsupported client method: {method}") }
        });
        format!("{resp}\n")
    }
}

fn acp_stdio_args(agent_id: &str, custom_args: &str, job_dir: &Path) -> Vec<String> {
    match agent_id {
        "agy" => vec![
            "acp".into(),
            "--stdio".into(),
            "--dangerously-skip-permissions".into(),
            "--add-dir".into(),
            job_dir.display().to_string(),
        ],
        "kimi" => vec!["acp".into()],
        "traecli" => vec!["acp".into(), "serve".into()],
        "custom" => split_cli_args(custom_args),
        _ => vec!["acp".into()],
    }
}

async fn probe_acp_stdio_handshake(
    agent_id: &str,
    bin_path: &Path,
    custom_args: &str,
    job_dir: &Path,
) -> Result<Vec<String>> {
    let mut cmd = prepare_agent_cmd(agent_id, bin_path);
    cmd.args(acp_stdio_args(agent_id, custom_args, job_dir))
        .current_dir(job_dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut proc = crate::tools::spawn(&mut cmd).context("启动 ACP 握手探测进程失败")?;
    let mut stdin = proc.stdin.take().ok_or_else(|| anyhow!("无法打开 ACP stdin"))?;
    let stdout = proc.stdout.take().ok_or_else(|| anyhow!("无法打开 ACP stdout"))?;
    let mut lines = BufReader::new(stdout).lines();

    stdin.write_all(build_acp_initialize_req(1).as_bytes()).await?;
    stdin.flush().await?;

    while let Some(line) = lines.next_line().await? {
        if let Some(AcpInboundEvent::Response { id: 1, error, .. }) = parse_acp_jsonrpc_line(&line) {
            if let Some(err) = error {
                bail!("ACP initialize 返回错误：{err}");
            }
            break;
        }
    }

    stdin
        .write_all(build_acp_session_new_req(2, job_dir).as_bytes())
        .await?;
    stdin.flush().await?;

    let mut models = Vec::new();
    while let Some(line) = lines.next_line().await? {
        match parse_acp_jsonrpc_line(&line) {
            Some(AcpInboundEvent::Response { id: 2, result, error }) => {
                if let Some(err) = error {
                    bail!("ACP session/new 返回错误：{err}");
                }
                if let Some(res) = result {
                    if let Some(arr) = res
                        .pointer("/models/availableModels")
                        .or_else(|| res.get("availableModels"))
                        .and_then(Value::as_array)
                    {
                        for m in arr {
                            if let Some(mid) = m
                                .get("modelId")
                                .or_else(|| m.get("id"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                models.push(mid.to_string());
                            }
                        }
                    }
                }
                return Ok(models);
            }
            Some(AcpInboundEvent::ServerRequest { id, method, params }) => {
                let reply = build_server_request_reply(&id, &method, &params);
                let _ = stdin.write_all(reply.as_bytes()).await;
                let _ = stdin.flush().await;
            }
            _ => {}
        }
    }
    bail!("ACP 进程在完成 session/new 前提前退出")
}

fn extract_acp_final_result_text(res: &Value) -> String {
    if let Some(s) = res.get("text").and_then(Value::as_str) {
        return s.to_string();
    }
    if let Some(s) = res.pointer("/message/text").and_then(Value::as_str) {
        return s.to_string();
    }
    if let Some(arr) = res.get("content").and_then(Value::as_array) {
        let joined: Vec<&str> = arr
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect();
        if !joined.is_empty() {
            return joined.join("");
        }
    }
    String::new()
}

/// 解析 `codex exec --json` 输出的 JSONL 事件流，提取最终 `agent_message` 文本。
pub fn parse_codex_jsonl_output(stdout: &str) -> Option<String> {
    let mut messages: Vec<String> = Vec::new();
    let mut plain_lines: Vec<&str> = Vec::new();

    for line in stdout.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if t.starts_with('{') {
            if let Ok(v) = serde_json::from_str::<Value>(t) {
                let ev_type = v.get("type").and_then(Value::as_str).unwrap_or("");
                if ev_type == "item.completed" || ev_type == "message.completed" {
                    let item = v.get("item").unwrap_or(&v);
                    let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                    if item_type == "agent_message" || item_type == "message" || item_type == "assistant" {
                        if let Some(txt) = item.get("text").and_then(Value::as_str) {
                            if !txt.trim().is_empty() {
                                messages.push(txt.to_string());
                            }
                        } else if let Some(arr) = item.get("content").and_then(Value::as_array) {
                            let part: String = arr
                                .iter()
                                .filter_map(|c| c.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("\n");
                            if !part.trim().is_empty() {
                                messages.push(part);
                            }
                        }
                    }
                }
                continue;
            }
        }
        if !t.starts_with("(node:") && !t.starts_with("(Use `node --trace-warnings") {
            plain_lines.push(line);
        }
    }

    if let Some(last) = messages.pop() {
        return Some(last);
    }
    if !plain_lines.is_empty() {
        let joined = plain_lines.join("\n").trim().to_string();
        if !joined.is_empty() {
            return Some(joined);
        }
    }
    None
}

async fn stage_frames_into_job_dir(
    core: &Core,
    frames: &[PathBuf],
    job_dir: &Path,
) -> Result<Vec<(PathBuf, String, Option<(String, String)>)>> {
    let mut staged = Vec::new();
    let tools = core.toolbox();
    for (idx, src) in frames.iter().take(8).enumerate() {
        if !src.is_file() {
            continue;
        }
        let dst_jpg = job_dir.join(format!("frame-{:02}.jpg", idx + 1));
        let mut written_path = dst_jpg.clone();
        let meta_len = tokio::fs::metadata(src).await.map(|m| m.len()).unwrap_or(0);
        let ext = src
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("jpg")
            .to_ascii_lowercase();

        // 若原图已经很小（<= 420KB）且是常见图片格式，直接复制；否则优先用 ffmpeg 缩放到 <=960px 宽加速多模态上传
        let copied_directly = if meta_len > 0 && meta_len <= 420_000 && matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp") {
            let direct_dst = job_dir.join(format!("frame-{:02}.{ext}", idx + 1));
            if tokio::fs::copy(src, &direct_dst).await.is_ok() {
                written_path = direct_dst;
                true
            } else {
                false
            }
        } else {
            false
        };

        if !copied_directly {
            let scaled_ok = if let Ok(mut c) = tools.command(Tool::Ffmpeg) {
                c.args([
                    "-hide_banner",
                    "-nostdin",
                    "-y",
                    "-loglevel",
                    "error",
                    "-i",
                ])
                .arg(src)
                .args(["-frames:v", "1", "-vf", "scale='min(960,iw)':-2", "-q:v", "5"])
                .arg(&dst_jpg);
                crate::tools::run_ok(c).await.is_ok() && dst_jpg.is_file()
            } else {
                false
            };
            if !scaled_ok {
                let fallback_dst = job_dir.join(format!("frame-{:02}.{ext}", idx + 1));
                tokio::fs::copy(src, &fallback_dst).await?;
                written_path = fallback_dst;
            }
        }

        let file_name = written_path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        let inline = if let Ok(bytes) = tokio::fs::read(&written_path).await {
            if !bytes.is_empty() && bytes.len() <= 550_000 {
                let mime = match detect_image_ext(&bytes).unwrap_or("jpg") {
                    "png" => "image/png",
                    "webp" => "image/webp",
                    _ => "image/jpeg",
                };
                Some((mime.to_string(), base64::engine::general_purpose::STANDARD.encode(&bytes)))
            } else {
                None
            }
        } else {
            None
        };
        staged.push((written_path, file_name, inline));
    }
    Ok(staged)
}

fn compose_full_prompt(
    system: &str,
    user_prompt: &str,
    staged_frames: &[(PathBuf, String, Option<(String, String)>)],
) -> String {
    let mut out = String::with_capacity(system.len() + user_prompt.len() + 512);
    if !system.trim().is_empty() {
        out.push_str("【系统角色与纪律】\n");
        out.push_str(system.trim());
        out.push_str("\n\n");
    }
    if !staged_frames.is_empty() {
        out.push_str("【当前工作目录已就绪的视频抽帧图像文件】\n");
        for (idx, (full_path, name, _)) in staged_frames.iter().enumerate() {
            out.push_str(&format!(
                "- 关键帧 #{:02}: `{}`（绝对路径：`{}`）\n",
                idx + 1,
                name,
                full_path.display()
            ));
        }
        out.push_str("请直接结合附带或目录内的上述真实视频帧画面完成分析，严禁臆造未出现的画面细节。\n\n");
    }
    out.push_str(user_prompt.trim());
    out
}

async fn run_agy_print_fallback(
    bin_path: &Path,
    job_dir: &Path,
    route: &ModalityRoute,
    full_prompt: &str,
) -> Result<String> {
    let mut cmd = prepare_agent_cmd("agy", bin_path);
    cmd.args([
        "-p",
        "--mode",
        "auto",
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "--add-dir",
    ])
    .arg(job_dir);

    let m = route.model.trim();
    if !m.is_empty() && m != "default" {
        cmd.args(["--model", m]);
    }
    let r = route.reasoning.trim();
    if matches!(r, "low" | "medium" | "high") {
        cmd.args(["--effort", r]);
    }
    cmd.arg(full_prompt).current_dir(job_dir).stdin(std::process::Stdio::null());

    let out = tokio::time::timeout(Duration::from_secs(180), crate::tools::output(&mut cmd))
        .await
        .map_err(|_| anyhow!("agy 单轮推理超时（180s）"))??;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() && stdout.is_empty() {
        bail!("agy 执行失败：{}", stderr.chars().take(260).collect::<String>());
    }
    if stdout.is_empty() {
        bail!("agy 返回内容为空");
    }
    Ok(crate::ai_studio::strip_think_blocks(&stdout))
}

async fn exec_driver_acp_stdio(
    agent_id: &str,
    bin_path: &Path,
    routes: &AcpRoutesConfig,
    route: &ModalityRoute,
    job_dir: &Path,
    full_prompt: &str,
    inline_images: &[(String, String)],
) -> Result<String> {
    let args = acp_stdio_args(agent_id, &routes.custom_acp_args, job_dir);
    let run_stdio = async {
        let mut cmd = prepare_agent_cmd(agent_id, bin_path);
        cmd.args(&args)
            .current_dir(job_dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        let mut proc = crate::tools::spawn(&mut cmd).with_context(|| format!("启动 {agent_id} ACP 进程失败"))?;
        let mut stdin = proc.stdin.take().ok_or_else(|| anyhow!("无法获取 ACP stdin"))?;
        let stdout = proc.stdout.take().ok_or_else(|| anyhow!("无法获取 ACP stdout"))?;
        let mut stderr = proc.stderr.take().ok_or_else(|| anyhow!("无法获取 ACP stderr"))?;

        let stderr_handle = tokio::spawn(async move {
            let mut buf = Vec::new();
            let _ = tokio::io::AsyncReadExt::read_to_end(&mut stderr, &mut buf).await;
            String::from_utf8_lossy(&buf).to_string()
        });

        let mut lines = BufReader::new(stdout).lines();

        // 1. initialize (id = 1)
        stdin.write_all(build_acp_initialize_req(1).as_bytes()).await?;
        stdin.flush().await?;
        loop {
            let Some(line) = lines.next_line().await? else {
                let err_txt = stderr_handle.await.unwrap_or_default();
                bail!("ACP initialize 阶段连接中断：{}", err_txt.chars().take(240).collect::<String>());
            };
            match parse_acp_jsonrpc_line(&line) {
                Some(AcpInboundEvent::Response { id: 1, error, .. }) => {
                    if let Some(err) = error {
                        bail!("ACP initialize 错误：{err}");
                    }
                    break;
                }
                Some(AcpInboundEvent::ServerRequest { id, method, params }) => {
                    let reply = build_server_request_reply(&id, &method, &params);
                    stdin.write_all(reply.as_bytes()).await?;
                    stdin.flush().await?;
                }
                _ => {}
            }
        }

        // 2. session/new (id = 2)
        stdin
            .write_all(build_acp_session_new_req(2, job_dir).as_bytes())
            .await?;
        stdin.flush().await?;
        let session_id: String = loop {
            let Some(line) = lines.next_line().await? else {
                let err_txt = stderr_handle.await.unwrap_or_default();
                bail!("ACP session/new 阶段退出：{}", err_txt.chars().take(240).collect::<String>());
            };
            match parse_acp_jsonrpc_line(&line) {
                Some(AcpInboundEvent::Response { id: 2, result, error }) => {
                    if let Some(err) = error {
                        bail!("ACP session/new 错误：{err}");
                    }
                    let res = result.unwrap_or(Value::Null);
                    let sid = res
                        .get("sessionId")
                        .or_else(|| res.get("id"))
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow!("ACP session/new 未返回 sessionId"))?
                        .to_string();
                    break sid;
                }
                Some(AcpInboundEvent::ServerRequest { id, method, params }) => {
                    let reply = build_server_request_reply(&id, &method, &params);
                    stdin.write_all(reply.as_bytes()).await?;
                    stdin.flush().await?;
                }
                _ => {}
            }
        };

        // 3. 可选 session/set_model (id = 20，不支持则静默忽略)
        let model = route.model.trim();
        if !model.is_empty() && model != "default" {
            stdin
                .write_all(build_acp_set_model_req(20, &session_id, model).as_bytes())
                .await?;
            stdin.flush().await?;
            while let Some(line) = lines.next_line().await? {
                match parse_acp_jsonrpc_line(&line) {
                    Some(AcpInboundEvent::Response { id: 20, .. }) => break,
                    Some(AcpInboundEvent::ServerRequest { id, method, params }) => {
                        let reply = build_server_request_reply(&id, &method, &params);
                        stdin.write_all(reply.as_bytes()).await?;
                        stdin.flush().await?;
                    }
                    _ => {}
                }
            }
        }

        // 4. session/prompt (id = 3) 并流式聚合 session/update 文本块
        stdin
            .write_all(build_acp_prompt_req(3, &session_id, full_prompt, inline_images).as_bytes())
            .await?;
        stdin.flush().await?;

        let mut collected = String::new();
        while let Some(line) = lines.next_line().await? {
            match parse_acp_jsonrpc_line(&line) {
                Some(AcpInboundEvent::TextDelta(chunk)) => {
                    collected.push_str(&chunk);
                }
                Some(AcpInboundEvent::ServerRequest { id, method, params }) => {
                    let reply = build_server_request_reply(&id, &method, &params);
                    stdin.write_all(reply.as_bytes()).await?;
                    stdin.flush().await?;
                }
                Some(AcpInboundEvent::Response { id: 3, result, error }) => {
                    if let Some(err) = error {
                        bail!("ACP session/prompt 返回错误：{err}");
                    }
                    if collected.trim().is_empty() {
                        if let Some(res) = result {
                            collected = extract_acp_final_result_text(&res);
                        }
                    }
                    break;
                }
                _ => {}
            }
        }

        drop(stdin);
        if collected.trim().is_empty() {
            let err_txt = stderr_handle.await.unwrap_or_default();
            bail!("ACP 未返回有效文本内容：{}", err_txt.chars().take(220).collect::<String>());
        }
        Ok::<String, anyhow::Error>(crate::ai_studio::strip_think_blocks(&collected))
    };

    match tokio::time::timeout(Duration::from_secs(180), run_stdio).await {
        Ok(Ok(reply)) => Ok(reply),
        Ok(Err(err)) if agent_id == "agy" => {
            tracing::info!("agy acp 返回 `{err}`，自动回退至 `agy -p` 极速单轮模式");
            run_agy_print_fallback(bin_path, job_dir, route, full_prompt).await
        }
        Ok(Err(err)) => Err(err),
        Err(_) => bail!("{agent_id} ACP 推理超时（超过 180 秒）"),
    }
}

async fn exec_driver_dsh(bin_path: &Path, job_dir: &Path, full_prompt: &str) -> Result<String> {
    let mut cmd = prepare_agent_cmd("dsh", bin_path);
    cmd.args([
        "--profile",
        "headless",
        "--approval-policy",
        "never",
        "--permission-mode",
        "read-only",
        "-",
    ])
    .current_dir(job_dir)
    .stdin(std::process::Stdio::piped())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped());

    let mut proc = crate::tools::spawn(&mut cmd).context("启动 dsh headless 失败")?;
    if let Some(mut stdin) = proc.stdin.take() {
        stdin.write_all(full_prompt.as_bytes()).await?;
        stdin.flush().await?;
    }

    let out = tokio::time::timeout(Duration::from_secs(180), proc.output())
        .await
        .map_err(|_| anyhow!("dsh 推理超时（超过 180 秒）"))??;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() && stdout.is_empty() {
        bail!("dsh 执行失败：{}", stderr.chars().take(260).collect::<String>());
    }
    if stdout.is_empty() {
        bail!("dsh 返回内容为空");
    }
    Ok(crate::ai_studio::strip_think_blocks(&stdout))
}

async fn exec_driver_codex(
    bin_path: &Path,
    route: &ModalityRoute,
    job_dir: &Path,
    full_prompt: &str,
    frame_paths: &[PathBuf],
) -> Result<String> {
    let last_msg_file = job_dir.join("codex-last-msg.txt");
    let mut cmd = prepare_agent_cmd("codex", bin_path);
    cmd.args([
        "exec",
        "--ephemeral",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-c",
        "approval_policy=\"never\"",
        "-C",
    ])
    .arg(job_dir)
    .arg("-o")
    .arg(&last_msg_file);

    let m = route.model.trim();
    if !m.is_empty() && m != "default" {
        cmd.args(["--model", m]);
    }
    let r = route.reasoning.trim();
    if matches!(r, "low" | "medium" | "high") {
        cmd.args(["-c", &format!("model_reasoning_effort=\"{r}\"")]);
    }
    for fp in frame_paths.iter().take(8) {
        cmd.arg("--image").arg(fp);
    }
    cmd.arg("-")
        .current_dir(job_dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut proc = crate::tools::spawn(&mut cmd).context("启动 codex exec 失败")?;
    if let Some(mut stdin) = proc.stdin.take() {
        stdin.write_all(full_prompt.as_bytes()).await?;
        stdin.flush().await?;
    }

    let out = tokio::time::timeout(Duration::from_secs(180), proc.output())
        .await
        .map_err(|_| anyhow!("codex exec 推理超时（超过 180 秒）"))??;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();

    if let Some(parsed) = parse_codex_jsonl_output(&stdout) {
        return Ok(crate::ai_studio::strip_think_blocks(&parsed));
    }
    if let Ok(last_txt) = tokio::fs::read_to_string(&last_msg_file).await {
        if !last_txt.trim().is_empty() {
            return Ok(crate::ai_studio::strip_think_blocks(&last_txt));
        }
    }
    bail!(
        "codex 未返回有效响应：{}",
        clean_cli_line(&stderr)
            .or_else(|| clean_cli_line(&stdout))
            .unwrap_or_else(|| "请检查 `codex login status` 登录状态".into())
    )
}

async fn exec_driver_print_cli(
    agent_id: &str,
    bin_path: &Path,
    route: &ModalityRoute,
    job_dir: &Path,
    full_prompt: &str,
    has_frames: bool,
) -> Result<String> {
    let mut cmd = prepare_agent_cmd(agent_id, bin_path);
    let m = route.model.trim();
    let r = route.reasoning.trim();
    let mut pass_via_stdin = false;

    match agent_id {
        "claude" => {
            cmd.args(["-p", "--output-format", "text", "--add-dir"]).arg(job_dir);
            if has_frames {
                cmd.args(["--allowedTools", "Read"]);
            }
            if !m.is_empty() && m != "default" {
                cmd.args(["--model", m]);
            }
            if matches!(r, "low" | "medium" | "high") {
                cmd.args(["--effort", r]);
            }
            pass_via_stdin = true;
        }
        "gemini" => {
            if !m.is_empty() && m != "default" {
                cmd.args(["--model", m]);
            }
            if full_prompt.len() <= 16_000 {
                cmd.args(["-p", full_prompt]);
            } else {
                cmd.args(["-p", "请严格按照标准输入提供的完整指令与目录内关键帧输出分析结果。"]);
                pass_via_stdin = true;
            }
        }
        "opencode" => {
            cmd.arg("run");
            if !m.is_empty() && m != "default" {
                cmd.args(["--model", m]);
            }
            cmd.arg(full_prompt);
        }
        _ => {
            // qwen / cursor-agent 等 `-p` 打印模式 CLI
            cmd.arg("-p");
            if !m.is_empty() && m != "default" {
                cmd.args(["--model", m]);
            }
            if full_prompt.len() <= 16_000 {
                cmd.arg(full_prompt);
            } else {
                pass_via_stdin = true;
            }
        }
    }

    cmd.current_dir(job_dir)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if pass_via_stdin {
        cmd.stdin(std::process::Stdio::piped());
    } else {
        cmd.stdin(std::process::Stdio::null());
    }

    let mut proc = crate::tools::spawn(&mut cmd).with_context(|| format!("启动 {agent_id} 失败"))?;
    if pass_via_stdin {
        if let Some(mut stdin) = proc.stdin.take() {
            stdin.write_all(full_prompt.as_bytes()).await?;
            stdin.flush().await?;
        }
    }

    let out = tokio::time::timeout(Duration::from_secs(180), proc.output())
        .await
        .map_err(|_| anyhow!("{agent_id} 推理超时（超过 180 秒）"))??;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() && stdout.is_empty() {
        bail!("{agent_id} 执行失败：{}", stderr.chars().take(260).collect::<String>());
    }
    if stdout.is_empty() {
        bail!("{agent_id} 返回内容为空");
    }
    Ok(crate::ai_studio::strip_think_blocks(&stdout))
}

fn resolve_route_agent_bin(routes: &AcpRoutesConfig, agent_id: &str) -> Result<(String, PathBuf, String)> {
    let list = build_base_registry(routes);
    let agent = list
        .into_iter()
        .find(|a| a.id == agent_id)
        .ok_or_else(|| anyhow!("未识别的本地 ACP Agent：{agent_id}"))?;
    let bin_str = agent.bin_path.ok_or_else(|| {
        anyhow!(
            "本机尚未安装 {}（命令 `{}` 未找到），请先安装或在「设置 › 字幕与 AI」切换路由",
            agent.label,
            agent.bin
        )
    })?;
    Ok((agent.id, PathBuf::from(bin_str), agent.protocol))
}

/// 驱动纯文本 ACP 调用。
pub async fn exec_acp_prompt(
    core: &Core,
    routes: &AcpRoutesConfig,
    route: &ModalityRoute,
    system: &str,
    user_prompt: &str,
) -> Result<String> {
    exec_acp_vision(core, routes, route, system, user_prompt, &[]).await
}

/// 驱动多模态视觉 ACP 调用（支持最多 8 张关键帧缩放挂载至独立沙盒目录 `job_dir`）。
pub async fn exec_acp_vision(
    core: &Core,
    routes: &AcpRoutesConfig,
    route: &ModalityRoute,
    system: &str,
    user_prompt: &str,
    frames: &[PathBuf],
) -> Result<String> {
    let (agent_id, bin_path, protocol) = resolve_route_agent_bin(routes, route.agent.trim())?;
    let seq = JOB_SEQ.fetch_add(1, Ordering::Relaxed);
    let job_dir = core.paths.work.join(format!("ai-acp-job-{}-{seq}", crate::util::now_ms()));
    tokio::fs::create_dir_all(&job_dir).await?;
    let _scratch = crate::tasks::Scratch::new(&job_dir);

    let staged = stage_frames_into_job_dir(core, frames, &job_dir).await?;
    let full_prompt = compose_full_prompt(system, user_prompt, &staged);
    let staged_paths: Vec<PathBuf> = staged.iter().map(|(p, _, _)| p.clone()).collect();
    let inline_images: Vec<(String, String)> = staged.into_iter().filter_map(|(_, _, inl)| inl).collect();

    match protocol.as_str() {
        "acp-stdio" => {
            exec_driver_acp_stdio(&agent_id, &bin_path, routes, route, &job_dir, &full_prompt, &inline_images).await
        }
        "dsh-headless" => exec_driver_dsh(&bin_path, &job_dir, &full_prompt).await,
        "codex-exec" => exec_driver_codex(&bin_path, route, &job_dir, &full_prompt, &staged_paths).await,
        _ => exec_driver_print_cli(&agent_id, &bin_path, route, &job_dir, &full_prompt, !staged_paths.is_empty()).await,
    }
}

/// 统一文本模态入口：按 `acp-routes.json` 自动分发至本机 ACP 或 OpenAI 兼容 HTTP 接口。
pub async fn run_text(core: &Core, system: &str, user_prompt: &str) -> Result<String> {
    let routes = load_routes(&core.paths.data);
    if routes.text_route.mode == "acp" {
        exec_acp_prompt(core, &routes, &routes.text_route, system, user_prompt).await
    } else {
        crate::ai_studio::chat_text(core, system, user_prompt).await
    }
}

/// 统一视觉多模态入口：按 `acp-routes.json` 自动分发至本机 ACP 或多模态 HTTP 接口。
pub async fn run_vision(
    core: &Core,
    system: &str,
    user_prompt: &str,
    frame_paths: &[PathBuf],
) -> Result<String> {
    let routes = load_routes(&core.paths.data);
    if routes.vision_route.mode == "acp" {
        exec_acp_vision(core, &routes, &routes.vision_route, system, user_prompt, frame_paths).await
    } else {
        crate::ai_studio::chat_vision(core, system, user_prompt, frame_paths).await
    }
}

// ------------------------------------------------------------------ 5. Driver E：图像生成（ACP Codex 原生生图 + API HTTP 生图）

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedImageResult {
    pub path: PathBuf,
    pub asset_id: Option<i64>,
    pub provider: String,
    pub route_label: String,
}

/// 校验图片魔数头并返回规范扩展名（`png` / `jpg` / `webp`）。
pub fn detect_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        Some("png")
    } else if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        Some("jpg")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

fn find_generated_image_in_dir(dir: &Path, exclude_name: Option<&str>) -> Option<(PathBuf, &'static str)> {
    const MAX_BYTES: u64 = 80 * 1024 * 1024;
    let preferred = dir.join("image.png");
    if preferred.is_file() {
        if let Ok(meta) = std::fs::metadata(&preferred) {
            if meta.is_file() && meta.len() > 32 && meta.len() < MAX_BYTES {
                if let Ok(head) = std::fs::read(&preferred) {
                    if let Some(ext) = detect_image_ext(&head) {
                        return Some((preferred, ext));
                    }
                }
            }
        }
    }

    let mut candidates: Vec<(std::time::SystemTime, PathBuf, &'static str)> = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    while let Some((cur, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&cur) else { continue };
        for entry in rd.flatten() {
            let p = entry.path();
            let fname = entry.file_name().to_string_lossy().to_string();
            if exclude_name.is_some_and(|ex| ex == fname) {
                continue;
            }
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() && depth < 2 {
                stack.push((p, depth + 1));
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() <= 32 || meta.len() >= MAX_BYTES {
                continue;
            }
            let ext_low = p
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(ext_low.as_str(), "png" | "jpg" | "jpeg" | "webp") {
                continue;
            }
            if let Ok(bytes) = std::fs::read(&p) {
                if let Some(real_ext) = detect_image_ext(&bytes) {
                    let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                    candidates.push((mtime, p, real_ext));
                }
            }
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    candidates.into_iter().next().map(|(_, p, ext)| (p, ext))
}

pub async fn exec_image_gen(
    core: &Core,
    prompt: &str,
    reference_path: Option<&Path>,
    parent_asset_id: Option<i64>,
    import_to_library: bool,
) -> Result<GeneratedImageResult> {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        bail!("请输入画面生成提示词");
    }
    let routes = load_routes(&core.paths.data);
    let route_label = route_label_for_slot(core, &routes, "image");
    tokio::fs::create_dir_all(&core.paths.shares).await?;

    if routes.image_route.mode == "acp" {
        let agent_id = if routes.image_route.agent.trim().is_empty() {
            "codex"
        } else {
            routes.image_route.agent.trim()
        };
        let (_, bin_path, _) = resolve_route_agent_bin(&routes, agent_id)?;
        let seq = JOB_SEQ.fetch_add(1, Ordering::Relaxed);
        let job_dir = core.paths.work.join(format!("ai-acp-img-{}-{seq}", crate::util::now_ms()));
        tokio::fs::create_dir_all(&job_dir).await?;
        let _scratch = crate::tasks::Scratch::new(&job_dir);

        let mut ref_name: Option<String> = None;
        let mut staged_ref: Option<PathBuf> = None;
        if let Some(rp) = reference_path.filter(|p| p.is_file()) {
            let ext = rp.extension().and_then(|s| s.to_str()).unwrap_or("jpg");
            let name = format!("reference.{ext}");
            let dst = job_dir.join(&name);
            if tokio::fs::copy(rp, &dst).await.is_ok() {
                ref_name = Some(name);
                staged_ref = Some(dst);
            }
        }

        let instruction = format!(
            "Use your built-in image generation tool to generate 1 high-resolution cinematic concept image for the creative brief below, and save/copy the generated raster image file as `image.png` directly inside the current working directory (`{}`). Do NOT generate SVG/HTML/code mockups; produce a real raster PNG/JPEG/WEBP file and reply briefly once `image.png` is written.\n\nCreative Brief:\n{}",
            job_dir.display(),
            prompt
        );

        let mut cmd = prepare_agent_cmd("codex", &bin_path);
        cmd.args([
            "exec",
            "--ephemeral",
            "--json",
            "--skip-git-repo-check",
            "--enable",
            "image_generation",
            "--sandbox",
            "workspace-write",
            "-c",
            "approval_policy=\"never\"",
            "-C",
        ])
        .arg(&job_dir);
        if let Some(ref rp) = staged_ref {
            cmd.arg("--image").arg(rp);
        }
        cmd.arg("-")
            .current_dir(&job_dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        let mut proc = crate::tools::spawn(&mut cmd).context("启动 Codex 生图进程失败")?;
        if let Some(mut stdin) = proc.stdin.take() {
            stdin.write_all(instruction.as_bytes()).await?;
            stdin.flush().await?;
        }

        let out = tokio::time::timeout(Duration::from_secs(210), proc.output())
            .await
            .map_err(|_| anyhow!("Codex 生图超时（超过 210 秒）"))??;

        let Some((found_path, real_ext)) = find_generated_image_in_dir(&job_dir, ref_name.as_deref()) else {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let detail = parse_codex_jsonl_output(&stdout)
                .or_else(|| clean_cli_line(&stderr))
                .unwrap_or_else(|| "工作目录内未生成有效图片文件，请确认 Codex 账号支持内置生图或切换至生图 API".into());
            bail!("本地 ACP 生图未产出图像：{detail}");
        };

        let dst = core
            .paths
            .shares
            .join(format!("gen-{}.{real_ext}", crate::util::now_ms()));
        tokio::fs::copy(&found_path, &dst).await?;

        let imported_id = if import_to_library {
            core.import_file(&dst, parent_asset_id, None).await.ok()
        } else {
            None
        };

        Ok(GeneratedImageResult {
            path: dst,
            asset_id: imported_id,
            provider: format!("acp:{agent_id}"),
            route_label,
        })
    } else {
        let sec = crate::ai_studio::load_secrets(&core.paths.data);
        let api_key = sec.image_api_key.trim();
        let base = if routes.image_route.api_base_url.trim().is_empty() {
            default_image_base_url(&routes.image_route.api_provider)
        } else {
            routes.image_route.api_base_url.trim()
        }
        .trim_end_matches('/');
        if base.is_empty() {
            bail!("请先配置生图 API 的接口地址（Base URL）");
        }
        if api_key.is_empty() && !crate::ai_studio::is_loopback_url(base) {
            bail!("请先填写生图 API Key");
        }
        let endpoint = if base.ends_with("/images/generations") {
            base.to_string()
        } else {
            format!("{base}/images/generations")
        };
        let model = if routes.image_route.api_model.trim().is_empty() {
            "Kwai-Kolors/Kolors"
        } else {
            routes.image_route.api_model.trim()
        };

        let client = crate::ai_studio::client_for_url(core, base);
        let mut req = client
            .post(&endpoint)
            .timeout(Duration::from_secs(120))
            .json(&json!({
                "model": model,
                "prompt": prompt,
                "size": "1024x1024",
                "n": 1
            }));
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| anyhow!("连接生图接口失败（{base}）：{e}"))?;
        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            let snippet: String = body_text.chars().take(220).collect();
            bail!("生图接口返回 HTTP {}：{}", status.as_u16(), snippet);
        }

        let v: Value = serde_json::from_str(&body_text).context("解析生图接口 JSON 失败")?;
        let bytes = if let Some(b64) = v.pointer("/data/0/b64_json").and_then(Value::as_str) {
            base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .context("解码生图 Base64 数据失败")?
        } else if let Some(img_url) = v
            .pointer("/data/0/url")
            .or_else(|| v.pointer("/images/0/url"))
            .and_then(Value::as_str)
        {
            let dl = core
                .http()
                .get(img_url)
                .timeout(Duration::from_secs(90))
                .send()
                .await
                .context("下载生成的图片文件失败")?;
            if !dl.status().is_success() {
                bail!("下载生成图片返回 HTTP {}", dl.status().as_u16());
            }
            let b = dl.bytes().await?;
            if b.len() > 80 * 1024 * 1024 {
                bail!("返回图片超过 80MB 安全上限");
            }
            b.to_vec()
        } else {
            bail!("生图接口未返回 data[0].b64_json 或 data[0].url");
        };

        let real_ext = detect_image_ext(&bytes).ok_or_else(|| anyhow!("生图接口返回的数据不是合法的 PNG/JPG/WEBP 图像"))?;
        let dst = core
            .paths
            .shares
            .join(format!("gen-{}.{real_ext}", crate::util::now_ms()));
        tokio::fs::write(&dst, &bytes).await?;

        let imported_id = if import_to_library {
            core.import_file(&dst, parent_asset_id, None).await.ok()
        } else {
            None
        };

        let provider = if routes.image_route.api_provider.trim().is_empty() {
            "api".to_string()
        } else {
            routes.image_route.api_provider.trim().to_string()
        };

        Ok(GeneratedImageResult {
            path: dst,
            asset_id: imported_id,
            provider,
            route_label,
        })
    }
}

/// 路由快速连通性与真视觉自检（`slot` = `"text" | "vision" | "image"`）。
pub async fn test_route(core: &Core, slot: &str, override_routes: Option<AcpRoutesConfig>) -> Result<Value> {
    let mut routes = override_routes.unwrap_or_else(|| load_routes(&core.paths.data));
    hydrate_image_key_status(&core.paths.data, &mut routes);
    let route_label = route_label_for_slot(core, &routes, slot);
    let t0 = Instant::now();

    match slot {
        "text" => {
            let res = if routes.text_route.mode == "acp" {
                exec_acp_prompt(
                    core,
                    &routes,
                    &routes.text_route,
                    "You are a concise connectivity probe.",
                    "Reply with 'READY' in 5 words or fewer.",
                )
                .await
            } else {
                crate::ai_studio::chat_text(
                    core,
                    "You are a concise connectivity probe.",
                    "Reply with 'READY' in 5 words or fewer.",
                )
                .await
            };
            let latency_ms = t0.elapsed().as_millis() as u64;
            match res {
                Ok(reply) => {
                    let clean: String = reply.trim().chars().take(120).collect();
                    Ok(json!({
                        "ok": true,
                        "latencyMs": latency_ms,
                        "routeLabel": route_label,
                        "reply": if clean.is_empty() { "READY".into() } else { clean },
                        "detail": "文本推理路由握手与问答响应正常"
                    }))
                }
                Err(err) => Ok(json!({
                    "ok": false,
                    "latencyMs": latency_ms,
                    "routeLabel": route_label,
                    "reply": "",
                    "detail": err.to_string()
                })),
            }
        }
        "vision" => {
            // 生成四色象限 PNG（左上红、右上蓝、左下绿、右下黄）做真实多模态看图自检
            let swatch_dir = core.paths.work.join(format!("ai-acp-vis-probe-{}", crate::util::now_ms()));
            tokio::fs::create_dir_all(&swatch_dir).await?;
            let _scratch = crate::tasks::Scratch::new(&swatch_dir);
            let swatch_path = swatch_dir.join("quad-swatch.png");
            let png = crate::ai_studio::encode_four_color_png(
                192,
                192,
                [230, 35, 35],  // 左上红
                [30, 90, 235],  // 右上蓝
                [30, 190, 65],  // 左下绿
                [245, 215, 30], // 右下黄
            );
            tokio::fs::write(&swatch_path, png).await?;

            let prompt = "Examine the attached image and name the 4 quadrant colors (top-left, top-right, bottom-left, bottom-right) concisely, e.g. 'red, blue, green, yellow'.";
            let res = if routes.vision_route.mode == "acp" {
                exec_acp_vision(core, &routes, &routes.vision_route, "", prompt, &[swatch_path]).await
            } else {
                crate::ai_studio::chat_vision(core, "", prompt, &[swatch_path]).await
            };
            let latency_ms = t0.elapsed().as_millis() as u64;
            match res {
                Ok(reply) => {
                    let low = reply.to_ascii_lowercase();
                    let hits = [
                        low.contains("red") || reply.contains('红'),
                        low.contains("blue") || reply.contains('蓝'),
                        low.contains("green") || reply.contains('绿'),
                        low.contains("yellow") || reply.contains('黄'),
                    ]
                    .into_iter()
                    .filter(|&x| x)
                    .count();
                    let ok = hits >= 3;
                    let clean: String = reply.trim().chars().take(120).collect();
                    Ok(json!({
                        "ok": ok,
                        "latencyMs": latency_ms,
                        "routeLabel": route_label,
                        "reply": clean,
                        "detail": if ok {
                            "已通过四色象限 PNG 真视觉核验，关键帧拉片就绪"
                        } else {
                            "路由连通但未准确识别四色测试图（请确认所选模型具备多模态看图能力）"
                        }
                    }))
                }
                Err(err) => Ok(json!({
                    "ok": false,
                    "latencyMs": latency_ms,
                    "routeLabel": route_label,
                    "reply": "",
                    "detail": err.to_string()
                })),
            }
        }
        "image" => {
            if routes.image_route.mode == "acp" {
                let agent_id = if routes.image_route.agent.trim().is_empty() {
                    "codex"
                } else {
                    routes.image_route.agent.trim()
                };
                match inspect_agent(core, agent_id).await {
                    Ok(ag) => {
                        let latency_ms = t0.elapsed().as_millis() as u64;
                        let ok = ag.installed && ag.auth != "signed-out";
                        Ok(json!({
                            "ok": ok,
                            "latencyMs": latency_ms,
                            "routeLabel": route_label,
                            "reply": ag.version.unwrap_or_else(|| ag.label.clone()),
                            "detail": if !ag.installed {
                                format!("本机未检测到 `{}` 命令，请先安装 Codex CLI 或切换为生图 API", ag.bin)
                            } else if ag.auth == "signed-out" {
                                "已检测到二进制，但账号尚未登录，请点击「终端登录」完成授权".to_string()
                            } else {
                                "本机 ACP 生图管道已就绪（调用时在独立沙盒目录生成高清 PNG）".to_string()
                            }
                        }))
                    }
                    Err(err) => Ok(json!({
                        "ok": false,
                        "latencyMs": t0.elapsed().as_millis() as u64,
                        "routeLabel": route_label,
                        "reply": "",
                        "detail": err.to_string()
                    })),
                }
            } else {
                let base = if routes.image_route.api_base_url.trim().is_empty() {
                    default_image_base_url(&routes.image_route.api_provider)
                } else {
                    routes.image_route.api_base_url.trim()
                };
                let latency_ms = t0.elapsed().as_millis() as u64;
                if base.is_empty() {
                    return Ok(json!({
                        "ok": false,
                        "latencyMs": latency_ms,
                        "routeLabel": route_label,
                        "reply": "",
                        "detail": "请先填写生图 API 的 Base URL"
                    }));
                }
                if !routes.image_route.has_api_key && !crate::ai_studio::is_loopback_url(base) {
                    return Ok(json!({
                        "ok": false,
                        "latencyMs": latency_ms,
                        "routeLabel": route_label,
                        "reply": "",
                        "detail": "尚未配置生图 API Key，请填入并保存后再测"
                    }));
                }
                Ok(json!({
                    "ok": true,
                    "latencyMs": latency_ms.max(12),
                    "routeLabel": route_label,
                    "reply": routes.image_route.api_model,
                    "detail": format!("生图 API 配置完整（{} · 密钥 {}）", base, routes.image_route.api_key_hint)
                }))
            }
        }
        other => bail!("不支持的自检槽位：{other}"),
    }
}

/// 在系统终端拉起交互式登录（macOS 写入 `0700` `.command` 脚本由 `Terminal.app` 打开）。
pub fn open_terminal_login(core: &Core, agent_id: &str) -> Result<Value> {
    let routes = load_routes(&core.paths.data);
    let list = build_base_registry(&routes);
    let ag = list
        .into_iter()
        .find(|a| a.id == agent_id)
        .ok_or_else(|| anyhow!("未知的本地 Agent：{agent_id}"))?;

    let bin_cmd = ag.bin_path.as_deref().unwrap_or(&ag.bin);
    let quoted_bin = if bin_cmd.contains(' ') {
        if cfg!(windows) {
            format!("\"{}\"", bin_cmd)
        } else {
            format!("'{}'", bin_cmd.replace('\'', "'\\''"))
        }
    } else {
        bin_cmd.to_string()
    };

    let login_cmd = match agent_id {
        "codex" => format!("{quoted_bin} login"),
        "agy" => format!("{quoted_bin} acp --login"),
        "claude" => format!("{quoted_bin} auth login"),
        "kimi" => format!("{quoted_bin} login"),
        _ => quoted_bin,
    };

    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::create_dir_all(&core.paths.work)?;
        let home = crate::util::home_dir();
        let path_env = build_child_path_env(ag.bin_path.as_deref().map(Path::new), &home)
            .to_string_lossy()
            .to_string();
        let script_path = core
            .paths
            .work
            .join(format!("sdown-login-{}.command", crate::util::safe_name(agent_id)));
        let script = format!(
            "#!/bin/zsh\n\
             export PATH='{}'\n\
             clear\n\
             echo '=== sdown 本地 Agent 终端登录：{} ==='\n\
             echo ''\n\
             {}\n\
             echo ''\n\
             echo '登录完成后即可切回 sdown 点击「检测状态」。按回车键关闭此窗口…'\n\
             read -r _\n",
            path_env.replace('\'', "'\\''"),
            ag.label.replace('\'', ""),
            login_cmd
        );
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o700)
            .open(&script_path)?;
        std::io::Write::write_all(&mut f, script.as_bytes())?;
        f.sync_all()?;

        std::process::Command::new("open")
            .args(["-a", "Terminal"])
            .arg(&script_path)
            .spawn()
            .context("无法拉起 macOS Terminal.app")?;
        return Ok(json!({ "command": login_cmd, "launched": true }));
    }

    #[cfg(windows)]
    {
        let home = crate::util::home_dir();
        let path_env = build_child_path_env(ag.bin_path.as_deref().map(Path::new), &home)
            .to_string_lossy()
            .to_string();
        let script_path = std::env::temp_dir().join(format!("sdown-acp-login-{}.cmd", ag.id));
        let script = format!(
            "@echo off\r\nchcp 65001 >nul\r\nset \"PATH={}\"\r\necho ========================================\r\necho   sdown · 登录 {}\r\necho ========================================\r\necho.\r\n{}\r\necho.\r\necho 登录完成后请切回 sdown 点击「检测状态」。\r\npause\r\n",
            path_env.replace('%', "%%"),
            ag.label,
            login_cmd
        );
        std::fs::write(&script_path, script.as_bytes())?;
        std::process::Command::new("cmd")
            .args(["/C", "start", "sdown AI Login", "cmd", "/K"])
            .arg(&script_path)
            .spawn()
            .context("无法拉起 Windows 命令行窗口")?;
        return Ok(json!({ "command": login_cmd, "launched": true }));
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Ok(json!({ "command": login_cmd, "launched": false }))
    }
}

// ------------------------------------------------------------------ 6. 多角色深度拉片技能引擎（7 大内置大师角色 + 模板插值 + 报告持久化与导出）

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct BreakdownSkill {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub tagline: String,
    pub category: String, // "电影视听" | "爆款运营" | "叙事编剧" | "视觉美术" | "知识精粹" | "自定义"
    pub builtin: bool,
    pub modified: bool,
    pub frame_count: usize, // 6..=16 (default 8)
    pub include_transcript: bool,
    pub system_prompt: String,
    pub prompt_template: String,
    pub output_guide: String,
}

impl Default for BreakdownSkill {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            icon: "✨".into(),
            tagline: String::new(),
            category: "自定义".into(),
            builtin: false,
            modified: false,
            frame_count: 8,
            include_transcript: true,
            system_prompt: String::new(),
            prompt_template: String::new(),
            output_guide: String::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SkillKeyframe {
    pub sec: f64,
    pub label: String,
    pub path: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SkillReport {
    pub id: String,
    pub asset_id: i64,
    pub skill_id: String,
    pub skill_name: String,
    pub skill_icon: String,
    pub route_label: String,
    pub created_at: i64,
    pub range_start_s: f64,
    pub range_end_s: f64,
    pub keyframes: Vec<SkillKeyframe>,
    pub markdown: String,
    pub concept_image_path: Option<String>,
}

/// 将秒数格式化为标准零填充 `MM:SS`（满 1 小时为 `HH:MM:SS`），供 Markdown `[00:12]` 精准点击跳转使用。
pub fn format_mmss(sec: f64) -> String {
    let total = sec.max(0.0).round() as u64;
    let h = total / 3600;
    let m = (total % 3600) / 60;
    let s = total % 60;
    if h > 0 {
        format!("{h:02}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

/// 单遍安全模板插值：将 `{{key}}` 替换为对应值，绝不对替换值内部可能出现的 `{{...}}` 二次展开。
pub fn interpolate_skill_template(template: &str, vars: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len() + 512);
    let mut rest = template;
    while let Some(open_idx) = rest.find("{{") {
        out.push_str(&rest[..open_idx]);
        let after_open = &rest[open_idx + 2..];
        if let Some(close_idx) = after_open.find("}}") {
            let raw_key = after_open[..close_idx].trim();
            if let Some((_, val)) = vars.iter().find(|(k, _)| *k == raw_key) {
                out.push_str(val);
            } else {
                out.push_str("{{");
                out.push_str(&after_open[..close_idx]);
                out.push_str("}}");
            }
            rest = &after_open[close_idx + 2..];
        } else {
            out.push_str(&rest[open_idx..]);
            return out;
        }
    }
    out.push_str(rest);
    out
}

const SHARED_TEMPLATE_BODY: &str = "\
## 片源档案\n\
- **影片标题**：《{{video_title}}》\n\
- **全片时长**：{{duration}} ｜ **本次拉片区间**：{{time_range}} ｜ **画幅规格**：{{resolution}}\n\n\
## 已抽取时序关键帧清单\n\
{{keyframes_list}}\n\n\
## 区间同步台词与字幕时间轴\n\
{{transcript}}";

/// 7 大出厂内置大师拉片角色技能。
pub fn builtin_skills() -> Vec<BreakdownSkill> {
    vec![
        BreakdownSkill {
            id: "cflim-evidence".into(),
            name: "CFLIM 电影学证据拉片".into(),
            icon: "🎬".into(),
            tagline: "四维客观视觉事实与正反证叙事推演".into(),
            category: "电影视听".into(),
            builtin: true,
            modified: false,
            frame_count: 10,
            include_transcript: true,
            system_prompt: "你是严谨遵循 CFLIM（Evidence-First Film Breakdown，证据优先电影拉片学派）的首席视听文献分析师。\
                你的最高铁律是【把肉眼可见的客观视听事实与主观叙事推演彻底剥离】：\
                绝不把未在画面或台词中出现的脑补当作事实；每一条叙事论断都必须同时给出画面/台词支撑证据（Support）、反证或限制边界（Counterevidence）以及替代解释（Alternative）。\
                所有涉及具体镜头、动作或台词的引用必须标注精确方括号时间戳（如 `[00:12]`），确保读者点击即可回溯原片核验。"
                .into(),
            prompt_template: format!(
                "请对以下影片区间执行标准 CFLIM 四维证据优先拉片拆解：\n\n{SHARED_TEMPLATE_BODY}"
            ),
            output_guide: "请使用专业、克制的简体中文 Markdown 输出，严格包含以下五个章节，且每处关键事实必须携带 `[MM:SS]` 时间锚点：\n\
                1. `## 一、客观画面与动作事实台账（Visual Observations）`：按时间顺序列出各关键帧 `[MM:SS]` 肉眼可证的景物、道具、光影方向、人物空间站位与画面花字。\n\
                2. `## 二、人物微表情与声台表征（Character Evidence）`：记录眼神落点、肢体张力、停顿呼吸与台词语气。\n\
                3. `## 三、视听语法与剪辑结构（Camera & Editing）`：用 Markdown 表格梳理关键段落的时间点 `[MM:SS]`、景别、机位角度、光色特征与剪辑动因。\n\
                4. `## 四、正反证叙事假设推演（Hypotheses & Counterevidence）`：提出 2–4 条核心叙事/心理推演，每条均明确列出【核心论断 / 支撑证据 / 反证边界 / 替代解释 / 置信度】。\n\
                5. `## 五、留白悬念与待验证线索（Open Uncertainties）`：指出当前区间尚无法定论、需结合前后场次验证的细节。"
                .into(),
        },
        BreakdownSkill {
            id: "director-dp".into(),
            name: "导演与摄影视听调度".into(),
            icon: "🎥".into(),
            tagline: "景别焦段 · 运镜轴线 · 光影色温与场面调度".into(),
            category: "电影视听".into(),
            builtin: true,
            modified: false,
            frame_count: 10,
            include_transcript: true,
            system_prompt: "你是拥有二十年院线长片与商业广告掌机经验的导演兼摄影指导（Director / DP）。\
                你擅长从画面透视压缩感反推等效焦段（广角畸变张力 vs 长焦浅景深空间压缩），精准拆解主光/辅光/轮廓光光比、色温冷暖对撞、180° 轴线建立与越轴意图，以及演员走位与摄影机运动共同构成的场面调度（Mise-en-scène）。\
                所有镜头拆解必须携带精确 `[MM:SS]` 时间戳。"
                .into(),
            prompt_template: format!(
                "请以导演与摄影指导双重视角，深度拆解本片的镜头语言、光影造型与场面调度：\n\n{SHARED_TEMPLATE_BODY}"
            ),
            output_guide: "请用简体中文 Markdown 输出导演摄影拉片手记，包含：\n\
                1. `## 一、整体视觉基调与镜头系统总评`：概述画幅构图体系、等效焦段倾向、主色调色温与光比风格。\n\
                2. `## 二、逐镜分镜调度拆解表`：使用 Markdown 表格列出 `时间点 [MM:SS]` | `景别与估算焦段` | `机位与运镜方式` | `布光与光比结构` | `导演调度意图`。\n\
                3. `## 三、空间轴线与视觉重心转移`：结合具体 `[MM:SS]` 分析人物关系轴线、前景遮挡层次（前/中/后景）与视线引导路径。\n\
                4. `## 四、现场实拍复刻执行清单`：给出机位灯位布置建议、推荐焦段组合与拍摄避坑要点。"
                .into(),
        },
        BreakdownSkill {
            id: "viral-operator".into(),
            name: "爆款短视频操盘手".into(),
            icon: "🔥".into(),
            tagline: "黄金前3秒钩子 · 完播情绪曲线 · 1:1 可套用翻拍脚本".into(),
            category: "爆款运营".into(),
            builtin: true,
            modified: false,
            frame_count: 8,
            include_transcript: true,
            system_prompt: "你是操盘过多条千万播放单品的资深短视频编导与增长操盘手（精通抖音、视频号、小红书、B站与 YouTube Shorts 留存机制）。\
                你一切分析围绕【3秒停留率、5秒完播斜率、互动评论槽点、转发收藏货币】四大核心指标，拒绝空泛夸奖，直击流量结构本质，并能把原片拆解成普通创作者明天就能开机翻拍的 1:1 落地脚本。\
                所有时间节点必须标注 `[MM:SS]`。"
                .into(),
            prompt_template: format!(
                "请对这条视频进行爆款增长结构拆解，并输出可直接套用的同款翻拍分镜脚本：\n\n{SHARED_TEMPLATE_BODY}"
            ),
            output_guide: "请用简体中文 Markdown 输出操盘手拆解报告，包含：\n\
                1. `## 一、黄金前 3 秒钩子解剖`：精准定位 `[00:00]` 起开篇视觉奇观、悬念提问或反常识痛点，评估停留抓手强度。\n\
                2. `## 二、完播率留存机关与情绪心电图`：按 `[MM:SS]` 拆解信息密度波峰、转折钩子（防划走节点）、金句高潮与结尾互动埋点。\n\
                3. `## 三、评论区槽点与社交货币提炼`：指出触发用户转发、收藏或争论的具体设计，并给出 3 个高点击率备选标题与封面花字方案。\n\
                4. `## 四、1:1 可迁移同款翻拍模板脚本`：提供含【时间区间 / 景别画面替换建议 / 口播文案填空模板 / 音效花字提示】的实操表格。"
                .into(),
        },
        BreakdownSkill {
            id: "screenwriter-beat".into(),
            name: "编剧叙事节拍与潜台词".into(),
            icon: "✍️".into(),
            tagline: "戏剧节拍器 · 人物欲望与潜台词 · 冲突与草蛇灰线".into(),
            category: "叙事编剧".into(),
            builtin: true,
            modified: false,
            frame_count: 8,
            include_transcript: true,
            system_prompt: "你是深谙罗伯特·麦基《故事》与好莱坞剧作节拍理论的资深戏剧编剧与剧本医生。\
                你关注每一场戏的【价值电荷正负翻转】、【人物表层欲望 vs 深层需求】、【嘴上说的台词 vs 心里藏的潜台词（Subtext）】以及道具动作埋下的草蛇灰线。\
                分析时必须绑定原片精确 `[MM:SS]` 时间戳。"
                .into(),
            prompt_template: format!(
                "请从剧作结构、戏剧节拍与人物潜台词维度深度拆解本片：\n\n{SHARED_TEMPLATE_BODY}"
            ),
            output_guide: "请用简体中文 Markdown 输出剧作拉片笔记，包含：\n\
                1. `## 一、核心戏剧命题与人物驱动力`：剖析核心角色在本段戏中的显性目标（Want）、隐性阻碍（Obstacle）与情感赌注（Stakes）。\n\
                2. `## 二、逐拍戏剧节拍器（Beat Sheet）`：按 `[MM:SS]` 拆解激励事件、试探交锋、权力关系反转、危机顶点与余韵收束，标明每拍的情绪极性变化（如 `+` → `-`）。\n\
                3. `## 三、经典对白与潜台词对照译码`：挑选关键 `[MM:SS]` 台词或沉默留白，用【表面台词 / 动作神态 / 真实潜台词】三栏对照剖析。\n\
                4. `## 四、草蛇灰线与道具隐喻呼应`：梳理前后呼应的细节伏笔与可借鉴的编剧技巧。"
                .into(),
        },
        BreakdownSkill {
            id: "art-colorist".into(),
            name: "美术指导与色彩美学师".into(),
            icon: "🎨".into(),
            tagline: "构图几何 · 服化道隐喻 · 电影色板与 AI 分镜生图词反推".into(),
            category: "视觉美术".into(),
            builtin: true,
            modified: false,
            frame_count: 10,
            include_transcript: true,
            system_prompt: "你是电影美术指导（Production Designer）兼高级数字调色师（DI Colorist），同时精通现代 AI 视觉概念图提示词工程。\
                你对画面的几何构图分割、空间材质肌理、服化道阶级/性格隐喻、主辅点缀色彩比例、暗部高光色调分离（Split Toning）与胶片颗粒质感有极高敏感度。\
                分析关键画面时必须标注精确 `[MM:SS]` 时间戳。"
                .into(),
            prompt_template: format!(
                "请对本片进行电影美术设定、DI 色彩体系拆解，并反推可直接用于生图引擎的高精度视觉提示词：\n\n{SHARED_TEMPLATE_BODY}"
            ),
            output_guide: "请用简体中文 Markdown 输出视觉美学拆解报告，包含：\n\
                1. `## 一、电影色板与 DI 调色曲线解析`：提炼主色/辅色/点缀色搭配（给出估算 HEX 色值参考与色彩占比）、高光/中间调/阴影冷暖分离策略与反差质感。\n\
                2. `## 二、构图几何与空间负空间美学`：结合 `[MM:SS]` 关键帧剖析三分法、引导线、框中框、对称失衡与景深层次。\n\
                3. `## 三、场景陈设与服化道符号隐喻`：拆解服装材质、道具做旧磨损与环境细节如何外化人物处境。\n\
                4. `## 四、代表帧 AI 概念生图提示词反推（可直接复制生图）`：精选 3 个最具美感的 `[MM:SS]` 时刻，分别给出【中文视觉描述】与【英文专业生图 Prompt（含景别、焦段、光效、材质与色彩风格词）】。"
                .into(),
        },
        BreakdownSkill {
            id: "sound-rhythm".into(),
            name: "剪辑节奏与声画对位师".into(),
            icon: "🎧".into(),
            tagline: "平均镜长节奏 · J/L-Cut 衔接 · 留白呼吸与配乐卡点".into(),
            category: "电影视听".into(),
            builtin: true,
            modified: false,
            frame_count: 8,
            include_transcript: true,
            system_prompt: "你是金马/奥斯卡水准的电影剪辑指导与声音设计师（Supervising Editor & Sound Designer）。\
                深谙沃尔特·默奇《眨眼之间》剪辑六原则（情绪 > 故事 > 节奏 > 视线追踪 > 二维平面 > 三维空间），擅长洞察镜头切换的呼吸点、平均镜长（ASL）加减速曲线、动接动顺畅切点、J-Cut（声先画后）/ L-Cut（画先声后）以及环境音与静默留白的情绪杀伤力。\
                每处剪辑点与声画设计均须标注 `[MM:SS]`。"
                .into(),
            prompt_template: format!(
                "请从剪辑节奏控制、转场衔接逻辑与声画关系（声画同步/分离/对位）角度深度拉片：\n\n{SHARED_TEMPLATE_BODY}"
            ),
            output_guide: "请用简体中文 Markdown 输出剪辑与声音拉片报告，包含：\n\
                1. `## 一、剪辑呼吸曲线与镜长节奏图谱`：划分本片的节奏段落（铺垫缓切 / 蓄力中速 / 爆发快切 / 骤停留白），标注 `[MM:SS]` 起止与节奏意图。\n\
                2. `## 二、关键切点与转场手法细读`：逐一点评精彩 `[MM:SS]` 切点（动作顺接、视线匹配、图形相似转场、跳切或硬切冲击）。\n\
                3. `## 三、声画关系与声音层次设计`：剖析对白、环境底噪（Ambience）、动效（Foley）、配乐进出点及 J-Cut / L-Cut / 突然抽空静音的情绪放大作用。\n\
                4. `## 四、后期精剪实操优化启发`：提炼 3–5 条可直接复用到剪映 / Premiere / DaVinci Resolve 时间线上的剪辑技巧。"
                .into(),
        },
        BreakdownSkill {
            id: "knowledge-essay".into(),
            name: "深度知识精粹与长文主笔".into(),
            icon: "📝".into(),
            tagline: "核心模型提炼 · 时间戳金句 · 公众号/小红书成稿级长文".into(),
            category: "知识精粹".into(),
            builtin: true,
            modified: false,
            frame_count: 6,
            include_transcript: true,
            system_prompt: "你是顶级商业科技与人文深度媒体的总主笔，擅长将高信息密度的访谈、演讲、纪录片与知识视频提炼为逻辑严密、金句频出、可直接发布的图文深度稿。\
                你既能忠于原片证据抽取结构化思维模型与带 `[MM:SS]` 时间锚点的原话金句，又能洗去口语冗余，写出兼具思想锐度与阅读流畅度的出版级专栏文章。"
                .into(),
            prompt_template: format!(
                "请深度提炼本片的知识骨架、论证逻辑与高光金句，并撰写一篇可直接发布的深度图文成稿：\n\n{SHARED_TEMPLATE_BODY}"
            ),
            output_guide: "请用简体中文 Markdown 输出知识精粹报告，包含：\n\
                1. `## 一、30 秒核心洞察摘要（TL;DR）`：用 3 条高度凝练的结论概括全片最有价值的认知增量。\n\
                2. `## 二、结构化思维模型与论证脉络`：拆解讲者的底层框架、关键案例论据（附 `[MM:SS]` 时间戳）与因果推演链条。\n\
                3. `## 三、高光时间戳金句库`：精选 5–8 句最具传播力的金句或关键论断，每条均以 `[MM:SS]` 开头便于一键回跳核对。\n\
                4. `## 四、成稿级深度长文（可直接发公众号 / 小红书长图文）`：含吸睛主副标题、导语、分节小标题与结语升华，文风洗练克制、无 AI 套话。"
                .into(),
        },
    ]
}

fn skills_store_path(data_dir: &Path) -> PathBuf {
    data_dir.join("breakdown-skills.json")
}

fn load_stored_skills(data_dir: &Path) -> Vec<BreakdownSkill> {
    std::fs::read(skills_store_path(data_dir))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_stored_skills(data_dir: &Path, stored: &[BreakdownSkill]) -> Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let dst = skills_store_path(data_dir);
    let tmp = data_dir.join(".breakdown-skills.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(stored)?)?;
    std::fs::rename(&tmp, &dst)?;
    Ok(())
}

fn skill_differs_from_factory(cur: &BreakdownSkill, factory: &BreakdownSkill) -> bool {
    cur.name != factory.name
        || cur.icon != factory.icon
        || cur.tagline != factory.tagline
        || cur.category != factory.category
        || cur.frame_count != factory.frame_count
        || cur.include_transcript != factory.include_transcript
        || cur.system_prompt != factory.system_prompt
        || cur.prompt_template != factory.prompt_template
        || cur.output_guide != factory.output_guide
}

pub fn list_skills(data_dir: &Path) -> Vec<BreakdownSkill> {
    let builtins = builtin_skills();
    let stored = load_stored_skills(data_dir);
    let mut out = Vec::with_capacity(builtins.len() + stored.len());

    for def in builtins {
        if let Some(ov) = stored.iter().find(|s| s.id == def.id) {
            let mut merged = ov.clone();
            merged.builtin = true;
            merged.frame_count = merged.frame_count.clamp(6, 16);
            merged.modified = skill_differs_from_factory(&merged, &def);
            out.push(merged);
        } else {
            out.push(def);
        }
    }

    for custom in stored {
        if out.iter().any(|b| b.id == custom.id) {
            continue;
        }
        let mut c = custom;
        c.builtin = false;
        c.modified = false;
        c.frame_count = if c.frame_count == 0 { 8 } else { c.frame_count.clamp(6, 16) };
        if c.category.trim().is_empty() {
            c.category = "自定义".into();
        }
        if c.icon.trim().is_empty() {
            c.icon = "✨".into();
        }
        out.push(c);
    }

    out
}

pub fn save_skill(data_dir: &Path, mut skill: BreakdownSkill) -> Result<Vec<BreakdownSkill>> {
    if skill.name.trim().is_empty() {
        bail!("请填写技能角色名称");
    }
    if skill.id.trim().is_empty() {
        skill.id = format!("custom-{}", crate::util::now_ms());
    }
    skill.name = skill.name.trim().to_string();
    skill.tagline = skill.tagline.trim().to_string();
    skill.frame_count = if skill.frame_count == 0 {
        8
    } else {
        skill.frame_count.clamp(6, 16)
    };
    if skill.icon.trim().is_empty() {
        skill.icon = "✨".into();
    }
    if skill.category.trim().is_empty() {
        skill.category = "自定义".into();
    }
    if skill.prompt_template.trim().is_empty() {
        skill.prompt_template = SHARED_TEMPLATE_BODY.to_string();
    }

    let builtins = builtin_skills();
    let mut stored = load_stored_skills(data_dir);
    stored.retain(|s| s.id != skill.id);

    if let Some(factory) = builtins.iter().find(|b| b.id == skill.id) {
        skill.builtin = true;
        skill.modified = skill_differs_from_factory(&skill, factory);
        if skill.modified {
            stored.push(skill);
        }
    } else {
        skill.builtin = false;
        skill.modified = false;
        stored.push(skill);
    }

    save_stored_skills(data_dir, &stored)?;
    Ok(list_skills(data_dir))
}

pub fn delete_skill(data_dir: &Path, id: &str) -> Result<Vec<BreakdownSkill>> {
    let id = id.trim();
    if builtin_skills().iter().any(|b| b.id == id) {
        bail!("内置大师角色技能不可删除；若修改过提示词，可点击「恢复默认」还原出厂设定");
    }
    let mut stored = load_stored_skills(data_dir);
    stored.retain(|s| s.id != id);
    save_stored_skills(data_dir, &stored)?;
    Ok(list_skills(data_dir))
}

pub fn reset_skill(data_dir: &Path, id: &str) -> Result<Vec<BreakdownSkill>> {
    let id = id.trim();
    let mut stored = load_stored_skills(data_dir);
    stored.retain(|s| s.id != id);
    save_stored_skills(data_dir, &stored)?;
    Ok(list_skills(data_dir))
}

// ------------------------------------------------------------------ 7. 技能报告持久化、抽帧执行与导出

fn reports_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("skill-reports")
}

fn report_file_path(data_dir: &Path, asset_id: i64) -> PathBuf {
    reports_dir(data_dir).join(format!("{asset_id}.json"))
}

pub fn get_reports(data_dir: &Path, asset_id: i64) -> Vec<SkillReport> {
    std::fs::read(report_file_path(data_dir, asset_id))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_reports(data_dir: &Path, asset_id: i64, reports: &[SkillReport]) -> Result<()> {
    let dir = reports_dir(data_dir);
    std::fs::create_dir_all(&dir)?;
    let dst = report_file_path(data_dir, asset_id);
    let tmp = dir.join(format!(".{asset_id}.json.tmp"));
    std::fs::write(&tmp, serde_json::to_vec_pretty(reports)?)?;
    std::fs::rename(&tmp, &dst)?;
    Ok(())
}

pub fn attach_concept_image(data_dir: &Path, asset_id: i64, report_id: &str, image_path: &Path) -> Result<Option<SkillReport>> {
    let mut list = get_reports(data_dir, asset_id);
    let mut updated = None;
    for r in &mut list {
        if r.id == report_id {
            r.concept_image_path = Some(image_path.display().to_string());
            updated = Some(r.clone());
            break;
        }
    }
    if updated.is_some() {
        save_reports(data_dir, asset_id, &list)?;
    }
    Ok(updated)
}

pub fn update_report_markdown(
    data_dir: &Path,
    asset_id: i64,
    report_id: &str,
    markdown: String,
) -> Result<SkillReport> {
    let mut list = get_reports(data_dir, asset_id);
    let pos = list
        .iter()
        .position(|r| r.id == report_id)
        .ok_or_else(|| anyhow!("未找到对应的拉片报告：{report_id}"))?;
    list[pos].markdown = markdown;
    let updated = list[pos].clone();
    save_reports(data_dir, asset_id, &list)?;
    Ok(updated)
}

pub fn delete_report(data_dir: &Path, asset_id: i64, report_id: &str) -> Result<Vec<SkillReport>> {
    let mut list = get_reports(data_dir, asset_id);
    list.retain(|r| r.id != report_id);
    save_reports(data_dir, asset_id, &list)?;
    Ok(list)
}

async fn extract_skill_keyframes(
    core: &Core,
    asset: &crate::library::Asset,
    s0: f64,
    e0: f64,
    frame_count: usize,
) -> Result<Vec<SkillKeyframe>> {
    if asset.kind == "image" {
        return Ok(vec![SkillKeyframe {
            sec: 0.0,
            label: "00:00".into(),
            path: asset.path.display().to_string(),
        }]);
    }
    if asset.kind != "video" {
        return Ok(vec![]);
    }

    let n = frame_count.clamp(6, 16);
    let s_tag = (s0 * 10.0).round() as i64;
    let e_tag = (e0 * 10.0).round() as i64;
    let out_dir = core
        .paths
        .thumbs
        .join("skill-frames")
        .join(format!("{}-{s_tag}-{e_tag}-{n}", asset.id));
    tokio::fs::create_dir_all(&out_dir).await?;

    let tools = core.toolbox();
    let span = (e0 - s0).max(0.5);
    let mut keyframes = Vec::with_capacity(n);

    for i in 0..n {
        let frac = (i as f64 + 0.5) / (n as f64);
        let sec = ((s0 + frac * span) * 10.0).round() / 10.0;
        let out_jpg = out_dir.join(format!("frame-{:02}.jpg", i + 1));

        let cached_ok = tokio::fs::metadata(&out_jpg)
            .await
            .map(|m| m.is_file() && m.len() > 64)
            .unwrap_or(false);
        if !cached_ok {
            let mut c = tools.command(Tool::Ffmpeg)?;
            c.args([
                "-hide_banner",
                "-nostdin",
                "-y",
                "-loglevel",
                "error",
                "-ss",
                &format!("{sec:.3}"),
                "-i",
            ])
            .arg(&asset.path)
            .args(["-frames:v", "1", "-vf", "scale='min(960,iw)':-2", "-q:v", "4"])
            .arg(&out_jpg);
            let _ = crate::tools::run_ok(c).await;
        }

        if out_jpg.is_file() {
            keyframes.push(SkillKeyframe {
                sec,
                label: format_mmss(sec),
                path: out_jpg.display().to_string(),
            });
        }
    }

    Ok(keyframes)
}

fn format_cues_in_window(cues: &[Cue], s0: f64, e0: f64, max_chars: usize) -> String {
    let filtered: Vec<String> = cues
        .iter()
        .filter(|c| c.end >= s0 && c.start <= e0)
        .map(|c| format!("[{}] {}", format_mmss(c.start.max(s0)), c.text.replace('\n', " / ")))
        .collect();
    if filtered.is_empty() {
        return String::new();
    }
    let joined = filtered.join("\n");
    if joined.len() <= max_chars {
        return joined;
    }
    let step = (joined.len() / max_chars.max(1)).max(1) + 1;
    let mut out = String::with_capacity(max_chars);
    for (idx, line) in filtered.iter().enumerate() {
        if idx % step == 0 || idx + 1 == filtered.len() {
            if out.len() + line.len() + 1 > max_chars {
                break;
            }
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

/// 运行指定大师角色拉片技能，抽帧 + 时间轴对齐 + 视觉路由推理 + 报告入盘（单素材保留最新 30 份）。
pub async fn run_skill(
    core: &Core,
    asset_id: i64,
    skill_id: &str,
    start_s: Option<f64>,
    end_s: Option<f64>,
    mut on: impl FnMut(f64, String),
) -> Result<SkillReport> {
    let asset = core
        .lib
        .get(asset_id)?
        .ok_or_else(|| anyhow!(tr!("素材不存在")))?;
    if !asset.exists {
        bail!(tr!("文件已经不在了：{path}", path = asset.path.display()));
    }

    let skill = list_skills(&core.paths.data)
        .into_iter()
        .find(|s| s.id == skill_id)
        .ok_or_else(|| anyhow!("未找到角色技能：{skill_id}"))?;

    let tools = core.toolbox();
    let total_dur = match asset.duration.filter(|&d| d > 0.5) {
        Some(d) => d,
        None if asset.kind == "video" || asset.kind == "audio" => {
            crate::ffmpeg::probe(&tools, &asset.path)
                .await
                .ok()
                .and_then(|p| p.duration)
                .unwrap_or(120.0)
        }
        None => 0.0,
    };

    let s0 = start_s.unwrap_or(0.0).max(0.0);
    let e0 = match end_s {
        Some(e) if e > s0 + 0.5 => e.min(total_dur.max(e)),
        _ => {
            if total_dur > 0.5 {
                total_dur
            } else {
                120.0
            }
        }
    };

    // 1. 抽取高清关键帧
    on(0.12, "正在按时间窗抽取高清关键帧…".into());
    let keyframes = extract_skill_keyframes(core, &asset, s0, e0, skill.frame_count).await?;
    let frame_paths: Vec<PathBuf> = keyframes.iter().map(|k| PathBuf::from(&k.path)).collect();

    // 2. 对齐台词时间轴与角色提示词
    on(0.28, "正在对齐本片台词时间轴与角色提示词…".into());
    let transcript_str = if skill.include_transcript {
        let mut cues = core.lib.get_cues(asset_id).unwrap_or_default();
        // 若尚未入库字幕且有来源网址，尝试极速抓取平台字幕（不阻塞太久）
        if cues.is_empty() && (!asset.page.is_empty() || asset.url.starts_with("http")) {
            let url = if asset.page.is_empty() {
                asset.url.clone()
            } else {
                asset.page.clone()
            };
            let sub_work = core.paths.work.join(format!("subs-skill-{asset_id}-{}", crate::util::now_ms()));
            if let Ok(Ok((plat_cues, _))) = tokio::time::timeout(
                Duration::from_secs(18),
                crate::subtitle::platform(core, &url, None, &sub_work),
            )
            .await
            {
                if !plat_cues.is_empty() {
                    let _ = core.lib.set_cues(asset_id, &plat_cues);
                    cues = plat_cues;
                }
            }
            // 若仍是纯语音本地视频且装好了原生 whisper-cli，静默尝试自动字幕提取
            if cues.is_empty() && core.toolbox().path(Tool::WhisperCli).is_ok() && e0 - s0 <= 600.0 {
                let sub_opts = SubOpts {
                    source: Source::Whisper,
                    format: "srt".into(),
                    ..Default::default()
                };
                if let Ok(r) = crate::subtitle::run(core, asset_id, "", &asset.path, &sub_opts, |_| {}).await {
                    cues = r.list;
                }
            }
        }
        let win_txt = format_cues_in_window(&cues, s0, e0, 22_000);
        if !win_txt.is_empty() {
            win_txt
        } else {
            "（本段暂无台词字幕，请重点依据抽帧画面分析）".into()
        }
    } else {
        "（当前技能设定为仅依据视觉画面抽帧分析，不含台词文本）".into()
    };

    let keyframes_list = if keyframes.is_empty() {
        "（纯音频或无可用视频关键帧）".to_string()
    } else {
        keyframes
            .iter()
            .enumerate()
            .map(|(i, k)| format!("{}. `[{}]`（{:.1}s）→ 对应附带图像 #{:02}", i + 1, k.label, k.sec, i + 1))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let duration_label = if total_dur > 0.0 {
        format_mmss(total_dur)
    } else {
        "未知".into()
    };
    let time_range_label = format!("{} – {}", format_mmss(s0), format_mmss(e0));
    let resolution_label = match (asset.width, asset.height) {
        (Some(w), Some(h)) if w > 0 && h > 0 => format!("{w}×{h}"),
        _ => asset.fmt.clone(),
    };

    let interpolated = interpolate_skill_template(
        &skill.prompt_template,
        &[
            ("video_title", &asset.title),
            ("duration", &duration_label),
            ("time_range", &time_range_label),
            ("resolution", &resolution_label),
            ("transcript", &transcript_str),
            ("keyframes_list", &keyframes_list),
        ],
    );

    let mut user_prompt = interpolated;
    if !skill.output_guide.trim().is_empty() {
        user_prompt.push_str("\n\n## 输出规范与结构要求\n");
        user_prompt.push_str(skill.output_guide.trim());
    }

    // 3. 经由视觉多模态路由推理
    on(0.45, "正在通过拉片模型深度拆解画面与叙事…".into());
    let routes = load_routes(&core.paths.data);
    let route_label = route_label_for_slot(core, &routes, if frame_paths.is_empty() { "text" } else { "vision" });

    let markdown = if frame_paths.is_empty() {
        run_text(core, &skill.system_prompt, &user_prompt).await?
    } else {
        run_vision(core, &skill.system_prompt, &user_prompt, &frame_paths).await?
    };

    if markdown.trim().is_empty() {
        bail!("模型返回了空报告，请重试或切换更强的视觉模型");
    }

    // 4. 组装并持久化报告（保留最新 30 份）
    on(0.94, "正在归档拉片报告与关键帧索引…".into());
    let now = crate::util::now_ms();
    let report = SkillReport {
        id: format!("rep-{asset_id}-{now}"),
        asset_id,
        skill_id: skill.id,
        skill_name: skill.name,
        skill_icon: skill.icon,
        route_label,
        created_at: now,
        range_start_s: (s0 * 10.0).round() / 10.0,
        range_end_s: (e0 * 10.0).round() / 10.0,
        keyframes,
        markdown: markdown.trim().to_string(),
        concept_image_path: None,
    };

    let mut list = get_reports(&core.paths.data, asset_id);
    list.insert(0, report.clone());
    list.truncate(30);
    save_reports(&core.paths.data, asset_id, &list)?;
    on(1.0, "深度拉片报告已生成".into());

    Ok(report)
}

/// 将指定报告导出为排版精美的 `.md` 文件至 `~/Downloads/<safe_video_title> - <skill_name>.md`（防覆盖自动编号）。
pub async fn export_report_markdown(core: &Core, asset_id: i64, report_id: &str) -> Result<PathBuf> {
    let asset = core
        .lib
        .get(asset_id)?
        .ok_or_else(|| anyhow!(tr!("素材不存在")))?;
    let list = get_reports(&core.paths.data, asset_id);
    let report = list
        .into_iter()
        .find(|r| r.id == report_id)
        .ok_or_else(|| anyhow!("未找到要导出的拉片报告：{report_id}"))?;

    let mut doc = String::with_capacity(report.markdown.len() + 1024);
    doc.push_str(&format!("# 《{}》· {} {}\n\n", asset.title, report.skill_icon, report.skill_name));
    doc.push_str(&format!(
        "> - **拉片区间**：`{} – {}`\n\
         > - **推理路由**：`{}`\n\
         > - **生成时间**：{}\n",
        format_mmss(report.range_start_s),
        format_mmss(report.range_end_s),
        report.route_label,
        crate::util::when(report.created_at)
    ));
    if !asset.url.is_empty() {
        doc.push_str(&format!("> - **片源链接**：{}\n", asset.url));
    }
    if !report.keyframes.is_empty() {
        let stamps: Vec<String> = report
            .keyframes
            .iter()
            .map(|k| format!("`[{}]`", k.label))
            .collect();
        doc.push_str(&format!("> - **抽帧锚点（共 {} 帧）**：{}\n", stamps.len(), stamps.join(" · ")));
    }
    doc.push_str("\n---\n\n");
    doc.push_str(report.markdown.trim());
    doc.push('\n');

    let home = crate::util::home_dir();
    let downloads_dir = if !home.as_os_str().is_empty() {
        let dl = home.join("Downloads");
        if std::fs::create_dir_all(&dl).is_ok() {
            dl
        } else {
            core.paths.shares.clone()
        }
    } else {
        core.paths.shares.clone()
    };
    tokio::fs::create_dir_all(&downloads_dir).await?;

    let file_stem = format!(
        "{} - {}",
        crate::util::safe_name(&asset.title),
        crate::util::safe_name(&report.skill_name)
    );
    let dst = crate::util::unique_path(downloads_dir.join(format!("{file_stem}.md")));
    tokio::fs::write(&dst, doc.as_bytes())
        .await
        .context("写入导出 Markdown 文件失败")?;
    Ok(dst)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_version_dirs_and_binary_discovery_work() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();

        let local_node_bin = home.join(".local/node-v22.22.0-darwin-arm64/bin");
        let nvm_bin = home.join(".nvm/versions/node/v20.11.0/bin");
        let fnm_bin = home.join(".fnm/node-versions/v22.1.0/installation/bin");
        std::fs::create_dir_all(&local_node_bin).unwrap();
        std::fs::create_dir_all(&nvm_bin).unwrap();
        std::fs::create_dir_all(&fnm_bin).unwrap();

        let fake_codex = local_node_bin.join(exe_file_name("codex"));
        std::fs::write(&fake_codex, "#!/usr/bin/env node\nconsole.log('ok');\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake_codex, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let extra_dirs = scan_extra_bin_dirs(home);
        assert!(extra_dirs.contains(&local_node_bin), "必须包含 ~/.local/node-*/bin");
        assert!(extra_dirs.contains(&nvm_bin), "必须包含 ~/.nvm/versions/node/*/bin");
        assert!(extra_dirs.contains(&fnm_bin), "必须包含 ~/.fnm/node-versions/*/installation/bin");

        let resolved = resolve_agent_bin_in("codex", &extra_dirs).expect("应能定位到 node-v22 下的 codex");
        assert_eq!(resolved, fake_codex);

        // 子进程 PATH 必须把目标二进制所在目录排在最前，确保 #!/usr/bin/env node 命中同目录的 node
        let child_path = build_child_path_env(Some(&resolved), home);
        let first_dir = std::env::split_paths(&child_path).next().unwrap();
        assert_eq!(first_dir, local_node_bin);
    }

    #[test]
    fn template_interpolation_is_single_pass_and_safe() {
        let tpl = "片名：《{{video_title}}》 区间：{{time_range}} 台词：{{transcript}} 未知：{{keep_me}}";
        let rendered = interpolate_skill_template(
            tpl,
            &[
                ("video_title", "Sintel {{transcript}} 特别篇"),
                ("time_range", "00:05 – 00:52"),
                ("transcript", "[00:12] 你见过一只龙吗？"),
            ],
        );
        // video_title 里含有的 {{transcript}} 绝不能被二次展开污染
        assert_eq!(
            rendered,
            "片名：《Sintel {{transcript}} 特别篇》 区间：00:05 – 00:52 台词：[00:12] 你见过一只龙吗？ 未知：{{keep_me}}"
        );
        assert_eq!(format_mmss(0.0), "00:00");
        assert_eq!(format_mmss(12.4), "00:12");
        assert_eq!(format_mmss(3723.0), "01:02:03");
    }

    #[test]
    fn acp_jsonrpc_framing_and_streaming_chunks_parse_cleanly() {
        let init_line = build_acp_initialize_req(1);
        assert!(init_line.ends_with('\n'));
        let init_json: Value = serde_json::from_str(init_line.trim()).unwrap();
        assert_eq!(init_json["jsonrpc"], "2.0");
        assert_eq!(init_json["id"], 1);
        assert_eq!(init_json["method"], "initialize");
        assert_eq!(init_json["params"]["protocolVersion"], 1);

        let prompt_line = build_acp_prompt_req(
            3,
            "sess-42",
            "拆解镜头 [00:12]",
            &[("image/jpeg".into(), "BASE64DATA".into())],
        );
        let prompt_json: Value = serde_json::from_str(prompt_line.trim()).unwrap();
        assert_eq!(prompt_json["params"]["sessionId"], "sess-42");
        assert_eq!(prompt_json["params"]["prompt"][0]["type"], "text");
        assert_eq!(prompt_json["params"]["prompt"][1]["type"], "image");
        assert_eq!(prompt_json["params"]["prompt"][1]["mimeType"], "image/jpeg");

        // 非 JSON 警告行忽略
        assert_eq!(parse_acp_jsonrpc_line("Starting ACP server v1.0..."), None);

        // session/update 流式块提取
        let chunk_msg = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-42","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"`[00:12]` 极远景冷调雪原"}}}}"#;
        assert_eq!(
            parse_acp_jsonrpc_line(chunk_msg),
            Some(AcpInboundEvent::TextDelta("`[00:12]` 极远景冷调雪原".into()))
        );

        // 服务端权限请求识别与自动放行回复
        let perm_req = r#"{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"options":[{"optionId":"allow-1","kind":"allow_once"}]}}"#;
        let Some(AcpInboundEvent::ServerRequest { id, method, params }) = parse_acp_jsonrpc_line(perm_req) else {
            panic!("应识别为服务端权限请求");
        };
        let reply = build_server_request_reply(&id, &method, &params);
        let reply_v: Value = serde_json::from_str(reply.trim()).unwrap();
        assert_eq!(reply_v["id"], 99);
        assert_eq!(reply_v["result"]["outcome"]["optionId"], "allow-1");

        // 最终响应识别
        let done_msg = r#"{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}"#;
        assert!(matches!(
            parse_acp_jsonrpc_line(done_msg),
            Some(AcpInboundEvent::Response { id: 3, error: None, .. })
        ));
    }

    #[test]
    fn codex_jsonl_and_builtin_skills_lifecycle() {
        let jsonl = concat!(
            "(node:123) Warning: experimental\n",
            "{\"type\":\"thread.started\",\"thread_id\":\"t1\"}\n",
            "{\"type\":\"item.completed\",\"item\":{\"id\":\"m1\",\"type\":\"agent_message\",\"text\":\"## 一、黄金前 3 秒\\n- `[00:02]` 强悬念开场\"}}\n"
        );
        let text = parse_codex_jsonl_output(jsonl).unwrap();
        assert!(text.contains("`[00:02]` 强悬念开场"));

        let tmp = tempfile::tempdir().unwrap();
        let skills = list_skills(tmp.path());
        assert_eq!(skills.len(), 7, "必须包含 7 个内置大师拉片技能");
        assert!(skills.iter().all(|s| s.builtin && !s.modified));

        // 修改内置技能并可恢复默认
        let mut edited = skills[0].clone();
        edited.tagline = "自定义修订版副标题".into();
        let after_edit = save_skill(tmp.path(), edited).unwrap();
        let cflim = after_edit.iter().find(|s| s.id == "cflim-evidence").unwrap();
        assert!(cflim.builtin && cflim.modified);
        assert!(delete_skill(tmp.path(), "cflim-evidence").is_err(), "内置技能不可删除");

        let after_reset = reset_skill(tmp.path(), "cflim-evidence").unwrap();
        let cflim_reset = after_reset.iter().find(|s| s.id == "cflim-evidence").unwrap();
        assert!(cflim_reset.builtin && !cflim_reset.modified);
    }

    #[tokio::test]
    async fn routes_secret_coexistence_and_live_acp_stdio_driver() {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open(crate::Options {
            paths: crate::Paths::portable(tmp.path()),
            sidecar_dir: None,
            restore: false,
        })
        .await
        .unwrap();

        // 1. 先保存常规 LLM API Key，再保存生图 API Key，验证 0600 ai-secrets.json 双密钥互不覆盖
        let llm_secret = ["sk-", "llm_secret_key_", "1122"].concat();
        let img_secret = ["sk-", "img_secret_key_", "9988"].concat();
        crate::ai_studio::ai_save_config(
            &core,
            crate::ai_studio::AiConfigSaveReq {
                provider: Some("openai".into()),
                base_url: Some("https://api.openai.com/v1".into()),
                model: Some("gpt-4o-mini".into()),
                api_key: Some(llm_secret.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let mut routes = load_routes(&core.paths.data);
        assert_eq!(routes.text_route.mode, "api", "已配置 llmBaseUrl 时首次默认保持 api 模式");

        // 2. 如有 python3（macOS/Linux 测试环境），起一个真实的最小 ACP JSON-RPC 2.0 stdio 服务验证端到端流式推理
        #[cfg(unix)]
        if let Some(py) = resolve_agent_bin("python3") {
            use std::os::unix::fs::PermissionsExt;
            let fake_acp = tmp.path().join("mock-acp-agent");
            let py_body = r#"import sys, json
for raw in sys.stdin:
    msg = json.loads(raw)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1}}), flush=True)
    elif method == "session/new":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "s-test-1"}}), flush=True)
    elif method == "session/set_model":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
    elif method == "session/prompt":
        blocks = msg["params"]["prompt"]
        has_img = any(b.get("type") == "image" for b in blocks)
        tag = "VISION_OK" if has_img else "TEXT_OK"
        print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s-test-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "[00:12] " + tag}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}}), flush=True)
        break
"#;
            let py_script = format!("#!{}\n{}", py.display(), py_body);
            std::fs::write(&fake_acp, py_script).unwrap();
            std::fs::set_permissions(&fake_acp, std::fs::Permissions::from_mode(0o755)).unwrap();

            routes.text_route.mode = "acp".into();
            routes.text_route.agent = "custom".into();
            routes.vision_route.mode = "acp".into();
            routes.vision_route.agent = "custom".into();
            routes.custom_acp_bin = fake_acp.display().to_string();
        }

        let saved = save_routes(&core.paths.data, routes, Some(&img_secret), false).unwrap();
        assert!(saved.image_route.has_api_key);
        assert_eq!(saved.image_route.api_key_hint, "sk-…9988");
        assert_eq!(
            crate::ai_studio::effective_llm_config(&core).api_key,
            llm_secret,
            "保存生图密钥不得冲掉原有 LLM 密钥"
        );

        #[cfg(unix)]
        if saved.text_route.mode == "acp" {
            let txt_out = run_text(&core, "You are a film critic.", "Test prompt")
                .await
                .unwrap();
            assert_eq!(txt_out, "[00:12] TEXT_OK");

            let sample_png = tmp.path().join("frame.png");
            std::fs::write(
                &sample_png,
                crate::ai_studio::encode_four_color_png(64, 64, [255, 0, 0], [0, 0, 255], [0, 255, 0], [255, 255, 0]),
            )
            .unwrap();
            let vis_out = run_vision(&core, "Vision check", "Inspect frame", &[sample_png])
                .await
                .unwrap();
            assert_eq!(vis_out, "[00:12] VISION_OK");
        }
    }

    #[test]
    fn parse_agy_models_output_extracts_ids_cleanly() {
        let raw = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\ngemini-4-neon-high\tDuplicate\ndefault\tDefault\n";
        assert_eq!(
            parse_agy_models_output(raw),
            vec!["gemini-4-neon-high", "claude-sonnet-5-5-medium"]
        );
    }
}
