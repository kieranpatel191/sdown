//! 目录约定和用户设置。
//!
//! 设置存成 `<data_dir>/settings.json`，桌面端和 `captae` 命令行共用同一份，
//! 所以在界面里关掉「允许 AI 助手使用」，MCP 进程下一次调用就会被拒绝。

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Paths {
    /// SQLite、设置、control.json、日志
    pub data: PathBuf,
    /// 下载中的临时文件（M3U8 分片等）
    pub work: PathBuf,
    /// 影片 › Captae
    pub movies: PathBuf,
    /// 音乐 › Captae
    pub music: PathBuf,
    /// 图片 › Captae
    pub pictures: PathBuf,
    /// 缩略图缓存
    pub thumbs: PathBuf,
    /// Share to Agent 打包目录
    pub shares: PathBuf,
}

impl Paths {
    /// 数据目录：
    /// - macOS：`~/Library/Application Support/app.Captae.Captae`
    /// - Windows：`%LOCALAPPDATA%\Captae\data`。不放 %APPDATA%（漫游目录）：素材库、缩略图、自动更新的引擎（每个约 100 MB）、
    ///   语音识别模型（几百 MB 到几 GB）不该跟着漫游配置文件在域里的电脑之间同步；也不用 directories 默认的「组织\应用」两层
    /// - Linux：`$XDG_DATA_HOME/captae`（默认 `~/.local/share/captae`）
    ///
    /// 保存位置：系统的「视频」「音乐」「图片」文件夹下的 Captae（Linux 没设 XDG 用户目录时退回 ~/Videos 这些）
    pub fn default_for_user() -> Result<Self> {
        let none = || anyhow::anyhow!(crate::tr!("找不到用户目录"));
        let data = if cfg!(windows) {
            directories::ProjectDirs::from_path(PathBuf::from("sdown")).ok_or_else(none)?.data_local_dir().to_path_buf()
        } else {
            directories::ProjectDirs::from("app", "sdown", "sdown").ok_or_else(none)?.data_dir().to_path_buf()
        };
        let ud = directories::UserDirs::new().ok_or_else(none)?;
        let home = ud.home_dir().to_path_buf();
        let videos = if cfg!(target_os = "macos") { "Movies" } else { "Videos" };
        let movies = ud.video_dir().map(Path::to_path_buf).unwrap_or_else(|| home.join(videos));
        let music = ud.audio_dir().map(Path::to_path_buf).unwrap_or_else(|| home.join("Music"));
        let pics = ud.picture_dir().map(Path::to_path_buf).unwrap_or_else(|| home.join("Pictures"));
        Ok(Self::under(data, movies.join("sdown"), music.join("sdown"), pics.join("sdown")))
    }

    /// 测试和便携模式：全部放在一个目录下面。
    pub fn portable(root: &Path) -> Self {
        Self::under(root.join("data"), root.join("Movies"), root.join("Music"), root.join("Pictures"))
    }

    fn under(data: PathBuf, movies: PathBuf, music: PathBuf, pictures: PathBuf) -> Self {
        Paths {
            work: data.join("work"),
            thumbs: data.join("thumbs"),
            shares: data.join("shares"),
            data,
            movies,
            music,
            pictures,
        }
    }

    pub fn ensure(&self) -> Result<()> {
        for d in [&self.data, &self.work, &self.movies, &self.music, &self.pictures, &self.thumbs, &self.shares] {
            std::fs::create_dir_all(d)?;
        }
        Ok(())
    }

    pub fn db(&self) -> PathBuf {
        self.data.join("library.sqlite")
    }
    pub fn settings(&self) -> PathBuf {
        self.data.join("settings.json")
    }
    pub fn presets(&self) -> PathBuf {
        self.data.join("presets.json")
    }
    /// 桌面端运行时写入 {port, token, pid}，命令行和 MCP 进程靠它找到桌面端。
    pub fn control(&self) -> PathBuf {
        self.data.join("control.json")
    }
    /// 自动更新下载的引擎：`<data>/engines/yt-dlp/<版本>/`
    pub fn engines(&self) -> PathBuf {
        self.data.join("engines")
    }
    /// 在 Captae 里登录过 / 验证过的网站（只有网站和时间，没有 cookie），见 `login::Logins`
    pub fn logins(&self) -> PathBuf {
        self.data.join("logins.json")
    }

    pub fn dir_for_kind(&self, kind: &str) -> &Path {
        match kind {
            "audio" => &self.music,
            "image" => &self.pictures,
            _ => &self.movies,
        }
    }

    /// "~/Movies/Captae/x.mp4" → "影片 › Captae"，界面上的人话路径。
    /// 跟着界面语言，文件夹名照系统在那种语言里的叫法（macOS 英文 Movies › Captae，docs/I18N.md 8.2）；
    /// Windows、Linux 的视频文件夹叫「视频」（英文 Videos），音乐、图片和 macOS 一样
    pub fn human_dir(&self, p: &Path) -> String {
        let movies = if cfg!(target_os = "macos") { crate::tr!("影片 › sdown") } else { crate::tr!("视频 › sdown") };
        let pairs = [(&self.movies, movies), (&self.music, crate::tr!("音乐 › sdown")), (&self.pictures, crate::tr!("图片 › sdown"))];
        for (d, label) in pairs {
            if p.starts_with(d) {
                return label;
            }
        }
        p.parent().map(|d| d.display().to_string()).unwrap_or_default()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    /// 同时下载几个
    pub concurrency: u32,
    /// aria2 每个文件的线程数
    pub threads: u32,
    /// 剪贴板监听
    pub clipboard: bool,
    /// 允许 AI 助手使用 Captae（MCP 总开关）
    pub mcp_on: bool,
    /// 高级模式：agent 可以直接传 ffmpeg / yt-dlp / aria2 参数
    pub adv: bool,
    /// 单独关掉的工具
    pub tools_off: Vec<String>,
    /// M3U8 没选清晰度时几秒后自动用最高
    pub pick_seconds: u32,
    /// faster-whisper 模型
    pub whisper_model: String,
    /// 字幕翻译用的 OpenAI 兼容接口（本地 Ollama 或远程），为空就不提供翻译
    pub llm_base_url: String,
    pub llm_model: String,
    pub llm_api_key: String,
    /// 自定义工具路径，为空时依次找：随包 sidecar → PATH
    pub ytdlp_path: String,
    pub ffmpeg_path: String,
    pub aria2_path: String,
    pub python_path: String,
    /// 下载完成后是否自动用 aria2 加速 yt-dlp 的直链分段
    pub ytdlp_use_aria2: bool,
    /// 自定义保存位置；为空时按类型存到 影片 / 音乐 / 图片 › Captae
    pub save_dir: String,
    /// 上手引导里选的浏览器（chrome / edge / brave / arc），决定打开哪个扩展页
    pub browser: String,
    /// 自定义 JS 运行时（deno / node / bun 的路径），yt-dlp 解 YouTube 的验证要用；
    /// 为空时依次用：安装包自带的 deno → PATH 和 Homebrew 里的 deno、node、bun
    pub js_runtime_path: String,
    /// 每天自动检查一次下载引擎（yt-dlp）有没有新版
    pub auto_update: bool,
    /// 代理：system 跟随系统 / none 不用代理 / manual 手动指定
    pub proxy_mode: String,
    /// 手动代理地址，如 http://127.0.0.1:7890、socks5://127.0.0.1:1080（proxy_mode 为 manual 时用）
    pub proxy_url: String,
    /// 也读取浏览器里的登录状态（yt-dlp `--cookies-from-browser`）：空 = 不读（默认）；
    /// chrome / safari / edge / brave / firefox / vivaldi / opera / chromium。YouTube 照样只在需要时才带
    pub cookies_from_browser: String,
    /// 界面语言：空 = 跟随系统（系统的首选语言都不支持时用英文）；zh-CN / en / zh-TW / ja / ko / es / fr / de。见 i18n.rs
    pub language: String,
    /// 全局限速（KB/s），0 表示不限速
    pub speed_limit_kbps: u32,
    /// 下载视频时默认内嵌软字幕（yt-dlp --embed-subs / BBDown 弹幕）
    pub embed_subs: bool,
    /// 下载视频时默认嵌入章节信息（yt-dlp --embed-chapters）
    pub embed_chapters: bool,
    /// SponsorBlock 跳过片头/广告片段："" 关闭 / "mark" 标记章节 / "remove" 自动裁切
    pub sponsorblock: String,
    /// 录制直播时从开播起点开始（yt-dlp --live-from-start）
    pub live_from_start: bool,
    /// 优先使用 N_m3u8DL-RE 处理 DASH (.mpd) 与复杂流媒体（已安装时自动生效）
    pub use_re: bool,
    /// 哔哩哔哩优先使用 BBDown 高规格引擎（8K/HDR/杜比/弹幕；已安装时自动生效）
    pub use_bbdown: bool,
    /// 图集/插画/相册站点优先使用 gallery-dl（400+ 站点；已安装时自动生效）
    pub use_gallery_dl: bool,
    /// YouTube PO Token 服务地址（bgutil-ytdlp-pot-provider，例如 http://127.0.0.1:4416）
    pub pot_server_url: String,
    /// 极客自定义 yt-dlp 附加参数（按空格/引号拆词透传）
    pub extra_ytdlp_args: String,
    /// 下载完成后自动执行的本机 Shell 钩子命令（环境变量：SDOWN_FILE / SDOWN_TITLE / SDOWN_URL / SDOWN_ASSET_ID）
    pub post_hook_cmd: String,
    /// AI 服务提供方代号（custom / openai / deepseek / dashscope / siliconflow / openrouter / gemini / ollama …）
    #[serde(default = "default_llm_provider")]
    pub llm_provider: String,
    /// 当前模型是否支持视觉（图片关键帧输入，CFLIM 拉片必选）
    #[serde(default)]
    pub llm_vision: bool,
    /// 是否启用深度思考模式（Qwen3 / DeepSeek 等模型的 enable_thinking）
    #[serde(default)]
    pub llm_thinking: bool,
    /// 剪贴板识别到媒体链接时是否免确认自动加入下载队列
    #[serde(default)]
    pub clip_auto_add: bool,
    /// 剪贴板自动入队时默认套用的预设名字（空 = 不套用预设）
    #[serde(default)]
    pub clip_default_preset: String,
    /// 后台空闲时自动为无字幕的音视频素材提取字幕建立台词索引
    #[serde(default = "default_true")]
    pub idle_auto_index: bool,
    /// macOS 点击关闭按钮时最小化到菜单栏托盘而非彻底退出
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    /// 下载完成后自动执行的快捷动作
    #[serde(default)]
    pub post_download_action: String,
    /// 下载/入库后自动字幕策略：bilingual（自动中英双语，默认）/ orig（仅原声）/ off（关闭）
    #[serde(default = "default_sub_auto_mode")]
    pub subtitle_auto_mode: String,
    /// 播放器默认字幕显示模式：zh-en（中上英下）/ en-zh / zh / en / orig / off
    #[serde(default = "default_sub_display_mode")]
    pub subtitle_display_mode: String,
    /// 字幕翻译引擎来源：auto（优先已下载的本机离线小模型，否则跟随 AI 引擎）/ local（本机离线小模型）/ ai（跟随云端 API 或 ACP）
    #[serde(default = "default_sub_translate_engine")]
    pub subtitle_translate_engine: String,
    /// 内置离线翻译模型代号：hunyuan-mt-7b（默认）/ translategemma-4b / hy-mt-1.8b
    #[serde(default = "default_local_llm_model")]
    pub local_llm_model: String,
    /// 字幕识别/翻译就绪后，是否自动无损封装多轨软字幕进原 MP4/MKV（-c copy 零画质损失，默认关）
    #[serde(default)]
    pub subtitle_auto_embed_mp4: bool,
    /// 自动检查并后台下载 sdown 客户端更新（连接 sdown.sopc.club/updater/latest.json，minisign 验签，默认开）
    #[serde(default = "default_true")]
    pub app_auto_update: bool,
    /// 新下载入库的素材是否自动归入已有 AI 分类（默认开）
    #[serde(default = "default_true")]
    pub ai_auto_categorize: bool,
    /// AI 归类时对简介较少的素材是否附上封面（支持多模态视觉模型时，默认开）
    #[serde(default = "default_true")]
    pub ai_send_covers: bool,
}

fn default_llm_provider() -> String {
    "custom".into()
}

fn default_true() -> bool {
    true
}

fn default_sub_auto_mode() -> String {
    "bilingual".into()
}

fn default_sub_display_mode() -> String {
    "zh-en".into()
}

fn default_sub_translate_engine() -> String {
    "auto".into()
}

fn default_local_llm_model() -> String {
    "hunyuan-mt-7b".into()
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            concurrency: 3,
            threads: 16,
            clipboard: true,
            mcp_on: true,
            adv: false,
            tools_off: vec![],
            pick_seconds: 6,
            whisper_model: "small".into(),
            llm_base_url: String::new(),
            llm_model: String::new(),
            llm_api_key: String::new(),
            ytdlp_path: String::new(),
            ffmpeg_path: String::new(),
            aria2_path: String::new(),
            python_path: String::new(),
            ytdlp_use_aria2: false,
            save_dir: String::new(),
            browser: "chrome".into(),
            js_runtime_path: String::new(),
            auto_update: true,
            proxy_mode: "system".into(),
            proxy_url: String::new(),
            cookies_from_browser: String::new(),
            language: String::new(),
            speed_limit_kbps: 0,
            embed_subs: false,
            embed_chapters: true,
            sponsorblock: String::new(),
            live_from_start: false,
            use_re: true,
            use_bbdown: true,
            use_gallery_dl: true,
            pot_server_url: String::new(),
            extra_ytdlp_args: String::new(),
            post_hook_cmd: String::new(),
            llm_provider: default_llm_provider(),
            llm_vision: false,
            llm_thinking: false,
            clip_auto_add: false,
            clip_default_preset: String::new(),
            idle_auto_index: true,
            close_to_tray: true,
            post_download_action: String::new(),
            subtitle_auto_mode: default_sub_auto_mode(),
            subtitle_display_mode: default_sub_display_mode(),
            subtitle_translate_engine: default_sub_translate_engine(),
            local_llm_model: default_local_llm_model(),
            subtitle_auto_embed_mp4: false,
            app_auto_update: true,
            ai_auto_categorize: true,
            ai_send_covers: true,
        }
    }
}

impl Settings {
    pub fn load(p: &Path) -> Settings {
        std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    pub fn save(&self, p: &Path) -> Result<()> {
        let tmp = p.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(tmp, p)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 「影片 › Captae」这类人话路径跟着界面语言，英文用 macOS 的文件夹名（docs/I18N.md 8.2）
    #[test]
    fn human_dir_follows_language() {
        let p = Paths::portable(Path::new("/nonexistent/captae-test"));
        let f = p.movies.join("a.mp4");
        let mac = cfg!(target_os = "macos");
        assert_eq!(p.human_dir(&f), if mac { "影片 › sdown" } else { "视频 › sdown" });
        crate::i18n::with_lang(crate::i18n::Lang::En, || {
            assert_eq!(p.human_dir(&f), if mac { "Movies › sdown" } else { "Videos › sdown" });
            assert_eq!(p.human_dir(&p.music.join("a.mp3")), "Music › sdown");
            assert_eq!(p.human_dir(&p.pictures.join("a.jpg")), "Pictures › sdown");
        });
        assert_eq!(p.human_dir(Path::new("/nonexistent/x/a.mp4")), "/nonexistent/x");
    }

    /// 默认数据目录（不设 SDOWN_HOME / CAPTAE_HOME 时）
    #[test]
    fn default_data_dir() {
        let Ok(p) = Paths::default_for_user() else { return };
        let d = p.data.to_string_lossy().replace('\\', "/");
        if cfg!(target_os = "macos") {
            assert!(d.ends_with("Library/Application Support/app.sdown.sdown"), "{d}");
        } else if cfg!(windows) {
            assert!(d.ends_with("/sdown/data") && !d.contains("Roaming"), "{d}");
        } else {
            assert!(d.ends_with("/sdown"), "{d}");
        }
        assert!(p.movies.ends_with("sdown"));
    }

    #[test]
    fn legacy_settings_default_new_flags_true() {
        let s: Settings = serde_json::from_str(r#"{"concurrency": 4}"#).unwrap();
        assert_eq!(s.concurrency, 4);
        assert!(s.idle_auto_index);
        assert!(s.close_to_tray);
        assert_eq!(s.post_download_action, "");

        let def = Settings::default();
        assert!(def.idle_auto_index);
        assert!(def.close_to_tray);
        assert_eq!(def.post_download_action, "");

        let v = serde_json::to_value(&def).unwrap();
        assert_eq!(v["idleAutoIndex"], serde_json::json!(true));
        assert_eq!(v["closeToTray"], serde_json::json!(true));
        assert_eq!(v["postDownloadAction"], serde_json::json!(""));
    }
}
