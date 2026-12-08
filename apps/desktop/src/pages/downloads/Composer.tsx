// 粘贴链接的输入框 + 零回车链接意图预判卡（LinkIntentCard）。
// 一个任务都没有时在页面中间，有任务时浮在列表底部（毛玻璃），是同一个组件。
// 认链接、分享口令自动提纯、?t= 时间戳预判、素材库查重、选保存格式、「下完顺手做」AI 流水线、输入 @ 选预设都在这里；加任务交给页面（onSubmit）。
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ClipboardIcon,
  ClosedCaptionIcon,
  FileVideoIcon,
  Globe02Icon,
  Image01Icon,
  PlayIcon,
  PlayListIcon,
  PlusSignIcon,
  ScissorIcon,
  Search01Icon,
  Settings02Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, type DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { ShimmerText } from "@/components/ui/shimmer-loader";
import { Spinner } from "@/components/ui/spinner";
import { joinList, t, tAny } from "@/i18n";
import { invoke } from "@/lib/bridge";
import { detect, extractUrls, normalizeUrl, siteLabel, type Detected } from "@/lib/detect";
import { bare, clock, mb } from "@/lib/format";
import { useDelayed } from "@/lib/hooks";
import { notify } from "@/lib/notify";
import { shortcut } from "@/lib/os";
import { go } from "@/lib/route";
import { getState, useApp } from "@/lib/store";
import { stepLabel } from "@/pages/agent/model";
import { Icon, IconSwap, SiteIcon, Thumb } from "@/parts";
import { openDialog } from "@/shell/actions";
import { fmtLabel, MAIN_FMTS, MORE_FMTS, type FmtChoice } from "./model";

const PRECARD_EASE = [0.23, 1, 0.32, 1] as const;

/** 输入框末尾的「@」「@抖」：要选预设 */
export const AT = /(^|\s)@\S*$/;

export type PostDlAction = "subs_bilingual" | "burn_bilingual" | "highlights";

export type PowerOpts = {
  clipRange: string;
  clipPrecise: boolean;
  engine: string;
  embedSubs: boolean | null;
  sponsorblock: string | null;
  liveFromStart: boolean | null;
  postAction: "" | PostDlAction;
};

export const EMPTY_POWER: PowerOpts = {
  clipRange: "",
  clipPrecise: false,
  engine: "auto",
  embedSubs: null,
  sponsorblock: null,
  liveFromStart: null,
  postAction: "",
};

/** 解析用户输入的时间段（如 "1:23-4:56"、"90-"）为结构化 Section */
export function parseSectionInput(raw: string, precise: boolean): { start: number; end?: number | null; precise: boolean } | null {
  const s = raw.trim().replace(/^\*/, "");
  if (!s) return null;
  const idx = s.search(/[-–—~～]/);
  if (idx < 0) return null;
  const parseT = (part: string): number | null => {
    const t = part.trim();
    if (!t) return null;
    const segs = t.split(/[:：]/).map((x) => x.trim());
    if (segs.length > 3) return null;
    let total = 0;
    for (let i = 0; i < segs.length; i++) {
      const last = i === segs.length - 1;
      if (!segs[i] || !(last ? /^\d+(\.\d+)?$/ : /^\d+$/).test(segs[i])) return null;
      const v = Number(segs[i]);
      if (!Number.isFinite(v) || (i > 0 && v >= 60)) return null;
      total = total * 60 + v;
    }
    return total;
  };
  const a = s.slice(0, idx).trim();
  const b = s.slice(idx + 1).replace(/^[-–—~～]+/, "").trim();
  const start = a ? parseT(a) : 0;
  if (start == null) return null;
  const end = !b || /^inf$/i.test(b) ? null : parseT(b);
  if (b && !/^inf$/i.test(b) && end == null) return null;
  if (end != null && end <= start) return null;
  if (start === 0 && end == null) return null;
  return { start, end, precise };
}

export const POST_DL_META: Record<PostDlAction, { menu: string; chip: string; toast: string }> = {
  subs_bilingual: {
    menu: "✦ 下完自动生成双语字幕",
    chip: "✦ 下完生成双语字幕",
    toast: "已开启一条龙流水线：下载完成后将自动为你生成双语字幕",
  },
  burn_bilingual: {
    menu: "🎬 下完自动压制双语硬字幕成片",
    chip: "🎬 下完压双语成片",
    toast: "已开启一条龙流水线：下载完成后将自动为你生成双语成片",
  },
  highlights: {
    menu: "⚡ 下完自动提炼 AI 高光切片",
    chip: "⚡ 下完提炼高光切片",
    toast: "已开启一条龙流水线：下载完成后将自动为你提炼 AI 高光切片",
  },
};

export type ProbeQuickAsset = {
  id: number;
  title: string;
  dur?: string;
  res?: string;
  fmt?: string;
  thumb?: string | null;
};

export type ProbeQuickResult = {
  normalizedUrl: string;
  timestampSec: number | null;
  existingAsset: ProbeQuickAsset | null;
  title?: string | null;
  thumb?: string | null;
  duration?: number | null;
  uploader?: string | null;
  site?: string | null;
  estSizeMb?: number | null;
};

/** 识别混有推广文案的单链接分享口令（抖音 / 小红书 / B 站 / 快手等），提纯为干净 URL */
export function sanitizeMessyPaste(raw: string): { cleanUrl: string; wasMessy: boolean } | null {
  const s = raw.trim();
  if (!s) return null;
  // 本身就是单条干净 HTTP(S) 链接（允许括号与常见查询符，不含空格或中文标点尾巴）
  if (/^https?:\/\/[^\s\u3000<>"'“”‘’，。！？；：、【】「」『』《》]+$/i.test(s)) {
    const norm = normalizeUrl(s);
    return norm ? { cleanUrl: s, wasMessy: false } : null;
  }
  const urls = extractUrls(s);
  if (urls.length === 1) {
    return { cleanUrl: urls[0], wasMessy: urls[0] !== s };
  }
  return null;
}

function parseTimeToken(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const pure = s.match(/^(\d+(?:\.\d+)?)s?$/i);
  if (pure) {
    const sec = Math.floor(Number(pure[1]));
    return sec > 0 ? sec : null;
  }
  if (/[hm]/i.test(s)) {
    const hms = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?$/i);
    if (hms && (hms[1] || hms[2] || hms[3])) {
      const total = Number(hms[1] || 0) * 3600 + Number(hms[2] || 0) * 60 + Math.floor(Number(hms[3] || 0));
      return total > 0 ? total : null;
    }
  }
  const col = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (col) {
    const total =
      col[3] != null
        ? Number(col[1]) * 3600 + Number(col[2]) * 60 + Number(col[3])
        : Number(col[1]) * 60 + Number(col[2]);
    return total > 0 ? total : null;
  }
  return null;
}

/** 客户端零延迟解析 ?t=142、&t=2m22s、&t=1h02m03s、?start=85、#t=90 等深链时间点 */
export function parseUrlTimestampSec(input: string): number | null {
  const norm = normalizeUrl(input);
  if (!norm) return null;
  try {
    const u = new URL(norm);
    for (const key of ["t", "start", "time_continue"]) {
      const parsed = parseTimeToken(u.searchParams.get(key));
      if (parsed != null) return parsed;
    }
    const sp = u.searchParams.get("start_progress");
    if (sp && /^\d+$/.test(sp)) {
      const sec = Math.floor(Number(sp) / 1000);
      if (sec > 0) return sec;
    }
    if (u.hash && u.hash.length > 1) {
      const h = u.hash.slice(1);
      const direct = h.match(/^(?:t|start)=([^&]+)/i);
      if (direct) {
        const parsed = parseTimeToken(decodeURIComponent(direct[1]));
        if (parsed != null) return parsed;
      }
      const hp = new URLSearchParams(h);
      for (const key of ["t", "start"]) {
        const parsed = parseTimeToken(hp.get(key));
        if (parsed != null) return parsed;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function formatStamp(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${r}`;
  }
  return `${String(m).padStart(2, "0")}:${r}`;
}

export function computeSliceWindow(timestampSec: number, duration?: number | null) {
  const tSec = Math.max(1, Math.floor(timestampSec));
  const startSec = Math.max(0, tSec - 15);
  const rawEnd = tSec + 45;
  const endSec = duration != null && duration > startSec + 5 ? Math.min(Math.ceil(duration), rawEnd) : rawEnd;
  const pointLabel = formatStamp(tSec);
  const startLabel = formatStamp(startSec);
  const endLabel = formatStamp(endSec);
  return {
    startSec,
    endSec,
    pointLabel,
    displayRange: `${startLabel}–${endLabel}`,
    clipRangeValue: `${startLabel}-${endLabel}`,
  };
}

export type ComposerProps = {
  value: string;
  onChange: (v: string) => void;
  fmt: FmtChoice;
  onFmt: (f: FmtChoice) => void;
  preset: string;
  onPreset: (name: string) => void;
  power: PowerOpts;
  onPower: (next: PowerOpts) => void;
  busy: boolean;
  probing?: boolean;
  sanitizedTick?: number;
  onSanitized?: () => void;
  onSubmit: () => void;
  onPaste: () => void;
  onBatchUrls?: (urls: string[]) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  autoFocus?: boolean;
};

export function Composer({
  value,
  onChange,
  fmt,
  onFmt,
  preset,
  onPreset,
  power,
  onPower,
  busy,
  probing = false,
  sanitizedTick = 0,
  onSanitized,
  onSubmit,
  onPaste,
  onBatchUrls,
  inputRef,
  autoFocus,
}: ComposerProps) {
  const presets = useApp((s) => s.presets);
  const [atOpen, setAtOpen] = useState(false);
  const [clipEditing, setClipEditing] = useState(false);
  const [cleanNotice, setCleanNotice] = useState(false);
  const clipInputRef = useRef<HTMLInputElement | null>(null);
  const cleanTimerRef = useRef<number | null>(null);
  const latest = useRef(value);
  latest.current = value;

  const flashCleanNotice = () => {
    setCleanNotice(true);
    onSanitized?.();
    if (cleanTimerRef.current != null) window.clearTimeout(cleanTimerRef.current);
    cleanTimerRef.current = window.setTimeout(() => setCleanNotice(false), 2800);
  };

  useEffect(() => {
    if (!sanitizedTick) return;
    setCleanNotice(true);
    if (cleanTimerRef.current != null) window.clearTimeout(cleanTimerRef.current);
    cleanTimerRef.current = window.setTimeout(() => setCleanNotice(false), 2800);
  }, [sanitizedTick]);

  useEffect(() => {
    if (!value.trim()) setCleanNotice(false);
  }, [value]);

  useEffect(
    () => () => {
      if (cleanTimerRef.current != null) window.clearTimeout(cleanTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!power.clipRange && busy) {
      setClipEditing(false);
    }
  }, [power.clipRange, busy]);

  const showClipChip = clipEditing || power.clipRange.trim().length > 0;
  const hasAnyChip =
    showClipChip ||
    !!power.postAction ||
    !!power.embedSubs ||
    power.sponsorblock === "remove" ||
    power.engine !== "auto" ||
    !!power.liveFromStart;

  const clean = value.replace(AT, "").trim();
  const det = clean ? detect(clean) : null;
  const canSend = !!det && !det.unsupported && !busy;
  const slow = useDelayed(busy, 300);
  const slowProbe = useDelayed(probing, 280);
  const focusInput = () => requestAnimationFrame(() => inputRef.current?.focus());

  const change = (v: string) => {
    // 空输入框直接拖入或系统菜单粘贴带口令的单条分享文案时，自动提纯为干净 URL
    if (!latest.current.trim() && v.length > 12 && /https?:\/\//i.test(v)) {
      const multi = extractUrls(v);
      if (multi.length >= 2 && onBatchUrls) {
        onBatchUrls(multi);
        return;
      }
      const res = sanitizeMessyPaste(v);
      if (res?.wasMessy) {
        onChange(res.cleanUrl);
        flashCleanNotice();
        return;
      }
    }
    // 刚打出「@」时打开预设菜单；网址里的 @（tiktok.com/@某人）前面不是空格，不算
    if (presets.length && AT.test(v) && !AT.test(latest.current)) setAtOpen(true);
    onChange(v);
  };
  const dropAt = () => {
    if (AT.test(latest.current)) onChange(latest.current.replace(AT, "").trimEnd());
  };
  const pickPreset = (name: string) => {
    onPreset(name);
    dropAt();
    focusInput();
    checkPreset(name);
  };

  const togglePostAction = (action: PostDlAction) => {
    onPower({ ...power, postAction: power.postAction === action ? "" : action });
  };

  // 预设的名字是用户自己起的（或者生成时就按当时的语言写好），原样显示
  const presetItems: DropdownMenuItem[] = [
    ...presets.map((p) => ({ label: p.name, description: t("{n}步", { n: p.steps.length }), icon: SparklesIcon, checked: preset === p.name, onSelect: () => pickPreset(p.name) })),
    ...(preset ? [{ label: t("不用预设"), icon: Cancel01Icon, divider: true, onSelect: () => onPreset("") }] : []),
    { label: t("管理预设…"), icon: Settings02Icon, divider: !preset, onSelect: () => go("agent", { tab: "presets" }) },
  ];

  return (
    <div className="cp-composer">
      <input
        ref={inputRef}
        value={value}
        onChange={(e) => change(e.target.value)}
        onPaste={(e) => {
          const text = e.clipboardData?.getData("text");
          if (!text) return;
          const urls = extractUrls(text);
          if (urls.length >= 2 && onBatchUrls) {
            e.preventDefault();
            onBatchUrls(urls);
            return;
          }
          const sanitized = sanitizeMessyPaste(text);
          if (sanitized?.wasMessy) {
            e.preventDefault();
            const trailingAt = latest.current.match(AT)?.[0] ?? "";
            onChange(sanitized.cleanUrl + trailingAt);
            flashCleanNotice();
          }
        }}
        onKeyDown={(e) => {
          // 中文输入法选字时的回车不算
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (canSend) onSubmit();
        }}
        placeholder={t("粘贴视频、音乐或图片的链接")}
        aria-label={t("链接")}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        autoFocus={autoFocus}
      />
      {hasAnyChip && (
        <div className="cp-composer-chips" aria-label="已启用的附加选项">
          {showClipChip && (
            <span className="cp-chip cp-chip-clip">
              <Icon icon={ScissorIcon} size={12} />
              <span className="lbl">截取:</span>
              <input
                ref={clipInputRef}
                className="cp-chip-input"
                value={power.clipRange}
                onChange={(e) => onPower({ ...power, clipRange: e.target.value })}
                placeholder="00:01:20-00:03:00"
                aria-label="截取时间段"
                spellCheck={false}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!power.clipRange.trim()) setClipEditing(false);
                    focusInput();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    if (!power.clipRange.trim()) setClipEditing(false);
                    focusInput();
                  }
                }}
                onBlur={() => {
                  if (!power.clipRange.trim()) setClipEditing(false);
                }}
              />
              <button
                type="button"
                className="cp-chip-x"
                style={{ width: "auto", padding: "0 6px", fontSize: 11, opacity: power.clipPrecise ? 1 : 0.72 }}
                title={power.clipPrecise ? "已启用精确到帧（会重编码，稍慢）" : "当前为关键帧秒切（极快，起点可能略提前）；点击切换精确到帧"}
                onClick={() => onPower({ ...power, clipPrecise: !power.clipPrecise })}
              >
                {power.clipPrecise ? "精确帧" : "快切"}
              </button>
              <button
                type="button"
                className="cp-chip-x"
                aria-label="取消截取片段"
                onClick={() => {
                  onPower({ ...power, clipRange: "", clipPrecise: false });
                  setClipEditing(false);
                  focusInput();
                }}
              >
                ×
              </button>
            </span>
          )}
          {power.postAction && (
            <span className="cp-chip dl-chip-post">
              <span>{POST_DL_META[power.postAction].chip}</span>
              <button
                type="button"
                className="cp-chip-x"
                aria-label="取消下完顺手做流水线"
                onClick={() => {
                  onPower({ ...power, postAction: "" });
                  focusInput();
                }}
              >
                ×
              </button>
            </span>
          )}
          {power.embedSubs && (
            <span className="cp-chip">
              <Icon icon={ClosedCaptionIcon} size={12} />
              <span>字幕</span>
              <button
                type="button"
                className="cp-chip-x"
                aria-label="取消顺便下载字幕"
                onClick={() => onPower({ ...power, embedSubs: null })}
              >
                ×
              </button>
            </span>
          )}
          {power.sponsorblock === "remove" && (
            <span className="cp-chip">
              <span>去广告</span>
              <button
                type="button"
                className="cp-chip-x"
                aria-label="取消跳过片中赞助广告"
                onClick={() => onPower({ ...power, sponsorblock: null })}
              >
                ×
              </button>
            </span>
          )}
          {power.engine === "web-images" && (
            <span className="cp-chip">
              <Icon icon={Image01Icon} size={12} />
              <span>整页原图</span>
              <button
                type="button"
                className="cp-chip-x"
                aria-label="取消抓取整页原图"
                onClick={() => onPower({ ...power, engine: "auto" })}
              >
                ×
              </button>
            </span>
          )}
          {power.engine !== "auto" && power.engine !== "web-images" && (
            <span className="cp-chip">
              <span>{power.engine}</span>
              <button
                type="button"
                className="cp-chip-x"
                aria-label="恢复默认引擎"
                onClick={() => onPower({ ...power, engine: "auto" })}
              >
                ×
              </button>
            </span>
          )}
          {power.liveFromStart && (
            <span className="cp-chip">
              <span>直播从头录</span>
              <button
                type="button"
                className="cp-chip-x"
                aria-label="取消直播从头录"
                onClick={() => onPower({ ...power, liveFromStart: null })}
              >
                ×
              </button>
            </span>
          )}
        </div>
      )}
      <div className="cp-composer-bar">
        <DropdownMenu
          side="top"
          aria-label={t("更多选项")}
          items={[
            { label: "粘贴剪贴板链接", icon: ClipboardIcon, shortcut: shortcut("V"), onSelect: onPaste },
            {
              label: "只截取其中一段…",
              icon: ScissorIcon,
              onSelect: () => {
                setClipEditing(true);
                window.setTimeout(() => clipInputRef.current?.focus(), 20);
              },
            },
            {
              label: POST_DL_META.subs_bilingual.menu,
              divider: true,
              type: "checkbox",
              checked: power.postAction === "subs_bilingual",
              onSelect: () => togglePostAction("subs_bilingual"),
            },
            {
              label: POST_DL_META.burn_bilingual.menu,
              type: "checkbox",
              checked: power.postAction === "burn_bilingual",
              onSelect: () => togglePostAction("burn_bilingual"),
            },
            {
              label: POST_DL_META.highlights.menu,
              type: "checkbox",
              checked: power.postAction === "highlights",
              onSelect: () => togglePostAction("highlights"),
            },
            {
              label: "顺便下载字幕",
              divider: true,
              type: "checkbox",
              checked: !!power.embedSubs,
              keepOpen: true,
              onSelect: () => onPower({ ...power, embedSubs: power.embedSubs ? null : true }),
            },
            {
              label: "自动跳过片中赞助广告",
              type: "checkbox",
              checked: power.sponsorblock === "remove",
              keepOpen: true,
              onSelect: () => onPower({ ...power, sponsorblock: power.sponsorblock === "remove" ? null : "remove" }),
            },
            {
              label: "抓取网页里的全部高清原图",
              type: "checkbox",
              checked: power.engine === "web-images",
              keepOpen: true,
              onSelect: () => onPower({ ...power, engine: power.engine === "web-images" ? "auto" : "web-images" }),
            },
            {
              label: "去「视频号与嗅探」里打开",
              icon: Globe02Icon,
              divider: true,
              onSelect: () => go("capture", det?.url ? { tab: "web", url: det.url, auto: "1" } : {}),
            },
            ...(presets.length ? [{ label: t("用预设…"), icon: SparklesIcon, onSelect: () => setTimeout(() => setAtOpen(true), 0) }] : []),
            { label: t("下载设置"), icon: Settings02Icon, divider: true, onSelect: () => openDialog("settings") },
          ]}
          trigger={({ triggerProps }) => <IconButton icon={PlusSignIcon} label={t("更多选项")} size="sm" title="" {...triggerProps} />}
        />
        <Hint det={det} empty={!clean} slow={slow} probing={slowProbe} cleanNotice={cleanNotice} hasPresets={presets.length > 0} />
        <div className="end">
          {presets.length > 0 && (
            <DropdownMenu
              align="end"
              side="top"
              title={t("用预设")}
              open={atOpen}
              onOpenChange={(o) => {
                setAtOpen(o);
                if (!o) {
                  dropAt();
                  focusInput();
                }
              }}
              items={presetItems}
              trigger={({ triggerProps }) =>
                preset ? (
                  <Button variant="secondary" size="sm" className="cp-pill" icon={<Icon icon={SparklesIcon} size={14} />} {...triggerProps}>
                    {preset}
                  </Button>
                ) : (
                  <Button variant="ghost" size="sm" {...triggerProps}>
                    {t("@ 预设")}
                  </Button>
                )
              }
            />
          )}
          {det?.kind === "hls" || det?.kind === "dash" ? (
            <Button variant="ghost" size="sm" disabled title={t("M3U8 读到以后再选清晰度，最后存成 MP4")}>
              {det.kind === "dash" ? "MP4 · 选清晰度" : t("读到后选清晰度")}
            </Button>
          ) : (
            <DropdownMenu
              align="end"
              side="top"
              title={t("保存成")}
              items={[
                ...MAIN_FMTS.map((k) => ({ label: fmtLabel(k), description: k === "best" ? t("推荐，哪里都能播") : undefined, checked: fmt === k, onSelect: () => onFmt(k) })),
                { label: t("其他格式"), divider: true, submenu: MORE_FMTS.map((k) => ({ label: fmtLabel(k), checked: fmt === k, onSelect: () => onFmt(k) })) },
              ]}
              trigger={({ triggerProps }) => (
                <Button variant="ghost" size="sm" iconRight={<Icon icon={ArrowDown01Icon} size={14} />} {...triggerProps}>
                  {fmtLabel(fmt)}
                </Button>
              )}
            />
          )}
          <button className="cp-send" aria-label={slow ? t("正在识别链接") : t("开始下载")} aria-busy={busy || undefined} disabled={!canSend} onClick={onSubmit}>
            <IconSwap k={slow ? "busy" : "go"}>{slow ? <Spinner size={14} /> : <Icon icon={ArrowUp02Icon} size={16} stroke={2} />}</IconSwap>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- 零回车实时链接意图浮卡 (.dl-precard) ---------------- */

export type LinkIntentCardProps = {
  url: string;
  det: Detected;
  probe: ProbeQuickResult | null;
  existingAsset: ProbeQuickAsset | null;
  timestampSec: number | null;
  busy: boolean;
  onQuickLook: (assetId: number) => void;
  onRedownload: () => void;
  onDownloadSlice: (clipRangeValue: string) => void;
  onDownloadFull: () => void;
  onDismiss: () => void;
};

export function LinkIntentCard({
  url,
  det,
  probe,
  existingAsset,
  timestampSec,
  busy,
  onQuickLook,
  onRedownload,
  onDownloadSlice,
  onDownloadFull,
  onDismiss,
}: LinkIntentCardProps) {
  const reduce = useReducedMotion();
  const shift = (px: number) => (reduce ? {} : { transform: `translateY(${px}px)` });

  const resolvedTitle = probe?.title?.trim() || existingAsset?.title?.trim() || null;
  const resolvedThumb = probe?.thumb || existingAsset?.thumb || null;
  const resolvedDur =
    probe?.duration != null && probe.duration > 0
      ? clock(probe.duration)
      : existingAsset?.dur || null;
  const resolvedUploader = probe?.uploader?.trim() || null;
  const resolvedSize = probe?.estSizeMb != null && probe.estSizeMb > 0 ? `约 ${mb(probe.estSizeMb)}` : null;
  const siteKey = probe?.site || det.site || det.host;
  const siteDisplay = tAny(siteLabel(probe?.site ?? det.site, det.url));

  const hasMetaHeader = !!(existingAsset || resolvedTitle || resolvedThumb || resolvedDur || resolvedSize || resolvedUploader);
  const slice = timestampSec != null && timestampSec > 0 ? computeSliceWindow(timestampSec, probe?.duration) : null;

  if (!hasMetaHeader && !slice) return null;

  const metaParts = [
    existingAsset?.res,
    existingAsset?.fmt,
    resolvedDur,
    resolvedSize,
  ].filter((x): x is string => !!x);

  return (
    <motion.div
      className="dl-precard"
      role="region"
      aria-label="链接智能预判"
      initial={{ opacity: 0, ...shift(8) }}
      animate={{ opacity: 1, ...shift(0) }}
      exit={{ opacity: 0, ...shift(6), transition: { duration: 0.15, ease: PRECARD_EASE } }}
      transition={{ duration: 0.2, ease: PRECARD_EASE }}
    >
      {hasMetaHeader && (
        <div className="dl-precard-main">
          <Thumb src={resolvedThumb} dur={resolvedDur ?? undefined} site={siteKey} className="cp-thumb dl-precard-thumb" />
          <div className="dl-precard-info">
            {existingAsset && (
              <div className="dl-dup-status">
                <Icon icon={CheckmarkCircle02Icon} size={13.5} />
                <span>✓ 这支视频已在素材库中</span>
              </div>
            )}
            <div className="dl-precard-title" title={resolvedTitle ?? url}>
              {resolvedTitle ?? bare(det.url)}
            </div>
            <div className="dl-precard-meta">
              <SiteIcon site={siteKey} size={12} />
              <span>{siteDisplay}</span>
              {resolvedUploader && (
                <>
                  <span className="dot">·</span>
                  <span className="up">{resolvedUploader}</span>
                </>
              )}
              {metaParts.map((item, idx) => (
                <span key={idx}>
                  <span className="dot">· </span>
                  {item}
                </span>
              ))}
            </div>
          </div>
          <IconButton icon={Cancel01Icon} label={t("不用了")} size="sm" onClick={onDismiss} />
        </div>
      )}

      {existingAsset && (
        <div className="dl-precard-dup">
          <button
            type="button"
            className="dl-act-pill dl-act-primary"
            onClick={() => onQuickLook(existingAsset.id)}
          >
            <Icon icon={PlayIcon} size={12.5} />
            <span>打开速览</span>
          </button>
          <button
            type="button"
            className="dl-act-pill"
            onClick={() => go("quotes", { asset: existingAsset.id })}
          >
            <Icon icon={Search01Icon} size={12.5} />
            <span>去搜台词</span>
          </button>
          <button
            type="button"
            className="dl-act-pill"
            onClick={() => go("subtitles", { asset: existingAsset.id })}
          >
            <Icon icon={ClosedCaptionIcon} size={12.5} />
            <span>去双语字幕</span>
          </button>
          <button
            type="button"
            className="dl-act-pill"
            onClick={() => go("studio", { asset: existingAsset.id })}
          >
            <Icon icon={SparklesIcon} size={12.5} />
            <span>去 AI 拉片</span>
          </button>
          <button
            type="button"
            className="dl-act-pill dl-act-quiet"
            disabled={busy}
            onClick={onRedownload}
          >
            仍然重下
          </button>
        </div>
      )}

      {slice && (
        <div className="dl-precard-ts">
          <div className="dl-ts-lead">
            <span className="dl-ts-spark" aria-hidden="true">✦</span>
            <span>
              检测到链接指向 <span className="dl-ts-stamp">{slice.pointLabel}</span> 精彩处
            </span>
          </div>
          <div className="dl-ts-actions">
            <button
              type="button"
              className="dl-act-pill dl-act-primary"
              disabled={busy}
              onClick={() => onDownloadSlice(slice.clipRangeValue)}
            >
              <span>✂ 只秒下前后片段 ({slice.displayRange})</span>
            </button>
            <button
              type="button"
              className="dl-act-pill"
              disabled={busy}
              onClick={onDownloadFull}
            >
              <span>下载全片</span>
            </button>
            {!hasMetaHeader && <IconButton icon={Cancel01Icon} label={t("不用了")} size="sm" onClick={onDismiss} />}
          </div>
        </div>
      )}
    </motion.div>
  );
}

/** 输入框下面那一小行：认出来是什么、会怎么下；不像链接时提醒一下。它跟着打字变，按课程的规矩不做动画，直接换 */
function Hint({
  det,
  empty,
  slow,
  probing,
  cleanNotice,
  hasPresets,
}: {
  det: Detected | null;
  empty: boolean;
  slow: boolean;
  probing: boolean;
  cleanNotice: boolean;
  hasPresets: boolean;
}) {
  let k: string;
  let tone: "warn" | undefined;
  let body: ReactNode;
  if (slow) {
    k = "busy";
    body = (
      <>
        <Spinner size={13} />
        <span>{t("正在识别链接…")}</span>
      </>
    );
  } else if (empty) {
    k = "idle";
    body = <span>{hasPresets ? t("回车开始 · 输入 @ 选预设") : t("回车开始下载")}</span>;
  } else if (!det) {
    k = "bad";
    tone = "warn";
    body = (
      <>
        <Icon icon={AlertCircleIcon} size={14} />
        <span className="note">{t("链接好像不完整，检查一下有没有复制全")}</span>
      </>
    );
  } else {
    k = det.label;
    tone = det.unsupported ? "warn" : undefined;
    body = (
      <>
        {cleanNotice && (
          <span className="dl-clean-badge">
            <Icon icon={CheckmarkCircle02Icon} size={11.5} />
            <span>已自动提取干净链接</span>
          </span>
        )}
        {det.unsupported ? (
          <Icon icon={AlertCircleIcon} size={14} />
        ) : det.site ? (
          <SiteIcon site={det.site} size={14} />
        ) : (
          <Icon icon={det.kind === "hls" || det.kind === "dash" ? PlayListIcon : det.kind === "file" ? FileVideoIcon : Globe02Icon} size={14} />
        )}
        <b>{det.label}</b>
        {probing && !det.unsupported ? (
          <ShimmerText className="cp-wait note">正在预读视频信息…</ShimmerText>
        ) : (
          <span className="note">{det.note}</span>
        )}
      </>
    );
  }
  return (
    <div className="cp-hint" data-k={k}>
      <span className="cp-hint-row" data-tone={tone}>
        {body}
      </span>
    </div>
  );
}

/** 预设里有后端认不出的步骤时，选的时候就说清楚，不要等下载完才悄悄跳过（旧界面的 preset_check） */
function checkPreset(name: string) {
  const p = getState().presets.find((x) => x.name === name);
  if (!p) return;
  invoke<boolean[]>("preset_check", { preset: p })
    .then((ok) => {
      const bad = p.steps.filter((_, k) => !ok[k]);
      // 步骤存的是中文原文，显示时按当前语言（stepLabel）
      if (bad.length) notify(t("预设里有{n}步做不了", { n: bad.length }), t("{steps}，会跳过这几步，可以在「AI 助手 › 预设」里改", { steps: joinList(bad.map(stepLabel)) }));
    })
    .catch(() => undefined);
}
