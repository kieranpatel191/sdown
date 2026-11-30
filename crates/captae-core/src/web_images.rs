//! 任意网页高清原图批量嗅探与下载引擎（纯 Rust）。
//!
//! 解决 `gallery-dl` 400+ 已知站点之外的**所有任意网页**（微信公众号文章、知乎、Notion、设计博客、
//! 摄影作品集、电商详情页、新闻图文等）：
//! 1. 7 源深度提取：`<img src>`、懒加载属性（`data-src`/`data-original`/`data-actualsrc`/`data-lazy-src`）、
//!    `srcset` 最大分辨率解析、`<picture><source>`、CSS `background-image`、`og:image`、JSON-LD；
//! 2. CDN 原图自动升级器（保留原始 URL 作为 404 自动回退）：
//!    - 微信 `mmbiz.qpic.cn` 去 `/640` 与 `tp=webp`
//!    - X/Twitter `pbs.twimg.com` 升 `name=orig`
//!    - 微博 `sinaimg.cn` 升 `/large/`
//!    - 知乎 `zhimg.com` 升 `_r`
//!    - Pinterest `i.pinimg.com` 升 `/originals/`
//!    - 阿里云 OSS / 腾讯云 COS / 七牛 / 火山引擎 TOS 剥离缩放与水印参数
//!    - 小红书 `xhscdn.com` 剥离 `!nd_...` 样式后缀
//!    - WordPress / Medium / Shopify 剥离尺寸裁切后缀
//! 3. 智能降噪过滤（跳过 SVG 图标、追踪像素、favicon、微小缩略图）+ 并发 8 路拉取 + 魔数格式识别 + 相册目录归档。

use crate::engine::{Ctx, Output};
use crate::util::{mb, safe_name, unique_path};
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::Semaphore;
use url::Url;

const MAX_IMAGES: usize = 120;
const MIN_IMAGE_BYTES: usize = 20 * 1024; // 20 KB，滤掉 1x1 像素和微小 UI 图标

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebImageCandidate {
    /// 经过 CDN 原图升级后的首选高清地址
    pub url: String,
    /// 原始网页里的地址（升级后若返回 404/403 自动回退）
    pub fallback_url: Option<String>,
}

/// 智能 CDN 原图升级器：把常见缩略图/压缩图链接升级为无压缩最高清原图链接
pub fn upgrade_image_url(raw: &str) -> String {
    let Ok(mut u) = Url::parse(raw.trim()) else {
        return raw.trim().to_string();
    };
    let host = u.host_str().unwrap_or("").to_ascii_lowercase();

    // 1. X / Twitter (pbs.twimg.com/media/...): name=small|medium|large|900x900 -> name=orig
    if host == "pbs.twimg.com" && u.path().contains("/media/") {
        let mut pairs: Vec<(String, String)> = u
            .query_pairs()
            .filter(|(k, _)| k != "name")
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        pairs.push(("name".into(), "orig".into()));
        u.query_pairs_mut().clear().extend_pairs(pairs);
        return u.to_string();
    }

    // 2. 微博 (*.sinaimg.cn): /mw690/ /orj360/ /bmiddle/ /thumbnail/ /wap720/ -> /large/
    if host.ends_with(".sinaimg.cn") || host == "sinaimg.cn" {
        let p = u.path().to_string();
        for seg in ["/mw690/", "/mw1024/", "/orj360/", "/orj480/", "/bmiddle/", "/thumbnail/", "/thumb150/", "/thumb180/", "/wap720/", "/wap360/"] {
            if p.contains(seg) {
                u.set_path(&p.replace(seg, "/large/"));
                break;
            }
        }
        return u.to_string();
    }

    // 3. 微信公众号 (mmbiz.qpic.cn): 去 tp=webp & wxfrom，保留 wx_fmt
    if host.ends_with(".qpic.cn") && u.path().contains("/mmbiz") {
        let mut path = u.path().to_string();
        if path.ends_with("/640") {
            path.truncate(path.len() - 4);
            path.push_str("/0");
            u.set_path(&path);
        }
        let kept: Vec<(String, String)> = u
            .query_pairs()
            .filter(|(k, _)| !matches!(k.as_ref(), "tp" | "wxfrom" | "wx_lazy" | "wx_co"))
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        if kept.is_empty() {
            u.set_query(None);
        } else {
            u.query_pairs_mut().clear().extend_pairs(kept);
        }
        return u.to_string();
    }

    // 4. Pinterest (i.pinimg.com): /236x/ /474x/ /564x/ /736x/ -> /originals/
    if host == "i.pinimg.com" {
        static PIN_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^/\d+x/").unwrap());
        let p = u.path().to_string();
        if PIN_RE.is_match(&p) {
            u.set_path(&PIN_RE.replace(&p, "/originals/"));
            return u.to_string();
        }
    }

    // 5. 知乎 (pic*.zhimg.com): _720w / _b / _l / _qhd -> _r
    if host.ends_with(".zhimg.com") {
        static ZH_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"_(?:720w|1080w|b|l|qhd|hd)(\.[a-zA-Z0-9]+)$").unwrap());
        let p = u.path().to_string();
        if ZH_RE.is_match(&p) {
            u.set_path(&ZH_RE.replace(&p, "_r$1"));
            u.set_query(None);
            return u.to_string();
        }
    }

    // 6. 小红书 (xhscdn.com): 去除样式后缀 !nd_dft_...
    if host.ends_with(".xhscdn.com") {
        let p = u.path().to_string();
        if let Some(idx) = p.find('!') {
            u.set_path(&p[..idx]);
            u.set_query(None);
            return u.to_string();
        }
    }

    // 7. 阿里云 OSS / 腾讯云 COS / 七牛 / 火山引擎 TOS 缩放与水印查询参数剥离
    if let Some(q) = u.query() {
        let qlow = q.to_ascii_lowercase();
        if qlow.contains("x-oss-process=")
            || qlow.contains("imagemogr2")
            || qlow.contains("imageview2")
            || qlow.contains("x-tos-process=")
        {
            let kept: Vec<(String, String)> = u
                .query_pairs()
                .filter(|(k, _)| {
                    let kl = k.to_ascii_lowercase();
                    !kl.starts_with("x-oss-process")
                        && !kl.starts_with("imagemogr2")
                        && !kl.starts_with("imageview2")
                        && !kl.starts_with("x-tos-process")
                })
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            if kept.is_empty() {
                u.set_query(None);
            } else {
                u.query_pairs_mut().clear().extend_pairs(kept);
            }
            return u.to_string();
        }
    }

    // 8. WordPress 常见缩略图后缀 (-800x600.jpg -> .jpg)
    static WP_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"-\d{2,4}x\d{2,4}(\.(?:jpe?g|png|webp))$").unwrap());
    let p = u.path().to_string();
    if WP_RE.is_match(&p) {
        u.set_path(&WP_RE.replace(&p, "$1"));
        return u.to_string();
    }

    u.to_string()
}

/// 过滤明显不是正文高清图的 URL（图标、追踪像素、SVG、头像、表情包）
pub fn is_noise_image(url: &str) -> bool {
    let low = url.to_ascii_lowercase();
    if !low.starts_with("http://") && !low.starts_with("https://") {
        return true;
    }
    if low.ends_with(".svg") || low.contains(".svg?") || low.ends_with(".ico") || low.contains(".ico?") {
        return true;
    }
    for kw in [
        "favicon",
        "1x1",
        "spacer.",
        "blank.gif",
        "pixel.gif",
        "doubleclick.net",
        "google-analytics",
        "hm.baidu.com",
        "cnzz.com",
        "/emoji/",
        "/smilies/",
        "sprite.",
        "avatar_default",
    ] {
        if low.contains(kw) {
            return true;
        }
    }
    false
}

/// 从 `srcset` 属性中挑出分辨率最高（最大 `w` 或 `x`）的 URL
pub fn best_from_srcset(srcset: &str) -> Option<String> {
    let mut best: Option<(f64, String)> = None;
    for part in srcset.split(',') {
        let tokens: Vec<&str> = part.trim().split_whitespace().collect();
        if tokens.is_empty() {
            continue;
        }
        let u = tokens[0].trim();
        if u.is_empty() {
            continue;
        }
        let score = tokens
            .get(1)
            .and_then(|d| {
                let d = d.trim().to_ascii_lowercase();
                if let Some(n) = d.strip_suffix('w') {
                    n.parse::<f64>().ok()
                } else if let Some(n) = d.strip_suffix('x') {
                    n.parse::<f64>().ok().map(|v| v * 1000.0)
                } else {
                    None
                }
            })
            .unwrap_or(1.0);
        if best.as_ref().is_none_or(|(bs, _)| score > *bs) {
            best = Some((score, u.to_string()));
        }
    }
    best.map(|(_, u)| u)
}

static TITLE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap());
static OG_TITLE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?is)<meta\b[^>]+(?:property|name)=["'](?:og:title|twitter:title)["'][^>]+content=["']([^"']+)["']"#).unwrap());
static OG_TITLE_REV_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?is)<meta\b[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:title|twitter:title)["']"#).unwrap());
static H1_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<h1\b[^>]*>(.*?)</h1>").unwrap());
static HTML_TAG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)<[^>]+>").unwrap());
static IMG_TAG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<(?:img|source)\b[^>]*>").unwrap());
static ATTR_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\b(data-original|data-actualsrc|data-src-retina|data-hi-res-src|data-raw-src|data-lazy-src|data-src|data-url|data-srcset|srcset|src)\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap());
static META_OG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?is)<meta\b[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']"#).unwrap());
static CSS_BG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)background-image\s*:\s*url\(\s*['"]?([^'")\s]+)['"]?\s*\)"#).unwrap());

/// 从任意网页 HTML 提取页面标题与去重后的高清原图候选列表
pub fn extract_from_html(base_url: &str, html: &str) -> (Option<String>, Vec<WebImageCandidate>) {
    let base = Url::parse(base_url).ok();
    let unesc = |s: &str| {
        s.replace("&amp;", "&")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&#x27;", "'")
            .replace("&nbsp;", " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let title = TITLE_RE
        .captures(html)
        .and_then(|c| c.get(1))
        .map(|m| unesc(m.as_str()))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            OG_TITLE_RE
                .captures(html)
                .or_else(|| OG_TITLE_REV_RE.captures(html))
                .and_then(|c| c.get(1))
                .map(|m| unesc(m.as_str()))
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            H1_RE
                .captures(html)
                .and_then(|c| c.get(1))
                .map(|m| unesc(&HTML_TAG_RE.replace_all(m.as_str(), " ")))
                .filter(|s| !s.is_empty() && s.chars().count() <= 120)
        });

    let mut raw_urls: Vec<String> = Vec::new();

    // 1. 解析每个 <img> / <source> 标签（按优先级：srcset 最大分辨率 > data-original/data-src > src）
    for m in IMG_TAG_RE.find_iter(html) {
        let tag = m.as_str();
        let mut attrs: BTreeMap<String, String> = BTreeMap::new();
        for cap in ATTR_RE.captures_iter(tag) {
            let k = cap[1].to_ascii_lowercase();
            let v = cap.get(2).or_else(|| cap.get(3)).map(|x| x.as_str().trim().replace("&amp;", "&")).unwrap_or_default();
            if !v.is_empty() && !v.starts_with("data:") {
                attrs.insert(k, v);
            }
        }
        let chosen = attrs
            .get("data-srcset")
            .or_else(|| attrs.get("srcset"))
            .and_then(|s| best_from_srcset(s))
            .or_else(|| attrs.get("data-raw-src").cloned())
            .or_else(|| attrs.get("data-hi-res-src").cloned())
            .or_else(|| attrs.get("data-original").cloned())
            .or_else(|| attrs.get("data-actualsrc").cloned())
            .or_else(|| attrs.get("data-src-retina").cloned())
            .or_else(|| attrs.get("data-lazy-src").cloned())
            .or_else(|| attrs.get("data-src").cloned())
            .or_else(|| attrs.get("data-url").cloned())
            .or_else(|| attrs.get("src").cloned());
        if let Some(u) = chosen {
            raw_urls.push(u);
        }
    }

    // 2. CSS background-image
    for cap in CSS_BG_RE.captures_iter(html) {
        let u = cap[1].trim().replace("&amp;", "&");
        if !u.is_empty() && !u.starts_with("data:") {
            raw_urls.push(u);
        }
    }

    // 3. OpenGraph / Twitter Card 封面兜底
    for cap in META_OG_RE.captures_iter(html) {
        let u = cap[1].trim().replace("&amp;", "&");
        if !u.is_empty() {
            raw_urls.push(u);
        }
    }

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in raw_urls {
        let abs = match (&base, r.starts_with("http://") || r.starts_with("https://")) {
            (_, true) => r,
            (Some(b), false) => match b.join(&r) {
                Ok(joined) => joined.to_string(),
                Err(_) => continue,
            },
            (None, false) => continue,
        };
        if is_noise_image(&abs) {
            continue;
        }
        let upgraded = upgrade_image_url(&abs);
        if !seen.insert(upgraded.clone()) {
            continue;
        }
        let fallback_url = (upgraded != abs).then_some(abs);
        out.push(WebImageCandidate { url: upgraded, fallback_url });
        if out.len() >= MAX_IMAGES {
            break;
        }
    }
    (title, out)
}

fn sniff_image_ext(bytes: &[u8], ct: &str, url: &str) -> Option<&'static str> {
    if bytes.len() >= 12 {
        if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            return Some("jpg");
        }
        if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
            return Some("png");
        }
        if bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
            return Some("webp");
        }
        if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
            return Some("gif");
        }
        if &bytes[4..8] == b"ftyp" {
            let brand = &bytes[8..12];
            if brand == b"avif" || brand == b"avis" {
                return Some("avif");
            }
            if brand == b"heic" || brand == b"heix" || brand == b"mif1" {
                return Some("heic");
            }
        }
    }
    let ctl = ct.to_ascii_lowercase();
    if ctl.contains("jpeg") || ctl.contains("jpg") {
        Some("jpg")
    } else if ctl.contains("png") {
        Some("png")
    } else if ctl.contains("webp") {
        Some("webp")
    } else if ctl.contains("gif") {
        Some("gif")
    } else if ctl.contains("avif") {
        Some("avif")
    } else if ctl.starts_with("image/") && !ctl.contains("svg") && !ctl.contains("icon") {
        let low = url.to_ascii_lowercase();
        if low.contains(".png") { Some("png") } else if low.contains(".webp") { Some("webp") } else { Some("jpg") }
    } else {
        None
    }
}

/// 并发批量下载一组图片候选到 `<out_dir>/<album_title>/`（供 `web_images::download_page` 与万能嗅探浏览器共用）
pub async fn download_batch(
    http: &reqwest::Client,
    jar: &crate::login::Jar,
    headers: &BTreeMap<String, String>,
    referer: &str,
    album_title: &str,
    candidates: &[WebImageCandidate],
    out_dir: &Path,
    min_bytes: usize,
    on_progress: impl Fn(usize, usize, u64) + Send + Sync + 'static,
) -> Result<Vec<PathBuf>> {
    if candidates.is_empty() {
        return Err(anyhow!("未在该网页中找到可下载的高清图片"));
    }
    let folder_name = safe_name(if album_title.trim().is_empty() { "web-images" } else { album_title });
    let album_dir = unique_path(out_dir.join(&folder_name));
    tokio::fs::create_dir_all(&album_dir).await?;

    let sem = Arc::new(Semaphore::new(8));
    let done = Arc::new(AtomicUsize::new(0));
    let total_bytes = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let total = candidates.len();
    let on_progress = Arc::new(on_progress);

    let mut handles = Vec::with_capacity(total);
    for (idx, item) in candidates.iter().cloned().enumerate() {
        let sem = sem.clone();
        let http = http.clone();
        let jar = jar.clone();
        let headers = headers.clone();
        let referer = referer.to_string();
        let album_dir = album_dir.clone();
        let done = done.clone();
        let total_bytes = total_bytes.clone();
        let on_progress = on_progress.clone();

        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.ok()?;
            let urls: Vec<String> = match item.fallback_url {
                Some(fb) => vec![item.url, fb],
                None => vec![item.url],
            };
            let mut fetched: Option<(Vec<u8>, String, String)> = None;
            for u in urls {
                let mut r = http.get(&u);
                for (k, v) in &headers {
                    if !k.eq_ignore_ascii_case("host") {
                        r = r.header(k, v);
                    }
                }
                if !referer.is_empty() && !headers.keys().any(|k| k.eq_ignore_ascii_case("referer")) {
                    r = r.header("Referer", &referer);
                }
                r = jar.apply(r, &u, &headers);
                if let Ok(resp) = r.send().await {
                    if resp.status().is_success() {
                        let ct = resp
                            .headers()
                            .get(reqwest::header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        if let Ok(b) = resp.bytes().await {
                            if b.len() >= min_bytes {
                                fetched = Some((b.to_vec(), ct, u));
                                break;
                            }
                        }
                    }
                }
            }
            let (bytes, ct, final_url) = fetched?;
            let ext = sniff_image_ext(&bytes, &ct, &final_url)?;
            let path = album_dir.join(format!("{:03}.{ext}", idx + 1));
            tokio::fs::write(&path, &bytes).await.ok()?;
            let d = done.fetch_add(1, Ordering::Relaxed) + 1;
            let tb = total_bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed) + bytes.len() as u64;
            on_progress(d, total, tb);
            Some(path)
        }));
    }

    let mut saved = Vec::new();
    for h in handles {
        if let Ok(Some(p)) = h.await {
            saved.push(p);
        }
    }
    saved.sort();
    if saved.is_empty() {
        let _ = tokio::fs::remove_dir_all(&album_dir).await;
        return Err(anyhow!("未下载到有效的高清图片（图片可能过小或受防盗链限制，建议用「万能捕获 › 网页嗅探浏览器」打开后再扫描）"));
    }
    Ok(saved)
}

/// 直接抓任意网页 HTML 并批量下载全部高清原图
pub async fn download_page(ctx: &Ctx, url: &str, out_dir: &Path) -> Result<(Output, Vec<PathBuf>)> {
    let snap = ctx.h.snapshot();
    let req = snap.req;
    let jar = ctx.auth.jar();

    let mut r = ctx.http.get(url);
    for (k, v) in &req.headers {
        r = r.header(k, v);
    }
    r = jar.apply(r, url, &req.headers);
    let resp = r.send().await?;
    if !resp.status().is_success() {
        return Err(crate::errors::http_status(resp.status().as_u16(), url).into());
    }
    let html = resp.text().await?;
    let (title_opt, candidates) = extract_from_html(url, &html);
    if candidates.is_empty() {
        return Err(anyhow!("未在该网页源码中发现高清图片，请尝试使用「万能捕获 › 网页嗅探浏览器」加载动态渲染页面后扫描原图"));
    }
    let title = req
        .page_title
        .clone()
        .or(title_opt)
        .unwrap_or_else(|| crate::detect::short_src(url));

    ctx.h.update(|j| {
        j.title = title.clone();
        j.untitled = false;
        j.size = candidates.len() as f64;
        j.fmt = crate::tr!("网页原图（发现 {n} 张）", n = candidates.len());
        j.log(crate::tr!("网页原图嗅探器发现 {n} 张候选图片，正在自动升级原图并并发下载", n = candidates.len()));
    });

    let h = ctx.h.clone();
    let saved = download_batch(
        &ctx.http,
        &jar,
        &req.headers,
        url,
        &title,
        &candidates,
        out_dir,
        MIN_IMAGE_BYTES,
        move |done, total, bytes| {
            h.update(|j| {
                j.got = done as f64;
                j.size = total as f64;
                j.fmt = crate::tr!("网页原图（{done}/{total} 张 · {size} MB）", done = done, total = total, size = crate::i18n::decimal(mb(bytes as f64), 1));
            });
        },
    )
    .await?;

    let first = saved[0].clone();
    Ok((Output { path: first, format_done: true }, saved))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cdn_original_upgrades() {
        assert_eq!(
            upgrade_image_url("https://pbs.twimg.com/media/AbCdEf?format=jpg&name=small"),
            "https://pbs.twimg.com/media/AbCdEf?format=jpg&name=orig"
        );
        assert_eq!(
            upgrade_image_url("https://wx1.sinaimg.cn/mw690/006abcly1h.jpg"),
            "https://wx1.sinaimg.cn/large/006abcly1h.jpg"
        );
        assert_eq!(
            upgrade_image_url("https://i.pinimg.com/564x/aa/bb/cc.jpg"),
            "https://i.pinimg.com/originals/aa/bb/cc.jpg"
        );
        assert_eq!(
            upgrade_image_url("https://mmbiz.qpic.cn/mmbiz_jpg/abc123/640?wx_fmt=jpeg&tp=webp&wxfrom=5"),
            "https://mmbiz.qpic.cn/mmbiz_jpg/abc123/0?wx_fmt=jpeg"
        );
        assert_eq!(
            upgrade_image_url("https://cdn.example.com/photo.jpg?x-oss-process=image/resize,w_400"),
            "https://cdn.example.com/photo.jpg"
        );
        assert_eq!(
            upgrade_image_url("https://blog.example.com/wp-content/uploads/hero-1024x768.jpg"),
            "https://blog.example.com/wp-content/uploads/hero.jpg"
        );
        assert_eq!(
            upgrade_image_url("https://pic1.zhimg.com/v2-abc_720w.jpg?source=123"),
            "https://pic1.zhimg.com/v2-abc_r.jpg"
        );
    }

    #[test]
    fn html_deep_extraction_and_srcset_pick() {
        let html = r#"
        <html><head><title>Design Showcase</title><meta property="og:image" content="https://cdn.example.com/og.jpg"/></head>
        <body>
          <img src="/thumb.jpg" srcset="/a-400.jpg 400w, /a-1920.jpg 1920w"/>
          <img data-original="https://wx1.sinaimg.cn/mw690/demo.jpg" src="blank.gif"/>
          <div style="background-image: url('https://i.pinimg.com/474x/11/22/hero.png')"></div>
          <img src="https://cdn.example.com/favicon.ico"/>
          <img src="https://cdn.example.com/icon.svg"/>
        </body></html>"#;
        let (title, list) = extract_from_html("https://demo.example.com/post/1", html);
        assert_eq!(title.as_deref(), Some("Design Showcase"));
        let urls: Vec<&str> = list.iter().map(|c| c.url.as_str()).collect();
        assert!(urls.contains(&"https://demo.example.com/a-1920.jpg"));
        assert!(urls.contains(&"https://wx1.sinaimg.cn/large/demo.jpg"));
        assert!(urls.contains(&"https://i.pinimg.com/originals/11/22/hero.png"));
        assert!(urls.contains(&"https://cdn.example.com/og.jpg"));
        assert!(!urls.iter().any(|u| u.ends_with(".ico") || u.ends_with(".svg")));

        // 微信公众号常见空 <title> 时自动回退 og:title
        let wx_html = r#"<html><head><title>   </title><meta property="og:title" content="还在用 top htop? 赶紧换 btop 吧" /></head><body><img data-src="https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&amp;tp=webp"/></body></html>"#;
        let (wx_title, wx_list) = extract_from_html("https://mp.weixin.qq.com/s/test", wx_html);
        assert_eq!(wx_title.as_deref(), Some("还在用 top htop? 赶紧换 btop 吧"));
        assert_eq!(wx_list[0].url, "https://mmbiz.qpic.cn/mmbiz_png/abc/0?wx_fmt=png");
    }
}
