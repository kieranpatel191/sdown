//! sdown 应用内静默自动更新（连接自有 VPS `https://sdown.sopc.club/updater/latest.json` + minisign 加密验签）。
//! - 启动 1 分钟后自动静默检查，此后每 24 小时检查一次；设置页随时可手动检查。
//! - 开启「自动更新 sdown」时，发现新版在后台下载并校验 minisign 签名（含版本号绑定 `requireSignedVersion`），
//!   存入 `<数据目录>/app-update/`，点「立即重启升级」或正常退出时自动替换并拉起新版到前台。
//! - 升级前调用 `core.hold_for_update()` 平滑挂起进行中的下载任务，新版启动后自动恢复续传。

use captae_core::tr;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

fn official_endpoint(u: &str) -> bool {
    u.starts_with("https://sdown.sopc.club/")
}

const DAY_MS: i64 = 24 * 3600 * 1000;
const MAX_FAILS: u32 = 3;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    last_check: Option<i64>,
    error: Option<Problem>,
    fails: BTreeMap<String, u32>,
    last_run: Option<String>,
    ready: Option<Ready>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ready {
    version: String,
    file: String,
    raw: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub step: String,
    pub message: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub current: String,
    pub state: &'static str,
    pub latest: Option<String>,
    pub notes: Option<String>,
    pub progress: Option<f64>,
    pub last_check: Option<i64>,
    pub error: Option<Problem>,
    pub blocked: Option<&'static str>,
    pub kind: &'static str,
    pub updated_from: Option<String>,
    pub install_on_quit: bool,
    pub auto: bool,
}

pub struct AppUpdate {
    dir: PathBuf,
    data: PathBuf,
    busy: AtomicBool,
    inner: Mutex<Inner>,
}

struct Inner {
    saved: Saved,
    state: &'static str,
    latest: Option<String>,
    notes: Option<String>,
    progress: Option<f64>,
    blocked: Option<&'static str>,
    kind: &'static str,
    updated_from: Option<String>,
    needs_auth: bool,
}

fn now_ms() -> i64 {
    captae_core::util::now_ms()
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn newer(a: &str, b: &str) -> bool {
    captae_core::updater::newer(a, b)
}

fn kind() -> &'static str {
    use tauri::utils::config::BundleType;
    use tauri::utils::platform::bundle_type;
    match bundle_type() {
        Some(BundleType::App) | Some(BundleType::Dmg) if cfg!(target_os = "macos") => "app",
        Some(BundleType::Nsis) => "nsis",
        Some(BundleType::AppImage) => "appimage",
        Some(BundleType::Deb) => "deb",
        _ => "unknown",
    }
}

fn file_name(kind: &str, version: &str) -> String {
    let ext = match kind {
        "app" => "app.tar.gz",
        "nsis" => "exe",
        "appimage" => "AppImage",
        "deb" => "deb",
        _ => "bin",
    };
    format!("sdown_{version}.{ext}")
}

fn writable(dir: &Path) -> Result<(), std::io::ErrorKind> {
    match tempfile::Builder::new().prefix(".sdown-update-probe").tempfile_in(dir) {
        Ok(_) => Ok(()),
        Err(e) => Err(e.kind()),
    }
}

#[cfg(target_os = "macos")]
fn bundle_is_mine(bundle: &Path, parent: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(probe) = tempfile::Builder::new().prefix(".sdown-update-probe").tempfile_in(parent) else {
        return false;
    };
    let (Ok(me), Ok(b)) = (probe.as_file().metadata(), std::fs::symlink_metadata(bundle)) else {
        return false;
    };
    b.uid() == me.uid() && b.mode() & 0o200 != 0
}

#[cfg(target_os = "macos")]
fn app_bundle(exe: &Path) -> Option<PathBuf> {
    let b = exe.parent()?.parent()?.parent()?;
    (b.extension().is_some_and(|e| e == "app") && exe.parent()?.ends_with("Contents/MacOS"))
        .then(|| b.to_path_buf())
}

fn endpoints(app: &AppHandle) -> Vec<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("endpoints"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default()
}

fn blocked_reason(app: &AppHandle, kind: &'static str) -> (Option<&'static str>, bool) {
    if (std::env::var_os("CAPTAE_HOME").is_some() || std::env::var_os("SDOWN_HOME").is_some())
        && endpoints(app).iter().any(|u| official_endpoint(u))
    {
        return (Some("test"), false);
    }
    let Ok(exe) = std::env::current_exe() else {
        return (Some("unsupported"), false);
    };
    blocked_for(kind, &exe)
}

fn blocked_for(kind: &'static str, exe: &Path) -> (Option<&'static str>, bool) {
    match kind {
        #[cfg(target_os = "macos")]
        "app" => {
            if exe.to_string_lossy().contains("/AppTranslocation/") {
                return (Some("translocated"), false);
            }
            let Some(bundle) = app_bundle(exe) else {
                return (Some("unsupported"), false);
            };
            let Some(parent) = bundle.parent() else {
                return (Some("unsupported"), false);
            };
            match writable(parent) {
                Ok(()) => (None, !bundle_is_mine(&bundle, parent)),
                Err(std::io::ErrorKind::ReadOnlyFilesystem) => (Some("dmg"), false),
                Err(_) => (None, true),
            }
        }
        "appimage" => {
            let file = std::env::var_os("APPIMAGE").map(PathBuf::from).unwrap_or_else(|| exe.to_path_buf());
            match file.parent().map(writable) {
                Some(Ok(())) => (None, false),
                _ => (Some("readonly"), false),
            }
        }
        "nsis" => (None, false),
        _ => (Some("unsupported"), false),
    }
}

impl AppUpdate {
    fn save(&self, s: &Saved) {
        let _ = std::fs::create_dir_all(&self.dir);
        let tmp = self.dir.join("state.json.tmp");
        if std::fs::write(&tmp, serde_json::to_vec_pretty(s).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&tmp, self.dir.join("state.json"));
        }
    }

    fn auto(&self) -> bool {
        captae_core::Settings::load(&self.data.join("settings.json")).app_auto_update
    }

    pub fn status(&self, app: &AppHandle) -> Status {
        let auto = self.auto();
        let i = self.inner.lock().unwrap();
        Status {
            current: current_version(app),
            state: i.state,
            latest: i.latest.clone(),
            notes: i.notes.clone(),
            progress: i.progress,
            last_check: i.saved.last_check,
            error: i.saved.error.clone(),
            blocked: i.blocked,
            kind: i.kind,
            updated_from: i.updated_from.clone(),
            install_on_quit: i.kind != "deb" && !i.needs_auth,
            auto,
        }
    }

    fn emit(&self, app: &AppHandle) {
        let _ = app.emit("captae://event", json!({"type": "app_update", "status": self.status(app)}));
    }

    fn set_state(&self, app: &AppHandle, state: &'static str) {
        self.inner.lock().unwrap().state = state;
        self.emit(app);
    }

    fn fail(&self, app: &AppHandle, step: &str, version: Option<&str>, err: &str, state: &'static str) {
        tracing::warn!("sdown 更新：{step} 失败：{err}");
        let mut i = self.inner.lock().unwrap();
        i.saved.error = Some(Problem { step: step.into(), message: err.into(), at: now_ms() });
        if let Some(v) = version {
            *i.saved.fails.entry(v.to_string()).or_default() += 1;
        }
        i.state = state;
        i.progress = None;
        let s = i.saved.clone();
        drop(i);
        self.save(&s);
        self.emit(app);
    }

    fn fails(&self, version: &str) -> u32 {
        self.inner.lock().unwrap().saved.fails.get(version).copied().unwrap_or(0)
    }

    fn ready_path(&self) -> Option<(Ready, PathBuf)> {
        let r = self.inner.lock().unwrap().saved.ready.clone()?;
        let p = self.dir.join(&r.file);
        p.is_file().then_some((r, p))
    }

    fn drop_ready(&self) {
        let mut i = self.inner.lock().unwrap();
        if let Some(r) = i.saved.ready.take() {
            let _ = std::fs::remove_file(self.dir.join(&r.file));
        }
        let s = i.saved.clone();
        drop(i);
        self.save(&s);
    }
}

pub fn init(app: &AppHandle, data: &Path) {
    let dir = data.join("app-update");
    let mut saved: Saved = std::fs::read(dir.join("state.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let cur = current_version(app);
    let updated_from = saved.last_run.clone().filter(|v| newer(&cur, v));
    if updated_from.is_some() {
        saved.fails.clear();
        saved.error = None;
        tracing::info!("sdown 已从 {} 更新到 {cur}", updated_from.as_deref().unwrap_or(""));
    }
    saved.last_run = Some(cur.clone());
    if let Some(a) = app.try_state::<crate::App>() {
        let resumed = a.core.release_held(updated_from.is_some());
        if resumed > 0 {
            tracing::info!("sdown 更新：升级前挂起的 {resumed} 个下载任务已自动续传");
        }
    }
    if saved.ready.as_ref().is_some_and(|r| !newer(&r.version, &cur) || !dir.join(&r.file).is_file()) {
        if let Some(r) = saved.ready.take() {
            let _ = std::fs::remove_file(dir.join(&r.file));
        }
    }
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let keep = name == "state.json" || saved.ready.as_ref().is_some_and(|r| r.file == name);
            if !keep {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    saved.fails.retain(|v, _| newer(v, &cur));
    let kind = kind();
    let (blocked, needs_auth) = blocked_reason(app, kind);
    let state = if saved.ready.is_some() { "ready" } else { "idle" };
    let latest = saved.ready.as_ref().map(|r| r.version.clone());
    let notes = saved.ready.as_ref().and_then(|r| r.raw.get("notes")).and_then(|n| n.as_str()).map(str::to_string);
    let me = AppUpdate {
        dir,
        data: data.to_path_buf(),
        busy: AtomicBool::new(false),
        inner: Mutex::new(Inner {
            saved: saved.clone(),
            state,
            latest,
            notes,
            progress: None,
            blocked,
            kind,
            updated_from,
            needs_auth,
        }),
    };
    me.save(&saved);
    app.manage(me);
    let h = app.clone();
    tauri::async_runtime::spawn(async move { daily(h).await });
}

async fn daily(app: AppHandle) {
    tokio::time::sleep(Duration::from_secs(60)).await;
    let mut initial = true;
    loop {
        let Some(u) = app.try_state::<AppUpdate>() else {
            return;
        };
        let due = initial || u.inner.lock().unwrap().saved.last_check.map(|t| now_ms() - t >= DAY_MS).unwrap_or(true);
        let test = u.inner.lock().unwrap().blocked == Some("test");
        if due && !test {
            check(&app).await;
        }
        initial = false;
        tokio::time::sleep(Duration::from_secs(600)).await;
    }
}

fn updater(app: &AppHandle, data: &Path) -> Result<tauri_plugin_updater::Updater, String> {
    let s = captae_core::Settings::load(&data.join("settings.json"));
    let eff = captae_core::net::effective(&s);
    let mut b = app.updater_builder().timeout(Duration::from_secs(30));
    if !eff.unknown {
        b = b.no_proxy();
        if eff.active() {
            b = b.configure_client(move |c| with_proxy(c, &eff));
        }
    }
    #[cfg(windows)]
    {
        // Windows NSIS 自动更新前先清理 control.json、视频号代理、llama-server 与下载子进程，避免安装程序覆盖文件时被占用
        let h = app.clone();
        b = b.on_before_exit(move || crate::cleanup_on_exit(&h));
    }
    b.build().map_err(|e| e.to_string())
}

fn with_proxy(mut c: reqwest13::ClientBuilder, eff: &captae_core::net::Effective) -> reqwest13::ClientBuilder {
    let np = || reqwest13::NoProxy::from_string(&eff.no_proxy_list());
    if let Some(Ok(p)) = eff.http.as_deref().map(reqwest13::Proxy::http) {
        c = c.proxy(p.no_proxy(np()));
    }
    if let Some(Ok(p)) = eff.https.as_deref().map(reqwest13::Proxy::https) {
        c = c.proxy(p.no_proxy(np()));
    }
    c
}

pub async fn check(app: &AppHandle) -> Status {
    let Some(u) = app.try_state::<AppUpdate>() else {
        return unavailable(app);
    };
    if u.inner.lock().unwrap().blocked == Some("test") {
        return u.status(app);
    }
    if u.busy.swap(true, Ordering::SeqCst) {
        return u.status(app);
    }
    let before = u.inner.lock().unwrap().state;
    if before == "installing" {
        u.busy.store(false, Ordering::SeqCst);
        return u.status(app);
    }
    u.set_state(app, "checking");
    let res = match updater(app, &u.data) {
        Ok(up) => up.check().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    {
        let mut i = u.inner.lock().unwrap();
        i.saved.last_check = Some(now_ms());
        let s = i.saved.clone();
        drop(i);
        u.save(&s);
    }
    let next = match res {
        Err(e) => {
            let back = if u.ready_path().is_some() { "ready" } else if before == "available" { "available" } else { "idle" };
            u.fail(app, "check", None, &e, back);
            u.busy.store(false, Ordering::SeqCst);
            return u.status(app);
        }
        Ok(None) => {
            let mut i = u.inner.lock().unwrap();
            i.latest = None;
            i.notes = None;
            if i.saved.error.as_ref().is_some_and(|p| p.step == "check") {
                i.saved.error = None;
            }
            let s = i.saved.clone();
            drop(i);
            u.save(&s);
            u.drop_ready();
            "idle"
        }
        Ok(Some(up)) => {
            let v = up.version.clone();
            {
                let mut i = u.inner.lock().unwrap();
                i.latest = Some(v.clone());
                i.notes = up.body.clone();
                if i.saved.error.as_ref().is_some_and(|p| p.step == "check") {
                    i.saved.error = None;
                }
                let s = i.saved.clone();
                drop(i);
                u.save(&s);
            }
            if let Some((r, p)) = u.ready_path() {
                if r.version == v && std::fs::read(&p).ok().is_some_and(|b| up.verify(&b).is_ok()) {
                    u.busy.store(false, Ordering::SeqCst);
                    u.set_state(app, "ready");
                    return u.status(app);
                }
                u.drop_ready();
            }
            let blocked = u.inner.lock().unwrap().blocked.is_some();
            let auto = u.auto() && u.fails(&v) < MAX_FAILS;
            if !blocked && auto {
                u.busy.store(false, Ordering::SeqCst);
                return download_update(app, up).await;
            }
            "available"
        }
    };
    u.busy.store(false, Ordering::SeqCst);
    u.set_state(app, next);
    u.status(app)
}

fn unavailable(app: &AppHandle) -> Status {
    Status {
        current: current_version(app),
        state: "idle",
        latest: None,
        notes: None,
        progress: None,
        last_check: None,
        error: None,
        blocked: Some("unsupported"),
        kind: "unknown",
        updated_from: None,
        install_on_quit: false,
        auto: false,
    }
}

pub async fn download(app: &AppHandle) -> Result<Status, String> {
    let Some(u) = app.try_state::<AppUpdate>() else {
        return Err(tr!("这个版本的 sdown 不能自动更新"));
    };
    if let Some(b) = u.inner.lock().unwrap().blocked {
        return Err(blocked_text(b));
    }
    if u.busy.swap(true, Ordering::SeqCst) {
        return Ok(u.status(app));
    }
    u.set_state(app, "checking");
    let res = match updater(app, &u.data) {
        Ok(up) => up.check().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    u.busy.store(false, Ordering::SeqCst);
    match res {
        Ok(Some(up)) => {
            if let Some((r, p)) = u.ready_path() {
                if r.version == up.version && std::fs::read(&p).ok().is_some_and(|b| up.verify(&b).is_ok()) {
                    u.set_state(app, "ready");
                    return Ok(u.status(app));
                }
                u.drop_ready();
            }
            Ok(download_update(app, up).await)
        }
        Ok(None) => {
            {
                let mut i = u.inner.lock().unwrap();
                i.latest = None;
                i.notes = None;
            }
            u.set_state(app, "idle");
            Ok(u.status(app))
        }
        Err(e) => {
            let back = if u.ready_path().is_some() {
                "ready"
            } else if u.inner.lock().unwrap().latest.is_some() {
                "available"
            } else {
                "idle"
            };
            u.fail(app, "check", None, &e, back);
            Err(e)
        }
    }
}

async fn download_update(app: &AppHandle, up: Update) -> Status {
    let Some(u) = app.try_state::<AppUpdate>() else {
        return unavailable(app);
    };
    if u.busy.swap(true, Ordering::SeqCst) {
        return u.status(app);
    }
    let v = up.version.clone();
    {
        let mut i = u.inner.lock().unwrap();
        i.state = "downloading";
        i.progress = Some(0.0);
        i.latest = Some(v.clone());
        i.notes = up.body.clone();
    }
    u.emit(app);
    let mut got: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    let h = app.clone();
    let res = up
        .download(
            |n, total| {
                got += n as u64;
                let Some(u) = h.try_state::<AppUpdate>() else {
                    return;
                };
                let p = total.filter(|t| *t > 0).map(|t| (got as f64 / t as f64).min(1.0));
                u.inner.lock().unwrap().progress = p;
                if last_emit.elapsed() >= Duration::from_millis(250) {
                    last_emit = std::time::Instant::now();
                    u.emit(&h);
                }
            },
            || {},
        )
        .await;
    match res {
        Err(e) => u.fail(app, "download", Some(&v), &e.to_string(), "available"),
        Ok(bytes) => {
            let kind = u.inner.lock().unwrap().kind;
            let name = file_name(kind, &v);
            let _ = std::fs::create_dir_all(&u.dir);
            let tmp = u.dir.join(format!("{name}.part"));
            match std::fs::write(&tmp, &bytes).and_then(|_| std::fs::rename(&tmp, u.dir.join(&name))) {
                Err(e) => {
                    let _ = std::fs::remove_file(&tmp);
                    u.fail(app, "download", Some(&v), &e.to_string(), "available");
                }
                Ok(()) => {
                    tracing::info!("sdown 更新：{v} 已下载并通过 minisign 验签（{} MB）", bytes.len() / 1_000_000);
                    let mut i = u.inner.lock().unwrap();
                    i.saved.ready = Some(Ready { version: v.clone(), file: name, raw: up.raw_json.clone() });
                    if i.saved.error.as_ref().is_some_and(|p| p.step != "install") {
                        i.saved.error = None;
                    }
                    i.state = "ready";
                    i.progress = None;
                    let s = i.saved.clone();
                    drop(i);
                    u.save(&s);
                    u.emit(app);
                }
            }
        }
    }
    u.busy.store(false, Ordering::SeqCst);
    u.status(app)
}

fn install(app: &AppHandle) -> Result<String, String> {
    let u = app.try_state::<AppUpdate>().ok_or_else(|| tr!("这个版本的 sdown 不能自动更新"))?;
    let (r, path) = u.ready_path().ok_or_else(|| tr!("还没有下载好的新版本"))?;
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let up = updater(app, &u.data)?
        .restore_update(r.raw.clone())
        .map_err(|e| e.to_string())?
        .ok_or_else(|| tr!("下载好的版本已经不比现在的新"))?;
    if let Err(e) = up.verify(&bytes) {
        u.drop_ready();
        return Err(e.to_string());
    }
    tracing::info!("sdown 更新：正在安装 {}", r.version);
    up.install(&bytes).map_err(|e| e.to_string())?;
    u.drop_ready();
    Ok(r.version)
}

pub async fn restart(app: &AppHandle) -> Result<(), String> {
    let u = app.try_state::<AppUpdate>().ok_or_else(|| tr!("这个版本的 sdown 不能自动更新"))?;
    if u.busy.swap(true, Ordering::SeqCst) {
        return Err(tr!("正在检查或下载更新，稍等一下"));
    }
    let version = u.ready_path().map(|(r, _)| r.version);
    if let Some(a) = app.try_state::<crate::App>() {
        let n = a.core.hold_for_update();
        if n > 0 {
            tracing::info!("sdown 更新：已挂起 {n} 个下载任务，重启进新版后自动续传");
        }
    }
    // 卸载常驻 Metal 翻译模型进程，防止替换 .app 时占用 Resources/llama-server
    captae_core::local_llm::kill_sync();
    u.set_state(app, "installing");
    let h = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || install(&h))
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
    match res {
        Ok(v) => {
            tracing::info!("sdown 更新：{v} 安装完成，正在重启到前台");
            #[cfg(target_os = "macos")]
            if let Some(bundle) = std::env::current_exe().ok().as_deref().and_then(app_bundle) {
                let mut cmd = vec!["/usr/bin/open".into(), "-n".into(), bundle.into_os_string()];
                let args: Vec<_> = std::env::args_os().skip(1).collect();
                if !args.is_empty() {
                    cmd.push("--args".into());
                    cmd.extend(args);
                }
                if let Err(msg) = relaunch_after_exit(app, &u.data, cmd) {
                    if let Some(a) = app.try_state::<crate::App>() {
                        a.core.release_held(true);
                    }
                    u.fail(app, "install", version.as_deref(), &msg, "available");
                    u.busy.store(false, Ordering::SeqCst);
                    return Err(msg);
                }
                return Ok(());
            }
            app.restart();
        }
        Err(msg) => {
            if let Some(a) = app.try_state::<crate::App>() {
                a.core.release_held(true);
            }
            let back = if u.ready_path().is_some() { "ready" } else { "available" };
            u.fail(app, "install", version.as_deref(), &msg, back);
            u.busy.store(false, Ordering::SeqCst);
            Err(msg)
        }
    }
}

#[cfg(unix)]
fn relaunch_after_exit(app: &AppHandle, data: &Path, cmd: Vec<std::ffi::OsString>) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    let log = std::fs::File::create(data.join("relaunch.log"))
        .map(Stdio::from)
        .unwrap_or_else(|_| Stdio::null());
    Command::new("/bin/sh")
        .arg("-c")
        .arg(r#"while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; shift; exec "$@""#)
        .arg("sh")
        .arg(std::process::id().to_string())
        .args(&cmd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(log)
        .process_group(0)
        .spawn()
        .map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}

pub fn on_exit(app: &AppHandle, quitting_on_signal: bool) {
    let Some(u) = app.try_state::<AppUpdate>() else {
        return;
    };
    let st = u.status(app);
    if st.state != "ready" || !st.auto || !st.install_on_quit || st.blocked.is_some() || quitting_on_signal {
        return;
    }
    let Some(v) = st.latest.clone() else {
        return;
    };
    if u.fails(&v) >= MAX_FAILS || u.busy.swap(true, Ordering::SeqCst) {
        return;
    }
    match install(app) {
        Ok(v) => tracing::info!("sdown 更新：退出时自动装好了 {v}，下次打开就是新版"),
        Err(e) => {
            tracing::warn!("sdown 更新：退出时未能安装：{e}");
            let mut i = u.inner.lock().unwrap();
            i.saved.error = Some(Problem { step: "install".into(), message: e, at: now_ms() });
            *i.saved.fails.entry(v).or_default() += 1;
            let s = i.saved.clone();
            drop(i);
            u.save(&s);
        }
    }
}

pub fn blocked_text(b: &str) -> String {
    match b {
        "dmg" => "在磁盘映像里打开的 sdown 不能自动更新，请先拖进「应用程序」文件夹".into(),
        "translocated" => "请先把 sdown 拖进「应用程序」文件夹再打开，即可开启自动更新".into(),
        "readonly" => "sdown 所在目录无法写入，无法自动更新".into(),
        "test" => "测试数据目录下不触发自动更新".into(),
        _ => "当前运行方式不支持自动更新，请前往官网下载安装包".into(),
    }
}

#[tauri::command]
pub fn app_update_status(app: AppHandle) -> Result<Status, String> {
    Ok(match app.try_state::<AppUpdate>() {
        Some(u) => u.status(&app),
        None => unavailable(&app),
    })
}

#[tauri::command]
pub async fn app_update_check(app: AppHandle) -> Result<Status, String> {
    Ok(check(&app).await)
}

#[tauri::command]
pub async fn app_update_download(app: AppHandle) -> Result<Status, String> {
    download(&app).await
}

#[tauri::command]
pub async fn app_update_restart(app: AppHandle) -> Result<(), String> {
    restart(&app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_and_versions() {
        assert_eq!(file_name("app", "0.4.0"), "sdown_0.4.0.app.tar.gz");
        assert!(newer("0.4.0", "0.3.4"));
        assert!(newer("0.10.0", "0.9.9"));
        assert!(!newer("0.4.0", "0.4.0"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_bundle_rules() {
        let t = Path::new("/private/var/folders/xx/T/AppTranslocation/ABC/d/sdown.app/Contents/MacOS/sdown-desktop");
        assert_eq!(blocked_for("app", t), (Some("translocated"), false));
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("sdown.app/Contents/MacOS/sdown-desktop");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        assert_eq!(blocked_for("app", &exe), (None, false));
    }
}
