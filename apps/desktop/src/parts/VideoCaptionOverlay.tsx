// 全站统一播放器字幕叠层 + CC 切换胶囊（支持 原声 / 中文 / 英文 / 中英双语 / 英中双语 / 关闭，缺轨即点即译）
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { errText, invoke } from "@/lib/bridge";
import { notify } from "@/lib/notify";
import { openDialog } from "@/shell/actions";
import { setSettings, useApp } from "@/lib/store";
import type { Cue } from "@/pages/library/model";
import "./video-caption.css";

export type CaptionDisplayMode = "zh-en" | "en-zh" | "zh" | "en" | "orig" | "off";

const VALID_MODES: CaptionDisplayMode[] = ["zh-en", "en-zh", "zh", "en", "orig", "off"];
const CYCLE_ORDER: CaptionDisplayMode[] = ["zh-en", "zh", "en", "orig", "off"];

export function normalizeDisplayMode(raw?: string | null): CaptionDisplayMode {
  const v = (raw ?? "").trim().toLowerCase() as CaptionDisplayMode;
  return VALID_MODES.includes(v) ? v : "zh-en";
}

function hasCjk(s: string): boolean {
  return /[\u4e00-\u9fff]/.test(s);
}

function hasKana(s: string): boolean {
  return /[\u3040-\u30ff]/.test(s);
}

function hasHangul(s: string): boolean {
  return /[\uac00-\ud7af]/.test(s);
}

/** 从一条 Cue 里提取原声 / 中文 / 英文三轨（兼容老数据 \n 拼接格式与日韩第三语种） */
export function resolveCueTracks(c: Cue): { orig: string; zh: string; en: string; lang: string } {
  let orig = (c.orig ?? "").trim();
  let zh = (c.zh ?? "").trim();
  let en = (c.en ?? "").trim();
  const lang = (c.lang ?? "").trim().toLowerCase();

  if (!zh && !en) {
    const raw = (c.text ?? "").replace(/\r\n/g, "\n").trim();
    if (raw.includes("\n")) {
      const [first, ...rest] = raw
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const second = rest.join(" ");
      if (first && second) {
        const firstZh = hasCjk(first) && !hasKana(first);
        const secondZh = hasCjk(second) && !hasKana(second);
        if (firstZh && !secondZh) {
          zh = first;
          if (!hasKana(second) && !hasHangul(second) && (lang === "en" || !lang)) en = second;
          orig = orig || (lang === "zh" ? first : second);
        } else if (!firstZh && secondZh) {
          if (!hasKana(first) && !hasHangul(first) && (lang === "en" || !lang)) en = first;
          zh = second;
          orig = orig || (lang === "zh" ? second : first);
        } else {
          orig = orig || first;
        }
      }
    } else if (raw) {
      orig = orig || raw;
      if (lang === "zh" || (!lang && hasCjk(raw) && !hasKana(raw))) zh = raw;
      else if (lang === "en" || (!lang && !hasCjk(raw) && !hasKana(raw) && !hasHangul(raw) && /[a-zA-Z]/.test(raw))) en = raw;
    }
  }
  if (!orig) orig = en || zh || (c.text ?? "").trim();
  return { orig, zh, en, lang };
}

/** 根据用户选择的显示模式返回 [主行, 副行?] */
export function linesForCaptionMode(c: Cue, mode: CaptionDisplayMode): [string, string?] | null {
  if (mode === "off") return null;
  const { orig, zh, en } = resolveCueTracks(c);
  if (mode === "orig") return orig ? [orig] : null;
  if (mode === "zh") return zh ? [zh] : orig ? [orig] : null;
  if (mode === "en") return en ? [en] : orig ? [orig] : null;
  if (mode === "zh-en") {
    if (zh && en && zh !== en) return [zh, en];
    if (zh && orig && zh !== orig) return [zh, orig];
    return zh ? [zh] : orig ? [orig] : null;
  }
  if (mode === "en-zh") {
    if (en && zh && en !== zh) return [en, zh];
    if (orig && zh && orig !== zh) return [orig, zh];
    return en ? [en] : orig ? [orig] : null;
  }
  return orig ? [orig] : null;
}

const MODE_SHORT: Record<CaptionDisplayMode, string> = {
  "zh-en": "双语",
  "en-zh": "英中",
  zh: "中文",
  en: "EN",
  orig: "原声",
  off: "关",
};

type Props = {
  assetId: number;
  /** 外部传入已加载的 cues；省略时自动通过 library_cues 加载 */
  cues?: Cue[];
  /** 当前播放时间（秒） */
  currentTime: number;
  /** 紧凑模式（用于素材库小窗或台词快切预览） */
  compact?: boolean;
  /** 允许按键盘 C 键循环切换字幕模式（默认 true） */
  enableShortcut?: boolean;
  /** 是否位于 QuickLook 弹窗内（用于阻止底层与弹窗双监听同时触发两次 C 键） */
  inModal?: boolean;
  /** 字幕补全或识别完成后的回调 */
  onCuesUpdated?: (next: Cue[]) => void;
};

export function VideoCaptionOverlay({
  assetId,
  cues: externalCues,
  currentTime,
  compact = false,
  enableShortcut = true,
  inModal = false,
  onCuesUpdated,
}: Props) {
  const settings = useApp((st) => st.settings);
  const [localCues, setLocalCues] = useState<Cue[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; right: number } | null>(null);
  const [busyText, setBusyText] = useState<string | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const assetIdRef = useRef(assetId);
  assetIdRef.current = assetId;

  const mode = normalizeDisplayMode(settings?.subtitleDisplayMode);
  const hasExternalCues = externalCues !== undefined;
  const cues = externalCues ?? localCues;

  // 仅在切换素材时重置本地菜单与忙碌状态，避免父组件刷新 cues 引用时误关菜单
  useEffect(() => {
    setMenuOpen(false);
    setBusyText(null);
  }, [assetId]);

  useEffect(() => {
    if (hasExternalCues) return;
    setLocalCues([]);
    let cancelled = false;
    invoke<Cue[]>("library_cues", { id: assetId })
      .then((list) => {
        if (!cancelled && assetIdRef.current === assetId && Array.isArray(list)) setLocalCues(list);
      })
      .catch(() => {
        if (!cancelled && assetIdRef.current === assetId) setLocalCues([]);
      });
    return () => {
      cancelled = true;
    };
  }, [assetId, hasExternalCues]);

  // 计算 Portal 菜单定位（避开父容器 overflow: hidden 裁切，靠近视口底部时自动向上翻转）
  const updateMenuPos = useCallback(() => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) return;
    const estHeight = 250;
    const openUp = rect.bottom + estHeight > window.innerHeight - 12 && rect.top > estHeight;
    const top = openUp ? Math.max(8, rect.top - estHeight - 6) : Math.min(window.innerHeight - estHeight - 8, rect.bottom + 6);
    const right = Math.max(8, window.innerWidth - rect.right);
    setMenuPos({ top, right });
  }, []);

  // 点击外部、滚动或 Esc 关闭菜单
  useEffect(() => {
    if (!menuOpen) return;
    updateMenuPos();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", updateMenuPos);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", updateMenuPos);
    };
  }, [menuOpen, updateMenuPos]);

  // C 键循环切换字幕模式（忽略输入框、contentEditable、设置弹窗，并防止 QuickLook 打开时底层重复触发）
  useEffect(() => {
    if (!enableShortcut) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select, [contenteditable]")) return;
      if (document.querySelector("dialog[open]")) return;
      if (!inModal && document.querySelector(".cp-ql-backdrop")) return;
      if (e.key === "c" || e.key === "C") {
        const idx = CYCLE_ORDER.indexOf(mode);
        const next = CYCLE_ORDER[(idx + 1) % CYCLE_ORDER.length];
        setSettings({ subtitleDisplayMode: next });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enableShortcut, inModal, mode]);

  const trackStats = useMemo(() => {
    if (cues.length === 0) return { hasAny: false, hasZh: false, hasEn: false, lang: "" };
    let zhCnt = 0;
    let enCnt = 0;
    let lang = "";
    for (const c of cues) {
      const t = resolveCueTracks(c);
      if (t.zh) zhCnt++;
      if (t.en) enCnt++;
      if (!lang && t.lang) lang = t.lang;
    }
    const threshold = Math.max(1, Math.ceil(cues.length * 0.4));
    return {
      hasAny: true,
      hasZh: zhCnt >= threshold,
      hasEn: enCnt >= threshold,
      lang: lang.toUpperCase(),
    };
  }, [cues]);

  const activeCue = useMemo(() => {
    if (mode === "off" || cues.length === 0) return null;
    for (const c of cues) {
      if (currentTime >= c.start - 0.06 && currentTime <= c.end + 0.12) {
        return c;
      }
    }
    return null;
  }, [cues, currentTime, mode]);

  const lines = useMemo(
    () => (activeCue ? linesForCaptionMode(activeCue, mode) : null),
    [activeCue, mode],
  );

  const refreshCues = useCallback(
    async (reqAssetId: number) => {
      const fresh = await invoke<Cue[]>("library_cues", { id: reqAssetId }).catch(() => []);
      if (assetIdRef.current !== reqAssetId) return fresh;
      if (externalCues === undefined) setLocalCues(fresh);
      onCuesUpdated?.(fresh);
      return fresh;
    },
    [externalCues, onCuesUpdated],
  );

  const handleExtractOrig = useCallback(async () => {
    if (busyText) return;
    const reqId = assetId;
    setMenuOpen(false);
    setBusyText("正在识别原声台词…");
    try {
      await invoke("task_subtitle", {
        id: reqId,
        opts: { source: "auto", language: null, format: "srt", translate_to: null, bilingual: false, write_file: false },
        burn: false,
      });
      const fresh = await refreshCues(reqId);
      notify("原声台词已识别", `共识别 ${fresh.length} 句字幕`);
    } catch (e) {
      const msg = errText(e);
      if (msg !== "CANCELLED") notify("识别台词未完成", msg);
    } finally {
      if (assetIdRef.current === reqId) setBusyText(null);
    }
  }, [assetId, busyText, refreshCues]);

  const handleSelectMode = useCallback(
    async (next: CaptionDisplayMode) => {
      setMenuOpen(false);
      setSettings({ subtitleDisplayMode: next });
      if (next === "off" || next === "orig" || !trackStats.hasAny) return;

      const needZh = (next === "zh" || next === "zh-en" || next === "en-zh") && !trackStats.hasZh;
      const needEn = (next === "en" || next === "zh-en" || next === "en-zh") && !trackStats.hasEn;
      if (!needZh && !needEn) return;

      const reqId = assetId;
      const target = needZh && needEn ? "both" : needZh ? "zh" : "en";
      const label = target === "zh" ? "中文" : target === "en" ? "英文" : "中英双语";
      setBusyText(`正在补全${label}字幕…`);
      try {
        await invoke("task_translate_cues", { id: reqId, target });
        await refreshCues(reqId);
        notify(`${label}字幕已就绪`, "以后播放该视频将自动记住您的偏好");
      } catch (e) {
        const msg = errText(e);
        if (msg !== "CANCELLED") {
          notify(`补全${label}未完成`, msg, {
            label: "配置翻译模型",
            run: () => openDialog("settings", "ai"),
          });
        }
      } finally {
        if (assetIdRef.current === reqId) setBusyText(null);
      }
    },
    [assetId, refreshCues, trackStats],
  );

  const items: { id: CaptionDisplayMode; label: string; needFill?: boolean }[] = [
    { id: "off", label: "关闭字幕" },
    { id: "orig", label: trackStats.lang ? `原声（${trackStats.lang}）` : "原声" },
    { id: "zh", label: "仅中文", needFill: trackStats.hasAny && !trackStats.hasZh },
    { id: "en", label: "仅英文", needFill: trackStats.hasAny && !trackStats.hasEn },
    { id: "zh-en", label: "中英双语（中上英下）", needFill: trackStats.hasAny && (!trackStats.hasZh || !trackStats.hasEn) },
    { id: "en-zh", label: "英中双语（英上中下）", needFill: trackStats.hasAny && (!trackStats.hasZh || !trackStats.hasEn) },
  ];

  return (
    <div className="vc-layer" data-compact={compact ? "true" : undefined}>
      <div ref={anchorRef} className="vc-cc-anchor" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="vc-cc-btn"
          data-active={mode !== "off" && trackStats.hasAny ? "true" : undefined}
          title="切换字幕语言（快捷键 C）"
          onClick={() => setMenuOpen((v) => !v)}
        >
          <span className="vc-cc-tag">CC</span>
          <span>{busyText ? "补全中…" : MODE_SHORT[mode]}</span>
        </button>

        {menuOpen &&
          menuPos &&
          createPortal(
            <div
              ref={menuRef}
              className="vc-cc-menu"
              role="menu"
              aria-label="字幕语言选择"
              style={{ top: menuPos.top, right: menuPos.right }}
              onClick={(e) => e.stopPropagation()}
            >
              {!trackStats.hasAny ? (
                <>
                  <button
                    type="button"
                    className="vc-cc-item"
                    disabled={!!busyText}
                    onClick={handleExtractOrig}
                  >
                    <span>✦ 识别原声字幕</span>
                  </button>
                  <div className="vc-cc-sep" />
                  <div className="vc-cc-hint">识别后可自由切原声 / 中 / 英 / 双语</div>
                </>
              ) : (
                <>
                  {items.map((it) => (
                    <button
                      key={it.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={mode === it.id}
                      className="vc-cc-item"
                      data-selected={mode === it.id ? "true" : undefined}
                      disabled={!!busyText}
                      onClick={() => handleSelectMode(it.id)}
                    >
                      <span>{it.label}</span>
                      {it.needFill ? (
                        <span className="vc-cc-badge">✦ 补全</span>
                      ) : mode === it.id ? (
                        <span className="vc-cc-check">✓</span>
                      ) : null}
                    </button>
                  ))}
                  <div className="vc-cc-sep" />
                  <div className="vc-cc-hint">按 C 键循环切换 · 全局记住偏好</div>
                </>
              )}
            </div>,
            document.body,
          )}
      </div>

      {busyText && <div className="vc-busy-pill">{busyText}</div>}

      {lines && (
        <div className="vc-caption-box" aria-live="off">
          <p className="vc-line-primary">{lines[0]}</p>
          {lines[1] && <p className="vc-line-secondary">{lines[1]}</p>}
        </div>
      )}
    </div>
  );
}
