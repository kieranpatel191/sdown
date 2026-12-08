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
            let box_end = (u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize).min(bytes.len());
            let compat = if box_end > 16 { &bytes[16..box_end] } else { &[] };
            let has_compat = |b: &[u8]| compat.chunks(4).any(|c| c == b);
            if brand == b"avif" || brand == b"avis" || ((brand == b"mif1" || brand == b"msf1") && (has_compat(b"avif") || has_compat(b"avis"))) {
                return "avif";
            }
            if brand == b"heic" || brand == b"heix" || brand == b"hevc" || brand == b"heim" || brand == b"heis" || brand == b"mif1" || brand == b"msf1" {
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

async fn fetch_one(ctx: &Ctx, item: &GalleryItem, referer: Option<&str>, prefer_jpg_over_heic: bool) -> Result<(Vec<u8>, Option<String>)> {
    let urls: Vec<&str> = std::iter::once(item.url.as_str()).chain(item.fallback_url.as_deref()).collect();
    let mut last_err = None;
    let mut heic_backup: Option<(Vec<u8>, Option<String>)> = None;
    for attempt in 0..3u64 {
        for (i, u) in urls.iter().enumerate() {
            if heic_backup.is_some() && i == 0 {
                continue;
            }
            let mut req = ctx.http.get(*u).timeout(Duration::from_secs(45)).header("User-Agent", UA);
            if let Some(r) = referer {
                req = req.header("Referer", r);
            }
            match req.send().await {
                Ok(resp) if resp.status().is_success() => {
                    let ct = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string);
                    match resp.bytes().await {
                        Ok(b) if !b.is_empty() => {
                            let vec = b.to_vec();
                            let ext = detect_ext(&vec, ct.as_deref(), &item.kind);
                            if prefer_jpg_over_heic && ext != "jpg" && i == 0 && urls.len() > 1 {
                                heic_backup = Some((vec, ct));
                                continue;
                            }
                            return Ok((vec, ct));
                        }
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
        if attempt < 2 {
            tokio::time::sleep(Duration::from_millis(500 * (attempt + 1))).await;
        }
    }
    if let Some(h) = heic_backup {
        return Ok(h);
    }
    Err(last_err.unwrap_or_else(|| anyhow!("failed to download {}", item.url)))
}

/// 下载整套图文 / 实况照片，返回主文件（用于入库展示）及全部保存下来的文件路径列表。
/// 若图片带实况视频（`<stem>` + `<stem>_live`），自动通过 `live_photo::pair` 注入 Apple MakerNote + QuickTime UUID 配对成 `.jpg` + `.mov`。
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

    // 预先找出哪些图片带实况视频，优先保存为 JPEG 以便配对 Apple Live Photo
    let live_stems: std::collections::HashSet<String> = info
        .items
        .iter()
        .filter(|it| it.kind == "video")
        .filter_map(|it| it.name.strip_suffix("_live").map(str::to_string))
        .collect();
    let mut saved_images: std::collections::HashMap<String, PathBuf> = std::collections::HashMap::new();
    let mut paired_count = 0usize;

    let mut saved: Vec<PathBuf> = Vec::with_capacity(total);
    let mut got_bytes = 0u64;
    let mut meter = SpeedMeter::default();

    ctx.h.update(|j| {
        j.phase = Phase::Dl;
        j.log(tr!("正在下载 {n} 个无水印素材（{site}）", n = total, site = info.site));
    });

    for (idx, item) in info.items.iter().enumerate() {
        let want_jpg = item.kind == "image" && live_stems.contains(&item.name);
        let (bytes, ct) = fetch_one(ctx, item, info.referer.as_deref(), want_jpg).await?;
        let ext = detect_ext(&bytes, ct.as_deref(), &item.kind);
        got_bytes += bytes.len() as u64;

        let mut paired_mov: Option<PathBuf> = None;
        if item.kind == "video" {
            if let Some(stem) = item.name.strip_suffix("_live") {
                if let Some(jpg_path) = saved_images.get(stem).filter(|p| p.extension().is_some_and(|e| e == "jpg")) {
                    let tmp_vid = folder.join(format!("{}_tmp.{ext}", safe_name(&item.name)));
                    let _tmp_guard = crate::tasks::Partial::new(&tmp_vid);
                    if tokio::fs::write(&tmp_vid, &bytes).await.is_ok() {
                        let mov_out = jpg_path.with_extension("mov");
                        match crate::live_photo::pair(&ctx.tools, jpg_path, &tmp_vid, &mov_out).await {
                            Ok(_) => {
                                paired_count += 1;
                                paired_mov = Some(mov_out);
                            }
                            Err(err) => {
                                tracing::warn!("实况照片配对失败，保留原 MP4：{err:#}");
                            }
                        }
                    }
                }
            }
        }

        if let Some(mov_path) = paired_mov {
            saved.push(mov_path);
        } else {
            let target = if total > 1 {
                unique_path(folder.join(format!("{}.{ext}", safe_name(&item.name))))
            } else {
                unique_path(folder.join(format!("{}.{ext}", safe_name(&info.title))))
            };
            tokio::fs::write(&target, &bytes).await?;
            if item.kind == "image" {
                saved_images.insert(item.name.clone(), target.clone());
            }
            saved.push(target);
        }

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
        if paired_count > 0 {
            j.log(format!("已保存 {} 个文件到 {}（其中 {} 组已配对 Apple 实况照片 .jpg + .mov）", saved.len(), folder.display(), paired_count));
        } else {
            j.log(tr!("已保存 {n} 个文件到 {dir}", n = saved.len(), dir = folder.display()));
        }
    });
    Ok((Output { path: primary, format_done: true }, saved))
}
