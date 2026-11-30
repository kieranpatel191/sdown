//! 高性能纯 Rust 直链下载引擎（支持 1–16 线程 HTTP Range 分片并发 + 断点续传 + 全局限速 + 自动回退单连接）。
//!
//! 兼容队列原有的 `<文件>.aria2` 标记协议：
//! - 文件旁有标记 = 未下完，暂停/崩溃后可按分片精确断点续传；
//! - 文件旁无标记 = 已存在的成品文件，由上层 `aria2::download` 换名；
//! - 取消/失败时 `queue.rs` 的 `cleanup_partial` 连同 `.aria2` 标记一并清理。

use super::{Ctx, Output, SpeedMeter};
use crate::util::mb;
use anyhow::Result;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

/// 网络断了最多重试次数（与 aria2 `--max-tries=5` 一致）
const TRIES: u32 = 5;
const RETRY_WAIT: Duration = Duration::from_secs(2);
/// 进度汇报节拍
const TICK: Duration = Duration::from_millis(250);
/// 启用多线程分片的最小文件阈值（2 MB 以上才拆片，小文件单连接更快）
const MIN_SPLIT_SIZE: u64 = 2 * 1024 * 1024;
/// 单个分片的最小字节数（1 MB）
const MIN_CHUNK_SIZE: u64 = 1024 * 1024;

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct ChunkState {
    pub start: u64,
    pub end: u64, // inclusive
    pub done: u64,
}

impl ChunkState {
    fn len(&self) -> u64 {
        self.end.saturating_sub(self.start) + 1
    }
    fn remaining(&self) -> u64 {
        self.len().saturating_sub(self.done)
    }
}

/// 标记文件里保存的断点续传信息
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
struct Mark {
    url: String,
    size: Option<u64>,
    etag: Option<String>,
    modified: Option<String>,
    #[serde(default)]
    chunks: Vec<ChunkState>,
}

fn mark_path(target: &Path) -> PathBuf {
    PathBuf::from(format!("{}.aria2", target.display()))
}

/// `Content-Range: bytes 100-199/1000` 里的总大小（`*` 表示未知）
fn total_of(content_range: &str) -> Option<u64> {
    content_range.rsplit('/').next().and_then(|s| s.trim().parse().ok())
}

fn io_err(e: std::io::Error) -> anyhow::Error {
    match crate::errors::from_io(&e) {
        Some(f) => f.into(),
        None => e.into(),
    }
}

async fn save_mark(p: &Path, m: &Mark) -> Result<()> {
    let bytes = serde_json::to_vec(m)?;
    tokio::fs::write(p, bytes).await.map_err(io_err)
}

/// 将 `total` 字节均分为适合并发下载的分片列表
pub(crate) fn plan_chunks(total: u64, threads: u32) -> Vec<ChunkState> {
    let max_by_size = (total / MIN_CHUNK_SIZE).max(1) as u32;
    let n = threads.clamp(1, 16).min(max_by_size).max(1) as u64;
    if n <= 1 || total == 0 {
        return vec![ChunkState { start: 0, end: total.saturating_sub(1), done: 0 }];
    }
    let base = total / n;
    let rem = total % n;
    let mut out = Vec::with_capacity(n as usize);
    let mut off = 0u64;
    for i in 0..n {
        let len = base + if i < rem { 1 } else { 0 };
        let end = off + len - 1;
        out.push(ChunkState { start: off, end, done: 0 });
        off = end + 1;
    }
    out
}

/// 跨协程共享的令牌桶限速器（`limit_kbps == 0` 表示不限速）
pub(crate) struct RateLimiter {
    bytes_per_sec: u64,
    state: Mutex<(Instant, f64)>,
}

impl RateLimiter {
    pub fn new(limit_kbps: u32) -> Option<Arc<Self>> {
        if limit_kbps == 0 {
            return None;
        }
        let bps = (limit_kbps as u64) * 1024;
        Some(Arc::new(Self {
            bytes_per_sec: bps,
            state: Mutex::new((Instant::now(), bps as f64)),
        }))
    }

    pub async fn acquire(&self, n: usize) {
        let need = n as f64;
        loop {
            let wait = {
                let mut g = self.state.lock().await;
                let now = Instant::now();
                let dt = now.duration_since(g.0).as_secs_f64();
                g.0 = now;
                let cap = (self.bytes_per_sec as f64).max(need);
                g.1 = (g.1 + dt * self.bytes_per_sec as f64).min(cap);
                if g.1 >= need {
                    g.1 -= need;
                    None
                } else {
                    let deficit = need - g.1;
                    g.1 = 0.0;
                    Some(Duration::from_secs_f64((deficit / self.bytes_per_sec as f64).min(1.0)))
                }
            };
            match wait {
                None => return,
                Some(d) => tokio::time::sleep(d).await,
            }
        }
    }
}

/// 原子定点写文件（Unix 使用 `pwrite`/`write_all_at` 无锁并发写；非 Unix 互斥 seek 写）
fn write_at_offset(file: &std::fs::File, offset: u64, data: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.write_all_at(data, offset)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        let mut pos = 0usize;
        while pos < data.len() {
            let n = file.seek_write(&data[pos..], offset + pos as u64)?;
            if n == 0 {
                return Err(std::io::Error::new(std::io::ErrorKind::WriteZero, "short write"));
            }
            pos += n;
        }
        Ok(())
    }
}

/// 探测是否支持 Range 并发下载
struct ProbeMeta {
    size: Option<u64>,
    accept_ranges: bool,
    etag: Option<String>,
    modified: Option<String>,
}

async fn probe_range(ctx: &Ctx, url: &str) -> Option<ProbeMeta> {
    let req = ctx.h.snapshot().req;
    let jar = ctx.auth.jar();
    let mut r = ctx.http.head(url);
    for (k, v) in &req.headers {
        r = r.header(k, v);
    }
    r = jar.apply(r, url, &req.headers);
    let resp = r.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let hv = |k: reqwest::header::HeaderName| resp.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let size = resp.content_length().filter(|n| *n > 0);
    let accept_ranges = hv(reqwest::header::ACCEPT_RANGES).is_some_and(|v| v.eq_ignore_ascii_case("bytes"));
    let etag = hv(reqwest::header::ETAG).filter(|e| !e.starts_with("W/"));
    let modified = hv(reqwest::header::LAST_MODIFIED);
    Some(ProbeMeta { size, accept_ranges, etag, modified })
}

/// 下载 `url` 到 `target`：大文件支持 Range 时自动开启多线程分片，否则无缝回退单连接续传。
pub async fn run(ctx: &Ctx, url: &str, target: &Path) -> Result<Output> {
    if ctx.live() {
        anyhow::bail!("{}", crate::tr!("直链引擎暂不支持录制无长度电台直播"));
    }
    let req = ctx.h.snapshot().req;
    let threads = req.threads.unwrap_or(ctx.settings.threads).clamp(1, 16);
    let limiter = RateLimiter::new(ctx.settings.speed_limit_kbps);
    let mark_p = mark_path(target);

    // 检查是否存在兼容的分片续传标记
    let old: Option<Mark> = match tokio::fs::read(&mark_p).await {
        Ok(b) if target.exists() => serde_json::from_slice(&b).ok().filter(|m: &Mark| m.url == url),
        _ => None,
    };

    // 尝试多线程 Range 并发下载
    if threads > 1 {
        let can_resume_multi = old.as_ref().is_some_and(|m| m.size.is_some_and(|s| s >= MIN_SPLIT_SIZE) && m.chunks.len() > 1);
        let multi_plan = if can_resume_multi {
            old.clone()
        } else if old.is_none() {
            match probe_range(ctx, url).await {
                Some(p) if p.accept_ranges && p.size.is_some_and(|s| s >= MIN_SPLIT_SIZE) => {
                    let total = p.size.unwrap();
                    let chunks = plan_chunks(total, threads);
                    if chunks.len() > 1 {
                        Some(Mark {
                            url: url.to_string(),
                            size: Some(total),
                            etag: p.etag,
                            modified: p.modified,
                            chunks,
                        })
                    } else {
                        None
                    }
                }
                _ => None,
            }
        } else {
            None
        };

        if let Some(mark) = multi_plan {
            match run_multi(ctx, url, target, &mark_p, mark, limiter.clone()).await {
                Ok(out) => return Ok(out),
                Err(MultiFallback::Refused(reason)) => {
                    ctx.h.update(|j| j.warn(crate::tr!("服务器不支持多线程分片（{reason}），自动切换为单连接下载", reason = reason)));
                    let _ = tokio::fs::remove_file(&mark_p).await;
                    let _ = tokio::fs::remove_file(target).await;
                }
                Err(MultiFallback::Fatal(e)) => return Err(e),
            }
        }
    }

    run_single(ctx, url, target, &mark_p, old, limiter).await
}

enum MultiFallback {
    Refused(String),
    Fatal(anyhow::Error),
}

/// 多线程 Range 分片并发下载器
async fn run_multi(
    ctx: &Ctx,
    url: &str,
    target: &Path,
    mark_p: &Path,
    mark: Mark,
    limiter: Option<Arc<RateLimiter>>,
) -> std::result::Result<Output, MultiFallback> {
    let total = mark.size.unwrap_or(0);
    let n_chunks = mark.chunks.len();
    let initial_done: u64 = mark.chunks.iter().map(|c| c.done).sum();

    // 预分配文件大小（保留已下载数据）
    let std_file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(target)
        .map_err(|e| MultiFallback::Fatal(io_err(e)))?;
    if std_file.metadata().map(|m| m.len()).unwrap_or(0) != total {
        std_file.set_len(total).map_err(|e| MultiFallback::Fatal(io_err(e)))?;
    }
    let shared_file = Arc::new(std_file);
    save_mark(mark_p, &mark).await.map_err(MultiFallback::Fatal)?;

    ctx.h.update(|j| {
        j.size = mb(total as f64);
        j.got = mb(initial_done as f64);
        j.log(crate::tr!("多线程加速下载（{n} 路并发分片）", n = n_chunks));
    });

    let mark_shared = Arc::new(Mutex::new(mark));
    let total_got = Arc::new(AtomicU64::new(initial_done));
    let abort_fallback = Arc::new(AtomicBool::new(false));
    let fallback_reason = Arc::new(Mutex::new(None::<String>));

    // 进度与定期落盘标记的后台汇报器
    let progress_done = Arc::new(AtomicBool::new(false));
    let prog_handle = {
        let h = ctx.h.clone();
        let total_got = total_got.clone();
        let progress_done = progress_done.clone();
        let mark_shared = mark_shared.clone();
        let mark_p = mark_p.to_path_buf();
        tokio::spawn(async move {
            let mut meter = SpeedMeter::default();
            let mut tick_count = 0u32;
            while !progress_done.load(Ordering::Relaxed) {
                tokio::time::sleep(TICK).await;
                let g = total_got.load(Ordering::Relaxed);
                let sp = meter.push(g as f64);
                h.update(|j| {
                    j.got = mb(g as f64);
                    j.speed = mb(sp);
                });
                tick_count += 1;
                if tick_count % 8 == 0 {
                    let snap = mark_shared.lock().await.clone();
                    let _ = save_mark(&mark_p, &snap).await;
                }
            }
        })
    };

    let req = ctx.h.snapshot().req;
    let jar = ctx.auth.jar();
    let if_range = {
        let m = mark_shared.lock().await;
        m.etag.clone().or_else(|| m.modified.clone())
    };

    let mut handles = Vec::with_capacity(n_chunks);
    for idx in 0..n_chunks {
        let http = ctx.http.clone();
        let url = url.to_string();
        let headers = req.headers.clone();
        let jar = jar.clone();
        let file = shared_file.clone();
        let mark_shared = mark_shared.clone();
        let total_got = total_got.clone();
        let limiter = limiter.clone();
        let abort_fallback = abort_fallback.clone();
        let fallback_reason = fallback_reason.clone();
        let if_range = if_range.clone();

        handles.push(tokio::spawn(async move {
            let mut fails = 0u32;
            loop {
                if abort_fallback.load(Ordering::Relaxed) {
                    return Ok::<(), anyhow::Error>(());
                }
                let (cur_start, end) = {
                    let m = mark_shared.lock().await;
                    let c = &m.chunks[idx];
                    if c.remaining() == 0 {
                        return Ok(());
                    }
                    (c.start + c.done, c.end)
                };
                let mut r = http.get(&url);
                for (k, v) in &headers {
                    r = r.header(k, v);
                }
                r = jar.apply(r, &url, &headers);
                r = r.header(reqwest::header::RANGE, format!("bytes={cur_start}-{end}"));
                if let Some(ref ir) = if_range {
                    r = r.header(reqwest::header::IF_RANGE, ir);
                }

                let resp = match r.send().await {
                    Ok(r) => r,
                    Err(e) => {
                        let f = crate::errors::from_reqwest(&e, &url);
                        fails += 1;
                        if !matches!(f.code, crate::errors::ErrorCode::Network) || fails > TRIES {
                            return Err(f.into());
                        }
                        tokio::time::sleep(RETRY_WAIT).await;
                        continue;
                    }
                };
                let status = resp.status().as_u16();
                if status == 200 || status == 403 || status == 429 || status == 503 {
                    // 服务器不支持 Range 或拒绝多连接并发 -> 优雅回退单连接
                    abort_fallback.store(true, Ordering::SeqCst);
                    *fallback_reason.lock().await = Some(format!("HTTP {status}"));
                    return Ok(());
                }
                if status != 206 {
                    return Err(crate::errors::http_status(status, &url).into());
                }

                let mut stream = resp.bytes_stream();
                let mut offset = cur_start;
                let max_bytes = end - cur_start + 1;
                let mut written = 0u64;
                let mut broke: Option<reqwest::Error> = None;

                while let Some(item) = stream.next().await {
                    if abort_fallback.load(Ordering::Relaxed) {
                        return Ok(());
                    }
                    match item {
                        Ok(chunk) => {
                            let remain = (max_bytes - written) as usize;
                            if remain == 0 {
                                break;
                            }
                            let slice = if chunk.len() > remain { &chunk[..remain] } else { &chunk[..] };
                            if let Some(ref lim) = limiter {
                                lim.acquire(slice.len()).await;
                            }
                            let f2 = file.clone();
                            let buf = slice.to_vec();
                            let write_off = offset;
                            tokio::task::spawn_blocking(move || write_at_offset(&f2, write_off, &buf))
                                .await
                                .map_err(|e| anyhow::anyhow!("{e}"))?
                                .map_err(io_err)?;
                            let n = slice.len() as u64;
                            offset += n;
                            written += n;
                            total_got.fetch_add(n, Ordering::Relaxed);
                            {
                                let mut m = mark_shared.lock().await;
                                m.chunks[idx].done += n;
                            }
                        }
                        Err(e) => {
                            broke = Some(e);
                            break;
                        }
                    }
                }

                if broke.is_none() && written >= max_bytes {
                    return Ok(());
                }
                if written > 0 {
                    fails = 0;
                }
                fails += 1;
                if fails > TRIES {
                    return Err(match broke {
                        Some(e) => crate::errors::from_reqwest(&e, &url).into(),
                        None => anyhow::anyhow!("{}", crate::tr!("分片未接收完整")),
                    });
                }
                tokio::time::sleep(RETRY_WAIT).await;
            }
        }));
    }

    let mut first_err: Option<anyhow::Error> = None;
    for handle in handles {
        match handle.await {
            Ok(Ok(())) => {}
            Ok(Err(e)) if first_err.is_none() => first_err = Some(e),
            Err(e) if first_err.is_none() => first_err = Some(anyhow::anyhow!("{e}")),
            _ => {}
        }
    }

    progress_done.store(true, Ordering::Relaxed);
    let _ = prog_handle.await;

    if abort_fallback.load(Ordering::Relaxed) {
        let reason = fallback_reason.lock().await.clone().unwrap_or_else(|| "不支持并发 Range".into());
        return Err(MultiFallback::Refused(reason));
    }
    if let Some(e) = first_err {
        let snap = mark_shared.lock().await.clone();
        let _ = save_mark(mark_p, &snap).await;
        return Err(MultiFallback::Fatal(e));
    }

    let _ = shared_file.sync_all();
    drop(shared_file);

    ctx.h.update(|j| {
        j.got = mb(total as f64);
        j.size = mb(total as f64);
        j.speed = 0.0;
    });
    let _ = tokio::fs::remove_file(mark_p).await;
    Ok(Output { path: target.to_path_buf(), format_done: false })
}

/// 单连接 Range 续传下载器（小文件 / 不支持并行 Range 的服务器回退）
async fn run_single(
    ctx: &Ctx,
    url: &str,
    target: &Path,
    mark_p: &Path,
    old: Option<Mark>,
    limiter: Option<Arc<RateLimiter>>,
) -> Result<Output> {
    let req = ctx.h.snapshot().req;
    let jar = ctx.auth.jar();
    let mut mark = match old.filter(|m| m.chunks.len() <= 1) {
        Some(m) => m,
        None => {
            let m = Mark { url: url.to_string(), ..Default::default() };
            save_mark(mark_p, &m).await?;
            tokio::fs::File::create(target).await.map_err(io_err)?;
            m
        }
    };
    let mut meter = SpeedMeter::default();
    let mut fails = 0u32;
    loop {
        let have = tokio::fs::metadata(target).await.map(|m| m.len()).unwrap_or(0);
        if mark.size.is_some_and(|t| t > 0 && have == t) {
            break;
        }
        let mut r = ctx.http.get(url);
        for (k, v) in &req.headers {
            r = r.header(k, v);
        }
        r = jar.apply(r, url, &req.headers);
        if have > 0 {
            r = r.header(reqwest::header::RANGE, format!("bytes={have}-"));
            if let Some(v) = mark.etag.as_ref().or(mark.modified.as_ref()) {
                r = r.header(reqwest::header::IF_RANGE, v);
            }
        }
        let resp = match r.send().await {
            Ok(r) => r,
            Err(e) => {
                let f = crate::errors::from_reqwest(&e, url);
                fails += 1;
                if !matches!(f.code, crate::errors::ErrorCode::Network) || fails > TRIES {
                    return Err(f.into());
                }
                tokio::time::sleep(RETRY_WAIT).await;
                continue;
            }
        };
        let status = resp.status().as_u16();
        let hv = |k: reqwest::header::HeaderName| resp.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
        if status == 416 && have > 0 {
            let total = hv(reqwest::header::CONTENT_RANGE).as_deref().and_then(total_of);
            if total.is_none_or(|t| t == have) {
                mark.size = Some(have);
                break;
            }
        }
        if !resp.status().is_success() {
            return Err(crate::errors::http_status(status, url).into());
        }
        let resumed = status == 206 && have > 0;
        let (mut file, mut got) = if resumed {
            ctx.h.update(|j| j.log(crate::tr!("从 {size} MB 处接着下", size = crate::i18n::decimal(mb(have as f64), 1))));
            let f = tokio::fs::OpenOptions::new().append(true).open(target).await.map_err(io_err)?;
            if mark.size.is_none() {
                mark.size = hv(reqwest::header::CONTENT_RANGE).as_deref().and_then(total_of);
            }
            (f, have)
        } else {
            mark.size = resp.content_length().filter(|n| *n > 0);
            mark.etag = hv(reqwest::header::ETAG).filter(|e| !e.starts_with("W/"));
            mark.modified = hv(reqwest::header::LAST_MODIFIED);
            mark.chunks.clear();
            save_mark(mark_p, &mark).await?;
            (tokio::fs::File::create(target).await.map_err(io_err)?, 0)
        };
        if let Some(t) = mark.size {
            ctx.h.update(|j| j.size = mb(t as f64));
        }
        let start = got;
        let mut last = Instant::now() - TICK;
        let mut stream = resp.bytes_stream();
        let mut broke: Option<reqwest::Error> = None;
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(b) => {
                    if let Some(ref lim) = limiter {
                        lim.acquire(b.len()).await;
                    }
                    file.write_all(&b).await.map_err(io_err)?;
                    got += b.len() as u64;
                    if last.elapsed() >= TICK {
                        last = Instant::now();
                        let sp = meter.push(got as f64);
                        ctx.h.update(|j| {
                            j.got = mb(got as f64);
                            j.speed = mb(sp);
                        });
                    }
                }
                Err(e) => {
                    broke = Some(e);
                    break;
                }
            }
        }
        file.flush().await.map_err(io_err)?;
        drop(file);
        let short = mark.size.is_some_and(|t| got < t);
        if broke.is_none() && !short {
            mark.size = Some(got);
            break;
        }
        if got > start {
            fails = 0;
        }
        fails += 1;
        if fails > TRIES {
            return Err(match broke {
                Some(e) => crate::errors::from_reqwest(&e, url).into(),
                None => anyhow::anyhow!("{}", crate::tr!("服务器没把文件发完")),
            });
        }
        tokio::time::sleep(RETRY_WAIT).await;
    }
    let total = mark.size.unwrap_or(0) as f64;
    ctx.h.update(|j| {
        j.got = mb(total);
        j.size = mb(total);
        j.speed = 0.0;
    });
    let _ = tokio::fs::remove_file(mark_p).await;
    Ok(Output { path: target.to_path_buf(), format_done: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_range_total() {
        assert_eq!(total_of("bytes 100-199/1000"), Some(1000));
        assert_eq!(total_of("bytes */4096"), Some(4096));
        assert_eq!(total_of("bytes 0-99/*"), None);
        assert_eq!(mark_path(Path::new("/a/b.mp4")), PathBuf::from("/a/b.mp4.aria2"));
    }

    #[test]
    fn chunk_planning_covers_exact_bytes() {
        let chunks = plan_chunks(10 * 1024 * 1024 + 7, 8);
        assert_eq!(chunks.len(), 8);
        assert_eq!(chunks.first().unwrap().start, 0);
        assert_eq!(chunks.last().unwrap().end, 10 * 1024 * 1024 + 6);
        let sum: u64 = chunks.iter().map(|c| c.len()).sum();
        assert_eq!(sum, 10 * 1024 * 1024 + 7);
        for w in chunks.windows(2) {
            assert_eq!(w[0].end + 1, w[1].start);
        }
        // 小文件不会过度分片
        let small = plan_chunks(512 * 1024, 16);
        assert_eq!(small.len(), 1);
    }

    #[tokio::test]
    async fn rate_limiter_paces_traffic() {
        let lim = RateLimiter::new(256).unwrap(); // 256 KB/s
        // 首次有满桶配额立即通过
        let t0 = Instant::now();
        lim.acquire(256 * 1024).await;
        assert!(t0.elapsed() < Duration::from_millis(80));
        // 再次申请 32 KB 需等待 ~125ms
        let t1 = Instant::now();
        lim.acquire(32 * 1024).await;
        assert!(t1.elapsed() >= Duration::from_millis(80));
    }
}
