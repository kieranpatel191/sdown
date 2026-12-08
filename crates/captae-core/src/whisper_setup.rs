//! 零 Python 原生语音识别模型管理（`whisper.cpp` GGML 量化模型）。
//!
//! - 不再依赖系统 Python、`venv` 或 `pip install faster-whisper`；内置 `whisper-cli` 原生二进制直接运行（macOS Metal GPU 加速）。
//! - 纯 Rust 流式下载 GGML 模型到 `<数据目录>/models/<filename>.part`，校验完整后原子改名为正式文件。
//! - 联网韧性：优先请求国内/全球高速镜像 `hf-mirror.com`，连接失败、非 2xx 或 12 秒无响应时自动无感回退 `huggingface.co`。
//! - 只读复用：若本机 `~/.openchatcut/asr-models/ggml/` 已有同规格 GGML 模型（>= 10 MB），直接只读复用，省去重复下载。

use crate::queue::Core;
use crate::tr;
use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

/// 有效 GGML 模型的最小字节数（防止把半截网页或报错当成模型）
pub const MIN_GGML_BYTES: u64 = 10_000_000;

/// 规范模型代号、首选文件名与预估字节数：`("small", "ggml-small-q5_1.bin", 190_000_000)`
pub fn whisper_ggml_spec(model: &str) -> (&'static str, &'static str, u64) {
    match model.trim().to_ascii_lowercase().as_str() {
        "base" | "tiny" => ("base", "ggml-base-q5_1.bin", 59_700_000),
        "small" => ("small", "ggml-small-q5_1.bin", 190_000_000),
        "medium" => ("medium", "ggml-medium-q5_0.bin", 539_000_000),
        "large-v3" | "large-v3-turbo" | "large" => ("large-v3", "ggml-large-v3-turbo-q5_0.bin", 574_000_000),
        _ => ("small", "ggml-small-q5_1.bin", 190_000_000),
    }
}

/// 同一模型档位下可接受的磁盘文件名（量化版优先，完整版也认）
pub fn whisper_ggml_filenames(canonical_key: &str) -> &'static [&'static str] {
    match canonical_key {
        "base" => &["ggml-base-q5_1.bin", "ggml-base.bin"],
        "small" => &["ggml-small-q5_1.bin", "ggml-small.bin"],
        "medium" => &["ggml-medium-q5_0.bin", "ggml-medium.bin"],
        "large-v3" => &["ggml-large-v3-turbo-q5_0.bin", "ggml-large-v3.bin", "ggml-large-v3-turbo.bin"],
        _ => &["ggml-small-q5_1.bin", "ggml-small.bin"],
    }
}

fn mb(b: f64) -> String {
    let m = b / 1e6;
    if m >= 1000.0 {
        format!("{} GB", crate::i18n::decimal(m / 1000.0, 1))
    } else {
        format!("{m:.0} MB")
    }
}

/// 下载速度 → 剩余秒数（取最近 10 秒滑动窗口均速，满 2 秒才估算）
struct Eta {
    samples: std::collections::VecDeque<(Instant, f64)>,
}

impl Eta {
    const WINDOW: f64 = 10.0;
    fn new() -> Self {
        Eta { samples: Default::default() }
    }
    fn push(&mut self, done: f64, total: f64) -> Option<u64> {
        let now = Instant::now();
        self.samples.push_back((now, done));
        while self.samples.len() > 2 && now.duration_since(self.samples[1].0).as_secs_f64() >= Self::WINDOW {
            self.samples.pop_front();
        }
        let (t0, d0) = *self.samples.front()?;
        let dt = now.duration_since(t0).as_secs_f64();
        let speed = (done - d0) / dt.max(1e-3);
        if dt < 2.0 || speed < 20e3 {
            return None;
        }
        Some(((total - done).max(0.0) / speed).ceil() as u64)
    }
}

fn valid_model_file(p: &Path, min_bytes: u64) -> bool {
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() >= min_bytes)
}

/// 下载未完成或任务被取消时清理 `.part` 文件
struct PartGuard {
    path: PathBuf,
    armed: bool,
}

impl Drop for PartGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// 按顺序尝试候选地址流式下载到 `dst`（先写 `dst.part` 再原子改名）。
/// 第一个地址若 12 秒连接/首包卡住或报错，立即回退下一个地址。
pub(crate) async fn stream_model_with_fallback(
    http: &reqwest::Client,
    urls: &[String],
    dst: &Path,
    approx_bytes: u64,
    min_bytes: u64,
    mut on: impl FnMut(f64, f64),
) -> Result<PathBuf> {
    if let Some(parent) = dst.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let part = PathBuf::from(format!("{}.part", dst.display()));
    let mut last_err = String::new();

    for (idx, url) in urls.iter().enumerate() {
        let is_primary = idx == 0 && urls.len() > 1;
        let connect_timeout = Duration::from_secs(12);
        let chunk_timeout = if is_primary { Duration::from_secs(12) } else { Duration::from_secs(30) };

        let send_res = tokio::time::timeout(connect_timeout, http.get(url).send()).await;
        let resp = match send_res {
            Ok(Ok(r)) if r.status().is_success() => r,
            Ok(Ok(r)) => {
                last_err = format!("HTTP {} ({url})", r.status().as_u16());
                tracing::warn!("语音模型下载源不可用：{last_err}");
                continue;
            }
            Ok(Err(e)) => {
                last_err = format!("{e} ({url})");
                tracing::warn!("语音模型下载连接失败：{last_err}");
                continue;
            }
            Err(_) => {
                last_err = format!("连接超时 12s ({url})");
                tracing::warn!("语音模型下载源超时，准备切换备用源：{last_err}");
                continue;
            }
        };

        let total = resp.content_length().filter(|&n| n >= min_bytes).unwrap_or(approx_bytes) as f64;
        on(0.0, total);

        let mut guard = PartGuard { path: part.clone(), armed: true };
        let mut file = tokio::fs::File::create(&part).await.context("创建模型临时文件失败")?;
        let mut stream = resp.bytes_stream();
        let mut done: u64 = 0;
        let mut stream_err: Option<String> = None;

        loop {
            match tokio::time::timeout(chunk_timeout, stream.next()).await {
                Ok(Some(Ok(chunk))) => {
                    if let Err(e) = file.write_all(&chunk).await {
                        stream_err = Some(format!("写入磁盘失败：{e}"));
                        break;
                    }
                    done += chunk.len() as u64;
                    on(done as f64, total.max(done as f64));
                }
                Ok(Some(Err(e))) => {
                    stream_err = Some(format!("网络中断：{e}"));
                    break;
                }
                Ok(None) => break,
                Err(_) => {
                    stream_err = Some(format!("传输停滞超时 ({url})"));
                    break;
                }
            }
        }

        if let Some(e) = stream_err {
            drop(file);
            last_err = e;
            tracing::warn!("语音模型下载中途受阻：{last_err}");
            continue;
        }

        file.flush().await?;
        drop(file);

        if done < min_bytes {
            last_err = format!("下载到的模型体积异常（仅 {done} 字节）");
            tracing::warn!("{last_err}");
            continue;
        }

        tokio::fs::rename(&part, dst).await.context("保存语音模型文件失败")?;
        guard.armed = false;
        on(done as f64, done as f64);
        return Ok(dst.to_path_buf());
    }

    bail!("下载语音模型失败：{last_err}")
}

impl Core {
    /// 保留旧签名兼容
    pub fn whisper_venv(&self) -> PathBuf {
        self.paths.data.join("venv")
    }

    /// 查找指定档位的本地 GGML 模型路径：
    /// 1. `<data>/models/<filename>`（>= 10 MB）
    /// 2. 只读复用本机已有的 `~/.openchatcut/asr-models/ggml/<filename>`（>= 10 MB）
    pub fn resolve_whisper_model(&self, model: &str) -> Option<PathBuf> {
        let (canonical, _, _) = whisper_ggml_spec(model);
        let names = whisper_ggml_filenames(canonical);

        let models_dir = self.paths.data.join("models");
        for name in names {
            let p = models_dir.join(name);
            if valid_model_file(&p, MIN_GGML_BYTES) {
                return Some(p);
            }
        }

        let home = directories::BaseDirs::new()
            .map(|b| b.home_dir().to_path_buf())
            .unwrap_or_else(crate::util::home_dir);
        if !home.as_os_str().is_empty() {
            let occ_dir = home.join(".openchatcut").join("asr-models").join("ggml");
            for name in names {
                let p = occ_dir.join(name);
                if valid_model_file(&p, MIN_GGML_BYTES) {
                    return Some(p);
                }
            }
        }

        None
    }

    /// 当前已就绪的所有规范模型档位（`["base", "small", "medium", "large-v3"]` 的子集）
    pub fn whisper_models(&self) -> Vec<String> {
        ["base", "small", "medium", "large-v3"]
            .into_iter()
            .filter(|k| self.resolve_whisper_model(k).is_some())
            .map(String::from)
            .collect()
    }

    pub fn whisper_model_ready(&self, model: &str) -> bool {
        self.resolve_whisper_model(model).is_some()
    }

    /// 一键准备语音识别模型并返回模型文件路径（兼容原有签名 `Result<PathBuf>`）。
    pub async fn install_whisper(&self, model: &str, on: impl Fn(f64, String, Option<u64>)) -> Result<PathBuf> {
        let (canonical, _, _) = whisper_ggml_spec(model);
        if self.toolbox().path(crate::tools::Tool::WhisperCli).is_err() {
            return Err(anyhow!(tr!("没有找到 {name}，请在设置里指定路径或重新安装 sdown", name = "whisper-cli")));
        }
        let mut eta = Eta::new();
        let path = self
            .download_whisper_model(canonical, |done, total| {
                let pct = if total > 0.0 { (done / total).clamp(0.0, 0.99) } else { 0.0 };
                let left = eta.push(done, total);
                on(pct, format!("正在下载语音模型 {} / {}", mb(done), mb(total)), left);
            })
            .await?;
        self.patch_settings(&serde_json::json!({"whisperModel": canonical}))?;
        on(1.0, tr!("语音转文字可以用了"), Some(0));
        Ok(path)
    }

    /// 下载或切换识别模型
    pub async fn fetch_whisper_model(&self, model: &str, on: impl Fn(f64, String, Option<u64>)) -> Result<()> {
        let (canonical, _, _) = whisper_ggml_spec(model);
        let mut eta = Eta::new();
        self.download_whisper_model(canonical, |done, total| {
            let pct = if total > 0.0 { (done / total).clamp(0.0, 0.99) } else { 0.0 };
            let left = eta.push(done, total);
            on(pct, format!("正在下载语音模型 {} / {}", mb(done), mb(total)), left);
        })
        .await?;
        self.patch_settings(&serde_json::json!({"whisperModel": canonical}))?;
        on(1.0, tr!("识别模型下载好了"), Some(0));
        Ok(())
    }

    /// 纯 Rust 下载指定模型到 `<data>/models/<filename>`（已存在则直接返回现有路径）。
    pub async fn download_whisper_model(&self, model: &str, mut on: impl FnMut(f64, f64)) -> Result<PathBuf> {
        if let Some(existing) = self.resolve_whisper_model(model) {
            let (_, _, approx) = whisper_ggml_spec(model);
            let sz = std::fs::metadata(&existing).map(|m| m.len()).unwrap_or(approx) as f64;
            on(sz, sz);
            return Ok(existing);
        }
        let (_, filename, approx) = whisper_ggml_spec(model);
        let dst = self.paths.data.join("models").join(filename);
        let urls = vec![
            format!("https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/{filename}"),
            format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/{filename}"),
        ];
        stream_model_with_fallback(&self.http(), &urls, &dst, approx, MIN_GGML_BYTES, on).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn specs_and_sizes() {
        assert_eq!(whisper_ggml_spec("base"), ("base", "ggml-base-q5_1.bin", 59_700_000));
        assert_eq!(whisper_ggml_spec("small"), ("small", "ggml-small-q5_1.bin", 190_000_000));
        assert_eq!(whisper_ggml_spec("medium"), ("medium", "ggml-medium-q5_0.bin", 539_000_000));
        assert_eq!(whisper_ggml_spec("large-v3"), ("large-v3", "ggml-large-v3-turbo-q5_0.bin", 574_000_000));
        assert_eq!(whisper_ggml_spec("large-v3-turbo"), ("large-v3", "ggml-large-v3-turbo-q5_0.bin", 574_000_000));
        assert_eq!(mb(190e6), "190 MB");
        assert_eq!(mb(1.53e9), "1.5 GB");
    }

    #[tokio::test]
    async fn mirror_fallback_and_atomic_rename() {
        use axum::{http::StatusCode, routing::get, Router};
        let payload = vec![b'G'; 64 * 1024];
        let payload_clone = payload.clone();
        let app = Router::new()
            .route("/bad", get(|| async { (StatusCode::BAD_GATEWAY, "mirror down") }))
            .route("/good", get(move || {
                let b = payload_clone.clone();
                async move { (StatusCode::OK, b) }
            }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let dst = dir.path().join("models/ggml-base-q5_1.bin");
        let urls = vec![
            format!("http://127.0.0.1:{port}/bad"),
            format!("http://127.0.0.1:{port}/good"),
        ];
        let mut progresses = Vec::new();
        let out = stream_model_with_fallback(&reqwest::Client::new(), &urls, &dst, 65536, 1024, |d, t| {
            progresses.push((d, t));
        })
        .await
        .unwrap();
        assert_eq!(out, dst);
        assert!(dst.is_file());
        assert!(!dst.with_extension("bin.part").exists());
        assert_eq!(std::fs::metadata(&dst).unwrap().len(), payload.len() as u64);
        assert!(!progresses.is_empty());
    }
}
