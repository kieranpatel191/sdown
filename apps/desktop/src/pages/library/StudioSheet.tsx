// 宽屏 AI 智剪与拉片工作台（StudioSheet.tsx）：
// 从右侧详情「✦ 智剪拉片」（⌘⇧B）或拉片分节「⤢ 展开宽屏拉片台」打开。
// 左列（48%）：视频/音频播放器（演示模式下为高清封面 + 实时时间码徽章）、高光与镜头交互时间轴条、当前时间点前后 ±3s 一键切片栏；
// 右列（52%）：三合一分段工作台 —— ⚡ 高光金句切片 | 🎬 CFLIM 镜头拉片 | 🎙 逐字稿搜词秒跳。
import {
  Alert02Icon,
  ClosedCaptionIcon,
  Download04Icon,
  PlayIcon,
  ScissorIcon,
  Search01Icon,
  Settings02Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { TextField } from "@/components/ui/text-field";
import { Tooltip } from "@/components/ui/tooltip";
import { t } from "@/i18n";
import { errText, fileSrc, invoke, native, platform, reveal } from "@/lib/bridge";
import { etaText, home } from "@/lib/format";
import { notify } from "@/lib/notify";
import { REVEAL } from "@/lib/os";
import { onEvent, useApp } from "@/lib/store";
import type { AiStatus, AssetAnalysis, CflimReport, CflimWindow, HighlightClip } from "@/lib/types";
import { Icon, ProgressBar } from "@/parts";
import { getDialog, openDialog, subscribeDialog } from "@/shell/actions";
import { Cover } from "./Grid";
import { isAudio, isVideo, mmss, type Asset, type Cue, type NewFile } from "./model";

export type StudioTab = "highlights" | "cflim" | "transcript";

export type StudioSheetProps = {
  open: boolean;
  a: Asset;
  initialTab?: StudioTab;
  onClose: () => void;
  onOpenAsset: (id: number) => void;
};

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

function highlightFilter(text: string, q: string): ReactNode {
  const needle = q.trim();
  if (!needle) return text;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  if (parts.length <= 1) return text;
  return parts.map((part, i) =>
    part.toLowerCase() === needle.toLowerCase() ? (
      <mark key={i} className="lib-cue-mark">
        {part}
      </mark>
    ) : (
      part
    ),
  );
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

export function StudioSheet({ open, a, initialTab = "highlights", onClose, onOpenAsset }: StudioSheetProps) {
  const tasks = useApp((s) => s.tasks);
  const video = isVideo(a);
  const canStream = a.exists && (native || /^(https?:|data:|blob:)/.test(a.path));

  const [tab, setTab] = useState<StudioTab>(initialTab);
  const [currentSec, setCurrentSec] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [mediaBad, setMediaBad] = useState(false);

  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [highlights, setHighlights] = useState<HighlightClip[] | null>(null);
  const [cflim, setCflim] = useState<CflimReport | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const [hlBusy, setHlBusy] = useState(false);
  const [singleCutId, setSingleCutId] = useState<string | null>(null);
  const [batchCutting, setBatchCutting] = useState(false);
  const [batchStep, setBatchStep] = useState("");
  const [quickCutting, setQuickCutting] = useState(false);

  const [startStr, setStartStr] = useState("00:00");
  const [endStr, setEndStr] = useState(() => mmss(Math.min(120, a.durS && a.durS > 0 ? a.durS : 120)));
  const [cflimBusy, setCflimBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [cuttingWin, setCuttingWin] = useState<number | null>(null);

  const [cues, setCues] = useState<Cue[]>([]);
  const [cuesLoaded, setCuesLoaded] = useState(false);
  const [cueFilter, setCueFilter] = useState("");
  const [cuttingCueIdx, setCuttingCueIdx] = useState<number | null>(null);
  const [transcribing, setTranscribing] = useState(false);

  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) setTab(!video && initialTab === "cflim" ? "highlights" : initialTab);
  }, [open, initialTab, video]);

  const loadAnalysisAndCues = useCallback(() => {
    let live = true;
    Promise.all([
      invoke<AssetAnalysis>("ai_get_analysis", { id: a.id }).catch(() => ({ highlights: null, cflim: null })),
      invoke<AiStatus>("ai_status").catch(() => null),
      invoke<Cue[]>("library_cues", { id: a.id }).catch(() => []),
    ]).then(([ana, st, cueList]) => {
      if (!live) return;
      setHighlights(ana?.highlights ?? null);
      setCflim(ana?.cflim ?? null);
      setSelectedIds(new Set((ana?.highlights ?? []).map((c) => c.id)));
      setAiStatus(st);
      setCues(cueList ?? []);
      setCuesLoaded(true);
    });
    return () => {
      live = false;
    };
  }, [a.id]);

  useEffect(() => {
    if (!open) return;
    setCurrentSec(0);
    setPlaying(false);
    setMediaBad(false);
    setCueFilter("");
    setCuesLoaded(false);
    setStartStr("00:00");
    setEndStr(mmss(Math.min(120, a.durS && a.durS > 0 ? a.durS : 120)));
    return loadAnalysisAndCues();
  }, [open, a.id, a.durS, loadAnalysisAndCues]);

  useEffect(() => {
    if (!open) return;
    const refreshAi = () => {
      invoke<AiStatus>("ai_status")
        .then(setAiStatus)
        .catch(() => setAiStatus(null));
    };
    const refreshCues = () => {
      invoke<Cue[]>("library_cues", { id: a.id })
        .then((L) => setCues(L ?? []))
        .catch(() => undefined);
    };
    const offSettings = onEvent("settings", refreshAi);
    const offLib = onEvent("library", refreshCues);
    const offDlg = subscribeDialog(() => {
      if (getDialog() === null) refreshAi();
    });
    return () => {
      offSettings();
      offLib();
      offDlg();
    };
  }, [open, a.id]);

  const totalDur = useMemo(() => {
    if (a.durS && a.durS > 0) return a.durS;
    const maxHl = Math.max(0, ...(highlights ?? []).map((h) => h.endS));
    const maxCf = cflim?.rangeEndS ?? 0;
    const maxCue = Math.max(0, ...cues.map((c) => c.end));
    return Math.max(60, maxHl, maxCf, maxCue);
  }, [a.durS, highlights, cflim, cues]);

  const mediaSrc = useStudioMediaSrc(a.path, open && playing && canStream);

  const applyPending = (el: HTMLMediaElement | null) => {
    if (!el || pendingSeek.current == null) return;
    if (el.readyState >= HTMLMediaElement.HAVE_METADATA) {
      const target = Math.max(0, pendingSeek.current);
      pendingSeek.current = null;
      try {
        el.currentTime = target;
      } catch {
        // ignore transient seek error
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
      applyPending(mediaRef.current);
    },
    [totalDur, canStream, mediaBad, playing],
  );

  const scrubTimeline = (e: ReactMouseEvent<HTMLDivElement>) => {
    const el = railRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(pct * totalDur);
  };

  const hlTask = useMemo(
    () =>
      Object.values(tasks)
        .filter((tk) => tk.kind === "ai_highlights" && tk.assetId === a.id && tk.st === "run")
        .sort((x, y) => y.id - x.id)[0],
    [tasks, a.id],
  );
  const cflimTask = useMemo(
    () =>
      Object.values(tasks)
        .filter((tk) => tk.kind === "ai_cflim" && tk.assetId === a.id && tk.st === "run")
        .sort((x, y) => y.id - x.id)[0],
    [tasks, a.id],
  );
  const subTask = useMemo(
    () =>
      Object.values(tasks)
        .filter((tk) => tk.kind === "subtitle" && tk.assetId === a.id && tk.st === "run")
        .sort((x, y) => y.id - x.id)[0],
    [tasks, a.id],
  );

  const runningHl = hlBusy || Boolean(hlTask);
  const runningCflim = cflimBusy || Boolean(cflimTask);
  const runningSub = transcribing || Boolean(subTask);
  const ready = isAiConfigured(aiStatus);

  const quickStart = Math.max(0, Math.round((currentSec - 3) * 10) / 10);
  const quickEnd = Math.min(totalDur, Math.max(quickStart + 1, Math.round((currentSec + 3) * 10) / 10));

  const cutRange = async (start: number, end: number, toastTitle: string): Promise<number | null> => {
    const safeEnd = a.durS && a.durS > 0 ? Math.min(a.durS, Math.max(start + 0.5, end)) : Math.max(start + 0.5, end);
    const safeStart = Math.max(0, Math.min(start, safeEnd - 0.3));
    const res = await invoke<NewFile>("task_trim", {
      id: a.id,
      opts: { start: safeStart, end: safeEnd, precise: false, mute: false, replace_audio: null },
    });
    if (res?.assetId) {
      notify(toastTitle, `${mmss(safeStart)} – ${mmss(safeEnd)} · 已加入素材库`, {
        label: t("查看"),
        run: () => {
          onClose();
          onOpenAsset(res.assetId);
        },
      });
      return res.assetId;
    }
    return null;
  };

  const handleQuickCut = async () => {
    if (quickCutting) return;
    setQuickCutting(true);
    try {
      await cutRange(quickStart, quickEnd, "已切出 ±3s 片段");
    } catch (e) {
      notify("切出片段失败", errText(e));
    } finally {
      setQuickCutting(false);
    }
  };

  const runHighlights = async () => {
    if (runningHl) return;
    if (!ready && native) {
      openDialog("settings", "ai");
      return;
    }
    setHlBusy(true);
    try {
      const list = await invoke<HighlightClip[]>("ai_analyze_highlights", { id: a.id });
      setHighlights(list);
      setSelectedIds(new Set(list.map((c) => c.id)));
      window.dispatchEvent(new CustomEvent("sdown-ai-analysis", { detail: { assetId: a.id } }));
      if (!list.length) notify("未提取到明显高光片段", "可以先为视频生成字幕后再试");
    } catch (e) {
      notify("高光切片分析未完成", errText(e));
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
    if (!highlights?.length || selectedIds.size === 0 || batchCutting) return;
    const picked = highlights.filter((c) => selectedIds.has(c.id));
    if (!picked.length) return;
    setBatchCutting(true);
    let okCount = 0;
    let lastId: number | null = null;
    try {
      for (let i = 0; i < picked.length; i++) {
        const c = picked[i];
        setBatchStep(`${i + 1}/${picked.length}`);
        const end = a.durS && a.durS > 0 ? Math.min(a.durS, c.endS) : c.endS;
        const start = Math.max(0, Math.min(c.startS, end - 0.3));
        const res = await invoke<NewFile>("task_trim", {
          id: a.id,
          opts: { start, end, precise: false, mute: false, replace_audio: null },
        });
        if (res?.assetId) {
          okCount++;
          lastId = res.assetId;
        }
      }
      if (okCount > 0) {
        notify(
          `已切出 ${okCount} 段高光切片`,
          "全部加入素材库，原素材保持不变",
          lastId != null
            ? {
                label: t("查看"),
                run: () => {
                  onClose();
                  onOpenAsset(lastId!);
                },
              }
            : undefined,
        );
      }
    } catch (e) {
      notify("批量切出未全部完成", errText(e));
    } finally {
      setBatchCutting(false);
      setBatchStep("");
    }
  };

  const startSec = parseTimeInput(startStr);
  const endSec = parseTimeInput(endStr);
  const badRange =
    (startSec != null && isNaN(startSec)) ||
    (endSec != null && isNaN(endSec)) ||
    (startSec != null && endSec != null && endSec <= startSec);

  const runCflim = async () => {
    if (runningCflim || badRange) return;
    if (!ready && native) {
      openDialog("settings", "ai");
      return;
    }
    setCflimBusy(true);
    try {
      const rep = await invoke<CflimReport>("ai_analyze_cflim", {
        id: a.id,
        startS: startSec ?? null,
        endS: endSec ?? null,
      });
      setCflim(rep);
      window.dispatchEvent(new CustomEvent("sdown-ai-analysis", { detail: { assetId: a.id } }));
      notify("CFLIM 专业拉片已完成", `共拆解 ${rep.windows.length} 个镜头时间窗`);
    } catch (e) {
      notify("CFLIM 拉片未完成", errText(e));
    } finally {
      setCflimBusy(false);
    }
  };

  const exportMarkdown = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const res = await invoke<{ path: string }>("ai_export_cflim_md", { id: a.id });
      notify("拉片笔记已导出 (.md)", home(res.path), {
        label: t(REVEAL),
        run: () => reveal(res.path).catch(() => undefined),
      });
    } catch (e) {
      notify("导出拉片笔记失败", errText(e));
    } finally {
      setExporting(false);
    }
  };

  const cutCflimWin = async (w: CflimWindow, idx: number) => {
    if (cuttingWin != null) return;
    setCuttingWin(idx);
    try {
      await cutRange(w.window.startS, w.window.endS, "镜头窗口已切出入库");
    } catch (e) {
      notify("切出镜头窗口失败", errText(e));
    } finally {
      setCuttingWin(null);
    }
  };

  const runWhisperNow = async () => {
    if (runningSub) return;
    setTranscribing(true);
    try {
      await invoke("task_subtitle", {
        id: a.id,
        opts: { source: "whisper", language: null, format: "srt", translate_to: null, bilingual: false },
        burn: false,
      });
      const fresh = await invoke<Cue[]>("library_cues", { id: a.id }).catch(() => []);
      setCues(fresh ?? []);
      notify("本机语音转文字已完成", `共识别 ${fresh.length} 句台词，现在可直接搜词秒跳与切片`);
    } catch (e) {
      notify("语音识别未完成", errText(e));
    } finally {
      setTranscribing(false);
    }
  };

  const cutCueLine = async (cue: Cue, idx: number) => {
    if (cuttingCueIdx != null) return;
    setCuttingCueIdx(idx);
    try {
      await cutRange(Math.max(0, cue.start - 3), cue.end + 3, "已切出 ±3s 金句片段");
    } catch (e) {
      notify("切出片段失败", errText(e));
    } finally {
      setCuttingCueIdx(null);
    }
  };

  const filteredCues = useMemo(() => {
    const q = cueFilter.trim().toLowerCase();
    if (!q) return cues;
    return cues.filter((c) => c.text.toLowerCase().includes(q));
  }, [cues, cueFilter]);

  const playheadPct = totalDur > 0 ? Math.max(0, Math.min(100, (currentSec / totalDur) * 100)) : 0;

  return (
    <Dialog
      className="cp lib-studio-dlg"
      open={open}
      onOpenChange={(o) => !o && onClose()}
      width="min(94vw, 1080px)"
      closeLabel={t("关闭")}
      title={
        <span className="lib-studio-ttl">
          <span>AI 智剪与拉片工作台</span>
          <Badge size="sm">{a.fmt || "MEDIA"}</Badge>
          {a.res && a.res !== "—" && <span className="meta num">{a.res}</span>}
          {a.dur && <span className="meta num">{a.dur}</span>}
        </span>
      }
      description={a.title}
    >
      <div className="lib-studio-grid">
        {/* 左列（48%）：视频画面 + 高光与镜头时间轴 + 当前点 ±3s 快切 */}
        <div className="lib-studio-left">
          <div className="lib-studio-stage" data-kind={a.type}>
            {playing && canStream && video && !mediaBad ? (
              <video
                ref={(el) => {
                  mediaRef.current = el;
                  applyPending(el);
                }}
                src={mediaSrc || undefined}
                controls
                autoPlay
                playsInline
                onLoadedMetadata={(e) => applyPending(e.currentTarget)}
                onTimeUpdate={(e) => setCurrentSec(e.currentTarget.currentTime)}
                onError={() => setMediaBad(true)}
              />
            ) : (
              <Cover a={a} bars={56} />
            )}
            {playing && canStream && isAudio(a) && !mediaBad && (
              <audio
                ref={(el) => {
                  mediaRef.current = el;
                  applyPending(el);
                }}
                className="lib-audio"
                src={mediaSrc || undefined}
                controls
                autoPlay
                onLoadedMetadata={(e) => applyPending(e.currentTarget)}
                onTimeUpdate={(e) => setCurrentSec(e.currentTarget.currentTime)}
                onError={() => setMediaBad(true)}
              />
            )}
            {(!playing || !canStream || mediaBad) && (
              <>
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
                <span className="lib-studio-tc num">
                  ▶ {mmss(currentSec)} / {mmss(totalDur)}
                </span>
              </>
            )}
          </div>

          {/* 交互式高光与镜头时间轴条 */}
          <div className="lib-studio-tl-card">
            <div className="lib-studio-tl-head">
              <span className="lbl">高光与镜头时间轴</span>
              <div className="legend num">
                <span className="dot-hl">高光 {highlights?.length ?? 0}</span>
                {video && <span className="dot-cf">镜头窗 {cflim?.windows.length ?? 0}</span>}
                <span className="cur">{mmss(currentSec)}</span>
              </div>
            </div>
            <div
              ref={railRef}
              className="lib-studio-rail"
              role="slider"
              aria-label="点击时间轴定位播放位置"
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
              <div className="rail-bg" />
              <div className="rail-fill" style={{ clipPath: `inset(0 ${100 - playheadPct}% 0 0)` }} />
              {(highlights ?? []).map((clip) => {
                const left = Math.max(0, Math.min(99, (clip.startS / totalDur) * 100));
                const width = Math.max(1.8, Math.min(100 - left, ((clip.endS - clip.startS) / totalDur) * 100));
                return (
                  <Tooltip key={clip.id} content={`⚡ ${mmss(clip.startS)}–${mmss(clip.endS)} · ${clip.title}`}>
                    <button
                      type="button"
                      className="rail-seg hl"
                      style={{ left: `${left}%`, width: `${width}%` }}
                      aria-label={`跳至高光：${clip.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setTab("highlights");
                        seekTo(clip.startS);
                      }}
                    />
                  </Tooltip>
                );
              })}
              {(cflim?.windows ?? []).map((w, idx) => {
                const left = Math.max(0, Math.min(99, (w.window.startS / totalDur) * 100));
                const width = Math.max(1.6, Math.min(100 - left, ((w.window.endS - w.window.startS) / totalDur) * 100));
                return (
                  <Tooltip key={idx} content={`🎬 镜头窗 #${idx + 1} · ${mmss(w.window.startS)}–${mmss(w.window.endS)}`}>
                    <button
                      type="button"
                      className="rail-seg cf"
                      style={{ left: `${left}%`, width: `${width}%` }}
                      aria-label={`跳至镜头窗 #${idx + 1}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setTab("cflim");
                        seekTo(w.window.startS);
                      }}
                    />
                  </Tooltip>
                );
              })}
              <span className="rail-head" style={{ left: `${playheadPct}%` }} />
            </div>
            <div className="lib-studio-tl-ticks num">
              <span>00:00</span>
              <span>{mmss(totalDur / 2)}</span>
              <span>{mmss(totalDur)}</span>
            </div>
          </div>

          {/* 当前时间点 ±3s 一键快切栏 */}
          <div className="lib-studio-quickcut">
            <div className="info">
              <b>单点快切</b>
              <span className="num">
                当前 {mmss(currentSec)} · 区间 {mmss(quickStart)} – {mmss(quickEnd)}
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
              以当前时间点前后 ±3s 切出片段
            </Button>
          </div>
        </div>

        {/* 右列（52%）：三合一工作台 */}
        <div className="lib-studio-right">
          <SegmentedControl<StudioTab>
            size="sm"
            fullWidth
            aria-label="智剪与拉片工作台分栏"
            value={tab}
            onChange={setTab}
            options={[
              { value: "highlights", label: "⚡ 高光金句切片" },
              { value: "cflim", label: "🎬 CFLIM 镜头拉片", disabled: !video },
              { value: "transcript", label: "🎙 逐字稿搜词秒跳" },
            ]}
          />

          {tab === "highlights" && (
            <div className="lib-studio-pane">
              <div className="lib-studio-pane-top">
                <span className="sub">
                  {highlights?.length
                    ? `AI 已提炼 ${highlights.length} 段高传播力钩子片段，可试看或勾选入库`
                    : "自动识别视频里的金句钩子、情绪峰值与核心论点"}
                </span>
                <div className="acts">
                  {!ready && native && (
                    <Button size="sm" variant="ghost" icon={<Icon icon={Settings02Icon} size={13.5} />} onClick={() => openDialog("settings", "ai")}>
                      配置 AI
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant={highlights?.length ? "secondary" : "primary"}
                    className="cp-pill"
                    loading={runningHl}
                    icon={<Icon icon={SparklesIcon} size={13.5} />}
                    onClick={runHighlights}
                  >
                    {runningHl ? "正在提取…" : highlights?.length ? "重新提取" : "AI 提取高光片段"}
                  </Button>
                </div>
              </div>

              {runningHl && (
                <div className="lib-bd-prog">
                  <div className="top">
                    <span>{hlTask?.note || hlTask?.title || "正在分析字幕与语义高光…"}</span>
                    <span className="num">{etaText(hlTask?.eta) || `${Math.round(hlTask?.pct ?? 0)}%`}</span>
                  </div>
                  <ProgressBar p={(hlTask?.pct ?? 0) / 100} indeterminate={!hlTask || hlTask.pct <= 0} tick={400} label="高光分析进度" />
                </div>
              )}

              <div className="lib-studio-scroll">
                {highlights && highlights.length > 0 ? (
                  <div className="lib-studio-cards">
                    {highlights.map((clip) => {
                      const checked = selectedIds.has(clip.id);
                      const score = Math.round(clip.score <= 1 ? clip.score * 100 : clip.score);
                      const active = currentSec >= clip.startS && currentSec <= clip.endS;
                      return (
                        <div key={clip.id} className="lib-studio-hlcard" data-checked={checked || undefined} data-active={active || undefined}>
                          <div className="head">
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
                              className="lib-tc-pill num"
                              onClick={() => seekTo(clip.startS)}
                            >
                              ▶ {mmss(clip.startS)} – {mmss(clip.endS)}
                            </button>
                            <Badge tone={score >= 90 ? "success" : "info"} size="sm" className="score">
                              {score} 分
                            </Badge>
                          </div>
                          <div className="ttl">{clip.title}</div>
                          {clip.hook && <div className="hook">「{clip.hook}」</div>}
                          {clip.reason && <div className="reason">{clip.reason}</div>}
                          <div className="foot">
                            <Button size="sm" variant="ghost" icon={<Icon icon={PlayIcon} size={12.5} />} onClick={() => seekTo(clip.startS)}>
                              试看
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              className="cp-pill"
                              loading={singleCutId === clip.id}
                              icon={<Icon icon={ScissorIcon} size={12.5} />}
                              onClick={() => cutSingleHighlight(clip)}
                            >
                              单独切出
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  !runningHl && (
                    <div className="lib-studio-empty">
                      <b>还没有高光切片结果</b>
                      <span>点击右上角「AI 提取高光片段」，自动找出最适合单独成片的金句与高能段落。</span>
                    </div>
                  )
                )}
              </div>

              {highlights && highlights.length > 0 && (
                <div className="lib-studio-sticky">
                  <button
                    type="button"
                    className="cp-link"
                    onClick={() =>
                      setSelectedIds((prev) =>
                        prev.size === highlights.length ? new Set() : new Set(highlights.map((c) => c.id)),
                      )
                    }
                  >
                    {selectedIds.size === highlights.length ? "取消全选" : `全选 (${highlights.length})`}
                  </button>
                  <Button
                    size="sm"
                    variant="primary"
                    className="cp-pill"
                    disabled={selectedIds.size === 0}
                    loading={batchCutting}
                    icon={<Icon icon={ScissorIcon} size={14} />}
                    onClick={cutBatchHighlights}
                  >
                    {batchCutting ? `正在切出 ${batchStep}` : `批量切出选中的 ${selectedIds.size} 段入库`}
                  </Button>
                </div>
              )}
            </div>
          )}

          {tab === "cflim" && (
            <div className="lib-studio-pane">
              {aiStatus && !aiStatus.vision && native && (
                <div className="cp-note lib-bd-banner" data-tone="warn">
                  <Icon icon={Alert02Icon} size={15} />
                  <div className="grow">CFLIM 镜头拉片需要支持视觉看图的模型（如千问 VL / Gemini / 本地 Qwen2.5-VL）</div>
                  <Button size="sm" variant="secondary" className="cp-pill" onClick={() => openDialog("settings", "ai")}>
                    切换模型
                  </Button>
                </div>
              )}

              <div className="lib-studio-cflim-bar">
                <div className="range">
                  <TextField
                    size="sm"
                    label="起始"
                    placeholder="00:00"
                    value={startStr}
                    inputClassName="mono num"
                    disabled={runningCflim}
                    onChange={(e) => setStartStr(e.target.value)}
                  />
                  <TextField
                    size="sm"
                    label="结束"
                    placeholder="02:00"
                    value={endStr}
                    error={badRange ? "需晚于起始" : undefined}
                    inputClassName="mono num"
                    disabled={runningCflim}
                    onChange={(e) => setEndStr(e.target.value)}
                  />
                </div>
                <div className="acts">
                  {cflim && (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="cp-pill"
                      loading={exporting}
                      icon={<Icon icon={Download04Icon} size={13.5} />}
                      onClick={exportMarkdown}
                    >
                      导出 Markdown 拉片笔记
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="primary"
                    className="cp-pill"
                    loading={runningCflim}
                    disabled={badRange || Boolean(native && aiStatus && !aiStatus.vision)}
                    icon={<Icon icon={SparklesIcon} size={13.5} />}
                    onClick={runCflim}
                  >
                    {runningCflim ? "正在分析…" : cflim ? "重新分析" : "开始分析"}
                  </Button>
                </div>
              </div>

              {runningCflim && (
                <div className="lib-bd-prog">
                  <div className="top">
                    <span>{cflimTask?.note || cflimTask?.title || "正在抽帧读取画面并生成四维拉片证据…"}</span>
                    <span className="num">{etaText(cflimTask?.eta) || `${Math.round(cflimTask?.pct ?? 0)}%`}</span>
                  </div>
                  <ProgressBar p={(cflimTask?.pct ?? 0) / 100} indeterminate={!cflimTask || cflimTask.pct <= 0} tick={500} label="CFLIM 拉片进度" />
                </div>
              )}

              <div className="lib-studio-scroll">
                {cflim && cflim.windows.length > 0 ? (
                  <div className="lib-studio-cards">
                    {cflim.windows.map((w, idx) => (
                      <div key={`${w.window.startS}-${w.window.endS}-${idx}`} className="lib-studio-cfcard">
                        <div className="head">
                          <button type="button" className="lib-tc-pill num" onClick={() => seekTo(w.window.startS)}>
                            ▶ {mmss(w.window.startS)} – {mmss(w.window.endS)}
                          </button>
                          <span className="win-no">镜头窗 #{idx + 1}</span>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="cut-btn"
                            loading={cuttingWin === idx}
                            icon={<Icon icon={ScissorIcon} size={12.5} />}
                            onClick={() => cutCflimWin(w, idx)}
                          >
                            切出此窗
                          </Button>
                        </div>

                        <div className="dims">
                          {w.observations.length > 0 && (
                            <div className="dim-row">
                              <span className="dim-tag">画面与花字事实</span>
                              <ul>
                                {w.observations.map((line, i) => {
                                  const parsed = parseObservation(line);
                                  return (
                                    <li key={i}>
                                      {parsed.sec != null && (
                                        <button type="button" className="lib-ts-chip num" onClick={() => seekTo(parsed.sec!)}>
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

                          {w.cameraAndEditing.length > 0 && (
                            <div className="dim-row">
                              <span className="dim-tag">景别与运镜剪辑</span>
                              <ul>
                                {w.cameraAndEditing.map((line, i) => (
                                  <li key={i}>{line}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {w.characterEvidence.length > 0 && (
                            <div className="dim-row">
                              <span className="dim-tag">人物调度与表演</span>
                              <ul>
                                {w.characterEvidence.map((line, i) => (
                                  <li key={i}>{line}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {w.narrativeHypotheses.length > 0 && (
                            <div className="dim-row">
                              <span className="dim-tag">叙事意图正反证</span>
                              <div className="hyps">
                                {w.narrativeHypotheses.map((h, k) => {
                                  const conf = Math.round(h.confidence <= 1 ? h.confidence * 100 : h.confidence);
                                  return (
                                    <div key={k} className="hyp-box">
                                      <div className="hyp-head">
                                        <b>{h.claim}</b>
                                        <Badge tone={conf >= 75 ? "success" : conf >= 50 ? "info" : "warning"} size="sm">
                                          置信 {conf}%
                                        </Badge>
                                      </div>
                                      {h.support.length > 0 && (
                                        <p className="ev">
                                          <i data-k="ok">正证</i>
                                          {h.support.join("；")}
                                        </p>
                                      )}
                                      {h.counterevidence.length > 0 && (
                                        <p className="ev">
                                          <i data-k="warn">反证</i>
                                          {h.counterevidence.join("；")}
                                        </p>
                                      )}
                                      {h.alternative?.trim() && (
                                        <p className="ev">
                                          <i data-k="alt">替代解释</i>
                                          {h.alternative}
                                        </p>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  !runningCflim && (
                    <div className="lib-studio-empty">
                      <b>尚未生成 CFLIM 镜头拉片</b>
                      <span>设定起始与结束时间（默认前 2 分钟），点击「开始分析」拆解画面事实、景别运镜、人物表演与叙事正反证。</span>
                    </div>
                  )
                )}
              </div>
            </div>
          )}

          {tab === "transcript" && (
            <div className="lib-studio-pane">
              {cues.length > 0 && (
                <div className="lib-studio-cue-top">
                  <TextField
                    size="sm"
                    type="search"
                    aria-label="搜这支素材里的台词"
                    placeholder="筛选逐字稿关键词，点击任意行秒跳播放…"
                    prefix={<Icon icon={Search01Icon} size={14} />}
                    clearable
                    value={cueFilter}
                    onChange={(e) => setCueFilter(e.target.value)}
                  />
                  <span className="cnt num">
                    {cueFilter.trim() ? `${filteredCues.length} / ${cues.length} 句` : `共 ${cues.length} 句`}
                  </span>
                </div>
              )}

              {runningSub && (
                <div className="lib-bd-prog">
                  <div className="top">
                    <span>{subTask?.note || subTask?.title || "正在本机提取音频并识别台词…"}</span>
                    <span className="num">{etaText(subTask?.eta) || `${Math.round(subTask?.pct ?? 0)}%`}</span>
                  </div>
                  <ProgressBar p={(subTask?.pct ?? 0) / 100} indeterminate={!subTask || subTask.pct <= 0} tick={400} label="本机语音转文字进度" />
                </div>
              )}

              <div className="lib-studio-scroll">
                {!cuesLoaded ? (
                  <div className="lib-studio-empty">
                    <span>正在读取逐字稿…</span>
                  </div>
                ) : cues.length === 0 ? (
                  <div className="lib-studio-empty">
                    <b>这支素材还没有逐字稿</b>
                    <span>直接在这台电脑上离线把语音转成带时间轴的文字，不上传原文件，识别后即可全局搜词与一键切金句。</span>
                    <div className="acts">
                      <Button
                        size="sm"
                        variant="primary"
                        className="cp-pill"
                        loading={runningSub}
                        icon={<Icon icon={ClosedCaptionIcon} size={14} />}
                        onClick={runWhisperNow}
                      >
                        {runningSub ? "正在识别台词…" : "立即本机语音转文字"}
                      </Button>
                    </div>
                  </div>
                ) : filteredCues.length === 0 ? (
                  <div className="lib-studio-empty">
                    <b>没有包含「{cueFilter.trim()}」的台词</b>
                    <span>换个词试试，或清空筛选查看全部 {cues.length} 句逐字稿。</span>
                  </div>
                ) : (
                  <div className="lib-studio-cuelist" role="list">
                    {filteredCues.map((c, idx) => {
                      const active = currentSec >= c.start && currentSec <= Math.max(c.end, c.start + 1);
                      return (
                        <div
                          key={`${c.start}-${idx}`}
                          className="lib-studio-cuerow"
                          data-active={active || undefined}
                          role="listitem"
                          onClick={() => seekTo(c.start)}
                        >
                          <button
                            type="button"
                            className="lib-tc-pill num"
                            onClick={(e) => {
                              e.stopPropagation();
                              seekTo(c.start);
                            }}
                          >
                            ▶ {mmss(c.start)}
                          </button>
                          <span className="txt">{highlightFilter(c.text, cueFilter)}</span>
                          <Button
                            size="sm"
                            variant="secondary"
                            className="cp-pill cue-cut"
                            loading={cuttingCueIdx === idx}
                            icon={<Icon icon={ScissorIcon} size={12} />}
                            onClick={(e) => {
                              e.stopPropagation();
                              void cutCueLine(c, idx);
                            }}
                          >
                            ±3s 切片
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
