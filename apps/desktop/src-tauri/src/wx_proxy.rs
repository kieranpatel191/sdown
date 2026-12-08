//! 微信视频号本地选择性 HTTPS 捕获代理（内置于 sdown 桌面端）：
//!
//! 设计原则：
//! 1. **按需开启，绝不常驻干扰网络**：只有用户在界面点「开启视频号捕获」才监听本地端口（默认 `127.0.0.1:18888`）。
//! 2. **仅对视频号域名做选择性 TLS 拦截**：只拦截 `channels.weixin.qq.com` 与 `res.wx.qq.com`；
//!    其余所有 HTTPS 流量（网银、浏览器、iCloud 等）走原始 TCP 隧道透传，绝不解密、不触碰。
//! 3. **安全管理 macOS 系统代理**：通过 `scutil` 识别真实主网络服务，开启前备份用户原有代理（如 Clash/Surge）并在停用或程序退出时无条件还原。
//! 4. **零 CORS / 零混合内容**：注入脚本直接 `POST https://channels.weixin.qq.com/__sdown_report`，在代理层当场截获并推送给前端，实时列出视频标题、作者、清晰度与 `decodeKey`。

use anyhow::{anyhow, Context, Result};
use base64::Engine;
use captae_core::wechat_channels::{self, ChannelsFeed};
use captae_core::AddRequest;
use once_cell::sync::Lazy;
use regex::Regex;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsAcceptor;
use tokio_util::sync::CancellationToken;

const DEFAULT_PORT: u16 = 18888;
const MAX_FEEDS: usize = 100;

static RUNTIME: Lazy<Mutex<ProxyRuntime>> = Lazy::new(|| Mutex::new(ProxyRuntime::default()));

#[derive(Default)]
struct ProxyRuntime {
    running: bool,
    port: u16,
    /// "wechat"（安全默认，仅视频号）或 "universal"（小程序·音乐·桌面音视频客户端）
    mode: String,
    system_proxy_set: bool,
    service: Option<String>,
    prev_proxy: Option<PrevProxy>,
    upstream_proxy: Option<String>,
    cancel: Option<CancellationToken>,
    feeds: Arc<Mutex<Vec<ChannelsFeed>>>,
    ca_dir: Option<PathBuf>,
}

#[derive(Debug, Clone)]
struct PrevProxy {
    service: String,
    web_enabled: bool,
    web_host: String,
    web_port: String,
    secure_enabled: bool,
    secure_host: String,
    secure_port: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStatus {
    pub running: bool,
    pub port: u16,
    pub mode: String,
    pub system_proxy: bool,
    pub service: String,
    pub cert_path: String,
    pub cert_trusted: bool,
    pub trust_cmd: String,
    pub feeds_count: usize,
    pub upstream_proxy: Option<String>,
}

// ------------------------------------------------------------------ Root CA 与动态子证书

struct CaAuthority {
    ca_cert_der: Vec<u8>,
    issuer: rcgen::Issuer<'static, rcgen::KeyPair>,
    leaf_cache: Mutex<HashMap<String, Arc<rustls::ServerConfig>>>,
}

fn ca_params() -> rcgen::CertificateParams {
    let mut params = rcgen::CertificateParams::default();
    params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    params.key_usages = vec![
        rcgen::KeyUsagePurpose::KeyCertSign,
        rcgen::KeyUsagePurpose::CrlSign,
        rcgen::KeyUsagePurpose::DigitalSignature,
    ];
    let mut dn = rcgen::DistinguishedName::new();
    dn.push(rcgen::DnType::CommonName, "sdown Local Capture CA");
    dn.push(rcgen::DnType::OrganizationName, "sdown");
    params.distinguished_name = dn;
    params
}

fn der_to_pem(label: &str, der: &[u8]) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let mut out = format!("-----BEGIN {label}-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or(""));
        out.push('\n');
    }
    out.push_str(&format!("-----END {label}-----\n"));
    out
}

pub fn cert_paths(data_dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let dir = data_dir.join("certs");
    (dir.join("sdown-ca.crt"), dir.join("sdown-ca-cert.der"), dir.join("sdown-ca-key.der"))
}

fn ensure_ca_files(data_dir: &Path) -> Result<(Vec<u8>, Vec<u8>, PathBuf)> {
    let (pem_path, cert_path, key_path) = cert_paths(data_dir);
    if let (Ok(cert), Ok(key)) = (std::fs::read(&cert_path), std::fs::read(&key_path)) {
        if !cert.is_empty() && !key.is_empty() {
            if !pem_path.exists() {
                let _ = std::fs::write(&pem_path, der_to_pem("CERTIFICATE", &cert));
            }
            return Ok((cert, key, pem_path));
        }
    }
    if let Some(parent) = cert_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let key_pair = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).context("生成 CA 密钥失败")?;
    let params = ca_params();
    let cert = params.self_signed(&key_pair).context("签发自签名根证书失败")?;
    let cert_der = cert.der().to_vec();
    let key_der = key_pair.serialize_der();
    std::fs::write(&key_path, &key_der)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::write(&cert_path, &cert_der)?;
    std::fs::write(&pem_path, der_to_pem("CERTIFICATE", &cert_der))?;
    Ok((cert_der, key_der, pem_path))
}

impl CaAuthority {
    fn load_or_create(data_dir: &Path) -> Result<Self> {
        let (ca_cert_der, key_der, _) = ensure_ca_files(data_dir)?;
        let key_pair = rcgen::KeyPair::try_from(key_der.as_slice()).context("读取 CA 私钥失败")?;
        let issuer = rcgen::Issuer::new(ca_params(), key_pair);
        Ok(Self {
            ca_cert_der,
            issuer,
            leaf_cache: Mutex::new(HashMap::new()),
        })
    }

    fn server_config_for(&self, host: &str) -> Result<Arc<rustls::ServerConfig>> {
        if let Some(cfg) = self.leaf_cache.lock().unwrap().get(host).cloned() {
            return Ok(cfg);
        }
        let mut params = rcgen::CertificateParams::new(vec![host.to_string()]).context("构建站点证书参数失败")?;
        let mut dn = rcgen::DistinguishedName::new();
        dn.push(rcgen::DnType::CommonName, host);
        params.distinguished_name = dn;
        params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
        let leaf_key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
        let leaf_cert = params.signed_by(&leaf_key, &self.issuer)?;
        let chain = vec![
            CertificateDer::from(leaf_cert.der().to_vec()),
            CertificateDer::from(self.ca_cert_der.clone()),
        ];
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der()));
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(chain, key)?;
        cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
        let arc = Arc::new(cfg);
        self.leaf_cache.lock().unwrap().insert(host.to_string(), arc.clone());
        Ok(arc)
    }
}

fn is_ca_trusted(cert_path: &Path) -> bool {
    if !cert_path.exists() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("security")
            .args(["verify-cert", "-c"])
            .arg(cert_path)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("certutil")
            .args(["-user", "-verifystore", "Root", "sdown Local Capture CA"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        false
    }
}

// ------------------------------------------------------------------ macOS 系统代理安全切换与还原

#[cfg(target_os = "macos")]
fn scutil_field(key: &str, field: &str) -> Option<String> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("scutil")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = writeln!(stdin, "show {key}");
    }
    let out = child.wait_with_output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim() == field {
                let val = v.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn primary_network_service() -> String {
    for global in ["State:/Network/Global/IPv4", "State:/Network/Global/IPv6"] {
        if let Some(uuid) = scutil_field(global, "PrimaryService") {
            if let Some(name) = scutil_field(&format!("Setup:/Network/Service/{uuid}"), "UserDefinedName") {
                return name;
            }
        }
    }
    "Wi-Fi".to_string()
}

#[cfg(windows)]
fn primary_network_service() -> String {
    "Windows 系统代理 (WinINet)".to_string()
}

#[cfg(not(any(target_os = "macos", windows)))]
fn primary_network_service() -> String {
    "Default".to_string()
}

#[cfg(target_os = "macos")]
fn read_mac_proxy(service: &str, secure: bool) -> (bool, String, String) {
    let flag = if secure { "-getsecurewebproxy" } else { "-getwebproxy" };
    let Ok(out) = std::process::Command::new("networksetup").args([flag, service]).output() else {
        return (false, String::new(), String::new());
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let (mut en, mut host, mut port) = (false, String::new(), String::new());
    for line in text.lines() {
        if let Some((k, v)) = line.split_once(':') {
            match k.trim().to_ascii_lowercase().as_str() {
                "enabled" => en = v.trim().eq_ignore_ascii_case("yes"),
                "server" => host = v.trim().to_string(),
                "port" => port = v.trim().to_string(),
                _ => {}
            }
        }
    }
    (en, host, port)
}

#[cfg(target_os = "macos")]
fn snapshot_proxy(service: &str) -> PrevProxy {
    let (we, wh, wp) = read_mac_proxy(service, false);
    let (se, sh, sp) = read_mac_proxy(service, true);
    PrevProxy {
        service: service.to_string(),
        web_enabled: we,
        web_host: wh,
        web_port: wp,
        secure_enabled: se,
        secure_host: sh,
        secure_port: sp,
    }
}

#[cfg(target_os = "macos")]
fn apply_system_proxy(service: &str, port: u16) -> Result<()> {
    let port_s = port.to_string();
    let s1 = std::process::Command::new("networksetup")
        .args(["-setwebproxy", service, "127.0.0.1", &port_s])
        .status()?;
    let s2 = std::process::Command::new("networksetup")
        .args(["-setsecurewebproxy", service, "127.0.0.1", &port_s])
        .status()?;
    if !s1.success() || !s2.success() {
        return Err(anyhow!("调用 networksetup 配置 macOS 系统代理失败（服务：{service}）"));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn restore_system_proxy(prev: &PrevProxy) {
    let svc = &prev.service;
    if prev.web_enabled && !prev.web_host.is_empty() && !prev.web_port.is_empty() && prev.web_host != "127.0.0.1" {
        let _ = std::process::Command::new("networksetup")
            .args(["-setwebproxy", svc, &prev.web_host, &prev.web_port])
            .status();
    } else if prev.web_enabled && !prev.web_host.is_empty() && !prev.web_port.is_empty() && prev.web_port != DEFAULT_PORT.to_string() {
        let _ = std::process::Command::new("networksetup")
            .args(["-setwebproxy", svc, &prev.web_host, &prev.web_port])
            .status();
    } else {
        let _ = std::process::Command::new("networksetup")
            .args(["-setwebproxystate", svc, "off"])
            .status();
    }
    if prev.secure_enabled && !prev.secure_host.is_empty() && !prev.secure_port.is_empty() && prev.secure_port != DEFAULT_PORT.to_string() {
        let _ = std::process::Command::new("networksetup")
            .args(["-setsecurewebproxy", svc, &prev.secure_host, &prev.secure_port])
            .status();
    } else {
        let _ = std::process::Command::new("networksetup")
            .args(["-setsecurewebproxystate", svc, "off"])
            .status();
    }
}

#[cfg(windows)]
fn notify_wininet_proxy_changed() {
    #[link(name = "wininet")]
    extern "system" {
        fn InternetSetOptionW(
            h_internet: *mut std::ffi::c_void,
            dw_option: u32,
            lp_buffer: *mut std::ffi::c_void,
            dw_buffer_length: u32,
        ) -> i32;
    }
    const INTERNET_OPTION_SETTINGS_CHANGED: u32 = 39;
    const INTERNET_OPTION_REFRESH: u32 = 37;
    unsafe {
        let _ = InternetSetOptionW(std::ptr::null_mut(), INTERNET_OPTION_SETTINGS_CHANGED, std::ptr::null_mut(), 0);
        let _ = InternetSetOptionW(std::ptr::null_mut(), INTERNET_OPTION_REFRESH, std::ptr::null_mut(), 0);
    }
}

#[cfg(windows)]
fn parse_win_proxy_server(raw: &str) -> (String, String) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (String::new(), String::new());
    }
    // 支持 "127.0.0.1:7890" 或 "http=127.0.0.1:7890;https=127.0.0.1:7890"
    let pick = if trimmed.contains('=') {
        trimmed
            .split(';')
            .find_map(|p| {
                let (k, v) = p.split_once('=')?;
                (k.eq_ignore_ascii_case("https") || k.eq_ignore_ascii_case("http")).then_some(v.trim())
            })
            .unwrap_or("")
    } else {
        trimmed
    };
    let clean = pick
        .trim_start_matches("http://")
        .trim_start_matches("https://");
    match clean.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.to_string()),
        None => (String::new(), String::new()),
    }
}

#[cfg(windows)]
fn snapshot_proxy(service: &str) -> PrevProxy {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(key) = hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings") else {
        return PrevProxy {
            service: service.to_string(),
            web_enabled: false,
            web_host: String::new(),
            web_port: String::new(),
            secure_enabled: false,
            secure_host: String::new(),
            secure_port: String::new(),
        };
    };
    let enabled: u32 = key.get_value("ProxyEnable").unwrap_or(0);
    let server: String = key.get_value("ProxyServer").unwrap_or_default();
    let (h, p) = parse_win_proxy_server(&server);
    PrevProxy {
        service: server,
        web_enabled: enabled != 0,
        web_host: h.clone(),
        web_port: p.clone(),
        secure_enabled: enabled != 0,
        secure_host: h,
        secure_port: p,
    }
}

#[cfg(windows)]
fn apply_system_proxy(_service: &str, port: u16) -> Result<()> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .context("打开 Windows Internet Settings 注册表项失败")?;
    key.set_value("ProxyEnable", &1u32)?;
    key.set_value("ProxyServer", &format!("127.0.0.1:{port}"))?;
    let override_val: String = key.get_value("ProxyOverride").unwrap_or_default();
    if override_val.trim().is_empty() {
        let _ = key.set_value("ProxyOverride", &"localhost;127.*;10.*;172.16.*;192.168.*;<local>");
    }
    notify_wininet_proxy_changed();
    Ok(())
}

#[cfg(windows)]
fn restore_system_proxy(prev: &PrevProxy) {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok((key, _)) = hkcu.create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings") else {
        return;
    };
    let raw_prev = prev.service.trim();
    if prev.web_enabled && !raw_prev.is_empty() && !raw_prev.starts_with(&format!("127.0.0.1:{DEFAULT_PORT}")) {
        let _ = key.set_value("ProxyEnable", &1u32);
        let _ = key.set_value("ProxyServer", &raw_prev);
    } else {
        let _ = key.set_value("ProxyEnable", &0u32);
    }
    notify_wininet_proxy_changed();
}

#[cfg(not(any(target_os = "macos", windows)))]
fn snapshot_proxy(service: &str) -> PrevProxy {
    PrevProxy {
        service: service.to_string(),
        web_enabled: false,
        web_host: String::new(),
        web_port: String::new(),
        secure_enabled: false,
        secure_host: String::new(),
        secure_port: String::new(),
    }
}
#[cfg(not(any(target_os = "macos", windows)))]
fn apply_system_proxy(_service: &str, _port: u16) -> Result<()> {
    Ok(())
}
#[cfg(not(any(target_os = "macos", windows)))]
fn restore_system_proxy(_prev: &PrevProxy) {}

// ------------------------------------------------------------------ 注入脚本与选择性 MITM

fn should_mitm(host: &str, universal: bool) -> bool {
    let h = host.to_ascii_lowercase();
    if h == "channels.weixin.qq.com" || h == "res.wx.qq.com" {
        return true;
    }
    if !universal {
        return false;
    }
    // 全能桌面嗅探模式：仅针对知名国内音视频客户端/小程序/流媒体 CDN 域名，绝不触碰银行/系统/苹果/账号认证流量
    const UNIVERSAL_SUFFIXES: &[&str] = &[
        "servicewechat.com",
        "mpvideo.qpic.cn",
        "finder.video.qq.com",
        "qqmusic.qq.com",
        "stream.qqmusic.qq.com",
        "music.126.net",
        "kugou.com",
        "kuwo.cn",
        "douyinvod.com",
        "kwaicdn.com",
        "kwimgs.com",
        "xhscdn.com",
        "bilivideo.com",
        "bilivideo.cn",
    ];
    UNIVERSAL_SUFFIXES.iter().any(|s| h == *s || h.ends_with(&format!(".{s}")))
}

/// 注入到 `channels.weixin.qq.com` 页面里的轻量化捕获脚本：
/// 拦截页面 fetch/XHR 与官方 API 钩子，提取 `objectDesc.media`（url + urlToken + decodeKey + spec），
/// 通过同源 `POST https://channels.weixin.qq.com/__sdown_report` 发回代理层。
const WX_INJECT_HTML_SCRIPT: &str = r#"<script data-sdown="wx-capture">
(function(){
  if (window.__sdownWxHooked) return;
  window.__sdownWxHooked = true;
  const seen = new Set();
  const postFeed = (obj) => {
    try {
      if (!obj || typeof obj !== 'object') return;
      const desc = obj.objectDesc || obj.object_desc;
      const media = desc && Array.isArray(desc.media) ? desc.media[0] : null;
      if (!media || !media.url) return;
      const key = String(obj.id || obj.objectId || media.url);
      if (seen.has(key)) return;
      seen.add(key);
      const payload = {
        id: String(obj.id || obj.objectId || obj.exportId || Date.now()),
        title: (desc.description || '').split('\n')[0].trim().slice(0, 80) || '微信视频号视频',
        author: (obj.contact && obj.contact.nickname) || obj.nickname || '',
        cover: media.coverUrl || media.thumbUrl || media.fullThumbUrl || '',
        url: media.url,
        urlToken: media.urlToken || media.url_token || '',
        decodeKey: media.decodeKey != null ? String(media.decodeKey) : (media.decode_key != null ? String(media.decode_key) : ''),
        size: media.fileSize || 0,
        durationMs: media.videoPlayLenMs || ((media.videoPlayLen || 0) * 1000),
        spec: Array.isArray(media.spec) ? media.spec : []
      };
      fetch('https://channels.weixin.qq.com/__sdown_report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(() => {});
    } catch (_) {}
  };
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if (node.objectDesc && Array.isArray(node.objectDesc.media)) {
      postFeed(node);
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < Math.min(node.length, 30); i++) walk(node[i], depth + 1);
      return;
    }
    for (const k of ['data', 'object', 'objects', 'feed', 'feeds', 'list', 'items']) {
      if (node[k]) walk(node[k], depth + 1);
    }
  };
  window.__sdownReport = (data) => walk(data, 0);
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function(...args) {
      const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
      return origFetch.apply(this, args).then((res) => {
        try {
          if (url && !url.includes('__sdown_report')) {
            const ct = (res.headers && res.headers.get('content-type')) || '';
            if (ct.includes('json') || url.includes('finder')) {
              res.clone().json().then((j) => walk(j, 0)).catch(() => {});
            }
          }
        } catch (_) {}
        return res;
      });
    };
  }
  const X = XMLHttpRequest.prototype, open = X.open, send = X.send;
  X.open = function(m, u, ...rest) { this.__sdownU = String(u || ''); return open.call(this, m, u, ...rest); };
  X.send = function(...args) {
    try {
      if (this.__sdownU && !this.__sdownU.includes('__sdown_report')) {
        this.addEventListener('load', () => {
          try {
            if (this.responseType === '' || this.responseType === 'text') {
              const t = this.responseText;
              if (t && t.includes('decodeKey')) walk(JSON.parse(t), 0);
            } else if (this.response && typeof this.response === 'object') {
              walk(this.response, 0);
            }
          } catch (_) {}
        });
      }
    } catch (_) {}
    return send.apply(this, args);
  };
})();
</script>"#;

static RE_FEED_DETAIL: Lazy<Regex> = Lazy::new(|| Regex::new(r"async finderGetCommentDetail\((\w+)\)\{(.*?)\}async").unwrap());
static RE_PC_FLOW: Lazy<Regex> = Lazy::new(|| Regex::new(r"async finderPcFlow\((\w+)\)\{(.*?)\}async").unwrap());
static RE_RECOMMEND: Lazy<Regex> = Lazy::new(|| Regex::new(r"async finderGetRecommend\((\w+)\)\{(.*?)\}async").unwrap());
static RE_USER_PAGE: Lazy<Regex> = Lazy::new(|| Regex::new(r"async finderUserPage\((\w+)\)\{(.*?)\}async").unwrap());

fn rewrite_wx_js(path: &str, js: &str) -> String {
    if !(path.contains("virtual_svg-icons-register.publish") || path.contains("connect.publish") || path.contains("applyMic.publish")) {
        return js.to_string();
    }
    let mut out = js.to_string();
    for (re, name) in [
        (&*RE_FEED_DETAIL, "finderGetCommentDetail"),
        (&*RE_PC_FLOW, "finderPcFlow"),
        (&*RE_RECOMMEND, "finderGetRecommend"),
        (&*RE_USER_PAGE, "finderUserPage"),
    ] {
        let rep = format!(
            "async {name}($1){{const __r=await(async()=>{{$2}})();try{{window.__sdownReport&&window.__sdownReport(__r);}}catch(_){{}}return __r;}}async"
        );
        out = re.replace_all(&out, rep.as_str()).into_owned();
    }
    out
}

struct ProxyCtx {
    ca: Arc<CaAuthority>,
    client: reqwest::Client,
    upstream_host_port: Option<String>,
    universal: bool,
    feeds: Arc<Mutex<Vec<ChannelsFeed>>>,
    app: AppHandle,
}

fn push_feed(ctx: &ProxyCtx, feed: ChannelsFeed) {
    let mut list = ctx.feeds.lock().unwrap();
    if let Some(pos) = list.iter().position(|f| f.id == feed.id) {
        list.remove(pos);
    }
    list.insert(0, feed.clone());
    if list.len() > MAX_FEEDS {
        list.truncate(MAX_FEEDS);
    }
    drop(list);
    let _ = ctx.app.emit("wx-feed", &feed);
    tracing::info!("微信视频号捕获：{}（作者：{}，key：{}）", feed.title, feed.author, feed.decode_key.as_deref().unwrap_or("无"));
}

async fn handle_client(mut stream: TcpStream, ctx: Arc<ProxyCtx>) {
    let mut reader = BufReader::new(&mut stream);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 3 {
        return;
    }
    let (method, target, version) = (parts[0].to_string(), parts[1].to_string(), parts[2].to_string());
    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    drop(reader);

    if method.eq_ignore_ascii_case("CONNECT") {
        let (host, port) = target
            .rsplit_once(':')
            .map(|(h, p)| (h.to_string(), p.parse::<u16>().unwrap_or(443)))
            .unwrap_or((target.clone(), 443));

        if should_mitm(&host, ctx.universal) {
            if stream.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await.is_err() {
                return;
            }
            let Ok(server_cfg) = ctx.ca.server_config_for(&host) else { return };
            let acceptor = TlsAcceptor::from(server_cfg);
            let Ok(Ok(tls)) = tokio::time::timeout(Duration::from_secs(10), acceptor.accept(stream)).await else {
                return;
            };
            serve_mitm_https(tls, host, port, ctx).await;
        } else {
            // 非视频号域名：纯 TCP 透传，绝不解密！
            let Ok(mut upstream) = connect_upstream(&host, port, ctx.upstream_host_port.as_deref()).await else {
                let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
                return;
            };
            if stream.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await.is_err() {
                return;
            }
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
        }
        return;
    }

    // 普通明文 HTTP 代理请求转发
    if target.starts_with("http://") || target.starts_with("https://") {
        let _ = forward_http_once(&mut stream, &method, &target, &version, &headers, &[], &ctx).await;
    }
}

async fn connect_upstream(host: &str, port: u16, upstream_proxy: Option<&str>) -> Result<TcpStream> {
    if let Some(proxy_addr) = upstream_proxy {
        let mut s = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(proxy_addr)).await??;
        let req = format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n");
        s.write_all(req.as_bytes()).await?;
        let mut buf = [0u8; 1024];
        let n = tokio::time::timeout(Duration::from_secs(10), s.read(&mut buf)).await??;
        let head = String::from_utf8_lossy(&buf[..n]);
        if !head.contains("200") {
            return Err(anyhow!("upstream proxy rejected CONNECT: {head}"));
        }
        return Ok(s);
    }
    Ok(tokio::time::timeout(Duration::from_secs(10), TcpStream::connect((host, port))).await??)
}

async fn serve_mitm_https(
    tls: tokio_rustls::server::TlsStream<TcpStream>,
    host: String,
    port: u16,
    ctx: Arc<ProxyCtx>,
) {
    let (rd, mut wr) = tokio::io::split(tls);
    let mut reader = BufReader::new(rd);

    for _ in 0..64 {
        let mut req_line = String::new();
        let read_res = tokio::time::timeout(Duration::from_secs(30), reader.read_line(&mut req_line)).await;
        match read_res {
            Ok(Ok(0)) | Err(_) => break,
            Ok(Err(_)) => break,
            Ok(Ok(_)) => {}
        }
        let parts: Vec<&str> = req_line.split_whitespace().collect();
        if parts.len() < 3 {
            break;
        }
        let (method, path, _ver) = (parts[0].to_string(), parts[1].to_string(), parts[2].to_string());
        let mut headers = Vec::new();
        let mut content_len: usize = 0;
        let mut close_after = false;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                break;
            }
            let trimmed = line.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let (k_t, v_t) = (k.trim(), v.trim());
                if k_t.eq_ignore_ascii_case("content-length") {
                    content_len = v_t.parse().unwrap_or(0);
                } else if k_t.eq_ignore_ascii_case("connection") && v_t.eq_ignore_ascii_case("close") {
                    close_after = true;
                }
                headers.push((k_t.to_string(), v_t.to_string()));
            }
        }
        let mut body = vec![0u8; content_len.min(8 * 1024 * 1024)];
        if !body.is_empty() && reader.read_exact(&mut body).await.is_err() {
            break;
        }

        // 1. 截获注入脚本上报的捕获作品
        if path.starts_with("/__sdown_report") {
            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&body) {
                if let Some(feed) = wechat_channels::parse_feed_json(&v, "proxy") {
                    push_feed(&ctx, feed);
                }
            }
            let resp = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nAccess-Control-Allow-Origin: *\r\n\r\n{\"ok\":true}";
            if wr.write_all(resp).await.is_err() {
                break;
            }
            if close_after {
                break;
            }
            continue;
        }

        // 2. 转发给微信官方上游，并按内容类型注入钩子 / 嗅探 JSON
        let url = if port == 443 {
            format!("https://{host}{path}")
        } else {
            format!("https://{host}:{port}{path}")
        };
        if forward_http_once(&mut wr, &method, &url, "HTTP/1.1", &headers, &body, &ctx).await.is_err() {
            break;
        }
        if close_after {
            break;
        }
    }
}

async fn forward_http_once<W: AsyncWriteExt + Unpin>(
    wr: &mut W,
    method: &str,
    url: &str,
    _version: &str,
    headers: &[(String, String)],
    body: &[u8],
    ctx: &ProxyCtx,
) -> Result<()> {
    let m = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut req = ctx.client.request(m, url);
    let is_mitm_url = url.contains("channels.weixin.qq.com") || url.contains("res.wx.qq.com");
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("host")
            || k.eq_ignore_ascii_case("proxy-connection")
            || k.eq_ignore_ascii_case("connection")
            || k.eq_ignore_ascii_case("content-length")
        {
            continue;
        }
        // 在需要改写 HTML/JS 或嗅探 JSON 的域名上，让上游返回未压缩明文（省去 gzip/br 编解码风险）
        if is_mitm_url && (k.eq_ignore_ascii_case("accept-encoding") || k.eq_ignore_ascii_case("if-none-match") || k.eq_ignore_ascii_case("if-modified-since")) {
            continue;
        }
        req = req.header(k.as_str(), v.as_str());
    }
    if is_mitm_url {
        req = req.header("Accept-Encoding", "identity");
    }
    if !body.is_empty() {
        req = req.body(body.to_vec());
    }
    let resp = req.send().await?;
    let status = resp.status();
    let resp_headers = resp.headers().clone();
    let ct = resp_headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut bytes = resp.bytes().await?.to_vec();

    // 若上游响应本身就是含 decodeKey 的 JSON API，直接后端嗅探捕获
    if url.contains("channels.weixin.qq.com") && ct.contains("json") {
        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if let Some(feed) = wechat_channels::parse_feed_json(&v, "proxy") {
                push_feed(ctx, feed);
            }
        }
    }

    // 全能桌面嗅探模式：捕获非视频号域名上的视频/音频/M3U8/MPD 媒体响应
    if ctx.universal && !url.contains("channels.weixin.qq.com") && !url.contains("res.wx.qq.com") {
        let low = url.to_ascii_lowercase();
        let is_manifest = low.contains(".m3u8") || low.contains(".mpd") || ct.contains("mpegurl") || ct.contains("dash+xml");
        let is_media = ct.starts_with("video/") || ct.starts_with("audio/") || low.contains(".mp4") || low.contains(".flac") || low.contains(".mp3") || low.contains(".m4a");
        if is_manifest || (is_media && bytes.len() >= 180 * 1024) {
            let parsed_host = tauri::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_else(|| "desktop".into());
            let name = tauri::Url::parse(url)
                .ok()
                .and_then(|u| u.path_segments().and_then(|mut s| s.next_back().map(str::to_string)))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| parsed_host.clone());
            let feed = ChannelsFeed {
                id: format!("uni-{:x}", captae_core::util::now_ms()),
                title: name,
                author: parsed_host,
                cover: None,
                duration_ms: 0,
                size: Some(bytes.len() as u64),
                url: url.to_string(),
                url_token: String::new(),
                decode_key: None,
                enc_len: 0,
                specs: vec![],
                captured_at: captae_core::util::now_ms(),
                source: if is_manifest { "桌面流媒体".into() } else { "桌面应用".into() },
            };
            push_feed(ctx, feed);
        }
    }

    // HTML 页面注入捕获脚本
    if url.contains("channels.weixin.qq.com") && ct.contains("text/html") {
        if let Ok(mut html) = String::from_utf8(bytes.clone()) {
            if let Some(pos) = html.find("</head>") {
                html.insert_str(pos, WX_INJECT_HTML_SCRIPT);
            } else if let Some(pos) = html.find("<head>") {
                html.insert_str(pos + 6, WX_INJECT_HTML_SCRIPT);
            } else {
                html.push_str(WX_INJECT_HTML_SCRIPT);
            }
            bytes = html.into_bytes();
        }
    }

    // res.wx.qq.com JS 钩子改写
    if url.contains("res.wx.qq.com") && (ct.contains("javascript") || url.ends_with(".js")) {
        if let Ok(js) = String::from_utf8(bytes.clone()) {
            let rewritten = rewrite_wx_js(url, &js);
            if rewritten.len() != js.len() {
                bytes = rewritten.into_bytes();
            }
        }
    }

    let mut head = format!(
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("OK")
    );
    for (k, v) in &resp_headers {
        let name = k.as_str();
        if name.eq_ignore_ascii_case("transfer-encoding")
            || name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("content-encoding")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("content-security-policy")
        {
            continue;
        }
        if let Ok(vs) = v.to_str() {
            head.push_str(&format!("{name}: {vs}\r\n"));
        }
    }
    head.push_str(&format!("Content-Length: {}\r\nConnection: keep-alive\r\n\r\n", bytes.len()));
    wr.write_all(head.as_bytes()).await?;
    wr.write_all(&bytes).await?;
    wr.flush().await?;
    Ok(())
}

// ------------------------------------------------------------------ 生命周期与 Tauri 命令

fn build_status(rt: &ProxyRuntime, data_dir: &Path) -> ProxyStatus {
    let (cert_path, _, _) = cert_paths(data_dir);
    let _ = ensure_ca_files(data_dir);
    let cert_str = cert_path.display().to_string();
    let trust_cmd = if cfg!(windows) {
        format!("certutil -user -addstore Root \"{}\"", cert_str)
    } else {
        format!(
            "sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain \"{}\"",
            cert_str
        )
    };
    let service = rt.service.clone().unwrap_or_else(primary_network_service);
    ProxyStatus {
        running: rt.running,
        port: if rt.port == 0 { DEFAULT_PORT } else { rt.port },
        mode: if rt.mode.is_empty() { "wechat".into() } else { rt.mode.clone() },
        system_proxy: rt.system_proxy_set,
        service,
        cert_path: cert_str,
        cert_trusted: is_ca_trusted(&cert_path),
        trust_cmd,
        feeds_count: rt.feeds.lock().unwrap().len(),
        upstream_proxy: rt.upstream_proxy.clone(),
    }
}

/// 退出应用时强制停止代理并恢复系统网络设置（防止断网残留）。
pub fn shutdown() {
    let mut rt = RUNTIME.lock().unwrap();
    if let Some(cancel) = rt.cancel.take() {
        cancel.cancel();
    }
    if rt.system_proxy_set {
        if let Some(prev) = rt.prev_proxy.take() {
            restore_system_proxy(&prev);
        }
        rt.system_proxy_set = false;
    }
    rt.running = false;
}

#[tauri::command]
pub fn wx_proxy_status(s: State<'_, crate::App>) -> ProxyStatus {
    let rt = RUNTIME.lock().unwrap();
    build_status(&rt, &s.core.paths.data)
}

#[tauri::command]
pub async fn wx_proxy_start(
    app: AppHandle,
    s: State<'_, crate::App>,
    port: Option<u16>,
    set_system_proxy: Option<bool>,
    mode: Option<String>,
) -> Result<ProxyStatus, String> {
    let data_dir = s.core.paths.data.clone();
    let req_port = port.filter(|&p| p >= 1024).unwrap_or(DEFAULT_PORT);
    let probe_fallback = port.is_none() || req_port == DEFAULT_PORT;
    let want_sys = set_system_proxy.unwrap_or(true);
    let mode_str = match mode.as_deref() {
        Some("universal") => "universal".to_string(),
        _ => "wechat".to_string(),
    };
    let universal = mode_str == "universal";

    // 若已在运行则直接返回当前状态
    {
        let rt = RUNTIME.lock().unwrap();
        if rt.running {
            return Ok(build_status(&rt, &data_dir));
        }
    }

    let (listener, port) = {
        let first_addr = SocketAddr::from(([127, 0, 0, 1], req_port));
        match TcpListener::bind(first_addr).await {
            Ok(l) => (l, req_port),
            Err(e) if probe_fallback && e.kind() == std::io::ErrorKind::AddrInUse => {
                let mut bound = None;
                let mut last_err = e;
                let end_port = req_port.saturating_add(20);
                for candidate in (req_port + 1)..=end_port {
                    match TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], candidate))).await {
                        Ok(l) => {
                            bound = Some((l, candidate));
                            break;
                        }
                        Err(err) => {
                            last_err = err;
                        }
                    }
                }
                bound.ok_or_else(|| format!("端口 {req_port}–{end_port} 均被占用：{last_err}"))?
            }
            Err(e) => return Err(format!("端口 {req_port} 被占用：{e}")),
        }
    };

    let ca = Arc::new(CaAuthority::load_or_create(&data_dir).map_err(|e| format!("{e:#}"))?);
    let service = primary_network_service();
    let prev = snapshot_proxy(&service);
    // 若用户当前已开 Clash / Surge 等本地代理，记住其地址以链式透传其他流量
    let upstream_host_port = if prev.secure_enabled && !prev.secure_host.is_empty() && !prev.secure_port.is_empty() && prev.secure_port != port.to_string() {
        Some(format!("{}:{}", prev.secure_host, prev.secure_port))
    } else if prev.web_enabled && !prev.web_host.is_empty() && !prev.web_port.is_empty() && prev.web_port != port.to_string() {
        Some(format!("{}:{}", prev.web_host, prev.web_port))
    } else {
        None
    };

    let mut client_builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .no_proxy();
    if let Some(ref up) = upstream_host_port {
        if let Ok(p) = reqwest::Proxy::all(format!("http://{up}")) {
            client_builder = client_builder.proxy(p);
        }
    }
    let client = client_builder.build().map_err(|e| e.to_string())?;

    let cancel = CancellationToken::new();
    let feeds = {
        let mut rt = RUNTIME.lock().unwrap();
        if want_sys {
            if let Err(e) = apply_system_proxy(&service, port) {
                return Err(format!("{e:#}"));
            }
        }
        rt.running = true;
        rt.port = port;
        rt.mode = mode_str;
        rt.system_proxy_set = want_sys;
        rt.service = Some(service);
        rt.prev_proxy = Some(prev);
        rt.upstream_proxy = upstream_host_port.clone();
        rt.cancel = Some(cancel.clone());
        rt.ca_dir = Some(data_dir.clone());
        rt.feeds.clone()
    };

    let ctx = Arc::new(ProxyCtx {
        ca,
        client,
        upstream_host_port,
        universal,
        feeds,
        app: app.clone(),
    });
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                accepted = listener.accept() => {
                    if let Ok((sock, _)) = accepted {
                        let c = ctx.clone();
                        tokio::spawn(async move { handle_client(sock, c).await });
                    }
                }
            }
        }
    });

    let st = {
        let rt = RUNTIME.lock().unwrap();
        build_status(&rt, &data_dir)
    };
    let _ = app.emit("wx-proxy-status", &st);
    Ok(st)
}

#[tauri::command]
pub fn wx_proxy_stop(app: AppHandle, s: State<'_, crate::App>) -> ProxyStatus {
    shutdown();
    let st = {
        let rt = RUNTIME.lock().unwrap();
        build_status(&rt, &s.core.paths.data)
    };
    let _ = app.emit("wx-proxy-status", &st);
    st
}

#[tauri::command]
pub fn wx_proxy_feeds() -> Vec<ChannelsFeed> {
    RUNTIME.lock().unwrap().feeds.lock().unwrap().clone()
}

#[tauri::command]
pub fn wx_proxy_clear() {
    RUNTIME.lock().unwrap().feeds.lock().unwrap().clear();
}

#[tauri::command]
pub fn wx_download_feed(s: State<'_, crate::App>, feed_id: String, spec_format: Option<String>) -> Result<captae_core::Job, String> {
    let feed = {
        let rt = RUNTIME.lock().unwrap();
        let list = rt.feeds.lock().unwrap();
        list.iter().find(|f| f.id == feed_id).cloned()
    }
    .ok_or_else(|| "找不到这条捕获的视频号记录".to_string())?;

    let url = feed.download_url(spec_format.as_deref());
    let mut headers = BTreeMap::new();
    headers.insert("Referer".into(), "https://channels.weixin.qq.com/".into());
    let clean_name = format!("{}.mp4", captae_core::util::safe_name(&feed.title));
    let req = AddRequest {
        url,
        page_title: Some(feed.title.clone()),
        filename: Some(clean_name),
        decrypt_key: feed.decode_key.clone(),
        decrypt_len: Some(feed.enc_len),
        headers,
        origin: Some("ui".into()),
        ..Default::default()
    };
    s.core.add(req).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn wx_decrypt_manual(
    s: State<'_, crate::App>,
    url: String,
    decode_key: String,
    title: Option<String>,
) -> Result<captae_core::Job, String> {
    let url = url.trim().to_string();
    if url.is_empty() {
        return Err("请输入视频号媒体流地址".into());
    }
    let key = decode_key.trim().to_string();
    if !key.is_empty() && wechat_channels::parse_decode_key(&key).is_none() {
        return Err("decode_key 格式不对（应为十进制整数或 0x 开头的十六进制）".into());
    }
    let title_str = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| format!("微信视频号_{}", captae_core::util::now_ms()));
    let mut headers = BTreeMap::new();
    headers.insert("Referer".into(), "https://channels.weixin.qq.com/".into());
    let req = AddRequest {
        url,
        page_title: Some(title_str.clone()),
        filename: Some(format!("{}.mp4", captae_core::util::safe_name(&title_str))),
        decrypt_key: (!key.is_empty()).then_some(key),
        decrypt_len: Some(wechat_channels::DEFAULT_ENC_LEN),
        headers,
        origin: Some("ui".into()),
        ..Default::default()
    };
    s.core.add(req).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn wx_decrypt_local_file(s: State<'_, crate::App>, input_path: String, decode_key: String) -> Result<String, String> {
    let key = wechat_channels::parse_decode_key(&decode_key).ok_or_else(|| "请输入有效的 decode_key".to_string())?;
    let src = PathBuf::from(input_path.trim());
    if !src.is_file() {
        return Err("找不到这个本地视频文件".into());
    }
    let stem = src.file_stem().and_then(|x| x.to_str()).unwrap_or("wechat_video");
    let ext = src.extension().and_then(|x| x.to_str()).unwrap_or("mp4");
    let dst = captae_core::util::unique_path(src.with_file_name(format!("{stem}_decrypted.{ext}")));
    let (src_c, dst_c) = (src.clone(), dst.clone());
    tokio::task::spawn_blocking(move || wechat_channels::decrypt_file(&src_c, &dst_c, key, wechat_channels::DEFAULT_ENC_LEN))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))?;
    let _ = s.core.import_file(&dst, None, Some(stem.to_string())).await;
    Ok(dst.display().to_string())
}

#[tauri::command]
pub async fn wx_pick_encrypted_file(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择加密视频文件")
        .add_filter("视频 / 加密文件", &["mp4", "m4v", "mov", "mkv", "ts", "bin", "dat"])
        .pick_file(move |f| {
            let _ = tx.send(f);
        });
    let Some(f) = rx.await.map_err(|e| e.to_string())? else { return Ok(None) };
    Ok(Some(f.into_path().map_err(|e| e.to_string())?.display().to_string()))
}
