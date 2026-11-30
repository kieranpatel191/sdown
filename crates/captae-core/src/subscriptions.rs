//! 频道 / UP 主 / RSS 订阅追更系统（持久化在 `<data>/subscriptions.json`）。
//!
//! 支持两类来源：
//! 1. **RSS / Atom 订阅源**（YouTube `/feeds/videos.xml`、RSSHub B站/小红书/抖音/微博源、播客 RSS 等）——纯 Rust 秒级拉取；
//! 2. **频道 / 主页 / 播放列表直链**（YouTube `@handle`、B站 UP 主空间、TikTok/Vimeo 频道等）——调用 `yt-dlp --flat-playlist --playlist-end 15 -J` 增量检查。
//!
//! 特性：
//! - 首次添加默认建立“已见基线”（不把几百条历史旧视频瞬间塞爆队列），可勾选立即抓取最新 1 条；
//! - 去重记录 `seen_ids`（保留最近 500 条），支持开启/关闭“发现新视频自动入队下载”；
//! - 后台定时轮询（每 5 分钟扫描到期订阅），发现新内容发出事件并自动入队。

use crate::model::AddRequest;
use crate::queue::Core;
use crate::tools::Tool;
use crate::util::now_ms;
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const MAX_SEEN: usize = 500;
const MAX_PENDING: usize = 30;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubItem {
    pub id: String,
    pub title: String,
    pub url: String,
    pub thumb: Option<String>,
    pub published_at: Option<String>,
    pub downloaded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subscription {
    pub id: String,
    pub name: String,
    pub url: String,
    /// "rss" 或 "channel"
    pub kind: String,
    pub enabled: bool,
    /// 检查间隔（分钟），最小 15 分钟
    pub interval_mins: u32,
    pub auto_download: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    pub created_at: i64,
    pub last_check: Option<i64>,
    pub last_error: Option<String>,
    #[serde(default)]
    pub seen_ids: Vec<String>,
    #[serde(default)]
    pub recent: Vec<SubItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub sub_id: String,
    pub new_count: usize,
    pub queued: usize,
    pub error: Option<String>,
}

pub fn store_path(data_dir: &Path) -> PathBuf {
    data_dir.join("subscriptions.json")
}

pub fn load_all(data_dir: &Path) -> Vec<Subscription> {
    std::fs::read(store_path(data_dir))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

pub fn save_all(data_dir: &Path, subs: &[Subscription]) -> Result<()> {
    let p = store_path(data_dir);
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(subs)?)?;
    std::fs::rename(tmp, p)?;
    Ok(())
}

static ENTRY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<(?:item|entry)\b[^>]*>(.*?)</(?:item|entry)>").unwrap());
static TAG_TITLE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<title\b[^>]*>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</title>").unwrap());
static TAG_LINK_TEXT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<link\b[^>]*>(?:<!\[CDATA\[)?(https?://[^<\s]+)(?:\]\]>)?</link>").unwrap());
static TAG_LINK_HREF_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?is)<link\b[^>]*href=["'](https?://[^"']+)["'][^>]*>"#).unwrap());
static TAG_ID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<(?:guid|id|yt:videoId)\b[^>]*>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</(?:guid|id|yt:videoId)>").unwrap());
static TAG_PUB_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<(?:pubDate|published|updated)\b[^>]*>(.*?)</(?:pubDate|published|updated)>").unwrap());
static TAG_THUMB_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?is)<media:thumbnail\b[^>]*url=["'](https?://[^"']+)["']"#).unwrap());
static FEED_TITLE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<(?:channel|feed)\b[^>]*>.*?<title\b[^>]*>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</title>").unwrap());

fn unescape_xml(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .trim()
        .to_string()
}

/// 解析 RSS 2.0 或 Atom XML（支持 YouTube Atom、RSSHub、播客 RSS）
pub fn parse_feed_xml(xml: &str) -> (Option<String>, Vec<SubItem>) {
    let feed_title = FEED_TITLE_RE
        .captures(xml)
        .and_then(|c| c.get(1))
        .map(|m| unescape_xml(m.as_str()))
        .filter(|s| !s.is_empty());

    let mut items = Vec::new();
    for cap in ENTRY_RE.captures_iter(xml).take(20) {
        let block = &cap[1];
        let link = TAG_LINK_TEXT_RE
            .captures(block)
            .or_else(|| TAG_LINK_HREF_RE.captures(block))
            .and_then(|c| c.get(1))
            .map(|m| unescape_xml(m.as_str()));
        let Some(url) = link.filter(|u| !u.is_empty()) else { continue };
        let title = TAG_TITLE_RE
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| unescape_xml(m.as_str()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let id = TAG_ID_RE
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| unescape_xml(m.as_str()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.clone());
        let published_at = TAG_PUB_RE
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| unescape_xml(m.as_str()));
        let thumb = TAG_THUMB_RE
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| unescape_xml(m.as_str()));
        items.push(SubItem { id, title, url, thumb, published_at, downloaded: false });
    }
    (feed_title, items)
}

/// 猜测链接是 RSS/Atom 还是频道页
pub fn guess_kind(url: &str) -> &'static str {
    let low = url.to_ascii_lowercase();
    if low.ends_with(".xml")
        || low.ends_with(".rss")
        || low.ends_with(".atom")
        || low.contains("/feeds/")
        || low.contains("rsshub")
        || low.contains("/rss")
        || low.contains("/feed")
    {
        "rss"
    } else {
        "channel"
    }
}

/// 拉取一个订阅源的最新条目（最多 15 条）
pub async fn fetch_latest(core: &Core, url: &str, kind: &str) -> Result<(Option<String>, Vec<SubItem>)> {
    if kind == "rss" {
        let resp = core.http().get(url).send().await?;
        if !resp.status().is_success() {
            return Err(anyhow!("拉取 RSS 失败（HTTP {}）", resp.status().as_u16()));
        }
        let xml = resp.text().await?;
        let parsed = parse_feed_xml(&xml);
        if !parsed.1.is_empty() {
            return Ok(parsed);
        }
        // 不是标准 XML 时回退 yt-dlp 频道抓取
    }

    let tb = core.toolbox();
    let mut cmd = tb.command(Tool::YtDlp)?;
    cmd.args([
        "--flat-playlist",
        "--playlist-end",
        "15",
        "--no-warnings",
        "-J",
        url,
    ]);
    let out = tokio::time::timeout(std::time::Duration::from_secs(60), crate::tools::output(&mut cmd))
        .await
        .map_err(|_| anyhow!("拉取频道列表超时"))??;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(anyhow!("拉取频道失败：{}", err.lines().last().unwrap_or("未知错误")));
    }
    let val: serde_json::Value = serde_json::from_slice(&out.stdout)?;
    let title = val
        .get("title")
        .or_else(|| val.get("uploader"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let mut items = Vec::new();
    if let Some(arr) = val.get("entries").and_then(|v| v.as_array()) {
        for e in arr.iter().take(15) {
            let entry_url = e
                .get("webpage_url")
                .or_else(|| e.get("url"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let Some(mut u) = entry_url else { continue };
            if !u.starts_with("http://") && !u.starts_with("https://") {
                if let Some(id) = e.get("id").and_then(|v| v.as_str()) {
                    if url.contains("youtube.com") || url.contains("youtu.be") {
                        u = format!("https://www.youtube.com/watch?v={id}");
                    }
                }
            }
            let id = e
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| u.clone());
            let t = e
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(&u)
                .to_string();
            let thumb = e
                .get("thumbnail")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .or_else(|| {
                    e.get("thumbnails")
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.last())
                        .and_then(|x| x.get("url"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                });
            let pub_at = e.get("upload_date").and_then(|v| v.as_str()).map(str::to_string);
            items.push(SubItem { id, title: t, url: u, thumb, published_at: pub_at, downloaded: false });
        }
    }
    Ok((title, items))
}

/// 新增订阅：拉取首屏列表，默认把历史条目记为已见（可选择立即下载最新 1 条）
pub async fn add_subscription(
    core: &Core,
    url: String,
    custom_name: Option<String>,
    interval_mins: u32,
    auto_download: bool,
    download_latest_now: bool,
) -> Result<Subscription> {
    let url = url.trim().to_string();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err(anyhow!("请输入完整的频道或 RSS 链接（以 http/https 开头）"));
    }
    let kind = guess_kind(&url).to_string();
    let (fetched_name, mut items) = fetch_latest(core, &url, &kind).await?;
    let name = custom_name
        .filter(|s| !s.trim().is_empty())
        .or(fetched_name)
        .unwrap_or_else(|| crate::detect::short_src(&url));

    let mut seen_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    seen_ids.truncate(MAX_SEEN);

    if download_latest_now {
        if let Some(first) = items.first_mut() {
            let req = AddRequest {
                url: first.url.clone(),
                page_title: Some(first.title.clone()),
                origin: Some("subscription".into()),
                ..Default::default()
            };
            if core.add(req).is_ok() {
                first.downloaded = true;
            }
        }
    }

    let sub = Subscription {
        id: format!("sub-{}", now_ms()),
        name,
        url,
        kind,
        enabled: true,
        interval_mins: interval_mins.max(15),
        auto_download,
        quality: None,
        format: None,
        created_at: now_ms(),
        last_check: Some(now_ms()),
        last_error: None,
        seen_ids,
        recent: items.into_iter().take(MAX_PENDING).collect(),
    };

    let mut all = load_all(&core.paths.data);
    all.retain(|x| x.url != sub.url);
    all.insert(0, sub.clone());
    save_all(&core.paths.data, &all)?;
    Ok(sub)
}

/// 立即检查某一条订阅，返回新发现与自动入队数量
pub async fn check_one(core: &Core, sub_id: &str) -> Result<CheckResult> {
    let mut all = load_all(&core.paths.data);
    let Some(idx) = all.iter().position(|s| s.id == sub_id) else {
        return Err(anyhow!("未找到该订阅"));
    };
    let (url, kind, auto_dl, quality, format, seen_set) = {
        let s = &all[idx];
        (
            s.url.clone(),
            s.kind.clone(),
            s.auto_download,
            s.quality.clone(),
            s.format.clone(),
            s.seen_ids.iter().cloned().collect::<HashSet<String>>(),
        )
    };

    match fetch_latest(core, &url, &kind).await {
        Ok((maybe_name, items)) => {
            let mut new_items = Vec::new();
            let mut queued = 0usize;
            for mut it in items {
                if !seen_set.contains(&it.id) {
                    if auto_dl {
                        let req = AddRequest {
                            url: it.url.clone(),
                            page_title: Some(it.title.clone()),
                            quality: quality.clone(),
                            format: format.clone(),
                            origin: Some("subscription".into()),
                            ..Default::default()
                        };
                        if core.add(req).is_ok() {
                            it.downloaded = true;
                            queued += 1;
                        }
                    }
                    new_items.push(it);
                }
            }
            let new_count = new_items.len();
            let s = &mut all[idx];
            if let Some(n) = maybe_name {
                if s.name.is_empty() || s.name.starts_with("http") {
                    s.name = n;
                }
            }
            s.last_check = Some(now_ms());
            s.last_error = None;
            for it in new_items.into_iter().rev() {
                s.seen_ids.insert(0, it.id.clone());
                s.recent.insert(0, it);
            }
            s.seen_ids.truncate(MAX_SEEN);
            s.recent.truncate(MAX_PENDING);
            save_all(&core.paths.data, &all)?;
            Ok(CheckResult { sub_id: sub_id.to_string(), new_count, queued, error: None })
        }
        Err(e) => {
            let msg = e.to_string();
            all[idx].last_check = Some(now_ms());
            all[idx].last_error = Some(msg.clone());
            let _ = save_all(&core.paths.data, &all);
            Ok(CheckResult { sub_id: sub_id.to_string(), new_count: 0, queued: 0, error: Some(msg) })
        }
    }
}

/// 扫描所有到期的启用订阅
pub async fn check_due(core: &Core) -> Vec<CheckResult> {
    let all = load_all(&core.paths.data);
    let now = now_ms();
    let mut results = Vec::new();
    for s in all {
        if !s.enabled {
            continue;
        }
        let interval_ms = (s.interval_mins.max(15) as i64) * 60 * 1000;
        let due = s.last_check.map(|t| now - t >= interval_ms).unwrap_or(true);
        if due {
            if let Ok(r) = check_one(core, &s.id).await {
                results.push(r);
            }
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_youtube_atom_feed() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
          <title>Blender Official</title>
          <entry>
            <id>yt:video:abc123</id>
            <title>Big Buck Bunny &amp; Friends</title>
            <link rel="alternate" href="https://www.youtube.com/watch?v=abc123"/>
            <published>2026-11-28T10:00:00+00:00</published>
            <media:thumbnail url="https://i.ytimg.com/vi/abc123/hqdefault.jpg"/>
          </entry>
        </feed>"#;
        let (name, items) = parse_feed_xml(xml);
        assert_eq!(name.as_deref(), Some("Blender Official"));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "Big Buck Bunny & Friends");
        assert_eq!(items[0].url, "https://www.youtube.com/watch?v=abc123");
        assert_eq!(items[0].thumb.as_deref(), Some("https://i.ytimg.com/vi/abc123/hqdefault.jpg"));
    }

    #[test]
    fn parse_rss2_feed() {
        let xml = r#"<rss><channel><title>Tech Feed</title>
        <item><title><![CDATA[Episode 42]]></title><link>https://example.com/ep42</link><guid>ep-42</guid></item>
        </channel></rss>"#;
        let (name, items) = parse_feed_xml(xml);
        assert_eq!(name.as_deref(), Some("Tech Feed"));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "ep-42");
        assert_eq!(items[0].title, "Episode 42");
    }

    #[test]
    fn kind_detection() {
        assert_eq!(guess_kind("https://www.youtube.com/feeds/videos.xml?channel_id=UC123"), "rss");
        assert_eq!(guess_kind("https://rsshub.app/bilibili/user/video/12345"), "rss");
        assert_eq!(guess_kind("https://www.youtube.com/@mkbhd"), "channel");
    }
}
