//! 素材库 AI 自动归类（sdown 增强版）：
//! 零门槛三层智能调度，免去必须配置云端付费密钥的门槛：
//! 1. 本机 ACP 智能体网关（`acp_gateway::run_text` / `run_vision`，支持 agy / codex / claude / gemini / dsh）
//! 2. 已配置的云端 / 本地 Ollama OpenAI 兼容模型（`ai_studio::chat_text` / `chat_vision`）
//! 3. 内置离线 Metal `llama-server`（已下载本机小模型时零网络、零费用本地推理）
//!
//! 流程严格遵循预览-确认原则：
//! - `propose`：封面描述（仅视觉可用时）→ 提出 ≤8 个主题分类 → 分批归类与生成 2–3 个检索标签；结果暂存内存，不写库
//! - `apply`：用户改名/合并/删类后，单事务写入 SQLite；尊重用户手动归类（`category_by = 'user'`）与自建分类
//! - `on_added` / `sweep`：新下载素材自动归入已有分类；剪辑/转码产物自动继承父素材分类

use crate::library::{Asset, Category, Pick};
use crate::queue::Core;
use crate::tasks::Reporter;
use crate::tr;
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

const ASSIGN_BATCH: usize = 30;
const CAPTION_BATCH: usize = 4;
const SAMPLE: usize = 320;
const MIN_CONF: f64 = 0.35;
const SWEEP_MAX: usize = 120;

#[derive(Default)]
pub struct State {
    pending: Mutex<Option<Pending>>,
    auto: tokio::sync::Mutex<()>,
}

struct Pending {
    proposal: Proposal,
    assign: HashMap<i64, (Option<String>, Vec<String>)>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Usage {
    pub prompt: u64,
    pub completion: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PCat {
    pub key: String,
    pub name: String,
    pub desc: String,
    pub count: u64,
    pub samples: Vec<Sample>,
    pub id: Option<i64>,
    pub fixed: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Sample {
    pub id: i64,
    pub title: String,
    pub thumb: Option<std::path::PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Proposal {
    pub categories: Vec<PCat>,
    pub total: u64,
    pub none: u64,
    pub usage: Usage,
    /// 本次使用的 AI 引擎来源标签（如「本机 ACP · Claude」「本地离线模型」「DeepSeek API」）
    pub engine: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Edit {
    pub key: String,
    pub name: Option<String>,
    pub desc: Option<String>,
    pub into: Option<String>,
    #[serde(default)]
    pub drop: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Estimate {
    #[serde(rename = "hasModel")]
    pub has_model: bool,
    pub host: String,
    pub model: String,
    /// "yes" | "no" | ""
    pub vision: String,
    pub items: u64,
    pub covers: u64,
    pub speech: u64,
    pub tokens: u64,
    pub existing: u64,
    #[serde(rename = "userFiled")]
    pub user_filed: u64,
}

#[derive(Debug, Clone)]
enum Backend {
    /// 本机 ACP CLI 智能体（零 API 费用）
    Acp { label: String, has_vision: bool },
    /// 云端 / Ollama OpenAI 兼容接口
    CloudApi { host: String, model: String, has_vision: bool },
    /// sdown 内置 Metal 离线小模型
    LocalMetal { model_id: String, model_name: String },
}

impl Backend {
    fn host(&self) -> String {
        match self {
            Backend::Acp { .. } => "本机 ACP 智能体（免费）".into(),
            Backend::CloudApi { host, .. } => host.clone(),
            Backend::LocalMetal { .. } => "本机离线 Metal GPU（免联网）".into(),
        }
    }
    fn model(&self) -> String {
        match self {
            Backend::Acp { label, .. } => label.clone(),
            Backend::CloudApi { model, .. } => model.clone(),
            Backend::LocalMetal { model_name, .. } => model_name.clone(),
        }
    }
    fn has_vision(&self) -> bool {
        match self {
            Backend::Acp { has_vision, .. } | Backend::CloudApi { has_vision, .. } => *has_vision,
            Backend::LocalMetal { .. } => false,
        }
    }
}

fn resolve_backend(core: &Core) -> Option<Backend> {
    let s = core.settings();
    let routes = crate::acp_gateway::load_routes(&core.paths.data);
    let agents = crate::acp_gateway::list_agents(&core.paths.data);

    // 1. 若用户在 AI 路由中将文本模态设为本机 ACP 且对应智能体已安装，优先走本机 ACP
    if routes.text_route.mode == "acp" {
        let agent_ok = agents.iter().any(|a| a.id == routes.text_route.agent && a.installed);
        if agent_ok {
            let label = crate::acp_gateway::route_label_for_slot(core, &routes, "text");
            let vision_ok = if routes.vision_route.mode == "acp" {
                agents.iter().any(|a| a.id == routes.vision_route.agent && a.installed && a.supports_vision)
            } else {
                !s.llm_base_url.trim().is_empty() && !s.llm_model.trim().is_empty() && s.llm_vision
            };
            return Some(Backend::Acp { label, has_vision: vision_ok });
        }
    }

    // 2. 若配置了云端 / Ollama API，使用该接口
    if !s.llm_base_url.trim().is_empty() && !s.llm_model.trim().is_empty() {
        let host = url::Url::parse(s.llm_base_url.trim())
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_else(|| s.llm_base_url.trim().to_string());
        return Some(Backend::CloudApi { host, model: s.llm_model.trim().to_string(), has_vision: s.llm_vision });
    }

    // 3. 若已下载本机离线翻译/推理小模型且 llama-server 可用，直接走离线 Metal 引擎
    if crate::local_llm::binary_available(&core.toolbox()) {
        if let Some(spec) = crate::local_llm::pick_installed_model(&core.paths.data, &s.local_llm_model) {
            return Some(Backend::LocalMetal { model_id: spec.id.to_string(), model_name: spec.name.to_string() });
        }
    }

    None
}

fn need_backend(core: &Core) -> Result<Backend> {
    resolve_backend(core).ok_or_else(|| {
        anyhow!("NO_MODEL: 还没有可用的 AI 引擎：请在「设置 › 字幕与 AI」配置云端 API、启用本机 ACP 智能体，或一键下载内置离线小模型")
    })
}

async fn run_local_metal(core: &Core, model_id: &str, system: &str, user_prompt: &str) -> Result<String> {
    let _guard = crate::local_llm::acquire_translate_guard().await;
    let (base_url, model) = crate::local_llm::ensure_endpoint(core, model_id).await?;
    let body = json!({
        "model": model,
        "temperature": 0.2,
        "max_tokens": 2048,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user_prompt}
        ]
    });
    let resp = core
        .http()
        .post(format!("{}/chat/completions", base_url.trim_end_matches('/')))
        .timeout(std::time::Duration::from_secs(120))
        .json(&body)
        .send()
        .await?;
    if !resp.status().is_success() {
        let st = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        bail!("本机离线模型返回 HTTP {st}：{}", txt.chars().take(160).collect::<String>());
    }
    let v: Value = resp.json().await?;
    crate::local_llm::touch_used();
    let content = v["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| anyhow!("本机离线模型没有返回有效文本"))?;
    Ok(content.to_string())
}

async fn ask_text(core: &Core, backend: &Backend, system: &str, user_prompt: &str) -> Result<String> {
    match backend {
        Backend::Acp { .. } => crate::acp_gateway::run_text(core, system, user_prompt).await,
        Backend::CloudApi { .. } => crate::ai_studio::chat_text(core, system, user_prompt).await,
        Backend::LocalMetal { model_id, .. } => run_local_metal(core, model_id, system, user_prompt).await,
    }
}

/// 容错提取模型回复中的 JSON 对象（自动剥离 `<think>...</think>` 与 Markdown 代码块）
pub fn extract_json_value(raw: &str) -> Result<Value> {
    let mut s = raw.trim().to_string();
    // 去掉推理模型可能输出的 <think>...</think>
    while let (Some(a), Some(b)) = (s.find("<think>"), s.find("</think>")) {
        if b > a {
            s.replace_range(a..b + "</think>".len(), "");
        } else {
            break;
        }
    }
    let s = s.trim();
    if let Ok(v) = serde_json::from_str::<Value>(s) {
        if v.is_object() {
            return Ok(v);
        }
    }
    // 提取 ```json ... ``` 或最外层 { ... }
    if let (Some(a), Some(b)) = (s.find('{'), s.rfind('}')) {
        if b > a {
            if let Ok(v) = serde_json::from_str::<Value>(&s[a..=b]) {
                return Ok(v);
            }
        }
    }
    bail!("AI 模型回的不是有效的 JSON 格式")
}

pub fn thin(a: &Asset) -> bool {
    let t = a.title.trim();
    a.desc.trim().chars().count() < 40 || t.ends_with("/ X") || t.ends_with("/X")
}

fn want_covers(core: &Core, backend: &Backend) -> bool {
    core.settings().ai_send_covers && backend.has_vision()
}

fn brief(a: &Asset, caption: Option<&str>, speech: &str) -> Value {
    let mut v = json!({"id": a.id, "type": a.kind, "title": a.title});
    let o = v.as_object_mut().unwrap();
    if !a.src.is_empty() {
        o.insert("site".into(), json!(a.src));
    }
    if !a.uploader.is_empty() {
        o.insert("uploader".into(), json!(a.uploader));
    }
    let page = if a.page.is_empty() { &a.url } else { &a.page };
    if !page.is_empty() {
        o.insert("page".into(), json!(page.chars().take(120).collect::<String>()));
    }
    if let Some(d) = a.duration.filter(|d| *d > 0.0) {
        o.insert("minutes".into(), json!((d / 6.0).round() / 10.0));
    }
    let desc: String = a.desc.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(320).collect();
    if !desc.is_empty() {
        o.insert("desc".into(), json!(desc));
    }
    let user_tags: Vec<&String> = a.tags.iter().filter(|t| !a.ai_tags.contains(t)).collect();
    if !user_tags.is_empty() {
        o.insert("tags".into(), json!(user_tags));
    }
    if let Some(c) = caption.filter(|c| !c.is_empty()) {
        o.insert("cover".into(), json!(c));
    }
    if !speech.is_empty() {
        o.insert("speech".into(), json!(speech));
    }
    v
}

fn speech_of(core: &Core, a: &Asset) -> String {
    if !a.has_transcript || !thin(a) {
        return String::new();
    }
    core.lib.transcript(a.id).unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ").chars().take(240).collect()
}

fn caption_of(core: &Core, id: i64) -> Option<String> {
    core.lib.cache_get(id, "ai_caption").ok().flatten().map(|(v, _)| v)
}

fn lang_name() -> &'static str {
    match crate::i18n::current() {
        crate::i18n::Lang::ZhCn => "Simplified Chinese",
        crate::i18n::Lang::ZhTw => "Traditional Chinese",
        crate::i18n::Lang::Ja => "Japanese",
        crate::i18n::Lang::Ko => "Korean",
        crate::i18n::Lang::Es => "Spanish",
        crate::i18n::Lang::Fr => "French",
        crate::i18n::Lang::De => "German",
        crate::i18n::Lang::En => "English",
    }
}

async fn captions(core: &Core, backend: &Backend, items: &[Asset], mut on: impl FnMut(usize, usize)) -> Result<()> {
    if !want_covers(core, backend) {
        return Ok(());
    }
    let todo: Vec<&Asset> = items.iter().filter(|a| thin(a) && a.thumb.as_ref().is_some_and(|t| t.exists()) && caption_of(core, a.id).is_none()).collect();
    if todo.is_empty() {
        return Ok(());
    }
    let system = format!(
        "You describe covers of items in a person's media library. Write one short sentence in {} saying what each item is about based on its metadata and cover image. \
Reply with JSON only: {{\"items\":[{{\"id\":0,\"caption\":\"\"}}]}}",
        lang_name()
    );
    let mut done = 0;
    for chunk in todo.chunks(CAPTION_BATCH) {
        on(done, todo.len());
        let mut prompt = String::from("Items in order matching attached images:\n");
        let mut paths = Vec::new();
        for a in chunk {
            prompt.push_str(&brief(a, None, "").to_string());
            prompt.push('\n');
            if let Some(p) = &a.thumb {
                paths.push(p.clone());
            }
        }
        match crate::acp_gateway::run_vision(core, &system, &prompt, &paths).await {
            Ok(txt) => {
                if let Ok(v) = extract_json_value(&txt) {
                    let ids: HashSet<i64> = chunk.iter().map(|a| a.id).collect();
                    for it in v["items"].as_array().into_iter().flatten() {
                        let (Some(id), Some(c)) = (it["id"].as_i64(), it["caption"].as_str()) else { continue };
                        let c: String = c.trim().chars().take(200).collect();
                        if ids.contains(&id) && !c.is_empty() {
                            let _ = core.lib.cache_set_indexed(id, "ai_caption", &c);
                        }
                    }
                }
            }
            Err(e) => {
                tracing::info!("AI 封面描述跳过（改用纯文本归类）：{e:#}");
                return Ok(());
            }
        }
        done += chunk.len();
    }
    on(done, todo.len());
    Ok(())
}

fn sample(items: &[Asset]) -> Vec<&Asset> {
    if items.len() <= SAMPLE {
        return items.iter().collect();
    }
    let head = 200;
    let rest = &items[head..];
    let step = rest.len() as f64 / (SAMPLE - head) as f64;
    let mut v: Vec<&Asset> = items[..head].iter().collect();
    v.extend((0..SAMPLE - head).map(|i| &rest[((i as f64 * step) as usize).min(rest.len() - 1)]));
    v
}

fn fixed_ids(core: &Core, cats: &[Category]) -> HashSet<i64> {
    let held: HashSet<i64> = core.lib.user_filed().unwrap_or_default().into_iter().filter_map(|(_, c)| c).collect();
    cats.iter().filter(|c| c.by == "user" || held.contains(&c.id)).map(|c| c.id).collect()
}

pub fn category_range(n: usize) -> (usize, usize) {
    let hi = (n / 7).clamp(3, 8);
    (hi.min(4).min(if n < 14 { 2 } else { 3 }), hi)
}

async fn taxonomy(core: &Core, backend: &Backend, items: &[Asset], cats: &[Category], fixed: &HashSet<i64>) -> Result<Vec<PCat>> {
    let (lo, hi) = category_range(items.len());
    let mut system = format!(
        "You organize a person's media library: videos, audio and images they downloaded.\n\
Design a small set of categories ({lo} to {hi} in total) like folders to browse the library.\n\
Rules:\n\
- Prefer fewer, broader categories. Don't make a category for just 1-2 items.\n\
- Categories describe content topic/genre/purpose — NOT website, file type, or language.\n\
- Name each category in {lang}, short (<= 6 Chinese characters or <= 3 words), with a 1-sentence description in {lang}.\n\
- Avoid catch-all \"Other\" / \"其他\".\n\
- New categories use keys n1, n2, n3...\n",
        lang = lang_name(),
        lo = lo,
        hi = hi
    );
    if !cats.is_empty() {
        system.push_str("Existing categories:\n");
        for c in cats {
            let how = if fixed.contains(&c.id) { "fixed: keep as-is" } else { "replaceable: keep with same key or drop" };
            system.push_str(&format!("- key e{}: {} ({}) [{how}]\n", c.id, c.name, c.desc));
        }
    }
    system.push_str("Reply with strict JSON only, no markdown fences: {\"categories\":[{\"key\":\"n1\",\"name\":\"\",\"desc\":\"\"}]}");
    let lines: String = sample(items).iter().map(|a| brief(a, caption_of(core, a.id).as_deref(), &speech_of(core, a)).to_string() + "\n").collect();
    let txt = ask_text(core, backend, &system, &lines).await?;
    let v = extract_json_value(&txt)?;
    if !v["categories"].is_array() {
        bail!("AI 模型返回缺少 categories 字段");
    }
    let mut out: Vec<PCat> = vec![];
    let mut names = HashSet::new();
    let mut fresh = 0;
    for c in v["categories"].as_array().into_iter().flatten() {
        let key = c["key"].as_str().unwrap_or("").trim().to_string();
        let name: String = c["name"].as_str().unwrap_or("").trim().chars().take(24).collect();
        if key.is_empty() || name.is_empty() || !names.insert(name.to_lowercase()) || out.iter().any(|x| x.key == key) {
            continue;
        }
        let id = key.strip_prefix('e').and_then(|n| n.parse::<i64>().ok()).filter(|id| cats.iter().any(|c| c.id == *id));
        let is_fixed = id.is_some_and(|i| fixed.contains(&i));
        if !is_fixed {
            if fresh >= hi {
                continue;
            }
            fresh += 1;
        }
        let (name, desc) = match id.and_then(|id| cats.iter().find(|c| c.id == id && fixed.contains(&c.id))) {
            Some(c) => (c.name.clone(), c.desc.clone()),
            None => (name, c["desc"].as_str().unwrap_or("").trim().chars().take(120).collect()),
        };
        out.push(PCat { key, name, desc, count: 0, samples: vec![], id, fixed: is_fixed });
    }
    for c in cats.iter().filter(|c| fixed.contains(&c.id)) {
        if !out.iter().any(|x| x.id == Some(c.id)) {
            out.push(PCat { key: format!("e{}", c.id), name: c.name.clone(), desc: c.desc.clone(), count: 0, samples: vec![], id: Some(c.id), fixed: true });
        }
    }
    if out.is_empty() {
        bail!("AI 模型没有给出有效分类，请重试");
    }
    Ok(out)
}

type Assigned = HashMap<i64, (Option<String>, Vec<String>)>;

async fn assign(core: &Core, backend: &Backend, items: &[Asset], cats: &[(String, String, String)], mut on: impl FnMut(usize, usize)) -> Result<Assigned> {
    let mut system = String::from("You file items of a person's media library into categories.\nCategories:\n");
    for (k, n, d) in cats {
        system.push_str(&format!("- {k}: {n}{}\n", if d.is_empty() { String::new() } else { format!(" ({d})") }));
    }
    system.push_str(&format!(
        "Put each item into exactly one category key, or \"\" if none fits.\n\
Also give up to 3 short specific tags in {} (brands, people, products, topics; do not repeat the category name) and confidence 0..1.\n",
        lang_name()
    ));
    let examples = core.lib.user_examples(10).unwrap_or_default();
    if !examples.is_empty() {
        system.push_str("User sorting examples:\n");
        for (a, cat) in &examples {
            system.push_str(&format!("- \"{}\" -> {cat}\n", a.title.chars().take(72).collect::<String>()));
        }
    }
    system.push_str("Reply with strict JSON only: {\"items\":[{\"id\":0,\"cat\":\"\",\"tags\":[],\"conf\":0.9}]}");
    let keys: HashMap<&str, &str> = cats.iter().map(|(k, n, _)| (k.as_str(), n.as_str())).collect();
    let mut out = HashMap::new();
    let mut done = 0;
    for chunk in items.chunks(ASSIGN_BATCH) {
        on(done, items.len());
        let lines: String = chunk.iter().map(|a| brief(a, caption_of(core, a.id).as_deref(), &speech_of(core, a)).to_string() + "\n").collect();
        let mut reply = None;
        for _ in 0..2 {
            let txt = ask_text(core, backend, &system, &lines).await?;
            match extract_json_value(&txt) {
                Ok(v) if v["items"].is_array() => {
                    reply = Some(v);
                    break;
                }
                _ => tracing::info!("AI 归类返回非预期 JSON，重试一次"),
            }
        }
        let Some(v) = reply else { bail!("AI 模型归类返回格式异常") };
        let ids: HashSet<i64> = chunk.iter().map(|a| a.id).collect();
        for it in v["items"].as_array().into_iter().flatten() {
            let Some(id) = it["id"].as_i64().filter(|id| ids.contains(id)) else { continue };
            let key = it["cat"].as_str().unwrap_or("").trim();
            let conf = it["conf"].as_f64().unwrap_or(1.0);
            let cat_name = keys.get(key).copied();
            let key = cat_name.filter(|_| conf >= MIN_CONF).map(|_| key.to_string());
            let mut tags: Vec<String> = vec![];
            for t in it["tags"].as_array().into_iter().flatten().filter_map(|t| t.as_str()) {
                let t = t.trim().trim_start_matches('#').to_string();
                let same_as_cat = cat_name.is_some_and(|n| n.eq_ignore_ascii_case(&t));
                if !t.is_empty() && t.chars().count() <= 24 && !same_as_cat && !tags.iter().any(|x| x.eq_ignore_ascii_case(&t)) {
                    tags.push(t);
                }
            }
            tags.truncate(3);
            out.insert(id, (key, tags));
        }
        done += chunk.len();
    }
    on(done, items.len());
    Ok(out)
}

pub fn estimate(core: &Core) -> Result<Estimate> {
    let backend = resolve_backend(core);
    let items = core.lib.pick(&Pick::NotByUser)?;
    let covers = match &backend {
        Some(b) if want_covers(core, b) => items.iter().filter(|a| thin(a) && a.thumb.as_ref().is_some_and(|t| t.exists()) && caption_of(core, a.id).is_none()).count(),
        _ => 0,
    };
    let speech = items.iter().filter(|a| a.has_transcript && thin(a)).count() as u64;
    let (cats, _) = core.lib.categories()?;
    let n = items.len() as u64;
    let tokens = n * 180 + (n.min(SAMPLE as u64)) * 130 + covers as u64 * 320 + speech * 300 + 1500;
    let user_filed = core.lib.user_filed()?.len() as u64;
    Ok(Estimate {
        has_model: backend.is_some(),
        host: backend.as_ref().map(Backend::host).unwrap_or_default(),
        model: backend.as_ref().map(Backend::model).unwrap_or_default(),
        vision: match &backend {
            Some(b) if b.has_vision() => "yes".into(),
            Some(_) => "no".into(),
            None => String::new(),
        },
        items: n,
        covers: covers as u64,
        speech,
        tokens,
        existing: cats.len() as u64,
        user_filed,
    })
}

pub async fn propose(core: &Core, rep: &Reporter) -> Result<Proposal> {
    let backend = need_backend(core)?;
    let items = core.lib.pick(&Pick::NotByUser)?;
    if items.is_empty() {
        bail!("没有需要整理的素材");
    }
    let (cats, _) = core.lib.categories()?;
    let fixed = fixed_ids(core, &cats);

    captions(core, &backend, &items, |d, n| {
        if n > 0 {
            rep.progress(0.25 * d as f64 / n as f64, format!("正在识别封面 {d} / {n}"), None);
        }
    })
    .await?;
    let items = core.lib.pick(&Pick::NotByUser)?;

    rep.progress(0.3, format!("正在用 {} 设计分类方案…", backend.model()), None);
    let mut pcats = taxonomy(core, &backend, &items, &cats, &fixed).await?;

    let list: Vec<(String, String, String)> = pcats.iter().map(|c| (c.key.clone(), c.name.clone(), c.desc.clone())).collect();
    let assigned = assign(core, &backend, &items, &list, |d, n| {
        rep.progress(0.4 + 0.6 * d as f64 / n.max(1) as f64, format!("正在归类 {d} / {n}"), None);
    })
    .await?;

    let user_filed = core.lib.user_filed()?;
    for c in &mut pcats {
        let mine: Vec<&Asset> = items.iter().filter(|a| assigned.get(&a.id).and_then(|x| x.0.as_deref()) == Some(c.key.as_str())).collect();
        c.count = mine.len() as u64;
        let mut with_thumb: Vec<&&Asset> = mine.iter().filter(|a| a.thumb.as_ref().is_some_and(|t| t.exists())).collect();
        with_thumb.truncate(4);
        c.samples = with_thumb.into_iter().map(|a| Sample { id: a.id, title: a.title.clone(), thumb: a.thumb.clone() }).collect();
        if let Some(id) = c.id {
            c.count += user_filed.iter().filter(|(_, cat)| *cat == Some(id)).count() as u64;
        }
    }
    let none = items.iter().filter(|a| assigned.get(&a.id).and_then(|x| x.0.as_ref()).is_none()).count() as u64;
    let proposal = Proposal {
        categories: pcats,
        total: items.len() as u64,
        none,
        usage: Usage::default(),
        engine: format!("{} · {}", backend.host(), backend.model()),
    };
    *core.categorize.pending.lock().unwrap() = Some(Pending { proposal: proposal.clone(), assign: assigned });
    Ok(proposal)
}

#[derive(Debug, Clone, Serialize)]
pub struct Applied {
    pub categories: u64,
    pub filed: u64,
    pub none: u64,
}

struct Keep<'a> {
    key: &'a str,
    c: &'a PCat,
    name: String,
    desc: String,
    renamed: bool,
}

pub fn apply(core: &Core, edits: &[Edit]) -> Result<Applied> {
    let mut pending = core.categorize.pending.lock().unwrap();
    let Some(p) = pending.as_ref() else {
        bail!("整理结果已过期，请重新点击整理");
    };
    let cats = &p.proposal.categories;
    let edit = |k: &str| edits.iter().find(|e| e.key == k).filter(|_| !cats.iter().any(|c| c.key == k && c.fixed));
    let resolve = |k: &str| -> Option<String> {
        let mut cur = k.to_string();
        for _ in 0..16 {
            match edit(&cur) {
                Some(e) if e.drop => return None,
                Some(Edit { into: Some(t), .. }) if t != &cur => cur = t.clone(),
                _ => return cats.iter().any(|c| c.key == cur).then_some(cur),
            }
        }
        None
    };
    let mut keys: Vec<&str> = edits.iter().map(|e| e.key.as_str()).filter(|k| cats.iter().any(|c| c.key == *k)).collect();
    for c in cats {
        if !keys.contains(&c.key.as_str()) {
            keys.push(&c.key);
        }
    }
    let mut keep: Vec<Keep> = vec![];
    let mut names: HashMap<String, &str> = HashMap::new();
    for k in keys {
        if resolve(k).as_deref() != Some(k) || keep.iter().any(|x| x.key == k) {
            continue;
        }
        let c = cats.iter().find(|c| c.key == k).unwrap();
        let e = edit(k);
        let name = e.and_then(|e| e.name.clone()).map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).unwrap_or_else(|| c.name.clone());
        let desc = e.and_then(|e| e.desc.clone()).unwrap_or_else(|| c.desc.clone());
        if names.insert(name.to_ascii_lowercase(), k).is_some() {
            bail!(tr!("已经有叫「{name}」的分类了", name = name));
        }
        let renamed = name != c.name;
        keep.push(Keep { key: k, c, name, desc, renamed });
    }
    let r = core.lib.write(|t| {
        let (old, _) = t.categories()?;
        let held = t.user_held()?;
        let cur: Vec<Option<&Category>> = keep.iter().map(|x| x.c.id.and_then(|id| old.iter().find(|o| o.id == id))).collect();
        let new_names: HashSet<String> = keep.iter().zip(&cur).filter(|(_, c)| c.is_none()).map(|(x, _)| x.name.to_ascii_lowercase()).collect();
        for o in &old {
            let kept = cur.iter().any(|c| c.is_some_and(|c| c.id == o.id));
            if o.by == "ai" && !kept && !held.contains(&o.id) && !new_names.contains(&o.name.to_ascii_lowercase()) {
                t.delete_category(o.id)?;
            }
        }
        let mut ids: HashMap<&str, i64> = HashMap::new();
        for (x, cur) in keep.iter().zip(&cur) {
            if let Some(o) = cur {
                if !x.c.fixed && o.by != "user" {
                    t.update_category(o.id, (o.name != x.name).then_some(x.name.as_str()), Some(&x.desc), x.renamed.then_some("user"))?;
                }
                ids.insert(x.key, o.id);
            }
        }
        for (x, cur) in keep.iter().zip(&cur) {
            if cur.is_some() {
                continue;
            }
            let id = t.add_category(&x.name, &x.desc, if x.renamed || x.c.fixed { "user" } else { "ai" })?;
            if old.iter().any(|o| o.id == id && o.by == "ai") {
                t.update_category(id, None, Some(&x.desc), x.renamed.then_some("user"))?;
            }
            ids.insert(x.key, id);
        }
        let mut order: Vec<i64> = keep.iter().map(|x| ids[x.key]).collect();
        let mut filed = 0;
        let mut none = 0;
        for (aid, (key, tags)) in &p.assign {
            let cat = key.as_deref().and_then(resolve).and_then(|k| ids.get(k.as_str()).copied());
            if !t.file_ai(*aid, cat, tags)? {
                continue;
            }
            if cat.is_some() {
                filed += 1;
            } else {
                none += 1;
            }
        }
        let (now, _) = t.categories()?;
        for c in now {
            if !order.contains(&c.id) {
                order.push(c.id);
            }
        }
        t.reorder_categories(&order)?;
        Ok(Applied { categories: ids.len() as u64, filed, none })
    })?;
    pending.take();
    drop(pending);
    core.emit_library();
    Ok(r)
}

pub fn discard(core: &Core) {
    core.categorize.pending.lock().unwrap().take();
}

pub async fn file_items(core: &Core, pick: &Pick, rep: Option<&Reporter>) -> Result<(u64, u64)> {
    let backend = need_backend(core)?;
    let (cats, _) = core.lib.categories()?;
    if cats.is_empty() {
        bail!("还没有分类，请先用 AI 整理一次");
    }
    let mut items = core.lib.pick(pick)?;
    items.retain(|a| a.category_by != "user");
    if let Pick::Never = pick {
        items.truncate(SWEEP_MAX);
    }
    if items.is_empty() {
        return Ok((0, 0));
    }
    captions(core, &backend, &items, |d, n| {
        if let (Some(r), true) = (rep, n > 0) {
            r.progress(0.25 * d as f64 / n as f64, format!("正在识别封面 {d} / {n}"), None);
        }
    })
    .await?;
    let ids: Vec<i64> = items.iter().map(|a| a.id).collect();
    let items = core.lib.pick(&Pick::Ids(ids))?;
    let list: Vec<(String, String, String)> = cats.iter().map(|c| (format!("c{}", c.id), c.name.clone(), c.desc.clone())).collect();
    let assigned = assign(core, &backend, &items, &list, |d, n| {
        if let Some(r) = rep {
            r.progress(0.3 + 0.7 * d as f64 / n.max(1) as f64, format!("正在归类 {d} / {n}"), None);
        }
    })
    .await?;
    let (filed, none) = core.lib.write(|t| {
        let (mut filed, mut none) = (0u64, 0u64);
        for a in &items {
            let Some((key, tags)) = assigned.get(&a.id) else {
                none += 1;
                continue;
            };
            let cat = key.as_deref().and_then(|k| k.strip_prefix('c')).and_then(|n| n.parse::<i64>().ok());
            if t.file_ai(a.id, cat, tags)? && cat.is_some() {
                filed += 1;
            } else {
                none += 1;
            }
        }
        Ok((filed, none))
    })?;
    tracing::info!("AI 归类完成：{} 条归入分类，{} 条未分类（{}）", filed, none, backend.model());
    Ok((filed, none))
}

fn auto_ready(core: &Core) -> bool {
    let s = core.settings();
    s.ai_auto_categorize && resolve_backend(core).is_some() && core.lib.categories().map(|(c, _)| !c.is_empty()).unwrap_or(false)
}

/// 新入库素材：衍生文件直接继承父素材分类；独立下载在后台自动归入已有分类
pub fn on_added(core: &Core, id: i64) {
    let core = core.clone();
    tokio::spawn(async move {
        let Ok(Some(a)) = core.lib.get(id) else { return };
        if let Some(p) = a.parent_id.and_then(|p| core.lib.get(p).ok().flatten()) {
            if !p.category_by.is_empty() && core.lib.set_category(&[id], p.category_id, &p.category_by).is_ok() {
                core.emit_library();
            }
            return;
        }
        if !auto_ready(&core) {
            return;
        }
        let _g = core.categorize.auto.lock().await;
        match file_items(&core, &Pick::Ids(vec![id]), None).await {
            Ok(_) => core.emit_library(),
            Err(e) => tracing::info!("新下载素材暂未自动归类：{e:#}"),
        }
    });
}

pub async fn sweep(core: &Core) {
    if !auto_ready(core) {
        return;
    }
    let _g = core.categorize.auto.lock().await;
    match file_items(core, &Pick::Never, None).await {
        Ok((f, n)) if f + n > 0 => core.emit_library(),
        Ok(_) => {}
        Err(e) => tracing::info!("启动时补归类未完成：{e:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::NewAsset;
    use crate::{Options, Paths};

    #[test]
    fn json_extraction_handles_think_and_fences() {
        let raw = "<think>reasoning here</think>\n```json\n{\"categories\":[{\"key\":\"n1\",\"name\":\"科技\",\"desc\":\"数码\"}]}\n```";
        let v = extract_json_value(raw).unwrap();
        assert_eq!(v["categories"][0]["name"], "科技");
    }

    #[test]
    fn range_stays_under_eight() {
        assert_eq!(category_range(5), (2, 3));
        assert_eq!(category_range(45), (3, 6));
        assert_eq!(category_range(120), (3, 8));
    }

    #[tokio::test]
    async fn apply_rename_merge_drop_and_user_protection() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(Options { paths: Paths::portable(dir.path()), sidecar_dir: None, restore: false }).await.unwrap();
        let p1 = dir.path().join("a.mp4");
        let p2 = dir.path().join("b.mp4");
        let p3 = dir.path().join("c.mp4");
        for p in [&p1, &p2, &p3] {
            std::fs::write(p, b"x").unwrap();
        }
        let a1 = core.lib.add(&NewAsset { kind: "video".into(), title: "AI 视频".into(), path: p1, ..Default::default() }).unwrap();
        let a2 = core.lib.add(&NewAsset { kind: "video".into(), title: "音乐 MV".into(), path: p2, ..Default::default() }).unwrap();
        let a3 = core.lib.add(&NewAsset { kind: "video".into(), title: "用户手动固定".into(), path: p3, ..Default::default() }).unwrap();
        let ucat = core.lib.add_category("收藏夹", "我建的", "user").unwrap();
        core.lib.set_category(&[a3], Some(ucat), "user").unwrap();

        let prop = Proposal {
            categories: vec![
                PCat { key: "n1".into(), name: "科技".into(), desc: "数码评测".into(), count: 1, samples: vec![], id: None, fixed: false },
                PCat { key: "n2".into(), name: "音乐".into(), desc: "演出".into(), count: 1, samples: vec![], id: None, fixed: false },
                PCat { key: format!("e{ucat}"), name: "收藏夹".into(), desc: "我建的".into(), count: 1, samples: vec![], id: Some(ucat), fixed: true },
            ],
            total: 2,
            none: 0,
            usage: Usage::default(),
            engine: "test".into(),
        };
        let mut assign_map = HashMap::new();
        assign_map.insert(a1, (Some("n1".into()), vec!["LLM".into()]));
        assign_map.insert(a2, (Some("n2".into()), vec!["Live".into()]));
        assign_map.insert(a3, (Some("n1".into()), vec!["ShouldNotTouch".into()]));
        *core.categorize.pending.lock().unwrap() = Some(Pending { proposal: prop, assign: assign_map });

        // 重命名 n1 为「硬核科技」，把 n2 合并进 n1
        let applied = apply(
            &core,
            &[
                Edit { key: "n1".into(), name: Some("硬核科技".into()), desc: None, into: None, drop: false },
                Edit { key: "n2".into(), name: None, desc: None, into: Some("n1".into()), drop: false },
            ],
        )
        .unwrap();
        assert_eq!(applied.categories, 2);
        assert_eq!(applied.filed, 2);
        // a1 与 a2 都进了「硬核科技」，且 a3 仍牢牢留在用户的「收藏夹」未被 AI 篡改
        assert_eq!(core.lib.get(a3).unwrap().unwrap().category_id, Some(ucat));
        let (cats, none) = core.lib.categories().unwrap();
        assert_eq!(none, 0);
        let tech = cats.iter().find(|c| c.name == "硬核科技").unwrap();
        assert_eq!(tech.count, 2);
        assert_eq!(tech.by, "user"); // 改过名后提升为 user 保护
    }
}
