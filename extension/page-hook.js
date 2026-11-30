/* 跑在网页自己的环境里（MAIN world）：
 * 1. 监听「复制链接」按钮（navigator.clipboard.writeText / execCommand('copy')）
 * 2. 猫抓式轻量化深度媒体嗅探：监听 fetch / XHR 动态生成的 .m3u8 / .mpd / .mp4 流与 MSE MediaSource，
 *    通过 window.postMessage 上报给 content.js，不修改页面行为、不碰商业 DRM。 */
(() => {
  if (window.__captaeHook) return;
  window.__captaeHook = true;
  const tell = text => {
    try {
      if (typeof text === 'string' && text.length < 2048 && /^\s*https?:\/\//.test(text)) window.postMessage({ __captae: 'copy', text: text.trim() }, '*');
    } catch { /* 不影响网页 */ }
  };
  const seen = new Set();
  const tellStream = (url, mime) => {
    try {
      const abs = new URL(String(url || ''), location.href).href;
      if (!/^https?:\/\//.test(abs)) return;
      const low = abs.toLowerCase();
      const m = String(mime || '').toLowerCase();
      const hit = low.includes('.m3u8') || low.includes('.mpd') || m.includes('mpegurl') || m.includes('dash+xml') || /\.(mp4|webm|flv)(\?|#|$)/.test(low);
      if (!hit || seen.has(abs)) return;
      seen.add(abs);
      window.postMessage({ __captae: 'sniff', url: abs, mime: m }, '*');
    } catch {}
  };
  const cb = navigator.clipboard;
  if (cb && cb.writeText) {
    const orig = cb.writeText;
    cb.writeText = function (text) { tell(text); return orig.apply(this, arguments); };
  }
  const exec = Document.prototype.execCommand;
  Document.prototype.execCommand = function (cmd) {
    if (String(cmd).toLowerCase() === 'copy') {
      try {
        const a = document.activeElement;
        const text = a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && typeof a.selectionStart === 'number'
          ? a.value.slice(a.selectionStart, a.selectionEnd)
          : String(document.getSelection() || '');
        tell(text);
      } catch { /* 不影响网页 */ }
    }
    return exec.apply(this, arguments);
  };
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      if (u) tellStream(u, '');
      return origFetch.apply(this, arguments).then(r => {
        try {
          if (r && r.headers) tellStream(r.url || u, r.headers.get('content-type') || '');
        } catch {}
        return r;
      });
    };
  }
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (_m, u) {
    if (u) tellStream(u, '');
    return origOpen.apply(this, arguments);
  };
})();
