//! 内置离线字幕翻译小模型管理与按需 `llama-server` 守护（专为 16GB Apple Silicon 优化）。
//!
//! - 零 Ollama 门槛：随包附带原生 Metal 加速 `llama-server`，用户点一下即可下载并启用离线无限制翻译小模型。
//! - 16GB 内存防卡死铁律：
//!   1. 上下文窗口锁定 `-c 4096`、并行槽 `-np 2`、全 Metal 卸载 `-ngl 99`，最小化 KV Cache 内存开销；
//!   2. 严格与 `whisper-cli` 错峰串行：启动语音识别前自动调用 [`unload`] 释放全部显存/内存；
//!   3. 用完即卸载：翻完闲置 3 分钟（180 秒）自动退出 `llama-server` 子进程，平时 0 MB 常驻内存。
//! - 联网韧性：模型下载优先 `hf-mirror.com`，失败自动回退 `huggingface.co`，先写 `.part` 校验后原子改名。

use crate::queue::Core;
use crate::tools::Tool;
use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 有效 GGUF 模型的最小体积（200 MB，防止把网页报错或半截文件误判为模型）
pub const MIN_GGUF_BYTES: u64 = 200_000_000;
/// 翻译完成后闲置多久自动卸载进程释放全部内存（秒）
pub const IDLE_UNLOAD_SECS: u64 = 180;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub tagline: &'static str,
    pub badge: &'static str,
    pub repo: &'static str,
    pub filename: &'static str,
    pub approx_bytes: u64,
    pub size_label: &'static str,
    pub ram_label: &'static str,
    pub speed_hint: &'static str,
    pub recommended: bool,
}

/// 面向 16GB M4 Mac mini 精选验证的 3 档开源专用翻译模型（Q4_K_M）
pub const CATALOG: &[LocalLlmSpec] = &[
    LocalLlmSpec {
        id: "hunyuan-mt-7b",
        name: "Hunyuan-MT-7B 无限制版",
        tagline: "腾讯混元专职翻译 · 中英口语与影视俚语最地道，几乎零拒答",
        badge: "首推 · 中文口语拉满",
        repo: "mradermacher/Huihui-Hunyuan-MT-7B-abliterated-GGUF",
        filename: "Huihui-Hunyuan-MT-7B-abliterated.Q4_K_M.gguf",
        approx_bytes: 4_624_950_688,
        size_label: "4.3 GB",
        ram_label: "约 5.2 GB（用完自动释放）",
        speed_hint: "10 分钟视频约 14 秒",
        recommended: true,
    },
    LocalLlmSpec {
        id: "translategemma-4b",
        name: "TranslateGemma-4B",
        tagline: "Google 55 语种专职翻译 · 英/日/韩/欧语全能，16GB 甜点",
        badge: "均衡 · 55 语种",
        repo: "mradermacher/TranslateGemma-4B-GGUF",
        filename: "TranslateGemma-4B.Q4_K_M.gguf",
        approx_bytes: 2_867_489_632,
        size_label: "2.7 GB",
        ram_label: "约 3.5 GB",
        speed_hint: "10 分钟视频约 8 秒",
        recommended: false,
    },
    LocalLlmSpec {
        id: "hy-mt-1.8b",
        name: "HY-MT1.5-1.8B 极速版",
        tagline: "腾讯官方 1.8B 小钢炮 · 极省内存，开剪映/Chrome 也能无感连翻",
        badge: "极速 · 零内存压力",
        repo: "tencent/HY-MT1.5-1.8B-GGUF",
        filename: "HY-MT1.5-1.8B-Q4_K_M.gguf",
        approx_bytes: 1_133_080_512,
        size_label: "1.1 GB",
        ram_label: "约 1.5 GB",
        speed_hint: "10 分钟视频约 5 秒",
        recommended: false,
    },
];

pub fn spec_of(id: &str) -> &'static LocalLlmSpec {
    let key = id.trim().to_ascii_lowercase();
    CATALOG.iter().find(|s| s.id == key).unwrap_or(&CATALOG[0])
}

pub fn models_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("models").join("llm")
}

fn valid_gguf(p: &Path) -> bool {
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() >= MIN_GGUF_BYTES)
}

pub fn resolve_model(data_dir: &Path, id: &str) -> Option<PathBuf> {
    let spec = spec_of(id);
    let p = models_dir(data_dir).join(spec.filename);
    valid_gguf(&p).then_some(p)
}

pub fn installed_models(data_dir: &Path) -> Vec<String> {
    CATALOG
        .iter()
        .filter(|s| resolve_model(data_dir, s.id).is_some())
        .map(|s| s.id.to_string())
        .collect()
}

/// 解析当前可用于离线翻译的模型 ID：优先设置里选中的，其次任意已下载的模型。
pub fn pick_installed_model(data_dir: &Path, preferred: &str) -> Option<&'static LocalLlmSpec> {
    let pref = spec_of(preferred);
    if resolve_model(data_dir, pref.id).is_some() {
        return Some(pref);
    }
    CATALOG.iter().find(|s| resolve_model(data_dir, s.id).is_some())
}

pub fn download_urls(spec: &LocalLlmSpec) -> Vec<String> {
    vec![
        format!("https://hf-mirror.com/{}/resolve/main/{}", spec.repo, spec.filename),
        format!("https://huggingface.co/{}/resolve/main/{}", spec.repo, spec.filename),
    ]
}

pub fn binary_available(tools: &crate::tools::Toolbox) -> bool {
    tools.path(Tool::LlamaServer).is_ok()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmModelItem {
    pub id: String,
    pub name: String,
    pub tagline: String,
    pub badge: String,
    pub size_label: String,
    pub ram_label: String,
    pub speed_hint: String,
    pub approx_bytes: u64,
    pub recommended: bool,
    pub installed: bool,
    pub active: bool,
    pub file_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmStatus {
    pub binary_ready: bool,
    pub binary_path: Option<String>,
    pub selected_model: String,
    pub running_model: Option<String>,
    pub installed_count: usize,
    pub models: Vec<LocalLlmModelItem>,
}

pub async fn status(core: &Core) -> LocalLlmStatus {
    let bin = core.toolbox().path(Tool::LlamaServer).ok();
    let selected = spec_of(&core.settings().local_llm_model).id.to_string();
    let running = {
        let g = DAEMON.lock().await;
        g.as_ref().map(|r| r.model_id.clone())
    };
    let mut models = Vec::with_capacity(CATALOG.len());
    let mut installed_count = 0usize;
    for s in CATALOG {
        let p = models_dir(&core.paths.data).join(s.filename);
        let file_bytes = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        let installed = file_bytes >= MIN_GGUF_BYTES;
        if installed {
            installed_count += 1;
        }
        models.push(LocalLlmModelItem {
            id: s.id.to_string(),
            name: s.name.to_string(),
            tagline: s.tagline.to_string(),
            badge: s.badge.to_string(),
            size_label: s.size_label.to_string(),
            ram_label: s.ram_label.to_string(),
            speed_hint: s.speed_hint.to_string(),
            approx_bytes: s.approx_bytes,
            recommended: s.recommended,
            installed,
            active: s.id == selected,
            file_bytes,
        });
    }
    LocalLlmStatus {
        binary_ready: bin.is_some(),
        binary_path: bin.map(|p| p.display().to_string()),
        selected_model: selected,
        running_model: running,
        installed_count,
        models,
    }
}

/// 下载指定 GGUF 本地翻译模型（带双镜像回退、进度回调与原子改名）
pub async fn download_model(core: &Core, model_id: &str, mut on: impl FnMut(f64, String, Option<u64>)) -> Result<PathBuf> {
    let spec = spec_of(model_id);
    let dst = models_dir(&core.paths.data).join(spec.filename);
    if valid_gguf(&dst) {
        on(1.0, format!("{} 已就绪", spec.name), None);
        return Ok(dst);
    }
    let urls = download_urls(spec);
    let started = std::time::Instant::now();
    let mut last_tick = std::time::Instant::now() - Duration::from_secs(1);
    let http = core.http();
    let path = crate::whisper_setup::stream_model_with_fallback(
        &http,
        &urls,
        &dst,
        spec.approx_bytes,
        MIN_GGUF_BYTES,
        |done, total| {
            let now = std::time::Instant::now();
            if done < total && now.duration_since(last_tick) < Duration::from_millis(180) {
                return;
            }
            last_tick = now;
            let pct = if total > 0.0 { (done / total).clamp(0.0, 0.99) } else { 0.0 };
            let elapsed = started.elapsed().as_secs_f64();
            let eta = if elapsed >= 2.0 && done > 500_000.0 && total > done {
                let speed = done / elapsed;
                Some(((total - done) / speed).ceil() as u64)
            } else {
                None
            };
            let done_gb = done / 1e9;
            let total_gb = total / 1e9;
            on(pct, format!("下载 {} ({done_gb:.2} / {total_gb:.2} GB)", spec.name), eta);
        },
    )
    .await
    .with_context(|| format!("下载本地翻译模型 {} 失败", spec.name))?;
    on(1.0, format!("{} 下载完成", spec.name), None);
    Ok(path)
}

/// 删除已下载的本地翻译模型并立即卸载内存
pub async fn delete_model(data_dir: &Path, model_id: &str) -> Result<bool> {
    let spec = spec_of(model_id);
    {
        let g = DAEMON.lock().await;
        if g.as_ref().is_some_and(|r| r.model_id == spec.id) {
            drop(g);
            unload().await;
        }
    }
    let p = models_dir(data_dir).join(spec.filename);
    if p.exists() {
        std::fs::remove_file(&p)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

// ------------------------------------------------------------------ 按需守护与自动卸载

struct RunningServer {
    model_id: String,
    port: u16,
    child: tokio::process::Child,
}

static DAEMON: LazyLock<tokio::sync::Mutex<Option<RunningServer>>> = LazyLock::new(|| tokio::sync::Mutex::new(None));
static DAEMON_PID: AtomicU32 = AtomicU32::new(0);
static ACTIVE_REQS: AtomicUsize = AtomicUsize::new(0);
static LOCAL_ML_GATE: LazyLock<tokio::sync::RwLock<()>> = LazyLock::new(|| tokio::sync::RwLock::new(()));
static LAST_USED_SEC: AtomicU64 = AtomicU64::new(0);
static WATCHDOG_STARTED: AtomicBool = AtomicBool::new(false);

/// Whisper 独占锁：先等待进行中的本地翻译结束并卸载 `llama-server`，再独占 Metal 内存运行 `whisper-cli`。
pub struct WhisperMlGuard<'a>(tokio::sync::RwLockWriteGuard<'a, ()>);

pub async fn acquire_whisper_guard() -> WhisperMlGuard<'static> {
    let g = LOCAL_ML_GATE.write().await;
    unload().await;
    WhisperMlGuard(g)
}

/// 本地翻译共享锁：阻止 Whisper 在翻译途中强杀 `llama-server`，同时阻止看门狗在长批次翻译时误卸载。
pub struct LocalTranslateGuard<'a>(tokio::sync::RwLockReadGuard<'a, ()>);

impl Drop for LocalTranslateGuard<'_> {
    fn drop(&mut self) {
        ACTIVE_REQS.fetch_sub(1, Ordering::SeqCst);
        touch_used();
    }
}

pub async fn acquire_translate_guard() -> LocalTranslateGuard<'static> {
    let g = LOCAL_ML_GATE.read().await;
    ACTIVE_REQS.fetch_add(1, Ordering::SeqCst);
    touch_used();
    LocalTranslateGuard(g)
}

fn now_sec() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn touch_used() {
    LAST_USED_SEC.store(now_sec(), Ordering::Relaxed);
}

fn ensure_watchdog() {
    if WATCHDOG_STARTED.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
        tokio::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(20)).await;
                if ACTIVE_REQS.load(Ordering::SeqCst) > 0 {
                    continue;
                }
                let last = LAST_USED_SEC.load(Ordering::Relaxed);
                if last > 0 && now_sec().saturating_sub(last) >= IDLE_UNLOAD_SECS {
                    let mut g = DAEMON.lock().await;
                    if ACTIVE_REQS.load(Ordering::SeqCst) > 0 {
                        continue;
                    }
                    if let Some(mut srv) = g.take() {
                        DAEMON_PID.store(0, Ordering::SeqCst);
                        tracing::info!("本地翻译模型 {} 闲置超过 {}s，自动卸载释放内存", srv.model_id, IDLE_UNLOAD_SECS);
                        let _ = srv.child.kill().await;
                        let _ = srv.child.wait().await;
                    }
                }
            }
        });
    }
}

/// 无锁同步强杀：供 `WindowEvent::Destroyed`、`RunEvent::Exit` 和信号退出调用，绝不阻塞主线程或遗留孤儿进程。
pub fn kill_sync() {
    let pid = DAEMON_PID.swap(0, Ordering::SeqCst);
    if pid == 0 {
        return;
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

/// 立即卸载常驻的 `llama-server` 释放全部 Metal 内存（运行 Whisper 前、切换模型或手动释放时调用）。
pub async fn unload() {
    let mut g = DAEMON.lock().await;
    if let Some(mut srv) = g.take() {
        DAEMON_PID.store(0, Ordering::SeqCst);
        tracing::info!("卸载本地翻译模型 {}", srv.model_id);
        let _ = srv.child.kill().await;
        let _ = srv.child.wait().await;
    } else {
        kill_sync();
    }
}

fn find_free_port() -> Result<u16> {
    let l = std::net::TcpListener::bind("127.0.0.1:0").context("无法分配本地空闲端口")?;
    Ok(l.local_addr()?.port())
}

/// 确保本地 `llama-server` 已加载指定模型并就绪，返回本地 OpenAI 兼容基地址（`http://127.0.0.1:<port>/v1`）。
pub async fn ensure_endpoint(core: &Core, model_id: &str) -> Result<(String, String)> {
    let spec = pick_installed_model(&core.paths.data, model_id)
        .ok_or_else(|| anyhow!("还没有下载本地翻译模型，请在「设置 → 字幕与翻译」中一键下载"))?;
    let model_path = resolve_model(&core.paths.data, spec.id)
        .ok_or_else(|| anyhow!("本地翻译模型文件缺失：{}", spec.filename))?;

    ensure_watchdog();
    touch_used();

    let mut g = DAEMON.lock().await;
    if let Some(srv) = g.as_mut() {
        let alive = srv.child.try_wait().ok().flatten().is_none();
        if alive && srv.model_id == spec.id {
            touch_used();
            return Ok((format!("http://127.0.0.1:{}/v1", srv.port), spec.id.to_string()));
        }
        let _ = srv.child.kill().await;
        let _ = srv.child.wait().await;
        *g = None;
    }

    let bin = core
        .toolbox()
        .path(Tool::LlamaServer)
        .map_err(|_| anyhow!("未找到内置离线推理引擎 llama-server，请重新安装最新版 sdown"))?;

    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()?;

    // macOS 使用 Metal（-ngl 99）；Windows/Linux 优先 Vulkan/GPU（-ngl 99），若设备缺少 GPU 驱动或异常退出自动回退纯 CPU（-ngl 0）
    let ngl_attempts: &[&str] = if cfg!(target_os = "macos") { &["99"] } else { &["99", "0"] };
    let mut last_err = String::new();
    for &ngl in ngl_attempts {
        let port = find_free_port()?;
        let mut cmd = tokio::process::Command::new(&bin);
        cmd.args([
            "-m",
            &model_path.display().to_string(),
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "-ngl",
            ngl,
            "-c",
            "4096",
            "-np",
            "2",
            "--no-webui",
            "--log-disable",
        ]);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        crate::tools::no_window(&mut cmd);

        let mut child = cmd.spawn().with_context(|| format!("启动本地翻译引擎失败（{}）", bin.display()))?;
        if let Some(pid) = child.id() {
            DAEMON_PID.store(pid, Ordering::SeqCst);
        }
        let health_url = format!("http://127.0.0.1:{port}/health");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        let mut ready = false;
        let mut exited: Option<std::process::ExitStatus> = None;
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(st)) = child.try_wait() {
                DAEMON_PID.store(0, Ordering::SeqCst);
                exited = Some(st);
                break;
            }
            if let Ok(resp) = http.get(&health_url).send().await {
                if resp.status().is_success() {
                    ready = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        if ready {
            tracing::info!("本地翻译引擎已就绪：model={} port={} ngl={}", spec.id, port, ngl);
            *g = Some(RunningServer {
                model_id: spec.id.to_string(),
                port,
                child,
            });
            touch_used();
            return Ok((format!("http://127.0.0.1:{port}/v1"), spec.id.to_string()));
        }
        if let Some(st) = exited {
            last_err = format!("本地翻译引擎异常退出（{st}，ngl={ngl}），请确认剩余可用内存充足");
            if ngl != "0" {
                tracing::warn!("llama-server GPU 模式退出（{st}），自动回退纯 CPU（-ngl 0）重试");
                continue;
            }
        } else {
            DAEMON_PID.store(0, Ordering::SeqCst);
            let _ = child.kill().await;
            let _ = child.wait().await;
            bail!("本地翻译模型加载超时（60s），可尝试切换更轻量的 HY-MT1.5-1.8B 或 TranslateGemma-4B");
        }
    }
    bail!("{last_err}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_specs_and_urls_valid() {
        assert_eq!(CATALOG.len(), 3);
        assert_eq!(spec_of("hunyuan-mt-7b").id, "hunyuan-mt-7b");
        assert!(spec_of("hunyuan-mt-7b").recommended);
        assert_eq!(spec_of("translategemma-4b").id, "translategemma-4b");
        assert_eq!(spec_of("hy-mt-1.8b").id, "hy-mt-1.8b");
        assert_eq!(spec_of("unknown-fallback").id, "hunyuan-mt-7b");
        for s in CATALOG {
            let urls = download_urls(s);
            assert_eq!(urls.len(), 2);
            assert!(urls[0].starts_with("https://hf-mirror.com/"));
            assert!(urls[1].starts_with("https://huggingface.co/"));
            assert!(s.filename.ends_with(".gguf"));
        }
    }
}
