//! YouTube PO Token 插件管理器（`bgutil-ytdlp-pot-provider`）。
//!
//! 一键将官方 `bgutil-ytdlp-pot-provider.zip` 安装到 `<data>/yt-dlp-plugins/`；
//! `tools.rs` 检测到该目录后自动为每次 `yt-dlp` 调用注入 `--plugin-dirs` 与配置的 PO Token 服务地址。

use crate::config::Paths;
use anyhow::{anyhow, Result};
use std::path::{Path, PathBuf};

const POT_RELEASE_ZIP: &str = "https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/latest/download/bgutil-ytdlp-pot-provider.zip";

pub fn plugin_zip_path(data_dir: &Path) -> PathBuf {
    data_dir.join("yt-dlp-plugins").join("bgutil-ytdlp-pot-provider.zip")
}

pub fn is_installed(data_dir: &Path) -> bool {
    plugin_zip_path(data_dir).is_file()
}

/// 下载并安装官方 `bgutil-ytdlp-pot-provider.zip` 插件到 `<data>/yt-dlp-plugins/`
pub async fn install_plugin(paths: &Paths, http: &reqwest::Client) -> Result<PathBuf> {
    let dir = paths.data.join("yt-dlp-plugins");
    tokio::fs::create_dir_all(&dir).await?;
    let resp = http.get(POT_RELEASE_ZIP).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("下载 bgutil-ytdlp-pot-provider 失败（HTTP {}）", resp.status().as_u16()));
    }
    let bytes = resp.bytes().await?;
    if bytes.len() < 1024 || &bytes[..2] != b"PK" {
        return Err(anyhow!("下载到的插件包格式异常（非有效 zip）"));
    }
    let dst = plugin_zip_path(&paths.data);
    let tmp = dst.with_extension("zip.tmp");
    tokio::fs::write(&tmp, &bytes).await?;
    tokio::fs::rename(&tmp, &dst).await?;
    Ok(dst)
}
