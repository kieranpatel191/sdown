// 全站播放器快捷键统一工具：保证无焦点状态下空格播停、方向键快退快进、J/K/L、M 静音、F 全屏手感一致，不误伤输入框与菜单。

export function isTypingTarget(el: EventTarget | null): boolean {
  const node = el instanceof HTMLElement ? el : null;
  if (!node) return false;
  return Boolean(node.closest("input, textarea, select, [contenteditable]"));
}

export function isMenuOrToggleTarget(el: EventTarget | null): boolean {
  const node = el instanceof HTMLElement ? el : null;
  if (!node) return false;
  return Boolean(
    node.closest(
      "[role='menu'], [role='menuitem'], [role='menuitemradio'], [role='option'], [role='checkbox'], [role='switch'], [role='slider']",
    ),
  );
}

export function hasOpenOverlay(ignoreQuickLook = false): boolean {
  if (document.querySelector("dialog[open], [role='menu'], .vc-cc-menu")) return true;
  if (!ignoreQuickLook && document.querySelector(".cp-ql-backdrop")) return true;
  return false;
}

export function toggleMediaPlay(el: HTMLMediaElement | null): boolean {
  if (!el) return false;
  if (el.paused) {
    if (Number.isFinite(el.duration) && el.duration > 0 && el.currentTime >= el.duration - 0.15) {
      el.currentTime = 0;
    }
    el.play().catch(() => undefined);
    return true;
  }
  el.pause();
  return false;
}

export function seekMediaBy(el: HTMLMediaElement | null, deltaSec: number): number | null {
  if (!el) return null;
  const max = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : el.currentTime + Math.max(0, deltaSec);
  const next = Math.max(0, Math.min(max, el.currentTime + deltaSec));
  try {
    el.currentTime = next;
  } catch {
    return null;
  }
  return next;
}

export function toggleMediaMute(el: HTMLMediaElement | null): boolean | null {
  if (!el) return null;
  el.muted = !el.muted;
  return el.muted;
}

export function toggleVideoFullscreen(el: HTMLVideoElement | null): void {
  if (!el) return;
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => undefined);
  } else if (el.requestFullscreen) {
    el.requestFullscreen().catch(() => undefined);
  } else {
    const wk = el as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    wk.webkitEnterFullscreen?.();
  }
}
