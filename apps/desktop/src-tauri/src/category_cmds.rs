//! 素材库的分类与「AI 自动归类」Tauri 命令层（后端 `captae_core::categorize` / `library`）。

use crate::{e, App, R};
use captae_core::categorize::{self, Edit};
use serde_json::{json, Value};
use tauri::State;

#[tauri::command]
pub fn library_categories(app: State<App>) -> R<Value> {
    let (items, none) = app.core.lib.categories().map_err(e)?;
    Ok(json!({"items": items, "none": none}))
}

#[tauri::command]
pub fn category_save(app: State<App>, id: Option<i64>, name: String, desc: Option<String>) -> R<i64> {
    let lib = &app.core.lib;
    let id = match id {
        Some(id) => {
            let (cats, _) = lib.categories().map_err(e)?;
            let cur = cats.iter().find(|c| c.id == id).ok_or_else(|| "这个分类已经不在了".to_string())?;
            let renamed = cur.name != name.trim();
            lib.update_category(id, renamed.then_some(name.as_str()), desc.as_deref(), renamed.then_some("user")).map_err(e)?;
            id
        }
        None => lib.add_category(&name, desc.as_deref().unwrap_or(""), "user").map_err(e)?,
    };
    app.core.emit_library();
    Ok(id)
}

#[tauri::command]
pub fn category_delete(app: State<App>, id: i64) -> R<()> {
    app.core.lib.delete_category(id).map_err(e)?;
    app.core.emit_library();
    Ok(())
}

#[tauri::command]
pub fn category_merge(app: State<App>, from: i64, into: i64) -> R<()> {
    app.core.lib.merge_category(from, into).map_err(e)?;
    app.core.emit_library();
    Ok(())
}

#[tauri::command]
pub fn category_reorder(app: State<App>, ids: Vec<i64>) -> R<()> {
    app.core.lib.reorder_categories(&ids).map_err(e)?;
    app.core.emit_library();
    Ok(())
}

#[tauri::command]
pub fn asset_set_category(app: State<App>, ids: Vec<i64>, cat: Option<i64>) -> R<()> {
    app.core.lib.set_category(&ids, cat, "user").map_err(e)?;
    app.core.emit_library();
    Ok(())
}

#[tauri::command]
pub fn categorize_estimate(app: State<App>) -> R<categorize::Estimate> {
    categorize::estimate(&app.core).map_err(e)
}

#[tauri::command]
pub async fn categorize_propose(st: State<'_, App>) -> R<Value> {
    let core = st.core.clone();
    let c2 = core.clone();
    core.run_task("categorize", "用 AI 整理素材库".into(), None, |rep| async move {
        Ok(serde_json::to_value(categorize::propose(&c2, &rep).await?)?)
    })
    .await
    .map_err(e)
}

#[tauri::command]
pub fn categorize_apply(app: State<App>, edits: Vec<Edit>) -> R<categorize::Applied> {
    categorize::apply(&app.core, &edits).map_err(e)
}

#[tauri::command]
pub fn categorize_discard(app: State<App>) {
    categorize::discard(&app.core);
}

#[tauri::command]
pub async fn categorize_rest(st: State<'_, App>) -> R<Value> {
    let core = st.core.clone();
    let c2 = core.clone();
    let r = core
        .run_task("categorize", "给未分类素材归类".into(), None, |rep| async move {
            let (filed, none) = categorize::file_items(&c2, &captae_core::library::Pick::Uncategorized, Some(&rep)).await?;
            Ok(json!({"filed": filed, "none": none}))
        })
        .await
        .map_err(e)?;
    core.emit_library();
    Ok(r)
}

#[tauri::command]
pub fn ai_tags_clear(app: State<App>) -> R<u64> {
    let n = app.core.lib.clear_ai_tags().map_err(e)?;
    app.core.emit_library();
    Ok(n)
}
