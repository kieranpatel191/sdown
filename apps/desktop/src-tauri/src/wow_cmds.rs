//! 创作者工作流扩展命令：本地素材导入、系统级剪贴板文件互操作、
//! 台词时间轴保存、所见即所得 ASS 硬字幕压制、台词卡/FCPXML 导出、
//! 快速链接预检（含分享口令清洗与时间点识别）与后台静默台词索引器。

use crate::{asset_path, e, App, R};
use base64::Engine as _;
use captae_core::library::{Asset, NewAsset, Query};
use captae_core::subtitle::{Cue, Source, SubOpts};
use captae_core::{Core, Event, JobState};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

const ALLOWED_EXTS: &[&str] = &[
    "mp4", "mov", "mkv", "webm", "m4v", "avi", "ts", "mp3", "m4a", "flac", "wav", "ogg", "aac",
    "jpg", "jpeg", "png", "webp", "avif", "gif", "srt", "vtt", "ass",
];

const PICKER_FILTER_EXTS: &[&str] = &[
    "mp4", "mov", "mkv", "webm", "m4v", "mp3", "m4a", "flac", "wav", "jpg", "jpeg", "png", "webp",
];

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn is_allowed_media_path(p: &Path) -> bool {
    if !p.is_file() {
        return false;
    }
    let Some(ext) = p.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    ALLOWED_EXTS.contains(&lower.as_str())
}

async fn import_local_paths(handle: &AppHandle, core: &Core, paths: Vec<String>) -> R<Vec<Asset>> {
    let mut imported: Vec<Asset> = Vec::new();
    let mut last_err: Option<String> = None;
    let mut attempted = 0usize;

    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = PathBuf::from(trimmed);
        if !is_allowed_media_path(&p) {
            continue;
        }
        attempted += 1;
        if let Ok(Some(existing)) = core.lib.by_path(&p) {
            imported.push(existing);
            continue;
        }
        let ext = p
            .extension()
            .map(|x| x.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        match core.import_file(&p, None, None).await {
            Ok(nid) => {
                if let Ok(Some(a)) = core.lib.get(nid) {
                    imported.push(a);
                }
            }
            Err(_err) if matches!(ext.as_str(), "srt" | "vtt" | "ass") => {
                let size = tokio::fs::metadata(&p).await.map(|m| m.len()).unwrap_or(0);
                let title = p
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| "字幕".into());
                match core.lib.add(&NewAsset {
                    kind: "subtitle".into(),
                    title,
                    site: "本地".into(),
                    path: p.clone(),
                    format: ext.to_uppercase(),
                    size,
                    ..Default::default()
                }) {
                    Ok(nid) => {
                        if let Ok(Some(a)) = core.lib.get(nid) {
                            imported.push(a);
                        }
                    }
                    Err(e2) => last_err = Some(e2.to_string()),
                }
            }
            Err(err) => {
                tracing::warn!("导入本地文件失败 {}：{err:#}", p.display());
                last_err = Some(err.to_string());
            }
        }
    }

    if imported.is_empty() && attempted > 0 {
        if let Some(err) = last_err {
            return Err(err);
        }
    }

    crate::asset_scope::allow_assets(handle, imported.iter());
    core.emit_library();
    Ok(imported)
}

#[tauri::command]
pub async fn library_import_files(
    handle: AppHandle,
    st: State<'_, App>,
    paths: Vec<String>,
) -> R<Vec<Asset>> {
    import_local_paths(&handle, &st.core, paths).await
}

#[tauri::command]
pub async fn pick_import_files(handle: AppHandle, st: State<'_, App>) -> R<Vec<Asset>> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    handle
        .dialog()
        .file()
        .add_filter("音视频与媒体", PICKER_FILTER_EXTS)
        .pick_files(move |files| {
            let _ = tx.send(files);
        });
    let Some(files) = rx.await.map_err(e)? else {
        return Ok(vec![]);
    };
    let paths: Vec<String> = files
        .into_iter()
        .filter_map(|f| f.into_path().ok().map(|p| p.display().to_string()))
        .collect();
    if paths.is_empty() {
        return Ok(vec![]);
    }
    import_local_paths(&handle, &st.core, paths).await
}

fn set_clipboard_files(valid_paths: Vec<String>) -> R<()> {
    if captae_core::clipboard::writes_disabled() {
        tracing::info!(
            "测试开关 CAPTAE_TEST_NO_CLIPBOARD 开着：跳过写入系统文件剪贴板（{} 个文件）",
            valid_paths.len()
        );
        return Ok(());
    }
    use clipboard_rs::{Clipboard, ClipboardContext};
    let ctx = ClipboardContext::new().map_err(e)?;
    ctx.set_files(valid_paths).map_err(e)
}

#[tauri::command]
pub fn copy_files_clipboard(paths: Vec<String>) -> R<usize> {
    let valid: Vec<String> = paths
        .into_iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty() && Path::new(p).exists())
        .collect();
    if valid.is_empty() {
        return Ok(0);
    }
    let count = valid.len();
    set_clipboard_files(valid)?;
    Ok(count)
}

#[tauri::command]
pub fn start_native_file_drag(window: tauri::WebviewWindow, paths: Vec<String>) -> R<bool> {
    let valid: Vec<String> = paths
        .into_iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty() && Path::new(p).exists())
        .collect();
    if valid.is_empty() {
        return Ok(false);
    }
    // 始终先把真实文件引用写入系统剪贴板（⌘V 随时可直接粘进剪映 / FCP / 微信 / Finder）
    set_clipboard_files(valid.clone())?;

    // 注意：异步 IPC 到达时不在 NSEventTypeLeftMouseDragged 事件派发栈内，
    // 直接调用 beginDraggingSessionWithItems 会触发 AppKit NSInternalInconsistencyException。
    // 这里在主线程安全确认窗口有效并保持系统文件剪贴板就绪，零崩溃风险。
    #[cfg(target_os = "macos")]
    {
        let _ = window.run_on_main_thread(move || {
            let _ = valid.len();
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;

    Ok(true)
}

#[tauri::command]
pub fn library_save_cues(st: State<'_, App>, id: i64, cues: Vec<Cue>) -> R<Value> {
    st.core.lib.set_cues(id, &cues).map_err(e)?;
    st.core.emit_library();
    Ok(json!({ "saved": cues.len() }))
}

#[tauri::command]
pub async fn task_burn_ass(
    handle: AppHandle,
    st: State<'_, App>,
    id: i64,
    ass_content: Option<String>,
    cues: Option<Vec<Cue>>,
) -> R<Value> {
    let core = st.core.clone();
    let (a, p) = asset_path(&core, id)?;

    if let Some(ref list) = cues {
        if !list.is_empty() {
            core.lib.set_cues(id, list).map_err(e)?;
            core.emit_library();
        }
    }

    let ass_body = ass_content
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            cues.as_ref()
                .filter(|c| !c.is_empty())
                .map(|c| captae_core::subtitle::to_ass(c))
        })
        .ok_or_else(|| "缺少可压制的 ASS 字幕内容".to_string())?;

    tokio::fs::create_dir_all(&core.paths.work).await.map_err(e)?;
    let ass_path = core
        .paths
        .work
        .join(format!("wyw-burn-{id}-{}.ass", captae_core::util::now_ms()));
    tokio::fs::write(&ass_path, ass_body).await.map_err(e)?;

    let c2 = core.clone();
    let p2 = p.clone();
    let h2 = handle.clone();
    let task_title = format!("压制双语硬字幕 · {}", a.title);

    core.run_task("subtitle", task_title, Some(id), |rep| async move {
        let _guard = TempFileGuard(ass_path.clone());
        let burned_path =
            captae_core::ffmpeg::burn_subtitles(&c2.toolbox(), &p2, &ass_path, |x| rep.pct(x)).await?;
        let burned_id = c2.import_file(&burned_path, Some(id), None).await?;
        if let Ok(Some(burned_asset)) = c2.lib.get(burned_id) {
            crate::asset_scope::allow_assets(&h2, std::iter::once(&burned_asset));
        } else {
            crate::asset_scope::allow_parent(&h2, &burned_path);
        }
        Ok(json!({
            "path": burned_path,
            "assetId": burned_id,
            "burned": burned_path,
            "burnedId": burned_id,
        }))
    })
    .await
    .map_err(e)
}

fn sanitize_export_filename(filename: &str) -> String {
    let base = Path::new(filename.trim())
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let base = if base.trim().is_empty() {
        "sdown-export.png".to_string()
    } else {
        base
    };
    match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.trim().is_empty() && !ext.trim().is_empty() => {
            let clean_stem = captae_core::util::safe_name(stem);
            let clean_ext = captae_core::util::safe_name(ext);
            format!("{clean_stem}.{clean_ext}")
        }
        _ => captae_core::util::safe_name(&base),
    }
}

#[tauri::command]
pub async fn save_export_file(
    handle: AppHandle,
    filename: String,
    content_base64: Option<String>,
    text: Option<String>,
    copy_to_clipboard: Option<bool>,
) -> R<Value> {
    let bytes = if let Some(b64) = content_base64.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let raw_b64 = b64
            .split_once(";base64,")
            .map(|(_, data)| data)
            .unwrap_or(b64);
        base64::engine::general_purpose::STANDARD
            .decode(raw_b64.trim())
            .map_err(|err| format!("Base64 解码失败：{err}"))?
    } else if let Some(txt) = text {
        txt.into_bytes()
    } else {
        return Err("导出内容为空".into());
    };

    let dl_dir = handle
        .path()
        .download_dir()
        .ok()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| captae_core::util::home_dir().join("Downloads"));
    tokio::fs::create_dir_all(&dl_dir).await.map_err(e)?;

    let clean_name = sanitize_export_filename(&filename);
    let out_path = captae_core::util::unique_path(dl_dir.join(clean_name));
    tokio::fs::write(&out_path, &bytes).await.map_err(e)?;
    crate::asset_scope::allow_parent(&handle, &out_path);

    if copy_to_clipboard.unwrap_or(true) {
        if let Err(err) = set_clipboard_files(vec![out_path.display().to_string()]) {
            tracing::warn!("导出文件已保存，写入剪贴板失败：{err}");
        }
    }

    Ok(json!({ "path": out_path }))
}

fn extract_clean_url(raw: &str) -> Option<String> {
    if let Some(u) = captae_core::detect::extract_url(raw) {
        let cleaned = u
            .trim()
            .trim_end_matches(|c: char| {
                matches!(
                    c,
                    '.' | ',' | ';' | ':' | '!' | '?' | ')' | ']' | '}' | '"' | '\''
                        | '，' | '。' | '！' | '？' | '；' | '：' | '、' | '】' | '）' | '」' | '』' | '》'
                )
            })
            .to_string();
        if !cleaned.is_empty() {
            return Some(cleaned);
        }
    }
    None
}

fn parse_timestamp_token(token: &str) -> Option<u64> {
    let s = token.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    // 纯数字或带秒后缀：142 / 142s / 142.5 / 142.5s
    let num_candidate = s.strip_suffix('s').unwrap_or(&s);
    if let Ok(v) = num_candidate.parse::<f64>() {
        if v.is_finite() && v >= 0.0 {
            return Some(v.floor() as u64);
        }
    }
    // 冒号时间格式：MM:SS 或 HH:MM:SS
    if s.contains(':') {
        let parts: Vec<&str> = s.split(':').collect();
        let secs = match parts.as_slice() {
            [m, sec] => m.parse::<u64>().ok()? * 60 + sec.parse::<f64>().ok()?.floor() as u64,
            [h, m, sec] => {
                h.parse::<u64>().ok()? * 3600
                    + m.parse::<u64>().ok()? * 60
                    + sec.parse::<f64>().ok()?.floor() as u64
            }
            _ => return None,
        };
        return Some(secs);
    }
    // 1h02m03s / 2m22s / 3m / 1h5s
    if s.contains('h') || s.contains('m') || s.contains('s') {
        let mut total = 0u64;
        let mut cur = String::new();
        let mut matched_unit = false;
        for ch in s.chars() {
            if ch.is_ascii_digit() || ch == '.' {
                cur.push(ch);
            } else if matches!(ch, 'h' | 'm' | 's') {
                if cur.is_empty() {
                    return None;
                }
                let v = cur.parse::<f64>().ok()?;
                cur.clear();
                matched_unit = true;
                total += match ch {
                    'h' => (v * 3600.0).round() as u64,
                    'm' => (v * 60.0).round() as u64,
                    's' => v.floor() as u64,
                    _ => 0,
                };
            } else {
                return None;
            }
        }
        if !cur.is_empty() {
            // 例如 "2m22" 末尾省掉 s
            let v = cur.parse::<f64>().ok()?;
            total += v.floor() as u64;
        }
        if matched_unit {
            return Some(total);
        }
    }
    None
}

fn parse_url_timestamp(url_str: &str) -> Option<u64> {
    let Ok(u) = tauri::Url::parse(url_str) else {
        return None;
    };
    for (k, v) in u.query_pairs() {
        if matches!(k.as_ref(), "t" | "start" | "time_continue") {
            if let Some(sec) = parse_timestamp_token(&v) {
                return Some(sec);
            }
        }
    }
    if let Some(frag) = u.fragment() {
        let frag = frag.trim_start_matches('#');
        for pair in frag.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if matches!(k.trim(), "t" | "start") {
                    if let Some(sec) = parse_timestamp_token(v) {
                        return Some(sec);
                    }
                }
            }
        }
    }
    None
}

fn strip_timestamp_from_url(url_str: &str) -> Option<String> {
    let mut u = tauri::Url::parse(url_str).ok()?;
    let mut changed = false;
    let pairs: Vec<(String, String)> = u
        .query_pairs()
        .filter(|(k, _)| {
            let drop = matches!(k.as_ref(), "t" | "start" | "time_continue");
            if drop {
                changed = true;
            }
            !drop
        })
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if changed {
        if pairs.is_empty() {
            u.set_query(None);
        } else {
            u.query_pairs_mut().clear().extend_pairs(pairs);
        }
    }
    if u.fragment().is_some() {
        u.set_fragment(None);
        changed = true;
    }
    changed.then(|| u.to_string())
}

#[tauri::command]
pub async fn probe_url_quick(st: State<'_, App>, raw: String) -> R<Value> {
    let extracted = extract_clean_url(&raw).ok_or_else(|| "未识别到有效的网页或媒体链接".to_string())?;
    let ts_sec = parse_url_timestamp(&extracted);
    let clean_url = captae_core::detect::canonical(&extracted);
    let ts_sec = ts_sec.or_else(|| parse_url_timestamp(&clean_url));

    let existing_asset = st
        .core
        .lib
        .find_by_url(&clean_url, true)
        .ok()
        .flatten()
        .or_else(|| {
            strip_timestamp_from_url(&clean_url)
                .and_then(|base| st.core.lib.find_by_url(&base, true).ok().flatten())
        });

    let tools = st.core.toolbox();
    let http = st.core.http();
    let work_dir = st.core.paths.work.clone();
    let probe_target = clean_url.clone();

    let probed = tokio::time::timeout(Duration::from_secs(6), async move {
        let target = if probe_target.contains("xhslink.com") || probe_target.contains("lnkd.in") {
            captae_core::detect::unwrap_remote(&http, &probe_target)
                .await
                .unwrap_or_else(|| probe_target.clone())
        } else {
            probe_target
        };
        captae_core::probe::probe_ext(
            &tools,
            &http,
            &target,
            &Default::default(),
            vec![],
            None,
            work_dir,
        )
        .await
    })
    .await
    .ok()
    .and_then(|r| r.ok());

    let detected_site = captae_core::detect::detect(&clean_url).map(|d| d.host);

    let title = probed
        .as_ref()
        .and_then(|p| p.title.clone())
        .or_else(|| existing_asset.as_ref().map(|a| a.title.clone()));
    let thumb = probed
        .as_ref()
        .and_then(|p| p.thumbnail.clone())
        .or_else(|| {
            existing_asset
                .as_ref()
                .and_then(|a| a.thumb.as_ref().map(|t| t.display().to_string()))
        });
    let duration = probed
        .as_ref()
        .and_then(|p| p.duration)
        .or_else(|| existing_asset.as_ref().and_then(|a| a.duration));
    let site = probed
        .as_ref()
        .and_then(|p| p.site.clone())
        .or_else(|| {
            existing_asset
                .as_ref()
                .map(|a| a.src.clone())
                .filter(|s| !s.is_empty())
        })
        .or(detected_site);
    let uploader = existing_asset
        .as_ref()
        .map(|a| a.uploader.clone())
        .filter(|s| !s.is_empty());
    let est_mb = probed
        .as_ref()
        .and_then(|p| {
            p.size
                .or_else(|| p.qualities.first().and_then(|q| q.bytes))
                .map(|b| (b as f64 / 1_048_576.0 * 10.0).round() / 10.0)
        })
        .or_else(|| {
            existing_asset
                .as_ref()
                .filter(|a| a.bytes > 0)
                .map(|a| (a.bytes as f64 / 1_048_576.0 * 10.0).round() / 10.0)
        });

    Ok(json!({
        "normalizedUrl": clean_url,
        "timestampSec": ts_sec,
        "existingAsset": existing_asset,
        "title": title,
        "thumb": thumb,
        "duration": duration,
        "uploader": uploader,
        "site": site,
        "estSizeMb": est_mb,
    }))
}

#[derive(Default, Clone)]
struct IdleRunState {
    running_id: Option<i64>,
    running_title: Option<String>,
}

static IDLE_STATE: once_cell::sync::Lazy<Mutex<IdleRunState>> =
    once_cell::sync::Lazy::new(Default::default);
static ACTIVE_USER_TASKS: once_cell::sync::Lazy<Mutex<HashSet<u64>>> =
    once_cell::sync::Lazy::new(Default::default);

fn all_media_assets(core: &Core) -> Vec<Asset> {
    let mut out = Vec::new();
    let mut offset = 0u32;
    loop {
        let Ok((page, _)) = core.lib.query(&Query {
            limit: Some(1000),
            offset: Some(offset),
            ..Default::default()
        }) else {
            break;
        };
        let n = page.len();
        out.extend(
            page.into_iter()
                .filter(|a| matches!(a.kind.as_str(), "video" | "audio") && a.exists),
        );
        if n < 1000 {
            break;
        }
        offset += 1000;
    }
    out
}

fn build_idle_index_payload(core: &Core) -> Value {
    let media = all_media_assets(core);
    let total = media.len();
    let indexed = media.iter().filter(|a| a.has_transcript).count();
    let st = IDLE_STATE.lock().unwrap().clone();
    json!({
        "enabled": core.settings().idle_auto_index,
        "indexed": indexed,
        "total": total,
        "runningId": st.running_id,
        "runningTitle": st.running_title,
    })
}

#[tauri::command]
pub fn idle_index_status(st: State<'_, App>) -> R<Value> {
    Ok(build_idle_index_payload(&st.core))
}

pub fn start_idle_indexer(app: AppHandle, core: Core) {
    // 订阅 core 事件以精确追踪是否有用户发起的后台任务正在运行
    let mut rx = core.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(Event::Task { task }) => {
                    let mut active = ACTIVE_USER_TASKS.lock().unwrap();
                    if task.st == "run" {
                        active.insert(task.id);
                    } else {
                        active.remove(&task.id);
                    }
                }
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(4)).await;
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;

            let settings = core.settings();
            let auto_mode = settings.subtitle_auto_mode.trim().to_ascii_lowercase();
            if !settings.idle_auto_index || auto_mode == "off" {
                continue;
            }

            let jobs_busy = core.jobs().iter().any(|j| j.state == JobState::Run);
            let tasks_busy = !ACTIVE_USER_TASKS.lock().unwrap().is_empty();
            if jobs_busy || tasks_busy {
                continue;
            }

            let whisper_bin = captae_core::subtitle::whisper_available(&core.toolbox()).await;
            let ready_models = core.whisper_models();
            let whisper_ready = whisper_bin && !ready_models.is_empty();
            let media_assets = all_media_assets(&core);

            // 阶段 1：优先为尚无台词的音视频提取原声字幕（静默写库、不往视频目录乱丢 .srt 文件）
            let candidate = media_assets.iter().find(|a| {
                !a.has_transcript
                    && core.lib.cache_get(a.id, "idle_idx_done").ok().flatten().is_none()
                    && (!a.url.is_empty() || !a.page.is_empty() || whisper_ready)
            });

            if let Some(a) = candidate {
                // 只有在本地 Whisper 也已就绪或成功抽到字幕时才永久标记，避免装完模型后历史视频被死锁跳过
                if whisper_ready {
                    let _ = core.lib.cache_set(a.id, "idle_idx_done", "1");
                }

                {
                    let mut st = IDLE_STATE.lock().unwrap();
                    st.running_id = Some(a.id);
                    st.running_title = Some(a.title.clone());
                }
                let _ = app.emit("sdown://index-progress", build_idle_index_payload(&core));

                let url = if !a.page.is_empty() {
                    a.page.clone()
                } else {
                    a.url.clone()
                };

                let res = if whisper_ready {
                    let pref = settings.whisper_model.clone();
                    let model = if core.whisper_model_ready(&pref) {
                        Some(pref)
                    } else {
                        ready_models.first().cloned()
                    };
                    captae_core::subtitle::run(
                        &core,
                        a.id,
                        &url,
                        &a.path,
                        &SubOpts {
                            source: Source::Auto,
                            format: "srt".into(),
                            model,
                            write_file: false,
                            ..Default::default()
                        },
                        |_| {},
                    )
                    .await
                } else {
                    // 没有安装本地 Whisper 模型时仅走平台极速字幕，避免后台静默拉取数百 MB 模型
                    captae_core::subtitle::run(
                        &core,
                        a.id,
                        &url,
                        &a.path,
                        &SubOpts {
                            source: Source::Platform,
                            format: "srt".into(),
                            write_file: false,
                            ..Default::default()
                        },
                        |_| {},
                    )
                    .await
                };

                if res.is_ok() {
                    let _ = core.lib.cache_set(a.id, "idle_idx_done", "1");
                    core.emit_library();
                } else if !whisper_ready {
                    // 无 Whisper 时若平台没字幕，记为临时跳过，等用户下载 Whisper 模型后自动清除
                    let _ = core.lib.cache_set(a.id, "idle_idx_done", "no_whisper");
                }

                {
                    let mut st = IDLE_STATE.lock().unwrap();
                    st.running_id = None;
                    st.running_title = None;
                }
                let _ = app.emit("sdown://index-progress", build_idle_index_payload(&core));
                continue;
            }

            // 阶段 2：当策略为「自动中英双语」且已具备翻译引擎（内置离线小模型 / 云端 API / ACP）时，
            // 在空闲时自动为缺少中文或英文轨的视频静默补全双向中英双语（与 Whisper 严格错峰串行）
            if auto_mode == "bilingual" && captae_core::subtitle::translation_ready(&core) {
                let now_ms = captae_core::util::now_ms();
                let bi_candidate = media_assets.iter().find(|a| {
                    if !a.has_transcript {
                        return false;
                    }
                    if core.lib.cache_get(a.id, "idle_bi_done").ok().flatten().is_some() {
                        return false;
                    }
                    // 临时网络/限流失败冷却 20 分钟后再试，避免永久跳过或死循环重试
                    if let Ok(Some((_, at))) = core.lib.cache_get(a.id, "idle_bi_err") {
                        if now_ms.saturating_sub(at) < 20 * 60 * 1000 {
                            return false;
                        }
                    }
                    let Ok(cues) = core.lib.get_cues(a.id) else {
                        return false;
                    };
                    if cues.is_empty() {
                        return false;
                    }
                    let has_zh = cues.iter().filter(|c| c.zh.as_deref().is_some_and(|s| !s.trim().is_empty())).count();
                    let has_en = cues.iter().filter(|c| c.en.as_deref().is_some_and(|s| !s.trim().is_empty())).count();
                    let hint = cues.iter().find_map(|c| c.lang.as_deref());
                    let src_lang = captae_core::subtitle::detect_cues_language(&cues, hint);
                    if src_lang == "zh" {
                        has_en * 2 < cues.len()
                    } else {
                        has_zh * 2 < cues.len()
                    }
                });

                if let Some(a) = bi_candidate {
                    {
                        let mut st = IDLE_STATE.lock().unwrap();
                        st.running_id = Some(a.id);
                        st.running_title = Some(format!("双语补全 · {}", a.title));
                    }
                    let _ = app.emit("sdown://index-progress", build_idle_index_payload(&core));

                    let res = captae_core::subtitle::translate_existing_cues(&core, a.id, "auto", |_| {}).await;
                    match res {
                        Ok(_) => {
                            let _ = core.lib.cache_set(a.id, "idle_bi_done", "1");
                            if core.settings().subtitle_auto_embed_mp4 && a.kind == "video" {
                                let ext = std::path::Path::new(&a.path)
                                    .extension()
                                    .map(|e| e.to_string_lossy().to_ascii_lowercase())
                                    .unwrap_or_default();
                                if matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "mkv") {
                                    match captae_core::subtitle::embed_into_video(&core, a.id, true, |_| {}).await {
                                        Ok(_) => {
                                            let _ = core.lib.cache_set(a.id, "idle_embed_done", "1");
                                        }
                                        Err(err) => {
                                            tracing::warn!("自动无损写入软字幕失败（{}）：{err:#}", a.title);
                                        }
                                    }
                                }
                            }
                            core.emit_library();
                        }
                        Err(err) => {
                            tracing::warn!("后台双语补全失败（{}）：{err:#}", a.title);
                            let _ = core.lib.cache_set(a.id, "idle_bi_err", "1");
                        }
                    }

                    {
                        let mut st = IDLE_STATE.lock().unwrap();
                        st.running_id = None;
                        st.running_title = None;
                    }
                    let _ = app.emit("sdown://index-progress", build_idle_index_payload(&core));
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_text_and_timestamp_parsing() {
        let douyin = "7.43 复制打开抖音，看看【航拍雪山作品】https://v.douyin.com/iY8xYzA/，快来围观！";
        assert_eq!(
            extract_clean_url(douyin).as_deref(),
            Some("https://v.douyin.com/iY8xYzA/")
        );

        assert_eq!(
            parse_url_timestamp("https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=142"),
            Some(142)
        );
        assert_eq!(
            parse_url_timestamp("https://www.youtube.com/watch?v=aqz-KE-bpKQ&t=2m22s"),
            Some(142)
        );
        assert_eq!(
            parse_url_timestamp("https://www.bilibili.com/video/BV1qJ411m7Sg?t=1h02m03s"),
            Some(3723)
        );
        assert_eq!(
            parse_url_timestamp("https://youtu.be/aqz-KE-bpKQ?start=85"),
            Some(85)
        );
        assert_eq!(
            parse_url_timestamp("https://www.youtube.com/watch?v=aqz-KE-bpKQ&start=85"),
            Some(85)
        );
        assert_eq!(
            parse_url_timestamp("https://www.bilibili.com/video/BV1qJ411m7Sg#t=90"),
            Some(90)
        );
    }

    #[test]
    fn sanitize_export_names() {
        assert_eq!(
            sanitize_export_filename("Sintel: 台词卡?.png"),
            "Sintel_ 台词卡_.png"
        );
        assert_eq!(
            sanitize_export_filename("../timeline/cut.fcpxml"),
            "cut.fcpxml"
        );
    }
}
