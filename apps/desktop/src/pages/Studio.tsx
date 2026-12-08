// 「AI 拉片」独立工作台（#/studio）：
// 1. 🎭 多角色 Skill 拉片（7 大内置大师拉片角色 + 可视化提示词设计工坊 + 杂志级结构化报告预览与一键 .md 导出）
// 2. 🎬 CFLIM 分镜卡（连续时间窗客观观察 + 4 点 #HEX 色板 + 3×4 导演分镜联系表海报）
// 3. ⚡ AI 高光切片（金句高能段落提炼 + 批量无损切片入库 + FCP/达芬奇 .fcpxml 时间线导出）
// 严格遵循 docs/design/README.md 与 docs/MOTION.md：中性近白、轻玻璃顶栏、近黑胶囊主按钮、全量 tabular-nums 与深色模式支持。
import "./studio/studio.css";
import {
  Alert02Icon,
  Cancel01Icon,
  ClosedCaptionIcon,
  Copy01Icon,
  Download04Icon,
  Edit02Icon,
  Folder01Icon,
  Image02Icon,
  PlayIcon,
  PlusSignIcon,
  ScissorIcon,
  Search01Icon,
  Settings02Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useReducedMotion } from "motion/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ShimmerText } from "@/components/ui/shimmer-loader";
import { TextField } from "@/components/ui/text-field";
import { Tooltip } from "@/components/ui/tooltip";
import { t, tAny } from "@/i18n";
import { errText, fileSrc, invoke, native, platform, reveal } from "@/lib/bridge";
import {
  exportFcpxmlFile,
  renderContactSheetPng,
  saveOrCopyDataUrlPng,
} from "@/lib/fcpxml";
import { etaText, home } from "@/lib/format";
import { notify } from "@/lib/notify";
import { REVEAL } from "@/lib/os";
import {
  hasOpenOverlay,
  isMenuOrToggleTarget,
  isTypingTarget,
  toggleMediaMute,
  toggleMediaPlay,
  toggleVideoFullscreen,
} from "@/lib/playerKeys";
import { getPref, setPref } from "@/lib/prefs";
import { clearParams, go, useRoute, type Page } from "@/lib/route";
import { onEvent, useApp } from "@/lib/store";
import type { AiStatus, AssetAnalysis, CflimReport, CflimWindow, HighlightClip } from "@/lib/types";
import { Icon, ProgressBar } from "@/parts";
import { EngineOrb } from "@/parts/EngineOrb";
import { copyWithToast, getDialog, openDialog, subscribeDialog } from "@/shell/actions";
import { Topbar } from "@/shell/Topbar";
import { fetchAsset, remember } from "./library/data";
import { Cover } from "./library/Grid";
import { isAudio, isMedia, isVideo, mmss, siteName, type Asset, type Cue, type LibPage, type NewFile } from "./library/model";
import { ReportPreview, type SkillReport } from "./studio/ReportPreview";
import {
  FALLBACK_MASTER_SKILLS,
  SkillWorkshopModal,
  type AcpStatusPayload,
  type BreakdownSkill,
} from "./studio/SkillWorkshopModal";

export type StudioMode = "skills" | "cflim" | "highlights";
type ShotFilter = "all" | "wide" | "closeup" | "motion" | "lighting" | "uncertain";
type HlSort = "score" | "time";
type Swatch = { hex: string; name: string };

/** 兼容真实后端（startS / endS 扁平字段）与 ?mock 演示后端（window.startS / window.endS） */
function winBounds(w: CflimWindow): { startS: number; endS: number } {
  const raw = w as CflimWindow & { startS?: number; endS?: number };
  const startS = Number.isFinite(w.window?.startS) ? w.window.startS : (raw.startS ?? 0);
  const endS = Number.isFinite(w.window?.endS) ? w.window.endS : (raw.endS ?? startS + 15);
  return { startS: Math.max(0, startS), endS: Math.max(startS + 0.5, endS) };
}

function isAiConfigured(st: AiStatus | null): boolean {
  if (!st) return false;
  if (st.provider === "ollama") {
    return st.ollama.installed && (st.ollama.running || st.ollama.models.length > 0);
  }
  if (st.ollama.running && st.ollama.models.length > 0 && !st.baseUrl.trim()) {
    return true;
  }
  if (!st.baseUrl.trim() || !st.model.trim()) return false;
  if (st.hasApiKey) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(st.baseUrl)) {
    return true;
  }
  return st.provider === "qwen_self" || st.provider === "custom";
}

function trimLabel(s: string, max = 22): string {
  const clean = s.trim();
  return clean.length > max ? `${clean.slice(0, max - 2)}…` : clean;
}

/** 融合本机 ACP 通道与传统 API / Ollama 状态，计算顶栏引擎就绪文案与状态位 */
function resolveEnginePill(
  acp: AcpStatusPayload | null,
  st: AiStatus | null,
): { ready: boolean; isAcp: boolean; label: string } {
  const vr = acp?.routes?.visionRoute;
  if (vr?.mode === "acp") {
    const agents = acp?.agents ?? [];
    const installed = agents.filter((a) => a.installed);
    const chosen = agents.find((a) => a.id === vr.agent);
    const hasCodex = agents.some((a) => a.id === "codex" && a.installed);
    const hasDsh = agents.some((a) => a.id === "dsh" && a.installed);

    if (hasCodex && hasDsh && (!vr.agent || vr.agent === "codex" || vr.agent === "dsh" || vr.agent === "auto")) {
      return { ready: true, isAcp: true, label: "ACP · Codex / DSH 就绪" };
    }
    if (chosen && chosen.installed) {
      const modelSuffix = vr.model?.trim() ? ` (${trimLabel(vr.model, 14)})` : "";
      return { ready: true, isAcp: true, label: `ACP · ${chosen.label || chosen.id}${modelSuffix} 就绪` };
    }
    if (installed.length > 0) {
      const names = installed.map((a) => a.label || a.id).slice(0, 2).join(" / ");
      return { ready: true, isAcp: true, label: `ACP · ${names} 就绪` };
    }
    if (!native) {
      return { ready: true, isAcp: true, label: "ACP · Codex / DSH 就绪" };
    }
    return { ready: false, isAcp: true, label: "ACP · 点击配置本机引擎" };
  }

  const apiReady = isAiConfigured(st);
  if (vr?.mode && vr.mode !== "acp" && vr.model?.trim() && (apiReady || !native)) {
    return {
      ready: true,
      isAcp: false,
      label: `${trimLabel(vr.model, 20)} · 多模态视觉就绪`,
    };
  }

  if (!apiReady) {
    return {
      ready: false,
      isAcp: false,
      label: !native ? "ACP · Codex / DSH 就绪" : "配置 AI / ACP 引擎",
    };
  }
  const rawModel = st?.model?.trim() || (st?.ollama.models[0] ?? "AI 模型");
  return {
    ready: true,
    isAcp: false,
    label: `${trimLabel(rawModel, 20)} · ${st?.vision ? "多模态视觉就绪" : "文本引擎就绪"}`,
  };
}

function parseTimeInput(raw: string): number | null {
  const s = raw.trim().replace(/s$/i, "");
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, parseFloat(s));
  const parts = s.split(":").map((p) => p.trim());
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return NaN;
  return parts.reduce((acc, cur) => acc * 60 + parseFloat(cur), 0);
}

function parseObservation(line: string): { sec: number | null; badge: string; text: string } {
  const secMatch = line.match(/^\s*\[?(\d+(?:\.\d+)?)\s*s(?:\s*[–—~-]\s*\d+(?:\.\d+)?\s*s)?\]?\s*[:：\-—]?\s*(.+)$/i);
  if (secMatch) {
    const sec = parseFloat(secMatch[1]);
    if (isFinite(sec)) {
      const label = Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1).replace(/\.0$/, "")}s`;
      return { sec, badge: label, text: secMatch[2] };
    }
  }
  const tcMatch = line.match(/^\s*\[?(\d{1,2}):(\d{2}(?:\.\d+)?)(?:\s*[–—~-]\s*\d{1,2}:\d{2}(?:\.\d+)?)?\]?\s*[:：\-—]?\s*(.+)$/);
  if (tcMatch) {
    const sec = Number(tcMatch[1]) * 60 + parseFloat(tcMatch[2]);
    if (isFinite(sec)) {
      const label = `${tcMatch[1].padStart(2, "0")}:${tcMatch[2].replace(/(\.\d).*$/, "$1")}`;
      return { sec, badge: label, text: tcMatch[3] };
    }
  }
  return { sec: null, badge: "", text: line };
}

const CINEMATIC_PALETTES: { match: RegExp; swatches: Swatch[] }[] = [
  {
    match: /火光|暖色|火盆|烛|夕阳|黄昏|琥珀|红/,
    swatches: [
      { hex: "#D47A34", name: "炉火琥珀" },
      { hex: "#8F3B2F", name: "暗红信物" },
      { hex: "#385673", name: "门外冷蓝" },
      { hex: "#23262E", name: "室内暗部" },
    ],
  },
  {
    match: /雪|冷色|风雪|冰|高地|霜|寒/,
    swatches: [
      { hex: "#5C7D99", name: "高地冷蓝" },
      { hex: "#DCE5EE", name: "风雪高光" },
      { hex: "#46525E", name: "山脊岩灰" },
      { hex: "#242C35", name: "深谷冷影" },
    ],
  },
  {
    match: /森林|阳光|草|竹林|绿|蝴蝶|清晨/,
    swatches: [
      { hex: "#5E8C5A", name: "林间苔绿" },
      { hex: "#E5C365", name: "晨光暖金" },
      { hex: "#6CA0B8", name: "晴空浅青" },
      { hex: "#354233", name: "树影深绿" },
    ],
  },
  {
    match: /科幻|机械|实验室|穹顶|信号|霓虹|金属|齿轮/,
    swatches: [
      { hex: "#3C78A8", name: "全息冷青" },
      { hex: "#C96A3B", name: "警示钨丝" },
      { hex: "#68737E", name: "拉丝钢灰" },
      { hex: "#1E242B", name: "穹顶暗影" },
    ],
  },
];

const FALLBACK_PALETTES: Swatch[][] = [
  [
    { hex: "#4A6B88", name: "主调冷灰蓝" },
    { hex: "#C88B56", name: "肤色暖调" },
    { hex: "#8B95A1", name: "中性过渡" },
    { hex: "#272B30", name: "画面暗部" },
  ],
  [
    { hex: "#5B7065", name: "环境青灰" },
    { hex: "#D6A76C", name: "受光高光" },
    { hex: "#6F655E", name: "道具暖褐" },
    { hex: "#252428", name: "背景底色" },
  ],
];

/** 从该镜头窗的客观画面观察推导和谐色彩情绪色板（确定性，可一键复制色值供调色参考） */
function deriveShotPalette(w: CflimWindow, idx: number): Swatch[] {
  const joined = [...w.observations, ...w.cameraAndEditing].join(" ");
  for (const item of CINEMATIC_PALETTES) {
    if (item.match.test(joined)) return item.swatches;
  }
  return FALLBACK_PALETTES[idx % FALLBACK_PALETTES.length];
}

function matchesShotFilter(w: CflimWindow, f: ShotFilter): boolean {
  if (f === "all") return true;
  const text = [...w.observations, ...w.cameraAndEditing, ...w.characterEvidence].join(" ");
  switch (f) {
    case "wide":
      return /远景|全景|环境|空镜|开场/.test(text);
    case "closeup":
      return /近景|特写|面部|眼神|瞳孔|手部|细节/.test(text);
    case "motion":
      return /摇|移|跟拍|推|拉|手持|剪辑|正反打|切至|轴线/.test(text);
    case "lighting":
      return /冷|暖|光|色温|火|雪|影|明暗|对比/.test(text);
    case "uncertain":
      return w.uncertainties.length > 0;
  }
}

function buildCflimSummary(cflim: CflimReport): {
  summaryText: string;
  avgDurS: number;
  topConfidence: number;
} {
  const rawSummary = (cflim as CflimReport & { summary?: string }).summary?.trim();
  const count = cflim.windows.length;
  const span = Math.max(1, cflim.rangeEndS - cflim.rangeStartS);
  const avgDurS = count > 0 ? Math.round((span / count) * 10) / 10 : 0;
  const allHyps = cflim.windows.flatMap((w) => w.narrativeHypotheses);
  const topHyp = [...allHyps].sort((a, b) => b.confidence - a.confidence)[0];
  const topConfRaw = topHyp ? (topHyp.confidence <= 1 ? topHyp.confidence * 100 : topHyp.confidence) : 82;
  const topConfidence = Math.round(topConfRaw);

  if (rawSummary) {
    return { summaryText: rawSummary, avgDurS, topConfidence };
  }

  const firstCam = cflim.windows[0]?.cameraAndEditing[0]?.replace(/[。；]$/, "") ?? "景别循序递进";
  const claimPart = topHyp ? `核心叙事判断：「${topHyp.claim}」（置信度 ${topConfidence}%）。` : "";
  return {
    summaryText: `本段共拆解 ${count} 个连续镜头时间窗（平均每窗 ${avgDurS}s）。${firstCam}。${claimPart}`,
    avgDurS,
    topConfidence,
  };
}

function classifyHookTag(clip: HighlightClip, idx: number): string {
  const s = `${clip.title} ${clip.reason}`;
  if (/开场|悬念|黄金|反差|3\s*秒/.test(s)) return "黄金钩子";
  if (/情绪|共鸣|泪|眼神|特写/.test(s)) return "情绪峰值";
  if (/动作|高燃|混剪|节奏|追逐/.test(s)) return "高燃卡点";
  return idx === 0 ? "核心金句" : "高潜切片";
}

function isFullVideoRange(r: SkillReport, totalDur: number): boolean {
  return r.rangeStartS <= 0.5 && totalDur > 0 && Math.abs((r.rangeEndS || totalDur) - totalDur) <= 2;
}

function useStudioMediaSrc(path: string, want: boolean): string {
  const direct = platform !== "linux" || !native;
  const [src, setSrc] = useState("");
  useEffect(() => {
    if (direct || !want) return;
    let live = true;
    setSrc("");
    invoke<string>("media_src", { path })
      .then((u) => live && setSrc(u))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [direct, want, path]);
  return direct ? fileSrc(path) : src;
}

export function Studio() {
  const route = useRoute();
  const tasks = useApp((s) => s.tasks);
  const reduce = useReducedMotion();

  const [mediaItems, setMediaItems] = useState<Asset[]>([]);
  const [libLoaded, setLibLoaded] = useState(false);
  const [activeId, setActiveId] = useState<number | null>(() => getPref<number | null>("studioAssetId", null));
  const [extraAsset, setExtraAsset] = useState<Asset | null>(null);
  const [tab, setTabState] = useState<StudioMode>(() => {
    const saved = getPref<string>("studioModeV3", "skills");
    if (saved === "cflim" || saved === "highlights" || saved === "skills") return saved;
    return "skills";
  });

  const [analysisBadges, setAnalysisBadges] = useState<Record<number, { sk: boolean; hl: boolean; cf: boolean }>>({});
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [acpStatus, setAcpStatus] = useState<AcpStatusPayload | null>(null);

  // 多角色 Skill 拉片状态
  const [skills, setSkills] = useState<BreakdownSkill[]>(FALLBACK_MASTER_SKILLS);
  const [selectedSkillId, setSelectedSkillIdState] = useState<string>(() =>
    getPref<string>("studioSkillId", FALLBACK_MASTER_SKILLS[0].id),
  );
  const [skillReports, setSkillReports] = useState<SkillReport[]>([]);
  const [activeReportId, setActiveReportId] = useState<string | null>(null);
  const [skillStartStr, setSkillStartStr] = useState("00:00");
  const [skillEndStr, setSkillEndStr] = useState("03:00");
  const [skillBusy, setSkillBusy] = useState(false);
  const [workshopOpen, setWorkshopOpen] = useState(false);
  const [workshopInitId, setWorkshopInitId] = useState<string | null>(null);
  const [roleGridFolded, setRoleGridFolded] = useState(false);

  // CFLIM & 高光切片状态
  const [highlights, setHighlights] = useState<HighlightClip[] | null>(null);
  const [cflim, setCflim] = useState<CflimReport | null>(null);
  const [cues, setCues] = useState<Cue[]>([]);
  const [frames, setFrames] = useState<string[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const [currentSec, setCurrentSec] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [mediaBad, setMediaBad] = useState(false);

  const [shotFilter, setShotFilter] = useState<ShotFilter>("all");
  const [hlSort, setHlSort] = useState<HlSort>("score");

  const [hlBusy, setHlBusy] = useState(false);
  const [singleCutId, setSingleCutId] = useState<string | null>(null);
  const [batchCutting, setBatchCutting] = useState(false);
  const [batchStep, setBatchStep] = useState("");
  const [quickCutting, setQuickCutting] = useState(false);

  const [startStr, setStartStr] = useState("00:00");
  const [endStr, setEndStr] = useState("02:00");
  const [cflimBusy, setCflimBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [cuttingWin, setCuttingWin] = useState<number | null>(null);
  const [importing, setImporting] = useState(false);
  const [exportingFcpx, setExportingFcpx] = useState(false);

  // 3×4 导演分镜联系表海报弹窗状态
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetUrl, setSheetUrl] = useState("");
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetSaving, setSheetSaving] = useState(false);

  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const tracksRef = useRef<HTMLDivElement | null>(null);
  const shotCardRefs = useRef<Record<number, HTMLElement | null>>({});

  const setTab = useCallback((next: StudioMode) => {
    setTabState(next);
    setPref("studioModeV3", next);
  }, []);

  const setSelectedSkillId = useCallback((id: string) => {
    setSelectedSkillIdState(id);
    setPref("studioSkillId", id);
  }, []);

  const selectAsset = useCallback((id: number) => {
    setActiveId(id);
    setPref("studioAssetId", id);
  }, []);

  const openWorkshop = useCallback((skillId?: string | null) => {
    setWorkshopInitId(skillId ?? null);
    setWorkshopOpen(true);
  }, []);

  // 初始化读取后端多角色 Skills 清单
  const loadSkillsList = useCallback(() => {
    invoke<BreakdownSkill[]>("skills_list")
      .then((list) => {
        if (Array.isArray(list) && list.length > 0) {
          setSkills(list);
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadSkillsList();
  }, [loadSkillsList]);

  // 确保选中的角色 ID 始终有效
  useEffect(() => {
    if (!skills.length) return;
    if (!skills.some((s) => s.id === selectedSkillId)) {
      setSelectedSkillId(skills[0].id);
    }
  }, [skills, selectedSkillId, setSelectedSkillId]);

  const selectedSkill: BreakdownSkill = useMemo(() => {
    return skills.find((s) => s.id === selectedSkillId) ?? skills[0] ?? FALLBACK_MASTER_SKILLS[0];
  }, [skills, selectedSkillId]);

  const activeSkillReport: SkillReport | null = useMemo(() => {
    if (!skillReports.length) return null;
    if (activeReportId) {
      const hit = skillReports.find((r) => r.id === activeReportId);
      if (hit) return hit;
    }
    return skillReports[0];
  }, [skillReports, activeReportId]);

  const handleImportLocalVideo = useCallback(async () => {
    if (importing) return;
    setImporting(true);
    try {
      const imported = await invoke<Asset[]>("pick_import_files");
      if (imported && imported.length > 0) {
        imported.forEach(remember);
        const mediaAdded = imported.filter(isMedia);
        const target = mediaAdded[0] ?? imported[0];
        if (mediaAdded.length > 0) {
          setMediaItems((prev) => {
            const rest = prev.filter((x) => !mediaAdded.some((m) => m.id === x.id));
            return [...mediaAdded, ...rest];
          });
          setExtraAsset(target);
        }
        selectAsset(target.id);
        notify(
          "已导入本地视频",
          imported.length > 1 ? `${target.title} 等 ${imported.length} 个文件` : target.title,
        );
      }
    } catch (e) {
      const msg = errText(e);
      if (msg && msg !== "CANCELLED") {
        notify("导入本地视频未完成", msg);
      }
    } finally {
      setImporting(false);
    }
  }, [importing, selectAsset]);

  // 读取素材库中的音视频条目（video 优先，保证首次进入立即可用）
  const loadMediaList = useCallback(() => {
    invoke<LibPage>("library_query", { q: { limit: 60, offset: 0 } })
      .then((res) => {
        res.items.forEach(remember);
        const list = res.items.filter((x) => x.exists && isMedia(x));
        setMediaItems(list);
        setLibLoaded(true);
      })
      .catch(() => {
        setLibLoaded(true);
      });
  }, []);

  useEffect(() => {
    loadMediaList();
    return onEvent("library", loadMediaList);
  }, [loadMediaList]);

  // 消费路由参数 ?asset=<id>&tab=skills|cflim|highlights
  useEffect(() => {
    if (route.page !== "studio") return;
    let consumed = false;
    const rawAsset = route.params.get("asset");
    const rawTab = route.params.get("tab");
    if (rawAsset) {
      const id = Number(rawAsset);
      if (Number.isFinite(id) && id > 0) {
        selectAsset(id);
        consumed = true;
      }
    }
    if (rawTab) {
      if (rawTab === "skills" || rawTab === "highlights" || rawTab === "cflim") {
        setTab(rawTab);
      }
      consumed = true;
    }
    if (consumed) clearParams();
  }, [route, selectAsset, setTab]);

  // 默认选中第一支视频（若无视频则第一支音频），若指定了不在前 60 条里的 id 则单独拉取
  useEffect(() => {
    if (!libLoaded) return;
    if (activeId != null) {
      if (mediaItems.some((x) => x.id === activeId)) return;
      let live = true;
      fetchAsset(activeId).then((fetched) => {
        if (!live) return;
        if (fetched && fetched.exists && isMedia(fetched)) {
          setExtraAsset(fetched);
        } else {
          const firstVideo = mediaItems.find(isVideo) ?? mediaItems[0] ?? null;
          if (firstVideo) selectAsset(firstVideo.id);
        }
      });
      return () => {
        live = false;
      };
    }
    const firstVideo = mediaItems.find(isVideo) ?? mediaItems[0] ?? null;
    if (firstVideo) selectAsset(firstVideo.id);
  }, [libLoaded, activeId, mediaItems, selectAsset]);

  // 为胶片条前 16 条素材静默探测是否已有缓存的 Skill 报告 / CFLIM / 高光报告，点亮微徽章
  useEffect(() => {
    if (!mediaItems.length) return;
    let live = true;
    const slice = mediaItems.slice(0, 16);
    Promise.all(
      slice.map((item) =>
        Promise.all([
          invoke<AssetAnalysis>("ai_get_analysis", { id: item.id }).catch(() => ({ highlights: null, cflim: null })),
          invoke<SkillReport[]>("skills_get_reports", { id: item.id }).catch(() => [] as SkillReport[]),
        ]).then(([ana, reps]) => ({
          id: item.id,
          sk: Array.isArray(reps) && reps.length > 0,
          hl: Boolean(ana?.highlights && ana.highlights.length > 0),
          cf: Boolean(ana?.cflim && ana.cflim.windows.length > 0),
        })),
      ),
    ).then((rows) => {
      if (!live) return;
      setAnalysisBadges((prev) => {
        const next = { ...prev };
        for (const r of rows) next[r.id] = { sk: r.sk, hl: r.hl, cf: r.cf };
        return next;
      });
    });
    return () => {
      live = false;
    };
  }, [mediaItems]);

  const activeAsset: Asset | null = useMemo(() => {
    if (activeId == null) return mediaItems.find(isVideo) ?? mediaItems[0] ?? null;
    return mediaItems.find((x) => x.id === activeId) ?? (extraAsset?.id === activeId ? extraAsset : null);
  }, [activeId, mediaItems, extraAsset]);

  // 刷新 AI 与本机 ACP 状态
  const refreshAiStatus = useCallback(() => {
    invoke<AiStatus>("ai_status")
      .then(setAiStatus)
      .catch(() => setAiStatus(null));
    invoke<AcpStatusPayload>("acp_status")
      .then(setAcpStatus)
      .catch(() => setAcpStatus(null));
  }, []);

  useEffect(() => {
    refreshAiStatus();
    const offSettings = onEvent("settings", refreshAiStatus);
    const offDlg = subscribeDialog(() => {
      if (getDialog() === null) refreshAiStatus();
    });
    return () => {
      offSettings();
      offDlg();
    };
  }, [refreshAiStatus]);

  // 切换当前素材时，加载该素材的多角色拉片报告、CFLIM 分镜、高光片段、字幕与关键帧胶片
  useEffect(() => {
    if (!activeAsset) return;
    let live = true;
    const aid = activeAsset.id;
    const rawDur = activeAsset.durS && activeAsset.durS > 0 ? activeAsset.durS : 120;
    const cflimCap = mmss(Math.min(120, rawDur));
    const skillCap = mmss(Math.min(180, rawDur));
    setCurrentSec(0);
    setPlaying(false);
    setMediaBad(false);
    setShotFilter("all");
    setStartStr("00:00");
    setEndStr(cflimCap);
    setSkillStartStr("00:00");
    setSkillEndStr(skillCap);
    if (!isVideo(activeAsset) && tab === "cflim") {
      setTab("skills");
    }

    Promise.all([
      invoke<AssetAnalysis>("ai_get_analysis", { id: aid }).catch(() => ({ highlights: null, cflim: null })),
      invoke<SkillReport[]>("skills_get_reports", { id: aid }).catch(() => [] as SkillReport[]),
      invoke<Cue[]>("library_cues", { id: aid }).catch(() => []),
      isVideo(activeAsset) && activeAsset.durS
        ? invoke<string[]>("library_frames", { id: aid, n: 8 }).catch(() => [])
        : Promise.resolve([] as string[]),
    ]).then(([ana, reps, cueList, frameList]) => {
      if (!live) return;
      const hls = ana?.highlights && ana.highlights.length > 0 ? ana.highlights : null;
      const cf = ana?.cflim && ana.cflim.windows.length > 0 ? ana.cflim : null;
      const validReps = Array.isArray(reps) ? reps : [];
      setHighlights(hls);
      setCflim(cf);
      setSkillReports(validReps);
      setActiveReportId(validReps[0]?.id ?? null);
      setSelectedIds(new Set((hls ?? []).map((c) => c.id)));
      setCues(cueList ?? []);
      setFrames(frameList ?? []);
      setAnalysisBadges((prev) => ({
        ...prev,
        [aid]: { sk: validReps.length > 0, hl: Boolean(hls), cf: Boolean(cf) },
      }));
    });

    return () => {
      live = false;
    };
  }, [activeAsset?.id]);

  const video = activeAsset ? isVideo(activeAsset) : false;
  const canStream = Boolean(activeAsset?.exists && (native || /^(https?:|data:|blob:)/.test(activeAsset.path)));
  const mediaSrc = useStudioMediaSrc(activeAsset?.path ?? "", playing && canStream);

  const totalDur = useMemo(() => {
    if (activeAsset?.durS && activeAsset.durS > 0) return activeAsset.durS;
    const maxHl = Math.max(0, ...(highlights ?? []).map((h) => h.endS));
    const maxCf = cflim?.rangeEndS ?? 0;
    const maxSk = Math.max(0, ...skillReports.map((r) => r.rangeEndS));
    const maxCue = Math.max(0, ...cues.map((c) => c.end));
    return Math.max(60, maxHl, maxCf, maxSk, maxCue);
  }, [activeAsset?.durS, highlights, cflim, skillReports, cues]);

  const applyPendingSeek = (el: HTMLMediaElement | null) => {
    if (!el || pendingSeek.current == null) return;
    if (el.readyState >= HTMLMediaElement.HAVE_METADATA) {
      const target = Math.max(0, pendingSeek.current);
      pendingSeek.current = null;
      try {
        el.currentTime = target;
      } catch {
        // 忽略尚未可跳转瞬间的异常
      }
      el.play().catch(() => undefined);
    }
  };

  const seekTo = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(totalDur, sec));
      setCurrentSec(clamped);
      if (!canStream || mediaBad) return;
      pendingSeek.current = clamped;
      if (!playing) {
        setPlaying(true);
        return;
      }
      applyPendingSeek(mediaRef.current);
    },
    [totalDur, canStream, mediaBad, playing],
  );

  const focusShotWindow = useCallback(
    (idx: number, w: CflimWindow) => {
      const { startS } = winBounds(w);
      if (tab !== "cflim") setTab("cflim");
      if (shotFilter !== "all") setShotFilter("all");
      seekTo(startS);
      requestAnimationFrame(() => {
        shotCardRefs.current[idx]?.scrollIntoView({
          behavior: reduce ? "auto" : "smooth",
          block: "nearest",
        });
      });
    },
    [tab, shotFilter, setTab, seekTo, reduce],
  );

  // 键盘审片快捷键：无焦点 Space/K 播停、←/→ ±5s、J/L ±3s、M 静音、F 全屏、[ / ] 切换上下镜头窗
  useEffect(() => {
    if (!activeAsset) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target) || isMenuOrToggleTarget(e.target) || hasOpenOverlay()) return;
      const lower = e.key.toLowerCase();
      if (e.code === "Space" || e.key === " " || lower === "k") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        if (!playing && canStream && !mediaBad) {
          seekTo(currentSec);
        } else {
          toggleMediaPlay(mediaRef.current);
        }
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        seekTo(currentSec - 5);
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        seekTo(currentSec + 5);
        return;
      }
      if (lower === "j") {
        e.preventDefault();
        seekTo(currentSec - 3);
        return;
      }
      if (lower === "l") {
        e.preventDefault();
        seekTo(currentSec + 3);
        return;
      }
      if (lower === "m" && mediaRef.current) {
        e.preventDefault();
        toggleMediaMute(mediaRef.current);
        return;
      }
      if (lower === "f" && mediaRef.current instanceof HTMLVideoElement) {
        e.preventDefault();
        toggleVideoFullscreen(mediaRef.current);
        return;
      }
      if (e.key === "[") {
        e.preventDefault();
        const wins = cflim?.windows ?? [];
        if (wins.length > 0) {
          const prevIdx = Math.max(
            0,
            wins.findIndex((w) => winBounds(w).startS >= currentSec - 0.5) - 1,
          );
          focusShotWindow(prevIdx, wins[prevIdx]);
        }
      } else if (e.key === "]") {
        e.preventDefault();
        const wins = cflim?.windows ?? [];
        if (wins.length > 0) {
          const nextIdx = wins.findIndex((w) => winBounds(w).startS > currentSec + 0.5);
          const idx = nextIdx >= 0 ? nextIdx : wins.length - 1;
          focusShotWindow(idx, wins[idx]);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activeAsset, cflim, currentSec, focusShotWindow, playing, canStream, mediaBad, seekTo]);

  const scrubTimeline = (e: ReactMouseEvent<HTMLDivElement>) => {
    const el = tracksRef.current;
    if (!el) return;
    const lane = el.querySelector(".st-track-lane");
    const rect = (lane ?? el).getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(pct * totalDur);
  };

  // 当前播放位置的实时匹配台词字幕
  const activeCaption = useMemo(() => {
    if (!cues.length) return null;
    return (
      cues.find((c) => currentSec >= c.start && currentSec <= Math.max(c.end, c.start + 2.2)) ??
      null
    );
  }, [cues, currentSec]);

  // 当前播放点命中的镜头窗或高光标题
  const activeShotIdx = useMemo(() => {
    if (!cflim?.windows.length) return -1;
    return cflim.windows.findIndex((w) => {
      const { startS, endS } = winBounds(w);
      return currentSec >= startS && currentSec < endS;
    });
  }, [cflim, currentSec]);

  const activeHl = useMemo(() => {
    return (highlights ?? []).find((h) => currentSec >= h.startS && currentSec <= h.endS) ?? null;
  }, [highlights, currentSec]);

  // 监视器下方 4 格接触印相条（跟随当前激活镜头窗或均匀采样全片）
  const monitorContactCells = useMemo(() => {
    if (!activeAsset || !video) return [];
    const pool = frames.length > 0 ? frames : activeAsset.thumb ? [activeAsset.thumb] : [];
    if (!pool.length) return [];
    const range =
      activeShotIdx >= 0 && cflim?.windows[activeShotIdx]
        ? winBounds(cflim.windows[activeShotIdx])
        : { startS: 0, endS: totalDur };
    const span = Math.max(1, range.endS - range.startS);
    return [0, 1, 2, 3].map((k) => {
      const sec = range.startS + (span * (k + 0.5)) / 4;
      const frameIdx = Math.min(pool.length - 1, Math.floor((sec / Math.max(1, totalDur)) * pool.length));
      return { sec, src: pool[frameIdx] };
    });
  }, [activeAsset, video, frames, activeShotIdx, cflim, totalDur]);

  const skillTask = useMemo(
    () =>
      activeAsset
        ? Object.values(tasks)
            .filter((tk) => tk.kind === "ai_skill" && tk.assetId === activeAsset.id && tk.st === "run")
            .sort((x, y) => y.id - x.id)[0]
        : undefined,
    [tasks, activeAsset],
  );
  const hlTask = useMemo(
    () =>
      activeAsset
        ? Object.values(tasks)
            .filter((tk) => tk.kind === "ai_highlights" && tk.assetId === activeAsset.id && tk.st === "run")
            .sort((x, y) => y.id - x.id)[0]
        : undefined,
    [tasks, activeAsset],
  );
  const cflimTask = useMemo(
    () =>
      activeAsset
        ? Object.values(tasks)
            .filter((tk) => tk.kind === "ai_cflim" && tk.assetId === activeAsset.id && tk.st === "run")
            .sort((x, y) => y.id - x.id)[0]
        : undefined,
    [tasks, activeAsset],
  );

  const runningSkill = skillBusy || Boolean(skillTask);
  const runningHl = hlBusy || Boolean(hlTask);
  const runningCflim = cflimBusy || Boolean(cflimTask);

  const engineInfo = useMemo(() => resolveEnginePill(acpStatus, aiStatus), [acpStatus, aiStatus]);
  const ready = engineInfo.ready;

  const quickStart = Math.max(0, Math.round((currentSec - 3) * 10) / 10);
  const quickEnd = Math.min(totalDur, Math.max(quickStart + 1, Math.round((currentSec + 3) * 10) / 10));

  const cutRange = async (start: number, end: number, toastTitle: string): Promise<number | null> => {
    if (!activeAsset) return null;
    const safeEnd =
      activeAsset.durS && activeAsset.durS > 0
        ? Math.min(activeAsset.durS, Math.max(start + 0.5, end))
        : Math.max(start + 0.5, end);
    const safeStart = Math.max(0, Math.min(start, safeEnd - 0.3));
    const res = await invoke<NewFile>("task_trim", {
      id: activeAsset.id,
      opts: { start: safeStart, end: safeEnd, precise: false, mute: false, replace_audio: null },
    });
    if (res?.assetId) {
      notify(toastTitle, `${mmss(safeStart)} – ${mmss(safeEnd)} · 已加入素材库`, {
        label: t("查看"),
        run: () => go("library", { asset: res.assetId }),
      });
      return res.assetId;
    }
    return null;
  };

  const handleQuickCut = async () => {
    if (!activeAsset || quickCutting) return;
    setQuickCutting(true);
    try {
      await cutRange(quickStart, quickEnd, "已快切当前 ±3s 画面");
    } catch (e) {
      notify("快切画面未完成", errText(e));
    } finally {
      setQuickCutting(false);
    }
  };

  // 多角色 Skill 拉片区间校验与运行
  const skillStartSec = parseTimeInput(skillStartStr);
  const skillEndSec = parseTimeInput(skillEndStr);
  const badSkillRange =
    (skillStartSec != null && isNaN(skillStartSec)) ||
    (skillEndSec != null && isNaN(skillEndSec)) ||
    (skillStartSec != null && skillEndSec != null && skillEndSec <= skillStartSec);

  const runSkillBreakdown = async () => {
    if (!activeAsset || !selectedSkill || runningSkill || badSkillRange) return;
    if (!ready && native) {
      openDialog("settings", "ai");
      return;
    }
    setSkillBusy(true);
    try {
      const rep = await invoke<SkillReport>("skills_run", {
        id: activeAsset.id,
        skillId: selectedSkill.id,
        startS: skillStartSec ?? 0,
        endS: skillEndSec ?? totalDur,
      });
      if (rep) {
        setSkillReports((prev) => [rep, ...prev.filter((x) => x.id !== rep.id)]);
        setActiveReportId(rep.id);
        setAnalysisBadges((prev) => ({
          ...prev,
          [activeAsset.id]: {
            sk: true,
            hl: Boolean(highlights?.length),
            cf: Boolean(cflim?.windows.length),
          },
        }));
        window.dispatchEvent(new CustomEvent("sdown-ai-analysis", { detail: { assetId: activeAsset.id } }));
        notify(
          `「${rep.skillName}」拉片报告已生成`,
          `${mmss(rep.rangeStartS)}–${mmss(rep.rangeEndS)} · ${rep.routeLabel || engineInfo.label}`,
        );
      }
    } catch (e) {
      const msg = errText(e);
      if (msg && msg !== "CANCELLED" && !/cancel|取消/i.test(msg)) {
        notify("多角色拉片未完成", msg);
      }
    } finally {
      setSkillBusy(false);
    }
  };

  const handleCancelSkillTask = () => {
    if (!skillTask) return;
    invoke("task_cancel", { id: skillTask.id }).catch(() => undefined);
  };

  // CFLIM 区间校验与运行
  const startSec = parseTimeInput(startStr);
  const endSec = parseTimeInput(endStr);
  const badRange =
    (startSec != null && isNaN(startSec)) ||
    (endSec != null && isNaN(endSec)) ||
    (startSec != null && endSec != null && endSec <= startSec);

  const runCflim = async () => {
    if (!activeAsset || runningCflim || badRange) return;
    if (!ready && native) {
      openDialog("settings", "ai");
      return;
    }
    setCflimBusy(true);
    try {
      const rep = await invoke<CflimReport>("ai_analyze_cflim", {
        id: activeAsset.id,
        startS: startSec ?? null,
        endS: endSec ?? null,
      });
      setCflim(rep);
      setAnalysisBadges((prev) => ({
        ...prev,
        [activeAsset.id]: {
          sk: skillReports.length > 0,
          hl: Boolean(highlights?.length),
          cf: Boolean(rep?.windows.length),
        },
      }));
      window.dispatchEvent(new CustomEvent("sdown-ai-analysis", { detail: { assetId: activeAsset.id } }));
      notify("CFLIM 专业镜头拉片完成", `共拆解 ${rep.windows.length} 个镜头时间窗`);
    } catch (e) {
      notify("CFLIM 镜头拉片未完成", errText(e));
    } finally {
      setCflimBusy(false);
    }
  };

  const exportMarkdown = async () => {
    if (!activeAsset || exporting) return;
    setExporting(true);
    try {
      const res = await invoke<string | { path: string }>("ai_export_cflim_md", { id: activeAsset.id });
      const outPath = typeof res === "string" ? res : res?.path ?? "";
      notify(
        "CFLIM 拉片报告已导出 (.md)",
        outPath ? home(outPath) : undefined,
        outPath
          ? {
              label: t(REVEAL),
              run: () => reveal(outPath).catch(() => undefined),
            }
          : undefined,
      );
    } catch (e) {
      notify("导出 Markdown 报告失败", errText(e));
    } finally {
      setExporting(false);
    }
  };

  // 打开并渲染 2000px 3×4 导演分镜联系表海报
  const openContactSheetPoster = async () => {
    if (!activeAsset || !cflim || cflim.windows.length === 0) return;
    setSheetOpen(true);
    setSheetBusy(true);
    setSheetUrl("");
    try {
      let framePool = frames;
      if (isVideo(activeAsset) && activeAsset.durS && framePool.length < 12) {
        const dense = await invoke<string[]>("library_frames", { id: activeAsset.id, n: 12 }).catch(
          () => [],
        );
        if (dense && dense.length > framePool.length) {
          framePool = dense;
        }
      }
      const fallbackSrc = fileSrc(activeAsset.thumb);

      // 从全部镜头窗提炼 4 枚不重复代表色板
      const swatchSet: string[] = [];
      for (let i = 0; i < cflim.windows.length && swatchSet.length < 4; i++) {
        for (const sw of deriveShotPalette(cflim.windows[i], i)) {
          if (!swatchSet.includes(sw.hex) && swatchSet.length < 4) {
            swatchSet.push(sw.hex);
          }
        }
      }

      // 生成 12 格（3×4）或按镜头窗对齐的时间码关键帧与导演批注
      const wins = cflim.windows;
      const targetCount = wins.length >= 3 ? 12 : Math.max(4, wins.length * 2);
      const rStart = cflim.rangeStartS ?? 0;
      const rEnd = Math.max(rStart + 4, cflim.rangeEndS || totalDur);
      const span = Math.max(1, rEnd - rStart);

      const sheetFrames = Array.from({ length: targetCount }, (_, k) => {
        const sec = rStart + (span * (k + 0.5)) / targetCount;
        const winIdx = Math.max(
          0,
          wins.findIndex((w) => {
            const b = winBounds(w);
            return sec >= b.startS && sec <= b.endS;
          }),
        );
        const w = wins[winIdx] ?? wins[Math.min(wins.length - 1, Math.floor((k / targetCount) * wins.length))];
        const fIdx =
          framePool.length > 0
            ? Math.min(framePool.length - 1, Math.floor((sec / Math.max(1, totalDur)) * framePool.length))
            : -1;
        const rawSrc = fIdx >= 0 ? framePool[fIdx] : "";
        const camNote = w?.cameraAndEditing?.[0]?.trim() ?? "";
        const obsNote = w?.observations?.[0] ? parseObservation(w.observations[0]).text : "";
        const note = [camNote, obsNote].filter(Boolean).join(" · ") || `镜头采样 ${mmss(sec)}`;
        return {
          src: fileSrc(rawSrc) || fallbackSrc,
          tc: mmss(sec),
          note,
        };
      });

      const summary = buildCflimSummary(cflim).summaryText;
      const dataUrl = await renderContactSheetPng({
        title: activeAsset.title,
        resolution:
          activeAsset.res && activeAsset.res !== "—" ? activeAsset.res : activeAsset.fmt || "1920×1080",
        duration: activeAsset.dur || mmss(totalDur),
        model: cflim.model || aiStatus?.model || "CFLIM Vision",
        swatches: swatchSet,
        frames: sheetFrames,
        summary,
      });
      setSheetUrl(dataUrl);
    } catch (e) {
      notify("生成分镜联系表海报失败", errText(e));
    } finally {
      setSheetBusy(false);
    }
  };

  const handleSaveContactSheet = async () => {
    if (!sheetUrl || !activeAsset || sheetSaving) return;
    setSheetSaving(true);
    try {
      const safeStem =
        activeAsset.title.replace(/[\\/:*?"<>|]+/g, "_").trim().slice(0, 52) || "CFLIM_分镜联系表";
      await saveOrCopyDataUrlPng(sheetUrl, `${safeStem}_分镜联系表海报.png`);
    } finally {
      setSheetSaving(false);
    }
  };

  // 一键导出高光片段 FCP / 达芬奇粗剪时间线 (.fcpxml)
  const handleExportHighlightsFcpxml = async () => {
    if (!activeAsset || !sortedHighlights.length || exportingFcpx) return;
    const chosen = sortedHighlights.filter((c) => selectedIds.has(c.id));
    const list = chosen.length > 0 ? chosen : sortedHighlights;
    setExportingFcpx(true);
    try {
      const clips = list.map((c) => ({
        assetTitle: activeAsset.title,
        filePath: activeAsset.path,
        assetDurS: totalDur,
        startS: c.startS,
        endS: c.endS,
        width: activeAsset.width,
        height: activeAsset.height,
        label: c.title || `高光片段 ${mmss(c.startS)}`,
      }));
      await exportFcpxmlFile(`${activeAsset.title}_AI高光粗剪`, clips);
    } finally {
      setExportingFcpx(false);
    }
  };

  const cutCflimWindow = async (w: CflimWindow, idx: number) => {
    if (cuttingWin != null) return;
    setCuttingWin(idx);
    const { startS, endS } = winBounds(w);
    try {
      await cutRange(startS, endS, `镜头窗 #${idx + 1} 已切出入库`);
    } catch (e) {
      notify("切出镜头段失败", errText(e));
    } finally {
      setCuttingWin(null);
    }
  };

  const runHighlights = async () => {
    if (!activeAsset || runningHl) return;
    if (!ready && native) {
      openDialog("settings", "ai");
      return;
    }
    setHlBusy(true);
    try {
      const list = await invoke<HighlightClip[]>("ai_analyze_highlights", { id: activeAsset.id });
      setHighlights(list);
      setSelectedIds(new Set(list.map((c) => c.id)));
      setAnalysisBadges((prev) => ({
        ...prev,
        [activeAsset.id]: {
          sk: skillReports.length > 0,
          hl: list.length > 0,
          cf: Boolean(cflim?.windows.length),
        },
      }));
      window.dispatchEvent(new CustomEvent("sdown-ai-analysis", { detail: { assetId: activeAsset.id } }));
      if (!list.length) {
        notify("暂未提炼到明显高光片段", "可以先去「双语字幕」生成逐字稿后再提炼");
      } else {
        notify("高光片段提炼完成", `共识别 ${list.length} 段高传播力切片`);
      }
    } catch (e) {
      notify("提炼高光片段未完成", errText(e));
    } finally {
      setHlBusy(false);
    }
  };

  const cutSingleHighlight = async (clip: HighlightClip) => {
    if (singleCutId != null) return;
    setSingleCutId(clip.id);
    try {
      await cutRange(clip.startS, clip.endS, "高光片段已切出入库");
    } catch (e) {
      notify("切出高光片段失败", errText(e));
    } finally {
      setSingleCutId(null);
    }
  };

  const cutBatchHighlights = async () => {
    if (!activeAsset || !highlights?.length || selectedIds.size === 0 || batchCutting) return;
    const picked = highlights.filter((c) => selectedIds.has(c.id));
    if (!picked.length) return;
    setBatchCutting(true);
    let okCount = 0;
    let lastId: number | null = null;
    try {
      for (let i = 0; i < picked.length; i++) {
        const c = picked[i];
        setBatchStep(`${i + 1}/${picked.length}`);
        const end = activeAsset.durS && activeAsset.durS > 0 ? Math.min(activeAsset.durS, c.endS) : c.endS;
        const start = Math.max(0, Math.min(c.startS, end - 0.3));
        const res = await invoke<NewFile>("task_trim", {
          id: activeAsset.id,
          opts: { start, end, precise: false, mute: false, replace_audio: null },
        });
        if (res?.assetId) {
          okCount++;
          lastId = res.assetId;
        }
      }
      if (okCount > 0) {
        notify(
          `已批量切出 ${okCount} 段高光切片`,
          "全部加入素材库，原素材完好无损",
          lastId != null ? { label: t("查看"), run: () => go("library", { asset: lastId! }) } : undefined,
        );
      }
    } catch (e) {
      notify("批量切出未全部完成", errText(e));
    } finally {
      setBatchCutting(false);
      setBatchStep("");
    }
  };

  const filteredWindows = useMemo(() => {
    const wins = cflim?.windows ?? [];
    return wins
      .map((w, idx) => ({ w, idx }))
      .filter(({ w }) => matchesShotFilter(w, shotFilter));
  }, [cflim, shotFilter]);

  const sortedHighlights = useMemo(() => {
    if (!highlights) return [];
    const copy = [...highlights];
    if (hlSort === "time") return copy.sort((a, b) => a.startS - b.startS);
    return copy.sort((a, b) => b.score - a.score);
  }, [highlights, hlSort]);

  const selectedTotalDurS = useMemo(() => {
    if (!highlights) return 0;
    return highlights
      .filter((c) => selectedIds.has(c.id))
      .reduce((acc, c) => acc + Math.max(0, c.endS - c.startS), 0);
  }, [highlights, selectedIds]);

  const cflimOverview = useMemo(() => (cflim ? buildCflimSummary(cflim) : null), [cflim]);

  const playheadPct = totalDur > 0 ? Math.max(0, Math.min(100, (currentSec / totalDur) * 100)) : 0;
  const anyAiRunning = runningSkill || runningCflim || runningHl;

  const topbarSub = activeAsset ? (
    <span className="num">
      {activeAsset.dur || mmss(totalDur)}
      {activeAsset.res && activeAsset.res !== "—" ? ` · ${activeAsset.res}` : ""}
      {skillReports.length ? ` · ${skillReports.length} 份报告` : ""}
      {cflim?.windows.length ? ` · ${cflim.windows.length} 个镜头窗` : ""}
      {highlights?.length ? ` · ${highlights.length} 段高光` : ""}
    </span>
  ) : (
    "多角色大师拉片 · 分镜卡 · 高光金句切片"
  );

  return (
    <main className="cp-main solo cp-studio">
      <div className="cp-col st-col">
        <Topbar
          title="AI 拉片"
          sub={topbarSub}
          mid={
            <SegmentedControl<StudioMode>
              size="sm"
              aria-label="AI 拉片模式切换"
              value={tab}
              onChange={setTab}
              options={[
                { value: "skills", label: "🎭 多角色 Skill 拉片" },
                { value: "cflim", label: "🎬 CFLIM 分镜卡" },
                { value: "highlights", label: "⚡ AI 高光切片" },
              ]}
            />
          }
          end={
            <Tooltip content="点击配置本机 ACP（Codex / DSH）或千问 VL / Gemini / Ollama 模型">
              <button
                type="button"
                className="st-ai-pill"
                data-acp={engineInfo.isAcp || undefined}
                onClick={() => openDialog("settings", "ai")}
              >
                <EngineOrb size={14} state={anyAiRunning ? "ai" : "idle"} />
                <span className="st-ai-dot" data-ready={(ready || !native) ? "ok" : "warn"} />
                <span>{engineInfo.label}</span>
              </button>
            </Tooltip>
          }
        />

        {/* 空素材库引导 */}
        {libLoaded && !activeAsset ? (
          <div className="st-empty-card" style={{ marginTop: 14 }}>
            <EmptyState
              bare
              icon={SparklesIcon}
              title="还没有可供拉片的音视频素材"
              text="先去下载一支长视频或导入本地成片，即可调用 7 大专业大师视角深度拆解视听语言与爆款脚本。"
              action={
                <div style={{ display: "flex", gap: 8 }}>
                  <Button
                    variant="primary"
                    size="sm"
                    className="cp-pill"
                    loading={importing}
                    icon={<Icon icon={PlusSignIcon} size={14} />}
                    onClick={() => void handleImportLocalVideo()}
                  >
                    + 导入本地视频
                  </Button>
                  <Button variant="secondary" size="sm" className="cp-pill" onClick={() => go("downloads")}>
                    去下载视频
                  </Button>
                </div>
              }
            />
          </div>
        ) : (
          <>
            {/* 1. 顶部横向胶片选片条 (.st-picker) */}
            <section className="st-picker-wrap" aria-label="选择要拉片的音视频素材">
              <div className="st-picker-head">
                <span className="lbl">
                  <span>工作台片单</span>
                  <span className="cnt num">{mediaItems.length} 支音视频</span>
                </span>
                <div className="st-picker-head-acts">
                  <button
                    type="button"
                    className="st-picker-lib-btn st-picker-import-btn"
                    disabled={importing}
                    onClick={() => void handleImportLocalVideo()}
                  >
                    <Icon icon={PlusSignIcon} size={12} />
                    <span>{importing ? "导入中…" : "+ 导入本地视频"}</span>
                  </button>
                  <button type="button" className="st-picker-lib-btn" onClick={() => go("library")}>
                    <span>去素材库选片</span>
                  </button>
                </div>
              </div>
              <div className="st-picker" role="listbox" aria-label="素材胶片条">
                <button
                  type="button"
                  className="st-import-tile"
                  disabled={importing}
                  onClick={() => void handleImportLocalVideo()}
                >
                  <Icon icon={PlusSignIcon} size={14} />
                  <span>{importing ? "正在导入…" : "+ 导入本地视频"}</span>
                </button>
                {(extraAsset && !mediaItems.some((m) => m.id === extraAsset.id)
                  ? [extraAsset, ...mediaItems]
                  : mediaItems
                ).map((item) => {
                  const selected = item.id === activeAsset?.id;
                  const b = analysisBadges[item.id];
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className="st-film-item"
                      onClick={() => selectAsset(item.id)}
                    >
                      <div className="st-film-thumb">
                        <Cover a={item} bars={16} />
                        {item.dur && <span className="dur num">{item.dur}</span>}
                      </div>
                      <div className="st-film-meta">
                        <span className="st-film-title">{item.title}</span>
                        <div className="st-film-sub">
                          <span className="src">{siteName(item)}</span>
                          {(b?.sk || b?.cf) && (
                            <span className="st-mini-tag" data-accent="">
                              拉片
                            </span>
                          )}
                          {b?.hl && (
                            <span className="st-mini-tag" data-accent="">
                              高光
                            </span>
                          )}
                          {!b?.sk && !b?.cf && !b?.hl && item.has_transcript && (
                            <span className="st-mini-tag">字幕</span>
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* 2. 双栏导演级拉片工作台 (.st-body) */}
            {activeAsset && (
              <div className="st-body">
                {/* 左列（45%）：同步审片监视台 + 接触印相条 + 多轨时间轴 + 快切与跳转 */}
                <aside className="st-left" aria-label="同步审片监视台">
                  <div className="st-monitor">
                    <div className="st-monitor-head">
                      <div className="st-monitor-title">
                        <strong title={activeAsset.title}>{activeAsset.title}</strong>
                        <span className="num">
                          {siteName(activeAsset)} · {activeAsset.fmt || "MP4"}
                          {activeAsset.res && activeAsset.res !== "—" ? ` · ${activeAsset.res}` : ""}
                          {activeAsset.size ? ` · ${activeAsset.size}` : ""}
                        </span>
                      </div>
                      <Badge size="sm">{video ? "视频审片" : "音频审片"}</Badge>
                    </div>

                    {/* 视频 / 音频监视器画面舞台 */}
                    <div className="st-stage" data-kind={activeAsset.type}>
                      {playing && canStream && video && !mediaBad ? (
                        <video
                          ref={(el) => {
                            mediaRef.current = el;
                            applyPendingSeek(el);
                          }}
                          src={mediaSrc || undefined}
                          controls
                          autoPlay
                          playsInline
                          onLoadedMetadata={(e) => applyPendingSeek(e.currentTarget)}
                          onTimeUpdate={(e) => setCurrentSec(e.currentTarget.currentTime)}
                          onError={() => setMediaBad(true)}
                        />
                      ) : (
                        <Cover a={activeAsset} bars={56} />
                      )}

                      {playing && canStream && isAudio(activeAsset) && !mediaBad && (
                        <audio
                          ref={(el) => {
                            mediaRef.current = el;
                            applyPendingSeek(el);
                          }}
                          className="lib-audio"
                          src={mediaSrc || undefined}
                          controls
                          autoPlay
                          onLoadedMetadata={(e) => applyPendingSeek(e.currentTarget)}
                          onTimeUpdate={(e) => setCurrentSec(e.currentTarget.currentTime)}
                          onError={() => setMediaBad(true)}
                        />
                      )}

                      {(!playing || !canStream || mediaBad) && (
                        <>
                          <div className="st-stage-top">
                            {tab === "skills" && activeSkillReport ? (
                              <span className="st-stage-chip">
                                {activeSkillReport.skillIcon} {activeSkillReport.skillName}
                              </span>
                            ) : activeShotIdx >= 0 ? (
                              <span className="st-stage-chip num">
                                🎬 镜头窗 #{activeShotIdx + 1}
                              </span>
                            ) : activeHl ? (
                              <span className="st-stage-chip">⚡ {activeHl.title}</span>
                            ) : (
                              <span />
                            )}
                            <span className="st-stage-tc num">
                              ▶ {mmss(currentSec)} / {mmss(totalDur)}
                            </span>
                          </div>

                          {canStream && !mediaBad && (
                            <button
                              type="button"
                              className="cp-play lib-play"
                              aria-label={t("在这里播放")}
                              onClick={() => setPlaying(true)}
                            >
                              <Icon icon={PlayIcon} size={15} />
                            </button>
                          )}

                          {activeCaption && (
                            <div className="st-stage-caption">
                              <span>{activeCaption.text}</span>
                            </div>
                          )}
                        </>
                      )}
                    </div>

                    {/* 同步 4 格镜头接触印相条（点击任意帧即刻跳播） */}
                    {monitorContactCells.length > 0 && (
                      <div className="st-contact" aria-label="当前镜头关键帧采样">
                        {monitorContactCells.map((cell, i) => {
                          const near = Math.abs(currentSec - cell.sec) < Math.max(2, totalDur / 16);
                          return (
                            <button
                              key={i}
                              type="button"
                              className="st-contact-cell"
                              data-active={near || undefined}
                              title={`定位到关键帧 ${mmss(cell.sec)}`}
                              onClick={() => seekTo(cell.sec)}
                            >
                              <img src={cell.src} alt="" loading="lazy" />
                              <span className="tc num">{mmss(cell.sec)}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* 多轨可视化交互时间轴 (.st-timeline) */}
                    <div className="st-timeline">
                      <div className="st-tl-top">
                        <span className="title">多轨拉片时间轴</span>
                        <div className="st-tl-step-btns">
                          {cflim && cflim.windows.length > 0 && (
                            <>
                              <button
                                type="button"
                                className="st-tl-step"
                                title="上一个镜头窗 (快捷键 [)"
                                onClick={() => {
                                  const idx = Math.max(0, (activeShotIdx > 0 ? activeShotIdx : 1) - 1);
                                  focusShotWindow(idx, cflim.windows[idx]);
                                }}
                              >
                                ‹ 上一窗
                              </button>
                              <button
                                type="button"
                                className="st-tl-step"
                                title="下一个镜头窗 (快捷键 ])"
                                onClick={() => {
                                  const idx = Math.min(
                                    cflim.windows.length - 1,
                                    activeShotIdx >= 0 ? activeShotIdx + 1 : 0,
                                  );
                                  focusShotWindow(idx, cflim.windows[idx]);
                                }}
                              >
                                下一窗 ›
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      <div
                        ref={tracksRef}
                        className="st-tl-tracks"
                        role="slider"
                        aria-label="拉片多轨时间轴"
                        aria-valuemin={0}
                        aria-valuemax={Math.round(totalDur)}
                        aria-valuenow={Math.round(currentSec)}
                        tabIndex={0}
                        onClick={scrubTimeline}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowRight") {
                            e.preventDefault();
                            seekTo(currentSec + 5);
                          } else if (e.key === "ArrowLeft") {
                            e.preventDefault();
                            seekTo(currentSec - 5);
                          }
                        }}
                      >
                        <div className="st-track-row">
                          <span className="st-track-lbl num">播放进度</span>
                          <div className="st-track-lane scrubber">
                            <div
                              className="st-scrubber-fill"
                              style={{ clipPath: `inset(0 ${100 - playheadPct}% 0 0)` }}
                            />
                            <span className="st-playhead-line" style={{ left: `${playheadPct}%` }} />
                          </div>
                        </div>

                        {activeSkillReport && activeSkillReport.keyframes.length > 0 && (
                          <div className="st-track-row">
                            <span className="st-track-lbl num">
                              抽帧 ({activeSkillReport.keyframes.length})
                            </span>
                            <div className="st-track-lane">
                              {activeSkillReport.keyframes.map((kf, ki) => {
                                const left = Math.max(0.5, Math.min(99, (kf.sec / totalDur) * 100));
                                const near = Math.abs(currentSec - kf.sec) < 2;
                                return (
                                  <Tooltip
                                    key={ki}
                                    content={`${activeSkillReport.skillIcon} ${mmss(kf.sec)} · ${kf.label || `关键帧 #${ki + 1}`}`}
                                  >
                                    <button
                                      type="button"
                                      className="st-kf-pin"
                                      data-active={near || undefined}
                                      style={{ left: `${left}%` }}
                                      aria-label={`跳至报告关键帧 ${mmss(kf.sec)}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setTab("skills");
                                        seekTo(kf.sec);
                                      }}
                                    />
                                  </Tooltip>
                                );
                              })}
                              <span className="st-playhead-line" style={{ left: `${playheadPct}%` }} />
                            </div>
                          </div>
                        )}

                        <div className="st-track-row">
                          <span className="st-track-lbl num">高光 ({highlights?.length ?? 0})</span>
                          <div className="st-track-lane">
                            {(highlights ?? []).map((clip) => {
                              const left = Math.max(0, Math.min(99, (clip.startS / totalDur) * 100));
                              const width = Math.max(
                                2,
                                Math.min(100 - left, ((clip.endS - clip.startS) / totalDur) * 100),
                              );
                              const active = currentSec >= clip.startS && currentSec <= clip.endS;
                              return (
                                <Tooltip
                                  key={clip.id}
                                  content={`⚡ ${mmss(clip.startS)}–${mmss(clip.endS)} · ${clip.title}`}
                                >
                                  <button
                                    type="button"
                                    className="st-seg hl"
                                    data-active={active || undefined}
                                    style={{ left: `${left}%`, width: `${width}%` }}
                                    aria-label={`跳至高光片段：${clip.title}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setTab("highlights");
                                      seekTo(clip.startS);
                                    }}
                                  />
                                </Tooltip>
                              );
                            })}
                            <span className="st-playhead-line" style={{ left: `${playheadPct}%` }} />
                          </div>
                        </div>

                        {video && (
                          <div className="st-track-row">
                            <span className="st-track-lbl num">
                              镜头 ({cflim?.windows.length ?? 0})
                            </span>
                            <div className="st-track-lane">
                              {(cflim?.windows ?? []).map((w, idx) => {
                                const { startS, endS } = winBounds(w);
                                const left = Math.max(0, Math.min(99, (startS / totalDur) * 100));
                                const width = Math.max(
                                  2,
                                  Math.min(100 - left, ((endS - startS) / totalDur) * 100),
                                );
                                return (
                                  <Tooltip
                                    key={idx}
                                    content={`🎬 镜头窗 #${idx + 1} · ${mmss(startS)}–${mmss(endS)}（点击定位并滚至卡片）`}
                                  >
                                    <button
                                      type="button"
                                      className="st-seg cf"
                                      data-odd={idx % 2 === 1 ? "" : undefined}
                                      data-active={activeShotIdx === idx || undefined}
                                      style={{ left: `${left}%`, width: `${width}%` }}
                                      aria-label={`定位到镜头窗 #${idx + 1}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        focusShotWindow(idx, w);
                                      }}
                                    />
                                  </Tooltip>
                                );
                              })}
                              <span className="st-playhead-line" style={{ left: `${playheadPct}%` }} />
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="st-tl-ticks num">
                        <span>00:00</span>
                        <span>{mmss(totalDur / 2)}</span>
                        <span>{mmss(totalDur)}</span>
                      </div>
                    </div>

                    {/* 人性化快切工具栏与跨工作台直达 */}
                    <div className="st-quickbar">
                      <div className="st-quick-main">
                        <div className="st-quick-now">
                          <b className="num">当前帧 {mmss(currentSec)}</b>
                          <span className="num">
                            快切区间 {mmss(quickStart)} – {mmss(quickEnd)}
                          </span>
                        </div>
                        <Button
                          size="sm"
                          variant="secondary"
                          className="cp-pill"
                          loading={quickCutting}
                          icon={<Icon icon={ScissorIcon} size={13.5} />}
                          onClick={handleQuickCut}
                        >
                          前后 ±3s 快切当前画面
                        </Button>
                      </div>

                      <div className="st-quick-bridges">
                        <button
                          type="button"
                          className="st-bridge-chip"
                          onClick={() => go("quotes", { asset: activeAsset.id })}
                        >
                          <Icon icon={Search01Icon} size={12.5} />
                          <span>搜本片台词 ↗</span>
                        </button>
                        <button
                          type="button"
                          className="st-bridge-chip"
                          onClick={() => go("subtitles" as Page, { asset: activeAsset.id })}
                        >
                          <Icon icon={ClosedCaptionIcon} size={12.5} />
                          <span>去双语字幕精修 ↗</span>
                        </button>
                        <button
                          type="button"
                          className="st-bridge-chip"
                          onClick={() => reveal(activeAsset.path).catch(() => undefined)}
                        >
                          <Icon icon={Folder01Icon} size={12.5} />
                          <span>{t(REVEAL)}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </aside>

                {/* 右列（55%）：三大专业模块切换 */}
                <section
                  className="st-right"
                  aria-label={
                    tab === "skills"
                      ? "多角色 Skill 拉片"
                      : tab === "cflim"
                        ? "CFLIM 分镜卡"
                        : "AI 高光切片"
                  }
                >
                  {tab === "skills" ? (
                    /* ---------------- 模块 1：🎭 多角色 Skill 拉片 ---------------- */
                    <>
                      {/* 角色卡片墙面板 */}
                      <div className="st-skill-panel">
                        <div className="st-skill-panel-head">
                          <div className="st-skill-panel-title">
                            <h2>多角色大师拉片工坊</h2>
                            <span className="cnt num">{skills.length} 个专业视角</span>
                          </div>
                          <div className="st-skill-panel-acts">
                            {skillReports.length > 0 && (
                              <button
                                type="button"
                                className="st-picker-lib-btn"
                                onClick={() => setRoleGridFolded((v) => !v)}
                              >
                                <span>{roleGridFolded ? `展开角色墙 (${skills.length})` : "收起角色墙"}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="st-picker-lib-btn st-picker-import-btn"
                              onClick={() => openWorkshop(selectedSkill.id)}
                            >
                              <Icon icon={PlusSignIcon} size={12} />
                              <span>新建 / 管理 Skill</span>
                            </button>
                          </div>
                        </div>

                        {!roleGridFolded && (
                          <div className="st-skill-grid" role="listbox" aria-label="选择拉片大师角色">
                            {skills.map((sk) => {
                              const selected = sk.id === selectedSkill.id;
                              return (
                                <div
                                  key={sk.id}
                                  role="option"
                                  tabIndex={0}
                                  aria-selected={selected}
                                  className="st-sk-card"
                                  onClick={() => setSelectedSkillId(sk.id)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      setSelectedSkillId(sk.id);
                                    }
                                  }}
                                >
                                  <div className="st-sk-card-top">
                                    <span className="st-sk-ico" aria-hidden="true">{sk.icon}</span>
                                    <span className="st-sk-cat">{sk.category}</span>
                                    {!sk.builtin ? (
                                      <span className="st-sk-flag" data-custom="">自定义</span>
                                    ) : sk.modified ? (
                                      <span className="st-sk-flag">已改</span>
                                    ) : null}
                                    <Tooltip content="编辑此角色提示词与输出结构">
                                      <button
                                        type="button"
                                        className="st-sk-edit-btn"
                                        aria-label={`编辑 ${sk.name} 提示词`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openWorkshop(sk.id);
                                        }}
                                      >
                                        <Icon icon={Edit02Icon} size={12.5} />
                                      </button>
                                    </Tooltip>
                                  </div>
                                  <strong className="st-sk-name">{sk.name}</strong>
                                  <p className="st-sk-tagline">{sk.tagline}</p>
                                </div>
                              );
                            })}

                            <button
                              type="button"
                              className="st-sk-add-card"
                              onClick={() => openWorkshop(null)}
                            >
                              <span className="st-sk-add-plus">
                                <Icon icon={PlusSignIcon} size={15} />
                              </span>
                              <strong>+ 新建 / 管理 Skill</strong>
                              <span>自定义专属提示词与报告章节</span>
                            </button>
                          </div>
                        )}
                      </div>

                      {/* 聚焦执行控制条 (.st-skill-runbar) */}
                      <div className="st-skill-runbar">
                        <div className="st-skill-run-main">
                          <div className="st-skill-active-pill">
                            <span className="ico" aria-hidden="true">{selectedSkill.icon}</span>
                            <div className="meta">
                              <strong>{selectedSkill.name}</strong>
                              <span className="num">
                                抽样 {selectedSkill.frameCount} 帧
                                {selectedSkill.includeTranscript ? " · 自动附带时间戳字幕轨" : " · 纯视觉画面分析"}
                              </span>
                            </div>
                          </div>

                          <div className="st-skill-run-acts">
                            <button
                              type="button"
                              className="st-run-edit-btn"
                              disabled={runningSkill}
                              onClick={() => openWorkshop(selectedSkill.id)}
                            >
                              <Icon icon={Edit02Icon} size={13} />
                              <span>编辑提示词</span>
                            </button>

                            <Button
                              size="sm"
                              variant="primary"
                              className="cp-pill st-skill-cta"
                              loading={runningSkill}
                              disabled={badSkillRange}
                              onClick={() => void runSkillBreakdown()}
                            >
                              {runningSkill
                                ? "正在深度拉片…"
                                : `✦ 开始「${selectedSkill.name}」拉片`}
                            </Button>
                          </div>
                        </div>

                        <div className="st-skill-range-bar">
                          <div className="st-range-presets" role="group" aria-label="快捷拉片区间">
                            {[
                              { label: "前 1 分钟", s: 0, e: Math.min(60, totalDur) },
                              { label: "前 3 分钟", s: 0, e: Math.min(180, totalDur) },
                              { label: "全片", s: 0, e: totalDur },
                            ].map((preset) => {
                              const sTxt = mmss(preset.s);
                              const eTxt = mmss(preset.e);
                              const active = skillStartStr === sTxt && skillEndStr === eTxt;
                              return (
                                <button
                                  key={preset.label}
                                  type="button"
                                  className="st-preset-pill"
                                  data-on={active || undefined}
                                  disabled={runningSkill}
                                  onClick={() => {
                                    setSkillStartStr(sTxt);
                                    setSkillEndStr(eTxt);
                                  }}
                                >
                                  {preset.label}
                                </button>
                              );
                            })}
                            <button
                              type="button"
                              className="st-preset-pill"
                              disabled={runningSkill}
                              title="从左侧监视器当前播放时间往后拆解 60 秒"
                              onClick={() => {
                                const s0 = Math.floor(currentSec);
                                const e0 = Math.min(totalDur, s0 + 60);
                                setSkillStartStr(mmss(s0));
                                setSkillEndStr(mmss(Math.max(s0 + 10, e0)));
                              }}
                            >
                              当前帧 +60s
                            </button>
                          </div>

                          <div className="st-skill-inline-range num">
                            <span className="lbl">区间</span>
                            <input
                              type="text"
                              className="st-tc-input mono num"
                              aria-label="拉片起始时间"
                              data-bad={badSkillRange || undefined}
                              disabled={runningSkill}
                              value={skillStartStr}
                              placeholder="00:00"
                              onChange={(e) => setSkillStartStr(e.target.value)}
                            />
                            <span className="sep">–</span>
                            <input
                              type="text"
                              className="st-tc-input mono num"
                              aria-label="拉片结束时间"
                              data-bad={badSkillRange || undefined}
                              disabled={runningSkill}
                              value={skillEndStr}
                              placeholder="03:00"
                              onChange={(e) => setSkillEndStr(e.target.value)}
                            />
                            {badSkillRange && <span className="err">结束需晚于起始</span>}
                          </div>
                        </div>
                      </div>

                      {/* 实时 Skill 拉片进度卡片（支持取消） */}
                      {runningSkill && (
                        <div className="st-skill-prog" role="status" aria-live="polite">
                          <div className="st-skill-prog-top">
                            <div className="st-skill-prog-left">
                              <EngineOrb size={24} state="ai" />
                              <div className="st-skill-prog-copy">
                                <strong>
                                  正在运行「{selectedSkill.icon} {selectedSkill.name}」
                                </strong>
                                <span>
                                  {skillTask?.note ||
                                    skillTask?.title ||
                                    (engineInfo.isAcp
                                      ? "正在按时间窗抽取高清关键帧并通过本机 ACP 深度拆解…"
                                      : "正在按时间窗抽取高清关键帧并生成结构化拉片报告…")}
                                </span>
                              </div>
                            </div>

                            <div className="st-skill-prog-right num">
                              <span>
                                {etaText(skillTask?.eta) ||
                                  (skillTask && skillTask.pct > 0 ? `${Math.round(skillTask.pct)}%` : "处理中")}
                              </span>
                              {skillTask && (
                                <button
                                  type="button"
                                  className="st-prog-cancel-btn"
                                  onClick={handleCancelSkillTask}
                                >
                                  <Icon icon={Cancel01Icon} size={12} />
                                  <span>取消</span>
                                </button>
                              )}
                            </div>
                          </div>

                          <ProgressBar
                            p={(skillTask?.pct ?? 0) / 100}
                            indeterminate={!skillTask || skillTask.pct <= 0}
                            tick={400}
                            label="多角色拉片运行进度"
                          />
                        </div>
                      )}

                      {/* 已保存的多视角拉片报告切换胶囊栏 (.st-report-tabs) */}
                      {skillReports.length > 0 && (
                        <div className="st-report-tabs-wrap">
                          <div className="st-report-tabs" role="tablist" aria-label="切换本片不同角色的拉片报告">
                            {skillReports.map((rep) => {
                              const selected = rep.id === activeSkillReport?.id;
                              const rangeTxt = isFullVideoRange(rep, totalDur)
                                ? "全片"
                                : `${mmss(rep.rangeStartS)}–${mmss(rep.rangeEndS)}`;
                              return (
                                <button
                                  key={rep.id}
                                  type="button"
                                  role="tab"
                                  aria-selected={selected}
                                  className="st-report-tab"
                                  onClick={() => setActiveReportId(rep.id)}
                                >
                                  <span className="ico" aria-hidden="true">{rep.skillIcon || "🎭"}</span>
                                  <span className="name">{rep.skillName}</span>
                                  <span className="rg num">· {rangeTxt}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 杂志级结构化拉片报告阅读与导出台 */}
                      {activeSkillReport ? (
                        <ReportPreview
                          report={activeSkillReport}
                          assetTitle={activeAsset.title}
                          fallbackThumb={activeAsset.thumb}
                          fallbackFrames={frames}
                          totalDur={totalDur}
                          currentSec={currentSec}
                          onSeek={seekTo}
                          onEditSkillPrompt={(sid) => openWorkshop(sid)}
                          onReportUpdated={(updated) => {
                            setSkillReports((prev) =>
                              prev.map((r) => (r.id === updated.id ? updated : r)),
                            );
                          }}
                          onReportDeleted={(remaining, deletedId) => {
                            const nextList =
                              remaining.length > 0 || skillReports.length <= 1
                                ? remaining
                                : skillReports.filter((r) => r.id !== deletedId);
                            setSkillReports(nextList);
                            if (activeReportId === deletedId) {
                              setActiveReportId(nextList[0]?.id ?? null);
                            }
                            setAnalysisBadges((prev) => ({
                              ...prev,
                              [activeAsset.id]: {
                                sk: nextList.length > 0,
                                hl: Boolean(highlights?.length),
                                cf: Boolean(cflim?.windows.length),
                              },
                            }));
                          }}
                        />
                      ) : (
                        !runningSkill && (
                          <div className="st-empty-card">
                            <b>为这支视频生成第一份大师级结构化拉片报告</b>
                            <p>
                              上方预置了导演摄影调度、爆款短视频操盘手、剧作情绪曲线、美术生图反推等 7 大专业角色。同一支视频可叠加生成多份不同视角报告，报告内的任意 `[MM:SS]` 时间码均可一键跳播左侧视频，并支持一键导出标准 `.md` 归档至飞书、Notion 或 Obsidian。
                            </p>
                            <div className="acts">
                              <Button
                                size="sm"
                                variant="primary"
                                className="cp-pill"
                                disabled={badSkillRange}
                                onClick={() => void runSkillBreakdown()}
                              >
                                ✦ 开始「{selectedSkill.name}」拉片
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                className="cp-pill"
                                icon={<Icon icon={Edit02Icon} size={13.5} />}
                                onClick={() => openWorkshop(selectedSkill.id)}
                              >
                                打开 Skill 提示词工坊
                              </Button>
                            </div>
                          </div>
                        )
                      )}
                    </>
                  ) : tab === "cflim" ? (
                    /* ---------------- 模块 2：🎬 CFLIM 分镜卡 ---------------- */
                    <>
                      {/* 纯音频提示 */}
                      {!video ? (
                        <div className="st-empty-card">
                          <b>当前选中的是纯音频素材</b>
                          <p>
                            CFLIM 镜头拉片需要抽帧分析画面景别、光影与人物调度。你可以在上方胶片条切换任意视频，或切到「🎭 多角色 Skill 拉片」与「⚡ AI 高光切片」提取音频里的金句与知识大纲。
                          </p>
                          <div className="acts">
                            <Button
                              size="sm"
                              variant="primary"
                              className="cp-pill"
                              onClick={() => setTab("skills")}
                            >
                              切换到多角色 Skill 拉片
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              className="cp-pill"
                              onClick={() => setTab("highlights")}
                            >
                              切换到 AI 高光切片
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <>
                          {/* 视觉模型能力提醒（仅原生环境、非 ACP 且未开视觉时温和提示） */}
                          {native && !engineInfo.isAcp && aiStatus && !aiStatus.vision && (
                            <div className="cp-note" data-tone="warn">
                              <Icon icon={Alert02Icon} size={16} />
                              <div className="grow">
                                CFLIM 镜头拉片需要支持看画面的多模态视觉模型或开启本机 ACP（Codex / DSH）通道
                              </div>
                              <Button
                                size="sm"
                                variant="secondary"
                                className="cp-pill"
                                onClick={() => openDialog("settings", "ai")}
                              >
                                切换视觉模型
                              </Button>
                            </div>
                          )}

                          {/* 顶部拉片控制卡 */}
                          <div className="st-ctrl-card">
                            <div className="st-ctrl-top">
                              <div className="st-ctrl-copy">
                                <h2>CFLIM 多模态镜头级拆解</h2>
                                <p>
                                  按连续时间窗自动抽帧看片，客观还原景别运镜、画面花字事实、人物表演细节，并对叙事意图给出正证与反证。
                                </p>
                              </div>
                              <div className="st-ctrl-acts">
                                {cflim && (
                                  <>
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      className="cp-pill"
                                      icon={<Icon icon={Image02Icon} size={13.5} />}
                                      onClick={() => void openContactSheetPoster()}
                                    >
                                      🎞 导出分镜联系表海报
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      className="cp-pill"
                                      loading={exporting}
                                      icon={<Icon icon={Download04Icon} size={13.5} />}
                                      onClick={exportMarkdown}
                                    >
                                      导出 Markdown 报告 (.md)
                                    </Button>
                                  </>
                                )}
                                <Button
                                  size="sm"
                                  variant="primary"
                                  className="cp-pill"
                                  loading={runningCflim}
                                  disabled={
                                    badRange ||
                                    Boolean(native && !engineInfo.isAcp && aiStatus && !aiStatus.vision)
                                  }
                                  icon={<Icon icon={SparklesIcon} size={13.5} />}
                                  onClick={runCflim}
                                >
                                  {runningCflim
                                    ? "正在抽帧看片…"
                                    : cflim
                                      ? "重新拉片"
                                      : "开始多模态镜头拉片"}
                                </Button>
                              </div>
                            </div>

                            <div className="st-range-bar">
                              <div className="st-range-inputs">
                                <TextField
                                  size="sm"
                                  label="起始时间"
                                  placeholder="00:00"
                                  value={startStr}
                                  inputClassName="mono num"
                                  disabled={runningCflim}
                                  onChange={(e) => setStartStr(e.target.value)}
                                />
                                <TextField
                                  size="sm"
                                  label="结束时间"
                                  placeholder="02:00"
                                  value={endStr}
                                  error={badRange ? "需晚于起始" : undefined}
                                  inputClassName="mono num"
                                  disabled={runningCflim}
                                  onChange={(e) => setEndStr(e.target.value)}
                                />
                              </div>

                              <div className="st-range-presets" role="group" aria-label="快捷拉片区间">
                                {[
                                  { label: "前 1 分钟", s: 0, e: Math.min(60, totalDur) },
                                  { label: "前 2 分钟", s: 0, e: Math.min(120, totalDur) },
                                  { label: "前 5 分钟", s: 0, e: Math.min(300, totalDur) },
                                  { label: "全片", s: 0, e: totalDur },
                                ].map((preset) => {
                                  const sTxt = mmss(preset.s);
                                  const eTxt = mmss(preset.e);
                                  const active = startStr === sTxt && endStr === eTxt;
                                  return (
                                    <button
                                      key={preset.label}
                                      type="button"
                                      className="st-preset-pill"
                                      data-on={active || undefined}
                                      disabled={runningCflim}
                                      onClick={() => {
                                        setStartStr(sTxt);
                                        setEndStr(eTxt);
                                      }}
                                    >
                                      {preset.label}
                                    </button>
                                  );
                                })}
                                <button
                                  type="button"
                                  className="st-preset-pill"
                                  disabled={runningCflim}
                                  title="从左侧监视器当前时间点往后拆解 60 秒"
                                  onClick={() => {
                                    const s0 = Math.floor(currentSec);
                                    const e0 = Math.min(totalDur, s0 + 60);
                                    setStartStr(mmss(s0));
                                    setEndStr(mmss(Math.max(s0 + 10, e0)));
                                  }}
                                >
                                  从当前帧 +60s
                                </button>
                              </div>
                            </div>
                          </div>

                          {/* 实时拉片进度条 */}
                          {runningCflim && (
                            <div className="st-prog-card">
                              <div className="st-prog-top">
                                <span>
                                  {cflimTask?.note ||
                                    cflimTask?.title ||
                                    "正在按时间窗抽帧合成接触印相并生成四维拉片证据…"}
                                </span>
                                <span className="num">
                                  {etaText(cflimTask?.eta) || `${Math.round(cflimTask?.pct ?? 0)}%`}
                                </span>
                              </div>
                              <ProgressBar
                                p={(cflimTask?.pct ?? 0) / 100}
                                indeterminate={!cflimTask || cflimTask.pct <= 0}
                                tick={500}
                                label="CFLIM 镜头拉片进度"
                              />
                            </div>
                          )}

                          {/* 全片视听总评卡 + 筛选栏 + 镜头窗卡片列表 */}
                          {cflim && cflim.windows.length > 0 && cflimOverview ? (
                            <>
                              <div className="st-summary-card">
                                <div className="st-summary-head">
                                  <b>全片视听总评</b>
                                  <span className="st-summary-meta num">
                                    区间 {mmss(cflim.rangeStartS)} – {mmss(cflim.rangeEndS)}
                                    {cflim.model ? ` · ${cflim.model}` : ""}
                                  </span>
                                </div>
                                <p className="st-summary-text">{cflimOverview.summaryText}</p>
                                <div className="st-summary-stats">
                                  <div className="st-stat-cell">
                                    <span>拆解镜头窗</span>
                                    <strong className="num">{cflim.windows.length} 个窗口</strong>
                                  </div>
                                  <div className="st-stat-cell">
                                    <span>平均窗口节奏</span>
                                    <strong className="num">{cflimOverview.avgDurS} 秒 / 窗</strong>
                                  </div>
                                  <div className="st-stat-cell">
                                    <span>最高叙事置信度</span>
                                    <strong className="num">{cflimOverview.topConfidence}%</strong>
                                  </div>
                                </div>
                              </div>

                              {/* 运镜与视听维度筛选栏 */}
                              <div className="st-filter-bar">
                                <div className="st-filter-seg" role="group" aria-label="按视听特征筛选镜头窗">
                                  {(
                                    [
                                      ["all", `全部镜头窗 (${cflim.windows.length})`],
                                      ["wide", "远景·环境"],
                                      ["closeup", "近景·特写"],
                                      ["motion", "运镜·剪辑"],
                                      ["lighting", "冷暖光影"],
                                      ["uncertain", "含待确认细节"],
                                    ] as const
                                  ).map(([id, label]) => (
                                    <button
                                      key={id}
                                      type="button"
                                      className="st-filter-btn"
                                      aria-pressed={shotFilter === id}
                                      onClick={() => setShotFilter(id)}
                                    >
                                      {label}
                                    </button>
                                  ))}
                                </div>
                              </div>

                              {filteredWindows.length === 0 ? (
                                <div className="st-empty-card">
                                  <b>当前筛选下没有匹配的镜头窗</b>
                                  <p>切换回「全部镜头窗」即可查看完整拆解报告。</p>
                                  <div className="acts">
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      className="cp-pill"
                                      onClick={() => setShotFilter("all")}
                                    >
                                      显示全部镜头窗
                                    </Button>
                                  </div>
                                </div>
                              ) : (
                                <div className="st-shot-list">
                                  {filteredWindows.map(({ w, idx }) => {
                                    const { startS, endS } = winBounds(w);
                                    const winDur = Math.max(1, Math.round(endS - startS));
                                    const swatches = deriveShotPalette(w, idx);
                                    const active = activeShotIdx === idx;
                                    const pool =
                                      frames.length > 0
                                        ? frames
                                        : activeAsset.thumb
                                          ? [activeAsset.thumb]
                                          : [];
                                    const shotFrames =
                                      pool.length > 0
                                        ? [0, 1, 2, 3].map((k) => {
                                            const sec = startS + ((endS - startS) * (k + 0.5)) / 4;
                                            const fIdx = Math.min(
                                              pool.length - 1,
                                              Math.floor((sec / Math.max(1, totalDur)) * pool.length),
                                            );
                                            return { sec, src: pool[fIdx] };
                                          })
                                        : [];

                                    return (
                                      <article
                                        key={`${startS}-${endS}-${idx}`}
                                        ref={(el) => {
                                          shotCardRefs.current[idx] = el;
                                        }}
                                        className="st-shot-card"
                                        data-active={active || undefined}
                                      >
                                        <div className="st-shot-head">
                                          <button
                                            type="button"
                                            className="st-tc-btn num"
                                            title="点击跳转左侧监视器到此镜头窗起点"
                                            onClick={() => seekTo(startS)}
                                          >
                                            ▶ {mmss(startS)} – {mmss(endS)}
                                          </button>
                                          <span className="st-shot-title">镜头窗 #{idx + 1}</span>
                                          <span className="st-shot-dur num">{winDur}s</span>

                                          <div className="st-palette" aria-label="镜头色彩情绪参考">
                                            {swatches.map((sw) => (
                                              <Tooltip
                                                key={sw.hex}
                                                content={`${sw.name} ${sw.hex}（点击复制色值）`}
                                              >
                                                <button
                                                  type="button"
                                                  className="st-swatch"
                                                  style={{ backgroundColor: sw.hex }}
                                                  aria-label={`复制色值 ${sw.name} ${sw.hex}`}
                                                  onClick={() =>
                                                    copyWithToast(
                                                      sw.hex,
                                                      `已复制镜头色值 ${sw.hex}`,
                                                      sw.name,
                                                    )
                                                  }
                                                />
                                              </Tooltip>
                                            ))}
                                          </div>

                                          <div className="end">
                                            <Button
                                              size="sm"
                                              variant="secondary"
                                              className="cp-pill"
                                              loading={cuttingWin === idx}
                                              icon={<Icon icon={ScissorIcon} size={12.5} />}
                                              onClick={() => void cutCflimWindow(w, idx)}
                                            >
                                              切出此镜头段
                                            </Button>
                                          </div>
                                        </div>

                                        {/* 镜头窗内 4 帧分镜预览条 */}
                                        {shotFrames.length > 0 && (
                                          <div className="st-shot-frames">
                                            {shotFrames.map((sf, fi) => (
                                              <button
                                                key={fi}
                                                type="button"
                                                className="st-shot-frame"
                                                title={`跳转到 ${mmss(sf.sec)}`}
                                                onClick={() => seekTo(sf.sec)}
                                              >
                                                <img src={sf.src} alt="" loading="lazy" />
                                                <span className="num">{mmss(sf.sec)}</span>
                                              </button>
                                            ))}
                                          </div>
                                        )}

                                        {/* 四大结构化拉片维度 */}
                                        <div className="st-dims-grid">
                                          <div className="st-dim-box">
                                            <div className="st-dim-head">
                                              <h3>1 · 景别与运镜剪辑</h3>
                                            </div>
                                            {w.cameraAndEditing.length > 0 ? (
                                              <ul className="st-dim-list">
                                                {w.cameraAndEditing.map((line, i) => (
                                                  <li key={i}>{line}</li>
                                                ))}
                                              </ul>
                                            ) : (
                                              <span className="st-shot-dur">固定机位平切过渡</span>
                                            )}
                                          </div>

                                          <div className="st-dim-box">
                                            <div className="st-dim-head">
                                              <h3>3 · 人物调度与表演</h3>
                                            </div>
                                            {w.characterEvidence.length > 0 ? (
                                              <ul className="st-dim-list">
                                                {w.characterEvidence.map((line, i) => (
                                                  <li key={i}>{line}</li>
                                                ))}
                                              </ul>
                                            ) : (
                                              <span className="st-shot-dur">空镜环境镜头，无显著人物动作</span>
                                            )}
                                          </div>

                                          {w.observations.length > 0 && (
                                            <div className="st-dim-box wide">
                                              <div className="st-dim-head">
                                                <h3>2 · 画面与花字事实（点击时间码精准定位）</h3>
                                              </div>
                                              <ul className="st-dim-list">
                                                {w.observations.map((line, i) => {
                                                  const parsed = parseObservation(line);
                                                  return (
                                                    <li key={i}>
                                                      {parsed.sec != null && (
                                                        <button
                                                          type="button"
                                                          className="st-ts-chip num"
                                                          onClick={() => seekTo(parsed.sec!)}
                                                        >
                                                          ▶ {parsed.badge}
                                                        </button>
                                                      )}
                                                      <span>{parsed.text}</span>
                                                    </li>
                                                  );
                                                })}
                                              </ul>
                                            </div>
                                          )}

                                          {w.narrativeHypotheses.length > 0 && (
                                            <div className="st-dim-box wide">
                                              <div className="st-dim-head">
                                                <h3>4 · 叙事意图与正反证推导</h3>
                                              </div>
                                              <div className="st-hyp-list">
                                                {w.narrativeHypotheses.map((h, k) => {
                                                  const conf = Math.round(
                                                    h.confidence <= 1 ? h.confidence * 100 : h.confidence,
                                                  );
                                                  return (
                                                    <div key={k} className="st-hyp-card">
                                                      <div className="st-hyp-top">
                                                        <strong>{h.claim}</strong>
                                                        <Badge
                                                          tone={
                                                            conf >= 75
                                                              ? "success"
                                                              : conf >= 50
                                                                ? "info"
                                                                : "warning"
                                                          }
                                                          size="sm"
                                                        >
                                                          <span className="num">置信 {conf}%</span>
                                                        </Badge>
                                                      </div>
                                                      <div className="st-ev-grid">
                                                        {h.support.length > 0 && (
                                                          <div className="st-ev-row">
                                                            <i data-tone="ok">支撑证据</i>
                                                            <span>{h.support.join("；")}</span>
                                                          </div>
                                                        )}
                                                        {h.counterevidence.length > 0 && (
                                                          <div className="st-ev-row">
                                                            <i data-tone="warn">反向证据</i>
                                                            <span>{h.counterevidence.join("；")}</span>
                                                          </div>
                                                        )}
                                                        {h.alternative?.trim() && (
                                                          <div className="st-ev-row">
                                                            <i>替代解释</i>
                                                            <span>{h.alternative}</span>
                                                          </div>
                                                        )}
                                                      </div>
                                                    </div>
                                                  );
                                                })}
                                              </div>
                                            </div>
                                          )}

                                          {w.uncertainties.length > 0 && (
                                            <div className="st-dim-box wide">
                                              <div className="st-dim-head">
                                                <h3>待确认画面细节</h3>
                                              </div>
                                              <ul className="st-dim-list">
                                                {w.uncertainties.map((u, i) => (
                                                  <li key={i}>{u}</li>
                                                ))}
                                              </ul>
                                            </div>
                                          )}
                                        </div>
                                      </article>
                                    );
                                  })}
                                </div>
                              )}
                            </>
                          ) : (
                            !runningCflim && (
                              <div className="st-empty-card">
                                <b>这支视频还没有 CFLIM 镜头拉片报告</b>
                                <p>
                                  设定好要拆解的起止区间（默认前 2 分钟，也可在左侧点到想研究的段落后选「从当前帧 +60s」），点击上方「开始多模态镜头拉片」即可生成导演级分镜档案。
                                </p>
                                <div className="acts">
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    className="cp-pill"
                                    disabled={badRange}
                                    icon={<Icon icon={SparklesIcon} size={14} />}
                                    onClick={runCflim}
                                  >
                                    立即拆解当前区间
                                  </Button>
                                  {!ready && native && (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      className="cp-pill"
                                      icon={<Icon icon={Settings02Icon} size={14} />}
                                      onClick={() => openDialog("settings", "ai")}
                                    >
                                      配置视觉模型
                                    </Button>
                                  )}
                                </div>
                              </div>
                            )
                          )}
                        </>
                      )}
                    </>
                  ) : (
                    /* ---------------- 模块 3：⚡ AI 高光切片 ---------------- */
                    <>
                      <div className="st-ctrl-card">
                        <div className="st-ctrl-top">
                          <div className="st-ctrl-copy">
                            <h2>AI 高光金句切片</h2>
                            <p>
                              AI 自动通读全片台词与画面节奏，提炼最适合做短视频切片、金句引用的高能片段，支持试看定位与一键批量无损入库。
                            </p>
                          </div>
                          <div className="st-ctrl-acts">
                            {!activeAsset.has_transcript && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="cp-pill"
                                icon={<Icon icon={ClosedCaptionIcon} size={13.5} />}
                                onClick={() => go("subtitles" as Page, { asset: activeAsset.id })}
                              >
                                去双语字幕精修
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="primary"
                              className="cp-pill"
                              loading={runningHl}
                              icon={<Icon icon={SparklesIcon} size={13.5} />}
                              onClick={runHighlights}
                            >
                              {runningHl
                                ? "正在提炼高光…"
                                : highlights?.length
                                  ? "重新提炼"
                                  : "一键提炼高光片段"}
                            </Button>
                          </div>
                        </div>
                      </div>

                      {runningHl && (
                        <div className="st-prog-card">
                          <div className="st-prog-top">
                            <span>
                              {hlTask?.note ||
                                hlTask?.title ||
                                "正在扫描逐字稿语义峰值、悬念钩子与叙事转折点…"}
                            </span>
                            <span className="num">
                              {etaText(hlTask?.eta) || `${Math.round(hlTask?.pct ?? 0)}%`}
                            </span>
                          </div>
                          <ProgressBar
                            p={(hlTask?.pct ?? 0) / 100}
                            indeterminate={!hlTask || hlTask.pct <= 0}
                            tick={400}
                            label="高光提炼进度"
                          />
                        </div>
                      )}

                      {sortedHighlights.length > 0 ? (
                        <>
                          <div className="st-filter-bar">
                            <div className="st-filter-seg" role="group" aria-label="高光片段排序">
                              <button
                                type="button"
                                className="st-filter-btn"
                                aria-pressed={hlSort === "score"}
                                onClick={() => setHlSort("score")}
                              >
                                按推荐分排序
                              </button>
                              <button
                                type="button"
                                className="st-filter-btn"
                                aria-pressed={hlSort === "time"}
                                onClick={() => setHlSort("time")}
                              >
                                按时间先后
                              </button>
                            </div>

                            <div className="st-ctrl-acts">
                              <button
                                type="button"
                                className="st-picker-lib-btn"
                                disabled={exportingFcpx}
                                onClick={() => void handleExportHighlightsFcpxml()}
                              >
                                <Icon icon={Download04Icon} size={12} />
                                <span>🎞 导出 FCP/达芬奇时间线 (.fcpxml)</span>
                              </button>
                              <button
                                type="button"
                                className="st-picker-lib-btn"
                                onClick={() => {
                                  const highScoring = sortedHighlights
                                    .filter((c) => (c.score <= 1 ? c.score * 100 : c.score) >= 88)
                                    .map((c) => c.id);
                                  setSelectedIds(new Set(highScoring));
                                }}
                              >
                                仅选 ≥88 分高潜
                              </button>
                            </div>
                          </div>

                          <div className="st-hl-list">
                            {sortedHighlights.map((clip, idx) => {
                              const checked = selectedIds.has(clip.id);
                              const score = Math.round(clip.score <= 1 ? clip.score * 100 : clip.score);
                              const clipDur = Math.max(1, Math.round(clip.endS - clip.startS));
                              const active = currentSec >= clip.startS && currentSec <= clip.endS;
                              const tagLabel = classifyHookTag(clip, idx);

                              return (
                                <article
                                  key={clip.id}
                                  className="st-hl-card"
                                  data-active={active || undefined}
                                >
                                  <div className="st-hl-head">
                                    <Checkbox
                                      checked={checked}
                                      aria-label={`选择高光片段：${clip.title}`}
                                      onChange={() =>
                                        setSelectedIds((prev) => {
                                          const next = new Set(prev);
                                          if (next.has(clip.id)) next.delete(clip.id);
                                          else next.add(clip.id);
                                          return next;
                                        })
                                      }
                                    />
                                    <button
                                      type="button"
                                      className="st-tc-btn num"
                                      title="点击在左侧监视台试看此高光片段"
                                      onClick={() => seekTo(clip.startS)}
                                    >
                                      ▶ {mmss(clip.startS)} – {mmss(clip.endS)} ({clipDur}s)
                                    </button>
                                    <Badge tone={score >= 90 ? "success" : "info"} size="sm">
                                      {tagLabel}
                                    </Badge>

                                    <div className="st-hl-score num">
                                      <span className="st-score-bar" aria-hidden>
                                        <i style={{ width: `${Math.min(100, Math.max(12, score))}%` }} />
                                      </span>
                                      <span>{score} 分</span>
                                    </div>
                                  </div>

                                  <h3 className="st-hl-title">{clip.title}</h3>

                                  {clip.hook && (
                                    <Tooltip content="点击复制这句高光金句文案">
                                      <blockquote
                                        className="st-hl-quote"
                                        onClick={() =>
                                          copyWithToast(clip.hook, "已复制金句文案", clip.title)
                                        }
                                      >
                                        「{clip.hook}」
                                      </blockquote>
                                    </Tooltip>
                                  )}

                                  {clip.reason && (
                                    <p className="st-hl-reason">
                                      <b>为什么值得切：</b>
                                      {clip.reason}
                                    </p>
                                  )}

                                  <div className="st-hl-foot">
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      icon={<Icon icon={Copy01Icon} size={13} />}
                                      onClick={() =>
                                        copyWithToast(
                                          `${clip.title}\n${mmss(clip.startS)}–${mmss(clip.endS)}\n${clip.hook}`,
                                          "已复制切片标题与时间码",
                                        )
                                      }
                                    >
                                      复制文案
                                    </Button>
                                    <div className="acts">
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        icon={<Icon icon={PlayIcon} size={13} />}
                                        onClick={() => seekTo(clip.startS)}
                                      >
                                        试看片段
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        className="cp-pill"
                                        loading={singleCutId === clip.id}
                                        icon={<Icon icon={ScissorIcon} size={13} />}
                                        onClick={() => void cutSingleHighlight(clip)}
                                      >
                                        单独切出
                                      </Button>
                                    </div>
                                  </div>
                                </article>
                              );
                            })}
                          </div>

                          {/* 粘性底部批量切出操作条 */}
                          <div className="st-batch-bar">
                            <div className="st-batch-info num">
                              <button
                                type="button"
                                className="cp-link"
                                onClick={() =>
                                  setSelectedIds((prev) =>
                                    prev.size === sortedHighlights.length
                                      ? new Set()
                                      : new Set(sortedHighlights.map((c) => c.id)),
                                  )
                                }
                              >
                                {selectedIds.size === sortedHighlights.length
                                  ? "取消全选"
                                  : `全选 (${sortedHighlights.length})`}
                              </button>
                              <span>
                                已选 {selectedIds.size} 段 · 合计 {mmss(selectedTotalDurS)}
                              </span>
                            </div>

                            <div className="st-batch-acts">
                              <Button
                                size="sm"
                                variant="secondary"
                                className="cp-pill"
                                disabled={selectedIds.size === 0}
                                loading={exportingFcpx}
                                icon={<Icon icon={Download04Icon} size={13.5} />}
                                onClick={() => void handleExportHighlightsFcpxml()}
                              >
                                🎞 导出 FCP/达芬奇时间线 (.fcpxml)
                              </Button>

                              <Button
                                size="sm"
                                variant="primary"
                                className="cp-pill"
                                disabled={selectedIds.size === 0}
                                loading={batchCutting}
                                icon={<Icon icon={ScissorIcon} size={14} />}
                                onClick={() => void cutBatchHighlights()}
                              >
                                {batchCutting
                                  ? `正在切出 ${batchStep}…`
                                  : `批量切出选中的 ${selectedIds.size} 段放进素材库`}
                              </Button>
                            </div>
                          </div>
                        </>
                      ) : (
                        !runningHl && (
                          <div className="st-empty-card">
                            <b>还没有高光金句切片</b>
                            <p>
                              点击「一键提炼高光片段」，AI 将结合本片台词节奏与叙事转折，自动筛选出最有传播潜力的独立成片段落。若这支视频尚未提取字幕，也可以先去「双语字幕」一键本机识别。
                            </p>
                            <div className="acts">
                              <Button
                                size="sm"
                                variant="primary"
                                className="cp-pill"
                                icon={<Icon icon={SparklesIcon} size={14} />}
                                onClick={runHighlights}
                              >
                                一键提炼高光片段
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                className="cp-pill"
                                icon={<Icon icon={ClosedCaptionIcon} size={14} />}
                                onClick={() =>
                                  go("subtitles" as Page, { asset: activeAsset.id })
                                }
                              >
                                {tAny("去双语字幕精修")}
                              </Button>
                            </div>
                          </div>
                        )
                      )}
                    </>
                  )}
                </section>
              </div>
            )}
          </>
        )}
      </div>

      {/* 多角色拉片 Skill 可视化设计工坊弹窗 */}
      <SkillWorkshopModal
        open={workshopOpen}
        initialSkillId={workshopInitId}
        skills={skills}
        onOpenChange={setWorkshopOpen}
        onSkillsChanged={(nextList, preferId) => {
          setSkills(nextList);
          if (preferId) {
            setSelectedSkillId(preferId);
          }
        }}
      />

      {/* 3×4 导演分镜联系表高清海报预览弹窗 */}
      <Dialog
        className="cp st-sheet-dlg"
        open={sheetOpen}
        onOpenChange={(open) => {
          if (!open) setSheetOpen(false);
        }}
        size="lg"
        width={780}
        title="🎞 导演分镜联系表海报 (Director's Contact Sheet)"
        description="2000px HiDPI 暗房印相排版 · 含四维镜头批注与提取色板"
        closeLabel="关闭"
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              className="cp-pill"
              onClick={() => setSheetOpen(false)}
            >
              关闭
            </Button>
            <Button
              size="sm"
              variant="primary"
              className="cp-pill"
              loading={sheetSaving}
              disabled={!sheetUrl || sheetBusy}
              icon={<Icon icon={Image02Icon} size={14} />}
              onClick={() => void handleSaveContactSheet()}
            >
              保存并复制高清海报
            </Button>
          </>
        }
      >
        <div className="st-sheet-preview">
          {sheetBusy && !sheetUrl ? (
            <ShimmerText className="cp-wait">正在冲印 2000px 3×4 导演分镜联系表…</ShimmerText>
          ) : sheetUrl ? (
            <img src={sheetUrl} alt="3×4 导演分镜联系表海报预览" />
          ) : null}
        </div>
      </Dialog>
    </main>
  );
}
