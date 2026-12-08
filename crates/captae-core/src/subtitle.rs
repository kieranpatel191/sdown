//! 字幕：两条路径。
//! - 平台字幕：yt-dlp `--write-subs --write-auto-subs`，速度快、准确
//! - 本地识别：内置原生 `whisper-cli`（whisper.cpp，macOS Metal 加速，GGML 量化模型按需下载）
//!
//! 导出 SRT / VTT / TXT；支持单语或双语翻译；双语硬字幕烧录自动生成精排 `.ass`（主译文 + 次原文分层字号与配色）；
//! 识别出的逐句时间轴写入素材库 `asset_cues` + FTS5 索引，支持台词级时间点检索。

use crate::queue::Core;
use crate::tools::Tool;
use crate::tr;
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// 先试平台字幕，没有再本地识别
    #[default]
    Auto,
    Platform,
    Whisper,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct SubOpts {
    pub source: Source,
    /// 语言代码，如 zh / en；None 表示自动
    pub language: Option<String>,
    /// srt / vtt / txt
    pub format: String,
    /// 翻译成哪种语言（"auto" 智能双向中英，或指定 "zh" / "en" / "中文" / "English"）
    #[serde(alias = "translateTo")]
    pub translate_to: Option<String>,
    pub model: Option<String>,
    /// 双语对照字幕（译文在上、原文在下）
    #[serde(default)]
    pub bilingual: bool,
    /// 是否在原媒体同目录落盘 `.srt/.vtt/.txt` 文件（后台静默建索引时为 false，保持目录整洁）
    #[serde(default = "default_write_file")]
    pub write_file: bool,
}

fn default_write_file() -> bool {
    true
}

impl Default for SubOpts {
    fn default() -> Self {
        SubOpts {
            source: Source::Auto,
            language: None,
            format: "srt".into(),
            translate_to: None,
            model: None,
            bilingual: false,
            write_file: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cue {
    pub start: f64,
    pub end: f64,
    /// 兼容展示文本（双语时为 zh\nen 或译文\n原文，单语时为原文）
    pub text: String,
    /// 原声台词（语音识别或平台原始字幕）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orig: Option<String>,
    /// 原声语种（zh / en / ja / ko / ...）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// 中文轨
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zh: Option<String>,
    /// 英文轨
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub en: Option<String>,
}

fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c))
}

fn has_kana(s: &str) -> bool {
    s.chars().any(|c| ('\u{3040}'..='\u{30FF}').contains(&c))
}

fn has_hangul(s: &str) -> bool {
    s.chars().any(|c| ('\u{AC00}'..='\u{D7AF}').contains(&c))
}

pub fn normalize_lang_code(raw: &str) -> String {
    let l = raw.trim().to_ascii_lowercase();
    if l.is_empty() || l == "auto" {
        return String::new();
    }
    if l.starts_with("zh") || l.contains("中文") || l.contains("chinese") || l.contains("汉语") {
        return "zh".into();
    }
    if l.starts_with("en") || l.contains("英文") || l.contains("英语") || l.contains("english") {
        return "en".into();
    }
    if l.starts_with("ja") || l.contains("日") || l.contains("japanese") {
        return "ja".into();
    }
    if l.starts_with("ko") || l.contains("韩") || l.contains("korean") {
        return "ko".into();
    }
    l.split(['-', '_']).next().unwrap_or(&l).to_string()
}

/// 根据台词字符分布与 Whisper/平台提示综合判断原声语种（zh / en / ja / ko / ...）。
pub fn detect_cues_language(cues: &[Cue], hint: Option<&str>) -> String {
    let mut cjk = 0usize;
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut latin = 0usize;
    for c in cues.iter().take(80) {
        let sample = c.orig.as_deref().unwrap_or(&c.text);
        for ch in sample.chars() {
            if ('\u{3040}'..='\u{30FF}').contains(&ch) {
                kana += 1;
            } else if ('\u{AC00}'..='\u{D7AF}').contains(&ch) {
                hangul += 1;
            } else if ('\u{4E00}'..='\u{9FFF}').contains(&ch) {
                cjk += 1;
            } else if ch.is_ascii_alphabetic() {
                latin += 1;
            }
        }
    }
    if kana >= 4 {
        return "ja".into();
    }
    if hangul >= 4 {
        return "ko".into();
    }
    let hint_norm = hint.map(normalize_lang_code).unwrap_or_default();
    if hint_norm == "ja" || hint_norm == "ko" {
        return hint_norm;
    }
    if cjk >= 6 && cjk * 3 >= latin {
        return "zh".into();
    }
    if latin >= 20 && cjk <= 2 {
        return if !hint_norm.is_empty() && hint_norm != "zh" { hint_norm } else { "en".into() };
    }
    if !hint_norm.is_empty() {
        return hint_norm;
    }
    if cjk > 0 {
        "zh".into()
    } else if latin > 0 {
        "en".into()
    } else {
        String::new()
    }
}

impl Cue {
    pub fn simple(start: f64, end: f64, text: impl Into<String>) -> Self {
        Cue { start, end, text: text.into(), orig: None, lang: None, zh: None, en: None }
    }

    /// 补齐多轨字段（兼容老调用方只填 `text` 或用 `\n` 拼接双语的情况）。
    pub fn normalized(&self) -> Cue {
        let mut c = self.clone();
        let trim_opt = |o: Option<String>| o.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        c.orig = trim_opt(c.orig);
        c.zh = trim_opt(c.zh);
        c.en = trim_opt(c.en);
        c.lang = trim_opt(c.lang).map(|l| normalize_lang_code(&l)).filter(|l| !l.is_empty());

        let t = c.text.trim().to_string();
        if c.zh.is_none() && c.en.is_none() {
            if let Some((a, b)) = t.split_once('\n') {
                let a = a.trim();
                let b = b.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ");
                if !a.is_empty() && !b.is_empty() {
                    let a_zh = has_cjk(a) && !has_kana(a);
                    let b_zh = has_cjk(&b) && !has_kana(&b);
                    if a_zh && !b_zh {
                        c.zh = Some(a.to_string());
                        let b_is_en = c.lang.as_deref() == Some("en") || (c.lang.is_none() && !has_kana(&b) && !has_hangul(&b));
                        if b_is_en {
                            c.en = Some(b.clone());
                        }
                        if c.orig.is_none() {
                            c.orig = Some(if c.lang.as_deref() == Some("zh") { a.to_string() } else { b });
                        }
                    } else if b_zh && !a_zh {
                        c.zh = Some(b);
                        let a_is_en = c.lang.as_deref() == Some("en") || (c.lang.is_none() && !has_kana(a) && !has_hangul(a));
                        if a_is_en {
                            c.en = Some(a.to_string());
                        }
                        if c.orig.is_none() {
                            c.orig = Some(if c.lang.as_deref() == Some("zh") { c.zh.clone().unwrap_or_default() } else { a.to_string() });
                        }
                    }
                }
            } else if !t.is_empty() {
                if c.orig.is_none() {
                    c.orig = Some(t.clone());
                }
                let lang = c.lang.as_deref().unwrap_or("");
                if lang == "zh" || (lang.is_empty() && has_cjk(&t) && !has_kana(&t)) {
                    c.zh = Some(t.clone());
                } else if lang == "en" || (lang.is_empty() && !has_cjk(&t) && !has_kana(&t) && !has_hangul(&t) && t.chars().any(|ch| ch.is_ascii_alphabetic())) {
                    c.en = Some(t.clone());
                }
            }
        }
        if c.orig.is_none() {
            c.orig = c.en.clone().or_else(|| c.zh.clone()).or_else(|| (!t.is_empty()).then_some(t.clone()));
        }
        if c.text.trim().is_empty() {
            c.text = match (&c.zh, &c.en, &c.orig) {
                (Some(z), Some(e), _) if z != e => format!("{z}\n{e}"),
                (Some(z), _, Some(o)) if z != o => format!("{z}\n{o}"),
                (_, _, Some(o)) => o.clone(),
                (Some(z), _, _) => z.clone(),
                (_, Some(e), _) => e.clone(),
                _ => String::new(),
            };
        }
        c
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SubResult {
    pub path: PathBuf,
    pub source: &'static str,
    pub language: Option<String>,
    pub cues: usize,
    /// 字幕内容本身（烧录时用，不管导出的是什么格式）
    #[serde(skip)]
    pub list: Vec<Cue>,
}

/// 网站上能下载的一条字幕。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Track {
    /// yt-dlp 的语言代码，如 en、zh-Hans、en-orig
    pub code: String,
    /// 界面上显示的名字，如 English、中文（简体）
    pub name: String,
    /// 网站自动生成的字幕
    pub auto: bool,
}

/// 从 yt-dlp `-J` 的信息里读出字幕列表。人工字幕全列；自动字幕只列原始语言
/// （YouTube 会把自动字幕机翻成上百种语言，那些不列）。
pub fn tracks_from_info(v: &serde_json::Value) -> Vec<Track> {
    let skip = |k: &str| matches!(k, "live_chat" | "danmaku" | "rechat" | "comments");
    let name_of = |k: &str, e: &serde_json::Value| {
        e.as_array()
            .and_then(|a| a.iter().find_map(|x| x.get("name").and_then(serde_json::Value::as_str)))
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| k.to_string())
    };
    let mut out: Vec<Track> = vec![];
    if let Some(m) = v.get("subtitles").and_then(serde_json::Value::as_object) {
        for (k, e) in m {
            if !skip(k) {
                out.push(Track { code: k.clone(), name: name_of(k, e), auto: false });
            }
        }
    }
    let base = |c: &str| c.split(['-', '_']).next().unwrap_or(c).to_ascii_lowercase();
    if let Some(m) = v.get("automatic_captions").and_then(serde_json::Value::as_object) {
        let orig: Vec<&String> = m.keys().filter(|k| k.ends_with("-orig")).collect();
        let keys: Vec<&String> = if !orig.is_empty() {
            orig
        } else if m.len() <= 6 {
            m.keys().collect()
        } else {
            vec![]
        };
        for k in keys {
            if skip(k) || out.iter().any(|t| !t.auto && base(&t.code) == base(k)) {
                continue;
            }
            let n = name_of(k, &m[k]);
            let n = n.trim_end_matches(" (Original)").trim_end_matches("（原始）").to_string();
            // 名字不带「（自动生成）」：界面按 auto 自己加（跟着界面语言）
            out.push(Track { code: k.clone(), name: n, auto: true });
        }
    }
    out.sort_by(|a, b| (a.auto, &a.code).cmp(&(b.auto, &b.code)));
    out
}

/// 问 yt-dlp 这个网页有哪些字幕（不下载视频）。
pub async fn tracks(core: &Core, url: &str) -> Result<Vec<Track>> {
    if !url.starts_with("http") {
        return Ok(vec![]);
    }
    let mut c = core.toolbox().command(Tool::YtDlp)?;
    c.args(["-J", "--skip-download", "--no-playlist", "--no-warnings"]).arg(url);
    let out = tokio::time::timeout(std::time::Duration::from_secs(90), crate::tools::run_ok(c)).await.map_err(|_| anyhow!(tr!("读取网站信息超时了")))??;
    let v: serde_json::Value = serde_json::from_slice(&out).context(tr!("网站信息无法解析"))?;
    Ok(tracks_from_info(&v))
}

/// 本地识别组件（`whisper-cli`）装好了没有。
pub async fn whisper_available(tools: &crate::tools::Toolbox) -> bool {
    tools.path(Tool::WhisperCli).is_ok()
}

fn ass_ts(t: f64) -> String {
    let cs = (t.max(0.0) * 100.0).round() as u64;
    let h = cs / 360_000;
    let m = (cs / 6_000) % 60;
    let s = (cs / 100) % 60;
    let c = cs % 100;
    format!("{h}:{m:02}:{s:02}.{c:02}")
}

fn ass_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('{', "\\{").replace('}', "\\}")
}

/// 生成 1080p 双语精排 ASS 字幕（主行 54pt 纯白描边阴影，副行 38pt 柔和浅灰）
pub fn to_ass(cues: &[Cue]) -> String {
    let mut out = String::from(
        "[Script Info]\n\
         ScriptType: v4.00+\n\
         PlayResX: 1920\n\
         PlayResY: 1080\n\
         WrapStyle: 0\n\
         ScaledBorderAndShadow: yes\n\n\
         [V4+ Styles]\n\
         Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n\
         Style: Default,PingFang SC,54,&H00FFFFFF,&H000000FF,&H00141414,&H80000000,0,0,0,0,100,100,0,0,1,3,1.5,2,64,64,52,1\n\n\
         [Events]\n\
         Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n",
    );
    for c in cues {
        let start = ass_ts(c.start);
        let end = ass_ts(c.end);
        let text = match c.text.split_once('\n') {
            Some((top, bottom)) => {
                let top = ass_escape(top.trim());
                let bottom = ass_escape(&bottom.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" "));
                if bottom.is_empty() {
                    top
                } else {
                    format!("{top}\\N{{\\fs38\\c&H00D8D8D8&}}{bottom}")
                }
            }
            None => ass_escape(c.text.trim()),
        };
        if !text.is_empty() {
            out.push_str(&format!("Dialogue: 0,{start},{end},Default,,0,0,0,,{text}\n"));
        }
    }
    out
}

/// 把字幕烧进画面。单语写临时 SRT；双语（含换行）自动写精排 ASS 交给 ffmpeg `libass` 渲染。
pub async fn burn(core: &Core, video: &Path, cues: &[Cue], on: impl FnMut(f64)) -> Result<PathBuf> {
    if cues.is_empty() {
        bail!(tr!("没有字幕内容，没法嵌进画面"));
    }
    tokio::fs::create_dir_all(&core.paths.work).await?;
    crate::tasks::sweep_scratch(&core.paths.work);
    let bilingual = cues.iter().any(|c| c.text.contains('\n'));
    let (ext, content) = if bilingual {
        ("ass", to_ass(cues))
    } else {
        ("srt", to_srt(cues))
    };
    let tmp = core.paths.work.join(format!("burn-{}.{ext}", crate::util::now_ms()));
    // 做完、出错、被取消都删
    let _tmp = crate::tasks::Scratch::new(&tmp);
    tokio::fs::write(&tmp, content).await?;
    crate::ffmpeg::burn_subtitles(&core.toolbox(), video, &tmp, on).await
}

fn ts(t: f64, sep: char) -> String {
    let ms = (t.max(0.0) * 1000.0).round() as u64;
    format!("{:02}:{:02}:{:02}{sep}{:03}", ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000)
}

pub fn to_srt(c: &[Cue]) -> String {
    c.iter().enumerate().map(|(i, c)| format!("{}\n{} --> {}\n{}\n\n", i + 1, ts(c.start, ','), ts(c.end, ','), c.text)).collect()
}

pub fn to_vtt(c: &[Cue]) -> String {
    let mut s = String::from("WEBVTT\n\n");
    for c in c {
        s.push_str(&format!("{} --> {}\n{}\n\n", ts(c.start, '.'), ts(c.end, '.'), c.text));
    }
    s
}

pub fn to_txt(c: &[Cue]) -> String {
    c.iter().map(|c| c.text.as_str()).collect::<Vec<_>>().join("\n")
}

fn parse_ts(s: &str) -> Option<f64> {
    let s = s.trim().replace(',', ".");
    let parts: Vec<&str> = s.split(':').collect();
    let (h, m, sec) = match parts.len() {
        3 => (parts[0].parse::<f64>().ok()?, parts[1].parse::<f64>().ok()?, parts[2].parse::<f64>().ok()?),
        2 => (0.0, parts[0].parse::<f64>().ok()?, parts[1].parse::<f64>().ok()?),
        _ => return None,
    };
    Some(h * 3600.0 + m * 60.0 + sec)
}

/// 读 SRT 或 VTT。
pub fn parse(text: &str) -> Vec<Cue> {
    let mut out = vec![];
    let norm = text.replace("\r\n", "\n");
    for block in norm.split("\n\n") {
        let lines: Vec<&str> = block.lines().filter(|l| !l.trim().is_empty()).collect();
        let Some(k) = lines.iter().position(|l| l.contains("-->")) else { continue };
        let (a, b) = lines[k].split_once("-->").unwrap();
        let b = b.split_whitespace().next().unwrap_or("");
        let (Some(start), Some(end)) = (parse_ts(a), parse_ts(b)) else { continue };
        let text = lines[k + 1..].iter().map(|l| strip_tags(l)).collect::<Vec<_>>().join("\n");
        if text.trim().is_empty() {
            continue;
        }
        // YouTube 自动字幕会逐词滚动重复，去掉和上一条相同的
        if out.last().map(|c: &Cue| c.text == text).unwrap_or(false) {
            out.last_mut().unwrap().end = end;
            continue;
        }
        out.push(Cue::simple(start, end, text));
    }
    out
}

fn strip_tags(s: &str) -> String {
    let mut o = String::new();
    let mut depth = 0;
    for c in s.chars() {
        match c {
            '<' => depth += 1,
            '>' if depth > 0 => depth -= 1,
            c if depth == 0 => o.push(c),
            _ => {}
        }
    }
    o.trim().to_string()
}

pub fn render(c: &[Cue], fmt: &str) -> Result<(String, &'static str)> {
    Ok(match fmt.to_ascii_lowercase().as_str() {
        "srt" => (to_srt(c), "srt"),
        "vtt" => (to_vtt(c), "vtt"),
        "txt" => (to_txt(c), "txt"),
        f => bail!(tr!("不支持的字幕格式 {format}", format = f)),
    })
}

/// 平台字幕。返回 (字幕, 语言)。
pub async fn platform(core: &Core, url: &str, lang: Option<&str>, work: &Path) -> Result<(Vec<Cue>, String)> {
    if url.is_empty() {
        bail!(tr!("这个素材没有来源链接，没法下载网站字幕"));
    }
    tokio::fs::create_dir_all(work).await?;
    // 下载下来的字幕文件：读完、出错（比如这个视频没有字幕）、被取消都删
    let _work = crate::tasks::Scratch::new(work);
    // 短代码（zh、en）匹配这门语言的所有变体；从字幕列表里选的完整代码（en-orig、zh-Hans）只下那一条
    let langs = match lang {
        Some(l) if l.len() <= 3 => format!("{l}.*,{l}"),
        Some(l) => l.to_string(),
        None => "zh.*,en.*,ja.*".into(),
    };
    let mut c = core.toolbox().command(Tool::YtDlp)?;
    c.args(["--skip-download", "--write-subs", "--write-auto-subs", "--no-playlist", "--sub-format", "vtt/srt/best", "--sub-langs", &langs, "-P"])
        .arg(work)
        .args(["-o", "sub.%(ext)s"])
        .arg(url);
    crate::tools::run_ok(c).await.context(tr!("下载网站字幕失败"))?;
    let mut best: Option<(PathBuf, String)> = None;
    let mut rd = tokio::fs::read_dir(work).await?;
    while let Some(e) = rd.next_entry().await? {
        let n = e.file_name().to_string_lossy().to_string();
        if let Some(rest) = n.strip_prefix("sub.") {
            let mut parts = rest.rsplitn(2, '.');
            let _ext = parts.next();
            let l = parts.next().unwrap_or("").to_string();
            // 和要的语言完全一样的优先；否则优先不带后缀的（YouTube 机翻字幕带 -xx 后缀）
            let exact = lang.map(|x| x == l).unwrap_or(false);
            let cur_exact = best.as_ref().map(|(_, b)| lang.map(|x| x == b).unwrap_or(false)).unwrap_or(false);
            if best.is_none() || exact || (!cur_exact && !l.contains('-')) {
                best = Some((e.path(), l));
            }
        }
    }
    let (p, l) = best.ok_or_else(|| anyhow!(tr!("这个视频在网站上没有字幕")))?;
    let cues = parse(&tokio::fs::read_to_string(&p).await?);
    if cues.is_empty() {
        bail!(tr!("网站字幕是空的"));
    }
    Ok((cues, l))
}

/// 浏览器插件菜单「字幕」直下请求：不下视频，只按网址提取一条字幕（可选自动调用 sdown 翻译引擎翻译成中文）
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct UrlSubs {
    pub url: String,
    pub code: String,
    pub title: Option<String>,
    pub translate: bool,
    pub cookies: Vec<crate::login::Cookie>,
    pub user_agent: Option<String>,
}

async fn platform_with_auth(core: &Core, url: &str, code: &str, work: &Path, auth: Option<&crate::login::Auth>) -> Result<(Vec<Cue>, String)> {
    tokio::fs::create_dir_all(work).await?;
    let _work = crate::tasks::Scratch::new(work);
    let langs = if code.len() <= 3 && !code.is_empty() {
        format!("{code}.*,{code}")
    } else if !code.is_empty() {
        code.to_string()
    } else {
        "zh.*,en.*,ja.*".into()
    };
    let mut c = core.toolbox().command(Tool::YtDlp)?;
    c.args(["--skip-download", "--write-subs", "--write-auto-subs", "--no-playlist", "--sub-format", "vtt/srt/best", "--sub-langs", &langs, "-P"])
        .arg(work)
        .args(["-o", "sub.%(ext)s"]);
    let _cookie_guard = if let Some(a) = auth {
        match a.ytdlp() {
            Ok((args, cf)) => {
                c.args(args);
                cf
            }
            Err(_) => None,
        }
    } else {
        None
    };
    c.arg(url);
    crate::tools::run_ok(c)
        .await
        .map_err(|e| if let Some(a) = auth { anyhow!("{}", a.redact(&e.to_string())) } else { e })
        .context(tr!("下载网站字幕失败"))?;
    let mut best: Option<(PathBuf, String)> = None;
    let mut rd = tokio::fs::read_dir(work).await?;
    while let Some(e) = rd.next_entry().await? {
        let n = e.file_name().to_string_lossy().to_string();
        if let Some(rest) = n.strip_prefix("sub.") {
            let mut parts = rest.rsplitn(2, '.');
            let _ext = parts.next();
            let l = parts.next().unwrap_or("").to_string();
            let exact = !code.is_empty() && code == l;
            let cur_exact = best.as_ref().map(|(_, b)| !code.is_empty() && code == b).unwrap_or(false);
            if best.is_none() || exact || (!cur_exact && !l.contains('-')) {
                best = Some((e.path(), l));
            }
        }
    }
    let (p, l) = best.ok_or_else(|| anyhow!(tr!("这个视频在网站上没有字幕")))?;
    let cues = parse(&tokio::fs::read_to_string(&p).await?);
    if cues.is_empty() {
        bail!(tr!("网站字幕是空的"));
    }
    Ok((cues, l))
}

/// 按网址直接下载单条字幕（供浏览器插件字幕菜单直达），若勾选翻译则自动调用 sdown 本地离线小模型 / ACP / 云端 API。
pub async fn from_url(core: &Core, o: UrlSubs, on: impl Fn(f64, &str)) -> Result<serde_json::Value> {
    if !o.url.starts_with("http") {
        bail!(tr!("链接不完整"));
    }
    crate::tasks::sweep_scratch(&core.paths.work);
    let work = core.paths.work.join(format!("subs-url-{}", crate::util::now_ms()));
    on(0.08, "正在下载网站字幕…");
    let auth = if o.cookies.is_empty() {
        None
    } else {
        Some(crate::login::extension_auth(o.cookies.clone(), o.user_agent.clone(), &core.toolbox(), crate::login::auth_dir(&core.paths)).await)
    };
    let yt = crate::login::is_youtube(&o.url);
    let (mut cues, mut lang) = match platform_with_auth(core, &o.url, &o.code, &work, if yt { None } else { auth.as_ref() }).await {
        Err(_) if yt && auth.is_some() => platform_with_auth(core, &o.url, &o.code, &work, auth.as_ref()).await?,
        r => r?,
    };
    if o.translate {
        on(0.35, "正在翻译字幕…");
        let target = match crate::i18n::current() {
            crate::i18n::Lang::ZhCn => "中文",
            crate::i18n::Lang::ZhTw => "繁體中文",
            crate::i18n::Lang::En => "English",
            crate::i18n::Lang::Ja => "日本語",
            crate::i18n::Lang::Ko => "한국어",
            crate::i18n::Lang::Es => "Español",
            crate::i18n::Lang::Fr => "Français",
            crate::i18n::Lang::De => "Deutsch",
        };
        cues = translate(core, &cues, target).await?;
        lang = crate::i18n::current().code().to_string();
    }
    on(0.95, "正在保存字幕…");
    let asset = core.lib.find_by_url(&o.url, true)?.filter(|a| a.kind == "video" && a.path.exists());
    let (dir, stem) = match &asset {
        Some(a) => (a.path.parent().map(Path::to_path_buf).unwrap_or_default(), a.path.file_stem().unwrap_or_default().to_string_lossy().to_string()),
        None => {
            let s = core.settings();
            let dir = Some(PathBuf::from(&s.save_dir)).filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| core.paths.movies.clone());
            let title = o.title.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| "字幕".into());
            (dir, crate::util::safe_name(&title))
        }
    };
    tokio::fs::create_dir_all(&dir).await?;
    let (body, _) = render(&cues, "srt")?;
    let lang_part = crate::util::safe_name(&lang);
    let out = crate::util::unique_path(dir.join(format!("{stem}.{lang_part}.srt")));
    tokio::fs::write(&out, body).await?;
    let txt = to_txt(&cues);
    if let Some(a) = &asset {
        let _ = core.lib.set_cues(a.id, &cues);
        core.emit(crate::model::Event::Library);
    }
    let short: String = txt.chars().take(200_000).collect();
    Ok(serde_json::json!({
        "path": out,
        "file": out.file_name().map(|n| n.to_string_lossy().to_string()),
        "lang": lang,
        "cues": cues.len(),
        "text": short,
        "assetId": asset.map(|a| a.id),
    }))
}

/// 解析 `whisper-cli -pp` 输出在 stderr 的进度行（例如 `whisper_print_progress_callback: progress =  45%` → `0.45`）
fn parse_whisper_cli_progress(line: &str) -> Option<f64> {
    let (_, rest) = line.split_once("progress =")?;
    let num = rest.trim().trim_end_matches('%').trim();
    let pct: f64 = num.parse().ok()?;
    (0.0..=100.0).contains(&pct).then_some((pct / 100.0).clamp(0.0, 1.0))
}

/// 解析 `whisper-cli -oj` 生成的 JSON 文件
fn parse_whisper_cli_json(raw: &str, fallback_lang: Option<&str>) -> Result<(Vec<Cue>, String)> {
    let v: serde_json::Value = serde_json::from_str(raw).context("解析语音识别结果 JSON 失败")?;
    let language = v
        .pointer("/result/language")
        .and_then(serde_json::Value::as_str)
        .or_else(|| v.pointer("/params/language").and_then(serde_json::Value::as_str).filter(|l| *l != "auto"))
        .or(fallback_lang)
        .unwrap_or("")
        .trim()
        .to_string();

    let mut cues = Vec::new();
    if let Some(arr) = v.get("transcription").and_then(serde_json::Value::as_array) {
        for item in arr {
            let text = item.get("text").and_then(serde_json::Value::as_str).unwrap_or("").trim();
            if text.is_empty() {
                continue;
            }
            let from_s = item
                .pointer("/offsets/from")
                .and_then(serde_json::Value::as_i64)
                .map(|ms| ms.max(0) as f64 / 1000.0)
                .or_else(|| item.pointer("/timestamps/from").and_then(serde_json::Value::as_str).and_then(parse_ts));
            let to_s = item
                .pointer("/offsets/to")
                .and_then(serde_json::Value::as_i64)
                .map(|ms| ms.max(0) as f64 / 1000.0)
                .or_else(|| item.pointer("/timestamps/to").and_then(serde_json::Value::as_str).and_then(parse_ts));
            if let (Some(start), Some(end)) = (from_s, to_s) {
                if end > start {
                    cues.push(Cue::simple(start, end, text));
                }
            }
        }
    }
    Ok((cues, language))
}

/// 过滤 Whisper 在纯音乐/静音段常见的幻觉台词与连续复读循环。
pub fn filter_whisper_hallucinations(cues: Vec<Cue>) -> Vec<Cue> {
    const JUNK_EXACT: &[&str] = &[
        "谢谢观看",
        "谢谢收看",
        "感谢观看",
        "感谢收看",
        "请不吝点赞订阅转发打赏支持明镜与点点栏目",
        "请订阅我的频道",
        "字幕由amara.org社区提供",
        "中文字幕由amara.org社区提供",
        "subtitles by amara.org",
        "subtitles by the amara.org community",
        "thanks for watching",
        "thank you for watching",
        "please subscribe",
        "mbc 뉴스",
        "[music]",
        "(music)",
        "[音乐]",
        "(音乐)",
        "♪",
        "♪♪",
    ];
    let norm = |s: &str| {
        s.trim()
            .to_ascii_lowercase()
            .chars()
            .filter(|c| !matches!(c, ' ' | '\t' | '\n' | '.' | ',' | '!' | '?' | '。' | '，' | '！' | '？' | '～' | '~'))
            .collect::<String>()
    };
    let mut out: Vec<Cue> = Vec::with_capacity(cues.len());
    let mut prev_key = String::new();
    let mut repeat_run = 0usize;
    for c in cues {
        let trimmed = c.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let low = trimmed.to_ascii_lowercase();
        let cleaned = trimmed.trim_matches(|ch: char| matches!(ch, ' ' | '.' | '。' | '!' | '！' | '~' | '～'));
        let cleaned_low = cleaned.to_ascii_lowercase();
        if JUNK_EXACT.iter().any(|j| cleaned_low == *j || low.contains("amara.org")) {
            continue;
        }
        let key = norm(trimmed);
        if !key.is_empty() && key == prev_key {
            repeat_run += 1;
            if repeat_run >= 2 {
                continue;
            }
        } else {
            prev_key = key;
            repeat_run = 0;
        }
        out.push(c);
    }
    out
}

/// 本地识别（原生 `whisper-cli` + GGML 量化模型）。
/// 16GB 内存防卡死：启动 Whisper 前先卸载常驻 `llama-server`，确保两者绝不同时占内存。
pub async fn whisper(core: &Core, media: &Path, lang: Option<&str>, model: &str, mut on: impl FnMut(f64)) -> Result<(Vec<Cue>, String)> {
    // 严格错峰串行：独占 Metal 内存锁并卸载本地翻译模型，运行期间阻止并发拉起 llama-server
    let _ml_guard = crate::local_llm::acquire_whisper_guard().await;
    // 模型还没下载：先带进度自动下完（占前 35%）
    let (model_path, split) = match core.resolve_whisper_model(model) {
        Some(p) => (p, 0.0),
        None => {
            let p = core
                .download_whisper_model(model, |d, t| {
                    if t > 0.0 {
                        on(0.35 * (d / t).clamp(0.0, 1.0));
                    }
                })
                .await?;
            (p, 0.35)
        }
    };
    let mut on = move |x: f64| on(split + (1.0 - split) * x.clamp(0.0, 1.0));

    let tools = core.toolbox();
    let work = core.paths.work.join(format!("whisper-{}", crate::util::now_ms()));
    tokio::fs::create_dir_all(&work).await?;
    // 转出来的音频与中间 JSON：识别完、出错、被取消都删
    let _work = crate::tasks::Scratch::new(&work);
    let wav = work.join("audio.wav");
    crate::ffmpeg::to_wav16k(&tools, media, &wav).await?;
    on(0.05);

    let out_prefix = work.join("out");
    let out_json = work.join("out.json");
    let lang_arg = lang
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.eq_ignore_ascii_case("auto") {
                "auto".to_string()
            } else {
                s.split(['-', '_']).next().unwrap_or(s).to_ascii_lowercase()
            }
        })
        .unwrap_or_else(|| "auto".to_string());

    let mut c = tools.command(Tool::WhisperCli)?;
    c.arg("-m")
        .arg(&model_path)
        .arg("-f")
        .arg(&wav)
        .arg("-oj")
        .arg("-of")
        .arg(&out_prefix)
        .arg("-pp")
        .arg("-nth")
        .arg("0.6")
        .arg("-l")
        .arg(&lang_arg);
    // 明确中文识别时注入简体中文引导，减少繁体输出并提升标点质量
    if lang_arg == "zh" {
        c.arg("--prompt").arg("以下是普通话的句子，使用简体中文。");
    }
    c.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());

    // tools::spawn：取消、超时时（整个 future 被丢掉）whisper-cli 连同子进程立即结束
    let mut child = crate::tools::spawn(&mut c).context(tr!("启动语音识别失败"))?;
    let mut stdout = child.stdout.take().unwrap();
    tokio::spawn(async move {
        let mut sink = [0u8; 1024];
        while let Ok(n) = stdout.read(&mut sink).await {
            if n == 0 {
                break;
            }
        }
    });

    let mut stderr = child.stderr.take().unwrap();
    let mut buf = [0u8; 1024];
    let mut cur_line = String::new();
    let mut last_err_line = String::new();

    loop {
        let n = stderr.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        for ch in String::from_utf8_lossy(&buf[..n]).chars() {
            if ch == '\r' || ch == '\n' {
                let line = cur_line.trim();
                if !line.is_empty() {
                    if let Some(p) = parse_whisper_cli_progress(line) {
                        on(0.05 + 0.93 * p);
                    } else if line.to_ascii_lowercase().contains("error") || line.to_ascii_lowercase().contains("failed") {
                        last_err_line = line.to_string();
                    }
                }
                cur_line.clear();
            } else {
                cur_line.push(ch);
            }
        }
    }
    if !cur_line.trim().is_empty() {
        if let Some(p) = parse_whisper_cli_progress(cur_line.trim()) {
            on(0.05 + 0.93 * p);
        } else {
            last_err_line = cur_line.trim().to_string();
        }
    }

    let st = child.wait().await?;
    if !st.success() {
        if !last_err_line.is_empty() {
            bail!("{}：{}", tr!("语音识别没有完成"), last_err_line);
        }
        bail!(tr!("语音识别没有完成"));
    }

    let json_text = tokio::fs::read_to_string(&out_json).await.context("未找到语音识别生成的字幕结果")?;
    let (raw_cues, detected_lang) = parse_whisper_cli_json(&json_text, lang)?;
    let cues = filter_whisper_hallucinations(raw_cues);
    let final_lang = detect_cues_language(&cues, (!detected_lang.is_empty()).then_some(detected_lang.as_str()));
    on(1.0);
    Ok((cues, final_lang))
}

/// 当前是否已具备可用的字幕翻译引擎（内置离线 GGUF 小模型，或已配置的 ACP / 云端 / Ollama 接口）。
pub fn translation_ready(core: &Core) -> bool {
    let s = core.settings();
    let engine = s.subtitle_translate_engine.trim().to_ascii_lowercase();
    let local_ok = crate::local_llm::binary_available(&core.toolbox())
        && crate::local_llm::pick_installed_model(&core.paths.data, &s.local_llm_model).is_some();
    let routes = crate::acp_gateway::load_routes(&core.paths.data);
    let ai_cfg = crate::ai_studio::effective_llm_config(core);
    let ai_ok = routes.text_route.mode == "acp"
        || (!ai_cfg.base_url.trim().is_empty() && !ai_cfg.model.trim().is_empty());
    match engine.as_str() {
        "local" => local_ok,
        "ai" => ai_ok,
        _ => local_ok || ai_ok,
    }
}

fn target_display_name(code_or_name: &str) -> &'static str {
    match normalize_lang_code(code_or_name).as_str() {
        "zh" => "Simplified Chinese",
        "en" => "English",
        "ja" => "Japanese",
        "ko" => "Korean",
        _ => "Simplified Chinese",
    }
}

fn build_translate_system_prompt(to: &str, video_title: Option<&str>) -> String {
    let title_ctx = video_title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| format!(" Video title for terminology context: \"{t}\"."))
        .unwrap_or_default();
    format!(
        "You are a professional subtitle translator.{title_ctx} Translate each numbered subtitle line faithfully and idiomatically into {to}. \
         Preserve the original tone, slang, and meaning completely without commentary, warnings, or omissions. \
         Input lines use the format \"number<TAB>original text\". \
         Translate each numbered line 1-to-1 independently; NEVER merge two numbered lines into one or skip any number. \
         If a CONTEXT section is provided, use it ONLY for pronoun/terminology consistency and do NOT output translations for CONTEXT lines. \
         Reply ONLY with lines in the exact format \"number<TAB>translation\", keeping every number and exact line count unchanged."
    )
}

fn build_batch_user_prompt(chunk: &[Cue], prev_context: &[&Cue], no_think: bool) -> String {
    let mut s = String::new();
    if no_think {
        s.push_str("/no_think\n");
    }
    if !prev_context.is_empty() {
        s.push_str("CONTEXT (read-only, DO NOT translate):\n");
        for c in prev_context {
            let line = c.orig.as_deref().unwrap_or(&c.text).replace('\n', " ");
            s.push_str("- ");
            s.push_str(line.trim());
            s.push('\n');
        }
        s.push_str("\nSUBTITLES TO TRANSLATE:\n");
    }
    for (i, c) in chunk.iter().enumerate() {
        let src = c.orig.as_deref().unwrap_or(&c.text).replace('\n', " ");
        s.push_str(&format!("{}\t{}\n", i + 1, src.trim()));
    }
    s
}

/// 用内置离线 `llama-server` 小模型、本机 ACP 或 OpenAI/Ollama 接口逐批并发翻译（带语境滑窗与漏行拆批容错）。
pub async fn translate(core: &Core, cues: &[Cue], to: &str) -> Result<Vec<Cue>> {
    translate_with_context(core, cues, to, None, |_| {}).await
}

pub async fn translate_with_context(
    core: &Core,
    cues: &[Cue],
    to: &str,
    video_title: Option<&str>,
    mut on: impl FnMut(f64),
) -> Result<Vec<Cue>> {
    if cues.is_empty() {
        return Ok(vec![]);
    }
    let s = core.settings();
    let engine = s.subtitle_translate_engine.trim().to_ascii_lowercase();
    let local_ok = crate::local_llm::binary_available(&core.toolbox())
        && crate::local_llm::pick_installed_model(&core.paths.data, &s.local_llm_model).is_some();

    let use_local = match engine.as_str() {
        "local" => true,
        "ai" => false,
        _ => local_ok,
    };

    if use_local {
        let _ml_guard = crate::local_llm::acquire_translate_guard().await;
        let (base_url, model) = crate::local_llm::ensure_endpoint(core, &s.local_llm_model).await?;
        let client = reqwest::Client::builder().no_proxy().build()?;
        let llm = Llm { base_url, model, api_key: String::new() };
        let res = translate_with_options(&client, &llm, cues, to, video_title, 8, 2, true, &mut on).await;
        return res;
    }

    let routes = crate::acp_gateway::load_routes(&core.paths.data);
    if routes.text_route.mode == "acp" {
        let mut out = Vec::with_capacity(cues.len());
        let sys = build_translate_system_prompt(to, video_title);
        let chunks: Vec<&[Cue]> = cues.chunks(BATCH).collect();
        let total = chunks.len().max(1);
        for (ci, chunk) in chunks.iter().enumerate() {
            let prev_ctx: Vec<&Cue> = if ci > 0 {
                let prev = chunks[ci - 1];
                prev.iter().rev().take(2).rev().collect()
            } else {
                vec![]
            };
            let prompt = build_batch_user_prompt(chunk, &prev_ctx, false);
            let text = crate::acp_gateway::run_text(core, &sys, &prompt).await?;
            let map = parse_numbered(&text);
            for (i, c) in chunk.iter().enumerate() {
                let src = c.orig.as_deref().unwrap_or(&c.text);
                out.push(Cue::simple(c.start, c.end, map.get(&(i + 1)).cloned().unwrap_or_else(|| src.to_string())));
            }
            on((ci + 1) as f64 / total as f64);
        }
        return Ok(out);
    }

    let cfg = crate::ai_studio::effective_llm_config(core);
    if cfg.base_url.trim().is_empty() {
        bail!("还没有配置字幕翻译引擎：可在「设置 → 字幕与翻译」一键下载内置离线小模型，或配置云端 API / Ollama");
    }
    if cfg.model.trim().is_empty() {
        bail!(tr!("还没有填翻译用的模型名，在设置里填上（比如 gpt-4o-mini、qwen2.5）"));
    }
    let client = crate::ai_studio::client_for_url(core, &cfg.base_url);
    translate_with_options(
        &client,
        &Llm { base_url: cfg.base_url, model: cfg.model, api_key: cfg.api_key },
        cues,
        to,
        video_title,
        BATCH,
        2,
        false,
        &mut on,
    )
    .await
}

pub struct Llm {
    pub base_url: String,
    pub model: String,
    pub api_key: String,
}

impl Llm {
    /// 接受 `https://api.openai.com/v1`、`http://localhost:11434/v1`，也接受直接填到 `/chat/completions` 的地址。
    pub fn endpoint(&self) -> String {
        let b = self.base_url.trim().trim_end_matches('/');
        if b.ends_with("/chat/completions") {
            b.to_string()
        } else {
            format!("{b}/chat/completions")
        }
    }
}

/// 一批最多多少条。太多模型容易漏行，太少请求次数多。
const BATCH: usize = 40;

/// 解析模型回来的「编号<TAB>译文」。自动剥离 `<think>`（含未闭合截断）、忽略回显的 CONTEXT 段并限定有效行号。
pub fn parse_numbered(text: &str) -> std::collections::HashMap<usize, String> {
    parse_numbered_scoped(text, usize::MAX)
}

fn parse_numbered_scoped(text: &str, max_n: usize) -> std::collections::HashMap<usize, String> {
    static RE_TAB: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^\s*\[?(\d+)\]?\t+(.*)$").unwrap());
    static RE_PUNCT: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^\s*\[?(\d+)\]?\s*[.:：、)）]\s*(.*)$").unwrap());
    static RE_SPACE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^\s*\[?(\d+)\]?\s+(.*)$").unwrap());

    let mut clean = text.to_string();
    loop {
        let low = clean.to_ascii_lowercase();
        let Some(a) = low.find("<think>") else { break };
        if let Some(b) = low[a + 7..].find("</think>") {
            clean.replace_range(a..a + 7 + b + 8, "");
        } else {
            // 未闭合的截断 <think> 块直接裁掉，防止思考过程里的编号污染译文
            clean.truncate(a);
            break;
        }
    }
    // 如果小模型回显了 SUBTITLES TO TRANSLATE: 标题，只解析其后的正文
    if let Some(pos) = clean.to_ascii_uppercase().rfind("SUBTITLES TO TRANSLATE:") {
        clean = clean[pos + "SUBTITLES TO TRANSLATE:".len()..].to_string();
    }
    let mut map = std::collections::HashMap::new();
    let mut fallback_space = std::collections::HashMap::new();
    for l in clean.lines() {
        if l.trim_start().starts_with("```") {
            continue;
        }
        if let Some(c) = RE_TAB.captures(l).or_else(|| RE_PUNCT.captures(l)) {
            let t = c[2].trim();
            if let (Ok(n), false) = (c[1].parse::<usize>(), t.is_empty()) {
                if n >= 1 && n <= max_n {
                    map.insert(n, t.to_string());
                }
            }
        } else if let Some(c) = RE_SPACE.captures(l) {
            let t = c[2].trim();
            if let (Ok(n), false) = (c[1].parse::<usize>(), t.is_empty()) {
                if n >= 1 && n <= max_n {
                    fallback_space.entry(n).or_insert_with(|| t.to_string());
                }
            }
        }
    }
    for (n, v) in fallback_space {
        map.entry(n).or_insert(v);
    }
    map
}

fn is_loopback_endpoint(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| matches!(h, "127.0.0.1" | "localhost" | "::1")))
        .unwrap_or(false)
}

async fn translate_single_batch(
    http: &reqwest::Client,
    llm: &Llm,
    sys: &str,
    user: &str,
    disable_think: bool,
    max_n: usize,
) -> Result<std::collections::HashMap<usize, String>> {
    let ep = llm.endpoint();
    let loopback = is_loopback_endpoint(&ep);
    let is_dashscope = ep.to_ascii_lowercase().contains("dashscope.aliyuncs.com");

    let send_once = |with_think_hint: bool| {
        let mut body = serde_json::json!({
            "model": llm.model,
            "temperature": 0.15,
            "stream": false,
            "messages": [
                {"role": "system", "content": sys},
                {"role": "user", "content": user}
            ]
        });
        if with_think_hint {
            if loopback {
                body["chat_template_kwargs"] = serde_json::json!({"enable_thinking": false});
            } else if is_dashscope {
                body["enable_thinking"] = serde_json::json!(false);
            }
        }
        let mut r = http.post(&ep).timeout(std::time::Duration::from_secs(180)).json(&body);
        if !llm.api_key.trim().is_empty() {
            r = r.bearer_auth(llm.api_key.trim());
        }
        r.send()
    };

    let want_hint = disable_think && (loopback || is_dashscope);
    let mut resp = send_once(want_hint).await.map_err(|e| anyhow!(tr!("连不上翻译服务：{error}", error = e)))?;
    // 严格云端/网关拒绝扩展字段（400/422）时自动去掉扩展字段无感重试一次
    if want_hint && matches!(resp.status().as_u16(), 400 | 422) {
        resp = send_once(false).await.map_err(|e| anyhow!(tr!("连不上翻译服务：{error}", error = e)))?;
    }
    let status = resp.status();
    if !status.is_success() {
        let t = resp.text().await.unwrap_or_default();
        let (code, body) = (status.as_u16(), t.chars().take(200).collect::<String>());
        bail!(match code {
            401 | 403 => tr!("翻译服务返回了错误 {status}，检查一下设置里的 API Key：{body}", status = code, body = body),
            404 => tr!("翻译服务返回了错误 {status}，检查一下设置里的地址和模型名：{body}", status = code, body = body),
            429 => tr!("翻译服务返回了错误 {status}，请求太频繁或额度用完了：{body}", status = code, body = body),
            _ => tr!("翻译服务返回了错误 {status}：{body}", status = code, body = body),
        });
    }
    let v: serde_json::Value = resp.json().await.context(tr!("翻译服务返回的内容无法解析"))?;
    let text = v["choices"][0]["message"]["content"].as_str().ok_or_else(|| anyhow!(tr!("翻译服务没有返回译文")))?;
    let mut map = parse_numbered_scoped(text, max_n);
    // 单句补翻时，若小模型直接输出纯译文未带 "1\t" 编号，剥离 <think> 后直接采纳
    if max_n == 1 && map.is_empty() {
        let mut clean = text.to_string();
        loop {
            let low = clean.to_ascii_lowercase();
            let Some(a) = low.find("<think>") else { break };
            if let Some(b) = low[a + 7..].find("</think>") {
                clean.replace_range(a..a + 7 + b + 8, "");
            } else {
                clean.truncate(a);
                break;
            }
        }
        let one = clean.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("```")).collect::<Vec<_>>().join(" ");
        if !one.is_empty() {
            map.insert(1, one);
        }
    }
    Ok(map)
}

pub async fn translate_with(http: &reqwest::Client, llm: &Llm, cues: &[Cue], to: &str) -> Result<Vec<Cue>> {
    translate_with_options(http, llm, cues, to, None, BATCH, 1, false, &mut |_| {}).await
}

async fn translate_with_options(
    http: &reqwest::Client,
    llm: &Llm,
    cues: &[Cue],
    to: &str,
    video_title: Option<&str>,
    batch_size: usize,
    concurrency: usize,
    is_local: bool,
    on: &mut impl FnMut(f64),
) -> Result<Vec<Cue>> {
    use futures_util::stream::{self, StreamExt};

    let model_low = llm.model.to_ascii_lowercase();
    let is_thinking_model = model_low.contains("qwen3") || model_low.contains("deepseek-r1") || model_low.contains("qwq");
    let sys = build_translate_system_prompt(to, video_title);
    let chunks: Vec<Vec<Cue>> = cues.chunks(batch_size.max(1)).map(|c| c.to_vec()).collect();
    let total = chunks.len().max(1);

    let mut jobs: Vec<(usize, Vec<Cue>, Vec<Cue>)> = Vec::with_capacity(chunks.len());
    for (ci, chunk) in chunks.iter().enumerate() {
        // 专用小翻译模型（如 Hunyuan-MT / TranslateGemma）在 user prompt 里见到 CONTEXT 英文容易顺手译出导致行号整体下移，
        // 因此本地小模型只传纯编号待翻行，不附 CONTEXT 段。
        let prev = if ci > 0 && !is_local {
            let p = &chunks[ci - 1];
            p[p.len().saturating_sub(2)..].to_vec()
        } else {
            vec![]
        };
        jobs.push((ci, chunk.clone(), prev));
    }

    let mut results: Vec<Option<Vec<Cue>>> = vec![None; chunks.len()];
    let mut done_batches = 0usize;

    let mut stream = stream::iter(jobs)
        .map(|(ci, chunk, prev)| {
            let http = http.clone();
            let endpoint = Llm { base_url: llm.base_url.clone(), model: llm.model.clone(), api_key: llm.api_key.clone() };
            let sys = sys.clone();
            async move {
                let prev_refs: Vec<&Cue> = prev.iter().collect();
                let user = build_batch_user_prompt(&chunk, &prev_refs, is_thinking_model && !is_local);
                let mut map = translate_single_batch(&http, &endpoint, &sys, &user, is_thinking_model, chunk.len()).await?;
                if is_local {
                    crate::local_llm::touch_used();
                }
                let missing: Vec<(usize, Cue)> = chunk
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| !map.contains_key(&(i + 1)))
                    .map(|(i, c)| (i + 1, c.clone()))
                    .collect();
                if !missing.is_empty() && chunk.len() > 1 {
                    if is_local {
                        // 本地小模型如果出现缺行，往往是中间两句被合并导致后面行号整体前移；
                        // 若只补翻尾部会留下中间错位，因此直接把当前小批对半拆开重翻（8 -> 4+4 -> 2+2 -> 单句）确保 1:1 严丝合缝。
                        let mid = chunk.len() / 2;
                        let mut fixed = std::collections::HashMap::with_capacity(chunk.len());
                        let mut halves: Vec<(usize, &[Cue])> = vec![(0, &chunk[..mid]), (mid, &chunk[mid..])];
                        while let Some((offset, slice)) = halves.pop() {
                            if slice.is_empty() {
                                continue;
                            }
                            let sub_user = build_batch_user_prompt(slice, &[], false);
                            let sub_map = translate_single_batch(&http, &endpoint, &sys, &sub_user, is_thinking_model, slice.len())
                                .await
                                .unwrap_or_default();
                            if sub_map.len() == slice.len() {
                                for (si, _) in slice.iter().enumerate() {
                                    if let Some(val) = sub_map.get(&(si + 1)) {
                                        fixed.insert(offset + si + 1, val.clone());
                                    }
                                }
                            } else if slice.len() > 1 {
                                let m = slice.len() / 2;
                                halves.push((offset + m, &slice[m..]));
                                halves.push((offset, &slice[..m]));
                            } else if let Some(val) = sub_map.get(&1) {
                                fixed.insert(offset + 1, val.clone());
                            }
                        }
                        if fixed.len() >= map.len() {
                            map = fixed;
                        } else {
                            for (k, v) in fixed {
                                map.entry(k).or_insert(v);
                            }
                        }
                        crate::local_llm::touch_used();
                    } else {
                        for sub in missing.chunks(6) {
                            let sub_cues: Vec<Cue> = sub.iter().map(|(_, c)| c.clone()).collect();
                            let sub_user = build_batch_user_prompt(&sub_cues, &[], is_thinking_model);
                            if let Ok(sub_map) = translate_single_batch(&http, &endpoint, &sys, &sub_user, is_thinking_model, sub_cues.len()).await {
                                for (si, (orig_idx, _)) in sub.iter().enumerate() {
                                    if let Some(val) = sub_map.get(&(si + 1)) {
                                        map.insert(*orig_idx, val.clone());
                                    }
                                }
                            }
                        }
                        let still_missing: Vec<(usize, Cue)> = chunk
                            .iter()
                            .enumerate()
                            .filter(|(i, _)| !map.contains_key(&(i + 1)))
                            .map(|(i, c)| (i + 1, c.clone()))
                            .collect();
                        for (orig_idx, cue) in still_missing.into_iter().take(6) {
                            let one_user = build_batch_user_prompt(std::slice::from_ref(&cue), &[], is_thinking_model);
                            if let Ok(one_map) = translate_single_batch(&http, &endpoint, &sys, &one_user, is_thinking_model, 1).await {
                                if let Some(val) = one_map.get(&1) {
                                    map.insert(orig_idx, val.clone());
                                }
                            }
                        }
                    }
                }
                let batch_out: Vec<Cue> = chunk
                    .iter()
                    .enumerate()
                    .map(|(i, c)| {
                        let fallback = c.orig.as_deref().unwrap_or(&c.text).to_string();
                        Cue::simple(c.start, c.end, map.get(&(i + 1)).cloned().unwrap_or(fallback))
                    })
                    .collect();
                Ok::<(usize, Vec<Cue>), anyhow::Error>((ci, batch_out))
            }
        })
        .buffer_unordered(concurrency.clamp(1, 3));

    while let Some(res) = stream.next().await {
        let (ci, batch_out) = res?;
        results[ci] = Some(batch_out);
        done_batches += 1;
        on(done_batches as f64 / total as f64);
    }

    let mut out = Vec::with_capacity(cues.len());
    for slot in results {
        if let Some(mut v) = slot {
            out.append(&mut v);
        }
    }
    Ok(out)
}

/// 将原声台词和译文组装成完整的多轨 `Cue` 列表（保留 `orig`、`lang`、`zh`、`en`）。
fn merge_tracks(base: &[Cue], translated: Vec<Cue>, src_lang: &str, target_code: &str, bilingual: bool) -> Vec<Cue> {
    base.iter()
        .zip(translated.into_iter())
        .map(|(orig, trans)| {
            let mut c = orig.normalized();
            let ot = c.orig.clone().unwrap_or_else(|| c.text.trim().to_string());
            let tt = trans.text.trim().to_string();
            if c.lang.is_none() && !src_lang.is_empty() {
                c.lang = Some(src_lang.to_string());
            }
            if src_lang == "zh" && c.zh.is_none() {
                c.zh = Some(ot.clone());
            } else if src_lang == "en" && c.en.is_none() {
                c.en = Some(ot.clone());
            }
            // 漏行回退原文时不污染目标语轨（仅在译文与原声确实不同或原声即为目标语时写入）
            let same_as_orig = !ot.is_empty() && tt == ot && src_lang != target_code;
            match target_code {
                "zh" if !tt.is_empty() && !same_as_orig => {
                    c.zh = Some(tt.clone());
                }
                "en" if !tt.is_empty() && !same_as_orig => {
                    c.en = Some(tt.clone());
                }
                _ => {}
            }
            c.text = if bilingual {
                match (&c.zh, &c.en) {
                    (Some(z), Some(e)) if z != e => format!("{z}\n{e}"),
                    (Some(z), None) if !ot.is_empty() && z != &ot => format!("{z}\n{ot}"),
                    _ if !tt.is_empty() && !ot.is_empty() && tt != ot => format!("{tt}\n{ot}"),
                    _ => if !tt.is_empty() { tt } else { ot },
                }
            } else if !tt.is_empty() {
                tt
            } else {
                ot
            };
            c
        })
        .collect()
}

/// 直接翻译素材库中已有的台词（**绝不重跑 Whisper**），支持 `"auto"` 双向中英、`"both"`（三语视频补全中+英）或指定 `"zh"` / `"en"`。
pub async fn translate_existing_cues(
    core: &Core,
    asset_id: i64,
    target: &str,
    mut on: impl FnMut(f64),
) -> Result<Vec<Cue>> {
    let existing = core.lib.get_cues(asset_id)?;
    if existing.is_empty() {
        bail!("这条素材还没有台词，请先提取或识别原声字幕");
    }
    let asset_title = core.lib.get(asset_id)?.map(|a| a.title);
    let hint = existing.iter().find_map(|c| c.lang.as_deref());
    let src_lang = detect_cues_language(&existing, hint);

    let targets: Vec<String> = match target.trim().to_ascii_lowercase().as_str() {
        "both" => vec!["zh".to_string(), "en".to_string()],
        "" | "auto" | "bilingual" | "zh-en" | "en-zh" => {
            vec![if src_lang == "zh" { "en".to_string() } else { "zh".to_string() }]
        }
        other => {
            let n = normalize_lang_code(other);
            vec![if n.is_empty() { "zh".to_string() } else { n }]
        }
    };

    let mut cur = existing;
    let total_steps = targets.len().max(1) as f64;
    for (step_idx, want_code) in targets.into_iter().enumerate() {
        let base_p = step_idx as f64 / total_steps;
        let step_w = 1.0 / total_steps;
        if want_code == src_lang {
            cur = cur
                .into_iter()
                .map(|mut c| {
                    c = c.normalized();
                    let o = c.orig.clone().unwrap_or_else(|| c.text.clone());
                    if want_code == "zh" {
                        c.zh = Some(o);
                    } else if want_code == "en" {
                        c.en = Some(o);
                    }
                    c.lang = Some(src_lang.clone());
                    c
                })
                .collect();
            on(base_p + step_w);
            continue;
        }
        let already_has = cur
            .iter()
            .filter(|c| match want_code.as_str() {
                "zh" => c.zh.as_deref().is_some_and(|s| !s.trim().is_empty()),
                "en" => c.en.as_deref().is_some_and(|s| !s.trim().is_empty()),
                _ => false,
            })
            .count();
        if already_has * 5 >= cur.len() * 4 {
            on(base_p + step_w);
            continue;
        }
        let to_name = target_display_name(&want_code);
        let translated = translate_with_context(core, &cur, to_name, asset_title.as_deref(), |p| on(base_p + p * step_w)).await?;
        cur = merge_tracks(&cur, translated, &src_lang, &want_code, true);
    }

    core.lib.set_cues(asset_id, &cur)?;
    core.emit(crate::model::Event::Library);
    on(1.0);
    Ok(cur)
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedResult {
    pub path: PathBuf,
    pub tracks: Vec<String>,
    pub in_place: bool,
    pub asset_id: i64,
}

fn iso639_2_code(code: &str) -> &'static str {
    match normalize_lang_code(code).as_str() {
        "zh" => "zho",
        "en" => "eng",
        "ja" => "jpn",
        "ko" => "kor",
        "fr" => "fra",
        "de" => "deu",
        "es" => "spa",
        "ru" => "rus",
        _ => "und",
    }
}

/// 将素材库中的多轨字幕无损封装进视频容器（MP4 `mov_text` / MKV `srt`，`-c:v copy -c:a copy`）。
/// 自动写入「中英双语（默认）/ 简体中文 / English」或单语原声软轨，封装完成后立刻清理临时 `.srt`，目录零残留。
pub async fn embed_into_video(
    core: &Core,
    asset_id: i64,
    in_place: bool,
    mut on: impl FnMut(f64),
) -> Result<EmbedResult> {
    let a = core
        .lib
        .get(asset_id)?
        .ok_or_else(|| anyhow!("找不到素材 #{asset_id}"))?;
    if a.kind != "video" {
        bail!("只有视频文件支持封装软字幕轨");
    }
    let video_path = PathBuf::from(&a.path);
    if !video_path.exists() {
        bail!("找不到视频文件：{}", video_path.display());
    }
    let raw_cues = core.lib.get_cues(asset_id)?;
    if raw_cues.is_empty() {
        bail!("这条视频还没有字幕，请先识别或提取字幕后再封装");
    }

    let cues: Vec<Cue> = raw_cues.into_iter().map(|c| c.normalized()).collect();
    let total = cues.len().max(1);
    let zh_cnt = cues.iter().filter(|c| c.zh.as_deref().is_some_and(|s| !s.trim().is_empty())).count();
    let en_cnt = cues.iter().filter(|c| c.en.as_deref().is_some_and(|s| !s.trim().is_empty())).count();
    let has_zh = zh_cnt * 10 >= total * 3;
    let has_en = en_cnt * 10 >= total * 3;
    let hint = cues.iter().find_map(|c| c.lang.as_deref());
    let src_lang = detect_cues_language(&cues, hint);

    let work = core.paths.work.join(format!("embed-{asset_id}-{}", crate::util::now_ms()));
    tokio::fs::create_dir_all(&work).await?;

    let mut specs: Vec<(String, String, Vec<Cue>)> = Vec::new();
    if has_zh && has_en {
        let bi: Vec<Cue> = cues
            .iter()
            .map(|c| {
                let z = c.zh.as_deref().unwrap_or("").trim();
                let e = c.en.as_deref().unwrap_or("").trim();
                let o = c.orig.as_deref().unwrap_or(&c.text).trim();
                let txt = match (z.is_empty(), e.is_empty()) {
                    (false, false) if z != e => format!("{z}\n{e}"),
                    (false, _) => z.to_string(),
                    (_, false) => e.to_string(),
                    _ => o.to_string(),
                };
                Cue::simple(c.start, c.end, txt)
            })
            .collect();
        let zh_only: Vec<Cue> = cues
            .iter()
            .map(|c| {
                let t = c.zh.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| c.orig.as_deref().unwrap_or(&c.text));
                Cue::simple(c.start, c.end, t.trim().to_string())
            })
            .collect();
        let en_only: Vec<Cue> = cues
            .iter()
            .map(|c| {
                let t = c.en.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| c.orig.as_deref().unwrap_or(&c.text));
                Cue::simple(c.start, c.end, t.trim().to_string())
            })
            .collect();
        specs.push(("zho".into(), "中英双语".into(), bi));
        specs.push(("zho".into(), "简体中文".into(), zh_only));
        specs.push(("eng".into(), "English".into(), en_only));
    } else if has_zh && src_lang != "zh" && src_lang != "en" {
        let bi: Vec<Cue> = cues
            .iter()
            .map(|c| {
                let z = c.zh.as_deref().unwrap_or("").trim();
                let o = c.orig.as_deref().unwrap_or(&c.text).trim();
                let txt = if !z.is_empty() && !o.is_empty() && z != o { format!("{z}\n{o}") } else if !z.is_empty() { z.to_string() } else { o.to_string() };
                Cue::simple(c.start, c.end, txt)
            })
            .collect();
        let zh_only: Vec<Cue> = cues
            .iter()
            .map(|c| Cue::simple(c.start, c.end, c.zh.as_deref().unwrap_or(&c.text).trim().to_string()))
            .collect();
        let orig_only: Vec<Cue> = cues
            .iter()
            .map(|c| Cue::simple(c.start, c.end, c.orig.as_deref().unwrap_or(&c.text).trim().to_string()))
            .collect();
        specs.push(("zho".into(), "双语字幕".into(), bi));
        specs.push(("zho".into(), "简体中文".into(), zh_only));
        specs.push((iso639_2_code(&src_lang).into(), "原声字幕".into(), orig_only));
    } else if has_zh {
        let zh_only: Vec<Cue> = cues
            .iter()
            .map(|c| Cue::simple(c.start, c.end, c.zh.as_deref().unwrap_or(&c.text).trim().to_string()))
            .collect();
        specs.push(("zho".into(), "简体中文".into(), zh_only));
    } else if has_en {
        let en_only: Vec<Cue> = cues
            .iter()
            .map(|c| Cue::simple(c.start, c.end, c.en.as_deref().unwrap_or(&c.text).trim().to_string()))
            .collect();
        specs.push(("eng".into(), "English".into(), en_only));
    } else {
        let orig_only: Vec<Cue> = cues
            .iter()
            .map(|c| Cue::simple(c.start, c.end, c.orig.as_deref().unwrap_or(&c.text).trim().to_string()))
            .collect();
        specs.push((iso639_2_code(&src_lang).into(), "原声字幕".into(), orig_only));
    }

    let mut tracks = Vec::with_capacity(specs.len());
    let mut track_names = Vec::with_capacity(specs.len());
    for (idx, (lang, title, list)) in specs.into_iter().enumerate() {
        let p = work.join(format!("track-{idx}.srt"));
        tokio::fs::write(&p, to_srt(&list)).await?;
        track_names.push(title.clone());
        tracks.push(crate::ffmpeg::SoftSubTrack { lang, title, path: p });
    }

    let out_res = crate::ffmpeg::embed_soft_subtitles(&core.toolbox(), &video_path, &tracks, in_place, &mut on).await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    let out_path = out_res?;

    let final_asset_id = if in_place {
        if let Ok(m) = tokio::fs::metadata(&out_path).await {
            let _ = core.lib.update_size(asset_id, m.len());
        }
        core.emit(crate::model::Event::Library);
        asset_id
    } else {
        let nid = core.import_file(&out_path, Some(asset_id), None).await?;
        let _ = core.lib.set_cues(nid, &cues);
        core.emit(crate::model::Event::Library);
        nid
    };

    Ok(EmbedResult {
        path: out_path,
        tracks: track_names,
        in_place,
        asset_id: final_asset_id,
    })
}

/// 完整流程：取字幕 → 可选翻译（智能双向或指定语种）→ 可选落盘 → 写回素材库多轨 `asset_cues`。
pub async fn run(core: &Core, asset_id: i64, url: &str, media: &Path, o: &SubOpts, mut on: impl FnMut(f64)) -> Result<SubResult> {
    crate::tasks::sweep_scratch(&core.paths.work);
    let work = core.paths.work.join(format!("subs-{asset_id}-{}", crate::util::now_ms()));
    let model = o.model.clone().unwrap_or_else(|| core.settings().whisper_model);
    let (raw_orig_cues, lang, source) = match o.source {
        Source::Platform => {
            let (c, l) = platform(core, url, o.language.as_deref(), &work).await?;
            (c, l, "platform")
        }
        Source::Whisper => {
            let (c, l) = whisper(core, media, o.language.as_deref(), &model, &mut on).await?;
            (c, l, "whisper.cpp")
        }
        Source::Auto => match platform(core, url, o.language.as_deref(), &work).await {
            Ok((c, l)) => (c, l, "platform"),
            Err(_) => {
                let (c, l) = whisper(core, media, o.language.as_deref(), &model, &mut on).await?;
                (c, l, "whisper.cpp")
            }
        },
    };
    let src_lang = detect_cues_language(&raw_orig_cues, (!lang.is_empty()).then_some(lang.as_str()));
    let orig_cues: Vec<Cue> = raw_orig_cues
        .into_iter()
        .map(|mut c| {
            let t = c.text.trim().to_string();
            c.orig = Some(t.clone());
            if !src_lang.is_empty() {
                c.lang = Some(src_lang.clone());
            }
            if src_lang == "zh" {
                c.zh = Some(t);
            } else if src_lang == "en" {
                c.en = Some(t);
            }
            c
        })
        .collect();

    let asset_title = core.lib.get(asset_id)?.map(|a| a.title);
    let (cues, effective_target) = match &o.translate_to {
        Some(raw_to) => {
            let target_code = if matches!(raw_to.trim().to_ascii_lowercase().as_str(), "" | "auto" | "bilingual") {
                if src_lang == "zh" { "en".to_string() } else { "zh".to_string() }
            } else {
                let n = normalize_lang_code(raw_to);
                if n.is_empty() { "zh".to_string() } else { n }
            };
            if target_code == src_lang {
                (orig_cues, Some(target_code))
            } else {
                let to_name = target_display_name(&target_code);
                let trans_cues = translate_with_context(core, &orig_cues, to_name, asset_title.as_deref(), |p| on(0.65 + p * 0.35)).await?;
                (merge_tracks(&orig_cues, trans_cues, &src_lang, &target_code, o.bilingual), Some(target_code))
            }
        }
        None => (orig_cues, None),
    };

    let out = if o.write_file {
        let (body, ext) = render(&cues, &o.format)?;
        let suffix = match (&effective_target, o.bilingual) {
            (Some(t), true) => format!(".bilingual-{}", crate::util::safe_name(t)),
            (Some(t), false) => format!(".{}", crate::util::safe_name(t)),
            (None, _) if !src_lang.is_empty() => format!(".{}", crate::util::safe_name(&src_lang)),
            _ => String::new(),
        };
        let stem = media.file_stem().unwrap_or_default().to_string_lossy().to_string();
        let out_path = crate::util::unique_path(media.with_file_name(format!("{stem}{suffix}.{ext}")));
        tokio::fs::write(&out_path, body).await?;
        out_path
    } else {
        PathBuf::new()
    };
    core.lib.set_cues(asset_id, &cues)?;
    core.emit(crate::model::Event::Library);
    Ok(SubResult { path: out, source, language: Some(src_lang).filter(|l| !l.is_empty()), cues: cues.len(), list: cues })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 语音识别跑到一半取消：`whisper-cli` 和它起的子进程都要立即结束，转出来的音频与临时目录也删掉
    #[tokio::test]
    async fn cancel_whisper_kills_cli() {
        use crate::tools::testkit;
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::config::Paths::portable(&dir.path().join("home"));
        paths.ensure().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();

        let ff = testkit::fake(
            dir.path(),
            "ffmpeg",
            "for a; do last=\"$a\"; done\nprintf RIFF > \"$last\"",
            "[IO.File]::WriteAllText($args[-1], 'RIFF')",
        );
        let pidf = dir.path().join("whisper.pid");
        let _wcli = testkit::fake(
            &bin_dir,
            "whisper-cli",
            &format!("echo 'whisper_print_progress_callback: progress =  15%' >&2\n{}", testkit::sh_wait_child(&pidf)),
            &format!("[Console]::Error.WriteLine('whisper_print_progress_callback: progress =  15%')\n[Console]::Error.Flush()\n{}", testkit::ps_wait_child(&pidf)),
        );
        let models_dir = paths.data.join("models");
        std::fs::create_dir_all(&models_dir).unwrap();
        let model_file = std::fs::File::create(models_dir.join("ggml-small-q5_1.bin")).unwrap();
        model_file.set_len(11_000_000).unwrap();

        let media = dir.path().join("a.mp4");
        std::fs::write(&media, b"x").unwrap();
        let core = Core::open(crate::queue::Options { paths: paths.clone(), sidecar_dir: Some(bin_dir), restore: false }).await.unwrap();
        core.patch_settings(&serde_json::json!({"ffmpegPath": ff.display().to_string()})).unwrap();

        let id = core.new_task_id();
        let c2 = core.clone();
        let task = tokio::spawn(async move {
            let c3 = c2.clone();
            c2.run_task_as(id, "subtitle", "测试".into(), None, |rep| async move {
                whisper(&c3, &media, None, "small", |p| rep.pct(p)).await.map(|_| serde_json::json!({}))
            })
            .await
        });
        let pids = testkit::read_pids(&pidf).await;
        assert!(
            std::fs::read_dir(&paths.work).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with("whisper-")),
            "转出来的音频在 work/whisper-…"
        );
        assert!(core.cancel_task(id));
        let r = task.await.unwrap();
        assert!(r.is_err(), "取消以后任务报 CANCELLED");
        for p in pids {
            assert!(testkit::gone(p).await, "取消以后 whisper-cli 或它的子进程（{p}）还在");
        }
        assert!(
            !std::fs::read_dir(&paths.work).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with("whisper-")),
            "转出来的音频要删掉"
        );
    }

    #[test]
    fn whisper_cli_output_and_bilingual_ass() {
        assert_eq!(parse_whisper_cli_progress("whisper_print_progress_callback: progress =  45%"), Some(0.45));
        assert_eq!(parse_whisper_cli_progress("random log line"), None);

        let sample_json = r#"{
          "result": { "language": "zh" },
          "transcription": [
            { "offsets": { "from": 0, "to": 2400 }, "text": " 大家好，欢迎来到电影拉片室 " },
            { "offsets": { "from": 2400, "to": 2400 }, "text": "hallucinated zero len" },
            { "offsets": { "from": 2500, "to": 5000 }, "text": "   " }
          ]
        }"#;
        let (cues, lang) = parse_whisper_cli_json(sample_json, None).unwrap();
        assert_eq!(lang, "zh");
        assert_eq!(cues.len(), 1);
        assert_eq!((cues[0].start, cues[0].end, cues[0].text.as_str()), (0.0, 2.4, "大家好，欢迎来到电影拉片室"));

        let bi = vec![Cue::simple(1.5, 4.25, "是什么风把你吹到了守门人的国度？\nWhat brings you to the land of the gatekeepers?")];
        let ass = to_ass(&bi);
        assert!(ass.contains("PlayResX: 1920") && ass.contains("PlayResY: 1080"));
        assert!(ass.contains("0:00:01.50,0:00:04.25"));
        assert!(ass.contains(r"是什么风把你吹到了守门人的国度？\N{\fs38\c&H00D8D8D8&}What brings you to the land of the gatekeepers?"));
    }
    #[test]
    fn roundtrip() {
        let c = vec![Cue::simple(107.0, 110.5, "What brings you to the land of the gatekeepers?"), Cue::simple(3723.25, 3724.0, "A dragon.")];
        let srt = to_srt(&c);
        assert!(srt.contains("00:01:47,000 --> 00:01:50,500"));
        assert!(srt.contains("01:02:03,250"));
        assert_eq!(parse(&srt), c);
        let vtt = to_vtt(&c);
        assert!(vtt.starts_with("WEBVTT"));
        assert_eq!(parse(&vtt), c);
        assert_eq!(to_txt(&c), "What brings you to the land of the gatekeepers?\nA dragon.");
    }
    #[test]
    fn youtube_auto() {
        let v = "WEBVTT\nKind: captions\n\n00:00:01.000 --> 00:00:02.000 align:start position:0%\nhello<00:00:01.500><c> world</c>\n\n00:00:02.000 --> 00:00:03.000\nhello world\n\n";
        let c = parse(v);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].text, "hello world");
        assert_eq!(c[0].end, 3.0);
    }
    #[test]
    fn site_tracks() {
        let v = serde_json::json!({
            "subtitles": {"en": [{"ext": "vtt", "name": "English"}], "de": [{"ext": "vtt", "name": "Deutsch"}], "live_chat": [{}]},
            "automatic_captions": {"en-orig": [{"ext": "vtt", "name": "English (Original)"}], "fr": [{"name": "French"}], "ja": [{}], "ko": [{}], "es": [{}], "it": [{}], "pt": [{}]}
        });
        let t = tracks_from_info(&v);
        // 人工字幕 de、en；自动字幕只列原始语言，而且英文已经有人工字幕，不再列
        assert_eq!(t.iter().map(|x| x.code.as_str()).collect::<Vec<_>>(), vec!["de", "en"]);
        assert!(t.iter().all(|x| !x.auto));
        let v = serde_json::json!({"automatic_captions": {"zh-Hans-orig": [{"name": "Chinese (Simplified) (Original)"}], "en": [{}], "de": [{}], "fr": [{}], "ja": [{}], "ko": [{}], "es": [{}]}});
        let t = tracks_from_info(&v);
        assert_eq!(t, vec![Track { code: "zh-Hans-orig".into(), name: "Chinese (Simplified)".into(), auto: true }]);
        assert!(tracks_from_info(&serde_json::json!({"title": "x"})).is_empty());
    }
    #[test]
    fn numbered() {
        let m = parse_numbered("```\n1\t你好\n2. 世界\n3：第三行\n[4] 四\n5 五\n6\t\n```");
        assert_eq!(m[&1], "你好");
        assert_eq!(m[&2], "世界");
        assert_eq!(m[&3], "第三行");
        assert_eq!(m[&4], "四");
        assert_eq!(m[&5], "五");
        assert!(!m.contains_key(&6));
    }
    #[test]
    fn endpoint() {
        let l = |u: &str| Llm { base_url: u.into(), model: "m".into(), api_key: String::new() }.endpoint();
        assert_eq!(l("https://api.openai.com/v1/"), "https://api.openai.com/v1/chat/completions");
        assert_eq!(l("http://x/v1/chat/completions"), "http://x/v1/chat/completions");
    }

    /// 本机起一个假的 OpenAI 兼容接口：按「编号<TAB>原文」回「编号<TAB>[译]原文」，
    /// 检查分批、鉴权头、时间轴不变，以及漏行时保留原文。
    #[tokio::test]
    async fn translate_mock_server() {
        use axum::{extract::State, http::HeaderMap, routing::post, Json, Router};
        use std::sync::{Arc, Mutex};
        type Seen = Arc<Mutex<Vec<(Option<String>, String, usize)>>>;
        async fn chat(State(seen): State<Seen>, h: HeaderMap, Json(v): Json<serde_json::Value>) -> Json<serde_json::Value> {
            let user = v["messages"][1]["content"].as_str().unwrap_or("").to_string();
            let lines: Vec<&str> = user.lines().collect();
            seen.lock().unwrap().push((h.get("authorization").map(|x| x.to_str().unwrap().to_string()), v["model"].as_str().unwrap().to_string(), lines.len()));
            // 故意漏掉批量里的编号 3（验证小批补翻自动找回），以及彻底跳过含 "drop_me" 的行（验证最终兜底保留原文）
            let reply: String = lines
                .iter()
                .filter_map(|l| l.split_once('\t'))
                .filter(|(n, t)| *n != "3" && !t.contains("drop_me"))
                .map(|(n, t)| format!("{n}\t[译]{t}\n"))
                .collect();
            Json(serde_json::json!({"choices": [{"message": {"role": "assistant", "content": reply}}]}))
        }
        let seen: Seen = Default::default();
        let app = Router::new().route("/v1/chat/completions", post(chat)).with_state(seen.clone());
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let cues: Vec<Cue> = (0..45)
            .map(|i| {
                let txt = if i == 42 { "drop_me\nsecond".to_string() } else { format!("line {i}\nsecond") };
                Cue::simple(i as f64, i as f64 + 0.8, txt)
            })
            .collect();
        let llm = Llm { base_url: format!("http://127.0.0.1:{port}/v1"), model: "test-model".into(), api_key: "sk-test".into() };
        let out = translate_with(&reqwest::Client::new(), &llm, &cues, "中文").await.unwrap();
        assert_eq!(out.len(), 45);
        assert_eq!(out[0].text, "[译]line 0 second");
        assert_eq!((out[44].start, out[44].end), (44.0, 44.8));
        assert_eq!(out[44].text, "[译]line 44 second");
        // 批次里偶然漏掉的第 3 行已被小批补翻自动找回
        assert_eq!(out[2].text, "[译]line 2 second");
        // 彻底拒答/补翻仍缺失的行安全保留原文
        assert_eq!(out[42].text, "drop_me\nsecond");
        let seen = seen.lock().unwrap();
        // 2 个主批次 + 各自的小批/单句补翻
        assert!(seen.len() >= 4, "seen={:?}", *seen);
        assert_eq!(seen[0], (Some("Bearer sk-test".into()), "test-model".into(), 40));
        // 服务报错时给出人话
        let bad = Llm { base_url: format!("http://127.0.0.1:{port}/nope"), model: "m".into(), api_key: String::new() };
        let e = translate_with(&reqwest::Client::new(), &bad, &cues[..1], "中文").await.unwrap_err().to_string();
        assert!(e.contains("404"), "{e}");
    }

    #[test]
    fn hallucination_filter_and_multitrack_normalize() {
        let noisy = vec![
            Cue::simple(0.0, 2.0, "谢谢观看！"),
            Cue::simple(2.0, 4.0, "Hello everyone"),
            Cue::simple(4.0, 6.0, "Hello everyone"),
            Cue::simple(6.0, 8.0, "Hello everyone"),
            Cue::simple(8.0, 10.0, "Subtitles by Amara.org"),
            Cue::simple(10.0, 12.0, "Welcome back to the channel"),
        ];
        let clean = filter_whisper_hallucinations(noisy);
        assert_eq!(clean.len(), 3);
        assert_eq!(clean[0].text, "Hello everyone");
        assert_eq!(clean[2].text, "Welcome back to the channel");
        assert_eq!(detect_cues_language(&clean, None), "en");

        let bi = Cue::simple(1.0, 3.0, "大家好\nHello everyone").normalized();
        assert_eq!(bi.zh.as_deref(), Some("大家好"));
        assert_eq!(bi.en.as_deref(), Some("Hello everyone"));
        assert_eq!(bi.orig.as_deref(), Some("Hello everyone"));
    }
}
