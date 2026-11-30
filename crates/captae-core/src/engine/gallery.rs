//! 图集 / 实况照片下载引擎（小红书图文 + Live Photo、抖音图集）。
//!
//! - 多图帖子：在保存目录下建立以标题命名的子文件夹，按 `01.jpg`、`01_live.mp4`、`02.png`… 依次落盘
//! - 单图帖子：直接保存为单个文件
//! - 自动根据响应头和文件魔数（JPEG/PNG/WebP/AVIF/HEIC/GIF/MP4）补全扩展名
//! - 主地址（无水印 CDN）403/404 时自动回退到 `fallback_url`

use super::{Ctx, Output, SpeedMeter};
use crate::model::{GalleryInfo, GalleryItem, Phase};
use crate::tr;
use crate::util::{mb, safe_name, unique_path};
use anyhow::{anyhow, Result};
use std::path::{Path, PathBuf};
use std::time::Duration;

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

/// 按响应魔数 + Content-Type 推断最准确的扩展名
fn detect_ext(bytes: &[u8], content_type: Option<&str>, kind: &str) -> &'static str {
    if bytes.len() >= 12 {
        if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            return "jpg";
        }
        if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
            return "png";
        }
        if bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
            return "webp";
        }
        if bytes.starts_with(b"GIF8") {
            return "gif";
        }
        if &bytes[4..8] == b"ftyp" {
            let brand = &bytes[8..12];
            if brand == b"avif" || brand == b"avis" {
                return "avif";
            }
            if brand == b"heic" || brand == b"heix" || brand == b"mif1" {
                return "heic";
            }
            return "mp4";
        }
    }
    if let Some(ct) = content_type.map(|s| s.split(';').next().unwrap_or("").trim().to_ascii_lowercase()) {
        match ct.as_str() {
            "image/jpeg" | "image/jpg" => return "jpg",
            "image/png" => return "png",
            "image/webp" => return "webp",
            "image/avif" => return "avif",
            "image/heic" | "image/heif" => return "heic",
            "image/gif" => return "gif",
            "video/mp4" => return "mp4",
            "video/quicktime" => return "mov",
            _ => {}
        }
    }
    if kind == "video" { "mp4" } else { "jpg" }
}

async fn fetch_one(ctx: &Ctx, item: &GalleryItem, referer: Option<&str>) -> Result<(Vec<u8>, Option<String>)> {
    let urls: Vec<&str> = std::iter::once(item.url.as_str()).chain(item.fallback_url.as_deref()).collect();
    let mut last_err = None;
    for u in urls {
        let mut req = ctx.http.get(u).timeout(Duration::from_secs(45)).header("User-Agent", UA);
        if let Some(r) = referer {
            req = req.header("Referer", r);
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() => {
                let ct = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string);
                match resp.bytes().await {
                    Ok(b) if !b.is_empty() => return Ok((b.to_vec(), ct)),
                    Ok(_) => last_err = Some(anyhow!("empty body from {u}")),
                    Err(e) => last_err = Some(e.into()),
                }
            }
            Ok(resp) => {
                last_err = Some(anyhow!("HTTP {} for {u}", resp.status()));
            }
            Err(e) => last_err = Some(e.into()),
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow!("failed to download {}", item.url)))
}

/// 下载整套图文 / 实况照片，返回主文件（用于入库展示）及全部保存下来的文件路径列表。
pub async fn download(ctx: &Ctx, info: &GalleryInfo, out_dir: &Path) -> Result<(Output, Vec<PathBuf>)> {
    let total = info.items.len();
    if total == 0 {
        anyhow::bail!("{}", tr!("这个帖子没有找到可下载的图片或实况视频"));
    }
    let folder = if total > 1 {
        let base = out_dir.join(safe_name(&info.title));
        let dir = if base.exists() { unique_path(base) } else { base };
        tokio::fs::create_dir_all(&dir).await?;
        dir
    } else {
        tokio::fs::create_dir_all(out_dir).await?;
        out_dir.to_path_buf()
    };

    let mut saved: Vec<PathBuf> = Vec::with_capacity(total);
    let mut got_bytes = 0u64;
    let mut meter = SpeedMeter::default();

    ctx.h.update(|j| {
        j.phase = Phase::Dl;
        j.log(tr!("正在下载 {n} 个无水印素材（{site}）", n = total, site = info.site));
    });

    for (idx, item) in info.items.iter().enumerate() {
        let (bytes, ct) = fetch_one(ctx, item, info.referer.as_deref()).await?;
        let ext = detect_ext(&bytes, ct.as_deref(), &item.kind);
        let target = if total > 1 {
            unique_path(folder.join(format!("{}.{ext}", safe_name(&item.name))))
        } else {
            unique_path(folder.join(format!("{}.{ext}", safe_name(&info.title))))
        };
        tokio::fs::write(&target, &bytes).await?;
        got_bytes += bytes.len() as u64;
        saved.push(target);

        let sp = meter.push(got_bytes as f64);
        let pct = ((idx + 1) as f64 / total as f64) * 100.0;
        ctx.h.update(|j| {
            j.got = mb(got_bytes as f64);
            j.size = j.size.max(j.got);
            j.speed = mb(sp);
            j.merge = pct;
        });
    }

    let primary = saved.first().cloned().ok_or_else(|| anyhow!(tr!("没有成功保存任何文件")))?;
    ctx.h.update(|j| {
        j.log(tr!("已保存 {n} 个文件到 {dir}", n = saved.len(), dir = folder.display()));
    });
    Ok((Output { path: primary, format_done: true }, saved))
}
