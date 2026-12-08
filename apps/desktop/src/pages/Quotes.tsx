// 台词快切页（#/quotes）：跨视频搜台词秒定位、前后文微调与多视频金句混剪工作台。
// 遵循 Captae 第二版界面规范（docs/design/README.md）与动效规范（docs/MOTION.md）。
import {
  Cancel01Icon,
  ClosedCaptionIcon,
  Copy01Icon,
  Download04Icon,
  FileVideoIcon,
  GitMergeIcon,
  Image02Icon,
  MusicNote01Icon,
  PlayIcon,
  ScissorIcon,
  Search01Icon,
  SquareArrowUpRight02Icon,
} from "@hugeicons/core-free-icons";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, type SelectOption } from "@/components/ui/select";
import { ShimmerText } from "@/components/ui/shimmer-loader";
import { TextField } from "@/components/ui/text-field";
import { Tooltip } from "@/components/ui/tooltip";
import { tAny } from "@/i18n";
import { errText, fileSrc, invoke, native, platform } from "@/lib/bridge";
import {
  copyFilesToClipboardWithToast,
  exportFcpxmlFile,
  renderQuoteShareCardPng,
  saveOrCopyDataUrlPng,
} from "@/lib/fcpxml";
import { clock } from "@/lib/format";
import { useDelayed, useWideEnough } from "@/lib/hooks";
import { notify } from "@/lib/notify";
import { modKey, shortcut } from "@/lib/os";
import {
  hasOpenOverlay,
  isMenuOrToggleTarget,
  isTypingTarget,
  seekMediaBy,
  toggleMediaMute,
  toggleMediaPlay,
} from "@/lib/playerKeys";
import { getPref, setPref } from "@/lib/prefs";
import { clearParams, go, useRoute } from "@/lib/route";
import { onEvent } from "@/lib/store";
import { Icon, SiteIcon, TipIcon } from "@/parts";
import { VideoCaptionOverlay } from "@/parts/VideoCaptionOverlay";
import { siteKey, siteName, type Asset, type Cue, type CueHit, type LibPage, type NewFile } from "@/pages/library/model";
import { Topbar } from "@/shell/Topbar";
import "./quotes/quotes.css";

const EASE = [0.23, 1, 0.32, 1] as const;

const SWAP = {
  hide: { opacity: 0 },
  show: (instant: boolean) => ({ opacity: 1, transition: { duration: instant ? 0 : 0.12, ease: EASE } }),
  gone: (instant: boolean) => ({ opacity: 0, transition: { duration: instant ? 0 : 0.12, ease: EASE } }),
};

const QUICK_TRY_WORDS = ["森林", "寻找", "过去", "蝴蝶", "科学", "早上好"] as const;

type PadOption = "2" | "3" | "5" | "0";

const PAD_OPTIONS: { value: PadOption; label: string }[] = [
  { value: "2", label: "±2s" },
  { value: "3", label: "±3s（推荐）" },
  { value: "5", label: "±5s" },
  { value: "0", label: "仅原句" },
];

type QuoteItem = {
  key: string;
  asset: Asset;
  startS: number;
  endS: number;
  text: string;
};

type QuoteGroup = {
  asset: Asset;
  cues: QuoteItem[];
  totalCues: number;
};

type SessionClip = {
  id: string;
  assetId: number;
  path: string;
  sourceAssetId?: number;
  title: string;
  quote: string;
  rangeLabel: string;
  durLabel: string;
  isSupercut?: boolean;
};

type PosterTarget = {
  asset: Asset;
  startS: number;
  text: string;
};

/** 拆分单条台词为中英双行对照（用于生成 Criterion / Cinema 台词海报卡） */
function splitQuoteForPoster(raw: string): { primary: string; secondary: string } {
  const cleaned = String(raw ?? "").replace(/\r\n/g, "\n").trim();
  if (!cleaned) return { primary: "", secondary: "" };
  if (cleaned.includes("\n")) {
    const lines = cleaned.split("\n").map((s) => s.trim()).filter(Boolean);
    return { primary: lines[0] ?? "", secondary: lines.slice(1).join(" ") };
  }
  if (cleaned.includes(" / [EN] ")) {
    const [zh, en] = cleaned.split(" / [EN] ");
    return { primary: zh.trim(), secondary: (en ?? "").trim() };
  }
  const cjkEn = cleaned.match(/^([\s\S]*?[\u4e00-\u9fff][”’"']*[。！？!?]+)\s*([A-Z][\x20-\x7E]{3,})$/);
  if (cjkEn) {
    return { primary: cjkEn[1].trim(), secondary: cjkEn[2].trim() };
  }
  return { primary: cleaned, secondary: "" };
}

/** 会话级快切历史：切页去素材库或智剪拉片再回来仍保留 */
let savedSessionClips: SessionClip[] = [];

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 01:18 或 1:02:03（始终保持两位分钟，方便上下行时间码严格对齐） */
function fmtMmss(sec?: number | null): string {
  const s = Math.max(0, Math.floor(Number(sec ?? 0)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${r}`;
  return `${String(m).padStart(2, "0")}:${r}`;
}

/** 01:15.0（用于微调裁切尺的十分之一秒精度显示） */
function fmtTenth(sec?: number | null): string {
  const safe = Math.max(0, round1(Number(sec ?? 0)));
  const whole = Math.floor(safe);
  const tenth = Math.round((safe - whole) * 10) % 10;
  return `${fmtMmss(whole)}.${tenth}`;
}

function makeCueKey(assetId: number, startS: number, endS: number): string {
  return `${assetId}:${startS.toFixed(2)}-${endS.toFixed(2)}`;
}

/** 按全局余量与原素材总时长计算安全切片区间 */
function calcSliceBounds(asset: Asset, startS: number, endS: number, padSec: number): { start: number; end: number } {
  const maxDur = asset.durS && asset.durS > 0 ? asset.durS : null;
  const rawStart = Math.max(0, round1(startS - padSec));
  const rawEnd = round1(Math.max(rawStart + 0.5, endS + padSec));
  const clampedEnd = maxDur != null ? Math.min(maxDur, Math.max(0.5, rawEnd)) : rawEnd;
  const clampedStart = Math.max(0, Math.min(rawStart, round1(clampedEnd - 0.3)));
  return { start: clampedStart, end: Math.max(round1(clampedStart + 0.3), clampedEnd) };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedText(text: string, needle: string): ReactNode {
  const q = needle.trim();
  if (!q) return text;
  const tokens = q.split(/\s+/).filter(Boolean).map(escapeRegExp);
  if (!tokens.length) return text;
  const re = new RegExp(`(${tokens.join("|")})`, "gi");
  const parts = text.split(re);
  if (parts.length <= 1) return text;
  const lowerTokens = new Set(q.split(/\s+/).filter(Boolean).map((x) => x.toLowerCase()));
  return parts.map((part, idx) =>
    lowerTokens.has(part.toLowerCase()) ? (
      <mark key={idx} className="qt-mark">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

function isStreamableMedia(a: Asset): boolean {
  return a.exists && (a.type === "video" || a.type === "audio");
}

/** Linux WebKitGTK 通过 media_src 获取本地流地址；macOS/Windows 直接使用 fileSrc */
function usePlayableSrc(path: string, want: boolean): string {
  const direct = platform !== "linux" || !native;
  const [src, setSrc] = useState("");
  useEffect(() => {
    if (direct || !want) return;
    let alive = true;
    setSrc("");
    invoke<string>("media_src", { path })
      .then((u) => alive && setSrc(u))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [direct, want, path]);
  return direct ? fileSrc(path) : src;
}

function Live({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  return <div inert={!present || undefined}>{children}</div>;
}

export function Quotes() {
  const route = useRoute();
  const reduce = useReducedMotion();

  const mainRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const cuesCacheRef = useRef<Map<number, Cue[]>>(new Map());

  const [padOpt, setPadOpt] = useState<PadOption>(() => {
    const saved = String(getPref<string>("quotePad", "3"));
    return saved === "2" || saved === "3" || saved === "5" || saved === "0" ? saved : "3";
  });
  const padSec = Number(padOpt);

  const [assetFilter, setAssetFilter] = useState<string>("all");
  const [query, setQuery] = useState<string>("");
  const [debouncedQuery, setDebouncedQuery] = useState<string>("");

  const [allAssets, setAllAssets] = useState<Asset[]>([]);
  const [initialLoaded, setInitialLoaded] = useState(false);

  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<Record<string, CueHit[]>>({});
  const [searchAssets, setSearchAssets] = useState<Asset[]>([]);

  const [browseLoading, setBrowseLoading] = useState(false);
  const [cuesVersion, setCuesVersion] = useState(0);
  const [expandedGroups, setExpandedGroups] = useState<Record<number, boolean>>({});

  const [activeItem, setActiveItem] = useState<QuoteItem | null>(null);
  const [instantSwap, setInstantSwap] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [seekSeq, setSeekSeq] = useState(0);

  // 多选状态（支持跨任意视频勾选多句台词）
  const [pickedMap, setPickedMap] = useState<Map<string, QuoteItem>>(() => new Map());

  // 单条与批量操作进度
  const [cuttingKey, setCuttingKey] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState<"trim" | "supercut" | null>(null);
  const [batchProgress, setBatchProgress] = useState<string>("");
  const [exportingFcpx, setExportingFcpx] = useState(false);

  // 台词海报卡生成弹窗状态
  const [posterTarget, setPosterTarget] = useState<PosterTarget | null>(null);
  const [posterTheme, setPosterTheme] = useState<"paper" | "cinema">("paper");
  const [posterUrl, setPosterUrl] = useState<string>("");
  const [posterBusy, setPosterBusy] = useState(false);
  const [posterSaving, setPosterSaving] = useState(false);

  // 补全未识别索引状态
  const [transcribingAll, setTranscribingAll] = useState(false);
  const [transcribeProg, setTranscribeProg] = useState<{ cur: number; total: number; title: string } | null>(null);

  // 本次会话快切历史
  const [sessionClips, setSessionClips] = useState<SessionClip[]>(() => savedSessionClips);

  const pushSessionClip = useCallback((clip: SessionClip) => {
    setSessionClips((prev) => {
      const next = [clip, ...prev.filter((x) => x.assetId !== clip.assetId)].slice(0, 20);
      savedSessionClips = next;
      return next;
    });
  }, []);

  const wide = useWideEnough(
    mainRef,
    900,
    [],
    () => innerWidth - 16 - (innerWidth <= 760 || getPref("sideOff", false) ? 0 : 244) >= 900,
  );

  // 处理路由跳转参数：#/quotes?q=... / ?asset=... / ?focus=1
  useEffect(() => {
    if (route.page !== "quotes") return;
    const p = route.params;
    const hasQ = p.has("q");
    const hasAsset = p.has("asset");
    const hasFocus = p.has("focus");
    if (!hasQ && !hasAsset && !hasFocus) return;

    if (hasQ) {
      const nextQ = p.get("q") ?? "";
      setQuery(nextQ);
      setDebouncedQuery(nextQ);
    }
    if (hasAsset) {
      const rawId = Number(p.get("asset"));
      if (Number.isFinite(rawId) && rawId > 0) {
        setAssetFilter(String(rawId));
      }
    }
    if (hasFocus || hasQ) {
      requestAnimationFrame(() => {
        searchRef.current?.focus();
        searchRef.current?.select();
      });
    }
    clearParams();
  }, [route]);

  // 180ms 搜索防抖（清空输入时立即归零，瞬时回到默认台词流）
  useEffect(() => {
    if (!query.trim()) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  // 读取全库前 120 条素材，统计已建立台词索引与未识别的音视频
  const loadOverview = useCallback(async () => {
    try {
      const res = await invoke<LibPage>("library_query", { q: { limit: 120, offset: 0 } });
      setAllAssets(res.items);
    } catch {
      // 忽略离线或空态异常
    } finally {
      setInitialLoaded(true);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
    return onEvent("library", () => {
      void loadOverview();
    });
  }, [loadOverview]);

  const mediaAssets = useMemo(
    () => allAssets.filter((a) => a.exists && (a.type === "video" || a.type === "audio")),
    [allAssets],
  );
  const indexedAssets = useMemo(() => mediaAssets.filter((a) => a.has_transcript), [mediaAssets]);
  const untranscribed = useMemo(() => mediaAssets.filter((a) => !a.has_transcript), [mediaAssets]);

  // 若筛选的单个素材已被移除，自动回退至全部
  useEffect(() => {
    if (assetFilter === "all" || !initialLoaded) return;
    if (!indexedAssets.some((a) => String(a.id) === assetFilter)) {
      setAssetFilter("all");
    }
  }, [assetFilter, indexedAssets, initialLoaded]);

  // 确保某个素材的完整字幕轨加载进缓存
  const ensureCues = useCallback(async (assetId: number, force = false): Promise<Cue[]> => {
    if (!force && cuesCacheRef.current.has(assetId)) {
      return cuesCacheRef.current.get(assetId)!;
    }
    try {
      const list = await invoke<Cue[]>("library_cues", { id: assetId });
      cuesCacheRef.current.set(assetId, list);
      setCuesVersion((v) => v + 1);
      return list;
    } catch {
      return [];
    }
  }, []);

  // 默认浏览态（q 为空）：自动拉取最近 6 个已索引素材（或当前筛选素材）的台词流
  const browseTargets = useMemo(() => {
    if (assetFilter !== "all") {
      return indexedAssets.filter((a) => String(a.id) === assetFilter);
    }
    return indexedAssets.slice(0, 6);
  }, [indexedAssets, assetFilter]);

  useEffect(() => {
    if (debouncedQuery.trim()) return;
    const missing = browseTargets.filter((a) => !cuesCacheRef.current.has(a.id));
    if (!missing.length) return;
    let alive = true;
    setBrowseLoading(true);
    Promise.all(missing.map((a) => invoke<Cue[]>("library_cues", { id: a.id }).then((c) => [a.id, c] as const).catch(() => [a.id, [] as Cue[]] as const)))
      .then((pairs) => {
        if (!alive) return;
        for (const [id, cues] of pairs) {
          cuesCacheRef.current.set(id, cues);
        }
        setCuesVersion((v) => v + 1);
      })
      .finally(() => {
        if (alive) setBrowseLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [debouncedQuery, browseTargets]);

  // 搜索态：通过 library_query 跨全库检索 cueHits
  const runSearch = useCallback(async (rawText: string) => {
    const text = rawText.trim();
    if (!text) {
      setSearchHits({});
      setSearchAssets([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    try {
      const res = await invoke<LibPage>("library_query", { q: { q: text, limit: 80, offset: 0 } });
      setSearchAssets(res.items);
      setSearchHits(res.cueHits ?? {});
    } catch {
      setSearchAssets([]);
      setSearchHits({});
    } finally {
      setSearching(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const text = debouncedQuery.trim();
    if (!text) {
      setSearchHits({});
      setSearchAssets([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    invoke<LibPage>("library_query", { q: { q: text, limit: 80, offset: 0 } })
      .then(async (res) => {
        if (!alive) return;
        const hits = res.cueHits ?? {};
        const knownIds = new Set<number>([...allAssets.map((a) => a.id), ...res.items.map((a) => a.id)]);
        const missingIds = Object.keys(hits)
          .map(Number)
          .filter((id) => Number.isFinite(id) && id > 0 && !knownIds.has(id));
        const extra: Asset[] = missingIds.length
          ? (
              await Promise.all(
                missingIds.map((id) => invoke<Asset | null>("library_get", { id }).catch(() => null)),
              )
            ).filter((x): x is Asset => Boolean(x))
          : [];
        if (!alive) return;
        setSearchAssets([...res.items, ...extra]);
        setSearchHits(hits);
      })
      .catch(() => {
        if (!alive) return;
        setSearchAssets([]);
        setSearchHits({});
      })
      .finally(() => {
        if (alive) setSearching(false);
      });
    return () => {
      alive = false;
    };
  }, [debouncedQuery, allAssets]);

  const isSearchMode = debouncedQuery.trim().length > 0;
  const slowLoading = useDelayed(searching || browseLoading || !initialLoaded, 300);

  // 组装展示分组（搜索命中态 vs 默认最近台词流浏览态）
  const groups: QuoteGroup[] = useMemo(() => {
    void cuesVersion;
    if (isSearchMode) {
      const assetMap = new Map<number, Asset>();
      for (const a of allAssets) assetMap.set(a.id, a);
      for (const a of searchAssets) assetMap.set(a.id, a);

      const out: QuoteGroup[] = [];
      for (const [idStr, hits] of Object.entries(searchHits)) {
        if (!hits?.length) continue;
        if (assetFilter !== "all" && idStr !== assetFilter) continue;
        const a = assetMap.get(Number(idStr));
        if (!a || !isStreamableMedia(a)) continue;
        const cues: QuoteItem[] = hits.map((h) => ({
          key: makeCueKey(a.id, h.startS, h.endS),
          asset: a,
          startS: h.startS,
          endS: h.endS,
          text: h.text,
        }));
        out.push({ asset: a, cues, totalCues: cues.length });
      }
      out.sort((x, y) => y.asset.created_at - x.asset.created_at);
      return out;
    }

    const out: QuoteGroup[] = [];
    for (const a of browseTargets) {
      const rawCues = cuesCacheRef.current.get(a.id) ?? [];
      if (!rawCues.length) continue;
      const expanded = Boolean(expandedGroups[a.id]) || assetFilter !== "all";
      const limit = expanded ? rawCues.length : 8;
      const cues: QuoteItem[] = rawCues.slice(0, limit).map((c) => ({
        key: makeCueKey(a.id, c.start, c.end),
        asset: a,
        startS: c.start,
        endS: c.end,
        text: c.text,
      }));
      out.push({ asset: a, cues, totalCues: rawCues.length });
    }
    return out;
  }, [isSearchMode, cuesVersion, allAssets, searchAssets, searchHits, assetFilter, browseTargets, expandedGroups]);

  const flatVisibleItems = useMemo(() => groups.flatMap((g) => g.cues), [groups]);

  const totalHits = useMemo(() => groups.reduce((sum, g) => sum + g.cues.length, 0), [groups]);
  const matchedAssetCount = groups.length;

  // 宽屏首次有台词时，默认选中第一句让右侧预览工作台即刻就绪
  useEffect(() => {
    if (!flatVisibleItems.length) return;
    if (!activeItem) {
      setActiveItem(flatVisibleItems[0]);
      void ensureCues(flatVisibleItems[0].asset.id);
      return;
    }
    // 保持 activeItem 的 asset 引用同步最新状态
    const freshAsset = allAssets.find((x) => x.id === activeItem.asset.id);
    if (freshAsset && freshAsset !== activeItem.asset) {
      setActiveItem((prev) => (prev ? { ...prev, asset: freshAsset } : null));
    }
  }, [flatVisibleItems, activeItem, allAssets, ensureCues]);

  const handleSelectQuote = useCallback(
    (item: QuoteItem, how: "mouse" | "key" = "mouse", openSheetOnNarrow = true) => {
      setActiveItem(item);
      setInstantSwap(how === "key");
      setSeekSeq((n) => n + 1);
      void ensureCues(item.asset.id);
      if (!wide && openSheetOnNarrow) {
        setSheetOpen(true);
      }
    },
    [wide, ensureCues],
  );

  const togglePick = useCallback((item: QuoteItem) => {
    setPickedMap((prev) => {
      const next = new Map(prev);
      if (next.has(item.key)) next.delete(item.key);
      else next.set(item.key, item);
      return next;
    });
  }, []);

  const clearPicks = useCallback(() => {
    setPickedMap(new Map());
  }, []);

  const pickedCues = useMemo(() => [...pickedMap.values()], [pickedMap]);
  const uniqueVideoCount = useMemo(() => new Set(pickedCues.map((c) => c.asset.id)).size, [pickedCues]);
  const pickedVideoCues = useMemo(() => pickedCues.filter((c) => c.asset.type === "video"), [pickedCues]);

  const allVisiblePicked = useMemo(
    () => flatVisibleItems.length > 0 && flatVisibleItems.every((it) => pickedMap.has(it.key)),
    [flatVisibleItems, pickedMap],
  );

  const togglePickAllVisible = useCallback(() => {
    setPickedMap((prev) => {
      const next = new Map(prev);
      if (allVisiblePicked) {
        for (const it of flatVisibleItems) next.delete(it.key);
      } else {
        for (const it of flatVisibleItems) next.set(it.key, it);
      }
      return next;
    });
  }, [allVisiblePicked, flatVisibleItems]);

  // 键盘快捷键：⌘F 搜索聚焦、Esc 清空多选或收起窄屏浮卡、上下方向键切换台词行
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (route.page !== "quotes") return;
      const el = e.target as HTMLElement | null;
      const typing = Boolean(el?.closest("input, textarea, select, [contenteditable]"));
      const inDialog = Boolean(el?.closest("dialog"));
      if (inDialog) return;

      if (modKey(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }

      if (e.key === "Escape") {
        if (!wide && sheetOpen) {
          e.preventDefault();
          setSheetOpen(false);
          return;
        }
        if (!typing && pickedMap.size > 0) {
          e.preventDefault();
          clearPicks();
          return;
        }
      }

      if (!typing && e.key === " " && activeItem) {
        if (!el?.closest("button, a, [role='button'], [role='checkbox'], [popover], [role='menu']")) {
          e.preventDefault();
          if (e.shiftKey) {
            window.dispatchEvent(
              new CustomEvent("sdown-quicklook", {
                detail: { assetId: activeItem.asset.id, startS: activeItem.startS },
              }),
            );
          } else {
            window.dispatchEvent(new CustomEvent("sdown-quotes-toggle-play"));
          }
          return;
        }
      }

      if (!typing && (e.key === "ArrowDown" || e.key === "ArrowUp") && flatVisibleItems.length > 0) {
        e.preventDefault();
        const curIdx = activeItem ? flatVisibleItems.findIndex((x) => x.key === activeItem.key) : -1;
        const nextIdx =
          e.key === "ArrowDown"
            ? Math.min(flatVisibleItems.length - 1, curIdx + 1)
            : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
        const target = flatVisibleItems[nextIdx];
        if (target) handleSelectQuote(target, "key", false);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [route.page, wide, sheetOpen, pickedMap.size, clearPicks, flatVisibleItems, activeItem, handleSelectQuote]);

  const handlePadChange = useCallback((val: string) => {
    const next = (val === "2" || val === "3" || val === "5" || val === "0" ? val : "3") as PadOption;
    setPadOpt(next);
    setPref("quotePad", next);
  }, []);

  const applyQuickWord = useCallback((word: string) => {
    setQuery(word);
    setDebouncedQuery(word);
    searchRef.current?.focus();
  }, []);

  // 单条秒切
  const sliceOneQuote = useCallback(
    async (asset: Asset, start: number, end: number, quoteText: string, busyKey?: string) => {
      if (cuttingKey || batchBusy) return;
      const key = busyKey ?? makeCueKey(asset.id, start, end);
      setCuttingKey(key);
      try {
        const res = await invoke<NewFile>("task_trim", {
          id: asset.id,
          opts: { start, end, precise: false, mute: false, replace_audio: null },
        });
        if (res?.assetId) {
          const dur = Math.max(0.3, round1(end - start));
          const rangeLabel = `${fmtMmss(start)}–${fmtMmss(end)}`;
          pushSessionClip({
            id: `${res.assetId}-${Date.now()}`,
            assetId: res.assetId,
            path: res.path,
            sourceAssetId: asset.id,
            title: asset.title,
            quote: quoteText,
            rangeLabel,
            durLabel: `${dur.toFixed(1)}s`,
          });
          notify("台词片段已切出入库", `${asset.title} · ${rangeLabel}`, {
            label: "复制视频文件",
            run: () => {
              void copyFilesToClipboardWithToast(
                [res.path],
                "已复制切片视频文件",
                "可直接 ⌘V 粘贴进剪映、Final Cut Pro 或微信",
              );
            },
          });
        }
      } catch (e) {
        notify("切出台词片段失败", errText(e));
      } finally {
        setCuttingKey(null);
      }
    },
    [cuttingKey, batchBusy, pushSessionClip],
  );

  // 批量切出全部勾选台词入库
  const handleBatchTrim = useCallback(async () => {
    if (!pickedCues.length || batchBusy || cuttingKey) return;
    setBatchBusy("trim");
    let okCount = 0;
    let lastAssetId: number | null = null;
    try {
      for (let i = 0; i < pickedCues.length; i++) {
        const item = pickedCues[i];
        setBatchProgress(`正在切出 ${i + 1}/${pickedCues.length} 段…`);
        const { start, end } = calcSliceBounds(item.asset, item.startS, item.endS, padSec);
        const res = await invoke<NewFile>("task_trim", {
          id: item.asset.id,
          opts: { start, end, precise: false, mute: false, replace_audio: null },
        });
        if (res?.assetId) {
          okCount++;
          lastAssetId = res.assetId;
          const dur = Math.max(0.3, round1(end - start));
          pushSessionClip({
            id: `${res.assetId}-${Date.now()}-${i}`,
            assetId: res.assetId,
            path: res.path,
            sourceAssetId: item.asset.id,
            title: item.asset.title,
            quote: item.text,
            rangeLabel: `${fmtMmss(start)}–${fmtMmss(end)}`,
            durLabel: `${dur.toFixed(1)}s`,
          });
        }
      }
      if (okCount > 0) {
        clearPicks();
        notify(
          `已批量切出 ${okCount} 段台词入库`,
          `来自 ${uniqueVideoCount} 个素材 · 原视频保持不变`,
          lastAssetId != null
            ? { label: "查看", run: () => go("library", { asset: lastAssetId! }) }
            : undefined,
        );
      }
    } catch (e) {
      notify("批量切出未全部完成", errText(e));
    } finally {
      setBatchBusy(null);
      setBatchProgress("");
    }
  }, [pickedCues, batchBusy, cuttingKey, padSec, pushSessionClip, clearPicks, uniqueVideoCount]);

  // 创作者大招：跨视频切出多句台词并一键拼成一条金句混剪成片
  const handleBatchSupercut = useCallback(async () => {
    if (pickedVideoCues.length < 2 || batchBusy || cuttingKey) return;
    setBatchBusy("supercut");
    const clipAssetIds: number[] = [];
    try {
      for (let i = 0; i < pickedVideoCues.length; i++) {
        const item = pickedVideoCues[i];
        setBatchProgress(`第 1/2 步：切出片段 (${i + 1}/${pickedVideoCues.length})…`);
        const { start, end } = calcSliceBounds(item.asset, item.startS, item.endS, padSec);
        const res = await invoke<NewFile>("task_trim", {
          id: item.asset.id,
          opts: { start, end, precise: false, mute: false, replace_audio: null },
        });
        if (res?.assetId) {
          clipAssetIds.push(res.assetId);
        }
      }

      if (clipAssetIds.length < 2) {
        notify("未能生成足够多的视频片段用于混剪");
        return;
      }

      setBatchProgress(`第 2/2 步：正在拼接 ${clipAssetIds.length} 段金句混剪…`);
      const concatRes = await invoke<NewFile>("task_concat", {
        ids: clipAssetIds,
        reencode: true,
      });

      if (concatRes?.assetId) {
        const srcVidCount = new Set(pickedVideoCues.map((c) => c.asset.id)).size;
        pushSessionClip({
          id: `supercut-${concatRes.assetId}-${Date.now()}`,
          assetId: concatRes.assetId,
          path: concatRes.path,
          title: `金句混剪（${clipAssetIds.length} 段合集）`,
          quote: pickedVideoCues.map((c) => c.text).join(" / "),
          rangeLabel: `串联 ${srcVidCount} 个视频`,
          durLabel: `${clipAssetIds.length} 段`,
          isSupercut: true,
        });
        clearPicks();
        notify(
          "金句混剪已生成并放进素材库",
          `共串联 ${clipAssetIds.length} 句台词（涉及 ${srcVidCount} 个视频）`,
          { label: "查看", run: () => go("library", { asset: concatRes.assetId }) },
        );
      }
    } catch (e) {
      notify("金句混剪未能完成", errText(e));
    } finally {
      setBatchBusy(null);
      setBatchProgress("");
    }
  }, [pickedVideoCues, batchBusy, cuttingKey, padSec, pushSessionClip, clearPicks]);

  // 一键导出勾选台词的 FCP / 达芬奇粗剪时间线 (.fcpxml)
  const handleExportBatchFcpxml = useCallback(async () => {
    if (!pickedCues.length || exportingFcpx) return;
    setExportingFcpx(true);
    try {
      const clips = pickedCues.map((c) => {
        const { start, end } = calcSliceBounds(c.asset, c.startS, c.endS, padSec);
        return {
          assetTitle: c.asset.title,
          filePath: c.asset.path,
          assetDurS: c.asset.durS ?? Math.max(60, end + 10),
          startS: start,
          endS: end,
          width: c.asset.width,
          height: c.asset.height,
          label: c.text.replace(/\s+/g, " ").trim().slice(0, 42) || c.asset.title,
        };
      });
      const projTitle = debouncedQuery.trim()
        ? `台词粗剪_${debouncedQuery.trim()}`
        : `台词粗剪_${pickedCues.length}段`;
      await exportFcpxmlFile(projTitle, clips);
    } finally {
      setExportingFcpx(false);
    }
  }, [pickedCues, exportingFcpx, padSec, debouncedQuery]);

  // 渲染电影级台词分享海报卡（切换 Criterion 纸感 / Cinema 胶片黑底时实时重绘）
  useEffect(() => {
    if (!posterTarget) {
      setPosterUrl("");
      return;
    }
    let alive = true;
    setPosterBusy(true);
    (async () => {
      const { asset: a, startS, text } = posterTarget;
      let frameSrc = fileSrc(a.thumb);
      if (a.type === "video" && a.durS && a.durS > 0) {
        const frames = await invoke<string[]>("library_frames", { id: a.id, n: 8 }).catch(() => []);
        if (frames && frames.length > 0) {
          const idx = Math.min(frames.length - 1, Math.floor((startS / a.durS) * frames.length));
          frameSrc = fileSrc(frames[idx]) || frameSrc;
        }
      }
      const { primary, secondary } = splitQuoteForPoster(text);
      const dataUrl = await renderQuoteShareCardPng({
        title: a.title,
        uploader: a.uploader || undefined,
        src: siteName(a),
        timecode: fmtMmss(startS),
        primaryQuote: primary || text,
        secondaryQuote: secondary || undefined,
        frameSrc,
        theme: posterTheme,
      });
      if (alive) {
        setPosterUrl(dataUrl);
        setPosterBusy(false);
      }
    })().catch(() => {
      if (alive) setPosterBusy(false);
    });
    return () => {
      alive = false;
    };
  }, [posterTarget, posterTheme]);

  const handleSavePoster = useCallback(async () => {
    if (!posterUrl || !posterTarget || posterSaving) return;
    setPosterSaving(true);
    try {
      const safeStem = posterTarget.asset.title.replace(/[\\/:*?"<>|]+/g, "_").trim().slice(0, 48) || "台词海报";
      const tcSlug = fmtMmss(posterTarget.startS).replace(/:/g, "-");
      await saveOrCopyDataUrlPng(posterUrl, `${safeStem}_台词卡_${tcSlug}.png`);
    } finally {
      setPosterSaving(false);
    }
  }, [posterUrl, posterTarget, posterSaving]);

  const copyClipFile = useCallback(async (clip: SessionClip) => {
    let targetPath = clip.path;
    if (!targetPath && clip.assetId) {
      const fetched = await invoke<Asset | null>("library_get", { id: clip.assetId }).catch(() => null);
      targetPath = fetched?.path ?? "";
    }
    await copyFilesToClipboardWithToast(
      targetPath ? [targetPath] : [],
      "视频文件已复制到剪贴板",
      `${clip.title} · 可直接 ⌘V 粘贴进剪映、FCP 或微信`,
    );
  }, []);
  // 补全未识别素材的本机语音索引
  const handleTranscribeUntranscribed = useCallback(async () => {
    if (transcribingAll || !untranscribed.length) return;
    setTranscribingAll(true);
    let ok = 0;
    const failed: string[] = [];
    try {
      for (let i = 0; i < untranscribed.length; i++) {
        const a = untranscribed[i];
        setTranscribeProg({ cur: i + 1, total: untranscribed.length, title: a.title });
        try {
          await invoke("task_subtitle", {
            id: a.id,
            opts: { source: "whisper", language: null, format: "srt", translate_to: null, bilingual: false },
            burn: false,
          });
          cuesCacheRef.current.delete(a.id);
          ok++;
        } catch (e) {
          failed.push(`${a.title}（${errText(e)}）`);
        }
      }
      await loadOverview();
      if (debouncedQuery.trim()) {
        await runSearch(debouncedQuery);
      }
      if (ok > 0) {
        notify(
          `已补全 ${ok} 个音视频的台词索引`,
          failed.length ? `${failed.length} 项未能完成` : "现在可以跨全库秒搜里面的每一句台词",
        );
      } else if (failed.length) {
        notify("建立台词索引未能完成", failed[0]);
      }
    } finally {
      setTranscribingAll(false);
      setTranscribeProg(null);
    }
  }, [transcribingAll, untranscribed, loadOverview, debouncedQuery, runSearch]);

  const assetSelectOptions: SelectOption[] = useMemo(() => {
    const base: SelectOption[] = [
      {
        value: "all",
        label: "全部已索引素材",
        description: indexedAssets.length ? `共 ${indexedAssets.length} 个音视频可搜` : undefined,
      },
    ];
    for (const a of indexedAssets) {
      base.push({
        value: String(a.id),
        label: a.title,
        description: [siteName(a), a.dur || clock(a.durS)].filter(Boolean).join(" · "),
      });
    }
    return base;
  }, [indexedAssets]);

  const topbarSub = useMemo(() => {
    if (isSearchMode) {
      if (searching && !totalHits) return "正在检索台词…";
      return `命中 ${totalHits} 处台词 · 来自 ${matchedAssetCount} 个素材`;
    }
    return `已索引 ${indexedAssets.length} 个音视频`;
  }, [isSearchMode, searching, totalHits, matchedAssetCount, indexedAssets.length]);

  const batchOff = reduce ? { opacity: 0 } : { opacity: 0, transform: "translateY(20px)" };

  const renderInspector = (onClose?: () => void) => {
    if (!activeItem) return null;
    const assetCues = cuesCacheRef.current.get(activeItem.asset.id) ?? [];
    return (
      <QuoteInspector
        item={activeItem}
        padSec={padSec}
        query={debouncedQuery}
        assetCues={assetCues}
        sessionClips={sessionClips}
        instant={instantSwap}
        seekSeq={seekSeq}
        cutting={Boolean(cuttingKey) || Boolean(batchBusy)}
        onSlice={sliceOneQuote}
        onOpenPoster={setPosterTarget}
        onCopyClip={copyClipFile}
        onClose={onClose}
      />
    );
  };

  return (
    <main ref={mainRef} className={`cp-main cp-quotes${wide && activeItem ? "" : " solo"}`}>
      <div className="cp-listwrap">
        <div className="cp-col qt-col" data-batch={pickedCues.length > 0 || undefined}>
          <Topbar
            title="台词快切"
            sub={topbarSub}
            mid={
              <SegmentedControl
                aria-label="切片前后余量"
                size="sm"
                value={padOpt}
                onChange={handlePadChange}
                options={PAD_OPTIONS}
              />
            }
            end={
              <>
                <Select
                  size="sm"
                  className="qt-asset-select"
                  aria-label="按来源素材筛选"
                  value={assetFilter}
                  options={assetSelectOptions}
                  onChange={(v) => setAssetFilter(v)}
                />
                {untranscribed.length > 0 && (
                  <Tooltip content="本机离线识别未建索引的音视频台词，识别后即可跨视频搜索秒切">
                    <Button
                      size="sm"
                      variant="secondary"
                      className="cp-pill"
                      loading={transcribingAll}
                      icon={<Icon icon={ClosedCaptionIcon} size={13.5} />}
                      onClick={handleTranscribeUntranscribed}
                    >
                      {transcribingAll && transcribeProg
                        ? `补全中 ${transcribeProg.cur}/${transcribeProg.total}`
                        : `补全索引 (${untranscribed.length})`}
                    </Button>
                  </Tooltip>
                )}
              </>
            }
          />

          {/* 顶部检索与快捷词灵感白卡 */}
          <section className="qt-hero" aria-label="台词搜索">
            <TextField
              ref={searchRef}
              className="qt-hero-search"
              type="search"
              size="lg"
              clearable
              prefix={<Icon icon={Search01Icon} size={15} />}
              suffix={query ? undefined : <span className="qt-kbd">{shortcut("F")}</span>}
              placeholder="输入一句台词、关键词或英文原句，跨全库秒定位时间点…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {!query.trim() && (
              <div className="qt-try-row" aria-label="推荐搜索词">
                <span className="qt-try-label">试试搜：</span>
                {QUICK_TRY_WORDS.map((w) => (
                  <button key={w} type="button" className="qt-try-chip" onClick={() => applyQuickWord(w)}>
                    {w}
                  </button>
                ))}
              </div>
            )}
            <div className="qt-mobile-pad">
              <SegmentedControl
                aria-label="切片前后余量"
                size="sm"
                fullWidth
                value={padOpt}
                onChange={handlePadChange}
                options={PAD_OPTIONS}
              />
            </div>
          </section>

          {/* 列表分节栏 */}
          {groups.length > 0 && (
            <div className="qt-sec-head">
              <span className="qt-sec-title">
                {isSearchMode
                  ? `搜「${debouncedQuery.trim()}」命中 ${totalHits} 句台词`
                  : assetFilter !== "all"
                    ? "当前筛选素材的完整台词流"
                    : "最近已索引视频的台词流"}
              </span>
              <div className="qt-sec-meta">
                {slowLoading && <ShimmerText className="cp-wait">正在同步台词…</ShimmerText>}
                <span>点击时间码即刻试听，勾选多句可混剪</span>
                <button type="button" className="qt-link-btn" onClick={togglePickAllVisible}>
                  {allVisiblePicked ? "取消本页全选" : "全选当前列表"}
                </button>
              </div>
            </div>
          )}

          {/* 视频分组台词列表 */}
          {groups.length > 0 ? (
            <div className="qt-groups">
              {groups.map(({ asset: a, cues, totalCues }) => {
                const thumbUrl = fileSrc(a.thumb);
                const durStr = a.dur || clock(a.durS);
                const hasMoreInGroup = !isSearchMode && assetFilter === "all" && totalCues > cues.length;
                const isExpanded = Boolean(expandedGroups[a.id]);

                return (
                  <section key={a.id} className="qt-group" aria-label={a.title}>
                    <header className="qt-group-head">
                      <div className="qt-group-thumb">
                        {thumbUrl ? (
                          <img src={thumbUrl} alt="" loading="lazy" />
                        ) : (
                          <Icon icon={a.type === "audio" ? MusicNote01Icon : FileVideoIcon} size={15} />
                        )}
                      </div>
                      <div className="qt-group-info">
                        <div className="qt-group-title" title={a.title}>
                          {a.title}
                        </div>
                        <div className="qt-group-sub">
                          <SiteIcon site={siteKey(a)} size={12} />
                          <span>{siteName(a)}</span>
                          {durStr && (
                            <>
                              <span className="dot">·</span>
                              <span className="num">{durStr}</span>
                            </>
                          )}
                          <span className="dot">·</span>
                          <span className="num">{isSearchMode ? `命中 ${cues.length} 处` : `共 ${totalCues} 句`}</span>
                        </div>
                      </div>
                      <div className="qt-group-links">
                        <button
                          type="button"
                          className="qt-jump-pill"
                          onClick={() => go("subtitles", { asset: a.id })}
                        >
                          <span>双语字幕</span>
                        </button>
                        <button
                          type="button"
                          className="qt-jump-pill"
                          onClick={() => go("studio", { asset: a.id })}
                        >
                          <span>AI 拉片</span>
                          <Icon icon={SquareArrowUpRight02Icon} size={12} />
                        </button>
                        <button
                          type="button"
                          className="qt-jump-pill qt-jump-lib"
                          onClick={() => go("library", { asset: a.id })}
                        >
                          定位素材
                        </button>
                      </div>
                    </header>

                    <div className="qt-rows">
                      {cues.map((cue) => {
                        const checked = pickedMap.has(cue.key);
                        const isActive = activeItem?.key === cue.key;
                        const { start: cutStart, end: cutEnd } = calcSliceBounds(a, cue.startS, cue.endS, padSec);
                        const rowCutting = cuttingKey === cue.key;
                        const cutBtnText = padSec > 0 ? `✂ ±${padSec}s 秒切` : "✂ 原句秒切";

                        return (
                          <div
                            key={cue.key}
                            className="qt-row"
                            data-active={isActive || undefined}
                            onClick={() => handleSelectQuote(cue, "mouse", true)}
                          >
                            <span
                              className="qt-row-check"
                              onClick={(e) => {
                                e.stopPropagation();
                              }}
                            >
                              <Checkbox
                                checked={checked}
                                onChange={() => togglePick(cue)}
                                aria-label={`勾选台词 ${cue.text}`}
                              />
                            </span>

                            <button
                              type="button"
                              className="qt-tc num"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleSelectQuote(cue, "mouse", true);
                              }}
                              title="定位到该句并预览前后文"
                            >
                              <span>▶ {fmtMmss(cue.startS)}</span>
                            </button>

                            <div className="qt-text">{renderHighlightedText(cue.text, debouncedQuery)}</div>

                            <div
                              className="qt-row-end"
                              onClick={(e) => {
                                e.stopPropagation();
                              }}
                            >
                              <span className="qt-range-hint num">
                                切 {fmtMmss(cutStart)}–{fmtMmss(cutEnd)}
                              </span>
                              <button
                                type="button"
                                className="qt-row-poster"
                                title="生成电影级双语台词分享海报卡"
                                onClick={() =>
                                  setPosterTarget({ asset: a, startS: cue.startS, text: cue.text })
                                }
                              >
                                🖼 台词海报卡
                              </button>
                              <Button
                                size="sm"
                                variant="secondary"
                                className="cp-pill"
                                loading={rowCutting}
                                disabled={Boolean(batchBusy) || (Boolean(cuttingKey) && !rowCutting)}
                                onClick={() => {
                                  handleSelectQuote(cue, "mouse", false);
                                  void sliceOneQuote(a, cutStart, cutEnd, cue.text, cue.key);
                                }}
                              >
                                {cutBtnText}
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {(hasMoreInGroup || (isExpanded && !isSearchMode && assetFilter === "all" && totalCues > 8)) && (
                      <div className="qt-group-more">
                        <button
                          type="button"
                          className="qt-link-btn num"
                          onClick={() =>
                            setExpandedGroups((prev) => ({
                              ...prev,
                              [a.id]: !prev[a.id],
                            }))
                          }
                        >
                          {isExpanded ? "收起其余台词" : `展开全部 ${totalCues} 句台词`}
                        </button>
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          ) : slowLoading ? (
            <div className="qt-empty-card">
              <ShimmerText className="cp-wait">正在读取台词索引…</ShimmerText>
            </div>
          ) : isSearchMode ? (
            <div className="qt-empty-card">
              <EmptyState
                bare
                icon={Search01Icon}
                title={`没有找到包含「${debouncedQuery.trim()}」的台词`}
                text={
                  assetFilter !== "all"
                    ? "当前仅在单个筛选素材中查找，可以切回全部素材或换个关键词试试"
                    : "试试缩短关键词、换个近义表达，或为下方尚未建立索引的视频识别台词"
                }
                action={
                  <div style={{ display: "flex", gap: 8 }}>
                    {assetFilter !== "all" && (
                      <Button size="sm" variant="secondary" className="cp-pill" onClick={() => setAssetFilter("all")}>
                        查全部已索引素材
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="primary"
                      className="cp-pill"
                      onClick={() => {
                        setQuery("");
                        setDebouncedQuery("");
                        searchRef.current?.focus();
                      }}
                    >
                      清空搜索词
                    </Button>
                  </div>
                }
              />
            </div>
          ) : !initialLoaded ? null : indexedAssets.length === 0 ? (
            <div className="qt-empty-card">
              <EmptyState
                bare
                icon={ClosedCaptionIcon}
                title={mediaAssets.length === 0 ? "素材库里还没有音视频" : "还没有建立好台词索引的视频"}
                text={
                  mediaAssets.length === 0
                    ? "先去下载或导入视频与播客音频，就能跨全库搜任意一句台词并秒切片段"
                    : `库里有 ${untranscribed.length} 个音视频尚未建立台词索引，本机离线识别后即可秒搜每一句话`
                }
                action={
                  mediaAssets.length === 0 ? (
                    <Button size="sm" variant="primary" className="cp-pill" onClick={() => go("downloads")}>
                      去下载视频
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      className="cp-pill"
                      loading={transcribingAll}
                      onClick={handleTranscribeUntranscribed}
                    >
                      {`一键本机识别台词 (${untranscribed.length})`}
                    </Button>
                  )
                }
              />
            </div>
          ) : null}

          {/* 未识别视频底部提醒卡 */}
          {untranscribed.length > 0 && (isSearchMode || indexedAssets.length > 0) && (
            <div className="qt-untranscribed" role="status" aria-live="polite">
              <Icon icon={ClosedCaptionIcon} size={16} className="ico" />
              <span className="txt">
                {transcribingAll && transcribeProg ? (
                  <ShimmerText className="cp-wait">
                    {`正在本机识别台词（${transcribeProg.cur}/${transcribeProg.total}）· ${transcribeProg.title}`}
                  </ShimmerText>
                ) : (
                  `还有 ${untranscribed.length} 个视频尚未建立台词索引，可能也说过这句话`
                )}
              </span>
              <Button
                size="sm"
                variant="secondary"
                className="cp-pill"
                loading={transcribingAll}
                onClick={handleTranscribeUntranscribed}
              >
                {transcribingAll ? "正在识别…" : "一键本机识别台词（Metal 加速，不上传）"}
              </Button>
            </div>
          )}
        </div>

        {/* 底部多选跨视频操作毛玻璃浮条 */}
        <div className="qt-batch-wrap">
          <AnimatePresence>
            {pickedCues.length > 0 && (
              <motion.div
                key="qt-batch"
                className="qt-batch"
                role="toolbar"
                aria-label="已选台词批量操作"
                initial={batchOff}
                animate={{ opacity: 1, transform: "translateY(0px)" }}
                exit={batchOff}
                transition={{ type: "spring", duration: 0.3, bounce: 0 }}
              >
                <span className="qt-batch-summary" aria-live="polite">
                  {batchBusy && batchProgress ? (
                    batchProgress
                  ) : (
                    <>
                      已勾选 <b className="num">{pickedCues.length}</b> 句台词（涉及{" "}
                      <b className="num">{uniqueVideoCount}</b> 个视频）
                    </>
                  )}
                </span>

                <Button
                  size="sm"
                  variant="secondary"
                  className="cp-pill"
                  loading={batchBusy === "trim"}
                  disabled={Boolean(batchBusy) || Boolean(cuttingKey)}
                  icon={<Icon icon={ScissorIcon} size={13.5} />}
                  onClick={handleBatchTrim}
                >
                  {`批量切出 ${pickedCues.length} 段入库`}
                </Button>

                <Tooltip
                  content={
                    pickedVideoCues.length < 2
                      ? "请至少勾选 2 句来自视频的台词（可跨不同视频），即可自动切出并合成一条混剪成片"
                      : "按勾选顺序依次切出片段，并无缝拼接成一条完整金句混剪放进素材库"
                  }
                >
                  <Button
                    size="sm"
                    variant="primary"
                    className="cp-pill"
                    loading={batchBusy === "supercut"}
                    disabled={pickedVideoCues.length < 2 || Boolean(batchBusy) || Boolean(cuttingKey)}
                    icon={<Icon icon={GitMergeIcon} size={13.5} />}
                    onClick={handleBatchSupercut}
                  >
                    🎬 切出并拼成一条金句混剪
                  </Button>
                </Tooltip>

                <Tooltip content="0.1 秒导出无损 FCPXML 1.9 粗剪序列，直接拖进 Final Cut Pro / 达芬奇打开整条多段台词时间线">
                  <Button
                    size="sm"
                    variant="secondary"
                    className="cp-pill"
                    loading={exportingFcpx}
                    disabled={Boolean(batchBusy) || Boolean(cuttingKey)}
                    icon={<Icon icon={Download04Icon} size={13.5} />}
                    onClick={() => void handleExportBatchFcpxml()}
                  >
                    🎞 导出 FCP/达芬奇时间线 (.fcpxml)
                  </Button>
                </Tooltip>

                <span className="qt-batch-sep" aria-hidden />

                <Button
                  size="sm"
                  variant="ghost"
                  className="cp-pill"
                  disabled={Boolean(batchBusy)}
                  onClick={clearPicks}
                >
                  清空选择
                </Button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* 宽屏右侧常驻详情与微调浮卡 */}
      {wide && activeItem && (
        <aside className="cp-detail" aria-label="台词快切工作台">
          {renderInspector()}
        </aside>
      )}

      {/* 窄窗口滑入式详情浮卡（严格遵循配方 e1） */}
      {!wide && (
        <AnimatePresence>
          {sheetOpen && activeItem && (
            <motion.div
              key="qt-scrim"
              className="cp-detail-scrim"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              onClick={() => setSheetOpen(false)}
            />
          )}
          {sheetOpen && activeItem && (
            <motion.aside
              key="qt-sheet"
              className="cp-detail float"
              aria-label="台词快切工作台"
              initial={reduce ? { opacity: 0 } : { transform: "translateX(110%)", opacity: 0 }}
              animate={{
                ...(reduce ? {} : { transform: "translateX(0%)" }),
                opacity: 1,
                transition: { duration: 0.2, ease: [0.165, 0.84, 0.44, 1] },
              }}
              exit={
                reduce
                  ? { opacity: 0, transition: { duration: 0.15, ease: EASE } }
                  : { transform: "translateX(110%)", opacity: 0, transition: { duration: 0.15, ease: EASE } }
              }
            >
              {renderInspector(() => setSheetOpen(false))}
            </motion.aside>
          )}
        </AnimatePresence>
      )}
      {/* 电影级台词分享海报卡预览弹窗 */}
      <Dialog
        className="cp qt-poster-dlg"
        open={Boolean(posterTarget)}
        onOpenChange={(open) => {
          if (!open) setPosterTarget(null);
        }}
        size="lg"
        width={620}
        title="🖼 台词海报卡"
        description="1600px HiDPI 画廊级排版 · 保存后自动写入系统剪贴板"
        closeLabel="关闭"
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              className="cp-pill"
              onClick={() => setPosterTarget(null)}
            >
              关闭
            </Button>
            <Button
              size="sm"
              variant="primary"
              className="cp-pill"
              loading={posterSaving}
              disabled={!posterUrl || posterBusy}
              icon={<Icon icon={Image02Icon} size={14} />}
              onClick={() => void handleSavePoster()}
            >
              保存并复制高清海报
            </Button>
          </>
        }
      >
        <div className="qt-poster-body">
          <SegmentedControl
            size="sm"
            fullWidth
            aria-label="台词海报主题风格"
            value={posterTheme}
            onChange={(v) => setPosterTheme(v as "paper" | "cinema")}
            options={[
              { value: "paper", label: "暖白留白纸感 (Criterion)" },
              { value: "cinema", label: "暗房胶片黑底 (Cinema)" },
            ]}
          />
          <div className="qt-poster-preview" data-theme={posterTheme}>
            {posterBusy && !posterUrl ? (
              <ShimmerText className="cp-wait">正在渲染 1600px 高清电影台词卡…</ShimmerText>
            ) : posterUrl ? (
              <img src={posterUrl} alt="电影台词分享海报预览" />
            ) : null}
          </div>
        </div>
      </Dialog>
    </main>
  );
}

/* ---------------- 右侧浮卡：同步预览舞台 + 人性化微调尺 + 前后文连选 + 快切历史 ---------------- */

type InspectorProps = {
  item: QuoteItem;
  padSec: number;
  query: string;
  assetCues: Cue[];
  sessionClips: SessionClip[];
  instant: boolean;
  seekSeq: number;
  cutting: boolean;
  onSlice: (asset: Asset, start: number, end: number, quoteText: string, busyKey?: string) => Promise<void>;
  onOpenPoster: (target: PosterTarget) => void;
  onCopyClip: (clip: SessionClip) => Promise<void>;
  onClose?: () => void;
};

function QuoteInspector({
  item,
  padSec,
  query,
  assetCues,
  sessionClips,
  instant,
  seekSeq,
  cutting,
  onSlice,
  onOpenPoster,
  onCopyClip,
  onClose,
}: InspectorProps) {
  const { asset: a } = item;
  const maxDur = a.durS && a.durS > 0 ? a.durS : null;
  const canStream = a.exists && (native || /^(https?:|data:|blob:)/.test(a.path));

  // 找到当前激活台词在整条字幕轨中的锚点下标
  const anchorIdx = useMemo(() => {
    if (!assetCues.length) return -1;
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < assetCues.length; i++) {
      const d = Math.abs(assetCues[i].start - item.startS);
      if (d < bestDiff) {
        bestDiff = d;
        best = i;
      }
    }
    return best;
  }, [assetCues, item.startS]);

  // 连选上下文范围 [spanStartIdx, spanEndIdx]
  const [spanRange, setSpanRange] = useState<[number, number]>([-1, -1]);
  const [inSec, setInSec] = useState<number>(() => calcSliceBounds(a, item.startS, item.endS, padSec).start);
  const [outSec, setOutSec] = useState<number>(() => calcSliceBounds(a, item.startS, item.endS, padSec).end);
  const [playTimeS, setPlayTimeS] = useState<number>(item.startS);
  const [cuesOverride, setCuesOverride] = useState<Cue[] | null>(null);

  const [playing, setPlaying] = useState(false);
  const [mediaBad, setMediaBad] = useState(false);
  const [badgeSec, setBadgeSec] = useState<number>(item.startS);

  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);

  const playableSrc = usePlayableSrc(a.path, playing && canStream);

  // 切换句子、调整全局 ±Ns 余量时重置为当前句默认区间
  useEffect(() => {
    const idx = anchorIdx >= 0 ? anchorIdx : -1;
    setSpanRange([idx, idx]);
    const def = calcSliceBounds(a, item.startS, item.endS, padSec);
    setInSec(def.start);
    setOutSec(def.end);
    setPlayTimeS(item.startS);
    setBadgeSec(item.startS);
    setMediaBad(false);

    if (canStream) {
      pendingSeekRef.current = item.startS;
      const el = mediaRef.current;
      if (el && el.readyState >= HTMLMediaElement.HAVE_METADATA) {
        try {
          el.currentTime = Math.max(0, item.startS);
        } catch {
          // 忽略未就绪瞬间异常
        }
      }
    }
  }, [item.key, a, item.startS, item.endS, padSec, anchorIdx, seekSeq, canStream]);

  // 切换不同父视频时复位播放器实例状态
  useEffect(() => {
    setPlaying(false);
    setMediaBad(false);
    setCuesOverride(null);
  }, [a.id]);

  const applyPendingSeek = (el: HTMLMediaElement | null) => {
    if (!el || pendingSeekRef.current == null) return;
    if (el.readyState >= HTMLMediaElement.HAVE_METADATA) {
      const target = Math.max(0, pendingSeekRef.current);
      pendingSeekRef.current = null;
      try {
        el.currentTime = target;
      } catch {
        // 忽略尚未可跳转异常
      }
      el.play().catch(() => undefined);
    }
  };

  const seekPreviewTo = (sec: number) => {
    const clamped = Math.max(0, maxDur != null ? Math.min(maxDur, sec) : sec);
    setBadgeSec(clamped);
    if (!canStream || mediaBad) return;
    pendingSeekRef.current = clamped;
    if (!playing) {
      setPlaying(true);
      return;
    }
    applyPendingSeek(mediaRef.current);
  };

  // 台词快切详情播放器快捷键：无焦点空格/K 播停、←/→ ±5s、M 静音
  useEffect(() => {
    const toggleInline = () => {
      if (!canStream || mediaBad) return;
      if (!playing) {
        seekPreviewTo(inSec);
        return;
      }
      toggleMediaPlay(mediaRef.current);
    };
    const onCustom = () => toggleInline();
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target) || isMenuOrToggleTarget(e.target) || hasOpenOverlay()) return;
      if (!playing || !canStream || mediaBad) return;
      const lower = e.key.toLowerCase();
      if (e.code === "Space" || e.key === " " || lower === "k") {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) toggleMediaPlay(mediaRef.current);
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        seekMediaBy(mediaRef.current, -5);
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        seekMediaBy(mediaRef.current, 5);
        return;
      }
      if (lower === "m") {
        e.preventDefault();
        e.stopPropagation();
        toggleMediaMute(mediaRef.current);
      }
    };
    window.addEventListener("sdown-quotes-toggle-play", onCustom);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("sdown-quotes-toggle-play", onCustom);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [playing, canStream, mediaBad, inSec]);

  // 当前选中的基础台词起止（单句或连选多句上下文）
  const activeSpan = useMemo(() => {
    if (anchorIdx < 0 || !assetCues.length) {
      return {
        sIdx: -1,
        eIdx: -1,
        baseStart: item.startS,
        baseEnd: item.endS,
        combinedText: item.text,
        count: 1,
      };
    }
    const sIdx = spanRange[0] >= 0 ? Math.min(spanRange[0], assetCues.length - 1) : anchorIdx;
    const eIdx = spanRange[1] >= sIdx ? Math.min(spanRange[1], assetCues.length - 1) : sIdx;
    const slice = assetCues.slice(sIdx, eIdx + 1);
    return {
      sIdx,
      eIdx,
      baseStart: slice[0]?.start ?? item.startS,
      baseEnd: slice[slice.length - 1]?.end ?? item.endS,
      combinedText: slice.map((c) => c.text).join(" "),
      count: slice.length,
    };
  }, [anchorIdx, assetCues, spanRange, item.startS, item.endS, item.text]);

  const defaultBounds = useMemo(
    () => calcSliceBounds(a, activeSpan.baseStart, activeSpan.baseEnd, padSec),
    [a, activeSpan.baseStart, activeSpan.baseEnd, padSec],
  );

  const isCustomNudged = Math.abs(inSec - defaultBounds.start) > 0.05 || Math.abs(outSec - defaultBounds.end) > 0.05;

  const nudgeIn = (delta: number) => {
    const next = round1(Math.max(0, Math.min(inSec + delta, outSec - 0.3)));
    setInSec(next);
    seekPreviewTo(next);
  };

  const nudgeOut = (delta: number) => {
    const upper = maxDur != null ? maxDur : Math.max(outSec + 30, outSec + delta);
    const next = round1(Math.min(upper, Math.max(inSec + 0.3, outSec + delta)));
    setOutSec(next);
    setBadgeSec(next);
  };

  const resetTrimBounds = () => {
    const idx = anchorIdx >= 0 ? anchorIdx : -1;
    setSpanRange([idx, idx]);
    const orig = calcSliceBounds(a, item.startS, item.endS, padSec);
    setInSec(orig.start);
    setOutSec(orig.end);
    seekPreviewTo(item.startS);
  };

  // 点击前后文任意相邻句子：连选上下文一起切（再次点边界句可收回）
  const handleToggleContextCue = (idx: number) => {
    if (!assetCues[idx]) return;
    const curS = activeSpan.sIdx >= 0 ? activeSpan.sIdx : idx;
    const curE = activeSpan.eIdx >= curS ? activeSpan.eIdx : curS;
    let nextS = curS;
    let nextE = curE;

    if (idx < curS) {
      nextS = idx;
    } else if (idx > curE) {
      nextE = idx;
    } else if (curS < curE) {
      if (idx === curS && idx < anchorIdx) nextS = idx + 1;
      else if (idx === curE && idx > anchorIdx) nextE = idx - 1;
      else {
        nextS = idx;
        nextE = idx;
      }
    }

    setSpanRange([nextS, nextE]);
    const bStart = assetCues[nextS].start;
    const bEnd = assetCues[nextE].end;
    const nextBounds = calcSliceBounds(a, bStart, bEnd, padSec);
    setInSec(nextBounds.start);
    setOutSec(nextBounds.end);
    seekPreviewTo(bStart);
  };

  // 上下文窗口：当前锚点/连选范围前后各展示 2 句
  const contextWindow = useMemo(() => {
    if (anchorIdx < 0 || !assetCues.length) return [];
    const low = Math.max(0, Math.min(anchorIdx, activeSpan.sIdx >= 0 ? activeSpan.sIdx : anchorIdx) - 2);
    const high = Math.min(
      assetCues.length - 1,
      Math.max(anchorIdx, activeSpan.eIdx >= 0 ? activeSpan.eIdx : anchorIdx) + 2,
    );
    const rows: { idx: number; cue: Cue }[] = [];
    for (let i = low; i <= high; i++) {
      rows.push({ idx: i, cue: assetCues[i] });
    }
    return rows;
  }, [anchorIdx, assetCues, activeSpan.sIdx, activeSpan.eIdx]);

  const clipDur = Math.max(0.3, round1(outSec - inSec));
  const thumbUrl = fileSrc(a.thumb);

  // 进度尺视觉百分比
  const railTotal = maxDur ?? Math.max(60, outSec + 10);
  const railLeftPct = Math.max(0, Math.min(96, (inSec / railTotal) * 100));
  const railWidthPct = Math.max(3, Math.min(100 - railLeftPct, ((outSec - inSec) / railTotal) * 100));

  return (
    <AnimatePresence mode="popLayout" initial={false} custom={instant}>
      <motion.div
        key={item.key}
        className="cp-dcard qt-dcard"
        custom={instant}
        variants={SWAP}
        initial="hide"
        animate="show"
        exit="gone"
      >
        <Live>
          {onClose && (
            <div className="cp-dclose">
              <TipIcon size="sm" variant="secondary" icon={Cancel01Icon} label={tAny("关上详情")} onClick={onClose} />
            </div>
          )}

          {/* 1. 同步预览舞台 */}
          <div className="qt-stage">
            {playing && canStream && a.type === "video" && !mediaBad ? (
              <video
                ref={(el) => {
                  mediaRef.current = el;
                  applyPendingSeek(el);
                }}
                src={playableSrc || undefined}
                controls
                autoPlay
                playsInline
                onLoadedMetadata={(e) => applyPendingSeek(e.currentTarget)}
                onTimeUpdate={(e) => {
                  setPlayTimeS(e.currentTarget.currentTime);
                  if (e.currentTarget.currentTime >= outSec + 0.15) {
                    e.currentTarget.pause();
                  }
                }}
                onError={() => setMediaBad(true)}
              />
            ) : a.type === "audio" ? (
              <div className="qt-stage-audio">
                <Icon icon={MusicNote01Icon} size={24} />
                <span className="num" style={{ fontSize: 12 }}>
                  音频台词定位 · {fmtMmss(badgeSec)}
                </span>
                {playing && canStream && !mediaBad && (
                  <audio
                    ref={(el) => {
                      mediaRef.current = el;
                      applyPendingSeek(el);
                    }}
                    src={playableSrc || undefined}
                    controls
                    autoPlay
                    onLoadedMetadata={(e) => applyPendingSeek(e.currentTarget)}
                    onTimeUpdate={(e) => {
                      if (e.currentTarget.currentTime >= outSec + 0.15) {
                        e.currentTarget.pause();
                      }
                    }}
                    onError={() => setMediaBad(true)}
                  />
                )}
              </div>
            ) : thumbUrl ? (
              <img className="qt-stage-img" src={thumbUrl} alt="" />
            ) : (
              <div className="qt-stage-audio">
                <Icon icon={FileVideoIcon} size={24} />
              </div>
            )}

            {playing && canStream && a.type === "video" && !mediaBad && (
              <VideoCaptionOverlay
                key={a.id}
                assetId={a.id}
                cues={cuesOverride ?? assetCues}
                currentTime={playTimeS}
                compact
                enableShortcut={false}
                onCuesUpdated={setCuesOverride}
              />
            )}

            {!(playing && canStream && a.type === "video" && !mediaBad) && (
              <>
                <span className="qt-seek-badge num">▶ 已定位 {fmtMmss(badgeSec)}</span>
                {canStream && !playing && !mediaBad && (
                  <button
                    type="button"
                    className="qt-play-trigger"
                    aria-label="播放当前台词片段"
                    onClick={() => seekPreviewTo(inSec)}
                  >
                    <Icon icon={PlayIcon} size={16} />
                  </button>
                )}
                <div className="qt-caption-overlay">
                  <span>{activeSpan.combinedText}</span>
                </div>
              </>
            )}
          </div>

          {/* 所属素材信息与跨工作台跳转 */}
          <div className="qt-parent-meta">
            <div className="qt-parent-title">{a.title}</div>
            <div className="qt-parent-row">
              <span className="qt-parent-src">
                <SiteIcon site={siteKey(a)} size={12} />
                <span>{siteName(a)}</span>
                {(a.dur || a.durS) && <span className="num">· {a.dur || clock(a.durS)}</span>}
              </span>
              <span className="qt-parent-actions">
                <button type="button" className="qt-link-btn" onClick={() => go("subtitles", { asset: a.id })}>
                  双语字幕 ↗
                </button>
                <button type="button" className="qt-link-btn" onClick={() => go("studio", { asset: a.id })}>
                  AI 拉片 ↗
                </button>
                <button type="button" className="qt-link-btn" onClick={() => go("library", { asset: a.id })}>
                  定位素材
                </button>
              </span>
            </div>
          </div>

          {/* 2. 人性化微调裁切尺 */}
          <section className="qt-trim-box" aria-label="微调裁切区间">
            <div className="qt-trim-head">
              <span className="qt-trim-label">
                裁切区间微调{activeSpan.count > 1 ? `（已连选 ${activeSpan.count} 句）` : ""}
              </span>
              <button
                type="button"
                className="qt-link-btn num"
                disabled={!isCustomNudged && activeSpan.count === 1}
                onClick={resetTrimBounds}
              >
                {padSec > 0 ? `重置为 ±${padSec}s` : "重置为仅原句"}
              </button>
            </div>

            <div className="qt-trim-summary num">
              <span className="qt-trim-endpoint">[ 起点 {fmtTenth(inSec)} ]</span>
              <span className="qt-trim-line">共 {clipDur.toFixed(1)} 秒</span>
              <span className="qt-trim-endpoint">[ 终点 {fmtTenth(outSec)} ]</span>
            </div>

            <div className="qt-trim-rail" aria-hidden>
              <div
                className="qt-trim-fill"
                style={{ left: `${railLeftPct}%`, width: `${railWidthPct}%` }}
              />
            </div>

            <div className="qt-nudge-row">
              <span className="qt-nudge-tag num">
                起点<b>{fmtTenth(inSec)}</b>
              </span>
              <div className="qt-nudge-btns">
                <button type="button" className="qt-nudge-btn" disabled={inSec <= 0} onClick={() => nudgeIn(-1)}>
                  -1s
                </button>
                <button type="button" className="qt-nudge-btn" disabled={inSec <= 0} onClick={() => nudgeIn(-0.5)}>
                  -0.5s
                </button>
                <button
                  type="button"
                  className="qt-nudge-btn"
                  disabled={inSec + 0.5 > outSec - 0.3}
                  onClick={() => nudgeIn(0.5)}
                >
                  +0.5s
                </button>
                <button
                  type="button"
                  className="qt-nudge-btn"
                  disabled={inSec + 1 > outSec - 0.3}
                  onClick={() => nudgeIn(1)}
                >
                  +1s
                </button>
              </div>
            </div>

            <div className="qt-nudge-row">
              <span className="qt-nudge-tag num">
                终点<b>{fmtTenth(outSec)}</b>
              </span>
              <div className="qt-nudge-btns">
                <button
                  type="button"
                  className="qt-nudge-btn"
                  disabled={outSec - 1 < inSec + 0.3}
                  onClick={() => nudgeOut(-1)}
                >
                  -1s
                </button>
                <button
                  type="button"
                  className="qt-nudge-btn"
                  disabled={outSec - 0.5 < inSec + 0.3}
                  onClick={() => nudgeOut(-0.5)}
                >
                  -0.5s
                </button>
                <button
                  type="button"
                  className="qt-nudge-btn"
                  disabled={maxDur != null && outSec >= maxDur}
                  onClick={() => nudgeOut(0.5)}
                >
                  +0.5s
                </button>
                <button
                  type="button"
                  className="qt-nudge-btn"
                  disabled={maxDur != null && outSec >= maxDur}
                  onClick={() => nudgeOut(1)}
                >
                  +1s
                </button>
              </div>
            </div>

            <div className="qt-cut-cta-group">
              <Button
                size="md"
                variant="primary"
                className="cp-pill qt-cut-primary"
                loading={cutting}
                icon={<Icon icon={ScissorIcon} size={14} />}
                onClick={() => void onSlice(a, inSec, outSec, activeSpan.combinedText)}
              >
                {`✂ 切出这段放进素材库 (${clipDur.toFixed(1)}s)`}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="cp-pill qt-poster-cta"
                onClick={() =>
                  onOpenPoster({
                    asset: a,
                    startS: activeSpan.baseStart,
                    text: activeSpan.combinedText,
                  })
                }
              >
                🖼 台词海报卡
              </Button>
            </div>

            {sessionClips[0] && sessionClips[0].sourceAssetId === a.id && (
              <div className="qt-just-cut-bar">
                <span className="num">已切出 {sessionClips[0].rangeLabel}</span>
                <button
                  type="button"
                  className="qt-copy-file-pill"
                  onClick={() => void onCopyClip(sessionClips[0])}
                >
                  <Icon icon={Copy01Icon} size={12} />
                  <span>复制视频文件</span>
                </button>
              </div>
            )}
          </section>

          {/* 3. 前后文语境对照（点选相邻句即可连选一起切） */}
          <section className="qt-context" aria-label="前后文语境对照">
            <div className="qt-context-head">
              <span className="qt-context-title">前后文语境对照</span>
              {activeSpan.count > 1 ? (
                <button type="button" className="qt-link-btn" onClick={resetTrimBounds}>
                  只切当前句
                </button>
              ) : (
                <span className="qt-context-sub">点击上下句可连选一起切</span>
              )}
            </div>

            {contextWindow.length > 0 ? (
              <div className="qt-context-list">
                {contextWindow.map(({ idx, cue }) => {
                  const selectedInSpan = idx >= activeSpan.sIdx && idx <= activeSpan.eIdx;
                  const isAnchor = idx === anchorIdx;
                  return (
                    <button
                      key={`${idx}-${cue.start}`}
                      type="button"
                      className="qt-ctx-line"
                      data-selected={selectedInSpan || undefined}
                      data-anchor={isAnchor || undefined}
                      onClick={() => handleToggleContextCue(idx)}
                    >
                      <span className="qt-ctx-tc num">{fmtMmss(cue.start)}</span>
                      <span className="qt-ctx-txt">{renderHighlightedText(cue.text, query)}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="qt-ctx-line" data-selected="true" data-anchor="true">
                <span className="qt-ctx-tc num">{fmtMmss(item.startS)}</span>
                <span className="qt-ctx-txt">{renderHighlightedText(item.text, query)}</span>
              </div>
            )}
          </section>

          {/* 4. 本次快切记录 */}
          {sessionClips.length > 0 && (
            <section className="qt-history" aria-label="本次快切记录">
              <div className="qt-context-head">
                <span className="qt-context-title">本次快切记录</span>
                <span className="qt-context-sub num">已切 {sessionClips.length} 段</span>
              </div>
              <div className="qt-history-list">
                {sessionClips.slice(0, 6).map((clip) => (
                  <div key={clip.id} className="qt-hist-item">
                    <div className="qt-hist-top">
                      <span className="qt-hist-quote" title={clip.quote}>
                        {clip.isSupercut ? `🎬 ${clip.title}` : `「${clip.quote}」`}
                      </span>
                      <span className="qt-hist-dur num">{clip.durLabel}</span>
                    </div>
                    <div className="qt-hist-foot">
                      <span className="qt-hist-src num">
                        {clip.isSupercut ? clip.rangeLabel : `${clip.title} · ${clip.rangeLabel}`}
                      </span>
                      <span className="qt-hist-links">
                        <button
                          type="button"
                          className="qt-link-btn qt-copy-link"
                          onClick={() => void onCopyClip(clip)}
                        >
                          复制视频文件
                        </button>
                        <button
                          type="button"
                          className="qt-link-btn"
                          onClick={() => go("library", { asset: clip.assetId })}
                        >
                          在素材库查看
                        </button>
                        <button
                          type="button"
                          className="qt-link-btn"
                          onClick={() => go("subtitles", { asset: clip.assetId })}
                        >
                          双语字幕
                        </button>
                        <button
                          type="button"
                          className="qt-link-btn"
                          onClick={() => go("studio", { asset: clip.assetId })}
                        >
                          AI 拉片
                        </button>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </Live>
      </motion.div>
    </AnimatePresence>
  );
}
