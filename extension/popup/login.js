(() => {
  const token = (location.hash || '').replace(/^#/, '').trim();
  const titleEl = document.getElementById('title');
  const subEl = document.getElementById('sub');
  const errEl = document.getElementById('err');
  const spinEl = document.getElementById('spin');

  function showError(msg) {
    if (spinEl) spinEl.hidden = true;
    if (titleEl) titleEl.textContent = '这次浏览器登录已结束';
    if (subEl) subEl.textContent = '请回到 sdown 的登录窗口重新点击「在浏览器里登录」。';
    if (errEl) {
      errEl.textContent = msg;
      errEl.hidden = false;
    }
  }

  if (!token) {
    showError('缺少一次性登录令牌');
    return;
  }

  chrome.runtime.sendMessage({ t: 'login-begin', token }, (res) => {
    if (chrome.runtime.lastError) {
      showError(chrome.runtime.lastError.message || '无法连接 sdown 插件后台');
      return;
    }
    if (!res || !res.ok || !res.v || !res.v.url) {
      showError((res && res.e) || '未能从本机 sdown 获取登录地址');
      return;
    }
    let target;
    try {
      target = new URL(res.v.url);
    } catch {
      showError('登录跳转地址格式无效');
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      showError('不支持的登录跳转地址');
      return;
    }
    location.replace(target.href);
  });
})();
