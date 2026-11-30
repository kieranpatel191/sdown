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
    /// 翻译成哪种语言（需要在设置里配置翻译接口）
    #[serde(alias = "translateTo")]
    pub translate_to: Option<String>,
    pub model: Option<String>,
    /// 双语对照字幕（译文在上、原文在下）
    #[serde(default)]
    pub bilingual: bool,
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
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cue {
    pub start: f64,
    pub end: f64,
    pub text: String,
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
        out.push(Cue { start, end, text });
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
                    cues.push(Cue { start, end, text: text.to_string() });
                }
            }
        }
    }
    Ok((cues, language))
}

/// 本地识别（原生 `whisper-cli` + GGML 量化模型）。
pub async fn whisper(core: &Core, media: &Path, lang: Option<&str>, model: &str, mut on: impl FnMut(f64)) -> Result<(Vec<Cue>, String)> {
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
        .arg("-l")
        .arg(&lang_arg);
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
    let (cues, detected_lang) = parse_whisper_cli_json(&json_text, lang)?;
    on(1.0);
    Ok((cues, detected_lang))
}

/// 用本地 ACP 文本路由或 OpenAI 兼容接口逐批翻译，保持时间轴不变（自动读取 `ai-secrets.json` 中的密钥并绕过本地代理）。
pub async fn translate(core: &Core, cues: &[Cue], to: &str) -> Result<Vec<Cue>> {
    let routes = crate::acp_gateway::load_routes(&core.paths.data);
    if routes.text_route.mode == "acp" {
        let mut out = Vec::with_capacity(cues.len());
        let sys = format!(
            "You are a subtitle translator. Translate each subtitle line the user sends into {to}. Each line is in the form \"number<TAB>original text\". Reply in the same form, \"number<TAB>translation\", keeping the numbers and the number of lines unchanged. Don't merge or split lines, and don't output anything else."
        );
        for chunk in cues.chunks(BATCH) {
            let numbered: String = chunk
                .iter()
                .enumerate()
                .map(|(i, c)| format!("{}\t{}\n", i + 1, c.text.replace('\n', " ")))
                .collect();
            let text = crate::acp_gateway::run_text(core, &sys, &numbered).await?;
            let map = parse_numbered(&text);
            for (i, c) in chunk.iter().enumerate() {
                out.push(Cue {
                    start: c.start,
                    end: c.end,
                    text: map.get(&(i + 1)).cloned().unwrap_or_else(|| c.text.clone()),
                });
            }
        }
        return Ok(out);
    }

    let cfg = crate::ai_studio::effective_llm_config(core);
    if cfg.base_url.trim().is_empty() {
        bail!(tr!("还没有设置翻译服务，在设置里填一个 OpenAI 兼容的地址（本地 Ollama 也可以）"));
    }
    if cfg.model.trim().is_empty() {
        bail!(tr!("还没有填翻译用的模型名，在设置里填上（比如 gpt-4o-mini、qwen2.5）"));
    }
    let client = crate::ai_studio::client_for_url(core, &cfg.base_url);
    translate_with(&client, &Llm { base_url: cfg.base_url, model: cfg.model, api_key: cfg.api_key }, cues, to).await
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

/// 解析模型回来的「编号<TAB>译文」。容忍「1. 译文」「1: 译文」「[1] 译文」和代码块包裹（自动剥离 `<think>` 块）。
pub fn parse_numbered(text: &str) -> std::collections::HashMap<usize, String> {
    let mut clean = text.to_string();
    while let Some(a) = clean.to_ascii_lowercase().find("<think>") {
        if let Some(b) = clean.to_ascii_lowercase()[a + 7..].find("</think>") {
            clean.replace_range(a..a + 7 + b + 8, "");
        } else {
            break;
        }
    }
    let re = regex::Regex::new(r"^\s*\[?(\d+)\]?\s*(?:\t|[.:：、)）]\s*|\s+)(.*)$").unwrap();
    let mut map = std::collections::HashMap::new();
    for l in clean.lines() {
        if l.trim_start().starts_with("```") {
            continue;
        }
        if let Some(c) = re.captures(l) {
            let t = c[2].trim();
            if let (Ok(n), false) = (c[1].parse::<usize>(), t.is_empty()) {
                map.entry(n).or_insert_with(|| t.to_string());
            }
        }
    }
    map
}

pub async fn translate_with(http: &reqwest::Client, llm: &Llm, cues: &[Cue], to: &str) -> Result<Vec<Cue>> {
    let mut out = Vec::with_capacity(cues.len());
    for chunk in cues.chunks(BATCH) {
        let numbered: String = chunk.iter().enumerate().map(|(i, c)| format!("{}\t{}\n", i + 1, c.text.replace('\n', " "))).collect();
        let body = serde_json::json!({
            "model": llm.model,
            "temperature": 0.2,
            "stream": false,
            "messages": [
                // 给模型看的提示词：只用英文，不跟界面语言（docs/I18N.md 第 1 节）
                {"role": "system", "content": format!("You are a subtitle translator. Translate each subtitle line the user sends into {to}. Each line is in the form \"number<TAB>original text\". Reply in the same form, \"number<TAB>translation\", keeping the numbers and the number of lines unchanged. Don't merge or split lines, and don't output anything else.")},
                {"role": "user", "content": numbered}
            ]
        });
        let mut r = http.post(llm.endpoint()).timeout(std::time::Duration::from_secs(180)).json(&body);
        if !llm.api_key.trim().is_empty() {
            r = r.bearer_auth(llm.api_key.trim());
        }
        let resp = r.send().await.map_err(|e| anyhow!(tr!("连不上翻译服务：{error}", error = e)))?;
        let status = resp.status();
        if !status.is_success() {
            let t = resp.text().await.unwrap_or_default();
            // 按状态码给一句提示：四种整句，不拼片段（docs/I18N.md 2.3）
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
        let map = parse_numbered(text);
        for (i, c) in chunk.iter().enumerate() {
            out.push(Cue { start: c.start, end: c.end, text: map.get(&(i + 1)).cloned().unwrap_or_else(|| c.text.clone()) });
        }
    }
    Ok(out)
}

/// 完整流程：取字幕 → 可选翻译（单语或双语对照）→ 写文件 → 写回素材库 `asset_cues`。
pub async fn run(core: &Core, asset_id: i64, url: &str, media: &Path, o: &SubOpts, mut on: impl FnMut(f64)) -> Result<SubResult> {
    crate::tasks::sweep_scratch(&core.paths.work);
    let work = core.paths.work.join(format!("subs-{asset_id}-{}", crate::util::now_ms()));
    let model = o.model.clone().unwrap_or_else(|| core.settings().whisper_model);
    let (orig_cues, lang, source) = match o.source {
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
    let cues = match &o.translate_to {
        Some(to) => {
            let trans_cues = translate(core, &orig_cues, to).await?;
            if o.bilingual {
                orig_cues
                    .iter()
                    .zip(trans_cues.into_iter())
                    .map(|(orig, trans)| {
                        let tt = trans.text.trim();
                        let ot = orig.text.trim();
                        let merged = if tt.is_empty() {
                            ot.to_string()
                        } else if ot.is_empty() || tt == ot {
                            tt.to_string()
                        } else {
                            format!("{tt}\n{ot}")
                        };
                        Cue { start: trans.start, end: trans.end, text: merged }
                    })
                    .collect()
            } else {
                trans_cues
            }
        }
        None => orig_cues,
    };
    let (body, ext) = render(&cues, &o.format)?;
    // 语言代码来自 AI 助手的参数、识别结果：当文件名的一部分用，先清理（不许带 / \ 这类，免得写到别的目录去）
    let suffix = match (&o.translate_to, o.bilingual) {
        (Some(t), true) => format!(".bilingual-{}", crate::util::safe_name(t)),
        (Some(t), false) => format!(".{}", crate::util::safe_name(t)),
        (None, _) if !lang.is_empty() => format!(".{}", crate::util::safe_name(&lang)),
        _ => String::new(),
    };
    let stem = media.file_stem().unwrap_or_default().to_string_lossy().to_string();
    let out = crate::util::unique_path(media.with_file_name(format!("{stem}{suffix}.{ext}")));
    tokio::fs::write(&out, body).await?;
    core.lib.set_cues(asset_id, &cues)?;
    core.emit(crate::model::Event::Library);
    Ok(SubResult { path: out, source, language: Some(lang).filter(|l| !l.is_empty()), cues: cues.len(), list: cues })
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

        let bi = vec![Cue {
            start: 1.5,
            end: 4.25,
            text: "是什么风把你吹到了守门人的国度？\nWhat brings you to the land of the gatekeepers?".into(),
        }];
        let ass = to_ass(&bi);
        assert!(ass.contains("PlayResX: 1920") && ass.contains("PlayResY: 1080"));
        assert!(ass.contains("0:00:01.50,0:00:04.25"));
        assert!(ass.contains(r"是什么风把你吹到了守门人的国度？\N{\fs38\c&H00D8D8D8&}What brings you to the land of the gatekeepers?"));
    }
    #[test]
    fn roundtrip() {
        let c = vec![Cue { start: 107.0, end: 110.5, text: "What brings you to the land of the gatekeepers?".into() }, Cue { start: 3723.25, end: 3724.0, text: "A dragon.".into() }];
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
            // 故意漏掉编号 3 的那一行
            let reply: String = lines.iter().filter_map(|l| l.split_once('\t')).filter(|(n, _)| *n != "3").map(|(n, t)| format!("{n}\t[译]{t}\n")).collect();
            Json(serde_json::json!({"choices": [{"message": {"role": "assistant", "content": reply}}]}))
        }
        let seen: Seen = Default::default();
        let app = Router::new().route("/v1/chat/completions", post(chat)).with_state(seen.clone());
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let cues: Vec<Cue> = (0..45).map(|i| Cue { start: i as f64, end: i as f64 + 0.8, text: format!("line {i}\nsecond") }).collect();
        let llm = Llm { base_url: format!("http://127.0.0.1:{port}/v1"), model: "test-model".into(), api_key: "sk-test".into() };
        let out = translate_with(&reqwest::Client::new(), &llm, &cues, "中文").await.unwrap();
        assert_eq!(out.len(), 45);
        assert_eq!(out[0].text, "[译]line 0 second");
        assert_eq!((out[44].start, out[44].end), (44.0, 44.8));
        assert_eq!(out[44].text, "[译]line 44 second");
        // 漏掉的行保留原文（每批的第 3 行）
        assert_eq!(out[2].text, "line 2\nsecond");
        assert_eq!(out[42].text, "line 42\nsecond");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0], (Some("Bearer sk-test".into()), "test-model".into(), 40));
        assert_eq!(seen[1].2, 5);
        // 服务报错时给出人话
        let bad = Llm { base_url: format!("http://127.0.0.1:{port}/nope"), model: "m".into(), api_key: String::new() };
        let e = translate_with(&reqwest::Client::new(), &bad, &cues[..1], "中文").await.unwrap_err().to_string();
        assert!(e.contains("404"), "{e}");
    }
}
