//! `BBDown` 哔哩哔哩高规格下载引擎：支持 8K、HDR、杜比视界/全景声、Hi-Res 音频、番剧/课程、ASS 弹幕。
//!
//! 仅在用户启用 B 站高规格模式且检测到 `BBDown` 二进制时介入；若遇到不支持的子路径会自动回退到 `yt-dlp`。

use super::{Ctx, Output};
use crate::tools::Tool;
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, BufReader};

static PCT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\d+(?:\.\d+)?)%").unwrap());

pub fn is_bilibili_url(url: &str) -> bool {
    let Ok(u) = url::Url::parse(url.trim()) else { return false };
    let host = u.host_str().unwrap_or("").trim_start_matches("www.").to_ascii_lowercase();
    host == "bilibili.com"
        || host.ends_with(".bilibili.com")
        || host == "b23.tv"
}

pub fn build_args(
    url: &str,
    work_dir: &Path,
    ffmpeg: Option<&Path>,
    cookie_header: Option<&str>,
    audio_only: bool,
    download_danmaku: bool,
) -> Vec<String> {
    let mut args = vec![
        url.to_string(),
        "--work-dir".into(),
        work_dir.display().to_string(),
        "-mt".into(),
        "--skip-ai".into(),
    ];
    if let Some(ff) = ffmpeg {
        args.extend(["--ffmpeg-path".into(), ff.display().to_string()]);
    }
    if let Some(ck) = cookie_header.filter(|s| !s.trim().is_empty()) {
        args.extend(["-c".into(), ck.to_string()]);
    }
    if audio_only {
        args.push("--audio-only".into());
    }
    if download_danmaku {
        args.push("-dd".into());
    }
    args
}

fn snapshot_media_files(dir: &Path) -> HashSet<PathBuf> {
    std::fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect()
}

pub async fn download(ctx: &Ctx, url: &str, out_dir: &Path) -> Result<Output> {
    let req = ctx.h.snapshot().req;
    let ffmpeg = ctx.tools.path(Tool::Ffmpeg).ok();
    let cookie_header = ctx.auth.jar().header_for(url);
    let download_danmaku = req.embed_subs.unwrap_or(ctx.settings.embed_subs);

    let before = snapshot_media_files(out_dir);
    let args = build_args(url, out_dir, ffmpeg.as_deref(), cookie_header.as_deref(), req.audio_only, download_danmaku);

    ctx.h.update(|j| {
        j.log(crate::tr!("使用 BBDown 高规格引擎下载哔哩哔哩（支持 8K / 杜比 / 弹幕）"));
    });

    let mut cmd = ctx.tools.command(Tool::Bbdown)?;
    cmd.args(&args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut child = crate::tools::spawn(&mut cmd).map_err(|e| crate::tools::spawn_failure("BBDown", &e))?;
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
    let mut last_line = String::new();
    while let Ok(Some(l)) = lines.next_line().await {
        if !l.trim().is_empty() {
            last_line = l.clone();
        }
        if l.contains("混流") || l.contains("Mux") {
            ctx.h.update(|j| {
                j.phase = crate::model::Phase::Merge;
                j.merge = 65.0;
                j.speed = 0.0;
            });
            continue;
        }
        if let Some(cap) = PCT_RE.captures(&l) {
            if let Ok(pct) = cap[1].parse::<f64>() {
                let pct = pct.clamp(0.0, 100.0);
                ctx.h.update(|j| {
                    if j.size <= 0.0 {
                        j.size = 100.0;
                    }
                    j.got = j.size * (pct / 100.0);
                });
            }
        }
    }

    let status = child.wait().await?;
    let err_text = err_task.await.unwrap_or_default();

    let after = snapshot_media_files(out_dir);
    let mut created: Vec<PathBuf> = after
        .difference(&before)
        .filter(|p| {
            let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
            matches!(crate::detect::media_kind_of_ext(ext), "video" | "audio")
        })
        .cloned()
        .collect();
    created.sort_by_key(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0));

    if let Some(path) = created.pop() {
        let sz = tokio::fs::metadata(&path).await.map(|m| crate::util::mb(m.len() as f64)).unwrap_or(0.0);
        ctx.h.update(|j| {
            j.size = sz;
            j.got = sz;
            j.speed = 0.0;
            j.merge = 100.0;
            if j.untitled {
                if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                    j.title = stem.to_string();
                    j.untitled = false;
                }
            }
        });
        return Ok(Output { path, format_done: true });
    }
    if !status.success() {
        return Err(anyhow!("BBDown 退出异常：{} {}", err_text.trim(), last_line.trim()));
    }
    Err(anyhow!("BBDown 完成但未发现媒体输出文件"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bilibili_matching() {
        assert!(is_bilibili_url("https://www.bilibili.com/video/BV1xx411c7mD"));
        assert!(is_bilibili_url("https://b23.tv/abc123"));
        assert!(!is_bilibili_url("https://www.youtube.com/watch?v=abc"));
    }

    #[test]
    fn bbdown_args_check() {
        let args = build_args("https://www.bilibili.com/video/BV1xx", Path::new("/tmp"), Some(Path::new("/bin/ffmpeg")), Some("SESSDATA=1"), false, true);
        assert!(args.contains(&"-mt".to_string()));
        assert!(args.contains(&"-dd".to_string()));
        assert!(args.contains(&"SESSDATA=1".to_string()));
    }
}
