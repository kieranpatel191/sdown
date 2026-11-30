//! 内置「万能嗅探浏览器（UGE）」+ 非 HTTP 流（WebRTC / WASM Canvas / MSE）隐藏后台静默录制器。
//!
//! 架构要点：
//! 1. 复用与登录窗口相同的 macOS `WKWebsiteDataStore`（登录态全自动共享）、`login::attach_blocker`（阻断本地协议探测）
//!    与 Tauri 2 `BackgroundThrottlingPolicy::Disabled`（macOS 14+ 隐藏后台窗口不限帧、不挂起）。
//! 2. 注入脚本监听 `fetch`、`XMLHttpRequest`、`PerformanceObserver`、`<video>/<audio>/<source>`、
//!    MSE `MediaSource/SourceBuffer` 以及 `RTCPeerConnection`（WebRTC），发现流后通过 `on_navigation`
//!    拦截 `https://sdown-sniffer.invalid/...` 实时推送到主界面。
//! 3. 非 HTTP 流静默录制：
//!    - 窗口调用 `hide()` 隐藏后完全不占用屏幕与鼠标键盘；
//!    - 通过 `captureStream()` + WebAudio 静音路由（仅接入 `MediaStreamAudioDestinationNode`，不连扬声器）实现零干扰静默录制；
//!    - 双通道切片落盘：优先向随机端口 + 随机会话 Token 的本地回环服务器 POST 二进制切片，若目标站 CSP 拦截则自动降级为
//!      `on_navigation` 分片传输；
//!    - 停止后自动退载到 `about:blank`（防止 macOS wry retain 泄漏），由内置 `ffmpeg` 封装为 faststart MP4 并自动入库。
//! 4. 合规 DRM 检测：检测到 `video.mediaKeys` 或 `SecurityError` 时明确提示商业 DRM 保护边界，不做任何绕过。

use crate::login;
use crate::App;
use anyhow::{anyhow, Result};
use base64::Engine;
use captae_core::model::AddRequest;
use captae_core::tools::Tool;
use captae_core::util::{now_ms, safe_name, unique_path};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

pub const WINDOW: &str = "sniffer";
pub const VIEW: &str = "sniffer-site";
const REPORT_HOST: &str = "sdown-sniffer.invalid";
const MAX_STREAMS: usize = 120;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SniffedStream {
    pub id: String,
    pub url: String,
    /// hls / dash / mp4 / audio / mse / webrtc / canvas
    pub kind: String,
    pub title: String,
    pub page_url: String,
    pub mime: String,
    pub size: Option<u64>,
    pub drm: bool,
    pub captured_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SniffedImage {
    pub id: String,
    pub url: String,
    pub orig_url: String,
    pub width: u32,
    pub height: u32,
    pub alt: String,
    pub page_url: String,
    pub upgraded: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageBatchResult {
    pub saved: usize,
    pub dir: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnifferStatus {
    pub open: bool,
    pub hidden: bool,
    pub current_url: String,
    pub current_title: String,
    pub streams_count: usize,
    pub images_count: usize,
    pub recording: bool,
    pub rec_bytes: u64,
    pub rec_secs: u64,
    pub rec_mime: String,
    pub rec_source: String,
    pub drm_blocked: bool,
    pub drm_notice: Option<String>,
}

struct RecSession {
    raw_path: PathBuf,
    file: Arc<Mutex<std::fs::File>>,
    bytes: Arc<AtomicU64>,
    started_at: i64,
    mime: Arc<Mutex<String>>,
    source: Arc<Mutex<String>>,
    title: String,
    token: String,
    port: u16,
    hide_on_start: bool,
    started: Arc<AtomicBool>,
    cancel: CancellationToken,
    ended_tx: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
}

#[derive(Default)]
struct SnifferState {
    open: bool,
    hidden: bool,
    current_url: String,
    current_title: String,
    streams: Vec<SniffedStream>,
    images: Vec<SniffedImage>,
    drm_blocked: bool,
    drm_notice: Option<String>,
    rec: Option<RecSession>,
    unloading: bool,
}

static STATE: Lazy<Mutex<SnifferState>> = Lazy::new(|| Mutex::new(SnifferState::default()));
static SEQ: AtomicU64 = AtomicU64::new(1);
static CLOSING: AtomicBool = AtomicBool::new(false);

fn make_token() -> String {
    let t = now_ms() as u64;
    let s = SEQ.fetch_add(1, Ordering::SeqCst);
    format!("{:016x}{:016x}", t ^ 0x9e37_79b9_7f4a_7c15, s.wrapping_mul(0xbf58_476d_1ce4_e5b9))
}

/// 注入到万能嗅探浏览器的核心脚本：捕获 HTTP 媒体流、MSE blob、WebRTC、Canvas，并提供静默后台录制接口
const SNIFFER_INIT_SCRIPT: &str = r#"(function(){
  if (window.__sdownSnifferInit) return;
  window.__sdownSnifferInit = true;

  var seen = new Set();
  var webrtcStreams = [];
  var mseMimes = new Set();
  var recState = { recorder: null, stream: null, audioCtx: null, token: '', port: 0, active: false, seq: 0 };

  function emit(path, obj) {
    try {
      var payload = btoa(unescape(encodeURIComponent(JSON.stringify(obj))));
      var a = document.createElement('a');
      a.href = 'https://sdown-sniffer.invalid/' + path + '?p=' + encodeURIComponent(payload);
      // 通过隐藏 iframe 触发主 WebView 不可见的导航上报会绕过主导航，改用 location.assign 并在 Rust on_navigation 拦截返回 false（页面不动）
      window.location.href = a.href;
    } catch (e) {}
  }

  function classify(url, mime) {
    var u = String(url || '').toLowerCase();
    var m = String(mime || '').toLowerCase();
    if (!u || u.startsWith('data:') || u.startsWith('chrome-extension:')) return null;
    if (u.indexOf('.m3u8') !== -1 || m.indexOf('mpegurl') !== -1) return 'hls';
    if (u.indexOf('.mpd') !== -1 || u.indexOf('.ism/manifest') !== -1 || m.indexOf('dash+xml') !== -1) return 'dash';
    if (/\.(mp4|m4v|webm|mov|mkv|flv)(\?|#|$)/.test(u) || m.startsWith('video/')) return 'mp4';
    if (/\.(mp3|m4a|aac|flac|ogg|opus|wav)(\?|#|$)/.test(u) || m.startsWith('audio/')) return 'audio';
    return null;
  }

  function reportStream(url, kind, mime, drm) {
    try {
      var abs = url.startsWith('blob:') || url.startsWith('webrtc:') || url.startsWith('canvas:')
        ? url
        : new URL(url, location.href).href;
      var key = kind + '|' + abs;
      if (seen.has(key)) return;
      seen.add(key);
      emit('stream', {
        url: abs,
        kind: kind,
        mime: mime || '',
        title: document.title || location.hostname,
        pageUrl: location.href,
        drm: !!drm
      });
    } catch (e) {}
  }

  // 1. Hook fetch
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function(input, init) {
      var reqUrl = typeof input === 'string' ? input : (input && input.url) || '';
      var k0 = classify(reqUrl, '');
      if (k0) reportStream(reqUrl, k0, '', false);
      return origFetch.apply(this, arguments).then(function(resp) {
        try {
          var ct = resp && resp.headers ? (resp.headers.get('content-type') || '') : '';
          var finalUrl = (resp && resp.url) || reqUrl;
          var k = classify(finalUrl, ct);
          if (k) reportStream(finalUrl, k, ct, false);
        } catch (e) {}
        return resp;
      });
    };
  }

  // 2. Hook XMLHttpRequest
  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, url) {
    this.__sdownUrl = url;
    var k0 = classify(url, '');
    if (k0) reportStream(url, k0, '', false);
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function() {
    this.addEventListener('readystatechange', function() {
      if (this.readyState >= 2) {
        try {
          var ct = this.getResponseHeader('content-type') || '';
          var u = this.responseURL || this.__sdownUrl || '';
          var k = classify(u, ct);
          if (k) reportStream(u, k, ct, false);
        } catch (e) {}
      }
    });
    return origSend.apply(this, arguments);
  };

  // 3. Hook MSE (MediaSource / SourceBuffer) 以感知 blob: 视频与编解码器
  if (window.MediaSource && MediaSource.prototype.addSourceBuffer) {
    var origAddSB = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function(mime) {
      try {
        if (mime && !mseMimes.has(mime)) {
          mseMimes.add(mime);
          reportStream('blob:mse#' + location.href, 'mse', Array.from(mseMimes).join(' + '), false);
        }
      } catch (e) {}
      return origAddSB.apply(this, arguments);
    };
  }

  // 4. Hook RTCPeerConnection 感知 WebRTC 实时视频流
  if (window.RTCPeerConnection) {
    var OrigRTC = window.RTCPeerConnection;
    window.RTCPeerConnection = function() {
      var pc = new OrigRTC(...arguments);
      pc.addEventListener('track', function(ev) {
        try {
          var streams = ev.streams && ev.streams.length ? ev.streams : [new MediaStream([ev.track])];
          streams.forEach(function(ms) {
            if (webrtcStreams.indexOf(ms) === -1) webrtcStreams.push(ms);
          });
          reportStream('webrtc://live/' + location.hostname, 'webrtc', 'WebRTC MediaStream', false);
        } catch (e) {}
      });
      return pc;
    };
    window.RTCPeerConnection.prototype = OrigRTC.prototype;
  }

  // 5. PerformanceObserver 兜底捕获资源加载
  try {
    if (window.PerformanceObserver) {
      var po = new PerformanceObserver(function(list) {
        list.getEntries().forEach(function(e) {
          var k = classify(e.name, '');
          if (k) reportStream(e.name, k, '', false);
        });
      });
      po.observe({ entryTypes: ['resource'] });
    }
  } catch (e) {}

  // 6. 定期扫描 DOM <video> / <audio> / <canvas> 与 DRM 状态
  function scanDom() {
    try {
      var vids = document.querySelectorAll('video, audio');
      vids.forEach(function(v) {
        var drm = !!v.mediaKeys;
        var src = v.currentSrc || v.src || '';
        if (src && !src.startsWith('blob:')) {
          var k = classify(src, '') || (v.tagName === 'AUDIO' ? 'audio' : 'mp4');
          reportStream(src, k, '', drm);
        } else if (src.startsWith('blob:')) {
          reportStream(src, 'mse', drm ? 'DRM Protected' : 'blob:video', drm);
        }
        if (drm) {
          emit('drm', { reason: '检测到页面视频启用了商业 DRM（EME/FairPlay/Widevine）硬件保护，系统与浏览器会阻止录制。' });
        }
      });
      var canvases = document.querySelectorAll('canvas');
      canvases.forEach(function(c) {
        if (c.width >= 320 && c.height >= 180) {
          reportStream('canvas://' + location.hostname + '/' + c.width + 'x' + c.height, 'canvas', 'Canvas ' + c.width + 'x' + c.height, false);
        }
      });
    } catch (e) {}
  }
  setInterval(scanDom, 2000);
  window.addEventListener('DOMContentLoaded', scanDom);

  // 7. 静默后台流录制引擎（非 DRM 的 <video> / <canvas> / WebRTC）
  async function sendChunk(blob) {
    if (!blob || blob.size === 0) return;
    var url = 'http://127.0.0.1:' + recState.port + '/chunk?token=' + encodeURIComponent(recState.token);
    try {
      var res = await origFetch(url, { method: 'POST', body: blob, mode: 'cors' });
      if (res && res.ok) return;
    } catch (e) {}
    // CSP 严格站点的无感降级通道：分片 base64 经 on_navigation 上报
    try {
      var buf = new Uint8Array(await blob.arrayBuffer());
      var step = 24576;
      for (var i = 0; i < buf.length; i += step) {
        var slice = buf.subarray(i, Math.min(i + step, buf.length));
        var bin = '';
        for (var j = 0; j < slice.length; j++) bin += String.fromCharCode(slice[j]);
        emit('chunk', { seq: ++recState.seq, b64: btoa(bin) });
      }
    } catch (e) {}
  }

  function pickTargetStream(silentSpeakers) {
    // 优先 WebRTC 轨道
    if (webrtcStreams.length > 0) {
      var activeRtc = webrtcStreams.find(function(s) { return s.active && s.getTracks().length > 0; });
      if (activeRtc) return { stream: activeRtc, source: 'WebRTC 实时流', mediaEl: null };
    }
    // 其次面积最大的非 DRM <video>
    var vids = Array.from(document.querySelectorAll('video')).sort(function(a, b) {
      return (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight);
    });
    for (var i = 0; i < vids.length; i++) {
      var v = vids[i];
      if (v.mediaKeys) {
        throw new Error('DRM_PROTECTED');
      }
      var fn = v.captureStream || v.mozCaptureStream || v.webkitCaptureStream;
      if (typeof fn === 'function') {
        try {
          if (v.paused) { v.play().catch(function(){}); }
          var raw = fn.call(v);
          if (raw && raw.getTracks().length > 0) {
            if (silentSpeakers) {
              try {
                // 通过 WebAudio 接管音轨，不连接 destination（扬声器零出声），仅录进目标流
                var AC = window.AudioContext || window.webkitAudioContext;
                if (AC && !v.__sdownAudioNode) {
                  var ac = new AC();
                  var srcNode = ac.createMediaElementSource(v);
                  var dest = ac.createMediaStreamDestination();
                  srcNode.connect(dest);
                  v.__sdownAudioNode = srcNode;
                  recState.audioCtx = ac;
                  var mixed = new MediaStream();
                  raw.getVideoTracks().forEach(function(t){ mixed.addTrack(t); });
                  dest.stream.getAudioTracks().forEach(function(t){ mixed.addTrack(t); });
                  if (mixed.getAudioTracks().length === 0) {
                    raw.getAudioTracks().forEach(function(t){ mixed.addTrack(t); });
                  }
                  return { stream: mixed, source: 'Video captureStream (静音后台)', mediaEl: v };
                }
              } catch (e) {
                v.muted = true;
              }
            }
            return { stream: raw, source: 'Video captureStream', mediaEl: v };
          }
        } catch (err) {
          if (String(err).indexOf('SecurityError') !== -1) throw new Error('DRM_PROTECTED');
        }
      }
    }
    // 再次最大 <canvas>（WASM 软解播放器 / 动画）
    var canvases = Array.from(document.querySelectorAll('canvas')).filter(function(c) {
      return c.width >= 200 && c.height >= 120 && typeof c.captureStream === 'function';
    }).sort(function(a, b) { return (b.width * b.height) - (a.width * a.height); });
    if (canvases.length > 0) {
      var cs = canvases[0].captureStream(30);
      return { stream: cs, source: 'Canvas captureStream (30fps)', mediaEl: null };
    }
    throw new Error('NO_PLAYABLE_STREAM');
  }

  window.__sdownStartRec = function(port, token, silentSpeakers) {
    try {
      if (recState.active) return;
      if (typeof MediaRecorder === 'undefined') {
        emit('rec_error', { code: 'UNSUPPORTED', message: '当前系统 WebView 不支持 MediaRecorder' });
        return;
      }
      var picked = pickTargetStream(!!silentSpeakers);
      var mimes = [
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm'
      ];
      var chosen = mimes.find(function(m){ return MediaRecorder.isTypeSupported(m); }) || '';
      var opts = chosen ? { mimeType: chosen, videoBitsPerSecond: 6000000 } : { videoBitsPerSecond: 6000000 };
      var mr = new MediaRecorder(picked.stream, opts);
      recState.recorder = mr;
      recState.stream = picked.stream;
      recState.port = port;
      recState.token = token;
      recState.active = true;
      recState.seq = 0;

      mr.ondataavailable = function(ev) {
        if (ev.data && ev.data.size > 0) sendChunk(ev.data);
      };
      mr.onstop = function() {
        recState.active = false;
        setTimeout(function(){ emit('rec_ended', { ok: true }); }, 400);
      };
      if (picked.mediaEl) {
        picked.mediaEl.addEventListener('ended', function() {
          if (recState.active && recState.recorder && recState.recorder.state !== 'inactive') {
            recState.recorder.stop();
          }
        }, { once: true });
      }
      mr.start(2000);
      emit('rec_started', { mime: mr.mimeType || chosen || 'video/webm', source: picked.source, title: document.title || location.hostname });
    } catch (e) {
      var msg = String(e && e.message ? e.message : e);
      if (msg === 'DRM_PROTECTED') {
        emit('drm', { reason: '该视频受商业 DRM（Widevine / FairPlay）保护或跨域限制，浏览器禁止采集帧。' });
        emit('rec_error', { code: 'DRM', message: '受 DRM 保护的视频无法录制' });
      } else if (msg === 'NO_PLAYABLE_STREAM') {
        emit('rec_error', { code: 'NO_STREAM', message: '未找到正在播放的 <video>、<canvas> 或 WebRTC 流，请先在页面中点击播放' });
      } else {
        emit('rec_error', { code: 'ERR', message: msg });
      }
    }
  };

  window.__sdownStopRec = function() {
    try {
      if (recState.recorder && recState.recorder.state !== 'inactive') {
        recState.recorder.stop();
      } else {
        emit('rec_ended', { ok: true });
      }
    } catch (e) {
      emit('rec_ended', { ok: true });
    }
  };

  // 8. 真实渲染 DOM 高清图片深度扫描器（img / srcset 最大图 / 懒加载 / picture / CSS background-image）
  function bestSrcset(ss) {
    if (!ss) return '';
    var bestU = '', bestScore = -1;
    ss.split(',').forEach(function(part) {
      var t = part.trim().split(/\s+/);
      if (!t[0]) return;
      var sc = 1;
      if (t[1]) {
        if (t[1].endsWith('w')) sc = parseFloat(t[1]) || 1;
        else if (t[1].endsWith('x')) sc = (parseFloat(t[1]) || 1) * 1000;
      }
      if (sc > bestScore) { bestScore = sc; bestU = t[0]; }
    });
    return bestU;
  }

  window.__sdownScanImages = function() {
    try {
      var found = [];
      var dedup = new Set();
      function pushImg(u, w, h, alt) {
        try {
          if (!u || u.startsWith('data:') || u.startsWith('blob:')) return;
          var abs = new URL(u, location.href).href;
          if (!/^https?:\/\//.test(abs)) return;
          var low = abs.toLowerCase();
          if (low.indexOf('.svg') !== -1 || low.indexOf('.ico') !== -1 || low.indexOf('favicon') !== -1) return;
          if (dedup.has(abs)) return;
          dedup.add(abs);
          found.push({ url: abs, w: Math.round(w || 0), h: Math.round(h || 0), alt: String(alt || '').slice(0, 80) });
        } catch (e) {}
      }

      document.querySelectorAll('img').forEach(function(img) {
        var w = img.naturalWidth || img.width || 0;
        var h = img.naturalHeight || img.height || 0;
        if (w > 0 && h > 0 && (w < 180 || h < 120)) return;
        var u = bestSrcset(img.getAttribute('data-srcset') || img.getAttribute('srcset'))
          || img.getAttribute('data-original')
          || img.getAttribute('data-actualsrc')
          || img.getAttribute('data-hi-res-src')
          || img.getAttribute('data-raw-src')
          || img.getAttribute('data-lazy-src')
          || img.getAttribute('data-src')
          || img.currentSrc
          || img.src;
        if (u) pushImg(u, w, h, img.alt || '');
      });

      document.querySelectorAll('picture source').forEach(function(src) {
        var u = bestSrcset(src.getAttribute('srcset') || src.getAttribute('data-srcset'));
        if (u) pushImg(u, 0, 0, '');
      });

      var els = document.querySelectorAll('div, section, figure, a, span, li, article, header');
      var limit = Math.min(els.length, 600);
      for (var i = 0; i < limit; i++) {
        var el = els[i];
        var rect = el.getBoundingClientRect();
        if (rect.width < 220 || rect.height < 150) continue;
        var bg = getComputedStyle(el).backgroundImage;
        if (bg && bg !== 'none' && bg.indexOf('url(') !== -1) {
          var m = bg.match(/url\(["']?([^"')]+)["']?\)/);
          if (m && m[1]) pushImg(m[1], rect.width, rect.height, '');
        }
      }

      var chunkSize = 15;
      for (var k = 0; k < found.length; k += chunkSize) {
        emit('images', {
          reset: k === 0,
          pageUrl: location.href,
          title: document.title || location.hostname,
          items: found.slice(k, k + chunkSize)
        });
      }
      if (found.length === 0) {
        emit('images', { reset: true, pageUrl: location.href, title: document.title || location.hostname, items: [] });
      }
    } catch (e) {}
  };
})();"#;

fn status_snapshot() -> SnifferStatus {
    let g = STATE.lock().unwrap();
    let (recording, rec_bytes, rec_secs, rec_mime, rec_source) = match &g.rec {
        Some(r) => (
            true,
            r.bytes.load(Ordering::Relaxed),
            ((now_ms() - r.started_at).max(0) / 1000) as u64,
            r.mime.lock().unwrap().clone(),
            r.source.lock().unwrap().clone(),
        ),
        None => (false, 0, 0, String::new(), String::new()),
    };
    SnifferStatus {
        open: g.open,
        hidden: g.hidden,
        current_url: g.current_url.clone(),
        current_title: g.current_title.clone(),
        streams_count: g.streams.len(),
        images_count: g.images.len(),
        recording,
        rec_bytes,
        rec_secs,
        rec_mime,
        rec_source,
        drm_blocked: g.drm_blocked,
        drm_notice: g.drm_notice.clone(),
    }
}

fn emit_status(app: &AppHandle) {
    let _ = app.emit("sniffer-status", status_snapshot());
}

fn handle_report(app: &AppHandle, u: &tauri::Url) {
    let path = u.path().trim_start_matches('/');
    let p_val = u.query_pairs().find(|(k, _)| k == "p").map(|(_, v)| v.into_owned());
    let Some(b64) = p_val else { return };
    let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(b64) else { return };
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&raw) else { return };

    match path {
        "stream" => {
            let url = val.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            if url.is_empty() {
                return;
            }
            let kind = val.get("kind").and_then(|v| v.as_str()).unwrap_or("mp4").to_string();
            let mime = val.get("mime").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let title = val.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let page_url = val.get("pageUrl").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let drm = val.get("drm").and_then(|v| v.as_bool()).unwrap_or(false);

            let item = SniffedStream {
                id: format!("sn-{}", SEQ.fetch_add(1, Ordering::Relaxed)),
                url: url.clone(),
                kind: kind.clone(),
                title: if title.is_empty() { page_url.clone() } else { title.clone() },
                page_url: page_url.clone(),
                mime,
                size: None,
                drm,
                captured_at: now_ms(),
            };
            let is_new = {
                let mut g = STATE.lock().unwrap();
                if !page_url.is_empty() {
                    g.current_url = page_url;
                }
                if !title.is_empty() {
                    g.current_title = title;
                }
                if drm {
                    g.drm_blocked = true;
                    g.drm_notice = Some("检测到商业 DRM 保护流（Widevine / FairPlay），系统与浏览器会阻止抓取或录制。".into());
                }
                if g.streams.iter().any(|s| s.url == item.url && s.kind == item.kind) {
                    false
                } else {
                    g.streams.insert(0, item.clone());
                    if g.streams.len() > MAX_STREAMS {
                        g.streams.truncate(MAX_STREAMS);
                    }
                    true
                }
            };
            if is_new {
                let _ = app.emit("sniffer-stream", &item);
                emit_status(app);
            }
        }
        "drm" => {
            let reason = val
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("检测到商业 DRM 保护流，无法录制")
                .to_string();
            {
                let mut g = STATE.lock().unwrap();
                g.drm_blocked = true;
                g.drm_notice = Some(reason);
            }
            emit_status(app);
        }
        "rec_started" => {
            let mime = val.get("mime").and_then(|v| v.as_str()).unwrap_or("video/webm").to_string();
            let source = val.get("source").and_then(|v| v.as_str()).unwrap_or("Stream").to_string();
            let should_hide = {
                let mut g = STATE.lock().unwrap();
                if let Some(r) = g.rec.as_ref() {
                    *r.mime.lock().unwrap() = mime;
                    *r.source.lock().unwrap() = source;
                    r.started.store(true, Ordering::SeqCst);
                    if r.hide_on_start {
                        g.hidden = true;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            };
            if should_hide {
                if let Some(w) = app.get_window(WINDOW) {
                    let _ = w.hide();
                }
            }
            emit_status(app);
        }
        "rec_error" => {
            let msg = val.get("message").and_then(|v| v.as_str()).unwrap_or("录制失败").to_string();
            let _ = app.emit("sniffer-rec-error", &msg);
            let was_hidden = {
                let mut g = STATE.lock().unwrap();
                if let Some(r) = g.rec.take() {
                    r.cancel.cancel();
                    let _ = std::fs::remove_file(&r.raw_path);
                }
                let hidden = g.hidden;
                if hidden {
                    g.hidden = false;
                }
                hidden
            };
            if was_hidden {
                if let Some(w) = app.get_window(WINDOW) {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            emit_status(app);
        }
        "rec_ended" => {
            if let Some(r) = STATE.lock().unwrap().rec.as_ref() {
                if let Some(tx) = r.ended_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }
        }
        "chunk" => {
            if let Some(b64_data) = val.get("b64").and_then(|v| v.as_str()) {
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64_data) {
                    if let Some(r) = STATE.lock().unwrap().rec.as_ref() {
                        if let Ok(mut f) = r.file.lock() {
                            if f.write_all(&bytes).is_ok() {
                                r.bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                            }
                        }
                    }
                }
            }
        }
        "images" => {
            let reset = val.get("reset").and_then(|v| v.as_bool()).unwrap_or(false);
            let page_url = val.get("pageUrl").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let title = val.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let items = val.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let snapshot = {
                let mut g = STATE.lock().unwrap();
                if reset {
                    g.images.clear();
                }
                if !page_url.is_empty() {
                    g.current_url = page_url.clone();
                }
                if !title.is_empty() {
                    g.current_title = title;
                }
                for it in items {
                    let raw_u = it.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    if raw_u.is_empty() || captae_core::web_images::is_noise_image(&raw_u) {
                        continue;
                    }
                    let orig_u = captae_core::web_images::upgrade_image_url(&raw_u);
                    if g.images.iter().any(|x| x.orig_url == orig_u) {
                        continue;
                    }
                    let w = it.get("w").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    let h = it.get("h").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    let alt = it.get("alt").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    g.images.push(SniffedImage {
                        id: format!("img-{}", SEQ.fetch_add(1, Ordering::Relaxed)),
                        upgraded: orig_u != raw_u,
                        url: raw_u,
                        orig_url: orig_u,
                        width: w,
                        height: h,
                        alt,
                        page_url: page_url.clone(),
                    });
                    if g.images.len() >= 200 {
                        break;
                    }
                }
                g.images.clone()
            };
            let _ = app.emit("sniffer-images", &snapshot);
            emit_status(app);
        }
        _ => {}
    }
}

/// 启动本地随机端口二进制切片接收器（仅供本次录制会话使用，带随机 Token）
async fn start_chunk_server(
    file: Arc<Mutex<std::fs::File>>,
    bytes: Arc<AtomicU64>,
    token: String,
    cancel: CancellationToken,
    app: AppHandle,
) -> Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    tokio::spawn(async move {
        let mut last_tick = std::time::Instant::now();
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                accepted = listener.accept() => {
                    let Ok((mut sock, _)) = accepted else { continue };
                    let file = file.clone();
                    let bytes = bytes.clone();
                    let token = token.clone();
                    let app = app.clone();
                    let should_emit = last_tick.elapsed() >= std::time::Duration::from_millis(800);
                    if should_emit {
                        last_tick = std::time::Instant::now();
                    }
                    tokio::spawn(async move {
                        let mut buf = Vec::with_capacity(65536);
                        let mut tmp = [0u8; 16384];
                        let header_end;
                        loop {
                            let n = match sock.read(&mut tmp).await {
                                Ok(0) | Err(_) => return,
                                Ok(n) => n,
                            };
                            buf.extend_from_slice(&tmp[..n]);
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                header_end = pos + 4;
                                break;
                            }
                            if buf.len() > 65536 { return; }
                        }
                        let head = String::from_utf8_lossy(&buf[..header_end]);
                        let first = head.lines().next().unwrap_or("");
                        if first.starts_with("OPTIONS ") {
                            let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = sock.write_all(resp.as_bytes()).await;
                            return;
                        }
                        if !first.starts_with("POST ") || !first.contains(&format!("token={token}")) {
                            let _ = sock.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                            return;
                        }
                        let cl: usize = head
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.trim().eq_ignore_ascii_case("content-length").then(|| v.trim().parse().ok()).flatten()
                            })
                            .unwrap_or(0);
                        let mut body = buf[header_end..].to_vec();
                        while body.len() < cl && body.len() < 32 * 1024 * 1024 {
                            let n = match sock.read(&mut tmp).await {
                                Ok(0) | Err(_) => break,
                                Ok(n) => n,
                            };
                            body.extend_from_slice(&tmp[..n]);
                        }
                        if body.len() > cl && cl > 0 {
                            body.truncate(cl);
                        }
                        if !body.is_empty() {
                            if let Ok(mut f) = file.lock() {
                                if f.write_all(&body).is_ok() {
                                    bytes.fetch_add(body.len() as u64, Ordering::Relaxed);
                                }
                            }
                        }
                        let resp = "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
                        let _ = sock.write_all(resp.as_bytes()).await;
                        if should_emit {
                            emit_status(&app);
                        }
                    });
                }
            }
        }
    });
    Ok(port)
}

async fn ensure_window(app: &AppHandle, visible: bool) -> Result<tauri::Webview> {
    if let Some(wv) = app.get_webview(VIEW) {
        if let Some(w) = app.get_window(WINDOW) {
            if visible {
                let _ = w.show();
                let _ = w.set_focus();
                STATE.lock().unwrap().hidden = false;
            } else {
                let _ = w.hide();
                STATE.lock().unwrap().hidden = true;
            }
        }
        return Ok(wv);
    }

    let win = tauri::window::WindowBuilder::new(app, WINDOW)
        .title("sdown 万能嗅探浏览器")
        .visible(visible)
        .focused(visible)
        .skip_taskbar(!visible)
        .inner_size(1120.0, 760.0)
        .build()?;

    let app_nav = app.clone();
    let app_load = app.clone();
    let app_close = app.clone();
    win.on_window_event(move |ev| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
            if !CLOSING.load(Ordering::SeqCst) {
                // 录制中点关闭：自动隐藏转后台，绝不打断录制；非录制时退载并关闭
                let is_rec = STATE.lock().unwrap().rec.is_some();
                if is_rec {
                    api.prevent_close();
                    if let Some(w) = app_close.get_window(WINDOW) {
                        let _ = w.hide();
                    }
                    STATE.lock().unwrap().hidden = true;
                    emit_status(&app_close);
                } else {
                    api.prevent_close();
                    let a2 = app_close.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = close_graceful(&a2).await;
                    });
                }
            }
        }
    });

    #[allow(unused_mut)]
    let mut b = WebviewBuilder::new(VIEW, WebviewUrl::External(login::START.parse()?))
        .initialization_script(SNIFFER_INIT_SCRIPT)
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .focused(visible)
        .on_navigation(move |u| {
            if u.host_str() == Some(REPORT_HOST) {
                handle_report(&app_nav, u);
                return false;
            }
            login::may_navigate(u)
        })
        .on_page_load(move |_wv, p| {
            if matches!(p.event(), PageLoadEvent::Finished) {
                let s = p.url().as_str();
                if s.starts_with("http://") || s.starts_with("https://") {
                    STATE.lock().unwrap().current_url = s.to_string();
                    emit_status(&app_load);
                }
            }
        })
        .on_new_window(|_, _| NewWindowResponse::Deny);

    #[cfg(not(windows))]
    {
        b = b.user_agent(&captae_core::login::login_user_agent());
    }
    #[cfg(target_os = "macos")]
    {
        b = b.data_store_identifier(login::store_id());
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        b = b.data_directory(login::store_dir(app)?);
    }

    let wv = win.add_child(b, LogicalPosition::new(0.0, 0.0), LogicalSize::new(1120.0, 760.0))?;
    // 随窗口缩放同步调整内部 WebView 尺寸
    let wv_resize = wv.clone();
    let win_for_resize = win.clone();
    win.on_window_event(move |ev| {
        if let tauri::WindowEvent::Resized(_) = ev {
            if let Ok(sz) = win_for_resize.inner_size() {
                let scale = win_for_resize.scale_factor().unwrap_or(1.0);
                let _ = wv_resize.set_size(LogicalSize::new(sz.width as f64 / scale, sz.height as f64 / scale));
            }
        }
    });

    #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
    {
        let w2 = wv.clone();
        if !tokio::task::spawn_blocking(move || login::attach_blocker(&w2)).await.unwrap_or(false) {
            CLOSING.store(true, Ordering::SeqCst);
            let _ = win.destroy();
            CLOSING.store(false, Ordering::SeqCst);
            return Err(anyhow!("万能嗅探浏览器内容安全规则附加失败"));
        }
    }

    {
        let mut g = STATE.lock().unwrap();
        g.open = true;
        g.hidden = !visible;
    }
    emit_status(app);
    Ok(wv)
}

async fn close_graceful(app: &AppHandle) -> Result<()> {
    if let Some(wv) = app.get_webview(VIEW) {
        let _ = wv.eval("window.__sdownStopRec && window.__sdownStopRec();");
        if let Ok(blank) = "about:blank".parse() {
            let _ = wv.navigate(blank);
        }
    }
    if let Some(w) = app.get_window(WINDOW) {
        let _ = w.hide();
    }
    tokio::time::sleep(std::time::Duration::from_millis(350)).await;
    CLOSING.store(true, Ordering::SeqCst);
    if let Some(w) = app.get_window(WINDOW) {
        let _ = w.destroy();
    }
    CLOSING.store(false, Ordering::SeqCst);
    {
        let mut g = STATE.lock().unwrap();
        g.open = false;
        g.hidden = false;
        g.unloading = false;
        if let Some(r) = g.rec.take() {
            r.cancel.cancel();
        }
    }
    emit_status(app);
    Ok(())
}

/// 退出 App 时强制清理嗅探窗口与后台录制器
pub fn close(app: &AppHandle) {
    CLOSING.store(true, Ordering::SeqCst);
    if let Some(r) = STATE.lock().unwrap().rec.take() {
        r.cancel.cancel();
    }
    if let Some(w) = app.get_window(WINDOW) {
        let _ = w.destroy();
    }
    CLOSING.store(false, Ordering::SeqCst);
}

// ------------------------------------------------------------------ Tauri Commands

#[tauri::command]
pub async fn sniffer_open(app: AppHandle, url: String, hidden: Option<bool>) -> Result<SnifferStatus, String> {
    let raw = url.trim();
    let full = if raw.starts_with("http://") || raw.starts_with("https://") {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };
    let parsed: tauri::Url = full.parse().map_err(|e| format!("链接无效：{e}"))?;
    let is_hidden = hidden.unwrap_or(false);
    {
        let mut g = STATE.lock().unwrap();
        g.drm_blocked = false;
        g.drm_notice = None;
        g.current_url = parsed.to_string();
    }
    let wv = ensure_window(&app, !is_hidden).await.map_err(|e| e.to_string())?;
    wv.navigate(parsed).map_err(|e| format!("打开网页失败：{e}"))?;
    emit_status(&app);
    Ok(status_snapshot())
}

#[tauri::command]
pub async fn sniffer_toggle_visibility(app: AppHandle, hidden: bool) -> Result<SnifferStatus, String> {
    if let Some(w) = app.get_window(WINDOW) {
        if hidden {
            let _ = w.hide();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
        STATE.lock().unwrap().hidden = hidden;
    }
    emit_status(&app);
    Ok(status_snapshot())
}

#[tauri::command]
pub async fn sniffer_close(app: AppHandle) -> Result<SnifferStatus, String> {
    close_graceful(&app).await.map_err(|e| e.to_string())?;
    Ok(status_snapshot())
}

#[tauri::command]
pub async fn sniffer_status() -> Result<SnifferStatus, String> {
    Ok(status_snapshot())
}

#[tauri::command]
pub async fn sniffer_streams() -> Result<Vec<SniffedStream>, String> {
    Ok(STATE.lock().unwrap().streams.clone())
}

#[tauri::command]
pub async fn sniffer_clear(app: AppHandle) -> Result<(), String> {
    {
        let mut g = STATE.lock().unwrap();
        g.streams.clear();
        g.images.clear();
    }
    let _ = app.emit("sniffer-images", Vec::<SniffedImage>::new());
    emit_status(&app);
    Ok(())
}

#[tauri::command]
pub async fn sniffer_scan_images(app: AppHandle) -> Result<usize, String> {
    let wv = app.get_webview(VIEW).ok_or_else(|| "请先打开要扫描图片的网页".to_string())?;
    wv.eval("window.__sdownScanImages && window.__sdownScanImages();")
        .map_err(|e| format!("触发页面图片扫描失败：{e}"))?;
    Ok(STATE.lock().unwrap().images.len())
}

#[tauri::command]
pub async fn sniffer_images() -> Result<Vec<SniffedImage>, String> {
    Ok(STATE.lock().unwrap().images.clone())
}

/// 批量下载在万能嗅探浏览器中选中的高清原图（自动携带共享 WebKit 登录态 Cookies 与 Referer，升级 CDN 原图并 404 回退）
#[tauri::command]
pub async fn sniffer_download_images(s: State<'_, App>, image_ids: Vec<String>) -> Result<ImageBatchResult, String> {
    let (picked, page_url, title) = {
        let g = STATE.lock().unwrap();
        let list: Vec<SniffedImage> = if image_ids.is_empty() {
            g.images.clone()
        } else {
            g.images.iter().filter(|x| image_ids.contains(&x.id)).cloned().collect()
        };
        (list, g.current_url.clone(), g.current_title.clone())
    };
    if picked.is_empty() {
        return Err("没有可下载的图片，请先点击「扫描本页原图」".into());
    }
    let candidates: Vec<captae_core::web_images::WebImageCandidate> = picked
        .iter()
        .map(|im| captae_core::web_images::WebImageCandidate {
            url: im.orig_url.clone(),
            fallback_url: im.upgraded.then(|| im.url.clone()),
        })
        .collect();
    let cookies = s.core.store_cookies_for_url(&page_url).await;
    let mut auth = captae_core::login::Auth::default();
    auth.cookies = cookies;
    auth.user_agent = Some(captae_core::login::login_user_agent());
    let jar = auth.jar();

    let mut headers = BTreeMap::new();
    headers.insert("User-Agent".into(), captae_core::login::login_user_agent());
    if !page_url.is_empty() {
        headers.insert("Referer".into(), page_url.clone());
    }
    let settings = s.core.settings();
    let out_dir = if !settings.save_dir.trim().is_empty() {
        PathBuf::from(settings.save_dir.trim())
    } else {
        s.core.paths.pictures.clone()
    };
    let album_title = if title.trim().is_empty() { "网页原图".into() } else { title };
    let saved = captae_core::web_images::download_batch(
        &s.core.http(),
        &jar,
        &headers,
        &page_url,
        &album_title,
        &candidates,
        &out_dir,
        8 * 1024,
        |_, _, _| {},
    )
    .await
    .map_err(|e| e.to_string())?;

    let dir_str = saved
        .first()
        .and_then(|p| p.parent())
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| out_dir.display().to_string());
    for p in saved.iter().take(40) {
        let _ = s.core.import_file(p, None, Some(album_title.clone())).await;
    }
    Ok(ImageBatchResult { saved: saved.len(), dir: dir_str })
}

/// 一键下载嗅探浏览器抓到的媒体流（自动携带共享登录态 Cookies 与 Referer）
#[tauri::command]
pub async fn sniffer_download_stream(s: State<'_, App>, stream_id: String) -> Result<captae_core::Job, String> {
    let item = STATE
        .lock()
        .unwrap()
        .streams
        .iter()
        .find(|x| x.id == stream_id)
        .cloned()
        .ok_or_else(|| "未找到该媒体流记录".to_string())?;
    if matches!(item.kind.as_str(), "mse" | "webrtc" | "canvas") {
        return Err("该流属于非 HTTP 内存/实时流，请点击「后台静默录制」进行采集".into());
    }
    let mut headers = BTreeMap::new();
    if !item.page_url.is_empty() {
        headers.insert("Referer".into(), item.page_url.clone());
    }
    headers.insert("User-Agent".into(), captae_core::login::login_user_agent());

    // 自动读取共享 WebKit 登录存储中对应页面的 Cookies
    let cookies = s.core.store_cookies_for_url(&item.page_url).await;

    let req = AddRequest {
        url: item.url.clone(),
        page_url: Some(item.page_url.clone()),
        page_title: Some(item.title.clone()),
        headers,
        cookies,
        user_agent: Some(captae_core::login::login_user_agent()),
        origin: Some("ui".into()),
        ..Default::default()
    };
    s.core.add(req).map_err(|e| e.to_string())
}

/// 启动静默后台流录制（支持一键隐藏窗口 + 静音扬声器，完全不占屏不抢键鼠）
#[tauri::command]
pub async fn sniffer_record_start(
    app: AppHandle,
    s: State<'_, App>,
    hide_window: Option<bool>,
    silent_speakers: Option<bool>,
) -> Result<SnifferStatus, String> {
    if STATE.lock().unwrap().rec.is_some() {
        return Err("已有正在进行的后台录制任务，请先停止并保存".into());
    }
    let wv = app.get_webview(VIEW).ok_or_else(|| "请先在上方打开需要录制的网页".to_string())?;
    let tmp_dir = s.core.paths.data.join("sniffer-rec");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    let token = make_token();
    let raw_path = tmp_dir.join(format!("rec-{}.webm", now_ms()));
    let file = Arc::new(Mutex::new(std::fs::File::create(&raw_path).map_err(|e| e.to_string())?));
    let bytes = Arc::new(AtomicU64::new(0));
    let cancel = CancellationToken::new();

    let port = start_chunk_server(file.clone(), bytes.clone(), token.clone(), cancel.clone(), app.clone())
        .await
        .map_err(|e| e.to_string())?;

    let hide_on_start = hide_window.unwrap_or(true);
    let started = Arc::new(AtomicBool::new(false));
    let watchdog_cancel = cancel.clone();
    let watchdog_started = started.clone();
    let watchdog_token = token.clone();

    let title = {
        let mut g = STATE.lock().unwrap();
        let t = if g.current_title.trim().is_empty() { "后台录制流".into() } else { g.current_title.clone() };
        g.drm_blocked = false;
        g.drm_notice = None;
        g.rec = Some(RecSession {
            raw_path,
            file,
            bytes,
            started_at: now_ms(),
            mime: Arc::new(Mutex::new("video/webm".into())),
            source: Arc::new(Mutex::new("初始化中…".into())),
            title: t.clone(),
            token: token.clone(),
            port,
            hide_on_start,
            started,
            cancel,
            ended_tx: Arc::new(Mutex::new(None)),
        });
        t
    };

    let silent = silent_speakers.unwrap_or(true);
    let js = format!("window.__sdownStartRec({port}, {:?}, {});", token, if silent { "true" } else { "false" });
    if let Err(e) = wv.eval(&js) {
        if let Some(r) = STATE.lock().unwrap().rec.take() {
            r.cancel.cancel();
            let _ = std::fs::remove_file(&r.raw_path);
        }
        emit_status(&app);
        return Err(format!("无法触发页面录制：{e}"));
    }

    // 4 秒看门狗：若页面尚未就绪或未播放导致 JS 未确认 rec_started，则自动取消并恢复窗口可见性
    let watchdog_app = app.clone();
    tokio::spawn(async move {
        tokio::select! {
            _ = watchdog_cancel.cancelled() => return,
            _ = tokio::time::sleep(std::time::Duration::from_secs(4)) => {}
        }
        if !watchdog_started.load(Ordering::SeqCst) {
            let timed_out = {
                let mut g = STATE.lock().unwrap();
                if g.rec
                    .as_ref()
                    .is_some_and(|r| r.token == watchdog_token && !r.started.load(Ordering::SeqCst))
                {
                    if let Some(r) = g.rec.take() {
                        r.cancel.cancel();
                        let _ = std::fs::remove_file(&r.raw_path);
                    }
                    g.hidden = false;
                    true
                } else {
                    false
                }
            };
            if timed_out {
                if let Some(w) = watchdog_app.get_window(WINDOW) {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
                let _ = watchdog_app.emit(
                    "sniffer-rec-error",
                    "页面尚未开始播放视频或加载中，请先在嗅探窗口点击播放后再试",
                );
                emit_status(&watchdog_app);
            }
        }
    });

    tracing::info!("后台静默录制已启动：{}（端口 {}）", title, port);
    emit_status(&app);
    Ok(status_snapshot())
}

/// 停止后台静默录制 -> 使用内置 ffmpeg 封装为 faststart MP4 -> 自动入库素材库
#[tauri::command]
pub async fn sniffer_record_stop(app: AppHandle, s: State<'_, App>, close_browser: Option<bool>) -> Result<String, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let g = STATE.lock().unwrap();
        let Some(r) = g.rec.as_ref() else {
            return Err("当前没有进行中的录制任务".into());
        };
        *r.ended_tx.lock().unwrap() = Some(tx);
    }
    if let Some(wv) = app.get_webview(VIEW) {
        let _ = wv.eval("window.__sdownStopRec && window.__sdownStopRec();");
    }
    // 最多等待 3 秒让 MediaRecorder 刷出最后一片数据
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), rx).await;

    let session = STATE.lock().unwrap().rec.take().ok_or_else(|| "录制会话已结束".to_string())?;
    session.cancel.cancel();
    drop(session.file);
    emit_status(&app);

    if close_browser.unwrap_or(true) {
        let _ = close_graceful(&app).await;
    }

    let written = std::fs::metadata(&session.raw_path).map(|m| m.len()).unwrap_or(0);
    if written < 1024 {
        let _ = std::fs::remove_file(&session.raw_path);
        return Err("未采集到有效视频帧（可能尚未开始播放，或视频受 DRM 硬件保护）".into());
    }

    let settings = s.core.settings();
    let out_dir = if !settings.save_dir.trim().is_empty() {
        PathBuf::from(settings.save_dir.trim())
    } else {
        s.core.paths.movies.clone()
    };
    let _ = std::fs::create_dir_all(&out_dir);
    let stem = safe_name(&session.title);
    let final_mp4 = unique_path(out_dir.join(format!("{stem}.mp4")));

    // 优先无损重封装，失败时自动转码为通用 H.264/AAC faststart MP4
    let tb = s.core.toolbox();
    let mut remuxed = false;
    if let Ok(mut cmd) = tb.command(Tool::Ffmpeg) {
        cmd.args(["-y", "-i"])
            .arg(&session.raw_path)
            .args(["-c", "copy", "-movflags", "+faststart"])
            .arg(&final_mp4);
        if let Ok(o) = captae_core::tools::output(&mut cmd).await {
            if o.status.success() && std::fs::metadata(&final_mp4).map(|m| m.len()).unwrap_or(0) > 1024 {
                remuxed = true;
            }
        }
    }
    if !remuxed {
        let _ = std::fs::remove_file(&final_mp4);
        if let Ok(mut cmd) = tb.command(Tool::Ffmpeg) {
            cmd.args(["-y", "-i"])
                .arg(&session.raw_path)
                .args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"])
                .arg(&final_mp4);
            let out = captae_core::tools::output(&mut cmd).await.map_err(|e| format!("ffmpeg 封装失败：{e}"))?;
            if !out.status.success() {
                return Err(format!("ffmpeg 封装失败：{}", String::from_utf8_lossy(&out.stderr)));
            }
            remuxed = true;
        }
    }

    let saved_path = if remuxed {
        let _ = std::fs::remove_file(&session.raw_path);
        final_mp4
    } else {
        let fallback = unique_path(out_dir.join(format!("{stem}.webm")));
        std::fs::rename(&session.raw_path, &fallback).map_err(|e| e.to_string())?;
        fallback
    };

    let _ = s.core.import_file(&saved_path, None, Some(session.title)).await;
    Ok(saved_path.display().to_string())
}
