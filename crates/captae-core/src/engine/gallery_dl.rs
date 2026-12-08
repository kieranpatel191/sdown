//! `gallery-dl` 400+ 图集 / 插画 / 漫画 / 社媒下载引擎（随包内置纯 Python zipapp + 支持隔离环境升级）。
//!
//! 覆盖 Pixiv（含 Ugoira 动图自动转 MP4）、ArtStation、DeviantArt、Patreon、Fanbox、Behance、
//! Dribbble、站酷、花瓣、LOFTER、Pinterest、Flickr、500px、Imgur、Tumblr、Danbooru、Gelbooru、
//! 微博原图、Reddit 图集、Twitter/X `/media`、Instagram 图集等。

use super::{Ctx, Output};
use crate::config::Paths;
use crate::tools::{Tool, Toolbox};
use anyhow::{anyhow, Context, Result};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, BufReader};

const GALLERY_HOSTS: &[&str] = &[
    "pixiv.net",
    "patreon.com",
    "fanbox.cc",
    "deviantart.com",
    "artstation.com",
    "danbooru.donmai.us",
    "gelbooru.com",
    "yande.re",
    "konachan.com",
    "safebooru.org",
    "zerochan.net",
    "behance.net",
    "dribbble.com",
    "zcool.com.cn",
    "flickr.com",
    "tumblr.com",
    "imgur.com",
    "pinterest.com",
    "pin.it",
    "lofter.com",
    "huaban.com",
    "500px.com",
    "unsplash.com",
    "pexels.com",
    "skeb.jp",
    "booth.pm",
    "newgrounds.com",
    "cara.app",
    "mangadex.org",
    "webtoons.com",
    "weibo.com",
    "weibo.cn",
];

/// 判断链接是否属于 `gallery-dl` 擅长的图集/插画/相册/创作者媒体页
pub fn is_gallery_site(url: &str) -> bool {
    let Ok(u) = url::Url::parse(url.trim()) else { return false };
    let host = u.host_str().unwrap_or("").trim_start_matches("www.").to_ascii_lowercase();
    let path = u.path().to_ascii_lowercase();
    if GALLERY_HOSTS.iter().any(|h| host == *h || host.ends_with(&format!(".{h}"))) {
        return true;
    }
    // Reddit 多图图集、X/Twitter 博主媒体页、Instagram 帖子图集
    if (host == "reddit.com" || host.ends_with(".reddit.com")) && path.contains("/gallery/") {
        return true;
    }
    if (host == "x.com" || host == "twitter.com") && path.ends_with("/media") {
        return true;
    }
    false
}

/// 隔离管理的 `gallery-dl` 升级版路径（`<data>/engines/gallery-dl/bin/gallery-dl`）
pub fn managed_bin(data_dir: &Path) -> PathBuf {
    let dir = data_dir.join("engines").join("gallery-dl");
    #[cfg(windows)]
    {
        dir.join("Scripts").join("gallery-dl.exe")
    }
    #[cfg(not(windows))]
    {
        dir.join("bin").join("gallery-dl")
    }
}

/// 随包内置的候选路径（Windows 优先独立 `gallery-dl.exe`，macOS/Linux 优先纯 Python `gallery-dl.pyz`）
pub fn bundled_candidates(sidecar_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if cfg!(windows) {
        out.push(sidecar_dir.join("gallery-dl.exe"));
        out.push(sidecar_dir.join("gallery-dl").join("gallery-dl.exe"));
    }
    out.push(sidecar_dir.join("gallery-dl").join("gallery-dl.pyz"));
    if let Some(parent) = sidecar_dir.parent() {
        out.push(parent.join("Resources").join("gallery-dl").join("gallery-dl.pyz"));
        out.push(parent.join("gallery-dl").join("gallery-dl.pyz"));
    }
    out
}

/// 一键在隔离虚拟环境 `<data>/engines/gallery-dl` 中安装或升级到最新版 `gallery-dl`（不污染全局 Python）
pub async fn install_managed(paths: &Paths, tools: &Toolbox) -> Result<String> {
    let py = tools.path(Tool::Python).context("未找到系统 python3，无法创建 gallery-dl 隔离环境")?;
    let venv = paths.engines().join("gallery-dl");
    tokio::fs::create_dir_all(paths.engines()).await?;
    let bin = managed_bin(&paths.data);
    if !bin.is_file() {
        let mut c = tokio::process::Command::new(&py);
        c.args(["-m", "venv"]).arg(&venv);
        let out = crate::tools::output(&mut c).await?;
        if !out.status.success() {
            return Err(anyhow!("创建 gallery-dl 虚拟环境失败：{}", String::from_utf8_lossy(&out.stderr)));
        }
    }
    let pip = if cfg!(windows) { venv.join("Scripts").join("pip.exe") } else { venv.join("bin").join("pip") };
    let mut c = tokio::process::Command::new(&pip);
    c.args(["install", "--upgrade", "--quiet", "gallery-dl"]);
    let eff = tools.proxy();
    crate::net::apply_env(&mut c, &eff);
    let out = crate::tools::output(&mut c).await?;
    if !out.status.success() {
        return Err(anyhow!("安装 gallery-dl 失败：{}", String::from_utf8_lossy(&out.stderr)));
    }
    let mut ver_cmd = tokio::process::Command::new(&bin);
    ver_cmd.arg("--version");
    let vout = crate::tools::output(&mut ver_cmd).await?;
    Ok(String::from_utf8_lossy(&vout.stdout).trim().to_string())
}

pub async fn download(ctx: &Ctx, url: &str, out_dir: &Path) -> Result<(Output, Vec<PathBuf>)> {
    let mut cmd = ctx.tools.command(Tool::GalleryDl)?;
    let (auth_args, _cookie_guard) = ctx.auth.ytdlp()?;

    cmd.arg("--dest").arg(out_dir);
    // Pixiv Ugoira 动图自动用内置 ffmpeg 转为 MP4
    if let Ok(ff) = ctx.tools.path(Tool::Ffmpeg) {
        cmd.args(["-o", "extractor.pixiv.ugoira=true"]);
        cmd.args([
            "-o",
            &format!(
                "postprocessors=[{{\"name\":\"ugoira\",\"extension\":\"mp4\",\"ffmpeg-location\":\"{}\"}}]",
                ff.display().to_string().replace('\\', "\\\\").replace('"', "\\\"")
            ),
        ]);
    }
    let mut i = 0;
    while i < auth_args.len() {
        if auth_args[i] == "--cookies" && i + 1 < auth_args.len() {
            cmd.arg("--cookies").arg(&auth_args[i + 1]);
            i += 2;
        } else if auth_args[i] == "--cookies-from-browser" && i + 1 < auth_args.len() {
            cmd.arg("--cookies-from-browser").arg(&auth_args[i + 1]);
            i += 2;
        } else {
            i += 1;
        }
    }
    let eff = ctx.tools.proxy();
    if let Some(p) = eff.https.as_deref().or(eff.http.as_deref()) {
        cmd.arg("--proxy").arg(p);
    }
    if ctx.settings.speed_limit_kbps > 0 {
        cmd.arg("--limit-rate").arg(format!("{}K", ctx.settings.speed_limit_kbps));
    }
    cmd.arg(url)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    ctx.h.update(|j| {
        j.log(crate::tr!("使用 gallery-dl 引擎批量抓取图集与媒体"));
    });

    let mut child = crate::tools::spawn(&mut cmd).map_err(|e| crate::tools::spawn_failure("gallery-dl", &e))?;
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

    let mut saved: Vec<PathBuf> = vec![];
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let clean = line.trim().trim_start_matches("# ").trim();
        if clean.is_empty() {
            continue;
        }
        let p = PathBuf::from(clean);
        if p.is_file() {
            saved.push(p);
            let n = saved.len();
            ctx.h.update(|j| {
                j.size = n as f64;
                j.got = n as f64;
                j.fmt = crate::tr!("图集（已下 {n} 项）", n = n);
            });
        }
    }

    let status = child.wait().await?;
    let err_text = err_task.await.unwrap_or_default();
    if saved.is_empty() {
        if !status.success() {
            return Err(anyhow!("gallery-dl 下载失败：{}", err_text.trim()));
        }
        return Err(anyhow!("gallery-dl 未抓到可保存的媒体文件"));
    }

    let first = saved[0].clone();
    Ok((Output { path: first, format_done: true }, saved))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gallery_site_detection() {
        assert!(is_gallery_site("https://www.pixiv.net/artworks/123456"));
        assert!(is_gallery_site("https://www.artstation.com/artwork/abc"));
        assert!(is_gallery_site("https://danbooru.donmai.us/posts/1"));
        assert!(is_gallery_site("https://www.reddit.com/gallery/abc123"));
        assert!(is_gallery_site("https://x.com/NASA/media"));
        assert!(is_gallery_site("https://dribbble.com/shots/12345"));
        assert!(!is_gallery_site("https://www.youtube.com/watch?v=123"));
    }
}
