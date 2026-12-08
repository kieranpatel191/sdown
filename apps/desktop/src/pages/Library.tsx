// 素材库页（第二版界面规范见 docs/design/README.md）。
// 顶栏（毛玻璃）：标题和数量、类型分段控件、搜索、筛选（来源 / 时间 / 标签）、多选；下面是网格；右边一张详情浮卡。
// 主区不到 900px 宽时，详情改成盖在网格右边的浮卡，点了素材才出来（和下载页一样）。
// 功能和旧界面（ui/js/page-library.js、app-library.html）逐条对齐：分页读取、筛选和搜索、空库和没有匹配的说明、
// 文件不在了、详情（播放、胶片条、波形、信息、标签、在访达中显示、打开、复制来源链接、发给 AI、移除、移到废纸篓）、
// 转换 / 字幕 / 剪辑、多选后批量转换 / 拼接 / 加标签、后台任务的进度、#/library?asset= 和 ?search 跳转。
// 键盘：方向键换素材（不动画）、空格选上 / 取消（多选）、⌘A 全选、⌘⌫ 移到废纸篓、⌘F 搜索、Esc 退出多选或收起详情、Shift F10 右键菜单。
import {
  Album02Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  CheckmarkSquare02Icon,
  ClosedCaptionIcon,
  Delete02Icon,
  Download04Icon,
  PlusSignIcon,
  Search01Icon,
  SparklesIcon,
  Tag01Icon,
} from "@hugeicons/core-free-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Button } from "@/components/ui/button";
import { ContextMenu } from "@/components/ui/context-menu";
import { AlertDialog } from "@/components/ui/dialog";
import { DropdownMenu, type DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ShimmerText } from "@/components/ui/shimmer-loader";
import { TextField } from "@/components/ui/text-field";
import { Tooltip } from "@/components/ui/tooltip";
import { t, tAny } from "@/i18n";
import { errText, invoke } from "@/lib/bridge";
import { copyFilesToClipboardWithToast } from "@/lib/fcpxml";
import { home } from "@/lib/format";
import { useDelayed, useWideEnough } from "@/lib/hooks";
import { notify } from "@/lib/notify";
import { isMac, modKey } from "@/lib/os";
import { getPref, setPref } from "@/lib/prefs";
import { clearParams, go, useRoute } from "@/lib/route";
import { onEvent, useApp } from "@/lib/store";
import { Icon, SiteIcon } from "@/parts";
import { Topbar } from "@/shell/Topbar";
import { moveToTrash, openFile, removeFromLibrary, tagMany, TRASH, trash, useOps } from "./library/act";
import { BatchBar, transcribeMany } from "./library/Batch";
import { fileRest } from "./library/categories";
import { fetchAsset, knownAsset, remember, useHidden, useLibrary } from "./library/data";
import { Detail } from "./library/Detail";
import { GridSkeleton, Tile, type GridDensity } from "./library/Grid";
import { assetMenu, type Tool } from "./library/menu";
import { OrganizeDialog, type OrganizeMode } from "./library/Organize";
import {
  anyFilter,
  DAYS,
  emptyText,
  extraFilters,
  filterLabel,
  gridColumns,
  isMedia,
  isVideo,
  NO_FILTERS,
  siteKeyOf,
  type Asset,
  type Filters,
  type KindFilter,
  type LibPage,
} from "./library/model";
import "./library/library.css";

const EASE = [0.23, 1, 0.32, 1] as const;
const ZOOM_MIN = 156;
const ZOOM_STD = 240;
const ZOOM_MAX = 340;

function sameIds(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 回到素材库时还是上次的筛选和搜索（只在这次打开 sdown 期间记住） */
let lastFilters: Filters = NO_FILTERS;

export function Library() {
  const route = useRoute();
  const tasks = useApp((s) => s.tasks);
  const ops = useOps();
  const hidden = useHidden();
  const reduce = useReducedMotion();

  const [filters, setFilters] = useState<Filters>(lastFilters);
  const [qText, setQText] = useState(lastFilters.q);
  const lib = useLibrary(filters);

  const [selId, setSelId] = useState<number | null>(() => getPref<number | null>("libSel", null));
  /** 选中的素材不在当前列表里（跳转过来、被筛掉、在后面的页）：单独问来的那一条 */
  const [extra, setExtra] = useState<Asset | null>(null);
  /** 这次换选中是键盘触发的：详情直接换，不淡入淡出（配方 e2） */
  const [instant, setInstant] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [tool, setToolState] = useState<Tool>(() => getPref<Tool>("libTool", "convert"));
  /** 从菜单里点了某个处理：详情里「处理」那一节收着也要打开 */
  const [toolBump, setToolBump] = useState(0);
  const [picked, setPicked] = useState<number[]>([]);
  /** 最近一次选上 / 取消是键盘做的（空格、⌘A、Shift+方向键）：勾直接出现，不放大淡入 */
  const [kbdPick, setKbdPick] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [trashing, setTrashing] = useState<Asset[] | null>(null);
  const [zoom, setZoomState] = useState<number>(() => {
    const saved = Number(getPref<number>("libZoom", ZOOM_STD));
    return isFinite(saved) ? Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, saved)) : ZOOM_STD;
  });
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [draggingIds, setDraggingIds] = useState<number[]>([]);
  const [dropHover, setDropHover] = useState<string | null>(null);
  const [seekReq, setSeekReq] = useState<{ assetId: number; sec: number; seq: number } | null>(null);
  const [allVideos, setAllVideos] = useState<Asset[]>([]);
  const [transcribingAll, setTranscribingAll] = useState(false);
  const [transcribeProg, setTranscribeProg] = useState<{ cur: number; total: number; title: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const categories = useApp((s) => s.categories);
  const uncategorized = useApp((s) => s.uncategorized);
  const [orgMode, setOrgMode] = useState<OrganizeMode | null>(null);

  const setZoom = useCallback((next: number | ((z: number) => number)) => {
    setZoomState((prev) => {
      const val = typeof next === "function" ? next(prev) : next;
      const clamped = Math.round(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, val)));
      setPref("libZoom", clamped);
      return clamped;
    });
  }, []);

  const density: GridDensity = zoom < 185 ? "compact" : zoom > 295 ? "rich" : "normal";
  const gridStyle = useMemo(() => ({ ["--tile-min" as string]: `${zoom}px` }), [zoom]);

  const mainRef = useRef<HTMLElement>(null);
  const colRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /** Shift 点选的起点 */
  const anchor = useRef<number | null>(null);
  /** 选中以后要滚到它（跳转过来的）；scrollTick 让同一页里再跳一次时也会滚 */
  const scrollTo = useRef<number | null>(null);
  const [scrollTick, setScrollTick] = useState(0);

  // 搜索：打字时只改输入框，停 200ms 再查（和旧界面一样）
  useEffect(() => {
    const timer = setTimeout(() => setFilters((f) => (f.q === qText ? f : { ...f, q: qText })), 200);
    return () => clearTimeout(timer);
  }, [qText]);
  useEffect(() => {
    lastFilters = filters;
  }, [filters]);

  const items = useMemo(() => lib.items.filter((a) => !hidden.has(a.id)), [lib.items, hidden]);
  // 后面还有：底下那一行「正在读取更多」等 300ms 才出现、文字扫光（配方 m）；位置先留着，出现时列表不跳
  const hasMore = lib.loaded && !lib.done && items.length > 0;
  const moreSlow = useDelayed(hasMore, 300);
  // 藏起来（等着真删、还能撤销）的那几条不算数；真删以后列表刷新、它已经不在 lib.items 里了，也就不会多减一次
  const hiddenInList = lib.items.length - items.length;
  const total = Math.max(0, lib.total - hiddenInList);
  const all = Math.max(0, lib.all - hiddenInList);

  /** 正在单独问的那一条：问到之前详情先留着上一条，不闪一下第一条 */
  const [fetching, setFetching] = useState<number | null>(null);
  const prevSel = useRef<Asset | null>(null);
  const inList = items.find((a) => a.id === selId);
  const selected: Asset | null =
    inList ?? (extra && extra.id === selId && !hidden.has(extra.id) ? extra : null) ?? (fetching != null && fetching === selId ? prevSel.current : lib.loaded ? (items[0] ?? null) : null);
  prevSel.current = selected;
  const selecting = selectMode || picked.length > 0;
  const pickedAssets = useMemo(() => picked.map((id) => items.find((a) => a.id === id) ?? knownAsset(id)).filter(Boolean) as Asset[], [picked, items]);

  // 主区 900px 以上才把详情放在右边一列（和下载页同一个分界）；窄了改成点开才出来的浮卡
  const wide = useWideEnough(mainRef, 900, [], () => innerWidth - 16 - (innerWidth <= 760 || getPref("sideOff", false) ? 0 : 244) >= 900);

  // 回调里要拿到最新的列表和状态，又不想每次都换函数（卡片是 memo 的）
  const live = useRef({ items, selected, selecting, picked, wide });
  live.current = { items, selected, selecting, picked, wide };

  // 按住 Alt/Option 或双指捏合（ctrlKey）滚轮时平滑连续缩放卡片密度
  useEffect(() => {
    const el = colRef.current;
    if (!el) return;
    const onWheel = (e: globalThis.WheelEvent) => {
      if (!e.altKey && !e.ctrlKey) return;
      e.preventDefault();
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (!delta) return;
      const step = e.ctrlKey ? -delta * 1.4 : -delta * 0.45;
      setZoom((z) => z + Math.max(-28, Math.min(28, step)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [setZoom]);

  // 统计库里尚未识别台词的视频（用于搜词时零死角引导本机识别）
  const refreshUntranscribed = useCallback(() => {
    invoke<LibPage>("library_query", { q: { kind: "video", limit: 200, offset: 0 } })
      .then((res) => {
        res.items.forEach(remember);
        setAllVideos(res.items);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!lib.loaded) return;
    refreshUntranscribed();
    return onEvent("library", refreshUntranscribed);
  }, [lib.loaded, refreshUntranscribed]);

  const untranscribedVideos = useMemo(
    () => allVideos.filter((a) => isVideo(a) && a.exists && !a.has_transcript && !hidden.has(a.id)),
    [allVideos, hidden],
  );

  /* ---------------- 选中 ---------------- */

  /** how：mouse 点的（详情淡入淡出，窄窗口打开浮卡）；key 回车（不动画，打开浮卡）；nav 方向键（不动画，浮卡开关不变） */
  const select = useCallback((id: number, how: "mouse" | "key" | "nav" = "mouse") => {
    setSelId(id);
    setPref("libSel", id);
    setInstant(how !== "mouse");
    if (how !== "nav") setSheet(true);
  }, []);

  /** 单独问一条（不在当前列表里的） */
  const fetchOne = useCallback((id: number, loud: boolean) => {
    setFetching(id);
    fetchAsset(id).then((a) => {
      setFetching((f) => (f === id ? null : f));
      if (a) setExtra(a);
      else if (loud) notify(t("找不到这个素材"), t("可能已经从素材库里移除了"));
    });
  }, []);

  /** 按 id 选中（跳转、「原素材」、提示条上的「查看」）：列表里没有就单独问一次 */
  const selectById = useCallback(
    (id: number) => {
      select(id);
      scrollTo.current = id;
      setScrollTick((n) => n + 1);
      if (!live.current.items.some((a) => a.id === id)) fetchOne(id, true);
    },
    [select, fetchOne],
  );

  const handleImportFiles = useCallback(async () => {
    if (importing) return;
    setImporting(true);
    try {
      const imported = await invoke<Asset[]>("pick_import_files");
      if (imported && imported.length > 0) {
        imported.forEach(remember);
        lib.reload();
        refreshUntranscribed();
        selectById(imported[0].id);
        notify(
          "已导入本地媒体",
          imported.length > 1 ? `${imported[0].title} 等 ${imported.length} 项已加入素材库` : imported[0].title,
        );
      }
    } catch (e) {
      const msg = errText(e);
      if (msg && msg !== "CANCELLED") {
        notify("导入本地媒体未完成", msg);
      }
    } finally {
      setImporting(false);
    }
  }, [importing, lib, refreshUntranscribed, selectById]);

  // 打开素材库时，上次选的那一条不在第一页里：问一次；问不到就算了（选第一条）。只在刚打开时做——
  // 之后换了筛选、搜索，选中的不在结果里就换成结果的第一条，不再单独去问（访达、照片也是这样）
  const restored = useRef(false);
  useEffect(() => {
    if (!lib.loaded || restored.current) return;
    restored.current = true;
    if (selId != null && !inList && !(extra && extra.id === selId) && fetching !== selId) fetchOne(selId, false);
  }, [lib.loaded, selId, inList, extra, fetching, fetchOne]);

  // 单独问来的那一条，素材库变了也要跟着刷新（标签改了、文件没了）
  useEffect(
    () =>
      onEvent("library", () => {
        const x = live.current.selected;
        if (x && !live.current.items.some((a) => a.id === x.id)) fetchAsset(x.id).then((a) => a && setExtra(a));
      }),
    [],
  );

  // 选中的滚进可视区（跳转过来时）；只在需要时滚。它不在已经读到的几页里就算了——
  // 不能留着等，否则用户往下翻、读到它那一页时会突然跳过去
  useEffect(() => {
    const id = scrollTo.current;
    if (id == null || !lib.loaded) return;
    scrollTo.current = null;
    if (items.some((a) => a.id === id)) requestAnimationFrame(() => gridRef.current?.querySelector<HTMLElement>(`[data-id="${id}"]`)?.scrollIntoView({ block: "nearest" }));
  }, [items, lib.loaded, scrollTick]);

  /* ---------------- 跳转参数：?asset=<id>（下载完成的提示条、下载页、插件）、?search（侧栏搜索、⌘K） ---------------- */

  useEffect(() => {
    if (route.page !== "library") return;
    const p = route.params;
    let used = false;
    const id = Number(p.get("asset"));
    if (p.has("asset") && id) {
      used = true;
      selectById(id);
    }
    if (p.has("search")) {
      used = true;
      requestAnimationFrame(() => {
        searchRef.current?.focus();
        searchRef.current?.select();
      });
    }
    if (used) clearParams();
  }, [route, selectById]);

  /* ---------------- 翻页：滚到底附近要下一页；一页不够一屏时接着要 ---------------- */

  const fill = useCallback(() => {
    const el = colRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 600) lib.loadMore();
  }, [lib.loadMore]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (lib.loaded && !lib.done) requestAnimationFrame(fill);
  }, [lib.loaded, lib.done, items.length, fill]);

  // 换了筛选条件：回到顶上
  const fkey = JSON.stringify(filters);
  const firstKey = useRef(fkey);
  useEffect(() => {
    if (fkey === firstKey.current) return;
    firstKey.current = fkey;
    colRef.current?.scrollTo({ top: 0 });
    // 单独问来的那一条（跳转过来的）不再留着：选中的不在新结果里就换成第一条
    setExtra(null);
  }, [fkey]);

  /* ---------------- 多选 ---------------- */

  const togglePick = useCallback((id: number, kbd = false) => {
    setKbdPick(kbd);
    setPicked((L) => (L.includes(id) ? L.filter((x) => x !== id) : [...L, id]));
  }, []);
  const clearPicks = useCallback(() => {
    setPicked([]);
    setSelectMode(false);
  }, []);

  const onPress = useCallback(
    (a: Asset, e: MouseEvent) => {
      const L = live.current;
      if (e.shiftKey && anchor.current != null) {
        // Shift 点：从上次点的到这一个，全部选上
        const i = L.items.findIndex((x) => x.id === anchor.current);
        const j = L.items.findIndex((x) => x.id === a.id);
        if (i >= 0 && j >= 0) {
          const range = L.items.slice(Math.min(i, j), Math.max(i, j) + 1).map((x) => x.id);
          setKbdPick(false);
          setPicked((P) => [...P, ...range.filter((id) => !P.includes(id))]);
          return;
        }
      }
      anchor.current = a.id;
      if (modKey(e) || L.selecting) togglePick(a.id);
      else select(a.id);
    },
    [select, togglePick],
  );

  /** 双击：用默认程序打开（访达也是这样）；多选的时候双击只是选两下，不打开 */
  const onOpen = useCallback((a: Asset) => {
    if (!live.current.selecting) openFile(a);
  }, []);

  /** 点击卡片上的命中台词胶囊：选中并让右侧详情立即定位到对应时间码 */
  const onCueSeek = useCallback(
    (a: Asset, sec: number) => {
      select(a.id, "mouse");
      setSeekReq({ assetId: a.id, sec, seq: Date.now() });
    },
    [select],
  );

  /* ---------------- 空白处拉框多选（60fps 橡皮筋选区） ---------------- */

  const onColPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || e.pointerType === "touch") return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          ".lib-tile, button, input, textarea, select, a, label, .cp-topbar, .lib-batch, .lib-drop-shelf, .lib-untranscribed, [role='menu'], [popover], dialog",
        )
      ) {
        return;
      }
      const col = colRef.current;
      if (!col) return;
      const rect0 = col.getBoundingClientRect();
      // 点击在滚动条轨道上时不触发框选
      if (e.clientX > rect0.left + col.clientWidth || e.clientY > rect0.top + col.clientHeight) return;

      const startX = e.clientX - rect0.left + col.scrollLeft;
      const startY = e.clientY - rect0.top + col.scrollTop;
      const clientX0 = e.clientX;
      const clientY0 = e.clientY;
      const isShift = e.shiftKey;
      const isMod = modKey(e);
      const basePicked = isShift || isMod ? [...live.current.picked] : [];
      const baseSet = new Set(basePicked);

      let active = false;
      let rafId: number | null = null;
      let latestEv: globalThis.PointerEvent | null = null;
      let tileBoxes: { id: number; l: number; t: number; r: number; b: number }[] = [];

      const snapshotTiles = () => {
        const cRect = col.getBoundingClientRect();
        const sLeft = col.scrollLeft;
        const sTop = col.scrollTop;
        const nodes = gridRef.current?.querySelectorAll<HTMLElement>("[data-id]") ?? [];
        tileBoxes = Array.from(nodes, (el) => {
          const r = el.getBoundingClientRect();
          return {
            id: Number(el.dataset.id),
            l: r.left - cRect.left + sLeft,
            t: r.top - cRect.top + sTop,
            r: r.right - cRect.left + sLeft,
            b: r.bottom - cRect.top + sTop,
          };
        });
      };

      const flush = () => {
        rafId = null;
        const ev = latestEv;
        if (!ev) return;
        const cRect = col.getBoundingClientRect();
        if (ev.clientY < cRect.top + 64 && col.scrollTop > 0) {
          col.scrollTop = Math.max(0, col.scrollTop - 14);
        } else if (ev.clientY > cRect.bottom - 32 && col.scrollTop < col.scrollHeight - col.clientHeight) {
          col.scrollTop = Math.min(col.scrollHeight - col.clientHeight, col.scrollTop + 14);
        }
        const curX = Math.max(0, Math.min(col.scrollWidth, ev.clientX - cRect.left + col.scrollLeft));
        const curY = Math.max(0, Math.min(col.scrollHeight, ev.clientY - cRect.top + col.scrollTop));
        const boxL = Math.min(startX, curX);
        const boxT = Math.min(startY, curY);
        const boxR = Math.max(startX, curX);
        const boxB = Math.max(startY, curY);
        setMarquee({ left: boxL, top: boxT, width: boxR - boxL, height: boxB - boxT });

        const hits = tileBoxes
          .filter((tb) => !(tb.r < boxL || tb.l > boxR || tb.b < boxT || tb.t > boxB))
          .map((tb) => tb.id);
        const hitSet = new Set(hits);
        const nextPicked = isMod
          ? [...basePicked.filter((id) => !hitSet.has(id)), ...hits.filter((id) => !baseSet.has(id))]
          : isShift
            ? [...basePicked, ...hits.filter((id) => !baseSet.has(id))]
            : hits;

        setKbdPick(true);
        setPicked((prev) => (sameIds(prev, nextPicked) ? prev : nextPicked));
      };

      const onMove = (ev: globalThis.PointerEvent) => {
        latestEv = ev;
        if (!active) {
          if (Math.hypot(ev.clientX - clientX0, ev.clientY - clientY0) <= 5) return;
          active = true;
          document.body.style.userSelect = "none";
          snapshotTiles();
        }
        if (rafId == null) rafId = requestAnimationFrame(flush);
      };

      const onEnd = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        if (rafId != null) cancelAnimationFrame(rafId);
        document.body.style.userSelect = "";
        if (active) {
          setMarquee(null);
        } else if (!isShift && !isMod && (live.current.picked.length > 0 || selectMode)) {
          clearPicks();
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [clearPicks, selectMode],
  );

  /* ---------------- 叠牌拖拽归类与移到废纸篓 ---------------- */

  const endDrag = useCallback(() => {
    setDraggingIds((prev) => {
      if (!prev.length) return prev;
      window.dispatchEvent(new CustomEvent("sdown-lib-drag", { detail: { active: false, ids: [] } }));
      return [];
    });
    setDropHover(null);
  }, []);

  useEffect(() => {
    if (!draggingIds.length) return;
    const stop = () => endDrag();
    window.addEventListener("dragend", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("dragend", stop);
      window.removeEventListener("drop", stop);
    };
  }, [draggingIds.length, endDrag]);

  const onTileDragStart = useCallback((a: Asset, e: ReactDragEvent<HTMLDivElement>) => {
    const L = live.current;
    const dragList = L.picked.includes(a.id)
      ? L.picked.map((id) => L.items.find((x) => x.id === id) ?? knownAsset(id)).filter((x): x is Asset => Boolean(x && x.exists))
      : [a];
    const finalList = dragList.length ? dragList : [a];
    const ids = finalList.map((x) => x.id);

    e.dataTransfer.effectAllowed = "copyMove";
    e.dataTransfer.setData("application/x-sdown-assets", JSON.stringify(ids));
    e.dataTransfer.setData("text/plain", finalList.map((x) => x.path).join("\n"));

    // 定制叠牌拖拽残影（挂到屏幕外一帧，接管系统原生整卡半透明大图）
    const ghost = document.createElement("div");
    ghost.className = "lib-drag-ghost" + (ids.length > 1 ? " stacked" : "");
    const titleSpan = document.createElement("span");
    titleSpan.className = "ttl";
    titleSpan.textContent = a.title;
    ghost.appendChild(titleSpan);
    if (ids.length > 1) {
      const badge = document.createElement("b");
      badge.className = "cnt num";
      badge.textContent = `${ids.length}`;
      ghost.appendChild(badge);
    }
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 18, 18);
    requestAnimationFrame(() => ghost.remove());

    setDraggingIds(ids);
    window.dispatchEvent(new CustomEvent("sdown-lib-drag", { detail: { active: true, ids } }));
  }, []);

  const dragAssets = useMemo(
    () => draggingIds.map((id) => items.find((a) => a.id === id) ?? knownAsset(id)).filter(Boolean) as Asset[],
    [draggingIds, items],
  );
  const draggingSet = useMemo(() => new Set(draggingIds), [draggingIds]);
  const dropTags = useMemo(() => {
    const presets = ["精选", "待剪", "配乐"];
    const top = lib.tags
      .map(([tg]) => tg)
      .filter((tg) => !presets.includes(tg))
      .slice(0, 4);
    return [...presets, ...top].slice(0, 6);
  }, [lib.tags]);

  /* ---------------- 键盘（网格里） ---------------- */

  const onTileKey = useCallback(
    (a: Asset, e: KeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;
      const L = live.current;
      const i = L.items.findIndex((x) => x.id === a.id);
      const cols = gridColumns(gridRef.current);
      const step: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols };
      let next: number | null = null;
      if (e.key in step) next = Math.max(0, Math.min(L.items.length - 1, i + step[e.key]));
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = L.items.length - 1;
      if (next != null) {
        e.preventDefault();
        const b = L.items[next];
        if (!b) return;
        // 键盘换选中：即时，不做任何动画（配方 1.10）；Shift+方向键顺手选上（多选）
        if (e.shiftKey) {
          setKbdPick(true);
          setPicked((P) => (P.includes(b.id) ? P : [...P, b.id]));
        }
        select(b.id, "nav");
        requestAnimationFrame(() => gridRef.current?.querySelector<HTMLElement>(`[data-id="${b.id}"]`)?.focus());
        return;
      }
      if (e.key === " ") {
        e.preventDefault();
        if (L.selecting) {
          togglePick(a.id, true);
        } else {
          select(a.id, "nav");
          window.dispatchEvent(new CustomEvent("sdown-quicklook", { detail: { assetId: a.id } }));
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (L.selecting) togglePick(a.id, true);
        else select(a.id, "key");
      } else if (((e.key === "Backspace" || e.key === "Delete") && modKey(e)) || (!isMac && e.key === "Delete" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey)) {
        // macOS ⌘⌫；Windows、Linux 照文件管理器的习惯，单按 Delete 也是移到回收站（都先弹确认）
        e.preventDefault();
        if (L.picked.length > 0) {
          const batch = L.picked.map((id) => L.items.find((x) => x.id === id) ?? knownAsset(id)).filter(Boolean) as Asset[];
          if (batch.length) setTrashing(batch);
        } else if (a.exists) {
          setTrashing([a]);
        } else {
          askRemove(a);
        }
      }
    },
    [select, togglePick], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // 页面级的快捷键：⌘F 搜索、⌘A 全选（Windows、Linux 是 Ctrl，lib/os.ts 的 modKey）、Esc 退出多选 / 收起浮卡
  useEffect(() => {
    const f = (e: globalThis.KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el?.closest("input, textarea, select, [contenteditable]");
      const inLayer = !!el?.closest("dialog, [popover], [role=menu]");
      if (modKey(e) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (modKey(e) && e.key.toLowerCase() === "a" && !typing && !inLayer) {
        e.preventDefault();
        setKbdPick(true);
        setPicked(live.current.items.map((a) => a.id));
      } else if (!typing && !inLayer && !e.defaultPrevented && (((e.key === "Backspace" || e.key === "Delete") && modKey(e)) || (!isMac && e.key === "Delete" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey))) {
        if (live.current.picked.length > 0) {
          e.preventDefault();
          const batch = live.current.picked.map((id) => live.current.items.find((x) => x.id === id) ?? knownAsset(id)).filter(Boolean) as Asset[];
          if (batch.length) setTrashing(batch);
        }
      } else if (
        e.key === " " &&
        !typing &&
        !inLayer &&
        !e.defaultPrevented &&
        !el?.closest("button, a, [role='button'], [role='slider'], [role='checkbox']")
      ) {
        if (!live.current.selecting && live.current.selected) {
          e.preventDefault();
          window.dispatchEvent(
            new CustomEvent("sdown-quicklook", { detail: { assetId: live.current.selected.id } }),
          );
        }
      } else if (
        modKey(e) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "c" &&
        !typing &&
        !inLayer &&
        !window.getSelection()?.toString()
      ) {
        const targets =
          live.current.picked.length > 0
            ? (live.current.picked
                .map((id) => live.current.items.find((x) => x.id === id) ?? knownAsset(id))
                .filter((x): x is Asset => Boolean(x && x.exists)))
            : live.current.selected?.exists
              ? [live.current.selected]
              : [];
        if (targets.length > 0) {
          e.preventDefault();
          void copyFilesToClipboardWithToast(
            targets.map((x) => x.path),
            targets.length > 1 ? `已复制 ${targets.length} 个媒体文件` : "媒体文件已复制到剪贴板",
            "可直接 ⌘V 粘贴进剪映、Final Cut Pro、达芬奇或微信",
          );
        }
      } else if (e.key === "Escape" && !typing && !inLayer && !e.defaultPrevented) {
        if (live.current.picked.length || selectMode) clearPicks();
        else if (!live.current.wide) setSheet(false);
      }
    };
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, [selectMode, clearPicks]);

  /* ---------------- 移除、移到废纸篓 ---------------- */

  /** 选中的那一条要被藏起来了：先换到下一条（和旧界面一样，下一条没有就上一条） */
  const stepAway = useCallback(
    (a: Asset) => {
      const L = live.current.items;
      const k = L.findIndex((x) => x.id === a.id);
      setPicked((P) => P.filter((id) => id !== a.id));
      if (live.current.selected?.id !== a.id) return;
      const next = L[k + 1] ?? L[k - 1];
      if (next) select(next.id, "nav");
      else setSheet(false);
    },
    [select],
  );
  const askRemove = useCallback(
    (a: Asset) => {
      stepAway(a);
      removeFromLibrary(a, () => select(a.id));
    },
    [stepAway, select],
  );
  const askTrash = useCallback((a: Asset) => setTrashing([a]), []);
  const askBatchTrash = useCallback(() => {
    if (pickedAssets.length) setTrashing(pickedAssets);
  }, [pickedAssets]);
  const lastTrash = useRef<Asset[] | null>(null);
  if (trashing && trashing.length) lastTrash.current = trashing;
  const tjList = lastTrash.current ?? [];
  const tjOne = tjList.length === 1 ? tjList[0] : null;

  /* ---------------- 处理：右键菜单里点「转换…」之类 ---------------- */

  const setTool = useCallback((tl: Tool) => {
    setToolState(tl);
    setPref("libTool", tl);
    setPref("lsec:tools", true);
  }, []);
  const openTool = useCallback(
    (a: Asset, tl: Tool) => {
      select(a.id);
      setTool(tl);
      setToolBump((n) => n + 1);
    },
    [select, setTool],
  );

  /* ---------------- 进度：后台任务（转换、字幕……，包括 AI 助手发起的）按素材画在卡片上 ---------------- */

  const progressOf = useMemo(() => {
    const m = new Map<number, number>();
    for (const task of Object.values(tasks)) if (task.st === "run" && task.assetId != null) m.set(task.assetId, Math.max(m.get(task.assetId) ?? 0, task.pct));
    for (const [k, op] of Object.entries(ops)) {
      const id = Number(k.split(":")[0]);
      if (op.st === "queued" && !m.has(id)) m.set(id, -1);
      if (op.st === "run" && !m.has(id)) m.set(id, op.p);
    }
    return m;
  }, [tasks, ops]);

  /* ---------------- 顶栏 ---------------- */

  const setF = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const clearFilters = () => {
    setQText("");
    setFilters({ ...NO_FILTERS });
  };
  const sub = !lib.loaded ? "" : anyFilter(filters) ? t("{total} / {n}项", { total, n: all }) : t("{n}项", { n: all });

  // 站点名是存下来的中文原文（「哔哩哔哩」「本地」），显示时 tAny；筛选条件里照旧存原文
  const filterItems: DropdownMenuItem[] = useMemo(() => {
    const top = lib.sites.slice(0, 7);
    const rest = lib.sites.slice(7);
    const siteItem = ([s, n]: [string, number]): DropdownMenuItem => ({
      label: tAny(s),
      description: t("{n}项", { n }),
      logo: <SiteIcon site={siteKeyOf(s)} size={14} />,
      checked: filters.site === s,
      onSelect: () => setF({ site: filters.site === s ? "" : s }),
    });
    const L: DropdownMenuItem[] = [{ label: t("全部来源"), checked: !filters.site, onSelect: () => setF({ site: "" }) }, ...top.map(siteItem)];
    if (rest.length) L.push({ label: t("更多来源"), description: rest.some(([s]) => s === filters.site) ? tAny(filters.site) : undefined, submenu: rest.map(siteItem) });
    DAYS.forEach((d, i) => L.push({ label: t(d.label), divider: i === 0, checked: filters.days === d.v, onSelect: () => setF({ days: d.v }) }));
    if (lib.tags.length)
      L.push({
        label: t("标签"),
        description: filters.tag || t("全部"),
        divider: true,
        submenu: [
          { label: t("全部标签"), checked: !filters.tag, onSelect: () => setF({ tag: "" }) },
          ...lib.tags.slice(0, 40).map(([tag, n]) => ({ label: tag, description: t("{n}项", { n }), checked: filters.tag === tag, onSelect: () => setF({ tag }) })),
        ],
      });
    if (extraFilters(filters)) L.push({ label: t("清除筛选"), icon: Cancel01Icon, divider: true, onSelect: () => setF({ site: "", days: 0, tag: "" }) });
    return L;
  }, [lib.sites, lib.tags, filters]); // eslint-disable-line react-hooks/exhaustive-deps

  const topbar = (
    <Topbar
      title={t("素材库")}
      sub={sub}
      mid={
        <SegmentedControl
          aria-label={t("素材类型")}
          size="sm"
          value={filters.kind || "all"}
          onChange={(v) => setF({ kind: (v === "all" ? "" : v) as KindFilter })}
          options={[
            { value: "all", label: t("全部") },
            { value: "video", label: t("视频§顶栏按类型筛选的分段控件") },
            { value: "audio", label: t("音频§顶栏按类型筛选的分段控件") },
            { value: "image", label: t("图片§顶栏按类型筛选的分段控件") },
          ]}
        />
      }
      end={
        <>
          <TextField
            ref={searchRef}
            size="sm"
            type="search"
            aria-label={t("搜索素材")}
            placeholder={t("搜标题、标签、字幕里的话")}
            prefix={<Icon icon={Search01Icon} size={15} />}
            className="cp-libsearch lib-search"
            value={qText}
            clearable
            onChange={(e) => setQText(e.target.value)}
            onKeyDown={(e) => {
              // 搜索框里按 ↓：到网格里第一张
              if (e.key === "ArrowDown" && items.length) {
                e.preventDefault();
                const id = live.current.selected?.id ?? items[0].id;
                gridRef.current?.querySelector<HTMLElement>(`[data-id="${id}"]`)?.focus();
              }
            }}
          />
          <div className="lib-zoom" role="group" aria-label="卡片缩放">
            <button
              type="button"
              className="lib-zoom-btn"
              aria-label="缩小卡片"
              disabled={zoom <= ZOOM_MIN}
              onClick={() => setZoom((z) => z - 28)}
            >
              <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden>
                <path d="M2.2 6h7.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
            <Tooltip content={`卡片大小 · 双击恢复默认（${isMac ? "⌥" : "Alt"} + 滚轮缩放）`}>
              <input
                type="range"
                className="lib-zoom-slider"
                aria-label="缩略图大小"
                min={ZOOM_MIN}
                max={ZOOM_MAX}
                step={2}
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
                onDoubleClick={() => setZoom(ZOOM_STD)}
              />
            </Tooltip>
            <button
              type="button"
              className="lib-zoom-btn"
              aria-label="放大卡片"
              disabled={zoom >= ZOOM_MAX}
              onClick={() => setZoom((z) => z + 28)}
            >
              <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden>
                <path d="M6 2.2v7.6M2.2 6h7.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <Tooltip content="用 AI 自动按主题归类素材（支持本机 ACP / 离线小模型 / 云端 API）">
            <Button
              variant="secondary"
              size="sm"
              className="cp-pill"
              icon={<Icon icon={SparklesIcon} size={13.5} />}
              onClick={() => setOrgMode(categories.length ? "manage" : "organize")}
            >
              {categories.length ? "分类" : "AI 归类"}
            </Button>
          </Tooltip>
          <Tooltip content="导入本地视频、音频或图片到素材库">
            <Button
              variant="secondary"
              size="sm"
              className="cp-pill"
              loading={importing}
              onClick={() => void handleImportFiles()}
            >
              + 导入
            </Button>
          </Tooltip>
          <DropdownMenu
            align="end"
            aria-label={t("筛选素材")}
            items={filterItems}
            trigger={({ triggerProps }) => (
              <Button variant="ghost" size="sm" className="lib-filter" data-on={extraFilters(filters) || undefined} iconRight={<Icon icon={ArrowDown01Icon} size={14} />} {...triggerProps}>
                {filterLabel(filters)}
              </Button>
            )}
          />
          <Tooltip content={selecting ? t("退出多选") : t("多选：批量转换、拼接、加标签")}>
            <button
              className="cp-round lib-multi"
              aria-label={selecting ? t("退出多选") : t("多选")}
              aria-pressed={selecting}
              onClick={() => (selecting ? clearPicks() : setSelectMode(true))}
            >
              <Icon icon={CheckmarkSquare02Icon} size={16} />
            </button>
          </Tooltip>
        </>
      }
    />
  );

  /* ---------------- 网格 ---------------- */

  const numbered = picked.length > 1;
  const focusId = selected && items.some((a) => a.id === selected.id) ? selected.id : (items[0]?.id ?? null);
  const empty = emptyText(lib.all, filters);

  const grid = !lib.loaded ? (
    <GridSkeleton style={gridStyle} density={density} />
  ) : items.length ? (
    <ContextMenu
      aria-label={t("素材的操作")}
      onOpenChange={(open, el) => {
        // 右键点在哪一张上，就先选中哪一张（访达也是这样）
        const id = Number(el?.closest<HTMLElement>("[data-id]")?.dataset.id);
        if (open && id && !live.current.selecting) select(id);
      }}
      items={(el) => {
        const id = Number(el.closest<HTMLElement>("[data-id]")?.dataset.id);
        const a = live.current.items.find((x) => x.id === id);
        if (!a) return [];
        return assetMenu(a, { tool: openTool, pick: (x) => togglePick(x.id), picked: live.current.picked.includes(a.id), askTrash, askRemove });
      }}
    >
      <div
        ref={gridRef}
        className="cp-grid lib-grid"
        role="listbox"
        aria-label={t("素材")}
        aria-multiselectable={selecting}
        style={gridStyle}
        data-density={density}
        data-selecting={selecting || undefined}
        data-kbd={kbdPick || undefined}
      >
        {items.map((a) => {
          const hits = lib.cueHits[String(a.id)];
          return (
            <Tile
              key={a.id}
              a={a}
              selected={selecting ? picked.includes(a.id) : selected?.id === a.id}
              pick={picked.indexOf(a.id) + 1}
              numbered={numbered}
              progress={progressOf.get(a.id) ?? null}
              focusable={a.id === focusId}
              dragging={draggingSet.has(a.id)}
              cueHit={hits?.[0]}
              cueCount={hits?.length ?? 0}
              onPress={onPress}
              onPick={(x) => togglePick(x.id)}
              onOpen={onOpen}
              onKey={onTileKey}
              onCueSeek={onCueSeek}
              onOpenAsset={selectById}
              onDragStart={onTileDragStart}
              onDragEnd={endDrag}
            />
          );
        })}
      </div>
    </ContextMenu>
  ) : (
    <div className="cp-listempty">
      <EmptyState
        bare
        tall
        icon={lib.all || anyFilter(filters) ? Search01Icon : Album02Icon}
        title={empty.title}
        text={empty.text}
        action={
          empty.clear ? (
            <Button variant="secondary" size="sm" className="cp-pill" onClick={clearFilters}>
              {t("清除筛选和搜索")}
            </Button>
          ) : !lib.all ? (
            <div style={{ display: "flex", gap: 8 }}>
              <Button
                variant="primary"
                size="sm"
                className="cp-pill"
                loading={importing}
                icon={<Icon icon={PlusSignIcon} size={14} />}
                onClick={() => void handleImportFiles()}
              >
                + 导入本地媒体
              </Button>
              <Button variant="secondary" size="sm" className="cp-pill" icon={<Icon icon={Download04Icon} size={14} />} onClick={() => go("downloads")}>
                {t("去下载")}
              </Button>
            </div>
          ) : undefined
        }
      />
    </div>
  );

  const detail = (onClose?: () => void) =>
    selected && (
      <Detail
        a={selected}
        instant={instant}
        tool={isMedia(selected) ? tool : "convert"}
        onTool={setTool}
        onAskTrash={askTrash}
        onAskRemove={askRemove}
        onOpenAsset={selectById}
        openTools={toolBump}
        seekRequest={seekReq}
        onClose={onClose}
      />
    );

  const showUntranscribedBar = lib.loaded && filters.q.trim().length >= 2 && (untranscribedVideos.length > 0 || transcribingAll);

  const handleDropTag = (tag: string, e: ReactDragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const targets = dragAssets;
    endDrag();
    if (targets.length) void tagMany(targets, tag);
  };

  const handleDropTrash = (e: ReactDragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const targets = dragAssets;
    endDrag();
    if (!targets.length) return;
    const idSet = new Set(targets.map((x) => x.id));
    if (live.current.selected && idSet.has(live.current.selected.id)) {
      const next = live.current.items.find((x) => !idSet.has(x.id));
      if (next) select(next.id, "nav");
      else setSheet(false);
    }
    setPicked((P) => P.filter((id) => !idSet.has(id)));
    if (targets.length === 1) {
      const one = targets[0];
      if (one.exists) trash(one, () => select(one.id));
      else removeFromLibrary(one, () => select(one.id));
      return;
    }
    for (const item of targets) {
      if (item.exists) trash(item);
      else removeFromLibrary(item);
    }
  };

  const runBatchTranscribeAll = async () => {
    if (transcribingAll || !untranscribedVideos.length) return;
    setTranscribingAll(true);
    try {
      await transcribeMany(untranscribedVideos, (cur, tot, ttl) => {
        setTranscribeProg({ cur, total: tot, title: ttl });
      });
      refreshUntranscribed();
      lib.reload();
    } finally {
      setTranscribingAll(false);
      setTranscribeProg(null);
    }
  };

  const dropOff = reduce ? { opacity: 0 } : { opacity: 0, transform: "translateY(20px)" };

  return (
    <main ref={mainRef} className={`cp-main cp-lib${wide && selected ? "" : " solo"}`}>
      <div className="cp-listwrap">
        <div
          className="cp-col lib-col"
          ref={colRef}
          onScroll={fill}
          onPointerDown={onColPointerDown}
          data-batch={selecting || draggingIds.length > 0 || undefined}
        >
          {topbar}
          {categories.length > 0 && (
            <div className="lib-catbar" role="region" aria-label="素材分类筛选">
              <button
                type="button"
                className="lib-catpill"
                aria-pressed={filters.categoryId == null}
                onClick={() => setF({ categoryId: null })}
              >
                全部 <span className="n">{all}</span>
              </button>
              {categories.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="lib-catpill"
                  aria-pressed={filters.categoryId === c.id}
                  title={c.desc || c.name}
                  onClick={() => setF({ categoryId: filters.categoryId === c.id ? null : c.id })}
                >
                  {c.name} <span className="n">{c.count}</span>
                </button>
              ))}
              {uncategorized > 0 && (
                <button
                  type="button"
                  className="lib-catpill"
                  aria-pressed={filters.categoryId === 0}
                  onClick={() => setF({ categoryId: filters.categoryId === 0 ? null : 0 })}
                >
                  未分类 <span className="n">{uncategorized}</span>
                </button>
              )}
              <span className="lib-catbar-end">
                {uncategorized > 0 && (
                  <Button variant="ghost" size="sm" onClick={() => void fileRest()}>
                    归类未分类
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={() => setOrgMode("organize")}>
                  AI 整理
                </Button>
              </span>
            </div>
          )}
          {grid}
          {showUntranscribedBar && (
            <div className="lib-untranscribed" role="status" aria-live="polite">
              <Icon icon={ClosedCaptionIcon} size={15} className="ico" />
              <span className="txt">
                {transcribingAll && transcribeProg
                  ? `正在本机识别台词（${transcribeProg.cur}/${transcribeProg.total}）· ${transcribeProg.title}`
                  : `库里还有 ${untranscribedVideos.length} 个视频尚未识别台词，可能包含你要找的话`}
              </span>
              <Button
                size="sm"
                variant="secondary"
                className="cp-pill"
                loading={transcribingAll}
                onClick={runBatchTranscribeAll}
              >
                {transcribingAll ? "正在识别…" : "一键本机识别台词"}
              </Button>
            </div>
          )}
          {hasMore && (
            <div className="lib-more" aria-live="polite">
              {moreSlow && <ShimmerText className="cp-wait">{t("正在读取更多")}</ShimmerText>}
            </div>
          )}
          {marquee && (
            <div
              className="lib-marquee"
              aria-hidden
              style={{
                left: marquee.left,
                top: marquee.top,
                width: marquee.width,
                height: marquee.height,
              }}
            />
          )}
        </div>
        <div className="lib-batch-wrap">
          <AnimatePresence mode="wait">
            {draggingIds.length > 0 ? (
              <motion.div
                key="dropshelf"
                className="lib-drop-shelf"
                role="region"
                aria-label="拖拽归类与废纸篓"
                initial={dropOff}
                animate={{ opacity: 1, transform: "translateY(0px)" }}
                exit={dropOff}
                transition={{ type: "spring", duration: 0.28, bounce: 0 }}
              >
                <span className="lead num">
                  <Icon icon={Tag01Icon} size={13.5} />
                  <span>拖入打标签（{draggingIds.length}）</span>
                </span>
                <div className="tags">
                  {dropTags.map((tag) => (
                    <div
                      key={tag}
                      className="lib-drop-pill"
                      data-over={dropHover === `tag:${tag}` || undefined}
                      onDragOver={(e) => {
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "copy";
                        if (dropHover !== `tag:${tag}`) setDropHover(`tag:${tag}`);
                      }}
                      onDragLeave={() => setDropHover((h) => (h === `tag:${tag}` ? null : h))}
                      onDrop={(e) => handleDropTag(tag, e)}
                    >
                      #{tag}
                    </div>
                  ))}
                </div>
                <span className="sep" aria-hidden />
                <div
                  className="lib-drop-trash"
                  data-over={dropHover === "trash" || undefined}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dropHover !== "trash") setDropHover("trash");
                  }}
                  onDragLeave={() => setDropHover((h) => (h === "trash" ? null : h))}
                  onDrop={handleDropTrash}
                >
                  <Icon icon={Delete02Icon} size={14} />
                  <span>松手移到{t(TRASH)}</span>
                </div>
              </motion.div>
            ) : selecting ? (
              <BatchBar key="batch" picked={pickedAssets} tags={lib.tags} onAskTrash={askBatchTrash} onClear={clearPicks} onDone={clearPicks} />
            ) : null}
          </AnimatePresence>
        </div>
      </div>

      {selected && wide && (
        <aside className="cp-detail" aria-label={t("素材详情")}>
          {detail()}
        </aside>
      )}
      {!wide && (
        <AnimatePresence>
          {sheet && selected && (
            <motion.div
              key="scrim"
              className="cp-detail-scrim"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              onClick={() => setSheet(false)}
            />
          )}
          {sheet && selected && (
            // 窄窗口的详情浮卡：从右边滑进来 200ms ease-out-quart，收起 150ms（配方 e1，和下载页同样的数值）。
            // 打开的同时详情在画图、读波形，主线程忙：写成 transform 字符串走合成层（课程 04/02），不用 Motion 的 x；
            // 字符串 transform 不归 MotionConfig 管，减少动效时自己换成只淡入淡出
            <motion.aside
              key="sheet"
              className="cp-detail float"
              aria-label={t("素材详情")}
              initial={reduce ? { opacity: 0 } : { transform: "translateX(110%)", opacity: 0 }}
              animate={{ ...(reduce ? {} : { transform: "translateX(0%)" }), opacity: 1, transition: { duration: 0.2, ease: [0.165, 0.84, 0.44, 1] } }}
              exit={reduce ? { opacity: 0, transition: { duration: 0.15, ease: EASE } } : { transform: "translateX(110%)", opacity: 0, transition: { duration: 0.15, ease: EASE } }}
            >
              {detail(() => setSheet(false))}
            </motion.aside>
          )}
        </AnimatePresence>
      )}

      <AlertDialog
        className="cp"
        open={!!trashing && trashing.length > 0}
        onOpenChange={(o) => !o && setTrashing(null)}
        title={tjOne ? t("把这个文件移到{trash}？", { trash: t(TRASH) }) : tAny("把这 {n} 个素材移到{trash}？", { n: tjList.length, trash: t(TRASH) })}
        description={
          tjOne
            ? tjOne.title
            : tjList
                .slice(0, 3)
                .map((x) => x.title)
                .join("、") + (tjList.length > 3 ? ` 等 ${tjList.length} 项` : "")
        }
        confirmLabel={moveToTrash()}
        cancelLabel={t("先不删")}
        danger
        onConfirm={() => {
          if (!tjList.length) return;
          if (tjOne) {
            stepAway(tjOne);
            if (tjOne.exists) trash(tjOne, () => select(tjOne.id));
            else removeFromLibrary(tjOne, () => select(tjOne.id));
            return;
          }
          const ids = new Set(tjList.map((x) => x.id));
          if (live.current.selected && ids.has(live.current.selected.id)) {
            const next = live.current.items.find((x) => !ids.has(x.id));
            if (next) select(next.id, "nav");
            else setSheet(false);
          }
          clearPicks();
          for (const a of tjList) {
            if (a.exists) trash(a);
            else removeFromLibrary(a);
          }
        }}
      >
        <p className="cp-dlg-p">
          {t("文件会移到{trash}，素材库里也不再显示。几秒内可以撤销，之后想找回的话，可以去{trash}里拿。", { trash: t(TRASH) })}
          {tjOne && <span className="lib-dlg-path">{home(tjOne.path)}</span>}
        </p>
      </AlertDialog>
      <OrganizeDialog
        open={orgMode != null}
        mode={orgMode ?? "organize"}
        onClose={() => setOrgMode(null)}
        onMode={(m) => setOrgMode(m)}
      />
    </main>
  );
}
