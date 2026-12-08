//! 本机 ACP 三模态网关与多角色视频深度拉片技能引擎 Tauri 命令层。

use super::{asset_path, e, App, R};
use captae_core::acp_gateway::{
    self, AcpRoutesConfig, BreakdownSkill, LocalAcpAgent, SkillReport,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, State};

fn resolve_asset_id(id: Option<i64>, asset_id: Option<i64>) -> R<i64> {
    id.or(asset_id).ok_or_else(|| "需要提供素材编号 id".to_string())
}

fn resolve_agent_id(agent_id: Option<String>, id: Option<String>) -> R<String> {
    agent_id
        .or(id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "需要提供本地 Agent 标识 agentId".to_string())
}

fn allow_report_media(handle: &AppHandle, core: &captae_core::Core, rep: &SkillReport) {
    crate::asset_scope::allow_dir(handle, &core.paths.thumbs, true);
    crate::asset_scope::allow_dir(handle, &core.paths.shares, true);
    for kf in &rep.keyframes {
        crate::asset_scope::allow_parent(handle, Path::new(&kf.path));
    }
    if let Some(ref cp) = rep.concept_image_path {
        crate::asset_scope::allow_parent(handle, Path::new(cp));
    }
}

#[tauri::command]
pub fn acp_status(st: State<'_, App>) -> R<Value> {
    let data = &st.core.paths.data;
    let routes = acp_gateway::load_routes(data);
    let agents = acp_gateway::list_agents(data);
    Ok(json!({
        "agents": agents,
        "routes": routes,
    }))
}

#[tauri::command]
pub async fn acp_inspect_agent(
    st: State<'_, App>,
    agent_id: Option<String>,
    id: Option<String>,
) -> R<LocalAcpAgent> {
    let aid = resolve_agent_id(agent_id, id)?;
    acp_gateway::inspect_agent(&st.core, &aid).await.map_err(e)
}

#[tauri::command]
pub fn acp_save_routes(
    st: State<'_, App>,
    routes: AcpRoutesConfig,
    image_api_key: Option<String>,
    clear_image_key: Option<bool>,
) -> R<Value> {
    let data = &st.core.paths.data;
    let saved = acp_gateway::save_routes(
        data,
        routes,
        image_api_key.as_deref(),
        clear_image_key.unwrap_or(false),
    )
    .map_err(e)?;
    let _ = st.core.lib.cache_clear_key("idle_bi_done");
    let _ = st.core.lib.cache_clear_key("idle_bi_err");
    let agents = acp_gateway::list_agents(data);
    Ok(json!({
        "agents": agents,
        "routes": saved,
    }))
}

#[tauri::command]
pub async fn acp_test_route(
    st: State<'_, App>,
    slot: String,
    routes: Option<AcpRoutesConfig>,
) -> R<Value> {
    acp_gateway::test_route(&st.core, slot.trim(), routes)
        .await
        .map_err(e)
}

#[tauri::command]
pub fn acp_open_terminal_login(
    st: State<'_, App>,
    agent_id: Option<String>,
    id: Option<String>,
) -> R<Value> {
    let aid = resolve_agent_id(agent_id, id)?;
    acp_gateway::open_terminal_login(&st.core, &aid).map_err(e)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn acp_generate_image(
    handle: AppHandle,
    st: State<'_, App>,
    prompt: String,
    reference_path: Option<String>,
    report_id: Option<String>,
    asset_id: Option<i64>,
    id: Option<i64>,
    import_to_library: Option<bool>,
) -> R<Value> {
    let resolved_aid = asset_id.or(id);
    let core = st.core.clone();
    let c2 = core.clone();
    let h2 = handle.clone();
    let do_import = import_to_library.unwrap_or(false);
    let ref_pb = reference_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    core.run_task(
        "ai_image",
        "生成视觉概念图".to_string(),
        resolved_aid,
        |rep| async move {
            rep.progress(0.15, "正在调用生图路由绘制概念画面…", None);
            let gen = acp_gateway::exec_image_gen(
                &c2,
                &prompt,
                ref_pb.as_deref(),
                resolved_aid,
                do_import,
            )
            .await?;
            rep.progress(0.88, "正在校验图像与更新拉片档案…", None);

            crate::asset_scope::allow_dir(&h2, &c2.paths.shares, true);
            crate::asset_scope::allow_parent(&h2, &gen.path);

            if let (Some(aid), Some(rid)) = (resolved_aid, report_id.as_deref().filter(|s| !s.trim().is_empty())) {
                let _ = acp_gateway::attach_concept_image(&c2.paths.data, aid, rid, &gen.path)?;
            }

            Ok(json!({
                "path": gen.path,
                "assetId": gen.asset_id,
                "provider": gen.provider,
                "routeLabel": gen.route_label,
            }))
        },
    )
    .await
    .map_err(e)
}

#[tauri::command]
pub fn skills_list(st: State<'_, App>) -> R<Vec<BreakdownSkill>> {
    Ok(acp_gateway::list_skills(&st.core.paths.data))
}

#[tauri::command]
pub fn skills_save(st: State<'_, App>, skill: BreakdownSkill) -> R<Vec<BreakdownSkill>> {
    acp_gateway::save_skill(&st.core.paths.data, skill).map_err(e)
}

#[tauri::command]
pub fn skills_delete(st: State<'_, App>, id: String) -> R<Vec<BreakdownSkill>> {
    acp_gateway::delete_skill(&st.core.paths.data, &id).map_err(e)
}

#[tauri::command]
pub fn skills_reset(st: State<'_, App>, id: String) -> R<Vec<BreakdownSkill>> {
    acp_gateway::reset_skill(&st.core.paths.data, &id).map_err(e)
}

#[tauri::command]
pub fn skills_get_reports(
    handle: AppHandle,
    st: State<'_, App>,
    id: Option<i64>,
    asset_id: Option<i64>,
) -> R<Vec<SkillReport>> {
    let aid = resolve_asset_id(id, asset_id)?;
    let list = acp_gateway::get_reports(&st.core.paths.data, aid);
    for r in &list {
        allow_report_media(&handle, &st.core, r);
    }
    Ok(list)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn skills_run(
    handle: AppHandle,
    st: State<'_, App>,
    id: Option<i64>,
    asset_id: Option<i64>,
    skill_id: String,
    start_s: Option<f64>,
    end_s: Option<f64>,
    start: Option<f64>,
    end: Option<f64>,
) -> R<SkillReport> {
    let aid = resolve_asset_id(id, asset_id)?;
    let s0 = start_s.or(start);
    let e0 = end_s.or(end);
    let core = st.core.clone();
    let (asset, _) = asset_path(&core, aid)?;

    let skill_name = acp_gateway::list_skills(&core.paths.data)
        .into_iter()
        .find(|s| s.id == skill_id)
        .map(|s| s.name)
        .unwrap_or_else(|| "深度拉片".into());
    let task_title = format!("{skill_name} · {}", asset.title);

    let c2 = core.clone();
    let sid = skill_id.trim().to_string();
    let val = core
        .run_task("ai_skill", task_title, Some(aid), |rep| async move {
            let report = acp_gateway::run_skill(&c2, aid, &sid, s0, e0, |p, note| {
                rep.progress(p, note, None);
            })
            .await?;
            Ok(serde_json::to_value(report)?)
        })
        .await
        .map_err(e)?;

    let report: SkillReport = serde_json::from_value(val).map_err(e)?;
    allow_report_media(&handle, &core, &report);
    Ok(report)
}

#[tauri::command]
pub fn skills_update_report(
    st: State<'_, App>,
    asset_id: Option<i64>,
    id: Option<i64>,
    report_id: String,
    markdown: String,
) -> R<SkillReport> {
    let aid = resolve_asset_id(id, asset_id)?;
    acp_gateway::update_report_markdown(&st.core.paths.data, aid, &report_id, markdown).map_err(e)
}

#[tauri::command]
pub fn skills_delete_report(
    st: State<'_, App>,
    asset_id: Option<i64>,
    id: Option<i64>,
    report_id: String,
) -> R<Vec<SkillReport>> {
    let aid = resolve_asset_id(id, asset_id)?;
    acp_gateway::delete_report(&st.core.paths.data, aid, &report_id).map_err(e)
}

#[tauri::command]
pub async fn skills_export_md(
    st: State<'_, App>,
    asset_id: Option<i64>,
    id: Option<i64>,
    report_id: String,
) -> R<Value> {
    let aid = resolve_asset_id(id, asset_id)?;
    let path = acp_gateway::export_report_markdown(&st.core, aid, &report_id)
        .await
        .map_err(e)?;
    Ok(json!({ "path": path }))
}
