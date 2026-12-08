//! Unified AI Studio Tauri 命令：状态探测、配置与密钥保存、连接与视觉自检、Ollama 拉取、高光切片、CFLIM 拉片、报告导出与钩子测试。

use super::{asset_path, e, App, R};
use captae_core::ai_studio::{
    self, AiConfigSaveReq, AiStatus, AiTestResult, AssetAnalysis,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::State;

fn resolve_id(id: Option<i64>, asset_id: Option<i64>) -> R<i64> {
    id.or(asset_id).ok_or_else(|| "需要提供素材编号 id".to_string())
}

#[tauri::command]
pub async fn ai_status(st: State<'_, App>) -> R<AiStatus> {
    Ok(ai_studio::ai_status(&st.core).await)
}

/// 兼容 `{ req: { ... } }` 与扁平 `{ provider, baseUrl, model, vision, thinking, apiKey, clearKey }` 两种前端传参
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ai_save_config(
    st: State<'_, App>,
    req: Option<AiConfigSaveReq>,
    provider: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    vision: Option<bool>,
    thinking: Option<bool>,
    api_key: Option<String>,
    clear_key: Option<bool>,
) -> R<AiStatus> {
    let merged = match req {
        Some(r) => r,
        None => AiConfigSaveReq {
            provider,
            base_url,
            model,
            vision,
            thinking,
            api_key,
            clear_key,
        },
    };
    let res = ai_studio::ai_save_config(&st.core, merged).await.map_err(e)?;
    let _ = st.core.lib.cache_clear_key("idle_bi_done");
    let _ = st.core.lib.cache_clear_key("idle_bi_err");
    Ok(res)
}

#[tauri::command]
pub async fn ai_test_connection(st: State<'_, App>) -> R<AiTestResult> {
    ai_studio::ai_test_connection(&st.core).await.map_err(e)
}

/// 实时拉取云端 API / 本地 Ollama / LM Studio / 自托管 OpenAI 兼容网关的可用模型列表
#[tauri::command]
pub async fn ai_fetch_models(
    st: State<'_, App>,
    base_url: String,
    api_key: Option<String>,
    provider: Option<String>,
    use_image_key: Option<bool>,
) -> R<Vec<String>> {
    ai_studio::fetch_api_models(
        &st.core,
        &base_url,
        api_key.as_deref(),
        provider.as_deref(),
        use_image_key.unwrap_or(false),
    )
    .await
    .map_err(e)
}

#[tauri::command]
pub async fn ai_ollama_pull(st: State<'_, App>, model: String) -> R<Value> {
    let core = st.core.clone();
    let c2 = core.clone();
    let m = model.trim().to_string();
    core.run_task("setup", "拉取本地视觉模型".to_string(), None, |rep| async move {
        let pulled = ai_studio::ollama_pull(&c2, &m, |p, note, eta| rep.progress(p, note, eta)).await?;
        Ok(json!({ "model": pulled }))
    })
    .await
    .map_err(e)
}

#[tauri::command]
pub fn ai_get_analysis(st: State<App>, id: Option<i64>, asset_id: Option<i64>) -> R<AssetAnalysis> {
    let id = resolve_id(id, asset_id)?;
    Ok(ai_studio::get_analysis(&st.core, id))
}

#[tauri::command]
pub async fn ai_analyze_highlights(st: State<'_, App>, id: Option<i64>, asset_id: Option<i64>) -> R<Value> {
    let id = resolve_id(id, asset_id)?;
    let core = st.core.clone();
    let (a, _) = asset_path(&core, id)?;
    let title = format!("AI 高光切片 · {}", a.title);
    let c2 = core.clone();
    core.run_task("ai_highlights", title, Some(id), |rep| async move {
        let clips = ai_studio::analyze_highlights(&c2, id, |p, note| rep.progress(p, note, None)).await?;
        Ok(serde_json::to_value(clips)?)
    })
    .await
    .map_err(e)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ai_analyze_cflim(
    st: State<'_, App>,
    id: Option<i64>,
    asset_id: Option<i64>,
    start_s: Option<f64>,
    end_s: Option<f64>,
    start: Option<f64>,
    end: Option<f64>,
) -> R<Value> {
    let id = resolve_id(id, asset_id)?;
    let s = start_s.or(start);
    let en = end_s.or(end);
    let core = st.core.clone();
    let (a, _) = asset_path(&core, id)?;
    let title = format!("CFLIM 拉片 · {}", a.title);
    let c2 = core.clone();
    core.run_task("ai_cflim", title, Some(id), |rep| async move {
        let report = ai_studio::analyze_cflim(&c2, id, s, en, |p, note| rep.progress(p, note, None)).await?;
        Ok(serde_json::to_value(report)?)
    })
    .await
    .map_err(e)
}

#[tauri::command]
pub async fn ai_export_cflim_md(st: State<'_, App>, id: Option<i64>, asset_id: Option<i64>) -> R<PathBuf> {
    let id = resolve_id(id, asset_id)?;
    ai_studio::export_cflim_markdown(&st.core, id).await.map_err(e)
}

#[tauri::command]
pub async fn ai_run_hook_test(cmd: String) -> R<Value> {
    let sample_file = if cfg!(windows) {
        std::env::temp_dir().join("demo.mp4")
    } else {
        Path::new("/tmp/demo.mp4").to_path_buf()
    };
    let (code, output) = ai_studio::run_post_hook(
        &cmd,
        &sample_file,
        "测试视频",
        "https://example.com/watch?v=demo",
        Some(1),
        Duration::from_secs(20),
    )
    .await
    .map_err(e)?;
    Ok(json!({
        "exitCode": code,
        "output": output,
    }))
}
