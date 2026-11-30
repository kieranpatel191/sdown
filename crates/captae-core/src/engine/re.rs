//! `N_m3u8DL-RE` 流媒体下载引擎：原生支持 DASH (`.mpd`)、HLS (`.m3u8`)、Smooth Streaming (`.ism`)、
//! 广告分片过滤、多线程并发分片拉取、实时直播录制与 ffmpeg 无损混流。

use super::{Ctx, Output};
use crate::tools::Tool;
use crate::util::safe_name;
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use regex::Regex;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, BufReader};

static PCT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\d+(?:\.\d+)?)%").unwrap());
static SPEED_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\d+(?:\.\d+)?)\s*(KB|MB|GB|B)/s").unwrap());

fn parse_speed_mb(line: &str) -> Option<f64> {
    let cap = SPEED_RE.captures(line)?;
    let n: f64 = cap.get(1)?.as_str().parse().ok()?;
    let unit = cap.get(2)?.as_str();
    Some(match unit {
        "GB" => n * 1024.0,
        "MB" => n,
        "KB" => n / 1024.0,
        _ => n / (1024.0 * 1024.0),
    })
}

fn parse_pct(line: &str) -> Option<f64> {
    let cap = PCT_RE.captures(line)?;
    cap.get(1)?.as_str().parse::<f64>().ok().map(|v| v.clamp(0.0, 100.0))
}

/// 组装 `N_m3u8DL-RE` 命令行参数（方便单测）
#[allow(clippy::too_many_arguments)]
pub fn build_args(
    url: &str,
    save_dir: &Path,
    tmp_dir: &Path,
    save_name: &str,
    ffmpeg: Option<&Path>,
    threads: u32,
    speed_limit_kbps: u32,
    live: bool,
    headers: &std::collections::BTreeMap<String, String>,
    cookie_header: Option<&str>,
    fmt: &str,
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        url.to_string(),
        "--save-dir".into(),
        save_dir.display().to_string(),
        "--tmp-dir".into(),
        tmp_dir.display().to_string(),
        "--save-name".into(),
        save_name.to_string(),
        "--auto-select".into(),
        "--thread-count".into(),
        threads.clamp(1, 32).to_string(),
        "--download-retry-count".into(),
        "5".into(),
        "--no-ansi-color".into(),
        "--del-after-done".into(),
    ];
    if let Some(ff) = ffmpeg {
        args.extend(["--ffmpeg-binary-path".into(), ff.display().to_string()]);
    }
    let mux_fmt = match fmt.to_ascii_uppercase().as_str() {
        "MKV" => "mkv",
        _ => "mp4",
    };
    args.extend(["--mux-after-done".into(), format!("format={mux_fmt}:muxer=ffmpeg")]);
    if speed_limit_kbps > 0 {
        args.extend(["--max-speed".into(), format!("{speed_limit_kbps}K")]);
    }
    if live {
        args.extend(["--live-real-time-merge".into(), "--live-pipe-mux".into()]);
    }
    let mut has_cookie = false;
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("cookie") {
            has_cookie = true;
        }
        args.extend(["-H".into(), format!("{k}: {v}")]);
    }
    if !has_cookie {
        if let Some(ck) = cookie_header.filter(|s| !s.trim().is_empty()) {
            args.extend(["-H".into(), format!("Cookie: {ck}")]);
        }
    }
    args
}

/// 寻找输出目录中 `N_m3u8DL-RE` 刚刚写出的成品文件
fn find_output(save_dir: &Path, save_name: &str, preferred_ext: &str) -> Option<PathBuf> {
    let direct = save_dir.join(format!("{save_name}.{preferred_ext}"));
    if direct.is_file() {
        return Some(direct);
    }
    for ext in ["mp4", "mkv", "ts", "m4a", "webm"] {
        let p = save_dir.join(format!("{save_name}.{ext}"));
        if p.is_file() {
            return Some(p);
        }
    }
    std::fs::read_dir(save_dir)
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with(save_name))
        })
        .max_by_key(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0))
}

pub async fn download(ctx: &Ctx, url: &str, out_dir: &Path, title: &str) -> Result<Output> {
    let snap = ctx.h.snapshot();
    let req = snap.req;
    let live = snap.live;
    let ffmpeg = ctx.tools.path(Tool::Ffmpeg).ok();
    let threads = req.threads.unwrap_or(ctx.settings.threads).clamp(2, 16);
    let base_name = safe_name(if title.trim().is_empty() { "stream" } else { title });
    let unique = crate::util::unique_path(out_dir.join(format!("{base_name}.mp4")));
    let save_name = unique
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or(base_name);
    let tmp_dir = out_dir.join(".sdown-re-tmp").join(&save_name);
    tokio::fs::create_dir_all(&tmp_dir).await?;

    let cookie_header = ctx.auth.jar().header_for(url);
    let fmt = req.format.as_deref().unwrap_or("MP4");
    let args = build_args(
        url,
        out_dir,
        &tmp_dir,
        &save_name,
        ffmpeg.as_deref(),
        threads,
        ctx.settings.speed_limit_kbps,
        live,
        &req.headers,
        cookie_header.as_deref(),
        fmt,
    );

    ctx.h.update(|j| {
        j.log(crate::tr!("使用 N_m3u8DL-RE 引擎拉取流媒体（{n} 线程）", n = threads));
    });

    let mut cmd = ctx.tools.command(Tool::Re)?;
    cmd.args(&args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut child = crate::tools::spawn(&mut cmd).map_err(|e| crate::tools::spawn_failure("N_m3u8DL-RE", &e))?;
    let pid = child.id();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();

    let err_task = tokio::spawn(async move {
        let mut buf = String::new();
        let mut r = BufReader::new(stderr).lines();
        while let Ok(Some(l)) = r.next_line().await {
            buf.push_str(&l);
            buf.push('\n');
        }
        buf
    });

    let mut lines = BufReader::new(stdout).lines();
    let mut last_out = String::new();
    loop {
        let next = if live {
            tokio::select! {
                l = lines.next_line() => l?,
                _ = ctx.finish.cancelled() => {
                    ctx.note_stopping();
                    if let Some(p) = pid {
                        crate::tools::interrupt(p);
                    }
                    None
                }
            }
        } else {
            lines.next_line().await?
        };
        let Some(l) = next else { break };
        last_out = l.clone();
        if l.contains("Muxing") || l.contains("混流") || l.contains("Binary merging") {
            ctx.h.update(|j| {
                j.phase = crate::model::Phase::Merge;
                j.merge = 60.0;
                j.speed = 0.0;
            });
            continue;
        }
        if let Some(pct) = parse_pct(&l) {
            let sp = parse_speed_mb(&l);
            ctx.h.update(|j| {
                if j.size <= 0.0 {
                    j.size = 100.0;
                }
                j.got = j.size * (pct / 100.0);
                if let Some(s) = sp {
                    j.speed = s;
                }
            });
        }
    }

    let status = child.wait().await?;
    let err_text = err_task.await.unwrap_or_default();
    let _ = tokio::fs::remove_dir_all(&tmp_dir).await;

    let preferred_ext = if fmt.eq_ignore_ascii_case("MKV") { "mkv" } else { "mp4" };
    if let Some(path) = find_output(out_dir, &save_name, preferred_ext) {
        let sz = tokio::fs::metadata(&path).await.map(|m| crate::util::mb(m.len() as f64)).unwrap_or(0.0);
        ctx.h.update(|j| {
            j.size = sz;
            j.got = sz;
            j.speed = 0.0;
            j.merge = 100.0;
        });
        return Ok(Output { path, format_done: true });
    }
    if !status.success() {
        return Err(anyhow!("N_m3u8DL-RE 失败：{} {}", err_text.trim(), last_out.trim()));
    }
    Err(anyhow!("N_m3u8DL-RE 运行结束但未找到输出文件"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn re_args_include_dash_mux_and_limit() {
        let mut h = BTreeMap::new();
        h.insert("Referer".into(), "https://example.com".into());
        let args = build_args(
            "https://cdn.example.com/live/manifest.mpd",
            Path::new("/tmp/out"),
            Path::new("/tmp/tmp"),
            "demo",
            Some(Path::new("/usr/bin/ffmpeg")),
            8,
            2048,
            false,
            &h,
            Some("sid=abc"),
            "MP4",
        );
        assert!(args.contains(&"--auto-select".to_string()));
        assert!(args.contains(&"2048K".to_string()));
        assert!(args.iter().any(|a| a.contains("format=mp4")));
        assert!(args.iter().any(|a| a == "Referer: https://example.com"));
        assert!(args.iter().any(|a| a == "Cookie: sid=abc"));
    }

    #[test]
    fn parse_re_progress_line() {
        let line = "Vid 1920x1080 | 64.50% | 12.40MB/s | 00:00:12";
        assert_eq!(parse_pct(line), Some(64.5));
        assert!((parse_speed_mb(line).unwrap() - 12.4).abs() < 0.01);
    }
}
