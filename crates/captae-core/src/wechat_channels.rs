//! 微信视频号（WeChat Channels）：
//! 1. 纯 Rust ISAAC-64 异或解密引擎（解密视频前 131,072 字节 / 128 KB，零外部依赖）
//! 2. 捕获媒体对象解析（兼容代理注入捕获与 `finder-preview/api/feed/get_feed_info`）
//! 3. 分享链接（`weixin.qq.com/sph/...`）双步直连解析（依赖内置登录窗口中的腾讯元宝登录态），
//!    未登录元宝时给出可一键跳转到「视频号捕获代理」或「登录腾讯元宝」的清晰指引。

use crate::engine::ytdlp::Probed;
use crate::errors::{ErrorCode, Failure};
use crate::login::{Auth, Cookie};
use crate::tr;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 微信视频号默认加密头部长度：131,072 字节（128 KB）
pub const DEFAULT_ENC_LEN: u64 = 131_072;

// ------------------------------------------------------------------ ISAAC-64 解密引擎

/// 微信视频号使用的 ISAAC-64 伪随机数生成器上下文。
/// 密钥流每 8 字节以大端序（Big-Endian）与密文前 `enc_len` 字节逐字节异或。
#[derive(Clone)]
pub struct Isaac64 {
    rand_cnt: usize,
    seed: [u64; 256],
    mm: [u64; 256],
    aa: u64,
    bb: u64,
    cc: u64,
}

impl Isaac64 {
    /// 使用视频号 `decode_key`（u64）初始化 ISAAC-64 密钥流生成器。
    pub fn new(enc_key: u64) -> Self {
        let mut ctx = Self {
            rand_cnt: 255,
            seed: [0u64; 256],
            mm: [0u64; 256],
            aa: 0,
            bb: 0,
            cc: 0,
        };
        ctx.init(enc_key);
        ctx
    }

    fn init(&mut self, enc_key: u64) {
        const GOLDEN: u64 = 0x9e37_79b9_7f4a_7c13;
        let (mut a, mut b, mut c, mut d) = (GOLDEN, GOLDEN, GOLDEN, GOLDEN);
        let (mut e, mut f, mut g, mut h) = (GOLDEN, GOLDEN, GOLDEN, GOLDEN);

        self.seed[0] = enc_key;
        for i in 1..256 {
            self.seed[i] = 0;
        }

        for _ in 0..4 {
            mix(&mut a, &mut b, &mut c, &mut d, &mut e, &mut f, &mut g, &mut h);
        }

        for i in (0..256).step_by(8) {
            a = a.wrapping_add(self.seed[i]);
            b = b.wrapping_add(self.seed[i + 1]);
            c = c.wrapping_add(self.seed[i + 2]);
            d = d.wrapping_add(self.seed[i + 3]);
            e = e.wrapping_add(self.seed[i + 4]);
            f = f.wrapping_add(self.seed[i + 5]);
            g = g.wrapping_add(self.seed[i + 6]);
            h = h.wrapping_add(self.seed[i + 7]);
            mix(&mut a, &mut b, &mut c, &mut d, &mut e, &mut f, &mut g, &mut h);
            self.mm[i] = a;
            self.mm[i + 1] = b;
            self.mm[i + 2] = c;
            self.mm[i + 3] = d;
            self.mm[i + 4] = e;
            self.mm[i + 5] = f;
            self.mm[i + 6] = g;
            self.mm[i + 7] = h;
        }

        for i in (0..256).step_by(8) {
            a = a.wrapping_add(self.mm[i]);
            b = b.wrapping_add(self.mm[i + 1]);
            c = c.wrapping_add(self.mm[i + 2]);
            d = d.wrapping_add(self.mm[i + 3]);
            e = e.wrapping_add(self.mm[i + 4]);
            f = f.wrapping_add(self.mm[i + 5]);
            g = g.wrapping_add(self.mm[i + 6]);
            h = h.wrapping_add(self.mm[i + 7]);
            mix(&mut a, &mut b, &mut c, &mut d, &mut e, &mut f, &mut g, &mut h);
            self.mm[i] = a;
            self.mm[i + 1] = b;
            self.mm[i + 2] = c;
            self.mm[i + 3] = d;
            self.mm[i + 4] = e;
            self.mm[i + 5] = f;
            self.mm[i + 6] = g;
            self.mm[i + 7] = h;
        }

        self.isaac64();
    }

    fn isaac64(&mut self) {
        self.cc = self.cc.wrapping_add(1);
        self.bb = self.bb.wrapping_add(self.cc);

        for i in 0..256 {
            match i % 4 {
                0 => self.aa = !(self.aa ^ (self.aa << 21)),
                1 => self.aa ^= self.aa >> 5,
                2 => self.aa ^= self.aa << 12,
                _ => self.aa ^= self.aa >> 33,
            }
            self.aa = self.aa.wrapping_add(self.mm[(i + 128) & 0xff]);
            let x = self.mm[i];
            let y = self.mm[((x >> 3) & 0xff) as usize].wrapping_add(self.aa).wrapping_add(self.bb);
            self.mm[i] = y;
            self.bb = self.mm[((y >> 11) & 0xff) as usize].wrapping_add(x);
            self.seed[i] = self.bb;
        }
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let result = self.seed[self.rand_cnt];
        if self.rand_cnt == 0 {
            self.isaac64();
            self.rand_cnt = 255;
        } else {
            self.rand_cnt -= 1;
        }
        result
    }
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn mix(a: &mut u64, b: &mut u64, c: &mut u64, d: &mut u64, e: &mut u64, f: &mut u64, g: &mut u64, h: &mut u64) {
    *a = a.wrapping_sub(*e);
    *f ^= *h >> 9;
    *h = h.wrapping_add(*a);
    *b = b.wrapping_sub(*f);
    *g ^= *a << 9;
    *a = a.wrapping_add(*b);
    *c = c.wrapping_sub(*g);
    *h ^= *b >> 23;
    *b = b.wrapping_add(*c);
    *d = d.wrapping_sub(*h);
    *a ^= *c << 15;
    *c = c.wrapping_add(*d);
    *e = e.wrapping_sub(*a);
    *b ^= *d >> 14;
    *d = d.wrapping_add(*e);
    *f = f.wrapping_sub(*b);
    *c ^= *e << 20;
    *e = e.wrapping_add(*f);
    *g = g.wrapping_sub(*c);
    *d ^= *f >> 17;
    *f = f.wrapping_add(*g);
    *h = h.wrapping_sub(*d);
    *e ^= *g << 14;
    *g = g.wrapping_add(*h);
}

/// 解析字符串形式的 `decode_key`（支持十进制或 `0x` 十六进制）。
pub fn parse_decode_key(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.is_empty() || s == "0" {
        return None;
    }
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u64::from_str_radix(hex, 16).ok().filter(|&k| k != 0)
    } else {
        s.parse::<u64>().ok().filter(|&k| k != 0)
    }
}

/// 原地解密一段位于文件起始位置（offset = 0）的数据缓冲区。
pub fn decrypt_bytes(data: &mut [u8], key: u64, enc_len: usize) {
    decrypt_slice_at_offset(data, 0, key, enc_len as u64);
}

/// 原地解密位于任意文件偏移 `offset` 的数据切片（支持流式分段或 Range 续传）。
pub fn decrypt_slice_at_offset(data: &mut [u8], offset: u64, key: u64, enc_len: u64) {
    if data.is_empty() || enc_len == 0 || offset >= enc_len {
        return;
    }
    let to_decrypt = (data.len() as u64).min(enc_len - offset) as usize;
    let mut isaac = Isaac64::new(key);
    let skip_blocks = offset / 8;
    for _ in 0..skip_blocks {
        let _ = isaac.next_u64();
    }
    let mut ks = isaac.next_u64().to_be_bytes();
    let mut ks_pos = (offset % 8) as usize;
    for byte in &mut data[..to_decrypt] {
        if ks_pos >= 8 {
            ks = isaac.next_u64().to_be_bytes();
            ks_pos = 0;
        }
        *byte ^= ks[ks_pos];
        ks_pos += 1;
    }
}

/// 原地解密本地视频号文件（仅读写前 `enc_len` 字节，毫秒级完成，不复制整部视频）。
pub fn decrypt_file_in_place(path: &Path, key: u64, enc_len: u64) -> Result<usize> {
    let limit = if enc_len == 0 { DEFAULT_ENC_LEN } else { enc_len };
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .with_context(|| format!("打开待解密视频失败：{}", path.display()))?;
    let file_len = file.metadata()?.len();
    let n = file_len.min(limit) as usize;
    if n == 0 {
        return Ok(0);
    }
    let mut buf = vec![0u8; n];
    file.read_exact(&mut buf)?;
    // 若文件开头已是标准 MP4 ftyp box，说明该流本来就未加密，跳过异或以免破坏原文件
    if buf.len() >= 8 && &buf[4..8] == b"ftyp" {
        tracing::info!("视频号文件 {} 头部已是明文 MP4（ftyp），跳过解密", path.display());
        return Ok(0);
    }
    decrypt_bytes(&mut buf, key, n);
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&buf)?;
    file.flush()?;
    Ok(n)
}

/// 读取加密文件，解密后写入新的目标路径。
pub fn decrypt_file(input: &Path, output: &Path, key: u64, enc_len: u64) -> Result<()> {
    let limit = if enc_len == 0 { DEFAULT_ENC_LEN } else { enc_len };
    let mut src = std::fs::File::open(input).with_context(|| format!("打开输入文件失败：{}", input.display()))?;
    let mut dst = std::fs::File::create(output).with_context(|| format!("创建输出文件失败：{}", output.display()))?;
    let mut offset = 0u64;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = src.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if offset < limit {
            decrypt_slice_at_offset(&mut buf[..n], offset, key, limit);
        }
        dst.write_all(&buf[..n])?;
        offset += n as u64;
    }
    dst.flush()?;
    Ok(())
}

// ------------------------------------------------------------------ 媒体信息与清晰度模型

/// 微信视频号的一档清晰度规格
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelsSpec {
    pub file_format: String,
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub bitrate: u64,
    pub size: Option<u64>,
    pub coding_format: String,
}

/// 捕获或解析到的微信视频号作品
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelsFeed {
    pub id: String,
    pub title: String,
    pub author: String,
    pub cover: Option<String>,
    pub duration_ms: u64,
    pub size: Option<u64>,
    pub url: String,
    pub url_token: String,
    pub decode_key: Option<String>,
    pub enc_len: u64,
    pub specs: Vec<ChannelsSpec>,
    pub captured_at: i64,
    /// "proxy" | "share_url" | "manual"
    pub source: String,
}

impl ChannelsFeed {
    /// 拼出可直接下载的完整媒体 URL（可指定某档 `file_format` 如 `xWT111`）
    pub fn download_url(&self, spec_format: Option<&str>) -> String {
        let mut base = join_url_token(&self.url, &self.url_token);
        if let Some(fmt) = spec_format.filter(|s| !s.is_empty()) {
            let sep = if base.contains('?') { '&' } else { '?' };
            if !base.contains("X-snsvideoflag=") {
                base.push(sep);
                base.push_str("X-snsvideoflag=");
                base.push_str(fmt);
            }
        }
        base
    }
}

/// 把视频号 `url` 和 `urlToken` 拼成完整下载链接。
pub fn join_url_token(url: &str, token: &str) -> String {
    let u = url.trim();
    let t = token.trim();
    if t.is_empty() || u.contains(t) {
        return u.to_string();
    }
    if t.starts_with('&') || t.starts_with('?') {
        if u.contains('?') {
            format!("{u}&{}", t.trim_start_matches(['?', '&']))
        } else {
            format!("{u}?{}", t.trim_start_matches(['?', '&']))
        }
    } else if u.contains('?') {
        format!("{u}{t}")
    } else {
        format!("{u}?{t}")
    }
}

fn jstr<'a>(v: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter().try_fold(v, |cur, k| cur.get(*k))?.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn ju64(v: &Value, path: &[&str]) -> Option<u64> {
    let x = path.iter().try_fold(v, |cur, k| cur.get(*k))?;
    x.as_u64()
        .or_else(|| x.as_i64().filter(|&n| n >= 0).map(|n| n as u64))
        .or_else(|| x.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
}

fn spec_label(width: u32, height: u32, coding: &str, fmt: &str) -> String {
    let short = width.min(height);
    let res = if short >= 2100 {
        "4K".to_string()
    } else if short >= 1400 {
        "2K".to_string()
    } else if short >= 1000 {
        "1080p".to_string()
    } else if short >= 700 {
        "720p".to_string()
    } else if short > 0 {
        format!("{short}p")
    } else {
        fmt.to_string()
    };
    if coding.is_empty() {
        res
    } else {
        format!("{res} · {}", coding.to_uppercase())
    }
}

/// 从视频号 `get_feed_info` / `FinderGetCommentDetail` / 代理注入上报的 JSON 中提取视频作品。
pub fn parse_feed_json(v: &Value, source: &str) -> Option<ChannelsFeed> {
    // 1. 代理注入简化格式：{ id, title, author, cover, url, urlToken, decodeKey, size, duration, spec }
    if let Some(url) = jstr(v, &["url"]) {
        if url.starts_with("http") {
            let id = jstr(v, &["id"])
                .or_else(|| jstr(v, &["objectId"]))
                .map(str::to_string)
                .unwrap_or_else(|| format!("wx-{}", crate::util::now_ms()));
            let title = jstr(v, &["title"])
                .or_else(|| jstr(v, &["description"]))
                .unwrap_or("微信视频号视频")
                .chars()
                .take(80)
                .collect::<String>();
            let author = jstr(v, &["author"])
                .or_else(|| jstr(v, &["nickname"]))
                .unwrap_or("")
                .to_string();
            let cover = jstr(v, &["cover"]).or_else(|| jstr(v, &["coverUrl"])).map(str::to_string);
            let url_token = jstr(v, &["urlToken"]).or_else(|| jstr(v, &["url_token"])).unwrap_or("").to_string();
            let decode_key = jstr(v, &["decodeKey"])
                .or_else(|| jstr(v, &["decode_key"]))
                .or_else(|| jstr(v, &["key"]))
                .map(str::to_string)
                .or_else(|| ju64(v, &["decodeKey"]).or_else(|| ju64(v, &["decode_key"])).map(|k| k.to_string()))
                .filter(|k| parse_decode_key(k).is_some());
            let duration_ms = ju64(v, &["durationMs"]).or_else(|| ju64(v, &["duration"])).unwrap_or(0);
            let size = ju64(v, &["size"]).or_else(|| ju64(v, &["fileSize"]));
            let enc_len = ju64(v, &["encLen"]).or_else(|| ju64(v, &["enc_len"])).filter(|&n| n > 0).unwrap_or(DEFAULT_ENC_LEN);
            let specs = parse_specs(v.get("spec").or_else(|| v.get("specs")));
            return Some(ChannelsFeed {
                id,
                title,
                author,
                cover,
                duration_ms,
                size,
                url: url.to_string(),
                url_token,
                decode_key,
                enc_len,
                specs,
                captured_at: crate::util::now_ms(),
                source: source.to_string(),
            });
        }
    }

    // 2. 官方 finder-preview/api/feed/get_feed_info 结构：
    // { errCode: 0, data: { feedInfo: { description, videoUrl, coverUrl, duration, h264VideoInfo: { videoUrl }, h265VideoInfo: { videoUrl } }, authorInfo: { nickname } } }
    if let Some(fi) = v.get("data").and_then(|d| d.get("feedInfo")).or_else(|| v.get("feedInfo")) {
        let h264_url = jstr(fi, &["h264VideoInfo", "videoUrl"]);
        let direct_url = jstr(fi, &["videoUrl"]);
        let h265_url = jstr(fi, &["h265VideoInfo", "videoUrl"]);
        let chosen_url = h264_url.or(direct_url).or(h265_url);
        if let Some(url) = chosen_url.filter(|u| u.starts_with("http")) {
            let id = jstr(fi, &["id"])
                .or_else(|| jstr(fi, &["objectId"]))
                .or_else(|| jstr(fi, &["exportId"]))
                .or_else(|| jstr(v, &["data", "exportId"]))
                .map(str::to_string)
                .unwrap_or_else(|| format!("wx-{}", crate::util::now_ms()));
            let raw_desc = jstr(fi, &["description"]).or_else(|| jstr(fi, &["title"])).unwrap_or("");
            let title = clean_title(raw_desc, &id);
            let author = jstr(v, &["data", "authorInfo", "nickname"])
                .or_else(|| jstr(fi, &["authorInfo", "nickname"]))
                .or_else(|| jstr(fi, &["nickname"]))
                .unwrap_or("")
                .to_string();
            let cover = jstr(fi, &["coverUrl"])
                .or_else(|| jstr(fi, &["thumbUrl"]))
                .or_else(|| jstr(fi, &["h264VideoInfo", "coverUrl"]))
                .map(str::to_string);
            let duration_ms = ju64(fi, &["durationMs"])
                .or_else(|| ju64(fi, &["videoPlayLenMs"]))
                .or_else(|| ju64(fi, &["videoPlayLen"]).map(|s| s * 1000))
                .or_else(|| {
                    ju64(fi, &["duration"]).map(|d| if d > 0 && d < 3600 { d * 1000 } else { d })
                })
                .unwrap_or(0);
            let size = ju64(fi, &["h264VideoInfo", "fileSize"])
                .or_else(|| ju64(fi, &["fileSize"]))
                .or_else(|| ju64(fi, &["size"]));
            let decode_key = jstr(fi, &["decodeKey"])
                .or_else(|| jstr(fi, &["decode_key"]))
                .or_else(|| jstr(fi, &["h264VideoInfo", "decodeKey"]))
                .map(str::to_string)
                .or_else(|| ju64(fi, &["decodeKey"]).map(|k| k.to_string()))
                .filter(|k| parse_decode_key(k).is_some());
            return Some(ChannelsFeed {
                id,
                title,
                author,
                cover,
                duration_ms,
                size,
                url: url.to_string(),
                url_token: String::new(),
                decode_key,
                enc_len: DEFAULT_ENC_LEN,
                specs: Vec::new(),
                captured_at: crate::util::now_ms(),
                source: source.to_string(),
            });
        }
    }

    // 3. 微信原生桌面 API 结构：{ data: { object: { id, objectDesc: { description, media: [...] }, contact: { nickname } } } }
    let obj = v
        .get("data")
        .and_then(|d| d.get("object").or_else(|| d.get("feed")).or(Some(d)))
        .or_else(|| v.get("object"))
        .unwrap_or(v);
    let desc_obj = obj.get("objectDesc").or_else(|| obj.get("object_desc"))?;
    let media = desc_obj.get("media")?.as_array()?.first()?;
    let url = jstr(media, &["url"])?;
    let url_token = jstr(media, &["urlToken"]).or_else(|| jstr(media, &["url_token"])).unwrap_or("").to_string();
    let decode_key = jstr(media, &["decodeKey"])
        .or_else(|| jstr(media, &["decode_key"]))
        .map(str::to_string)
        .or_else(|| ju64(media, &["decodeKey"]).or_else(|| ju64(media, &["decode_key"])).map(|k| k.to_string()))
        .filter(|k| parse_decode_key(k).is_some());
    let id = jstr(obj, &["id"])
        .or_else(|| jstr(obj, &["objectId"]))
        .or_else(|| jstr(obj, &["exportId"]))
        .map(str::to_string)
        .unwrap_or_else(|| format!("wx-{}", crate::util::now_ms()));
    let raw_desc = jstr(desc_obj, &["description"]).unwrap_or("");
    let title = clean_title(raw_desc, &id);
    let author = jstr(obj, &["contact", "nickname"])
        .or_else(|| jstr(obj, &["nickname"]))
        .unwrap_or("")
        .to_string();
    let cover = jstr(media, &["coverUrl"])
        .or_else(|| jstr(media, &["thumbUrl"]))
        .or_else(|| jstr(media, &["fullThumbUrl"]))
        .map(str::to_string);
    let duration_ms = ju64(media, &["videoPlayLen"]).map(|s| s * 1000).or_else(|| ju64(media, &["videoPlayLenMs"])).unwrap_or(0);
    let size = ju64(media, &["fileSize"]);
    let specs = parse_specs(media.get("spec"));
    Some(ChannelsFeed {
        id,
        title,
        author,
        cover,
        duration_ms,
        size,
        url: url.to_string(),
        url_token,
        decode_key,
        enc_len: DEFAULT_ENC_LEN,
        specs,
        captured_at: crate::util::now_ms(),
        source: source.to_string(),
    })
}

fn parse_specs(v: Option<&Value>) -> Vec<ChannelsSpec> {
    let mut out = Vec::new();
    for s in v.and_then(Value::as_array).into_iter().flatten() {
        let fmt = jstr(s, &["fileFormat"]).or_else(|| jstr(s, &["file_format"])).unwrap_or("").to_string();
        if fmt.is_empty() {
            continue;
        }
        let width = ju64(s, &["width"]).unwrap_or(0) as u32;
        let height = ju64(s, &["height"]).unwrap_or(0) as u32;
        let bitrate = ju64(s, &["bitRate"]).or_else(|| ju64(s, &["bitrate"])).unwrap_or(0);
        let size = ju64(s, &["fileSize"]).or_else(|| ju64(s, &["size"]));
        let coding = jstr(s, &["codingFormat"]).or_else(|| jstr(s, &["coding_format"])).unwrap_or("").to_string();
        let label = spec_label(width, height, &coding, &fmt);
        out.push(ChannelsSpec {
            file_format: fmt,
            label,
            width,
            height,
            bitrate,
            size,
            coding_format: coding,
        });
    }
    out.sort_by(|a, b| b.width.min(b.height).cmp(&a.width.min(a.height)).then_with(|| b.bitrate.cmp(&a.bitrate)));
    out
}

fn clean_title(desc: &str, fallback_id: &str) -> String {
    let first_line = desc.lines().next().unwrap_or("").trim();
    let trimmed = first_line.split('#').next().unwrap_or(first_line).trim();
    let t = if trimmed.is_empty() { first_line } else { trimmed };
    if t.is_empty() {
        format!("微信视频号_{fallback_id}")
    } else if t.chars().count() > 72 {
        format!("{}...", t.chars().take(69).collect::<String>())
    } else {
        t.to_string()
    }
}

// ------------------------------------------------------------------ 腾讯元宝 Cookie 规范化与本地兜底存储

const YUANBAO_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

pub fn yuanbao_cookie_path(data_dir: &Path) -> PathBuf {
    data_dir.join("yuanbao-cookie.txt")
}

/// 从 Cookie 请求头里提取某个字段的值（不打印日志）。
pub fn extract_cookie_value(cookie: &str, name: &str) -> Option<String> {
    for part in cookie.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim().eq_ignore_ascii_case(name) {
                let val = v.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

/// 规范化手动粘贴的腾讯元宝 Cookie（支持直接粘贴 DevTools 里的整段 Cookie / `Cookie: ...` 头）。
/// 校验必须包含 `hy_user` 和 `hy_token`，若缺 `hy_source` 自动补 `web`。
pub fn normalize_yuanbao_cookie(raw: &str) -> std::result::Result<String, String> {
    let cleaned = raw.trim();
    let cleaned = cleaned
        .strip_prefix("Cookie:")
        .or_else(|| cleaned.strip_prefix("cookie:"))
        .unwrap_or(cleaned)
        .trim()
        .trim_matches('"')
        .trim_matches('\'');
    if cleaned.is_empty() {
        return Err("请先粘贴腾讯元宝 Cookie".into());
    }
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for seg in cleaned.split([';', '\n', '\r']) {
        let s = seg.trim();
        if let Some((k, v)) = s.split_once('=') {
            let key = k.trim();
            let val = v.trim();
            if !key.is_empty() && !val.is_empty() {
                map.insert(key.to_string(), val.to_string());
            }
        }
    }
    let hy_user = map.get("hy_user").cloned().unwrap_or_default();
    let hy_token = map.get("hy_token").cloned().unwrap_or_default();
    if hy_user.is_empty() || hy_token.is_empty() {
        return Err("Cookie 缺少必需的 hy_user 或 hy_token，请在登录 yuanbao.tencent.com 后复制完整的 Cookie".into());
    }
    let hy_source = map.get("hy_source").cloned().unwrap_or_else(|| "web".to_string());
    let mut out = vec![
        format!("hy_source={hy_source}"),
        format!("hy_user={hy_user}"),
        format!("hy_token={hy_token}"),
    ];
    for (k, v) in map {
        if !matches!(k.as_str(), "hy_source" | "hy_user" | "hy_token") {
            out.push(format!("{k}={v}"));
        }
    }
    Ok(out.join("; "))
}

/// 把 `k=v; k2=v2` 格式的元宝 Cookie 字符串转成 `login::Cookie` 列表供 `Auth` 使用。
pub fn parse_yuanbao_cookies(cookie_str: &str) -> Vec<Cookie> {
    let mut out = Vec::new();
    for seg in cookie_str.split(';') {
        if let Some((k, v)) = seg.trim().split_once('=') {
            let name = k.trim();
            let value = v.trim();
            if !name.is_empty() && !value.is_empty() {
                out.push(Cookie {
                    name: name.to_string(),
                    value: value.to_string(),
                    domain: ".yuanbao.tencent.com".to_string(),
                    path: "/".to_string(),
                    secure: true,
                    http_only: false,
                    host_only: false,
                    expires: None,
                });
            }
        }
    }
    out
}

pub fn load_manual_yuanbao_cookie(data_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(yuanbao_cookie_path(data_dir)).ok()?;
    normalize_yuanbao_cookie(&raw).ok()
}

pub fn save_manual_yuanbao_cookie(data_dir: &Path, raw: &str) -> std::result::Result<String, String> {
    let normalized = normalize_yuanbao_cookie(raw)?;
    let path = yuanbao_cookie_path(data_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("保存元宝 Cookie 失败：{e}"))?;
        f.write_all(normalized.as_bytes()).map_err(|e| format!("保存元宝 Cookie 失败：{e}"))?;
    }
    #[cfg(not(unix))]
    std::fs::write(&path, &normalized).map_err(|e| format!("保存元宝 Cookie 失败：{e}"))?;
    crate::probe::clear_cache();
    Ok(normalized)
}

pub fn clear_manual_yuanbao_cookie(data_dir: &Path) -> bool {
    crate::probe::clear_cache();
    let path = yuanbao_cookie_path(data_dir);
    if path.exists() {
        std::fs::remove_file(path).is_ok()
    } else {
        false
    }
}

// ------------------------------------------------------------------ 分享链接解析（元宝 + finder-preview）

fn generate_rid() -> String {
    let ts = crate::util::now_ms() / 1000;
    let r: u32 = rand::random();
    format!("{ts:x}-{r:08x}")
}

/// 解析微信视频号分享链接（`https://weixin.qq.com/sph/...`）：
/// 1. 使用内置登录窗口或手动导入的腾讯元宝（`yuanbao.tencent.com`）登录态，两步请求官方预览接口获取无水印直链 MP4
/// 2. 未登录或登录态过期时返回 `ErrorCode::NeedLogin`（`site = "腾讯元宝"`, `reason = "wechat_channels"`），界面提供一键微信扫码登录并自动重试
pub async fn probe_share_url(
    http: &reqwest::Client,
    url: &str,
    auth: Option<&Auth>,
    note: &(dyn Fn(String) + Send + Sync),
) -> std::result::Result<Probed, Failure> {
    let yuanbao_cookie = auth
        .and_then(|a| a.jar().header_for("https://yuanbao.tencent.com/api/weixin/get_parse_result"))
        .filter(|c| !c.is_empty());

    let Some(cookie) = yuanbao_cookie else {
        return Err(Failure::new(
            ErrorCode::NeedLogin,
            "下载微信视频号分享链接需要先扫码登录一次「腾讯元宝」".to_string(),
            format!("wechat channels share url requires yuanbao login: {url}"),
        )
        .with_site("腾讯元宝")
        .with_reason("wechat_channels")
        .with_brief("请先登录腾讯元宝"));
    };

    note(tr!("正在通过已登录的腾讯元宝解析微信视频号分享链接…"));
    let parse_body = serde_json::json!({
        "type": "video_channel_url",
        "url": url,
        "scene": 1
    });
    let mut req = http
        .post("https://yuanbao.tencent.com/api/weixin/get_parse_result")
        .timeout(Duration::from_secs(20))
        .header("Accept", "application/json, text/plain, */*")
        .header("Content-Type", "application/json")
        .header("Origin", "https://yuanbao.tencent.com")
        .header("Referer", "https://yuanbao.tencent.com/")
        .header("User-Agent", YUANBAO_UA)
        .header("x-source", "web")
        .header("x-platform", "mac")
        .header("x-language", "zh-CN")
        .header("x-requested-with", "XMLHttpRequest")
        .header("Cookie", &cookie);
    if let Some(hy_user) = extract_cookie_value(&cookie, "hy_user") {
        req = req.header("t-userid", &hy_user).header("x-id", &hy_user);
    }

    let resp = req
        .json(&parse_body)
        .send()
        .await
        .map_err(|e| crate::errors::from_reqwest(&e, url))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(Failure::new(
            ErrorCode::NeedLogin,
            "腾讯元宝登录已过期，请重新扫码登录腾讯元宝".to_string(),
            format!("yuanbao HTTP {}: {}", status.as_u16(), text.chars().take(240).collect::<String>()),
        )
        .with_site("腾讯元宝")
        .with_reason("wechat_channels")
        .with_brief("请重新登录腾讯元宝"));
    }

    let parsed: Value = serde_json::from_str(&text).map_err(|e| {
        Failure::new(
            ErrorCode::NeedLogin,
            "腾讯元宝返回异常（登录态可能已失效），请重新扫码登录腾讯元宝".to_string(),
            format!("yuanbao parse JSON error: {e}: {}", text.chars().take(240).collect::<String>()),
        )
        .with_site("腾讯元宝")
        .with_reason("wechat_channels")
    })?;

    let playable = jstr(&parsed, &["data", "playable_url"]).unwrap_or("");
    let mut general_token = String::new();
    let mut export_id = jstr(&parsed, &["data", "wx_export_id"]).unwrap_or("").to_string();
    if let Ok(pu) = url::Url::parse(playable) {
        for (k, v) in pu.query_pairs() {
            if k == "token" && !v.is_empty() {
                general_token = v.into_owned();
            } else if k == "eid" && !v.is_empty() {
                export_id = v.into_owned();
            }
        }
    }

    let api_code = parsed.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
    if api_code != 0 || general_token.is_empty() || export_id.is_empty() {
        return Err(Failure::new(
            ErrorCode::NeedLogin,
            tr!("腾讯元宝未返回视频号预览令牌（登录态可能已过期），请重新登录腾讯元宝或使用「视频号捕获」代理"),
            format!("yuanbao code={api_code} missing token/eid: {}", text.chars().take(240).collect::<String>()),
        )
        .with_site("腾讯元宝")
        .with_reason("wechat_channels")
        .with_brief("请重新登录腾讯元宝"));
    }

    let rid = generate_rid();
    let feed_api = format!(
        "https://channels.weixin.qq.com/finder-preview/api/feed/get_feed_info?_rid={rid}&_pageUrl=https%3A%2F%2Fchannels.weixin.qq.com%2Ffinder-preview%2Fpages%2Ffeed"
    );
    let referer = if playable.starts_with("http://") || playable.starts_with("https://") {
        playable.to_string()
    } else {
        format!(
            "https://channels.weixin.qq.com/finder-preview/pages/feed?entry_card_type=48&comment_scene=39&appid=0&token={}&entry_scene=0&eid={}",
            url::form_urlencoded::byte_serialize(general_token.as_bytes()).collect::<String>(),
            url::form_urlencoded::byte_serialize(export_id.as_bytes()).collect::<String>(),
        )
    };
    let feed_resp = http
        .post(&feed_api)
        .timeout(Duration::from_secs(20))
        .header("Accept", "application/json, text/plain, */*")
        .header("Content-Type", "application/json")
        .header("Origin", "https://channels.weixin.qq.com")
        .header("Referer", &referer)
        .header("User-Agent", YUANBAO_UA)
        .json(&serde_json::json!({
            "baseReq": { "generalToken": general_token },
            "exportId": export_id
        }))
        .send()
        .await
        .map_err(|e| crate::errors::from_reqwest(&e, url))?;

    let feed_text = feed_resp.text().await.unwrap_or_default();
    let feed_val: Value = serde_json::from_str(&feed_text).map_err(|e| {
        Failure::new(
            ErrorCode::Unknown,
            tr!("读取视频号详情失败，建议改用「视频号捕获」在微信内播放抓取"),
            format!("get_feed_info JSON error: {e}: {}", feed_text.chars().take(240).collect::<String>()),
        )
        .with_reason("wechat_channels")
    })?;

    if let Some(err_code) = feed_val.get("errCode").and_then(|v| v.as_i64()).filter(|&c| c != 0) {
        let msg = jstr(&feed_val, &["errMsg"])
            .or_else(|| jstr(&feed_val, &["data", "errMsg", "content"]))
            .or_else(|| jstr(&feed_val, &["data", "errMsg", "title"]))
            .unwrap_or("视频号详情接口返回错误");
        return Err(Failure::new(
            ErrorCode::NoMedia,
            format!("视频号接口提示：{msg}（可在桌面微信播放并使用「视频号捕获」）"),
            format!("get_feed_info errCode={err_code}: {}", feed_text.chars().take(240).collect::<String>()),
        )
        .with_reason("wechat_channels"));
    }

    if let Some(err_content) = jstr(&feed_val, &["data", "errMsg", "content"])
        .or_else(|| jstr(&feed_val, &["data", "errMsg", "title"]))
    {
        return Err(Failure::new(
            ErrorCode::NoMedia,
            format!("该视频号作品暂时无法预览：{err_content}"),
            format!("get_feed_info data.errMsg: {}", feed_text.chars().take(240).collect::<String>()),
        )
        .with_reason("wechat_channels"));
    }

    let mut feed = parse_feed_json(&feed_val, "share_url").ok_or_else(|| {
        let mt = ju64(&feed_val, &["data", "feedInfo", "mediaType"]);
        let msg = if matches!(mt, Some(t) if t != 4 && t != 0) {
            "该视频号分享链接是图文/非视频作品，暂不支持直链下载".to_string()
        } else {
            tr!("该视频号链接未包含可下载的视频流，请尝试在微信中打开并使用「视频号捕获」")
        };
        Failure::new(
            ErrorCode::NoMedia,
            msg,
            format!("get_feed_info missing media: {}", feed_text.chars().take(240).collect::<String>()),
        )
        .with_reason("wechat_channels")
    })?;

    if feed.title.starts_with("微信视频号_") {
        if let Some(d) = jstr(&parsed, &["data", "desc"]) {
            feed.title = clean_title(d, &feed.id);
        }
    }
    if feed.author.is_empty() {
        if let Some(a) = jstr(&parsed, &["data", "author"]) {
            feed.author = a.to_string();
        }
    }
    if feed.cover.is_none() {
        feed.cover = jstr(&parsed, &["data", "cover_url"]).map(str::to_string);
    }

    let best_spec = feed.specs.first().map(|s| s.file_format.as_str());
    let dl_url = feed.download_url(best_spec);
    let key = feed.decode_key.as_deref().and_then(parse_decode_key);
    let mut headers = BTreeMap::new();
    headers.insert("Referer".into(), "https://channels.weixin.qq.com/".into());
    headers.insert("User-Agent".into(), YUANBAO_UA.into());
    Ok(Probed::DirectEncrypted {
        title: feed.title,
        author: (!feed.author.is_empty()).then_some(feed.author),
        thumb: feed.cover,
        duration: (feed.duration_ms > 0).then_some(feed.duration_ms as f64 / 1000.0),
        url: dl_url,
        decrypt_key: key,
        decrypt_len: feed.enc_len,
        headers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isaac64_roundtrip_and_offset_equivalence() {
        let key: u64 = 1_234_567_890_123_456;
        let original: Vec<u8> = (0..140_000usize).map(|i| (i.wrapping_mul(31) & 0xff) as u8).collect();
        let mut encrypted = original.clone();
        decrypt_bytes(&mut encrypted, key, DEFAULT_ENC_LEN as usize);
        // 前 128KB 应当被异或改变，128KB 之后保持原样
        assert_ne!(&encrypted[..64], &original[..64]);
        assert_eq!(&encrypted[DEFAULT_ENC_LEN as usize..], &original[DEFAULT_ENC_LEN as usize..]);

        // 分片带偏移解密，结果必须与整块解密完全一致
        let mut chunked = encrypted.clone();
        for chunk_start in (0..chunked.len()).step_by(4099) {
            let end = (chunk_start + 4099).min(chunked.len());
            decrypt_slice_at_offset(&mut chunked[chunk_start..end], chunk_start as u64, key, DEFAULT_ENC_LEN);
        }
        assert_eq!(chunked, original);
    }

    #[test]
    fn decrypt_file_in_place_skips_plaintext_mp4() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("plain.mp4");
        let mut mp4 = vec![0u8; 256];
        mp4[4..8].copy_from_slice(b"ftyp");
        std::fs::write(&p, &mp4).unwrap();
        let changed = decrypt_file_in_place(&p, 987654321, DEFAULT_ENC_LEN).unwrap();
        assert_eq!(changed, 0);
        assert_eq!(std::fs::read(&p).unwrap(), mp4);
    }

    #[test]
    fn decrypt_file_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let raw = dir.path().join("enc.mp4");
        let out = dir.path().join("dec.mp4");
        let mut plain = vec![0x5Au8; 150_000];
        plain[4..8].copy_from_slice(b"ftyp");
        let mut enc = plain.clone();
        decrypt_bytes(&mut enc, 4242424242, DEFAULT_ENC_LEN as usize);
        std::fs::write(&raw, &enc).unwrap();

        decrypt_file(&raw, &out, 4242424242, DEFAULT_ENC_LEN).unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), plain);

        let n = decrypt_file_in_place(&raw, 4242424242, DEFAULT_ENC_LEN).unwrap();
        assert_eq!(n, DEFAULT_ENC_LEN as usize);
        assert_eq!(std::fs::read(&raw).unwrap(), plain);
    }

    #[test]
    fn parse_native_feed_json() {
        let sample = serde_json::json!({
            "data": {
                "object": {
                    "id": "1234567890",
                    "contact": { "nickname": "摄影师小明" },
                    "objectDesc": {
                        "description": "夕阳下的海边延时摄影 #延时 #风景",
                        "media": [{
                            "url": "https://finder.video.qq.com/251/20302/stodownload?encfilekey=abc",
                            "urlToken": "&token=xyz999",
                            "decodeKey": "384920184729",
                            "coverUrl": "https://finder.video.qq.com/cover.jpg",
                            "fileSize": 18234567,
                            "videoPlayLen": 45,
                            "spec": [
                                { "fileFormat": "xWT111", "width": 1080, "height": 1920, "bitRate": 4500000, "codingFormat": "h264" },
                                { "fileFormat": "xWT112", "width": 720, "height": 1280, "bitRate": 2000000, "codingFormat": "h265" }
                            ]
                        }]
                    }
                }
            }
        });
        let feed = parse_feed_json(&sample, "proxy").unwrap();
        assert_eq!(feed.id, "1234567890");
        assert_eq!(feed.title, "夕阳下的海边延时摄影");
        assert_eq!(feed.author, "摄影师小明");
        assert_eq!(feed.decode_key.as_deref(), Some("384920184729"));
        assert_eq!(feed.specs.len(), 2);
        assert_eq!(feed.specs[0].file_format, "xWT111");
        assert!(feed.download_url(Some("xWT111")).contains("X-snsvideoflag=xWT111"));
        assert!(feed.download_url(None).contains("&token=xyz999"));
    }

    #[test]
    fn parse_finder_preview_feed_info_json() {
        let sample = serde_json::json!({
            "errCode": 0,
            "data": {
                "feedInfo": {
                    "id": "export_998877",
                    "mediaType": 4,
                    "description": "开源视频下载器实测演示 #效率工具",
                    "videoUrl": "https://finder.video.qq.com/fallback.mp4",
                    "coverUrl": "https://finder.video.qq.com/cover.jpg",
                    "duration": 62,
                    "h264VideoInfo": {
                        "videoUrl": "https://finder.video.qq.com/h264_1080p.mp4?token=ok"
                    },
                    "h265VideoInfo": {
                        "videoUrl": "https://finder.video.qq.com/h265_1080p.mp4"
                    }
                },
                "authorInfo": {
                    "nickname": "创作者阿凯"
                }
            }
        });
        let feed = parse_feed_json(&sample, "share_url").unwrap();
        assert_eq!(feed.id, "export_998877");
        assert_eq!(feed.title, "开源视频下载器实测演示");
        assert_eq!(feed.author, "创作者阿凯");
        assert_eq!(feed.url, "https://finder.video.qq.com/h264_1080p.mp4?token=ok");
        assert_eq!(feed.decode_key, None);
        assert_eq!(feed.duration_ms, 62_000);
        assert_eq!(feed.download_url(None), "https://finder.video.qq.com/h264_1080p.mp4?token=ok");
    }

    #[test]
    fn normalize_and_extract_yuanbao_cookie() {
        let raw = "Cookie: foo=bar; hy_user=u12345; hy_token=tok_abcdef";
        let norm = normalize_yuanbao_cookie(raw).unwrap();
        assert!(norm.starts_with("hy_source=web; hy_user=u12345; hy_token=tok_abcdef"));
        assert_eq!(extract_cookie_value(&norm, "hy_user").as_deref(), Some("u12345"));
        assert_eq!(extract_cookie_value(&norm, "hy_token").as_deref(), Some("tok_abcdef"));
        assert!(normalize_yuanbao_cookie("hy_user=only_user").is_err());
    }

    #[test]
    fn parse_keys() {
        assert_eq!(parse_decode_key("123456"), Some(123456));
        assert_eq!(parse_decode_key("0x1a2b"), Some(0x1a2b));
        assert_eq!(parse_decode_key("0"), None);
        assert_eq!(parse_decode_key(""), None);
    }
}
