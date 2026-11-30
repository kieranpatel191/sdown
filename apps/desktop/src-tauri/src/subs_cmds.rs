//! 订阅追更与生态引擎（gallery-dl / YouTube PO Token）管理命令。

use crate::App;
use captae_core::subscriptions::{self, CheckResult, Subscription};
use serde::Serialize;
use tauri::State;

#[tauri::command]
pub fn subs_list(s: State<'_, App>) -> Vec<Subscription> {
    subscriptions::load_all(&s.core.paths.data)
}

#[tauri::command]
pub async fn subs_add(
    s: State<'_, App>,
    url: String,
    name: Option<String>,
    interval_mins: Option<u32>,
    auto_download: Option<bool>,
    download_latest_now: Option<bool>,
) -> Result<Subscription, String> {
    subscriptions::add_subscription(
        &s.core,
        url,
        name,
        interval_mins.unwrap_or(60),
        auto_download.unwrap_or(true),
        download_latest_now.unwrap_or(false),
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn subs_remove(s: State<'_, App>, id: String) -> Result<Vec<Subscription>, String> {
    let mut all = subscriptions::load_all(&s.core.paths.data);
    all.retain(|x| x.id != id);
    subscriptions::save_all(&s.core.paths.data, &all).map_err(|e| e.to_string())?;
    Ok(all)
}

#[tauri::command]
pub fn subs_toggle(
    s: State<'_, App>,
    id: String,
    enabled: Option<bool>,
    auto_download: Option<bool>,
    interval_mins: Option<u32>,
) -> Result<Vec<Subscription>, String> {
    let mut all = subscriptions::load_all(&s.core.paths.data);
    if let Some(sub) = all.iter_mut().find(|x| x.id == id) {
        if let Some(v) = enabled {
            sub.enabled = v;
        }
        if let Some(v) = auto_download {
            sub.auto_download = v;
        }
        if let Some(v) = interval_mins {
            sub.interval_mins = v.max(15);
        }
    }
    subscriptions::save_all(&s.core.paths.data, &all).map_err(|e| e.to_string())?;
    Ok(all)
}

#[tauri::command]
pub async fn subs_check(s: State<'_, App>, id: String) -> Result<CheckResult, String> {
    subscriptions::check_one(&s.core, &id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn subs_check_all(s: State<'_, App>) -> Result<Vec<CheckResult>, String> {
    let all = subscriptions::load_all(&s.core.paths.data);
    let mut out = Vec::new();
    for sub in all {
        if sub.enabled {
            if let Ok(r) = subscriptions::check_one(&s.core, &sub.id).await {
                out.push(r);
            }
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PotStatus {
    pub plugin_installed: bool,
    pub plugin_path: String,
    pub server_url: String,
}

#[tauri::command]
pub fn pot_status(s: State<'_, App>) -> PotStatus {
    let p = captae_core::engine::pot::plugin_zip_path(&s.core.paths.data);
    PotStatus {
        plugin_installed: p.is_file(),
        plugin_path: p.display().to_string(),
        server_url: s.core.settings().pot_server_url,
    }
}

#[tauri::command]
pub async fn install_pot_plugin(s: State<'_, App>) -> Result<PotStatus, String> {
    let p = captae_core::engine::pot::install_plugin(&s.core.paths, &s.core.http())
        .await
        .map_err(|e| e.to_string())?;
    Ok(PotStatus {
        plugin_installed: p.is_file(),
        plugin_path: p.display().to_string(),
        server_url: s.core.settings().pot_server_url,
    })
}

#[tauri::command]
pub async fn install_gallery_dl(s: State<'_, App>) -> Result<String, String> {
    captae_core::engine::gallery_dl::install_managed(&s.core.paths, &s.core.toolbox())
        .await
        .map_err(|e| e.to_string())
}
