//! `sdown` 命令行。
//!
//!   sdown mcp --stdio                        MCP Server，给 Claude / Cursor / Codex / Antigravity / Pi Agent 用
//!   sdown native-host                        浏览器插件的 Native Messaging 宿主（浏览器自动启动）
//!   sdown install-native-host                给 Chromium 系浏览器注册宿主（桌面端启动时也会自动注册装了的）
//!   sdown probe <链接>                        读取视频信息：标题、时长、各清晰度；播放列表列出条目
//!   sdown download <链接> [选项]              下载（桌面端在运行就交给它，否则在本进程里下）
//!   sdown download <链接> --sample <MB>       只下开头几 MB，用 ffprobe 检查能不能读（批量测试用，不进队列、不入素材库）
//!   sdown import <文件...>                    把本地音视频、图片或字幕导入素材库
//!   sdown query [关键词]                      检索素材库
//!   sdown quotes <关键词> [选项]              全文检索视频内的台词时间点（支持 --cut 一键切片段）
//!   sdown cues <id|文件> [--save <文件>]      读取或写回逐句时间轴字幕
//!   sdown subtitle <id|文件> [选项]           识别/翻译字幕，或通过 --ass 压制 1080p ASS 硬字幕
//!   sdown skills                             列出内置与自定义多角色拉片技能
//!   sdown breakdown <id|文件> [选项]          运行多角色 Skill 拉片、CFLIM 拉片或 AI 高光切片
//!   sdown acp [--inspect <agent_id>]         查看本机 ACP CLI 智能体与三模态路由状态
//!   sdown open [page] [--asset <id>]         唤起或聚焦 sdown 桌面端到指定工作台/素材
//!   sdown update [--force]                   检查下载引擎（yt-dlp）有没有新版，有就下载、验签、自检后换上
//!   sdown engine [--health]                  下载引擎的版本、来源和自动更新状态；--health 体检正在用的新版
//!   sdown status [--json]                    查看桌面端、Metal Whisper、台词索引与三模态 ACP 路由状态
//!
//! probe、download、update、engine 加 `--json` 输出一行机器读的 JSON。
//! 退出码：0 成功；1 失败（JSON 里有错误码 `code`）；2 用法不对；3 是播放列表或多视频帖子，要用 `--items` 选条目。

use anyhow::Result;
use captae_core::api::Client;
use captae_core::errors::{self, Failure};
use captae_core::mcp::{Backend, CallFut};
use captae_core::tools::Toolbox;
use captae_core::tr;
use captae_core::{Core, Options, Paths, Settings};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

const OK: i32 = 0;
const FAILED: i32 = 1;
const USAGE: i32 = 2;
const CHOOSE: i32 = 3;

fn paths() -> Result<Paths> {
    match std::env::var_os("SDOWN_HOME").or_else(|| std::env::var_os("CAPTAE_HOME")) {
        Some(h) => Ok(Paths::portable(&PathBuf::from(h))),
        None => Paths::default_for_user(),
    }
}

fn sidecar_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|p| captae_core::tools::sidecar_dir_of(&p))
}

async fn local_core(p: Paths) -> Result<Core> {
    Core::open(Options { paths: p, sidecar_dir: sidecar_dir(), restore: false }).await
}

/// 本进程用的工具和 HTTP 客户端（读同一份设置：自动更新的引擎、JS 运行时、代理）。
fn local_tools(p: &Paths) -> (Settings, Toolbox, captae_core::net::HttpClient) {
    let s = Settings::load(&p.settings());
    let tools = Toolbox::from_settings(&s, sidecar_dir(), Some(p.data.clone()));
    let http = captae_core::net::build_client(&s);
    (s, tools, http)
}

struct Remote(Client, Paths);
impl Backend for Remote {
    fn call(&self, client: String, name: String, args: Value) -> CallFut {
        let c = self.0.clone();
        Box::pin(async move { c.call(&client, &name, args).await })
    }
    fn settings(&self) -> Settings {
        Settings::load(&self.1.settings())
    }
}

struct Local(Core);
impl Backend for Local {
    fn call(&self, client: String, name: String, args: Value) -> CallFut {
        let c = self.0.clone();
        Box::pin(async move { captae_core::agent::call(&c, &client, &name, args).await })
    }
    fn settings(&self) -> Settings {
        self.0.reload_settings();
        self.0.settings()
    }
}

/// 桌面端在运行就转发给它；否则每次调用时在本进程里懒加载一个 Core。
struct Auto {
    paths: Paths,
    local: Arc<tokio::sync::OnceCell<Core>>,
}
impl Backend for Auto {
    fn call(&self, client: String, name: String, args: Value) -> CallFut {
        let paths = self.paths.clone();
        let cell = self.local.clone();
        Box::pin(async move {
            if let Some(c) = Client::connect(&paths.control()).await {
                return c.call(&client, &name, args).await;
            }
            let core = cell.get_or_try_init(|| local_core(paths.clone())).await?.clone();
            captae_core::agent::call(&core, &client, &name, args).await
        })
    }
    fn settings(&self) -> Settings {
        Settings::load(&self.paths.settings())
    }
}

// ------------------------------------------------------------------ 参数

/// 用法不对（退出码 2）。
#[derive(Debug)]
struct Usage(String);
impl std::fmt::Display for Usage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Usage {}

fn usage(s: impl Into<String>) -> anyhow::Error {
    anyhow::Error::new(Usage(s.into()))
}

fn arg_val(args: &[String], k: &str) -> Option<String> {
    args.iter().position(|a| a == k).and_then(|i| args.get(i + 1).cloned())
}

fn has(args: &[String], k: &str) -> bool {
    args.iter().any(|a| a == k)
}

/// 提取命令名之后的位置参数（跳过布尔开关以及带参数值的选项）
fn pos_args(args: &[String], value_flags: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 1usize;
    while i < args.len() {
        let cur = &args[i];
        if value_flags.contains(&cur.as_str()) {
            i += 2;
            continue;
        }
        if cur.starts_with("--") || cur == "-h" {
            i += 1;
            continue;
        }
        out.push(cur.clone());
        i += 1;
    }
    out
}

fn abs_cli_path(raw: &str) -> PathBuf {
    let t = raw.trim();
    if let Some(rest) = t.strip_prefix("~/") {
        let home = captae_core::util::home_dir();
        if !home.as_os_str().is_empty() {
            return home.join(rest);
        }
    }
    let p = PathBuf::from(t);
    if p.is_absolute() {
        p
    } else if let Ok(cwd) = std::env::current_dir() {
        let joined = cwd.join(&p);
        std::fs::canonicalize(&joined).unwrap_or(joined)
    } else {
        p
    }
}

fn target_arg(raw: &str) -> Value {
    let t = raw.trim();
    if let Ok(id) = t.parse::<i64>() {
        if !std::path::Path::new(t).exists() {
            return json!({ "asset_id": id });
        }
    }
    json!({ "path": abs_cli_path(t) })
}

fn auto_backend() -> Result<Auto> {
    Ok(Auto {
        paths: paths()?,
        local: Default::default(),
    })
}

/// `--header 'Referer: https://…'`，可以给多个。
fn headers(args: &[String]) -> Result<BTreeMap<String, String>> {
    let mut h = BTreeMap::new();
    for (i, a) in args.iter().enumerate() {
        if a == "--header" {
            let v = args.get(i + 1).ok_or_else(|| usage(tr!("--header 后面要写「名字: 值」")))?;
            let (k, v) = v.split_once(':').ok_or_else(|| usage(tr!("--header 的格式是「名字: 值」")))?;
            h.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    Ok(h)
}

/// 命令行里的链接参数（允许选项放在链接前面或后面）；不像链接就算用法不对。
fn url_arg(args: &[String], help: &str) -> Result<String> {
    const VALUE_FLAGS: &[&str] = &[
        "--header",
        "--format",
        "--resolution",
        "--preset",
        "--out",
        "--items",
        "--sample",
        "--max-minutes",
        "--from-file",
        "--concurrency",
        "--retry",
        "--failed-out",
        "--resume",
    ];
    let pos = pos_args(args, VALUE_FLAGS);
    let u = pos.first().ok_or_else(|| usage(help))?;
    if captae_core::detect::detect(u).is_none() {
        return Err(usage(format!("{}\n{help}", tr!("「{url}」不像一个完整的链接（要以 http:// 或 https:// 开头）", url = u))));
    }
    Ok(u.clone())
}

fn print_json(v: &Value) {
    println!("{}", serde_json::to_string(v).unwrap_or_default());
}

/// `{"ok": …, "url": …, "ms": …}` 后面接上 `rest` 里的字段。
fn with_head(ok: bool, url: &str, ms: u128, rest: Value) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("ok".into(), json!(ok));
    m.insert("url".into(), json!(url));
    m.insert("ms".into(), json!(ms));
    if let Value::Object(o) = rest {
        m.extend(o);
    }
    Value::Object(m)
}

fn fail_json(url: &str, ms: u128, f: &Failure) -> Value {
    with_head(false, url, ms, json!({"code": f.code, "fail": f.to_json()}))
}

fn print_fail(f: &Failure) {
    eprintln!("{}", tr!("失败（{code}）：{message}", code = f.code, message = f.message));
    if !f.raw.is_empty() && f.raw != f.message {
        eprintln!("{}", tr!("原始报错：\n{raw}", raw = f.raw));
    }
    eprintln!("{}", tr!("下一步：{next}", next = f.cli_hint()));
}

fn secs(d: Option<f64>) -> String {
    d.map(captae_core::util::clock).filter(|s| !s.is_empty()).unwrap_or_else(|| "?".into())
}

fn mb(b: Option<u64>) -> String {
    b.map(|b| format!("{} MB", captae_core::i18n::decimal(b as f64 / 1e6, 1))).unwrap_or_else(|| tr!("大小未知"))
}

/// 设置项开着还是关着（engine、status 的输出）
fn on_off(on: bool) -> String {
    if on {
        tr!("开§命令行输出里设置项的状态")
    } else {
        tr!("关§命令行输出里设置项的状态")
    }
}

// ------------------------------------------------------------------ 命令

fn help_probe() -> String {
    "用法：sdown probe <链接> [--json] [--header '名字: 值']\n\n\
     读取视频/音频/播放列表元数据（标题、时长、可用清晰度与文件体积）。\n\
     自动复用运行中的 sdown 桌面端登录态（元宝/抖音/B站/小红书/YouTube）及网页解析能力；\n\
     桌面端未运行时自动回退本机存储的元宝 Cookie 与浏览器登录态。\n\n\
     退出码：0 成功 · 1 失败 · 2 参数错误".into()
}

fn help_download() -> String {
    "用法：\n\
     \x20 sdown download <链接> [--resolution 1080p] [--format MP4] [--audio] [--preset 名字] [--out 目录] [--items 1,3|all] [--force] [--json]\n\
     \x20 sdown download --from-file <清单文件|-> [--concurrency 3] [--retry 1] [--failed-out failed.txt] [--resume state.json] [--resolution 1080p] [--out 目录] [--force] [--json]\n\
     \x20 sdown download <链接> --record-live [--max-minutes N] [--out 目录] [--json]\n\
     \x20 sdown download <链接> --sample <MB> [--out 目录] [--header '名字: 值'] [--json]\n\n\
     说明：\n\
     \x20 --force           跳过素材库同链接去重检查，强制重新下载\n\
     \x20 --from-file PATH  从文本文件（或 - 标准输入）逐行批量读取链接并并发下载（忽略空行与 # 注释，支持含分享口令的行）\n\
     \x20 --concurrency N   批量并发数（默认 3，范围 1..=8）\n\
     \x20 --retry N         遇到网络/限流失败时的自动重试次数（默认 1，范围 0..=3）\n\
     \x20 --failed-out PATH 失败链接输出文件（默认有失败时写到目标目录或当前目录的 failed.txt）\n\
     \x20 --resume PATH     断点续跑状态文件（JSON），已完成的链接重跑时自动跳过\n\
     \x20 --record-live     正在直播时从现在开始录，按 Ctrl-C 停止并保存\n\n\
     退出码：0 成功 · 1 失败 · 2 参数错误 · 3 需要选条目（播放列表/多视频帖子）".into()
}

fn subcommand_help(cmd: &str) -> Option<String> {
    match cmd {
        "probe" => Some(help_probe()),
        "download" => Some(help_download()),
        "mcp" => Some(
            "用法：sdown mcp [--stdio] [--local | --remote]\n\n\
             启动 sdown MCP (Model Context Protocol) 服务端，通过 stdio 向 Claude Code / Cursor / Codex / Antigravity 暴露 19 项音视频与 AI 拉片工具：\n\
             \x20 获取与剪辑：download · import_media · convert · trim · concat\n\
             \x20 素材与台词：library_query · library_add_tag · search_cues · get_cues · save_cues\n\
             \x20 字幕与压制：subtitle · burn_ass\n\
             \x20 拉片与路由：share_video · skills_list · analyze_video · generate_image · acp_status · preset_list · preset_run\n\n\
             选项：\n\
             \x20 --stdio    通过标准输入输出运行 MCP 协议（默认）\n\
             \x20 --local    强制在当前进程内运行核心，不连接桌面端\n\
             \x20 --remote   仅转发给正在运行的 sdown 桌面端\n\n\
             示例：sdown mcp --stdio\n\
             退出码：0 正常退出 · 1 运行出错 · 2 参数错误".into(),
        ),
        "import" => Some("用法：sdown import <文件...> [--json]\n\n将本地音视频、图片或字幕文件原地导入 sdown 素材库（不复制、不移动原文件）。".into()),
        "query" => Some("用法：sdown query [关键词] [--limit N] [--json]\n\n检索本地素材库（支持匹配标题、来源、标签与字幕全文，默认最多返回 50 条）。".into()),
        "quotes" => Some("用法：sdown quotes <关键词> [--limit N] [--asset <id>] [--cut] [--pad 3] [--json]\n\n在 SQLite FTS5 台词库中毫秒检索台词时间点；加 --cut 自动按 ±pad 秒切出视频片段。".into()),
        "cues" => Some("用法：sdown cues <asset_id|文件> [--save <json_or_srt_path>] [--json]\n\n读取或写回指定素材的逐句时间轴字幕（支持 JSON / SRT）。".into()),
        "subtitle" => Some("用法：sdown subtitle <asset_id|文件> [--source auto|platform|whisper] [--lang L] [--translate L] [--bilingual] [--format srt|vtt|txt] [--burn] [--ass <file.ass>] [--embed | --embed-in-place] [--json]\n\n获取平台字幕或使用本机 Metal GPU whisper-cli 离线听写，可选翻译双语、无损封装多轨软字幕进 MP4/MKV 或 Apple VideoToolbox 硬件压制。".into()),
        "skills" => Some("用法：sdown skills [--json]\n\n列出全部内置 7 大大师拉片角色与用户自定义 Skill。".into()),
        "breakdown" => Some("用法：sdown breakdown <asset_id|文件> [--skill <id>] [--mode skill|cflim|highlights] [--start S] [--end E] [--export-md] [--json]\n\n调用本机 ACP 或配置模型运行多角色视频拉片、CFLIM 证据拉片或 AI 高光切片，支持导出 Markdown。".into()),
        "acp" => Some("用法：sdown acp [--inspect <agent_id>] [--json]\n\n查看本机已安装的 ACP 智能体（agy / codex / claude / opencode / gemini）与三模态路由配置。".into()),
        "open" => Some("用法：sdown open [downloads|capture|subscriptions|library|quotes|subtitles|studio|agent|extension] [--asset <id>]\n\n唤起并聚焦 sdown 桌面端到指定工作台或素材详情页。".into()),
        "update" => Some("用法：sdown update [--force] [--json]\n\n检查内置下载引擎（yt-dlp）最新版本，验签并自检后自动热更新。".into()),
        "engine" => Some("用法：sdown engine [--health] [--json]\n\n查看下载引擎与 JS 运行时版本、来源与自动更新健康状态。".into()),
        "status" => Some("用法：sdown status [--json]\n\n查看 sdown 桌面端运行状态、内置组件版本、Metal Whisper、台词索引进度与三模态 ACP 路由。".into()),
        "wechat-decrypt" => Some("用法：sdown wechat-decrypt <加密视频路径> --key <decode_key> [--len 131072] [--out <输出路径>]\n\n使用纯 Rust ISAAC-64 算法解密微信视频号加密视频前 128 KB 数据。".into()),
        "native-host" => Some("用法：sdown native-host\n\n浏览器扩展 Native Messaging 宿主进程（由 Chrome / Arc / Edge 自动拉起）。".into()),
        "install-native-host" => Some("用法：sdown install-native-host [--extension-id ID]\n\n向本机 Chromium 系浏览器注册 sdown 扩展的 Native Messaging 宿主清单。".into()),
        _ => None,
    }
}

async fn probe(args: &[String]) -> Result<i32> {
    let url = url_arg(args, &help_probe())?;
    let hs = headers(args)?;
    let json = has(args, "--json");
    let p = paths()?;
    p.ensure()?;
    let t0 = Instant::now();
    // 统一与 download 走同一鉴权/网页解析链路：桌面端在运行时转发给它（共享 WKWebsiteDataStore 与抖音 page_reader），
    // 否则在本进程 Core 上调用 probe_url（同样自动加载元宝 Cookie 文件与浏览器 cookies）。
    let r: Result<captae_core::probe::ProbeInfo> = if let Some(c) = Client::connect(&p.control()).await {
        match c.probe(&url, &hs, &[], None).await {
            Ok(v) => serde_json::from_value(v).map_err(anyhow::Error::from),
            Err(e) => Err(e),
        }
    } else {
        let core = local_core(p.clone()).await?;
        core.probe_url(&url, &hs, vec![], None).await
    };
    let ms = t0.elapsed().as_millis();
    let info = match r {
        Ok(i) => i,
        Err(e) => {
            let f = errors::from_anyhow(&e, &url);
            if json {
                print_json(&fail_json(&url, ms, &f));
            } else {
                print_fail(&f);
            }
            return Ok(FAILED);
        }
    };
    if json {
        print_json(&with_head(true, &url, ms, serde_json::to_value(&info)?));
        return Ok(OK);
    }
    println!("{}", info.title.clone().unwrap_or_else(|| tr!("（没有标题）")));
    if info.choose {
        println!("{}", tr!("这里有 {n} 个视频：", n = info.entries.len()));
        for e in &info.entries {
            println!("  {:>3}. {}  {}", e.n, e.title, secs(e.dur));
        }
        println!("{}", tr!("下载其中几个：captae download {url} --items 1,2（或 --items all）", url = url));
        return Ok(OK);
    }
    println!("{}", tr!("类型：{kind}  时长：{dur}  来源：{site}", kind = info.kind, dur = secs(info.duration), site = info.site.as_deref().unwrap_or("-")));
    for q in &info.qualities {
        println!("  {:<10} {}", q.label, mb(q.bytes));
    }
    if let Some(s) = info.size {
        println!("  {}", tr!("文件大小 {size}", size = mb(Some(s))));
    }
    if let Some(pl) = &info.playlist {
        println!("{}", tr!("这是播放列表里的一个视频（整个列表：{url}）", url = pl.url));
    }
    eprintln!("{}", tr!("用了 {sec} 秒", sec = captae_core::i18n::decimal(ms as f64 / 1000.0, 1)));
    Ok(OK)
}

async fn sample(args: &[String], url: String, mb_s: String) -> Result<i32> {
    let mbs: f64 = mb_s.parse().ok().filter(|x: &f64| x.is_finite() && *x > 0.0).ok_or_else(|| usage(tr!("--sample 后面写要下多少 MB，比如 --sample 5")))?;
    let hs = headers(args)?;
    let json = has(args, "--json");
    let p = paths()?;
    p.ensure()?;
    let (_, tools, http) = local_tools(&p);
    let dir = arg_val(args, "--out").map(PathBuf::from).unwrap_or_else(|| p.data.join("samples"));
    let o = captae_core::sample::Opts { url: url.clone(), mb: mbs, dir, headers: hs };
    let t0 = Instant::now();
    let r = captae_core::sample::run(&tools, &http, &o).await;
    let ms = t0.elapsed().as_millis();
    match r {
        Ok(s) => {
            if json {
                print_json(&with_head(true, &url, ms, serde_json::to_value(&s)?));
            } else {
                for n in &s.notes {
                    eprintln!("· {n}");
                }
                let m = &s.media;
                println!("{}", s.path.display());
                println!(
                    "{}",
                    tr!(
                        "{bytes} 字节（{method}），ffprobe：{kind} {format} {dur} {size}{codecs}，用了 {sec} 秒",
                        bytes = s.bytes,
                        method = s.method,
                        kind = m.kind,
                        format = m.format,
                        dur = secs(m.duration),
                        size = m.width.zip(m.height).map(|(w, h)| format!("{w}×{h} ")).unwrap_or_default(),
                        codecs = [m.vcodec.clone(), m.acodec.clone()].into_iter().flatten().collect::<Vec<_>>().join("/"),
                        sec = captae_core::i18n::decimal(ms as f64 / 1000.0, 1)
                    )
                );
            }
            Ok(OK)
        }
        Err(f) => {
            if json {
                print_json(&fail_json(&url, ms, &f));
            } else {
                print_fail(&f);
            }
            Ok(FAILED)
        }
    }
}

/// 从清单文本提取所有 http(s) 链接（跳过空行与 `#` 注释，复用 detect::extract_url 适配分享口令/Markdown/中文括号，并按规范化 URL 去重保序）。
fn parse_batch_urls(content: &str) -> Vec<String> {
    use std::collections::HashSet;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(u) = captae_core::detect::extract_url(line) {
            if captae_core::detect::detect(&u).is_some() {
                let key = captae_core::detect::canonical(&u);
                if seen.insert(key) {
                    out.push(u);
                }
            }
        }
    }
    out
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct BatchResumeState {
    completed: std::collections::BTreeSet<String>,
}

fn load_resume_state(path: &std::path::Path) -> Result<BatchResumeState> {
    if !path.exists() {
        return Ok(BatchResumeState::default());
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|e| usage(format!("无法读取断点状态文件「{}」：{e}", path.display())))?;
    if raw.trim().is_empty() {
        return Ok(BatchResumeState::default());
    }
    serde_json::from_str(&raw)
        .map_err(|e| usage(format!("断点状态文件「{}」JSON 格式损坏：{e}", path.display())))
}

fn save_resume_state(path: &std::path::Path, st: &BatchResumeState) {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    match serde_json::to_vec_pretty(st) {
        Ok(bytes) => {
            let tmp = PathBuf::from(format!("{}.{}.tmp", path.display(), std::process::id()));
            if let Err(e) = std::fs::write(&tmp, &bytes).and_then(|_| std::fs::rename(&tmp, path)) {
                let _ = std::fs::remove_file(&tmp);
                eprintln!("警告：写入断点状态文件「{}」失败：{e}", path.display());
            }
        }
        Err(e) => eprintln!("警告：序列化断点状态失败：{e}"),
    }
}

async fn download_batch(args: &[String], list_src: String) -> Result<i32> {
    use std::io::Read;
    let content = if list_src == "-" {
        let mut buf = String::new();
        std::io::stdin().read_to_string(&mut buf)?;
        buf
    } else {
        let p = abs_cli_path(&list_src);
        std::fs::read_to_string(&p).map_err(|e| usage(format!("无法读取链接清单「{}」：{e}", p.display())))?
    };
    let urls = parse_batch_urls(&content);
    if urls.is_empty() {
        return Err(usage("链接清单里没有找到有效链接（每行一条 http:// 或 https:// 链接，# 开头为注释）"));
    }

    let json_out = has(args, "--json");
    let force = has(args, "--force");
    let concurrency = arg_val(args, "--concurrency")
        .map(|v| v.parse::<usize>().ok().filter(|&n| (1..=8).contains(&n)).ok_or_else(|| usage("--concurrency 需填写 1..=8 的整数")))
        .transpose()?
        .unwrap_or(3);
    let retries = arg_val(args, "--retry")
        .map(|v| v.parse::<usize>().ok().filter(|&n| n <= 3).ok_or_else(|| usage("--retry 需填写 0..=3 的整数")))
        .transpose()?
        .unwrap_or(1);
    let out_dir = arg_val(args, "--out");
    let failed_out = arg_val(args, "--failed-out")
        .map(|s| abs_cli_path(&s))
        .unwrap_or_else(|| {
            if let Some(d) = &out_dir {
                abs_cli_path(d).join("failed.txt")
            } else {
                PathBuf::from("failed.txt")
            }
        });
    let resume_path = arg_val(args, "--resume").map(|s| abs_cli_path(&s));
    let initial_resume = match resume_path.as_deref() {
        Some(rp) => load_resume_state(rp)?,
        None => BatchResumeState::default(),
    };
    let resume_state = Arc::new(std::sync::Mutex::new(initial_resume));

    let mut base_args = json!({
        "audio_only": has(args, "--audio"),
        "record_live": false,
        "force": force,
    });
    for (flag, key) in [("--format", "format"), ("--resolution", "resolution"), ("--preset", "preset"), ("--items", "items")] {
        if let Some(v) = arg_val(args, flag) {
            base_args[key] = json!(v);
        }
    }
    if let Some(v) = &out_dir {
        base_args["output_dir"] = json!(abs_cli_path(v));
    }

    let total = urls.len();
    let backend = Arc::new(Auto { paths: paths()?, local: Default::default() });
    let sem = Arc::new(tokio::sync::Semaphore::new(concurrency));
    let print_lock = Arc::new(std::sync::Mutex::new(()));
    let failed_urls = Arc::new(std::sync::Mutex::new(Vec::<(usize, String)>::new()));
    let stats = Arc::new(std::sync::Mutex::new((0usize, 0usize, 0usize, 0usize))); // (ok, deduped, skipped, failed)

    if !json_out {
        eprintln!("开始批量下载：{total} 条链接（并发 {concurrency}，失败重试 {retries} 次）…");
    }

    let mut handles = Vec::with_capacity(total);
    for (idx, url) in urls.into_iter().enumerate() {
        let index = idx + 1;
        let canon = captae_core::detect::canonical(&url);
        let already_done = !force && resume_state.lock().unwrap().completed.contains(&canon);
        if already_done {
            {
                let mut st = stats.lock().unwrap();
                st.2 += 1;
            }
            let _g = print_lock.lock().unwrap();
            if json_out {
                print_json(&json!({"event": "item", "index": index, "total": total, "url": url, "ok": true, "resumed_skip": true}));
            } else {
                eprintln!("[{index}/{total}] ↷ 断点跳过：{url}");
            }
            continue;
        }

        let sem = sem.clone();
        let backend = backend.clone();
        let base_args = base_args.clone();
        let print_lock = print_lock.clone();
        let failed_urls = failed_urls.clone();
        let stats = stats.clone();
        let resume_state = resume_state.clone();
        let resume_path = resume_path.clone();
        let task_url = url.clone();

        let h = tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.expect("semaphore closed");
            let t0 = Instant::now();
            let mut last_res: Result<Value> = Err(anyhow::anyhow!("not started"));
            for attempt in 0..=retries {
                let mut a = base_args.clone();
                a["url"] = json!(task_url);
                let res = backend.call(captae_core::agent::CLI_CLIENT.into(), "download".into(), a).await;
                match res {
                    Ok(v) => {
                        last_res = Ok(v);
                        break;
                    }
                    Err(e) => {
                        let code = errors::failure_in(&e).map(|f| f.code);
                        let transient = matches!(code, Some(errors::ErrorCode::Network | errors::ErrorCode::RateLimited | errors::ErrorCode::Unknown));
                        last_res = Err(e);
                        if attempt < retries && transient {
                            let base_ms = if code == Some(errors::ErrorCode::RateLimited) { 5000 } else { 1200 };
                            tokio::time::sleep(std::time::Duration::from_millis(base_ms * (attempt as u64 + 1))).await;
                            continue;
                        }
                        break;
                    }
                }
            }
            let ms = t0.elapsed().as_millis();
            match last_res {
                Ok(v) if v["status"] != "choose" && v["failed"].as_u64().unwrap_or(0) == 0 => {
                    let deduped = v["deduped"].as_bool().unwrap_or(false);
                    {
                        let mut st = stats.lock().unwrap();
                        st.0 += 1;
                        if deduped {
                            st.1 += 1;
                        }
                    }
                    if let Some(rp) = &resume_path {
                        let mut rs = resume_state.lock().unwrap();
                        rs.completed.insert(canon);
                        save_resume_state(rp, &rs);
                    }
                    let _g = print_lock.lock().unwrap();
                    if json_out {
                        print_json(&json!({
                            "event": "item", "index": index, "total": total, "url": task_url,
                            "ok": true, "deduped": deduped, "asset_id": v["asset_id"],
                            "path": v["path"], "title": v["title"], "ms": ms
                        }));
                    } else {
                        let tag = if deduped { "（已去重复用）" } else { "" };
                        eprintln!("[{index}/{total}] ✓ {}{tag} ({:.1}s)", v["title"].as_str().unwrap_or(&task_url), ms as f64 / 1000.0);
                    }
                }
                Ok(v) => {
                    {
                        stats.lock().unwrap().3 += 1;
                        failed_urls.lock().unwrap().push((index, task_url.clone()));
                    }
                    let _g = print_lock.lock().unwrap();
                    if json_out {
                        print_json(&json!({"event": "item", "index": index, "total": total, "url": task_url, "ok": false, "ms": ms, "detail": v}));
                    } else {
                        eprintln!("[{index}/{total}] ✗ {task_url}（需选条目或部分失败）");
                    }
                }
                Err(e) => {
                    let err_v = captae_core::agent::error_json(&e);
                    {
                        stats.lock().unwrap().3 += 1;
                        failed_urls.lock().unwrap().push((index, task_url.clone()));
                    }
                    let _g = print_lock.lock().unwrap();
                    if json_out {
                        print_json(&json!({"event": "item", "index": index, "total": total, "url": task_url, "ok": false, "ms": ms, "error": err_v}));
                    } else {
                        let msg = err_v["message"].as_str().unwrap_or("下载失败");
                        eprintln!("[{index}/{total}] ✗ {task_url} — {msg}");
                    }
                }
            }
        });
        handles.push((index, url, h));
    }

    for (index, url, h) in handles {
        if let Err(je) = h.await {
            stats.lock().unwrap().3 += 1;
            failed_urls.lock().unwrap().push((index, url.clone()));
            let _g = print_lock.lock().unwrap();
            if json_out {
                print_json(&json!({
                    "event": "item", "index": index, "total": total, "url": url,
                    "ok": false, "error": {"code": "unknown", "message": "下载任务异常中断", "raw": je.to_string()}
                }));
            } else {
                eprintln!("[{index}/{total}] ✗ {url} — 下载任务异常中断");
            }
        }
    }

    let (ok_n, dedup_n, skip_n, fail_n) = *stats.lock().unwrap();
    let mut failed_pairs = failed_urls.lock().unwrap().clone();
    failed_pairs.sort_by_key(|(idx, _)| *idx);
    let failed_list: Vec<String> = failed_pairs.into_iter().map(|(_, u)| u).collect();
    let failed_file_written = if !failed_list.is_empty() {
        if let Some(parent) = failed_out.parent() {
            if !parent.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        let body = format!("{}\n", failed_list.join("\n"));
        match std::fs::write(&failed_out, body) {
            Ok(()) => Some(failed_out.display().to_string()),
            Err(e) => {
                eprintln!("警告：写入失败清单「{}」失败：{e}", failed_out.display());
                None
            }
        }
    } else {
        // 全部成功时清理陈旧的 failed.txt，避免自动重试循环死循环重跑旧清单
        if failed_out.is_file() {
            let _ = std::fs::remove_file(&failed_out);
        }
        None
    };

    if json_out {
        print_json(&json!({
            "event": "summary",
            "ok": fail_n == 0,
            "partial": fail_n > 0 && (ok_n + skip_n) > 0,
            "total": total,
            "succeeded": ok_n,
            "deduped": dedup_n,
            "skipped": skip_n,
            "failed": fail_n,
            "failed_file": failed_file_written
        }));
    } else {
        eprintln!("批量完成：总计 {total} · 成功 {ok_n}（去重复用 {dedup_n}）· 跳过 {skip_n} · 失败 {fail_n}");
        if let Some(ff) = &failed_file_written {
            eprintln!("失败链接已写入：{ff}");
        }
    }
    Ok(if fail_n == 0 { OK } else { FAILED })
}

async fn download(args: &[String]) -> Result<i32> {
    if has(args, "--from-file") {
        let list_src = arg_val(args, "--from-file").ok_or_else(|| usage("--from-file 后面需要写清单文件路径，或写 - 从标准输入读取"))?;
        return download_batch(args, list_src).await;
    }
    let url = url_arg(args, &help_download())?;
    if has(args, "--sample") {
        let v = arg_val(args, "--sample").ok_or_else(|| usage(tr!("--sample 后面写要下多少 MB，比如 --sample 5")))?;
        return sample(args, url, v).await;
    }
    let json = has(args, "--json");
    let live = has(args, "--record-live");
    let mut a = json!({"url": url, "audio_only": has(args, "--audio"), "record_live": live, "force": has(args, "--force"), "precise": has(args, "--precise")});
    for (flag, key) in [("--format", "format"), ("--resolution", "resolution"), ("--preset", "preset"), ("--items", "items"), ("--section", "section")] {
        if let Some(v) = arg_val(args, flag) {
            a[key] = json!(v);
        }
    }
    if let Some(v) = arg_val(args, "--out") {
        a["output_dir"] = json!(abs_cli_path(&v));
    }
    let mut max: Option<f64> = None;
    // 最多录几分钟：不写就一直录到 Ctrl-C（命令行不套用给 AI 助手的 10 分钟默认值和 180 分钟上限，见 agent::live_limit）
    if has(args, "--max-minutes") {
        if !live {
            return Err(usage(tr!("--max-minutes 要和 --record-live 一起用（录直播时最多录几分钟）")));
        }
        let v = arg_val(args, "--max-minutes").ok_or_else(|| usage(tr!("--max-minutes 后面写分钟数，比如 --max-minutes 30")))?;
        let m: f64 = v.trim().parse().ok().filter(|m: &f64| m.is_finite() && *m > 0.0).ok_or_else(|| usage(tr!("--max-minutes 后面写大于 0 的分钟数，比如 --max-minutes 30（可以写小数）")))?;
        a["max_minutes"] = json!(m);
        max = Some(m);
    }
    let paths = paths()?;
    let b = Auto { paths: paths.clone(), local: Default::default() };
    if live {
        // 录制中按 Ctrl-C：先让录制「停止并保存」（见 on_signals）
        let before = match Client::connect(&paths.control()).await {
            Some(c) => c.jobs().await.ok().and_then(|v| v.as_array().map(|a| a.iter().filter_map(|j| j["id"].as_u64()).collect())).unwrap_or_default(),
            None => vec![],
        };
        let _ = SAVER.set(Saver { paths: paths.clone(), local: b.local.clone(), before, url: captae_core::detect::canonical(&url) });
    }
    if !json {
        eprintln!(
            "{}",
            match (live, max) {
                (true, Some(m)) => tr!("正在录直播，最多录 {n} 分钟，录满自动停止并保存（按 Ctrl-C 提前停止并保存）…", n = if m.fract() == 0.0 { format!("{m:.0}") } else { format!("{m}") }),
                (true, None) => tr!("正在录直播，按 Ctrl-C 停止并保存…"),
                _ => tr!("正在下载…"),
            }
        );
    }
    let t0 = Instant::now();
    let r = b.call(captae_core::agent::CLI_CLIENT.into(), "download".into(), a).await;
    let ms = t0.elapsed().as_millis();
    // 录直播：录到的文件在哪（JSON 里也有 path，这里给人看）
    if let (true, false, Ok(v)) = (live, json, &r) {
        if let Some(p) = v["path"].as_str() {
            let rec = &v["recording"];
            // 录满设定的时长、自动停的：看 full（固定字段）。没有这一项的（旧版桌面端）照旧看说法是不是「录满」开头：说法跟着界面语言变
            let full = rec["full"].as_bool().unwrap_or_else(|| rec["note"].as_str().is_some_and(|n| n.starts_with("录满")));
            let how = if CTRL_C_SAVED.load(std::sync::atomic::Ordering::SeqCst) {
                tr!("按了 Ctrl-C 停止")
            } else if full {
                rec["note"].as_str().unwrap_or_default().to_string()
            } else {
                tr!("直播结束了，或者在 sdown 里点了「停止并保存」")
            };
            let done = match rec["seconds"].as_f64() {
                Some(s) => tr!("录到的部分已经整理好，放进了素材库：{path}（{how}，文件 {len}）", path = p, how = how, len = captae_core::util::clock(s)),
                None => tr!("录到的部分已经整理好，放进了素材库：{path}（{how}）", path = p, how = how),
            };
            eprintln!("{done}");
        }
    }
    match r {
        Ok(v) if v["status"] == "choose" => {
            if json {
                print_json(&with_head(false, &url, ms, v));
            } else {
                println!("{}", v["message"].as_str().unwrap_or(""));
                for e in v["entries"].as_array().into_iter().flatten() {
                    println!("  {:>3}. {}  {}", e["n"], e["title"].as_str().unwrap_or(""), secs(e["dur"].as_f64()));
                }
                println!("{}", tr!("再运行一次并加上 --items，比如：captae download {url} --items 1,2（或 --items all）", url = url));
            }
            Ok(CHOOSE)
        }
        Ok(v) => {
            let failed = v["failed"].as_u64().unwrap_or(0);
            if json {
                print_json(&with_head(failed == 0, &url, ms, v));
            } else {
                println!("{}", serde_json::to_string_pretty(&v)?);
            }
            Ok(if failed == 0 { OK } else { FAILED })
        }
        Err(e) => {
            let v = captae_core::agent::error_json(&e);
            if json {
                print_json(&with_head(false, &url, ms, v));
            } else {
                match errors::failure_in(&e) {
                    Some(f) => print_fail(f),
                    None => eprintln!("{}", tr!("下载失败：{err}", err = format!("{e:#}"))),
                }
            }
            Ok(FAILED)
        }
    }
}

async fn update(args: &[String]) -> Result<i32> {
    use captae_core::updater::{check, How};
    let p = paths()?;
    p.ensure()?;
    let (_, tools, http) = local_tools(&p);
    let how = if has(args, "--force") { How::Reinstall } else { How::Manual };
    if !has(args, "--json") {
        eprintln!("{}", tr!("正在检查下载引擎（yt-dlp）的新版…"));
    }
    let r = check(&tools, &http, &p.data, how).await;
    if has(args, "--json") {
        print_json(&serde_json::to_value(&r)?);
    } else {
        for s in &r.steps {
            eprintln!("· {s}");
        }
        println!("{}", r.message);
    }
    Ok(if matches!(r.result, "updated" | "latest" | "skipped") { OK } else { FAILED })
}

async fn engine(args: &[String]) -> Result<i32> {
    let p = paths()?;
    p.ensure()?;
    let (s, tools, _) = local_tools(&p);
    if has(args, "--health") {
        let back = captae_core::updater::health_check(&tools, &p.data).await;
        eprintln!("{}", if back { tr!("正在用的新版有问题，已经退回上一个版本") } else { tr!("体检完成，不用退回") });
    }
    let v = captae_core::updater::status(&tools, &p.data, s.auto_update).await;
    if has(args, "--json") {
        print_json(&v);
        return Ok(OK);
    }
    let st = |k: &str| v[k].as_str().map(str::to_string).unwrap_or_else(|| "-".into());
    println!("{}", tr!("yt-dlp {version}（{source}）  {path}", version = st("version"), source = st("source"), path = st("path")));
    println!(
        "{}",
        tr!(
            "安装包自带：{bundled}  自动更新：{auto}  正在用的自动更新版本：{active}  上一个：{previous}",
            bundled = st("bundled"),
            auto = on_off(s.auto_update),
            active = st("active"),
            previous = st("previous")
        )
    );
    println!("{}", tr!("上次检查：{when}", when = v["lastCheck"].as_i64().map(captae_core::util::when).unwrap_or_else(|| tr!("还没检查过"))));
    if let Some(r) = v["lastResult"].as_str() {
        println!("{}", tr!("结果：{result}", result = r));
    }
    if let Some(js) = v["jsRuntime"].as_object() {
        println!("{}", tr!("JS 运行时：{kind} {path}（{source}）", kind = js["kind"].as_str().unwrap_or(""), path = js["path"].as_str().unwrap_or(""), source = js["source"].as_str().unwrap_or("")));
    } else {
        println!("{}", tr!("JS 运行时：没有找到（YouTube 可能读不到）"));
    }
    Ok(OK)
}

async fn cmd_import(args: &[String]) -> Result<i32> {
    let json_out = has(args, "--json");
    let pos = pos_args(args, &[]);
    if pos.is_empty() {
        return Err(usage("用法：sdown import <文件...> [--json]"));
    }
    let resolved: Vec<String> = pos
        .iter()
        .map(|s| abs_cli_path(s).display().to_string())
        .collect();
    let b = auto_backend()?;
    let r = b
        .call(
            captae_core::agent::CLI_CLIENT.into(),
            "import_media".into(),
            json!({ "paths": resolved }),
        )
        .await?;
    if json_out {
        print_json(&r);
    } else {
        for it in r["items"].as_array().into_iter().flatten() {
            println!(
                "#{:<5} {:<8} {}  ({})",
                it["asset_id"],
                it["type"].as_str().unwrap_or(""),
                it["title"].as_str().unwrap_or(""),
                it["path"].as_str().unwrap_or("")
            );
        }
        eprintln!("已导入 {} 个素材", r["count"].as_u64().unwrap_or(0));
    }
    Ok(OK)
}

async fn cmd_quotes(args: &[String]) -> Result<i32> {
    let json_out = has(args, "--json");
    let pos = pos_args(args, &["--limit", "--pad", "--asset"]);
    let kw = pos.first().ok_or_else(|| {
        usage("用法：sdown quotes <关键词> [--limit N] [--asset <id>] [--cut] [--pad 3] [--json]")
    })?;
    let limit = arg_val(args, "--limit")
        .map(|v| {
            v.parse::<u64>()
                .ok()
                .filter(|&n| n >= 1)
                .ok_or_else(|| usage("--limit 需要填写大于等于 1 的整数"))
        })
        .transpose()?
        .unwrap_or(5)
        .min(50);
    let filter_asset = arg_val(args, "--asset")
        .map(|v| {
            v.parse::<i64>()
                .map_err(|_| usage("--asset 需要填写整数素材编号"))
        })
        .transpose()?;
    let do_cut = has(args, "--cut");
    let pad = arg_val(args, "--pad")
        .map(|v| {
            v.parse::<f64>()
                .ok()
                .filter(|x| x.is_finite() && *x >= 0.0)
                .ok_or_else(|| usage("--pad 需要填写大于等于 0 的秒数，例如 --pad 3"))
        })
        .transpose()?
        .unwrap_or(3.0);

    let b = auto_backend()?;
    let mut r = b
        .call(
            captae_core::agent::CLI_CLIENT.into(),
            "search_cues".into(),
            json!({ "query": kw, "max_per_asset": limit }),
        )
        .await?;

    let mut flat: Vec<(i64, f64, f64, String)> = Vec::new();
    if let Some(map) = r["hits"].as_object() {
        let mut keys: Vec<i64> = map.keys().filter_map(|k| k.parse::<i64>().ok()).collect();
        keys.sort_by(|a, b| b.cmp(a));
        for aid in keys {
            if let Some(want) = filter_asset {
                if aid != want {
                    continue;
                }
            }
            if let Some(arr) = map.get(&aid.to_string()).and_then(Value::as_array) {
                for item in arr {
                    let s0 = item
                        .get("startS")
                        .or_else(|| item.get("start_s"))
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    let e0 = item
                        .get("endS")
                        .or_else(|| item.get("end_s"))
                        .and_then(Value::as_f64)
                        .unwrap_or(s0);
                    let txt = item
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    flat.push((aid, s0, e0, txt));
                }
            }
        }
    }

    if do_cut {
        if let Some((aid, s0, e0, _)) = flat.first() {
            let start = (*s0 - pad).max(0.0);
            let end = (*e0 + pad).max(start + 0.5);
            let clip = b
                .call(
                    captae_core::agent::CLI_CLIENT.into(),
                    "trim".into(),
                    json!({ "asset_id": *aid, "start": start, "end": end }),
                )
                .await?;
            r["clip"] = clip;
        }
    }

    if json_out {
        print_json(&r);
    } else {
        for (aid, s0, e0, txt) in &flat {
            println!(
                "#{:<5} [{} -> {}]  {}",
                aid,
                secs(Some(*s0)),
                secs(Some(*e0)),
                txt.replace('\n', " / ")
            );
        }
        eprintln!("共命中 {} 处台词", flat.len());
        if let Some(cp) = r.get("clip").and_then(|c| c.get("path")).and_then(Value::as_str) {
            println!("已裁切片段：{cp}");
        }
    }
    Ok(OK)
}

fn parse_cues_file(path: &std::path::Path) -> Result<Vec<captae_core::subtitle::Cue>> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| anyhow::anyhow!("无法读取字幕文件 {}：{e}", path.display()))?;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let trimmed = raw.trim_start();
    if ext == "json" || trimmed.starts_with('[') || trimmed.starts_with('{') {
        let v: Value = serde_json::from_str(&raw)?;
        let arr = if let Some(a) = v.as_array() {
            a
        } else if let Some(a) = v.get("cues").and_then(Value::as_array) {
            a
        } else {
            anyhow::bail!("JSON 字幕文件需为数组 [...] 或包含 \"cues\" 数组的对象");
        };
        let mut out = Vec::with_capacity(arr.len());
        for (i, it) in arr.iter().enumerate() {
            let sv = it
                .get("start")
                .or_else(|| it.get("start_s"))
                .or_else(|| it.get("startS"))
                .ok_or_else(|| anyhow::anyhow!("cues[{i}] 缺少 start"))?;
            let ev = it
                .get("end")
                .or_else(|| it.get("end_s"))
                .or_else(|| it.get("endS"))
                .ok_or_else(|| anyhow::anyhow!("cues[{i}] 缺少 end"))?;
            let s0 = captae_core::agent::parse_time(sv)?;
            let e0 = captae_core::agent::parse_time(ev)?;
            let text = it
                .get("text")
                .and_then(Value::as_str)
                .map(|x| x.trim().to_string())
                .unwrap_or_default();
            let opt_str = |k: &str| it.get(k).and_then(Value::as_str).map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
            if !text.is_empty() {
                out.push(captae_core::subtitle::Cue {
                    start: s0.max(0.0),
                    end: e0.max(s0.max(0.0)),
                    text,
                    orig: opt_str("orig"),
                    lang: opt_str("lang"),
                    zh: opt_str("zh"),
                    en: opt_str("en"),
                });
            }
        }
        Ok(out)
    } else {
        Ok(captae_core::subtitle::parse(&raw))
    }
}

async fn cmd_cues(args: &[String]) -> Result<i32> {
    let json_out = has(args, "--json");
    let pos = pos_args(args, &["--save"]);
    let target = pos
        .first()
        .ok_or_else(|| usage("用法：sdown cues <asset_id|文件> [--save <json_or_srt_path>] [--json]"))?;
    let mut req = target_arg(target);
    let b = auto_backend()?;

    if let Some(save_raw) = arg_val(args, "--save") {
        let save_path = abs_cli_path(&save_raw);
        let cues = parse_cues_file(&save_path)?;
        req["cues"] = serde_json::to_value(&cues)?;
        let r = b
            .call(captae_core::agent::CLI_CLIENT.into(), "save_cues".into(), req)
            .await?;
        if json_out {
            print_json(&r);
        } else {
            println!(
                "已保存 {} 条字幕时间轴（素材 #{}）",
                r["saved"].as_u64().unwrap_or(0),
                r["asset_id"]
            );
        }
        return Ok(OK);
    }

    let r = b
        .call(captae_core::agent::CLI_CLIENT.into(), "get_cues".into(), req)
        .await?;
    if json_out {
        print_json(&r);
    } else {
        for c in r["cues"].as_array().into_iter().flatten() {
            println!(
                "[{} -> {}]  {}",
                secs(c["start"].as_f64()),
                secs(c["end"].as_f64()),
                c["text"].as_str().unwrap_or("").replace('\n', " / ")
            );
        }
        eprintln!(
            "素材 #{} 共 {} 条字幕",
            r["asset_id"],
            r["count"].as_u64().unwrap_or(0)
        );
    }
    Ok(OK)
}

async fn cmd_subtitle(args: &[String]) -> Result<i32> {
    let json_out = has(args, "--json");
    let pos = pos_args(args, &["--source", "--lang", "--translate", "--format", "--ass", "--out"]);
    let target = pos.first().ok_or_else(|| {
        usage("用法：sdown subtitle <asset_id|文件> [--source auto|platform|whisper] [--lang L] [--translate L] [--bilingual] [--format srt|vtt|txt] [--burn] [--ass <file.ass>] [--json]")
    })?;
    let mut req = target_arg(target);
    let b = auto_backend()?;

    if has(args, "--embed") || has(args, "--embed-in-place") {
        let in_place = has(args, "--embed-in-place");
        req["in_place"] = json!(in_place);
        let r = b
            .call(captae_core::agent::CLI_CLIENT.into(), "embed_subtitles".into(), req)
            .await?;
        if json_out {
            print_json(&r);
        } else {
            let tracks = r["tracks"]
                .as_array()
                .map(|arr| arr.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" / "))
                .unwrap_or_default();
            println!(
                "已无损封装多轨软字幕视频：{}（轨道：{}，{}）",
                r["path"].as_str().unwrap_or(""),
                tracks,
                if in_place { "已原子更新原文件" } else { "另存一体视频" }
            );
        }
        return Ok(OK);
    }

    if let Some(ass_raw) = arg_val(args, "--ass") {
        let ass_p = abs_cli_path(&ass_raw);
        req["ass_path"] = json!(ass_p);
        let r = b
            .call(captae_core::agent::CLI_CLIENT.into(), "burn_ass".into(), req)
            .await?;
        if json_out {
            print_json(&r);
        } else {
            println!(
                "已压制硬字幕视频：{}（素材 #{}）",
                r["path"].as_str().unwrap_or(""),
                r["asset_id"]
            );
        }
        return Ok(OK);
    }

    if let Some(v) = arg_val(args, "--source") {
        req["source"] = json!(v);
    }
    if let Some(v) = arg_val(args, "--lang") {
        req["language"] = json!(v);
    }
    if let Some(v) = arg_val(args, "--translate") {
        req["translate_to"] = json!(v);
    }
    if let Some(v) = arg_val(args, "--format") {
        req["format"] = json!(v);
    }
    if let Some(v) = arg_val(args, "--out") {
        req["output"] = json!(abs_cli_path(&v));
    }
    req["bilingual"] = json!(has(args, "--bilingual"));
    req["burn"] = json!(has(args, "--burn"));

    let r = b
        .call(captae_core::agent::CLI_CLIENT.into(), "subtitle".into(), req)
        .await?;
    if json_out {
        print_json(&r);
    } else {
        println!(
            "字幕文件：{}（来源：{}，共 {} 条）",
            r["path"].as_str().unwrap_or(""),
            r["source"].as_str().unwrap_or("-"),
            r["cues"].as_u64().unwrap_or(0)
        );
        if let Some(bp) = r["burned_path"].as_str() {
            println!("硬字幕视频：{bp}（素材 #{}）", r["burned_asset_id"]);
        }
    }
    Ok(OK)
}

async fn cmd_skills(args: &[String]) -> Result<i32> {
    let json_out = has(args, "--json");
    let b = auto_backend()?;
    let r = b
        .call(
            captae_core::agent::CLI_CLIENT.into(),
            "skills_list".into(),
            json!({}),
        )
        .await?;
    if json_out {
        print_json(&r);
    } else {
        println!("{:<20}  {:<18}  {}", "SKILL ID", "角色名称", "擅长维度");
        println!("{}", "-".repeat(76));
        for sk in r["skills"].as_array().into_iter().flatten() {
            let icon = sk["icon"].as_str().unwrap_or("🎭");
            let id = sk["id"].as_str().unwrap_or("");
            let name = sk["name"].as_str().unwrap_or("");
            let tagline = sk["tagline"].as_str().unwrap_or("");
            println!("{id:<20}  {icon} {name:<14}  {tagline}");
        }
        eprintln!("共 {} 个拉片技能", r["count"].as_u64().unwrap_or(0));
    }
    Ok(OK)
}

async fn cmd_breakdown(args: &[String]) -> Result<i32> {
    let json_out = has(args, "--json");
    let pos = pos_args(args, &["--skill", "--mode", "--start", "--end"]);
    let target = pos.first().ok_or_else(|| {
        usage("用法：sdown breakdown <asset_id|文件> [--skill <id>] [--mode skill|cflim|highlights] [--start S] [--end E] [--export-md] [--json]")
    })?;
    let mut req = target_arg(target);
    let skill = arg_val(args, "--skill");
    let mode = arg_val(args, "--mode").unwrap_or_else(|| "skill".to_string());
    req["mode"] = json!(mode);
    if let Some(sk) = skill {
        req["skill_id"] = json!(sk);
    }
    if let Some(s0) = arg_val(args, "--start") {
        let parsed = captae_core::agent::parse_time(&json!(s0))?;
        req["start_s"] = json!(parsed);
    }
    if let Some(e0) = arg_val(args, "--end") {
        let parsed = captae_core::agent::parse_time(&json!(e0))?;
        req["end_s"] = json!(parsed);
    }
    req["export_markdown"] = json!(has(args, "--export-md"));

    let b = auto_backend()?;
    let r = b
        .call(
            captae_core::agent::CLI_CLIENT.into(),
            "analyze_video".into(),
            req,
        )
        .await?;
    if json_out {
        print_json(&r);
    } else {
        match r["mode"].as_str().unwrap_or("skill") {
            "highlights" => {
                for (i, c) in r["clips"].as_array().into_iter().flatten().enumerate() {
                    println!(
                        "{:>2}. [{} -> {}] ({}分) {} — {}",
                        i + 1,
                        secs(c["startS"].as_f64()),
                        secs(c["endS"].as_f64()),
                        c["score"].as_u64().unwrap_or(0),
                        c["title"].as_str().unwrap_or(""),
                        c["hook"].as_str().unwrap_or("")
                    );
                }
            }
            "cflim" => {
                println!(
                    "CFLIM 证据拉片完成（素材 #{}）：\n{}",
                    r["asset_id"],
                    r["report"]["summary"].as_str().unwrap_or("")
                );
                if let Some(mp) = r["markdown_path"].as_str() {
                    println!("已导出报告：{mp}");
                }
            }
            _ => {
                println!(
                    "{} {}（路由：{}）\n",
                    r["report"]["skillIcon"].as_str().unwrap_or("🎬"),
                    r["report"]["skillName"].as_str().unwrap_or("深度拉片"),
                    r["report"]["routeLabel"].as_str().unwrap_or("-")
                );
                println!("{}", r["report"]["markdown"].as_str().unwrap_or(""));
                if let Some(mp) = r["markdown_path"].as_str() {
                    eprintln!("\n已导出 Markdown 报告：{mp}");
                }
            }
        }
    }
    Ok(OK)
}

async fn cmd_acp(args: &[String]) -> Result<i32> {
    let json_out = has(args, "--json");
    if let Some(aid) = arg_val(args, "--inspect") {
        let p = paths()?;
        p.ensure()?;
        let core = local_core(p).await?;
        let ag = captae_core::acp_gateway::inspect_agent(&core, aid.trim()).await?;
        if json_out {
            print_json(&serde_json::to_value(&ag)?);
        } else {
            println!("{} ({})", ag.label, ag.id);
            println!(
                "  状态：{}  登录态：{}  协议：{}",
                if ag.installed { "已安装" } else { "未安装" },
                ag.auth,
                ag.protocol
            );
            println!(
                "  路径：{}  版本：{}",
                ag.bin_path.as_deref().unwrap_or("-"),
                ag.version.as_deref().unwrap_or("-")
            );
            println!(
                "  能力：视觉={}  原生生图={}  可选模型={}",
                ag.supports_vision,
                ag.supports_image_gen,
                ag.models.join(", ")
            );
            if !ag.note.is_empty() {
                println!("  说明：{}", ag.note);
            }
        }
        return Ok(OK);
    }

    let b = auto_backend()?;
    let r = b
        .call(
            captae_core::agent::CLI_CLIENT.into(),
            "acp_status".into(),
            json!({}),
        )
        .await?;
    if json_out {
        print_json(&r);
    } else {
        let tr_r = &r["routes"]["textRoute"];
        let vr_r = &r["routes"]["visionRoute"];
        let im_r = &r["routes"]["imageRoute"];
        println!(
            "三模态路由：\n  文本：{} ({} / {})\n  视觉：{} ({} / {})\n  生图：{} ({})",
            tr_r["mode"].as_str().unwrap_or("acp"),
            tr_r["agent"].as_str().unwrap_or("-"),
            tr_r["model"].as_str().unwrap_or("default"),
            vr_r["mode"].as_str().unwrap_or("acp"),
            vr_r["agent"].as_str().unwrap_or("-"),
            vr_r["model"].as_str().unwrap_or("default"),
            im_r["mode"].as_str().unwrap_or("acp"),
            if im_r["mode"] == "acp" {
                im_r["agent"].as_str().unwrap_or("codex")
            } else {
                im_r["apiModel"].as_str().unwrap_or("-")
            }
        );
        let idx = &r["idle_index"];
        println!(
            "台词索引：{}（已建台词索引 {} / {} 个音视频）\n",
            on_off(idx["enabled"].as_bool().unwrap_or(true)),
            idx["indexed"].as_u64().unwrap_or(0),
            idx["total"].as_u64().unwrap_or(0)
        );
        println!("{:<14}  {:<8}  {:<12}  {:<14}  {}", "AGENT ID", "安装", "登录态", "协议", "路径");
        println!("{}", "-".repeat(78));
        for ag in r["agents"].as_array().into_iter().flatten() {
            println!(
                "{:<14}  {:<8}  {:<12}  {:<14}  {}",
                ag["id"].as_str().unwrap_or(""),
                if ag["installed"].as_bool().unwrap_or(false) { "已就绪" } else { "未安装" },
                ag["auth"].as_str().unwrap_or("-"),
                ag["protocol"].as_str().unwrap_or("-"),
                ag["binPath"].as_str().unwrap_or("-")
            );
        }
    }
    Ok(OK)
}

async fn cmd_open(args: &[String]) -> Result<i32> {
    const PAGES: &[&str] = &[
        "downloads",
        "capture",
        "subscriptions",
        "library",
        "quotes",
        "subtitles",
        "studio",
        "agent",
        "extension",
    ];
    let json_out = has(args, "--json");
    let pos = pos_args(args, &["--asset"]);
    let page = match pos.first() {
        Some(pg) => {
            if !PAGES.contains(&pg.as_str()) {
                return Err(usage(format!(
                    "未知页面「{pg}」。可选页面：{}",
                    PAGES.join(" | ")
                )));
            }
            Some(pg.clone())
        }
        None => None,
    };
    let asset = arg_val(args, "--asset")
        .map(|v| {
            v.parse::<i64>()
                .map_err(|_| usage("--asset 后面需要填写整数素材编号"))
        })
        .transpose()?;
    let target = captae_core::api::FocusTarget {
        page,
        asset,
        ..Default::default()
    };
    let href = target.href();
    let p = paths()?;

    if let Some(c) = Client::connect_patient(&p.control()).await {
        c.focus(&target).await?;
        if json_out {
            print_json(&json!({ "ok": true, "launched": false, "href": href }));
        } else {
            println!("已在 sdown 中打开 {}", href.as_deref().unwrap_or("/"));
        }
        return Ok(OK);
    }

    let recorded_app = std::fs::read_to_string(p.data.join("app_path"))
        .ok()
        .map(|s| PathBuf::from(s.trim()))
        .filter(|pb| pb.exists());

    #[cfg(target_os = "macos")]
    {
        let bundle = PathBuf::from("/Applications/sdown.app");
        let launched = if bundle.exists() {
            std::process::Command::new("open")
                .arg("-a")
                .arg(&bundle)
                .status()
                .map(|st| st.success())
                .unwrap_or(false)
        } else if let Some(ref exe) = recorded_app {
            std::process::Command::new(exe).spawn().is_ok()
        } else {
            false
        };
        if !launched {
            anyhow::bail!("未找到正在运行的 sdown，也未找到 /Applications/sdown.app");
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let desktop_exe = recorded_app.or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|e| e.parent().map(|d| d.join(if cfg!(windows) { "sdown-desktop.exe" } else { "sdown-desktop" })))
                .filter(|p| p.is_file())
        });
        let Some(ref exe) = desktop_exe else {
            anyhow::bail!("sdown 桌面端当前未运行");
        };
        std::process::Command::new(exe).spawn()?;
    }

    if href.is_some() {
        for _ in 0..12 {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            if let Some(c) = Client::connect(&p.control()).await {
                let _ = c.focus(&target).await;
                break;
            }
        }
    }

    if json_out {
        print_json(&json!({ "ok": true, "launched": true, "href": href }));
    } else {
        println!("已启动 sdown {}", href.as_deref().unwrap_or(""));
    }
    Ok(OK)
}

async fn run(args: &[String]) -> Result<i32> {
    let cmd = args.first().map(String::as_str).unwrap_or("help");
    if args.iter().skip(1).any(|a| a == "--help" || a == "-h") {
        if let Some(h) = subcommand_help(cmd) {
            println!("{h}");
            return Ok(OK);
        }
    }
    match cmd {
        "--version" | "-V" | "version" => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(OK)
        }
        "mcp" => {
            let p = paths()?;
            p.ensure()?;
            // 数据目录：MCP 进程在这里盯 settings.json、写连接状态
            let data = p.data.clone();
            let backend: Arc<dyn Backend> = if has(args, "--local") {
                Arc::new(Local(local_core(p).await?))
            } else if has(args, "--remote") {
                let c = Client::connect(&p.control())
                    .await
                    .ok_or_else(|| anyhow::anyhow!("未检测到正在运行的 sdown 桌面端（已指定 --remote）"))?;
                Arc::new(Remote(c, p))
            } else {
                Arc::new(Auto { paths: p, local: Default::default() })
            };
            captae_core::mcp::serve_stdio(backend, Some(data)).await?;
            Ok(OK)
        }
        // Windows 上浏览器直接启动 captae.exe 当宿主，第一个参数是 chrome-extension://<插件 id>/（见 native_host::Install::wrapper）
        "native-host" => {
            captae_core::native_host::run(paths()?, sidecar_dir()).await?;
            Ok(OK)
        }
        origin if captae_core::native_host::is_browser_origin(origin) => {
            captae_core::native_host::run(paths()?, sidecar_dir()).await?;
            Ok(OK)
        }
        "install-native-host" => {
            let o = captae_core::native_host::Install {
                ext_id: arg_val(args, "--extension-id"),
                // 命令行是手动注册：所有浏览器都写上，之后再装的浏览器也能直接用
                all: true,
                ..captae_core::native_host::Install::new(std::env::current_exe()?, paths()?.data)
            };
            for f in captae_core::native_host::install(&o)? {
                println!("{}", tr!("已写入 {path}", path = f.display()));
            }
            Ok(OK)
        }
        "probe" => probe(args).await,
        "download" => download(args).await,
        "update" => update(args).await,
        "engine" => engine(args).await,
        "import" => cmd_import(args).await,
        "quotes" => cmd_quotes(args).await,
        "cues" => cmd_cues(args).await,
        "subtitle" => cmd_subtitle(args).await,
        "skills" => cmd_skills(args).await,
        "breakdown" => cmd_breakdown(args).await,
        "acp" => cmd_acp(args).await,
        "open" => cmd_open(args).await,
        "query" => {
            let json_out = has(args, "--json");
            let pos = pos_args(args, &["--limit"]);
            let limit = arg_val(args, "--limit")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(50)
                .clamp(1, 200);
            let b = Auto { paths: paths()?, local: Default::default() };
            let r = b.call(captae_core::agent::CLI_CLIENT.into(), "library_query".into(), json!({"q": pos.first(), "limit": limit})).await?;
            if json_out {
                print_json(&r);
                return Ok(OK);
            }
            for it in r["items"].as_array().cloned().unwrap_or_default() {
                // 来源是存进素材库的名字（「本地」、站点名），显示时翻译
                let src = captae_core::i18n::dynamic(it["source"].as_str().unwrap_or(""));
                println!("{:>5}  {:<6} {:<10} {}", it["asset_id"], it["type"].as_str().unwrap_or(""), src, it["title"].as_str().unwrap_or(""));
            }
            eprintln!("{}", tr!("共 {n} 项", n = r["count"]));
            Ok(OK)
        }
        "status" => {
            let json_out = has(args, "--json");
            let p = paths()?;
            p.ensure()?;
            let app = Client::connect(&p.control()).await.is_some();
            let (s, tb, _) = local_tools(&p);
            let core = local_core(p.clone()).await?;
            let vers = tb.versions().await;
            let whisper_bin = tb.path(captae_core::tools::Tool::WhisperCli).ok();
            let whisper_models = core.whisper_models();
            let (indexed, total_media) = captae_core::agent::media_index_stats(&core);
            let routes = captae_core::acp_gateway::load_routes(&p.data);
            let text_label = captae_core::acp_gateway::route_label_for_slot(&core, &routes, "text");
            let vision_label = captae_core::acp_gateway::route_label_for_slot(&core, &routes, "vision");
            let image_label = captae_core::acp_gateway::route_label_for_slot(&core, &routes, "image");
            let px = captae_core::net::status(&s);

            if json_out {
                let mut tools_obj = serde_json::Map::new();
                for (n, v) in &vers {
                    tools_obj.insert(n.clone(), json!(v));
                }
                tools_obj.insert(
                    "whisper-cli".into(),
                    json!(whisper_bin.as_ref().map(|x| x.display().to_string())),
                );
                print_json(&json!({
                    "desktopRunning": app,
                    "dataDir": p.data,
                    "mcpOn": s.mcp_on,
                    "advancedMode": s.adv,
                    "autoUpdate": s.auto_update,
                    "tools": tools_obj,
                    "ytdlpSource": tb.ytdlp_source(),
                    "jsRuntime": tb.js_runtime().map(|js| json!({"kind": js.kind, "path": js.path, "source": js.source})),
                    "whisper": {
                        "installed": whisper_bin.is_some(),
                        "path": whisper_bin,
                        "metal": cfg!(target_os = "macos"),
                        "defaultModel": s.whisper_model,
                        "installedModels": whisper_models,
                    },
                    "idleIndex": {
                        "enabled": s.idle_auto_index,
                        "indexed": indexed,
                        "total": total_media,
                    },
                    "routes": {
                        "textRoute": routes.text_route,
                        "visionRoute": routes.vision_route,
                        "imageRoute": routes.image_route,
                        "labels": {
                            "text": text_label,
                            "vision": vision_label,
                            "image": image_label,
                        }
                    },
                    "proxy": px,
                }));
                return Ok(OK);
            }

            println!("{}", tr!("桌面端：{state}", state = if app { tr!("运行中§命令行 status 里桌面端的状态") } else { tr!("没有运行§命令行 status 里桌面端的状态") }));
            println!("{}", tr!("数据目录：{path}", path = p.data.display()));
            println!("{}", tr!("AI 助手访问：{mcp}  高级模式：{adv}  自动更新下载引擎：{auto}", mcp = on_off(s.mcp_on), adv = on_off(s.adv), auto = on_off(s.auto_update)));
            for (n, v) in vers {
                println!("{n:<12} {}", v.unwrap_or_else(|| tr!("未找到§命令行 status 里没装的工具")));
            }
            let whisper_desc = match whisper_bin {
                Some(wp) => format!(
                    "{}{}  已装模型：[{}]",
                    wp.display(),
                    if cfg!(target_os = "macos") { " (Metal GPU)" } else { "" },
                    if whisper_models.is_empty() { "无".to_string() } else { whisper_models.join(", ") }
                ),
                None => format!(
                    "{}  已装模型：[{}]",
                    tr!("未找到§命令行 status 里没装的工具"),
                    if whisper_models.is_empty() { "无".to_string() } else { whisper_models.join(", ") }
                ),
            };
            println!("{:<12} {}", "whisper-cli", whisper_desc);
            println!("台词索引：{}（已建台词索引 {} / {} 个音视频）", on_off(s.idle_auto_index), indexed, total_media);
            println!("三模态路由：文本 [{text_label}] · 视觉 [{vision_label}] · 生图 [{image_label}]");
            println!("{}", tr!("yt-dlp 来自：{source}", source = tb.ytdlp_source()));
            match tb.js_runtime() {
                Some(js) => println!("{}", tr!("JS 运行时：{kind} {path}（{source}）", kind = js.kind, path = js.path.display(), source = js.source)),
                None => println!("{}", tr!("JS 运行时：没有找到（YouTube 可能读不到）")),
            }
            let direct = tr!("直连§命令行 status 里没有用代理");
            let via = px["https"].as_str().or(px["http"].as_str()).unwrap_or(&direct);
            println!("{}", tr!("代理：{via}（{mode}）", via = via, mode = px["mode"].as_str().unwrap_or("")));
            Ok(OK)
        }
        "wechat-decrypt" => {
            let input = args.get(1).filter(|a| !a.starts_with("--")).ok_or_else(|| {
                usage("用法：sdown wechat-decrypt <加密视频路径> --key <decode_key> [--out <输出路径>]")
            })?;
            let key_str = arg_val(args, "--key").ok_or_else(|| usage("缺少 --key <decode_key> 参数"))?;
            let key = captae_core::wechat_channels::parse_decode_key(&key_str)
                .ok_or_else(|| usage("decode_key 格式无效（应为十进制整数或 0x 开头的十六进制）"))?;
            let enc_len = arg_val(args, "--len")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(captae_core::wechat_channels::DEFAULT_ENC_LEN);
            let src = PathBuf::from(input);
            if let Some(out) = arg_val(args, "--out") {
                captae_core::wechat_channels::decrypt_file(&src, &PathBuf::from(&out), key, enc_len)?;
                println!("已解密保存至：{out}");
            } else {
                let n = captae_core::wechat_channels::decrypt_file_in_place(&src, key, enc_len)?;
                println!("已原地解密前 {n} 字节：{}", src.display());
            }
            Ok(OK)
        }
        "help" | "--help" | "-h" => {
            if let Some(sub) = args.get(1).and_then(|s| subcommand_help(s.as_str())) {
                println!("{sub}");
                return Ok(OK);
            }
            println!(
                "sdown {}\n\n\
  获取与批量队列\n\
    sdown probe <链接> [--json]\n\
    sdown download <链接> [--audio] [--format F] [--resolution 1080p] [--preset 名字] [--out 目录] [--items 1,3|all] [--force] [--json]\n\
    sdown download --from-file <清单|-> [--concurrency 3] [--retry 1] [--failed-out failed.txt] [--resume state.json] [--json]\n\
    sdown download <链接> --record-live [--max-minutes N] [--json]   录直播（Ctrl-C 停止并保存）\n\
    sdown download <链接> --sample <MB> [--json]\n\
    sdown import <文件...> [--json]                                  导入本地音视频、图片或字幕\n\
    sdown query [关键词] [--limit N] [--json]                         检索素材库\n\
    sdown wechat-decrypt <文件> --key <decode_key> [--out <输出文件>]\n\n\
  双语字幕、台词检索与 AI 拉片\n\
    sdown quotes <关键词> [--limit N] [--asset <id>] [--cut] [--pad 3] [--json]\n\
    sdown cues <asset_id|文件> [--save <json_or_srt_path>] [--json]\n\
    sdown subtitle <asset_id|文件> [--source auto|platform|whisper] [--lang L] [--translate L] [--bilingual] [--format srt|vtt|txt] [--burn] [--ass <file.ass>] [--json]\n\
    sdown skills [--json]                                            查看内置与自定义多角色拉片技能\n\
    sdown breakdown <asset_id|文件> [--skill <id>] [--mode skill|cflim|highlights] [--start S] [--end E] [--export-md] [--json]\n\
    sdown acp [--inspect <agent_id>] [--json]                        查看本机 ACP 智能体与三模态路由\n\n\
  桌面联动、MCP 与系统运维\n\
    sdown open [downloads|capture|subscriptions|library|quotes|subtitles|studio|agent|extension] [--asset <id>]\n\
    sdown mcp [--stdio] [--local|--remote]                           运行 MCP 服务端（19 项工具）\n\
    sdown native-host\n\
    sdown install-native-host [--extension-id ID]\n\
    sdown update [--force] [--json]\n\
    sdown engine [--health] [--json]\n\
    sdown status [--json]\n\
    sdown --version                                                  输出当前版本号\n\n\
查看任意子命令帮助：sdown <子命令> --help\n\
退出码：0 成功 · 1 失败 · 2 用法或参数不对 · 3 需要选条目（播放列表、多视频帖子）",
                env!("CARGO_PKG_VERSION")
            );
            Ok(OK)
        }
        other => Err(usage(tr!("不认识的命令「{cmd}」，运行 sdown help 看用法", cmd = other))),
    }
}

/// `download --record-live` 正在录制时，第一次 Ctrl-C 交给它：让这次的录制「停止并保存」（录到的部分整理好、放进素材库），
/// download 照常返回、打印文件在哪以后正常退出。录制可能在本进程自己起的 Core 里，也可能交给了开着的桌面端
struct Saver {
    paths: Paths,
    /// 本进程自己起的 Core（桌面端没开时 Auto 懒加载的那个）
    local: Arc<tokio::sync::OnceCell<Core>>,
    /// 交给桌面端之前桌面端已经有的任务：按 Ctrl-C 时只停这次新加的
    before: Vec<u64>,
    /// 这次要录的链接（理顺过的，和任务里的 url 一样）：认桌面端里哪个任务是这次加的
    url: String,
}

static SAVER: std::sync::OnceLock<Saver> = std::sync::OnceLock::new();
/// 这次的录制是按 Ctrl-C 停下的（最后那句「按了 Ctrl-C 停止」）
static CTRL_C_SAVED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

impl Saver {
    /// 有正在录制的就让它停止并保存，返回 true；还没开始录（在读取信息）、已经在保存了，返回 false（照旧直接退出）
    async fn save(&self) -> bool {
        let any = self.stop_recording().await;
        if any {
            CTRL_C_SAVED.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        any
    }

    /// 第二次 Ctrl-C 直接退出时：本进程自己录的、还没整理的原始数据在哪（交给桌面端的由桌面端接着保存）
    fn leftovers(&self) -> Vec<PathBuf> {
        let Some(core) = self.local.get() else { return vec![] };
        core.jobs().into_iter().filter(|j| j.state != captae_core::model::JobState::Done).filter_map(|j| j.rec.and_then(|r| r.raw)).filter(|p| p.exists()).collect()
    }

    /// 没整理就退出了：原始数据留在原处，保留 7 天，之后 Captae 或命令行启动时自动删掉（recordings.rs）。
    /// 保存位置里 yt-dlp 的中间目录要先记下来，启动时才找得到；电台流是 aria2 直接写在保存位置的文件，本身能播放，不删
    fn left_behind(&self, left: &[PathBuf]) {
        use captae_core::recordings::{remember, swept, KEEP};
        remember(&self.paths, left);
        for p in left {
            if swept(&self.paths, p) {
                // 保留几天按 KEEP 算（7 天），英文等要分单复数
                eprintln!("\n{}", tr!("没整理完就退出了，录到的原始数据留在：{path}，{n} 天后会自动删掉（想留着就先挪到别处）", path = p.display(), n = KEEP.as_secs() / 86_400));
            } else {
                // aria2 的控制文件没用了（录制的 aria2c 已经结束）
                let _ = std::fs::remove_file(format!("{}.aria2", p.display()));
                eprintln!("\n{}", tr!("没整理完就退出了，录到的部分留在：{path}（没有整理过，有的播放器拖不了进度条；不要了可以直接删掉）", path = p.display()));
            }
        }
    }

    async fn stop_recording(&self) -> bool {
        use captae_core::model::JobAction;
        if let Some(core) = self.local.get() {
            let ids: Vec<u64> = core.jobs().into_iter().filter(|j| j.recording()).map(|j| j.id).collect();
            return ids.into_iter().fold(false, |any, id| core.act(id, JobAction::Stop).is_ok() || any);
        }
        let Some(c) = Client::connect(&self.paths.control()).await else { return false };
        let Ok(all) = c.jobs().await else { return false };
        let mine = all.as_array().into_iter().flatten().filter(|j| {
            let id = j["id"].as_u64().unwrap_or(0);
            // 这次命令行加的：链接就是这次要录的（固定字段）。任务记录第一行「来自 AI 助手（命令行）」跟着界面语言变，只当旧版桌面端的退路
            let from_cli = j["url"].as_str() == Some(self.url.as_str())
                || j["log"][0][1].as_str().is_some_and(|l| l.starts_with(&format!("来自 AI 助手（{}）", captae_core::agent::CLI_CLIENT)));
            let r = &j["rec"];
            let recording = j["state"] == "run" && j["phase"] == "dl" && r.is_object() && r["until"].is_null() && r["stopping"].as_bool() != Some(true);
            !self.before.contains(&id) && from_cli && recording
        });
        let mut any = false;
        for j in mine {
            if let Some(id) = j["id"].as_u64() {
                any |= c.job_action(id, JobAction::Stop).await.is_ok();
            }
        }
        any
    }
}

/// 被 SIGTERM / SIGINT / SIGHUP 结束时（终端 Ctrl-C、`kill`、浏览器关掉插件宿主）：先把正在跑的 yt-dlp、ffmpeg、aria2c
/// 连同它们的子进程结束再退出。进程直接退出时下载的 future 不会被丢掉，不这样做它们会留成孤儿（第三阶段 FIXES 第 15 项）。
/// 例外：`download --record-live` 正在录制时，第一次 Ctrl-C 是「停止并保存」（`Saver`），第二次才直接退出；SIGTERM、SIGHUP 照旧。
/// 直接退出时本进程录到一半、没整理的原始数据留在原处，保留 7 天（`Saver::left_behind`）
#[cfg(unix)]
fn on_signals() {
    use tokio::signal::unix::{signal, SignalKind};
    for (kind, code) in [(SignalKind::terminate(), 143), (SignalKind::interrupt(), 130), (SignalKind::hangup(), 129)] {
        if let Ok(mut s) = signal(kind) {
            let ctrl_c = code == 130;
            tokio::spawn(async move {
                let mut saving = false;
                while s.recv().await.is_some() {
                    on_stop(ctrl_c, &mut saving, code).await;
                }
            });
        }
    }
}

/// Windows：Ctrl-C 和 unix 的 SIGINT 一样（录直播时第一次停止并保存、第二次直接退出）；Ctrl-Break、关掉控制台窗口、
/// 注销、关机和 SIGTERM 一样直接收拾好退出。关控制台时系统只给 5 秒左右，结束进程树（Job）是一下子的事，来得及。
/// 外部工具各有自己看不见的控制台（CREATE_NO_WINDOW），收不到这里的 Ctrl-C，全靠这里转告
#[cfg(windows)]
fn on_signals() {
    use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close, ctrl_logoff, ctrl_shutdown};
    if let Ok(mut s) = ctrl_c() {
        tokio::spawn(async move {
            let mut saving = false;
            while s.recv().await.is_some() {
                on_stop(true, &mut saving, 130).await;
            }
        });
    }
    macro_rules! quit_on {
        ($make:expr, $code:expr) => {
            if let Ok(mut s) = $make {
                tokio::spawn(async move {
                    let mut saving = false;
                    while s.recv().await.is_some() {
                        on_stop(false, &mut saving, $code).await;
                    }
                });
            }
        };
    }
    quit_on!(ctrl_break(), 131);
    quit_on!(ctrl_close(), 129);
    quit_on!(ctrl_logoff(), 143);
    quit_on!(ctrl_shutdown(), 143);
}

#[cfg(not(any(unix, windows)))]
fn on_signals() {}

/// 收到一次结束信号。`ctrl_c`：是 Ctrl-C（录直播时第一次是停止并保存，这时返回、接着等）；别的情况收拾好退出
async fn on_stop(ctrl_c: bool, saving: &mut bool, code: i32) {
    if ctrl_c && !*saving {
        if let Some(sv) = SAVER.get() {
            if sv.save().await {
                *saving = true;
                eprintln!("\n{}", tr!("正在保存录到的部分，再按一次 Ctrl-C 直接退出"));
                return;
            }
        }
    }
    // 本进程自己录的、还没整理的原始数据（第二次 Ctrl-C，或者录制中被 kill、终端关了）：留在原处，记下来、说清楚
    let left = SAVER.get().map(Saver::leftovers).unwrap_or_default();
    captae_core::tools::kill_all();
    if let Some(sv) = SAVER.get() {
        sv.left_behind(&left);
    }
    let _ = std::io::stdout().flush();
    std::process::exit(code);
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Windows 上「停止并保存」的辅助进程：`captae __ctrl-c <pid>` 往那个进程的控制台发一次 Ctrl-C 就退出（见 tools::interrupt）。
    // 要在接 Ctrl-C 之前处理：它自己也会连到那个控制台上
    if args.first().map(String::as_str) == Some(captae_core::tools::CTRL_C_ARG) {
        let ok = args.get(1).and_then(|p| p.parse().ok()).is_some_and(captae_core::tools::send_ctrl_c);
        std::process::exit(if ok { 0 } else { 1 });
    }
    // MCP 和 native-host 的 stdout 是协议通道，日志只能写 stderr
    let filter = tracing_subscriber::EnvFilter::try_from_env("SDOWN_LOG")
        .or_else(|_| tracing_subscriber::EnvFilter::try_from_env("CAPTAE_LOG"))
        .unwrap_or_default();
    tracing_subscriber::fmt().with_writer(std::io::stderr).with_env_filter(filter).init();
    on_signals();
    // 界面语言：按设置（空 = 跟随系统），提示、报错、帮助都用它；数据目录读不到时跟随系统
    captae_core::i18n::apply(&paths().map(|p| captae_core::Settings::load(&p.settings()).language).unwrap_or_default());
    let code = match run(&args).await {
        Ok(c) => c,
        Err(e) if e.downcast_ref::<Usage>().is_some() => {
            eprintln!("{e}");
            USAGE
        }
        Err(e) => {
            eprintln!("{e:#}");
            FAILED
        }
    };
    // MCP 的客户端断开、插件宿主被浏览器关掉时 run 也会返回，这时可能还有下载在跑：
    // process::exit 不会丢掉那些 future，先把还在跑的 yt-dlp、ffmpeg、aria2c 连同子进程结束
    captae_core::tools::kill_all();
    let _ = std::io::stdout().flush();
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_batch_urls_and_help() {
        let raw = r#"
# 注释行应跳过
8.28 复制打开抖音 https://v.douyin.com/abc123/复制此链接，打开Dou音
[demo](https://www.youtube.com/watch?v=dQw4w9WgXcQ)
看看《https://weixin.qq.com/sph/AJsRnb3IKV》
https://v.douyin.com/abc123/
纯文本没有链接
"#;
        let urls = parse_batch_urls(raw);
        assert_eq!(
            urls,
            vec![
                "https://v.douyin.com/abc123/".to_string(),
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ".to_string(),
                "https://weixin.qq.com/sph/AJsRnb3IKV".to_string(),
            ]
        );
        // flags before URL should parse cleanly
        let got = url_arg(&["probe".into(), "--json".into(), "https://weixin.qq.com/sph/AJsRnb3IKV".into()], "help").unwrap();
        assert_eq!(got, "https://weixin.qq.com/sph/AJsRnb3IKV");
        let mcp_help = subcommand_help("mcp").expect("mcp help");
        assert!(mcp_help.len() > 100, "mcp help too short: {}", mcp_help.len());
        assert!(mcp_help.contains("share_video"));
        assert!(subcommand_help("download").unwrap().contains("--from-file"));
        assert!(subcommand_help("probe").is_some());
    }
}
