//! Unified AI Studio：密钥隔离存储、连接与四色视觉自检、Ollama 助手、AI 高光切片（Mode A）与 `CFLIM` 证据优先拉片（Mode B）。
//!
//! 设计准则：
//! - API Key 独立加密权限存储于 `<data>/ai-secrets.json`（Unix `0600`），绝不通过 `ai_status` 泄露明文。
//! - Loopback 地址（`127.0.0.1` / `localhost` / `::1`）强制走 `no_proxy`，杜绝本机 Ollama / vLLM 被系统代理拦截报 502。
//! - 兼容思考模型输出（自动剥离 `<think>...</think>` 与 Markdown 代码围栏）以及严格 OpenAI 参数校验。

use crate::queue::Core;
use crate::subtitle::{Cue, Source, SubOpts};
use crate::tools::Tool;
use crate::tr;
use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;

// ------------------------------------------------------------------ 密钥隔离存储与有效配置

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct AiSecrets {
    pub api_key: String,
    pub image_api_key: String,
}

fn secrets_path(data_dir: &Path) -> PathBuf {
    data_dir.join("ai-secrets.json")
}

pub(crate) fn load_secrets(data_dir: &Path) -> AiSecrets {
    std::fs::read(secrets_path(data_dir))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

pub(crate) fn save_secrets(data_dir: &Path, s: &AiSecrets) -> Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let dst = secrets_path(data_dir);
    let tmp = data_dir.join(".ai-secrets.json.tmp");
    let bytes = serde_json::to_vec_pretty(s)?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&tmp, &bytes)?;
    }
    std::fs::rename(&tmp, &dst)?;
    Ok(())
}

fn clear_secrets(data_dir: &Path) {
    let _ = std::fs::remove_file(secrets_path(data_dir));
}

/// 生成不泄露明文的掩码提示（例如 `"sk-…u8DU"`）
pub fn mask_api_key(key: &str) -> String {
    let k = key.trim();
    if k.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = k.chars().collect();
    if chars.len() <= 8 {
        return "••••".into();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    if k.starts_with("sk-") {
        format!("sk-…{tail}")
    } else {
        let head: String = chars[..3].iter().collect();
        format!("{head}…{tail}")
    }
}

pub fn default_base_url_for_provider(provider: &str) -> &'static str {
    match provider.trim().to_ascii_lowercase().as_str() {
        "ollama" => "http://127.0.0.1:11434/v1",
        "openai" => "https://api.openai.com/v1",
        "deepseek" => "https://api.deepseek.com/v1",
        "dashscope" | "qwen" => "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "siliconflow" => "https://api.siliconflow.cn/v1",
        "openrouter" => "https://openrouter.ai/api/v1",
        "gemini" => "https://generativelanguage.googleapis.com/v1beta/openai",
        _ => "",
    }
}

#[derive(Debug, Clone)]
pub struct EffectiveLlmConfig {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub api_key: String,
    pub vision: bool,
    pub thinking: bool,
}

impl EffectiveLlmConfig {
    pub fn endpoint(&self) -> String {
        let b = self.base_url.trim().trim_end_matches('/');
        if b.ends_with("/chat/completions") {
            b.to_string()
        } else {
            format!("{b}/chat/completions")
        }
    }
}

/// 读取当前生效的 LLM 配置（自动兼容/迁移旧版 `settings.llm_api_key` 到 `ai-secrets.json`）。
pub fn effective_llm_config(core: &Core) -> EffectiveLlmConfig {
    let s = core.settings();
    let mut sec = load_secrets(&core.paths.data);
    if sec.api_key.trim().is_empty() && !s.llm_api_key.trim().is_empty() {
        sec.api_key = s.llm_api_key.trim().to_string();
        let _ = save_secrets(&core.paths.data, &sec);
    }
    let provider = if s.llm_provider.trim().is_empty() {
        "custom".to_string()
    } else {
        s.llm_provider.trim().to_string()
    };
    let base_url = if s.llm_base_url.trim().is_empty() {
        default_base_url_for_provider(&provider).to_string()
    } else {
        s.llm_base_url.trim().to_string()
    };
    EffectiveLlmConfig {
        provider,
        base_url,
        model: s.llm_model.trim().to_string(),
        api_key: sec.api_key.trim().to_string(),
        vision: s.llm_vision,
        thinking: s.llm_thinking,
    }
}

/// 本机回环地址绕过一切系统代理（避免 Clash / Surge 把 127.0.0.1:11434 转发成 502）
pub fn is_loopback_url(raw_url: &str) -> bool {
    let Ok(u) = url::Url::parse(raw_url.trim()) else { return false };
    matches!(
        u.host_str().unwrap_or("").to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1" | "[::1]"
    )
}

pub fn loopback_client(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .user_agent(crate::net::UA)
        .connect_timeout(Duration::from_secs(6))
        .timeout(timeout)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

pub fn client_for_url(core: &Core, base_url: &str) -> reqwest::Client {
    if is_loopback_url(base_url) {
        loopback_client(Duration::from_secs(180))
    } else {
        core.http()
    }
}

// ------------------------------------------------------------------ 状态、保存、连接与四色视觉自检

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaStatus {
    pub installed: bool,
    pub running: bool,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub vision: bool,
    pub thinking: bool,
    pub has_api_key: bool,
    pub api_key_hint: String,
    pub whisper_ready: bool,
    pub whisper_installed_models: Vec<String>,
    pub ollama: OllamaStatus,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiConfigSaveReq {
    pub provider: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub vision: Option<bool>,
    pub thinking: Option<bool>,
    pub api_key: Option<String>,
    pub clear_key: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub model: String,
    pub reply: String,
    pub vision_tested: bool,
    pub vision_ok: bool,
    pub vision_note: String,
}

pub fn find_ollama_bin() -> Option<PathBuf> {
    if let Some(p) = crate::tools::which("ollama") {
        return Some(p);
    }
    if cfg!(target_os = "macos") {
        let app_bin = PathBuf::from("/Applications/Ollama.app/Contents/Resources/ollama");
        if app_bin.is_file() {
            return Some(app_bin);
        }
    }
    None
}

pub async fn probe_ollama() -> OllamaStatus {
    let bin = find_ollama_bin();
    let client = loopback_client(Duration::from_millis(1200));
    let (running, models) = match client.get("http://127.0.0.1:11434/api/tags").send().await {
        Ok(r) if r.status().is_success() => {
            let v: Value = r.json().await.unwrap_or_default();
            let list = v
                .get("models")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("name").and_then(Value::as_str).map(str::to_string))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            (true, list)
        }
        _ => (false, vec![]),
    };
    OllamaStatus {
        installed: bin.is_some() || running,
        running,
        models,
    }
}

/// 从 OpenAI 兼容 `/v1/models` 或 Ollama `/api/tags` JSON 响应中提取并去重模型 ID 列表。
pub fn parse_api_models_payload(v: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |raw: &str| {
        let cleaned = raw.trim().strip_prefix("models/").unwrap_or(raw.trim());
        if !cleaned.is_empty() && !out.iter().any(|x: &String| x == cleaned) {
            out.push(cleaned.to_string());
        }
    };
    if let Some(arr) = v.get("data").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item
                .get("id")
                .and_then(Value::as_str)
                .or_else(|| item.get("name").and_then(Value::as_str))
                .or_else(|| item.as_str())
            {
                push(id);
            }
        }
    }
    if let Some(arr) = v.get("models").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| item.get("id").and_then(Value::as_str))
                .or_else(|| item.as_str())
            {
                push(id);
            }
        }
    }
    if let Some(arr) = v.as_array() {
        for item in arr {
            if let Some(id) = item
                .as_str()
                .or_else(|| item.get("id").and_then(Value::as_str))
                .or_else(|| item.get("name").and_then(Value::as_str))
            {
                push(id);
            }
        }
    }
    out
}

/// 实时拉取云端 API / 本地 Ollama / LM Studio / 自托管 OpenAI 兼容网关的可用模型列表。
/// 优先请求 `{base_url}/models`；若为 Ollama 或本机地址失败，自动回退 `{origin}/api/tags`。
pub async fn fetch_api_models(
    core: &Core,
    base_url: &str,
    api_key: Option<&str>,
    provider: Option<&str>,
    use_image_key: bool,
) -> Result<Vec<String>> {
    let prov = provider.unwrap_or("").trim().to_ascii_lowercase();
    let mut base = base_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() && prov == "ollama" {
        base = "http://127.0.0.1:11434/v1".to_string();
    }
    if base.is_empty() {
        anyhow::bail!("请先填写接口地址（Base URL），再拉取模型列表");
    }

    let sec = load_secrets(&core.paths.data);
    let key = api_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if use_image_key {
                sec.image_api_key.trim().to_string()
            } else {
                sec.api_key.trim().to_string()
            }
        });

    let client = if is_loopback_url(&base) {
        loopback_client(Duration::from_secs(10))
    } else {
        core.http()
    };

    let models_url = if base.ends_with("/models") {
        base.clone()
    } else {
        format!("{base}/models")
    };

    let mut req = client
        .get(&models_url)
        .timeout(Duration::from_secs(10))
        .header("Accept", "application/json");
    if !key.is_empty() {
        req = req.bearer_auth(&key);
    }

    let mut primary_err: Option<String> = None;
    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if status.is_success() {
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    let list = parse_api_models_payload(&v);
                    if !list.is_empty() {
                        return Ok(list);
                    }
                    primary_err = Some("接口返回成功，但未包含任何模型条目".to_string());
                } else {
                    primary_err = Some("接口返回不是合法 JSON".to_string());
                }
            } else if status.as_u16() == 401 || status.as_u16() == 403 {
                primary_err = Some(format!("鉴权失败（HTTP {}），请检查 API Key 是否有效", status.as_u16()));
            } else {
                primary_err = Some(format!("拉取失败（HTTP {}）", status.as_u16()));
            }
        }
        Err(err) => {
            primary_err = Some(format!("无法连接到模型接口：{err}"));
        }
    }

    // Ollama / 本机服务回退 `/api/tags`
    if prov == "ollama" || base.contains(":11434") || is_loopback_url(&base) {
        if let Ok(parsed) = url::Url::parse(&base) {
            let origin = parsed.origin().ascii_serialization();
            if origin.starts_with("http") {
                let tags_url = format!("{origin}/api/tags");
                if let Ok(resp) = client.get(&tags_url).timeout(Duration::from_secs(6)).send().await {
                    if resp.status().is_success() {
                        if let Ok(v) = resp.json::<Value>().await {
                            let list = parse_api_models_payload(&v);
                            if !list.is_empty() {
                                return Ok(list);
                            }
                        }
                    }
                }
            }
        }
    }

    anyhow::bail!(
        "{}",
        primary_err.unwrap_or_else(|| "未能从接口拉取到可用模型，请确认地址正确或手动输入模型名".to_string())
    )
}

pub async fn ai_status(core: &Core) -> AiStatus {
    let cfg = effective_llm_config(core);
    let ollama = probe_ollama().await;
    let whisper_ready = core.toolbox().path(Tool::WhisperCli).is_ok();
    let whisper_installed_models = core.whisper_models();
    AiStatus {
        provider: cfg.provider,
        base_url: cfg.base_url,
        model: cfg.model,
        vision: cfg.vision,
        thinking: cfg.thinking,
        has_api_key: !cfg.api_key.is_empty(),
        api_key_hint: mask_api_key(&cfg.api_key),
        whisper_ready,
        whisper_installed_models,
        ollama,
    }
}

pub async fn ai_save_config(core: &Core, req: AiConfigSaveReq) -> Result<AiStatus> {
    let cur = core.settings();
    let mut sec = load_secrets(&core.paths.data);
    if req.clear_key == Some(true) {
        sec.api_key.clear();
        if sec.image_api_key.trim().is_empty() {
            clear_secrets(&core.paths.data);
        } else {
            save_secrets(&core.paths.data, &sec)?;
        }
    } else if let Some(k) = req.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        sec.api_key = k.to_string();
        save_secrets(&core.paths.data, &sec)?;
    } else if !cur.llm_api_key.trim().is_empty() {
        sec.api_key = cur.llm_api_key.trim().to_string();
        save_secrets(&core.paths.data, &sec)?;
    }

    let mut patch = serde_json::Map::new();
    // 清理旧版 settings.json 里的明文 key
    patch.insert("llmApiKey".into(), json!(""));
    if let Some(p) = req.provider {
        let p = p.trim();
        patch.insert("llmProvider".into(), json!(if p.is_empty() { "custom" } else { p }));
    }
    if let Some(b) = req.base_url {
        patch.insert("llmBaseUrl".into(), json!(b.trim()));
    }
    if let Some(m) = req.model {
        patch.insert("llmModel".into(), json!(m.trim()));
    }
    if let Some(v) = req.vision {
        patch.insert("llmVision".into(), json!(v));
    }
    if let Some(t) = req.thinking {
        patch.insert("llmThinking".into(), json!(t));
    }
    core.patch_settings(&Value::Object(patch))?;
    Ok(ai_status(core).await)
}

// ---- 纯 Rust 双色块 PNG 生成器（192×96 RGB，零外部依赖，用于视觉真伪检验） ----

fn crc32_png(chunk_type: &[u8; 4], data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in chunk_type.iter().chain(data.iter()) {
        crc ^= b as u32;
        for _ in 0..8 {
            if crc & 1 != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

fn adler32(data: &[u8]) -> u32 {
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for &b in data {
        s1 = (s1 + b as u32) % 65521;
        s2 = (s2 + s1) % 65521;
    }
    (s2 << 16) | s1
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    out.extend_from_slice(&crc32_png(chunk_type, data).to_be_bytes());
}

/// 生成左右双色拼接的 RGB PNG（默认 192×96）
pub fn encode_two_tone_png(width: u32, height: u32, left_rgb: [u8; 3], right_rgb: [u8; 3]) -> Vec<u8> {
    let mid = width / 2;
    let row_len = 1 + (width as usize) * 3;
    let mut raw = Vec::with_capacity(row_len * height as usize);
    for _y in 0..height {
        raw.push(0); // Filter type 0 (None)
        for x in 0..width {
            let rgb = if x < mid { left_rgb } else { right_rgb };
            raw.extend_from_slice(&rgb);
        }
    }

    // Zlib stream with uncompressed stored DEFLATE blocks (max 65535 bytes per block)
    let mut zlib = Vec::with_capacity(raw.len() + 32);
    zlib.extend_from_slice(&[0x78, 0x01]);
    let chunks: Vec<&[u8]> = if raw.is_empty() { vec![&[]] } else { raw.chunks(65_535).collect() };
    for (i, blk) in chunks.iter().enumerate() {
        let last = i + 1 == chunks.len();
        zlib.push(if last { 0x01 } else { 0x00 });
        let len = blk.len() as u16;
        let nlen = !len;
        zlib.extend_from_slice(&len.to_le_bytes());
        zlib.extend_from_slice(&nlen.to_le_bytes());
        zlib.extend_from_slice(blk);
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit RGB
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &zlib);
    write_png_chunk(&mut png, b"IEND", &[]);
    png
}

/// 生成四象限四色拼接 RGB PNG（供 `acp_test_route("vision")` 真实视觉核验使用）
pub fn encode_four_color_png(
    width: u32,
    height: u32,
    top_left: [u8; 3],
    top_right: [u8; 3],
    bottom_left: [u8; 3],
    bottom_right: [u8; 3],
) -> Vec<u8> {
    let mid_x = width / 2;
    let mid_y = height / 2;
    let row_len = 1 + (width as usize) * 3;
    let mut raw = Vec::with_capacity(row_len * height as usize);
    for y in 0..height {
        raw.push(0);
        for x in 0..width {
            let rgb = match (x < mid_x, y < mid_y) {
                (true, true) => top_left,
                (false, true) => top_right,
                (true, false) => bottom_left,
                (false, false) => bottom_right,
            };
            raw.extend_from_slice(&rgb);
        }
    }

    let mut zlib = Vec::with_capacity(raw.len() + 32);
    zlib.extend_from_slice(&[0x78, 0x01]);
    let chunks: Vec<&[u8]> = if raw.is_empty() { vec![&[]] } else { raw.chunks(65_535).collect() };
    for (i, blk) in chunks.iter().enumerate() {
        let last = i + 1 == chunks.len();
        zlib.push(if last { 0x01 } else { 0x00 });
        let len = blk.len() as u16;
        let nlen = !len;
        zlib.extend_from_slice(&len.to_le_bytes());
        zlib.extend_from_slice(&nlen.to_le_bytes());
        zlib.extend_from_slice(blk);
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &zlib);
    write_png_chunk(&mut png, b"IEND", &[]);
    png
}

pub(crate) fn strip_think_blocks(s: &str) -> String {
    let mut cur = s.to_string();
    loop {
        let lower = cur.to_ascii_lowercase();
        let Some(start) = lower.find("<think>") else { break };
        if let Some(end_rel) = lower[start + 7..].find("</think>") {
            let end = start + 7 + end_rel + 8;
            cur.replace_range(start..end, "");
        } else {
            cur.replace_range(start.., "");
            break;
        }
    }
    cur.trim().to_string()
}

/// 剥离 `<think>...</think>` 与 Markdown ```json 围栏后解析 JSON
pub fn parse_llm_json<T: DeserializeOwned>(raw: &str) -> Result<T> {
    let cleaned = strip_think_blocks(raw);
    let trimmed = cleaned.trim();
    let unfenced = if let Some(rest) = trimmed.strip_prefix("```") {
        let body = match rest.find('\n') {
            Some(i) => &rest[i + 1..],
            None => rest,
        };
        body.trim_end().strip_suffix("```").unwrap_or(body).trim()
    } else {
        trimmed
    };

    if let Ok(v) = serde_json::from_str::<T>(unfenced) {
        return Ok(v);
    }

    // 兜底提取最外层 {...} 或 [...]
    if let (Some(a), Some(b)) = (unfenced.find('{'), unfenced.rfind('}')) {
        if a < b {
            if let Ok(v) = serde_json::from_str::<T>(&unfenced[a..=b]) {
                return Ok(v);
            }
        }
    }
    if let (Some(a), Some(b)) = (unfenced.find('['), unfenced.rfind(']')) {
        if a < b {
            if let Ok(v) = serde_json::from_str::<T>(&unfenced[a..=b]) {
                return Ok(v);
            }
        }
    }

    let snippet: String = unfenced.chars().take(200).collect();
    bail!("无法解析模型返回的 JSON：{snippet}")
}

fn allows_template_kwargs(base_url: &str) -> bool {
    let low = base_url.to_ascii_lowercase();
    !low.contains("api.openai.com") && !low.contains("anthropic.com") && !low.contains("generativelanguage.googleapis.com")
}

async fn send_chat(
    client: &reqwest::Client,
    cfg: &EffectiveLlmConfig,
    messages: Value,
    max_tokens: u32,
    temperature: f64,
    timeout: Duration,
) -> Result<String> {
    let endpoint = cfg.endpoint();
    let include_kwargs = allows_template_kwargs(&cfg.base_url);

    for attempt in 0..2 {
        let mut body = json!({
            "model": cfg.model,
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "stream": false,
        });
        if include_kwargs && attempt == 0 {
            body["chat_template_kwargs"] = json!({ "enable_thinking": cfg.thinking });
        }

        let mut req = client.post(&endpoint).timeout(timeout).json(&body);
        if !cfg.api_key.is_empty() {
            req = req.bearer_auth(&cfg.api_key);
        }
        let resp = req.send().await.map_err(|e| anyhow!("无法连接模型接口（{}）：{e}", cfg.base_url))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();

        if !status.is_success() {
            if attempt == 0 && status.as_u16() == 400 && (text.contains("chat_template_kwargs") || text.contains("enable_thinking")) {
                continue;
            }
            let snippet: String = text.chars().take(220).collect();
            bail!("模型服务返回 HTTP {}：{}", status.as_u16(), snippet);
        }

        let v: Value = serde_json::from_str(&text).context("模型返回内容不是合法的 JSON")?;
        let content = v
            .pointer("/choices/0/message/content")
            .and_then(|c| {
                if let Some(s) = c.as_str() {
                    Some(s.to_string())
                } else if let Some(arr) = c.as_array() {
                    Some(
                        arr.iter()
                            .filter_map(|p| p.get("text").and_then(Value::as_str))
                            .collect::<Vec<_>>()
                            .join("\n"),
                    )
                } else {
                    None
                }
            })
            .unwrap_or_default();
        return Ok(content);
    }
    bail!("模型服务请求失败")
}

/// 供 `acp_gateway` 在 `"api"` 路由模式下调用的 OpenAI 兼容纯文本对话入口
pub async fn chat_text(core: &Core, system: &str, user_prompt: &str) -> Result<String> {
    let cfg = effective_llm_config(core);
    if cfg.base_url.is_empty() || cfg.model.is_empty() {
        bail!("请先在「设置 › 字幕与 AI」中配置 AI 接口地址与模型名称，或将文本路由切换为本地 ACP");
    }
    let client = client_for_url(core, &cfg.base_url);
    let messages = if system.trim().is_empty() {
        json!([{ "role": "user", "content": user_prompt }])
    } else {
        json!([
            { "role": "system", "content": system },
            { "role": "user", "content": user_prompt }
        ])
    };
    let raw = send_chat(&client, &cfg, messages, 4096, 0.25, Duration::from_secs(180)).await?;
    Ok(strip_think_blocks(&raw))
}

/// 供 `acp_gateway` 在 `"api"` 路由模式下调用的 OpenAI 兼容多模态看图对话入口
pub async fn chat_vision(
    core: &Core,
    system: &str,
    user_prompt: &str,
    frame_paths: &[PathBuf],
) -> Result<String> {
    let cfg = effective_llm_config(core);
    if cfg.base_url.is_empty() || cfg.model.is_empty() {
        bail!("请先在「设置 › 字幕与 AI」中配置视觉模型接口地址与模型名称，或将视觉拉片路由切换为本地 ACP");
    }
    let client = client_for_url(core, &cfg.base_url);
    let mut parts = vec![json!({ "type": "text", "text": user_prompt })];
    for fp in frame_paths.iter().take(12) {
        if let Ok(bytes) = tokio::fs::read(fp).await {
            if !bytes.is_empty() {
                let mime = match crate::acp_gateway::detect_image_ext(&bytes).unwrap_or("jpg") {
                    "png" => "image/png",
                    "webp" => "image/webp",
                    _ => "image/jpeg",
                };
                let uri = format!(
                    "data:{mime};base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(&bytes)
                );
                parts.push(json!({ "type": "image_url", "image_url": { "url": uri } }));
            }
        }
    }
    let messages = if system.trim().is_empty() {
        json!([{ "role": "user", "content": parts }])
    } else {
        json!([
            { "role": "system", "content": system },
            { "role": "user", "content": parts }
        ])
    };
    let raw = send_chat(&client, &cfg, messages, 6144, 0.25, Duration::from_secs(180)).await?;
    Ok(strip_think_blocks(&raw))
}

fn color_pair_matches(reply: &str, left_terms: &[&str], right_terms: &[&str]) -> bool {
    let low = strip_think_blocks(reply).to_ascii_lowercase();
    let left_pos = left_terms.iter().filter_map(|t| low.find(t)).min();
    let right_pos = right_terms.iter().filter_map(|t| low.find(t)).min();
    match (left_pos, right_pos) {
        (Some(l), Some(r)) => l < r,
        _ => false,
    }
}

async fn run_swatch_pair(
    client: &reqwest::Client,
    cfg: &EffectiveLlmConfig,
    left_rgb: [u8; 3],
    right_rgb: [u8; 3],
) -> Result<String> {
    let png = encode_two_tone_png(192, 96, left_rgb, right_rgb);
    let data_uri = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png));
    let probe_cfg = EffectiveLlmConfig { thinking: false, ..cfg.clone() };
    let messages = json!([
        {
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": "Name ONLY the two colors from LEFT to RIGHT in this image, e.g. 'red, blue'. No extra explanation."
                },
                {
                    "type": "image_url",
                    "image_url": { "url": data_uri }
                }
            ]
        }
    ]);
    send_chat(client, &probe_cfg, messages, 48, 0.0, Duration::from_secs(25)).await
}

pub async fn ai_test_connection(core: &Core) -> Result<AiTestResult> {
    let cfg = effective_llm_config(core);
    if cfg.base_url.is_empty() {
        bail!("请先填写接口地址（Base URL）");
    }
    if cfg.model.is_empty() {
        bail!("请先填写或选择模型名称");
    }

    let client = client_for_url(core, &cfg.base_url);
    let fast_cfg = EffectiveLlmConfig { thinking: false, ..cfg.clone() };
    let t0 = Instant::now();
    let raw_reply = send_chat(
        &client,
        &fast_cfg,
        json!([{"role": "user", "content": "Reply with 'OK' in 5 words or fewer."}]),
        64,
        0.1,
        Duration::from_secs(25),
    )
    .await?;
    let latency_ms = t0.elapsed().as_millis() as u64;
    let reply = strip_think_blocks(&raw_reply);

    // 2 组 4 色 PNG 色块真视觉核验（防纯文本模型忽略图片蒙混过关）
    let mut vision_ok = false;
    let vision_note = match (
        run_swatch_pair(&client, &cfg, [230, 35, 35], [30, 90, 235]).await,
        run_swatch_pair(&client, &cfg, [30, 190, 65], [245, 215, 30]).await,
    ) {
        (Ok(r1), Ok(r2)) => {
            let p1 = color_pair_matches(&r1, &["red", "红"], &["blue", "蓝"]);
            let p2 = color_pair_matches(&r2, &["green", "绿"], &["yellow", "黄"]);
            if p1 && p2 {
                vision_ok = true;
                "已通过双组四色块真实视觉核验（支持关键帧与 CFLIM 拉片）".to_string()
            } else {
                format!(
                    "文本连接正常，但模型未正确识别测试色块（返回：「{}」/「{}」），仅可用于文本与字幕翻译",
                    strip_think_blocks(&r1).chars().take(32).collect::<String>(),
                    strip_think_blocks(&r2).chars().take(32).collect::<String>(),
                )
            }
        }
        (Err(e), _) | (_, Err(e)) => {
            if cfg.vision {
                format!("文本连接正常，但视觉输入测试未通过：{}", e.to_string().chars().take(100).collect::<String>())
            } else {
                "纯文本模型连接正常（当前模型不支持图片输入）".to_string()
            }
        }
    };

    if vision_ok && !core.settings().llm_vision {
        let _ = core.patch_settings(&json!({ "llmVision": true }));
    }

    Ok(AiTestResult {
        ok: true,
        latency_ms,
        model: cfg.model,
        reply: if reply.is_empty() { "OK".into() } else { reply.chars().take(120).collect() },
        vision_tested: true,
        vision_ok,
        vision_note,
    })
}

// ------------------------------------------------------------------ Ollama 一键拉起与模型拉取

pub(crate) fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(&nc) = chars.peek() {
                    chars.next();
                    if nc.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn parse_percent_line(line: &str) -> Option<f64> {
    let clean = strip_ansi(line);
    let idx = clean.find('%')?;
    let before = &clean[..idx];
    let num_str: String = before
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let pct: f64 = num_str.parse().ok()?;
    (0.0..=100.0).contains(&pct).then_some(pct)
}

pub async fn ollama_pull(core: &Core, model: &str, on: impl Fn(f64, String, Option<u64>)) -> Result<String> {
    let _ = core;
    let model = model.trim();
    let model = if model.is_empty() { "qwen2.5vl:7b" } else { model };
    if model.starts_with('-') {
        bail!("非法的 Ollama 模型名称：{model}");
    }
    let bin = find_ollama_bin().ok_or_else(|| anyhow!("未检测到本机 Ollama，请先前往 ollama.com 下载安装"))?;

    let status = probe_ollama().await;
    if !status.running {
        on(0.01, "正在后台启动本机 Ollama 服务…".into(), None);
        let mut srv = tokio::process::Command::new(&bin);
        srv.arg("serve")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        crate::tools::no_window(&mut srv);
        let _ = srv.spawn();
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_millis(400)).await;
            if probe_ollama().await.running {
                break;
            }
        }
    }

    on(0.02, format!("正在拉取模型 {model}…"), None);
    let mut cmd = tokio::process::Command::new(&bin);
    cmd.args(["pull", model])
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    crate::tools::no_window(&mut cmd);

    let mut child = crate::tools::spawn(&mut cmd).context("启动 ollama pull 失败")?;
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let tx_out = tx.clone();
    tokio::spawn(async move {
        let mut buf = [0u8; 1024];
        let mut cur = String::new();
        while let Ok(n) = stdout.read(&mut buf).await {
            if n == 0 {
                break;
            }
            for ch in String::from_utf8_lossy(&buf[..n]).chars() {
                if ch == '\r' || ch == '\n' {
                    if !cur.trim().is_empty() {
                        let _ = tx_out.send(std::mem::take(&mut cur));
                    } else {
                        cur.clear();
                    }
                } else {
                    cur.push(ch);
                }
            }
        }
        if !cur.trim().is_empty() {
            let _ = tx_out.send(cur);
        }
    });
    tokio::spawn(async move {
        let mut buf = [0u8; 1024];
        let mut cur = String::new();
        while let Ok(n) = stderr.read(&mut buf).await {
            if n == 0 {
                break;
            }
            for ch in String::from_utf8_lossy(&buf[..n]).chars() {
                if ch == '\r' || ch == '\n' {
                    if !cur.trim().is_empty() {
                        let _ = tx.send(std::mem::take(&mut cur));
                    } else {
                        cur.clear();
                    }
                } else {
                    cur.push(ch);
                }
            }
        }
        if !cur.trim().is_empty() {
            let _ = tx.send(cur);
        }
    });

    let mut last_line = String::new();
    while let Some(line) = rx.recv().await {
        let clean = strip_ansi(&line).trim().to_string();
        if clean.is_empty() {
            continue;
        }
        if let Some(pct) = parse_percent_line(&clean) {
            on((pct / 100.0).clamp(0.02, 0.99), format!("正在拉取 {model} · {pct:.0}%"), None);
        } else {
            last_line = clean;
        }
    }

    let st = child.wait().await?;
    if !st.success() {
        bail!("拉取 Ollama 模型 {model} 失败：{}", if last_line.is_empty() { "进程异常退出" } else { &last_line });
    }
    on(1.0, format!("模型 {model} 已就绪"), Some(0));
    Ok(model.to_string())
}

// ------------------------------------------------------------------ 分析结果持久化、Mode A 高光切片、Mode B CFLIM 拉片

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightClip {
    pub id: String,
    pub start_s: f64,
    pub end_s: f64,
    pub title: String,
    pub hook: String,
    pub reason: String,
    pub score: u32,
}

fn de_string_or_num<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<String, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(match v {
        Value::String(s) => s,
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    })
}

fn de_vec_or_string<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Vec<String>, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(match v {
        Value::Array(arr) => arr
            .into_iter()
            .filter_map(|x| match x {
                Value::String(s) => Some(s.trim().to_string()),
                Value::Object(m) => m.get("text").or_else(|| m.get("detail")).and_then(Value::as_str).map(|s| s.trim().to_string()),
                _ => None,
            })
            .filter(|s| !s.is_empty())
            .collect(),
        Value::String(s) if !s.trim().is_empty() => vec![s.trim().to_string()],
        _ => vec![],
    })
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NarrativeHypothesis {
    pub claim: String,
    pub support: String,
    pub counterevidence: String,
    pub alternative: String,
    #[serde(deserialize_with = "de_string_or_num")]
    pub confidence: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CflimWindow {
    pub index: usize,
    pub start_s: f64,
    pub end_s: f64,
    #[serde(deserialize_with = "de_vec_or_string")]
    pub observations: Vec<String>,
    #[serde(deserialize_with = "de_vec_or_string")]
    pub character_evidence: Vec<String>,
    #[serde(deserialize_with = "de_vec_or_string")]
    pub camera_and_editing: Vec<String>,
    pub narrative_hypotheses: Vec<NarrativeHypothesis>,
    #[serde(deserialize_with = "de_vec_or_string")]
    pub uncertainties: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CflimReport {
    pub asset_id: i64,
    pub model: String,
    pub created_at: i64,
    pub range_start_s: f64,
    pub range_end_s: f64,
    pub windows: Vec<CflimWindow>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AssetAnalysis {
    pub highlights: Vec<HighlightClip>,
    pub cflim: Option<CflimReport>,
}

fn analysis_dir(core: &Core) -> PathBuf {
    core.paths.data.join("analysis")
}

fn highlights_path(core: &Core, asset_id: i64) -> PathBuf {
    analysis_dir(core).join(format!("{asset_id}-highlights.json"))
}

fn cflim_path(core: &Core, asset_id: i64) -> PathBuf {
    analysis_dir(core).join(format!("{asset_id}-cflim.json"))
}

pub fn get_analysis(core: &Core, asset_id: i64) -> AssetAnalysis {
    let highlights: Vec<HighlightClip> = std::fs::read(highlights_path(core, asset_id))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let cflim: Option<CflimReport> = std::fs::read(cflim_path(core, asset_id))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok());
    AssetAnalysis { highlights, cflim }
}

fn format_cues_for_llm(cues: &[Cue], max_chars: usize) -> String {
    if cues.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = cues
        .iter()
        .map(|c| format!("[{:.1}s - {:.1}s] {}", c.start, c.end, c.text.replace('\n', " / ")))
        .collect();
    let full = lines.join("\n");
    if full.len() <= max_chars {
        return full;
    }
    let step = (full.len() / max_chars.max(1)).max(1) + 1;
    let mut out = String::with_capacity(max_chars);
    for (idx, l) in lines.iter().enumerate() {
        if idx % step == 0 || idx + 1 == lines.len() {
            if out.len() + l.len() + 1 > max_chars {
                break;
            }
            out.push_str(l);
            out.push('\n');
        }
    }
    out
}

async fn extract_jpeg_data_uri(tools: &crate::tools::Toolbox, src: &Path, t: f64, width: u32, out: &Path) -> Option<String> {
    let mut c = tools.command(Tool::Ffmpeg).ok()?;
    c.args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-ss", &format!("{t:.3}"), "-i"])
        .arg(src)
        .args(["-frames:v", "1", "-vf", &format!("scale={width}:-2"), "-q:v", "5"])
        .arg(out);
    crate::tools::run_ok(c).await.ok()?;
    let bytes = tokio::fs::read(out).await.ok()?;
    (!bytes.is_empty()).then(|| format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// 抽取窗口内 4 个关键时间点（12% / 37% / 62% / 87%）拼成一张 2×2 时序分镜图（`scale=560:-2,tile=2x2`）
async fn extract_window_tile(
    tools: &crate::tools::Toolbox,
    src: &Path,
    w_start: f64,
    w_end: f64,
    work_dir: &Path,
    win_idx: usize,
) -> Result<(PathBuf, String)> {
    let span = (w_end - w_start).max(0.4);
    let times = [
        w_start + 0.12 * span,
        w_start + 0.37 * span,
        w_start + 0.62 * span,
        w_start + 0.87 * span,
    ];
    let tile_path = work_dir.join(format!("tile-{win_idx:02}.jpg"));

    let mut c = tools.command(Tool::Ffmpeg)?;
    c.args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error"]);
    for t in times {
        c.args(["-ss", &format!("{t:.3}"), "-i"]).arg(src);
    }
    c.args([
        "-filter_complex",
        "[0:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=560:-2[v0];\
         [1:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=560:-2[v1];\
         [2:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=560:-2[v2];\
         [3:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=560:-2[v3];\
         [v0][v1][v2][v3]concat=n=4:v=1:a=0,tile=2x2[out]",
        "-map",
        "[out]",
        "-frames:v",
        "1",
        "-q:v",
        "4",
    ])
    .arg(&tile_path);

    if crate::tools::run_ok(c).await.is_ok() {
        if let Ok(bytes) = tokio::fs::read(&tile_path).await {
            if !bytes.is_empty() {
                let uri = format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes));
                return Ok((tile_path, uri));
            }
        }
    }

    // 极短尾部片段兜底单帧抽取
    let mid = (w_start + w_end) * 0.5;
    let uri = extract_jpeg_data_uri(tools, src, mid, 640, &tile_path)
        .await
        .ok_or_else(|| anyhow!("未能从视频 {:.1}s–{:.1}s 抽取关键画面", w_start, w_end))?;
    Ok((tile_path, uri))
}

#[derive(Debug, Deserialize)]
struct RawHighlightItem {
    #[serde(alias = "startS", alias = "start_s", alias = "start")]
    start_s: f64,
    #[serde(alias = "endS", alias = "end_s", alias = "end")]
    end_s: f64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    hook: String,
    #[serde(default)]
    reason: String,
    #[serde(default = "default_score")]
    score: u32,
}

fn default_score() -> u32 {
    82
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawHighlightsResp {
    Wrapped { clips: Vec<RawHighlightItem> },
    Bare(Vec<RawHighlightItem>),
}

/// Mode A：AI 高光切片（基于精确时间轴字幕 + 可选关键帧，生成 3–8 段可直接裁剪成片的高光片段；支持本地 ACP 无配置直跑）
pub async fn analyze_highlights(core: &Core, asset_id: i64, mut on: impl FnMut(f64, String)) -> Result<Vec<HighlightClip>> {
    let routes = crate::acp_gateway::load_routes(&core.paths.data);
    let use_acp = routes.text_route.mode == "acp";
    let cfg = effective_llm_config(core);
    if !use_acp && (cfg.base_url.is_empty() || cfg.model.is_empty()) {
        bail!("请先在「设置 › 字幕与 AI」中启用本地 ACP 路由，或配置 AI 接口地址与模型名称");
    }
    let asset = core.lib.get(asset_id)?.ok_or_else(|| anyhow!(tr!("素材不存在")))?;
    if !asset.exists {
        bail!(tr!("文件已经不在了：{path}", path = asset.path.display()));
    }

    on(0.05, "正在检查时间轴字幕…".into());
    let mut cues = core.lib.get_cues(asset_id)?;
    if cues.is_empty() {
        let url = if asset.page.is_empty() { asset.url.clone() } else { asset.page.clone() };
        let sub_opts = SubOpts {
            source: Source::Auto,
            format: "srt".into(),
            ..Default::default()
        };
        let r = crate::subtitle::run(core, asset_id, &url, &asset.path, &sub_opts, |p| {
            on(0.05 + p * 0.45, "正在提取语音时间轴字幕…".into());
        })
        .await?;
        cues = r.list;
    }
    if cues.is_empty() {
        bail!("未能从该素材提取到字幕或语音内容，无法生成高光切片");
    }

    let dur = asset
        .duration
        .or_else(|| cues.last().map(|c| c.end))
        .unwrap_or(120.0)
        .max(1.0);
    let transcript_block = format_cues_for_llm(&cues, 24_000);

    let work = core.paths.work.join(format!("ai-hl-{}", crate::util::now_ms()));
    let _scratch = crate::tasks::Scratch::new(&work);
    let mut image_uris = Vec::new();
    if !use_acp && cfg.vision && asset.kind == "video" {
        on(0.55, "正在抽取全片代表画面…".into());
        let _ = tokio::fs::create_dir_all(&work).await;
        let tools = core.toolbox();
        for (idx, frac) in [0.2_f64, 0.5, 0.8].into_iter().enumerate() {
            let p = work.join(format!("kf-{idx}.jpg"));
            if let Some(uri) = extract_jpeg_data_uri(&tools, &asset.path, (dur * frac).clamp(0.0, (dur - 0.1).max(0.0)), 640, &p).await {
                image_uris.push(uri);
            }
        }
    }

    on(0.65, "正在由大模型提炼高光片段…".into());
    let prompt = format!(
        "你是资深短视频剪辑导演与内容策划。请根据以下带精确秒级时间戳的素材字幕（视频标题：《{}》，总时长 {:.1} 秒），挑选出 3 到 8 个最适合独立成片传播的高光片段。\n\
         要求：\n\
         1. 每个片段时长建议在 15s–90s（若原片不足 30s 可选最核心的 1–2 段，且 0 <= startS < endS <= {:.1}）。\n\
         2. 切点必须对齐完整语义起止，不要把一句话腰斩。\n\
         3. title（中文标题，精炼有吸引力）、hook（前 3 秒开场钩子金句）、reason（入选理由与传播点）全部使用简体中文，score 为 60–99 的推荐分。\n\
         4. 严格只输出如下 JSON 对象，不要输出任何额外说明：\n\
         {{\"clips\": [{{\"startS\": 12.4, \"endS\": 42.8, \"title\": \"…\", \"hook\": \"…\", \"reason\": \"…\", \"score\": 92}}]}}\n\n\
         【时间轴字幕】\n{}",
        asset.title, dur, dur, transcript_block
    );

    let raw = if use_acp {
        crate::acp_gateway::run_text(
            core,
            "你是资深短视频剪辑导演与内容策划，严格只输出合法 JSON 对象，不输出任何多余解释。",
            &prompt,
        )
        .await?
    } else {
        let user_content = if image_uris.is_empty() {
            json!(prompt)
        } else {
            let mut parts = vec![json!({ "type": "text", "text": prompt })];
            for uri in image_uris {
                parts.push(json!({ "type": "image_url", "image_url": { "url": uri } }));
            }
            Value::Array(parts)
        };
        let client = client_for_url(core, &cfg.base_url);
        send_chat(
            &client,
            &cfg,
            json!([{"role": "user", "content": user_content}]),
            4096,
            0.2,
            Duration::from_secs(180),
        )
        .await?
    };

    let parsed: RawHighlightsResp = parse_llm_json(&raw)?;
    let raw_items = match parsed {
        RawHighlightsResp::Wrapped { clips } => clips,
        RawHighlightsResp::Bare(clips) => clips,
    };

    let mut clips: Vec<HighlightClip> = raw_items
        .into_iter()
        .filter_map(|it| {
            let start_s = it.start_s.clamp(0.0, dur);
            let end_s = it.end_s.clamp(0.0, dur);
            if end_s <= start_s + 0.8 {
                return None;
            }
            Some((start_s, end_s, it))
        })
        .enumerate()
        .map(|(idx, (start_s, end_s, it))| HighlightClip {
            id: format!("hl-{asset_id}-{}", idx + 1),
            start_s: (start_s * 10.0).round() / 10.0,
            end_s: (end_s * 10.0).round() / 10.0,
            title: if it.title.trim().is_empty() { format!("高光片段 {}", idx + 1) } else { it.title.trim().to_string() },
            hook: it.hook.trim().to_string(),
            reason: it.reason.trim().to_string(),
            score: it.score.clamp(1, 100),
        })
        .collect();

    if clips.is_empty() {
        bail!("模型未返回有效的时间区间切片，请重试或更换模型");
    }
    clips.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.start_s.total_cmp(&b.start_s)));

    tokio::fs::create_dir_all(analysis_dir(core)).await?;
    tokio::fs::write(highlights_path(core, asset_id), serde_json::to_vec_pretty(&clips)?).await?;
    on(1.0, format!("已提炼 {} 个高光切片", clips.len()));
    Ok(clips)
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct RawCflimWindow {
    #[serde(deserialize_with = "de_vec_or_string")]
    observations: Vec<String>,
    #[serde(alias = "character_evidence", deserialize_with = "de_vec_or_string")]
    character_evidence: Vec<String>,
    #[serde(alias = "camera_and_editing", deserialize_with = "de_vec_or_string")]
    camera_and_editing: Vec<String>,
    #[serde(alias = "narrative_hypotheses")]
    narrative_hypotheses: Vec<NarrativeHypothesis>,
    #[serde(deserialize_with = "de_vec_or_string")]
    uncertainties: Vec<String>,
}

/// Mode B：`CFLIM` 证据优先影视拉片分析（18s 滑窗 / 2s 重叠，2×2 时序分镜拼图 + 源时间轴对齐 + 观察事实与叙事假设反证分离）
pub async fn analyze_cflim(
    core: &Core,
    asset_id: i64,
    start_s: Option<f64>,
    end_s: Option<f64>,
    mut on: impl FnMut(f64, String),
) -> Result<CflimReport> {
    let routes = crate::acp_gateway::load_routes(&core.paths.data);
    let use_acp = routes.vision_route.mode == "acp";
    let cfg = effective_llm_config(core);
    if !use_acp {
        if cfg.base_url.is_empty() || cfg.model.is_empty() {
            bail!("请先在「设置 › 字幕与 AI」中启用本地 ACP 视觉路由，或配置 AI 接口地址与模型名称");
        }
        if !cfg.vision {
            bail!("CFLIM 拉片需要支持视觉输入的模型。请在「设置 › 字幕与 AI」中切换为本地 ACP 视觉 Agent，或开启 HTTP 模型视觉能力。");
        }
    }

    let asset = core.lib.get(asset_id)?.ok_or_else(|| anyhow!(tr!("素材不存在")))?;
    if !asset.exists {
        bail!(tr!("文件已经不在了：{path}", path = asset.path.display()));
    }
    if asset.kind != "video" {
        bail!("CFLIM 拉片仅支持视频素材");
    }

    let tools = core.toolbox();
    let dur = match asset.duration.filter(|&d| d > 0.5) {
        Some(d) => d,
        None => crate::ffmpeg::probe(&tools, &asset.path).await?.duration.unwrap_or(60.0),
    }
    .max(1.0);

    let r_start = start_s.unwrap_or(0.0).max(0.0).min((dur - 0.5).max(0.0));
    let raw_end = end_s.unwrap_or_else(|| dur.min(r_start + 120.0)).min(dur);
    // 单次最多分析 10 个滑窗（约 162s），保证响应可控稳定
    let r_end = raw_end.min(r_start + 162.0);
    if r_end <= r_start + 0.3 {
        bail!("拉片结束时间必须晚于开始时间");
    }

    // 若库中尚无逐句字幕，尝试在后台静默补齐对白（无对白纯画面影片也不阻塞拉片）
    let mut cues = core.lib.get_cues(asset_id).unwrap_or_default();
    if cues.is_empty() {
        on(0.03, "正在同步片段对白与字幕证据…".into());
        let url = if asset.page.is_empty() { asset.url.clone() } else { asset.page.clone() };
        let sub_opts = SubOpts { source: Source::Auto, format: "srt".into(), ..Default::default() };
        if let Ok(r) = crate::subtitle::run(core, asset_id, &url, &asset.path, &sub_opts, |_| {}).await {
            cues = r.list;
        }
    }

    // 18.0s 窗口，16.0s 步长（2.0s 重叠），最多 10 窗
    let mut spans: Vec<(f64, f64)> = Vec::new();
    let mut w = r_start;
    while spans.len() < 10 {
        let we = (w + 18.0).min(r_end);
        spans.push(((w * 10.0).round() / 10.0, (we * 10.0).round() / 10.0));
        if we >= r_end - 0.05 {
            break;
        }
        w += 16.0;
    }

    let work = core.paths.work.join(format!("ai-cflim-{}", crate::util::now_ms()));
    tokio::fs::create_dir_all(&work).await?;
    let _scratch = crate::tasks::Scratch::new(&work);
    let client = client_for_url(core, &cfg.base_url);

    let total_wins = spans.len().max(1);
    let mut windows = Vec::with_capacity(total_wins);

    for (idx, (ws, we)) in spans.into_iter().enumerate() {
        let base_pct = 0.08 + (idx as f64 / total_wins as f64) * 0.88;
        on(
            base_pct,
            format!("正在拉片第 {}/{} 窗（{:.1}s – {:.1}s）…", idx + 1, total_wins, ws, we),
        );

        let (tile_file, tile_uri) = extract_window_tile(&tools, &asset.path, ws, we, &work, idx + 1).await?;
        let win_cues: Vec<String> = cues
            .iter()
            .filter(|c| c.end > ws && c.start < we)
            .map(|c| format!("[{:.1}s-{:.1}s] {}", c.start.max(ws), c.end.min(we), c.text.replace('\n', " / ")))
            .collect();
        let cue_block = if win_cues.is_empty() {
            "（本窗口无已检出对白字幕）".to_string()
        } else {
            win_cues.join("\n")
        };

        let span = (we - ws).max(0.4);
        let t_grid = [ws + 0.12 * span, ws + 0.37 * span, ws + 0.62 * span, ws + 0.87 * span];
        let prompt = format!(
            "你是遵循 CFLIM（Evidence-First Film Breakdown，证据优先拉片法）的电影镜头分析专家。\n\
             当前分析影片《{}》的源时间窗口：[{ws:.1}s – {we:.1}s]。\n\
             附带的 2×2 拼图按时间顺序（左上→右上→左下→右下）对应源视频时刻：{:.1}s、{:.1}s、{:.1}s、{:.1}s。\n\n\
             【严格遵守 CFLIM 铁律】\n\
             1. 所有引用的时间点必须换算为源视频绝对秒数（在 {ws:.1}s–{we:.1}s 范围内，如“[{:.1}s] …”）。\n\
             2. 严禁把主观脑补混入事实观察：`observations` 只写肉眼可见的画面事实、动作、道具、环境光色与画面文字/字幕；\n\
             3. `characterEvidence` 记录人物神态、视线、肢体动作与台词语气等客观表征证据；\n\
             4. `cameraAndEditing` 分析景别（特写/近景/中景/全景/远景）、构图光影、运镜（推/拉/摇/移/跟/固定）与剪辑节奏；\n\
             5. `narrativeHypotheses` 提出叙事意图或人物动机假设，每条必须同时给出 `claim`（论断）、`support`（本窗支撑证据）、`counterevidence`（反证或限制条件）、`alternative`（替代解释）与 `confidence`（\"高\"/\"中\"/\"低\"）；\n\
             6. `uncertainties` 列出本窗口画面尚无法确认、需结合前后文验证的悬念或细节。\n\
             7. 全程使用专业、克制的简体中文，严格只输出一个 JSON 对象：\n\
             {{\n\
               \"observations\": [\"...\"],\n\
               \"characterEvidence\": [\"...\"],\n\
               \"cameraAndEditing\": [\"...\"],\n\
               \"narrativeHypotheses\": [{{\"claim\": \"...\", \"support\": \"...\", \"counterevidence\": \"...\", \"alternative\": \"...\", \"confidence\": \"中\"}}],\n\
               \"uncertainties\": [\"...\"]\n\
             }}\n\n\
             【本窗口同步对白/字幕证据】\n{}",
            asset.title, t_grid[0], t_grid[1], t_grid[2], t_grid[3], t_grid[0], cue_block
        );

        let raw = if use_acp {
            crate::acp_gateway::run_vision(
                core,
                "你是遵循 CFLIM 证据优先拉片法的电影镜头分析专家，严格只输出合法 JSON 对象。",
                &prompt,
                &[tile_file],
            )
            .await?
        } else {
            let messages = json!([
                {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": prompt },
                        { "type": "image_url", "image_url": { "url": tile_uri } }
                    ]
                }
            ]);
            send_chat(&client, &cfg, messages, 4096, 0.2, Duration::from_secs(180)).await?
        };
        let parsed: RawCflimWindow = parse_llm_json(&raw).unwrap_or_else(|_| RawCflimWindow {
            observations: vec![strip_think_blocks(&raw).chars().take(300).collect()],
            ..Default::default()
        });

        windows.push(CflimWindow {
            index: idx + 1,
            start_s: ws,
            end_s: we,
            observations: parsed.observations,
            character_evidence: parsed.character_evidence,
            camera_and_editing: parsed.camera_and_editing,
            narrative_hypotheses: parsed.narrative_hypotheses,
            uncertainties: parsed.uncertainties,
        });
    }

    let model_label = if use_acp {
        crate::acp_gateway::route_label_for_slot(core, &routes, "vision")
    } else {
        cfg.model
    };
    let report = CflimReport {
        asset_id,
        model: model_label,
        created_at: crate::util::now_ms(),
        range_start_s: r_start,
        range_end_s: r_end,
        windows,
    };

    tokio::fs::create_dir_all(analysis_dir(core)).await?;
    tokio::fs::write(cflim_path(core, asset_id), serde_json::to_vec_pretty(&report)?).await?;
    on(1.0, format!("CFLIM 拉片完成（共 {} 个窗口）", report.windows.len()));
    Ok(report)
}

pub fn render_cflim_markdown(title: &str, rep: &CflimReport) -> String {
    let mut md = String::with_capacity(4096);
    md.push_str(&format!("# 《{title}》CFLIM 证据优先拉片报告\n\n"));
    md.push_str(&format!(
        "- **分析区间**：`{:.1}s – {:.1}s`（共 {} 个滑窗）\n- **视觉模型**：`{}`\n\n---\n\n",
        rep.range_start_s,
        rep.range_end_s,
        rep.windows.len(),
        rep.model
    ));

    for w in &rep.windows {
        md.push_str(&format!("## 窗口 {:02} · `{:.1}s – {:.1}s`\n\n", w.index, w.start_s, w.end_s));
        if !w.observations.is_empty() {
            md.push_str("### 1. 画面与字幕客观观察（Observations）\n");
            for item in &w.observations {
                md.push_str(&format!("- {item}\n"));
            }
            md.push('\n');
        }
        if !w.character_evidence.is_empty() {
            md.push_str("### 2. 人物状态与表征证据（Character Evidence）\n");
            for item in &w.character_evidence {
                md.push_str(&format!("- {item}\n"));
            }
            md.push('\n');
        }
        if !w.camera_and_editing.is_empty() {
            md.push_str("### 3. 景别、构图、运镜与剪辑节奏（Camera & Editing）\n");
            for item in &w.camera_and_editing {
                md.push_str(&format!("- {item}\n"));
            }
            md.push('\n');
        }
        if !w.narrative_hypotheses.is_empty() {
            md.push_str("### 4. 叙事假设与反证推演（Narrative Hypotheses）\n");
            for h in &w.narrative_hypotheses {
                md.push_str(&format!(
                    "- **论断**（置信度：{}）：{}\n  - **支撑证据**：{}\n  - **反证/边界**：{}\n  - **替代解释**：{}\n",
                    if h.confidence.is_empty() { "中" } else { &h.confidence },
                    h.claim,
                    if h.support.is_empty() { "—" } else { &h.support },
                    if h.counterevidence.is_empty() { "—" } else { &h.counterevidence },
                    if h.alternative.is_empty() { "—" } else { &h.alternative },
                ));
            }
            md.push('\n');
        }
        if !w.uncertainties.is_empty() {
            md.push_str("### 5. 待验证悬念与不确定项（Uncertainties）\n");
            for item in &w.uncertainties {
                md.push_str(&format!("- {item}\n"));
            }
            md.push('\n');
        }
        md.push_str("---\n\n");
    }
    md
}

pub async fn export_cflim_markdown(core: &Core, asset_id: i64) -> Result<PathBuf> {
    let asset = core.lib.get(asset_id)?.ok_or_else(|| anyhow!(tr!("素材不存在")))?;
    let analysis = get_analysis(core, asset_id);
    let rep = analysis
        .cflim
        .ok_or_else(|| anyhow!("该素材尚未生成 CFLIM 拉片报告，请先执行一次 CFLIM 拉片分析"))?;
    let md = render_cflim_markdown(&asset.title, &rep);

    let stem = asset
        .path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| crate::util::safe_name(&asset.title));
    let parent = asset
        .path
        .parent()
        .filter(|d| d.exists())
        .unwrap_or(&core.paths.movies);
    let dst = parent.join(format!("{stem}.cflim.md"));
    tokio::fs::write(&dst, md.as_bytes()).await.context("写入 CFLIM Markdown 报告失败")?;
    Ok(dst)
}

// ------------------------------------------------------------------ 外部 Shell 钩子执行（占位符安全替换 + SDOWN_* 环境变量）

fn sh_single_quote(val: &str) -> String {
    format!("'{}'", val.replace('\'', "'\\''"))
}

/// 将命令模板里的 `{file}` / `{title}` / `{url}` 安全替换（兼容已加引号和未加引号两种写法）
pub fn substitute_hook_vars(cmd_tpl: &str, file: &str, title: &str, url: &str) -> String {
    if cfg!(windows) {
        let mut s = cmd_tpl.to_string();
        for (tok, env_ref) in [("{file}", "%SDOWN_FILE%"), ("{title}", "%SDOWN_TITLE%"), ("{url}", "%SDOWN_URL%")] {
            s = s.replace(&format!("\"{tok}\""), &format!("\"{env_ref}\""));
            s = s.replace(tok, &format!("\"{env_ref}\""));
        }
        s
    } else {
        let mut s = cmd_tpl.to_string();
        for (tok, val) in [("{file}", file), ("{title}", title), ("{url}", url)] {
            let sq = sh_single_quote(val);
            s = s.replace(&format!("\"{tok}\""), &sq);
            s = s.replace(&format!("'{tok}'"), &sq);
            s = s.replace(tok, &sq);
        }
        s
    }
}

/// 执行下载完成 / 预设外部命令钩子，返回 `(exit_code, combined_output)`
pub async fn run_post_hook(
    cmd_tpl: &str,
    file: &Path,
    title: &str,
    url: &str,
    asset_id: Option<i64>,
    timeout: Duration,
) -> Result<(i32, String)> {
    let tpl = cmd_tpl.trim();
    if tpl.is_empty() {
        bail!("外部命令为空");
    }
    let file_str = file.display().to_string();
    let expanded = substitute_hook_vars(tpl, &file_str, title, url);

    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut sc = std::process::Command::new("cmd");
        sc.arg("/S").arg("/C").raw_arg(format!("\"{expanded}\""));
        tokio::process::Command::from(sc)
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("/bin/sh");
        c.args(["-c", &expanded]);
        c
    };
    cmd.kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .env("SDOWN_FILE", &file_str)
        .env("SDOWN_TITLE", title)
        .env("SDOWN_URL", url)
        .env("SDOWN_ASSET_ID", asset_id.map(|i| i.to_string()).unwrap_or_default());
    crate::tools::no_window(&mut cmd);

    let out = tokio::time::timeout(timeout, crate::tools::output(&mut cmd))
        .await
        .map_err(|_| anyhow!("外部命令执行超时（超过 {} 秒）", timeout.as_secs()))??;
    let code = out.status.code().unwrap_or(if out.status.success() { 0 } else { 1 });
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let mut combined = String::new();
    if !stdout.trim().is_empty() {
        combined.push_str(stdout.trim());
    }
    if !stderr.trim().is_empty() {
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(stderr.trim());
    }
    Ok((code, combined))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_models_payload_handles_openai_and_ollama_shapes() {
        let openai = json!({
            "object": "list",
            "data": [
                { "id": "deepseek-chat" },
                { "id": "deepseek-reasoner" },
                { "id": "deepseek-chat" }
            ]
        });
        assert_eq!(parse_api_models_payload(&openai), vec!["deepseek-chat", "deepseek-reasoner"]);

        let ollama = json!({
            "models": [
                { "name": "qwen2.5vl:7b" },
                { "name": "models/gemini-2.5-flash" }
            ]
        });
        assert_eq!(parse_api_models_payload(&ollama), vec!["qwen2.5vl:7b", "gemini-2.5-flash"]);
    }

    #[test]
    fn key_masking_never_leaks_secret() {
        assert_eq!(mask_api_key(""), "");
        assert_eq!(mask_api_key("short12"), "••••");
        let fake_sample = ["sk-", "demo00000000", "9X2Q"].concat();
        let hint = mask_api_key(&fake_sample);
        assert_eq!(hint, "sk-…9X2Q");
        assert!(!hint.contains("demo0000"));
    }

    #[test]
    fn png_swatch_is_valid_png() {
        let png = encode_two_tone_png(192, 96, [230, 35, 35], [30, 90, 235]);
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(&png[12..16], b"IHDR");
        assert!(png.windows(4).any(|w| w == b"IDAT"));
        assert_eq!(&png[png.len() - 8..png.len() - 4], b"IEND");
    }

    #[test]
    fn think_and_fence_json_parsing() {
        let raw = "<think>\nLet me analyze the clips carefully...\n</think>\n```json\n{\"clips\":[{\"startS\":1.5,\"endS\":22.0,\"title\":\"开场高能\",\"hook\":\"一句话破局\",\"reason\":\"节奏紧凑\",\"score\":91}]}\n```";
        let parsed: RawHighlightsResp = parse_llm_json(raw).unwrap();
        let RawHighlightsResp::Wrapped { clips } = parsed else { panic!("expected wrapped") };
        assert_eq!(clips.len(), 1);
        assert_eq!(clips[0].title, "开场高能");
        assert_eq!(clips[0].score, 91);
    }

    #[test]
    fn loopback_detection() {
        assert!(is_loopback_url("http://127.0.0.1:11434/v1"));
        assert!(is_loopback_url("http://localhost:8000/v1"));
        assert!(is_loopback_url("http://[::1]:11434/v1"));
        assert!(!is_loopback_url("https://api.deepseek.com/v1"));
    }

    #[tokio::test]
    async fn secrets_permissions_and_hook_execution() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(crate::Options {
            paths: crate::Paths::portable(dir.path()),
            sidecar_dir: None,
            restore: false,
        })
        .await
        .unwrap();

        let dummy_token = ["tok_", "local_test_only_", "7788"].concat();
        let st = ai_save_config(
            &core,
            AiConfigSaveReq {
                provider: Some("ollama".into()),
                base_url: Some("http://127.0.0.1:11434/v1".into()),
                model: Some("qwen2.5vl:7b".into()),
                vision: Some(true),
                thinking: Some(false),
                api_key: Some(dummy_token.clone()),
                clear_key: None,
            },
        )
        .await
        .unwrap();
        assert!(st.has_api_key);
        assert_eq!(st.api_key_hint, "tok…7788");
        assert!(core.settings().llm_api_key.is_empty(), "settings.json 不存明文 API Key");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(secrets_path(&core.paths.data)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let demo_file = dir.path().join("my video's clip.mp4");
        let (code, out) = run_post_hook(
            if cfg!(windows) {
                "powershell -NoProfile -NonInteractive -Command \"[Console]::OutputEncoding=[Text.Encoding]::UTF8; Write-Output ($env:SDOWN_TITLE + '|' + $env:SDOWN_ASSET_ID + '|' + $env:SDOWN_FILE)\" && echo {file}"
            } else {
                "printf '%s|%s|%s' {title} \"$SDOWN_ASSET_ID\" {file}"
            },
            &demo_file,
            "测试$标题",
            "https://example.com/v/1",
            Some(42),
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert_eq!(code, 0);
        assert!(out.contains("测试$标题") && out.contains("42") && out.contains("my video's clip.mp4"), "out={out}");
    }
}
