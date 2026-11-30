//! macOS 菜单栏微岛（`TrayIcon`）：
//! - 纯 Rust 生成 44×44 (@2x Retina) 单色模板圆环向下箭头图标（`icon_as_template(true)`，自动适配深浅色菜单栏）
//! - 快捷菜单：打开主窗口、一键粘贴剪贴板链接立即下载、直达四大核心工作台、完全退出 sdown
//! - 1.5s 轻量速率微岛：有活跃下载时实时展示 ` ↓ X.X MB/s`，空闲时自动收起文字只留图标

#[cfg(target_os = "macos")]
use captae_core::{AddRequest, Core, JobState};
#[cfg(target_os = "macos")]
use std::sync::atomic::Ordering;
#[cfg(target_os = "macos")]
use std::time::Duration;
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
#[cfg(target_os = "macos")]
use tauri::tray::TrayIconBuilder;
#[cfg(target_os = "macos")]
use tauri::AppHandle;

/// 点到线段的欧氏距离，用于绘制抗锯齿圆角笔画（Capsule SDF）
fn dist_to_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let vx = bx - ax;
    let vy = by - ay;
    let wx = px - ax;
    let wy = py - ay;
    let len2 = vx * vx + vy * vy;
    let t = if len2 > 1e-6 {
        ((wx * vx + wy * vy) / len2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let dx = px - (ax + t * vx);
    let dy = py - (ay + t * vy);
    (dx * dx + dy * dy).sqrt()
}

/// 生成 44×44 (@2x Retina，对应 22×22 pt) 单色模板 RGBA 图标：圆环内嵌向下箭头
pub fn build_template_icon_rgba() -> Vec<u8> {
    const W: usize = 44;
    const H: usize = 44;
    let mut rgba = vec![0u8; W * H * 4];
    let cx = 21.5f32;
    let cy = 21.5f32;
    let ring_r = 17.0f32;
    let half_stroke = 1.55f32;

    for y in 0..H {
        for x in 0..W {
            let px = x as f32;
            let py = y as f32;

            // 1. 外圆环 SDF
            let r = ((px - cx).powi(2) + (py - cy).powi(2)).sqrt();
            let d_ring = (r - ring_r).abs() - half_stroke;

            // 2. 向下箭头竖杆 + 左右斜翼（圆头圆连接）
            let d_shaft = dist_to_segment(px, py, cx, 12.5, cx, 28.5) - half_stroke;
            let d_left = dist_to_segment(px, py, 15.2, 22.4, cx, 28.8) - half_stroke;
            let d_right = dist_to_segment(px, py, 27.8, 22.4, cx, 28.8) - half_stroke;

            let d = d_ring.min(d_shaft).min(d_left).min(d_right);
            // 1px 平滑抗锯齿边缘
            let coverage = (0.5 - d).clamp(0.0, 1.0);
            let alpha = (coverage * 255.0).round() as u8;

            let idx = (y * W + x) * 4;
            // macOS template icon 使用纯黑 RGB + Alpha 遮罩
            rgba[idx] = 0;
            rgba[idx + 1] = 0;
            rgba[idx + 2] = 0;
            rgba[idx + 3] = alpha;
        }
    }
    rgba
}

#[cfg(target_os = "macos")]
pub fn init(app: &AppHandle, core: Core) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "tray_open", "打开 sdown 主窗口", true, None::<&str>)?;
    let paste_item = MenuItem::with_id(
        app,
        "tray_paste",
        "粘贴剪贴板链接立即下载",
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let quotes_item = MenuItem::with_id(app, "tray_quotes", "台词快切", true, None::<&str>)?;
    let subs_item = MenuItem::with_id(app, "tray_subtitles", "双语字幕与压制", true, None::<&str>)?;
    let studio_item = MenuItem::with_id(app, "tray_studio", "AI 镜头拉片", true, None::<&str>)?;
    let capture_item = MenuItem::with_id(app, "tray_capture", "视频号与嗅探", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "tray_quit", "完全退出 sdown", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &paste_item,
            &sep1,
            &quotes_item,
            &subs_item,
            &studio_item,
            &capture_item,
            &sep2,
            &quit_item,
        ],
    )?;

    let icon = tauri::image::Image::new_owned(build_template_icon_rgba(), 44, 44);
    let core_menu = core.clone();

    let tray = TrayIconBuilder::with_id("sdown-micro-island")
        .icon(icon)
        .icon_as_template(true)
        .tooltip("sdown")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, ev| match ev.id().as_ref() {
            "tray_open" => {
                crate::show_main(app);
            }
            "tray_paste" => {
                let pasted = crate::clip_ask::read_text()
                    .and_then(|t| captae_core::detect::extract_url(&t))
                    .map(|u| captae_core::detect::canonical(&u));
                match pasted {
                    Some(url) => {
                        match core_menu.add(AddRequest {
                            url,
                            origin: Some("tray".into()),
                            ..Default::default()
                        }) {
                            Ok(_) => {
                                crate::show_main(app);
                                crate::go_to(app, "/downloads");
                            }
                            Err(err) => {
                                tracing::warn!("菜单栏粘贴下载失败：{err:#}");
                                crate::show_main(app);
                                crate::go_to(app, "/downloads?paste");
                            }
                        }
                    }
                    None => {
                        crate::show_main(app);
                        crate::go_to(app, "/downloads?paste");
                    }
                }
            }
            "tray_quotes" => {
                crate::show_main(app);
                crate::go_to(app, "/quotes");
            }
            "tray_subtitles" => {
                crate::show_main(app);
                crate::go_to(app, "/subtitles");
            }
            "tray_studio" => {
                crate::show_main(app);
                crate::go_to(app, "/studio");
            }
            "tray_capture" => {
                crate::show_main(app);
                crate::go_to(app, "/capture");
            }
            "tray_quit" => {
                crate::QUITTING.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;

    // 1.5s 轻量速率轮询：仅在标题变化时更新 NSStatusItem，空闲时零主线程刷新开销
    tauri::async_runtime::spawn(async move {
        let mut last_title = String::new();
        loop {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            let total_speed: f64 = core
                .jobs()
                .iter()
                .filter(|j| j.state == JobState::Run && j.speed > 0.05)
                .map(|j| j.speed)
                .sum();
            let next_title = if total_speed > 0.05 {
                format!(" ↓ {:.1} MB/s", total_speed)
            } else {
                String::new()
            };
            if next_title != last_title {
                let _ = tray.set_title(Some(next_title.as_str()));
                last_title = next_title;
            }
        }
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::build_template_icon_rgba;

    #[test]
    fn template_icon_is_44x44_monochrome_alpha() {
        let rgba = build_template_icon_rgba();
        assert_eq!(rgba.len(), 44 * 44 * 4);
        let mut opaque_pixels = 0usize;
        for px in rgba.chunks_exact(4) {
            assert_eq!((px[0], px[1], px[2]), (0, 0, 0));
            if px[3] > 200 {
                opaque_pixels += 1;
            }
        }
        assert!(
            opaque_pixels > 120 && opaque_pixels < 900,
            "unexpected opaque pixel count: {opaque_pixels}"
        );
    }
}
