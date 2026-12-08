//! 小红书（Xiaohongshu / RedNote）原生无水印解析器：
//! - 视频笔记：优先取 `video.consumer.originVideoKey`（无水印源片），回退到 `video.media.stream.{h264,h265,av1}` 全档清晰度表
//! - 图文笔记（图集）：按 `imageList` 提取 `fileId` / 路径 token，构造无水印原图地址（`sns-img-bd.xhscdn.com`），保留 `urlDefault` 作回退
//! - 实况照片（Live Photo）：同步提取每张实况图的动态视频流，与原图一并下载保存
//! - 双路径抓取：先用已登录 cookie 直连请求 HTML 抽取 `window.__INITIAL_STATE__`；若触发风控或需要渲染，自动切换桌面端「看不见的网页」(`webpage::reader`) 捕获实时页面状态。

use crate::engine::ytdlp::{info_from_json, Probed};
use crate::errors::{self, ErrorCode, Failure};
use crate::login::Auth;
use crate::model::{GalleryInfo, GalleryItem};
use crate::tr;
use crate::webpage::{self, Capture, Verdict};
use serde_json::{json, Map, Value};
use std::time::Duration;

const PAGE_TIMEOUT: Duration = Duration::from_secs(20);
const TITLE_CHARS: usize = 72;
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

fn host_of(url: &str) -> Option<(String, url::Url)> {
    let u = url::Url::parse(url.trim()).ok()?;
    let h = u.host_str()?.to_ascii_lowercase();
    Some((h, u))
}

fn under(host: &str, domain: &str) -> bool {
    host == domain || host.ends_with(&format!(".{domain}"))
}

/// 识别小红书 / RedNote 笔记链接，提取 note_id（保留原始查询参数中的 xsec_token / xsec_source）。
pub fn note_id(url: &str) -> Option<String> {
    let (h, u) = host_of(url)?;
    if !(under(&h, "xiaohongshu.com") || under(&h, "rednote.com")) {
        return None;
    }
    let segs: Vec<&str> = u.path_segments().map(|s| s.filter(|x| !x.is_empty()).collect()).unwrap_or_default();
    let id = match segs.as_slice() {
        ["explore", id, ..] => *id,
        ["discovery", "item", id, ..] => *id,
        ["user", "profile", _, id, ..] => *id,
        _ => return None,
    };
    (id.len() >= 16 && id.chars().all(|c| c.is_ascii_alphanumeric())).then(|| id.to_string())
}

pub fn handles(url: &str) -> bool {
    note_id(url).is_some()
}

/// 从小红书网页 HTML 中提取并清洗 `window.__INITIAL_STATE__ = {...}</script>` JSON。
pub fn extract_initial_state(html: &str) -> Option<Value> {
    let marker = "window.__INITIAL_STATE__";
    let start = html.find(marker)?;
    let rest = &html[start + marker.len()..];
    let eq = rest.find('=')?;
    let after_eq = rest[eq + 1..].trim_start();
    if !after_eq.starts_with('{') {
        return None;
    }
    let end = after_eq.find("</script>").unwrap_or(after_eq.len());
    let raw = after_eq[..end].trim().trim_end_matches(';').trim();
    let cleaned = sanitize_js_json(raw);
    serde_json::from_str(&cleaned).ok()
}

/// 将 JS 对象字面量中常见的 `undefined` 值替换为合法 JSON `null`（不会误改字符串内部文本）。
fn sanitize_js_json(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    let mut in_str = false;
    let mut esc = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            let ch = raw[i..].chars().next().unwrap();
            out.push(ch);
            if esc {
                esc = false;
            } else if ch == '\\' {
                esc = true;
            } else if ch == '"' {
                in_str = false;
            }
            i += ch.len_utf8();
            continue;
        }
        if b == b'"' {
            in_str = true;
            out.push('"');
            i += 1;
            continue;
        }
        if bytes[i..].starts_with(b"undefined") {
            let prev_ok = i == 0 || matches!(bytes[i - 1], b':' | b',' | b'[' | b' ' | b'\t' | b'\n' | b'\r');
            let after = i + 9;
            let next_ok = after >= bytes.len() || matches!(bytes[after], b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r');
            if prev_ok && next_ok {
                out.push_str("null");
                i = after;
                continue;
            }
        }
        // 安全拷贝多字节 UTF-8 字符
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn s<'a>(v: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter().try_fold(v, |cur, k| cur.get(*k))?.as_str().map(str::trim).filter(|x| !x.is_empty())
}

fn n(v: &Value, path: &[&str]) -> Option<i64> {
    let x = path.iter().try_fold(v, |cur, k| cur.get(*k))?;
    x.as_i64().or_else(|| x.as_str().and_then(|s| s.parse().ok()))
}

fn ensure_https(u: &str) -> String {
    let t = u.trim().replace("\\u002F", "/").replace("\\/", "/");
    if let Some(rest) = t.strip_prefix("http://") {
        format!("https://{rest}")
    } else if t.starts_with("//") {
        format!("https:{t}")
    } else {
        t
    }
}

/// 从 `urlDefault` / `urlPre` 中提取小红书无水印图片 token（对齐 XHS-Downloader）。
fn extract_image_token(url: &str) -> Option<String> {
    let clean = ensure_https(url);
    let parts: Vec<&str> = clean.split('/').collect();
    if parts.len() <= 5 {
        return None;
    }
    let joined = parts[5..].join("/");
    let token = joined.split('!').next()?.split('?').next()?.trim();
    (!token.is_empty()).then(|| token.to_string())
}

fn title_of(title: &str, desc: &str, id: &str) -> String {
    let candidate = if !title.trim().is_empty() {
        title.trim()
    } else {
        let first = desc.lines().next().unwrap_or("").trim();
        first.split('#').next().unwrap_or(first).trim()
    };
    let t = if candidate.is_empty() { id } else { candidate };
    if t.chars().count() > TITLE_CHARS {
        format!("{}...", t.chars().take(TITLE_CHARS - 3).collect::<String>())
    } else {
        t.to_string()
    }
}

/// 从 `__INITIAL_STATE__` 或 `/api/sns/web/v1/feed` 响应中定位笔记主体对象。
fn find_note_object<'a>(root: &'a Value, id_hint: Option<&str>) -> Option<&'a Value> {
    // 1. __INITIAL_STATE__.note.noteDetailMap[id].note
    if let Some(map) = root.get("note").and_then(|n| n.get("noteDetailMap")).and_then(Value::as_object) {
        if let Some(id) = id_hint {
            if let Some(note) = map.get(id).and_then(|entry| entry.get("note")).filter(|v| v.is_object() && v.get("type").is_some()) {
                return Some(note);
            }
        }
        for (_, entry) in map {
            if let Some(note) = entry.get("note").filter(|v| v.is_object() && (v.get("imageList").is_some() || v.get("video").is_some())) {
                return Some(note);
            }
        }
    }
    // 2. /api/sns/web/v1/feed -> data.items[0].note_card
    if let Some(items) = root.get("data").and_then(|d| d.get("items")).and_then(Value::as_array) {
        if let Some(card) = items.first().and_then(|it| it.get("note_card")).filter(|v| v.is_object()) {
            return Some(card);
        }
    }
    // 3. 兼容直接传入 note 对象
    if root.get("noteId").is_some() || root.get("note_id").is_some() {
        return Some(root);
    }
    None
}

/// 将小红书笔记对象转换为 `Probed::Video` 或 `Probed::Gallery`。
pub fn parse_note(root: &Value, id_hint: Option<&str>, page_url: &str) -> Result<Probed, Failure> {
    let Some(note) = find_note_object(root, id_hint) else {
        return Err(errors::by_code(ErrorCode::NeedLogin, page_url, format!("xiaohongshu: note detail missing in state: {page_url}")));
    };
    let id = s(note, &["noteId"])
        .or_else(|| s(note, &["note_id"]))
        .or(id_hint)
        .unwrap_or("xhs")
        .to_string();
    let raw_title = s(note, &["title"]).unwrap_or("");
    let desc = s(note, &["desc"]).unwrap_or("");
    let title = title_of(raw_title, desc, &id);
    let author = s(note, &["user", "nickname"]).or_else(|| s(note, &["user", "nickName"])).map(str::to_string);
    let note_type = s(note, &["type"]).unwrap_or("normal");
    let images = note.get("imageList").or_else(|| note.get("image_list")).and_then(Value::as_array);
    let cover = images
        .and_then(|arr| arr.first())
        .and_then(|img| s(img, &["urlDefault"]).or_else(|| s(img, &["url_default"])).or_else(|| s(img, &["urlPre"])).or_else(|| s(img, &["url"])))
        .map(ensure_https);

    // 1. 视频笔记
    if note_type == "video" {
        if let Some(raw) = build_video_info(note, &id, &title, desc, author.as_deref(), cover.as_deref(), page_url) {
            return Ok(Probed::Video {
                info: info_from_json(&raw),
                raw,
                playlist: None,
                extra: vec![],
            });
        }
    }

    // 2. 图文笔记 / 实况照片（Live Photo）
    let mut items = Vec::new();
    for (idx, img) in images.into_iter().flatten().enumerate() {
        let num = format!("{:02}", idx + 1);
        let fallback = s(img, &["urlDefault"])
            .or_else(|| s(img, &["url_default"]))
            .or_else(|| s(img, &["urlPre"]))
            .or_else(|| s(img, &["url"]))
            .map(ensure_https);
        let token = s(img, &["fileId"])
            .or_else(|| s(img, &["file_id"]))
            .map(str::to_string)
            .or_else(|| fallback.as_deref().and_then(extract_image_token));
        let live_url = extract_live_photo_url(img);
        if let Some(tok) = token {
            let clean_url = format!("https://sns-img-bd.xhscdn.com/{tok}");
            // 若原图 CDN 返回 HEIC/WebP/AVIF，实况图或非 JPEG 时备用地址优先提供同尺寸高质量 JPEG，确保 Apple Live Photo 配对与跨端兼容
            let jpg_fallback = format!("https://sns-img-qc.xhscdn.com/{tok}?imageView2/2/format/jpg/q/95");
            let chosen_fallback = if live_url.is_some() {
                jpg_fallback
            } else {
                fallback.clone().unwrap_or(jpg_fallback)
            };
            items.push(GalleryItem {
                url: clean_url,
                fallback_url: Some(chosen_fallback),
                kind: "image".into(),
                name: num.clone(),
            });
        } else if let Some(fb) = fallback {
            items.push(GalleryItem {
                url: fb,
                fallback_url: None,
                kind: "image".into(),
                name: num.clone(),
            });
        }
        // 实况照片动态视频流
        if let Some(live_url) = live_url {
            items.push(GalleryItem {
                url: live_url,
                fallback_url: None,
                kind: "video".into(),
                name: format!("{num}_live"),
            });
        }
    }

    if items.is_empty() {
        return Err(errors::by_code(ErrorCode::NoMedia, page_url, format!("xiaohongshu: no video or image found for {id}")));
    }

    Ok(Probed::Gallery(GalleryInfo {
        title,
        desc: (!desc.is_empty()).then(|| desc.to_string()),
        author,
        thumb: cover,
        site: "小红书".into(),
        page_url: page_url.to_string(),
        referer: Some("https://www.xiaohongshu.com/".into()),
        items,
    }))
}

fn extract_live_photo_url(img: &Value) -> Option<String> {
    let stream = img.get("stream")?.as_object()?;
    for codec in ["h264", "h265", "av1"] {
        let Some(list) = stream.get(codec).and_then(Value::as_array) else { continue };
        for item in list {
            if let Some(u) = item
                .get("backupUrls")
                .or_else(|| item.get("backup_urls"))
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .or_else(|| s(item, &["masterUrl"]).or_else(|| s(item, &["master_url"])))
            {
                if u.starts_with("http") || u.starts_with("//") {
                    return Some(ensure_https(u));
                }
            }
        }
    }
    None
}

fn build_video_info(
    note: &Value,
    id: &str,
    title: &str,
    desc: &str,
    author: Option<&str>,
    cover: Option<&str>,
    page_url: &str,
) -> Option<Value> {
    let video = note.get("video")?;
    let headers = json!({
        "Referer": "https://www.xiaohongshu.com/",
        "User-Agent": UA
    });
    let mut formats: Vec<Value> = Vec::new();
    let mut seen_urls: Vec<String> = Vec::new();

    // 优先 1：originVideoKey 无水印源片
    if let Some(key) = s(video, &["consumer", "originVideoKey"]).or_else(|| s(video, &["consumer", "origin_video_key"])) {
        let url = format!("https://sns-video-bd.xhscdn.com/{}", key.trim_start_matches('/'));
        seen_urls.push(url.clone());
        let mut f = Map::new();
        f.insert("format_id".into(), json!("origin-nowm"));
        f.insert("format_note".into(), json!("无水印原片"));
        f.insert("url".into(), json!(url));
        f.insert("ext".into(), json!("mp4"));
        f.insert("protocol".into(), json!("https"));
        f.insert("vcodec".into(), json!("h264"));
        f.insert("acodec".into(), json!("aac"));
        f.insert("preference".into(), json!(100));
        f.insert("http_headers".into(), headers.clone());
        if let Some(w) = n(video, &["image", "width"]).or_else(|| n(video, &["capa", "width"])).filter(|&x| x > 0) {
            f.insert("width".into(), json!(w));
        }
        if let Some(h) = n(video, &["image", "height"]).or_else(|| n(video, &["capa", "height"])).filter(|&x| x > 0) {
            f.insert("height".into(), json!(h));
        }
        formats.push(Value::Object(f));
    }

    // 优先 2：media.stream.{h264, h265, av1}
    if let Some(stream_map) = video.get("media").and_then(|m| m.get("stream")).and_then(Value::as_object) {
        for (codec_key, arr) in stream_map {
            let Some(list) = arr.as_array() else { continue };
            for (idx, item) in list.iter().enumerate() {
                let raw_url = item
                    .get("backupUrls")
                    .or_else(|| item.get("backup_urls"))
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .or_else(|| s(item, &["masterUrl"]).or_else(|| s(item, &["master_url"])));
                let Some(u) = raw_url.map(ensure_https).filter(|u| u.starts_with("http")) else { continue };
                if seen_urls.contains(&u) {
                    continue;
                }
                seen_urls.push(u.clone());
                let mut f = Map::new();
                let fid = format!("{codec_key}-{idx}");
                f.insert("format_id".into(), json!(fid));
                f.insert("url".into(), json!(u));
                f.insert("ext".into(), json!("mp4"));
                f.insert("protocol".into(), json!("https"));
                f.insert("vcodec".into(), json!(codec_key));
                f.insert("acodec".into(), json!("aac"));
                f.insert("http_headers".into(), headers.clone());
                for (k, val) in [
                    ("width", n(item, &["width"])),
                    ("height", n(item, &["height"])),
                    ("filesize", n(item, &["size"])),
                    ("fps", n(item, &["fps"])),
                ] {
                    if let Some(x) = val.filter(|&x| x > 0) {
                        f.insert(k.into(), json!(x));
                    }
                }
                if let Some(br) = n(item, &["videoBitrate"]).or_else(|| n(item, &["avgBitrate"])).filter(|&x| x > 0) {
                    f.insert("tbr".into(), json!(br as f64 / 1000.0));
                }
                formats.push(Value::Object(f));
            }
        }
    }

    if formats.is_empty() {
        return None;
    }

    let dur = n(video, &["capa", "duration"])
        .or_else(|| n(video, &["media", "video", "duration"]))
        .filter(|&d| d > 0)
        .map(|d| if d > 10000 { d as f64 / 1000.0 } else { d as f64 });

    let mut info = Map::new();
    info.insert("_type".into(), json!("video"));
    info.insert("id".into(), json!(id));
    info.insert("title".into(), json!(title));
    info.insert("description".into(), json!(desc));
    info.insert("webpage_url".into(), json!(page_url));
    info.insert("original_url".into(), json!(page_url));
    info.insert("webpage_url_domain".into(), json!("xiaohongshu.com"));
    info.insert("extractor".into(), json!("XiaoHongShu"));
    info.insert("extractor_key".into(), json!("XiaoHongShu"));
    info.insert("ext".into(), json!("mp4"));
    info.insert("epoch".into(), json!(crate::util::now_ms() / 1000));
    if let Some(d) = dur {
        info.insert("duration".into(), json!(d));
    }
    if let Some(a) = author {
        info.insert("uploader".into(), json!(a));
        info.insert("channel".into(), json!(a));
    }
    if let Some(c) = cover {
        info.insert("thumbnail".into(), json!(c));
    }
    info.insert("formats".into(), Value::Array(formats));
    Some(Value::Object(info))
}

/// 探测小红书笔记：先走直接 HTTP（速度快、支持 CLI/MCP），遇风控或无状态时自动用桌面端看不见的网页读取。
pub async fn probe(
    http: &reqwest::Client,
    url: &str,
    auth: Option<&Auth>,
    note: &(dyn Fn(String) + Send + Sync),
) -> Option<Result<Probed, Failure>> {
    let id = note_id(url)?;
    tracing::info!("小红书 {id}：原生无水印解析 ({url})");

    // 路径 1：直连 HTTP 获取 HTML 中的 window.__INITIAL_STATE__
    let mut req = http
        .get(url)
        .timeout(Duration::from_secs(15))
        .header("User-Agent", UA)
        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
        .header("Referer", "https://www.xiaohongshu.com/");
    if let Some(cookie) = auth.and_then(|a| a.jar().header_for(url)).filter(|c| !c.is_empty()) {
        req = req.header("Cookie", cookie);
    }
    if let Ok(resp) = req.send().await {
        if resp.status().is_success() {
            if let Ok(html) = resp.text().await {
                if let Some(state) = extract_initial_state(&html) {
                    if let Ok(probed) = parse_note(&state, Some(&id), url) {
                        return Some(Ok(probed));
                    }
                }
            }
        }
    }

    // 路径 2：桌面端看不见的网页（复用内置登录窗口中的小红书登录态，自动过签名和前端水合）
    if let Some(reader) = webpage::reader() {
        note(tr!("直连读取小红书受限，改用内置网页读取无水印资源…"));
        let id_clone = id.clone();
        let judge = Box::new(move |api: &str, body: &str| {
            if !api.contains("initial-state") && !api.contains("/api/sns/web/v1/feed") {
                return Verdict::Wait;
            }
            let Ok(v) = serde_json::from_str::<Value>(body) else { return Verdict::Wait };
            if find_note_object(&v, Some(&id_clone)).is_some() {
                Verdict::Take
            } else {
                Verdict::Wait
            }
        });
        if let Ok(seen) = reader.capture(Capture { url: url.to_string(), timeout: PAGE_TIMEOUT, judge }).await {
            if let Some(body) = seen.taken {
                if let Ok(v) = serde_json::from_str::<Value>(&body) {
                    return Some(parse_note(&v, Some(&id), url));
                }
            }
        }
    }

    // 若连原生路径和隐藏网页都未拿到，返回 None 让 yt-dlp 再兜底尝试一次（若也失败会按小红书登录错误提示）
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_note_ids() {
        assert_eq!(note_id("https://www.xiaohongshu.com/explore/66a1b2c3d4e5f60708091011?xsec_token=abc"), Some("66a1b2c3d4e5f60708091011".into()));
        assert_eq!(note_id("https://www.rednote.com/discovery/item/66a1b2c3d4e5f60708091011"), Some("66a1b2c3d4e5f60708091011".into()));
        assert_eq!(note_id("https://www.xiaohongshu.com/user/profile/5a1234/66a1b2c3d4e5f60708091011"), Some("66a1b2c3d4e5f60708091011".into()));
        assert_eq!(note_id("https://www.xiaohongshu.com/explore"), None);
    }

    #[test]
    fn extracts_initial_state_with_undefined() {
        let html = r#"<html><script>window.__INITIAL_STATE__={"note":{"currentNoteId":undefined,"noteDetailMap":{"66a1b2c3d4e5f60708091011":{"note":{"noteId":"66a1b2c3d4e5f60708091011","type":"normal","title":"海边日落","desc":"undefined 文本不该被改","user":{"nickname":"小林"},"imageList":[{"fileId":"1040g0083123abc","urlDefault":"http://sns-webpic-qc.xhscdn.com/2026/abc/1040g0083123abc!nd_dft_wlteh_webp_3","livePhoto":true,"stream":{"h264":[{"masterUrl":"http://sns-video-bd.xhscdn.com/live1.mp4"}]}}]}}}}}</script></html>"#;
        let state = extract_initial_state(html).unwrap();
        let probed = parse_note(&state, Some("66a1b2c3d4e5f60708091011"), "https://www.xiaohongshu.com/explore/66a1b2c3d4e5f60708091011").unwrap();
        let Probed::Gallery(g) = probed else { panic!("expected gallery") };
        assert_eq!(g.title, "海边日落");
        assert_eq!(g.desc.as_deref(), Some("undefined 文本不该被改"));
        assert_eq!(g.items.len(), 2);
        assert_eq!(g.items[0].url, "https://sns-img-bd.xhscdn.com/1040g0083123abc");
        assert_eq!(g.items[0].kind, "image");
        assert_eq!(g.items[1].url, "https://sns-video-bd.xhscdn.com/live1.mp4");
        assert_eq!(g.items[1].kind, "video");
        assert_eq!(g.items[1].name, "01_live");
    }

    #[test]
    fn parses_video_note_with_origin_key() {
        let state = json!({
            "note": {
                "noteDetailMap": {
                    "66a1b2c3d4e5f60708091012": {
                        "note": {
                            "noteId": "66a1b2c3d4e5f60708091012",
                            "type": "video",
                            "title": "极简桌面改造",
                            "desc": "全套好物清单 #桌面",
                            "user": { "nickname": "阿宇" },
                            "imageList": [{ "urlDefault": "http://sns-webpic-qc.xhscdn.com/cover.jpg" }],
                            "video": {
                                "capa": { "duration": 62 },
                                "consumer": { "originVideoKey": "stream/1040g/origin_master.mp4" },
                                "media": {
                                    "stream": {
                                        "h264": [{ "width": 1080, "height": 1920, "videoBitrate": 3200000, "masterUrl": "http://sns-video-bd.xhscdn.com/h264.mp4" }]
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });
        let probed = parse_note(&state, Some("66a1b2c3d4e5f60708091012"), "https://www.xiaohongshu.com/explore/66a1b2c3d4e5f60708091012").unwrap();
        let Probed::Video { raw, info, .. } = probed else { panic!("expected video") };
        assert_eq!(info.title.as_deref(), Some("极简桌面改造"));
        let fmts = raw["formats"].as_array().unwrap();
        assert_eq!(fmts.len(), 2);
        assert_eq!(fmts[0]["format_id"], "origin-nowm");
        assert_eq!(fmts[0]["url"], "https://sns-video-bd.xhscdn.com/stream/1040g/origin_master.mp4");
    }
}
