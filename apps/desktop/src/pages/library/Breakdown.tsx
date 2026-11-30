// 处理 · 拉片（Breakdown.tsx）：
// 1) ⚡ 高光切片（ai_analyze_highlights）：AI 自动提炼金句/高能钩子片段，支持点击时间码跳播、多选与一键批量切入素材库
// 2) 🎬 CFLIM 专业拉片（ai_analyze_cflim）：多模态分窗看片（画面花字事实 / 景别运镜剪辑 / 人物表演 / 叙事正反证），支持导出 .md 报告
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowExpand01Icon,
  Download04Icon,
  ScissorIcon,
  Settings02Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { TextField } from "@/components/ui/text-field";
import { t } from "@/i18n";
import { errText, invoke, reveal } from "@/lib/bridge";
import { etaText, home } from "@/lib/format";
import { notify } from "@/lib/notify";
import { REVEAL } from "@/lib/os";
import { go } from "@/lib/route";
import { onEvent, useApp } from "@/lib/store";
import type { AiStatus, AssetAnalysis, CflimReport, CflimWindow, HighlightClip } from "@/lib/types";
import { Collapse, Icon, ProgressBar } from "@/parts";
import { getDialog, openDialog, subscribeDialog } from "@/shell/actions";
import { isVideo, mmss, type Asset, type NewFile } from "./model";

type BreakdownMode = "highlights" | "cflim";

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

export function Breakdown({
  a,
  onSeek,
  onOpenAsset,
  onOpenStudio,
}: {
  a: Asset;
  onSeek: (sec: number) => void;
  onOpenAsset: (id: number) => void;
  onOpenStudio?: (tab: BreakdownMode) => void;
}) {
  const tasks = useApp((s) => s.tasks);
  const video = isVideo(a);

  const [mode, setMode] = useState<BreakdownMode>("highlights");
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [loadingInit, setLoadingInit] = useState(true);
  const [highlights, setHighlights] = useState<HighlightClip[] | null>(null);
  const [cflim, setCflim] = useState<CflimReport | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const [hlBusy, setHlBusy] = useState(false);
  const [batchCutting, setBatchCutting] = useState(false);
  const [batchStep, setBatchStep] = useState("");

  const defaultEnd = mmss(Math.min(120, a.durS && a.durS > 0 ? a.durS : 120));
  const [startStr, setStartStr] = useState("00:00");
  const [endStr, setEndStr] = useState(defaultEnd);
  const [cflimBusy, setCflimBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [cuttingWin, setCuttingWin] = useState<number | null>(null);

  const refreshAiStatus = () =>
    invoke<AiStatus>("ai_status")
      .then(setAiStatus)
      .catch(() => setAiStatus(null));

  useEffect(() => {
    let live = true;
    setLoadingInit(true);
    setStartStr("00:00");
    setEndStr(mmss(Math.min(120, a.durS && a.durS > 0 ? a.durS : 120)));
    if (!video) setMode("highlights");

    Promise.all([
      invoke<AssetAnalysis>("ai_get_analysis", { id: a.id }).catch(() => ({ highlights: null, cflim: null })),
      invoke<AiStatus>("ai_status").catch(() => null),
    ]).then(([ana, st]) => {
      if (!live) return;
      setHighlights(ana?.highlights ?? null);
      setCflim(ana?.cflim ?? null);
      setSelectedIds(new Set((ana?.highlights ?? []).map((c) => c.id)));
      setAiStatus(st);
      setLoadingInit(false);
    });
    return () => {
      live = false;
    };
  }, [a.id, a.durS, video]);

  // 用户在设置弹窗里填好 AI 关掉弹窗后，自动刷新状态
  useEffect(() => {
    const offSettings = onEvent("settings", () => void refreshAiStatus());
    const offDlg = subscribeDialog(() => {
      if (getDialog() === null) void refreshAiStatus();
    });
    return () => {
      offSettings();
      offDlg();
    };
  }, []);

  useEffect(() => {
    const onAna = (e: Event) => {
      const aid = (e as CustomEvent<{ assetId?: number }>).detail?.assetId;
      if (aid != null && aid !== a.id) return;
      invoke<AssetAnalysis>("ai_get_analysis", { id: a.id })
        .then((ana) => {
          setHighlights(ana?.highlights ?? null);
          setCflim(ana?.cflim ?? null);
          if (ana?.highlights) setSelectedIds(new Set(ana.highlights.map((c) => c.id)));
        })
        .catch(() => undefined);
    };
    window.addEventListener("sdown-ai-analysis", onAna);
    return () => window.removeEventListener("sdown-ai-analysis", onAna);
  }, [a.id]);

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

  const runningHl = hlBusy || Boolean(hlTask);
  const runningCflim = cflimBusy || Boolean(cflimTask);
  const ready = isAiConfigured(aiStatus);
  const hasCached = Boolean((highlights && highlights.length > 0) || cflim);

  const jumpToStudio = () => {
    if (onOpenStudio) onOpenStudio(mode);
    else go("studio", { asset: a.id, tab: mode });
  };

  if (!loadingInit && !ready && !hasCached) {
    return (
      <div className="lib-tool">
        <div className="lib-bd-expand-row">
          <span className="hint">宽屏多轨时间轴、关键帧与分镜色板对照</span>
          <Button
            size="sm"
            variant="secondary"
            className="cp-pill lib-bd-expand"
            icon={<Icon icon={ArrowExpand01Icon} size={13} />}
            onClick={() => go("studio", { asset: a.id, tab: mode })}
          >
            ⤢ 在 AI 拉片工作台打开
          </Button>
        </div>
        <div className="lib-setup lib-ai-guide">
          <b>开启 AI 高光切片与专业拉片</b>
          <span>配置 AI 模型后，可一键提取长视频高光切片，或运行 CFLIM 镜头级专业拉片</span>
          <div className="acts">
            <Button
              size="sm"
              variant="primary"
              className="cp-pill"
              icon={<Icon icon={SparklesIcon} size={14} />}
              onClick={() => openDialog("settings", "ai")}
            >
              前往一键配置 AI
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const runHighlights = async () => {
    if (runningHl) return;
    if (!ready) {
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

  const toggleClip = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const cutSelectedClips = async () => {
    if (!highlights?.length || selectedIds.size === 0 || batchCutting) return;
    const picked = highlights.filter((c) => selectedIds.has(c.id));
    if (!picked.length) return;
    setBatchCutting(true);
    let okCount = 0;
    let lastAssetId: number | null = null;
    try {
      for (let i = 0; i < picked.length; i++) {
        const c = picked[i];
        setBatchStep(`${i + 1}/${picked.length}`);
        const end = a.durS && a.durS > 0 ? Math.min(a.durS, c.endS) : c.endS;
        const start = Math.max(0, Math.min(c.startS, end - 0.2));
        const res = await invoke<NewFile>("task_trim", {
          id: a.id,
          opts: { start, end, mute: false, precise: false, replace_audio: null },
        });
        if (res?.assetId) {
          okCount++;
          lastAssetId = res.assetId;
        }
      }
      if (okCount > 0) {
        notify(
          `已切出 ${okCount} 个高光片段`,
          "全部加入素材库，原视频保持不变",
          lastAssetId != null ? { label: t("查看"), run: () => onOpenAsset(lastAssetId!) } : undefined,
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
    if (!ready) {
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
      notify("拉片报告已导出 (.md)", home(res.path), {
        label: t(REVEAL),
        run: () => reveal(res.path).catch(() => undefined),
      });
    } catch (e) {
      notify("导出报告失败", errText(e));
    } finally {
      setExporting(false);
    }
  };

  const cutWindow = async (w: CflimWindow, idx: number) => {
    if (cuttingWin != null) return;
    setCuttingWin(idx);
    try {
      const end = a.durS && a.durS > 0 ? Math.min(a.durS, w.window.endS) : w.window.endS;
      const start = Math.max(0, Math.min(w.window.startS, end - 0.2));
      const res = await invoke<NewFile>("task_trim", {
        id: a.id,
        opts: { start, end, mute: false, precise: false, replace_audio: null },
      });
      notify(
        "镜头窗口已切出并加入素材库",
        `${mmss(start)} – ${mmss(end)}`,
        res?.assetId ? { label: t("查看"), run: () => onOpenAsset(res.assetId) } : undefined,
      );
    } catch (e) {
      notify("切出镜头窗口失败", errText(e));
    } finally {
      setCuttingWin(null);
    }
  };

  return (
    <div className="lib-tool lib-bd">
      <div className="lib-bd-expand-row">
        <span className="hint">宽屏多轨时间轴、关键帧与分镜色板对照</span>
        <Button
          size="sm"
          variant="secondary"
          className="cp-pill lib-bd-expand"
          icon={<Icon icon={ArrowExpand01Icon} size={13} />}
          onClick={jumpToStudio}
        >
          ⤢ 在 AI 拉片工作台打开
        </Button>
      </div>
      {!ready && (
        <div className="cp-note lib-bd-banner" data-tone="warn">
          <Icon icon={Settings02Icon} size={15} />
          <div className="grow">尚未配置可用 AI 模型，当前仅展示历史缓存结果</div>
          <Button variant="secondary" size="sm" className="cp-pill" onClick={() => openDialog("settings", "ai")}>
            配置 AI
          </Button>
        </div>
      )}

      <SegmentedControl<BreakdownMode>
        size="sm"
        fullWidth
        aria-label="AI 分析模式"
        value={mode}
        onChange={setMode}
        options={[
          { value: "highlights", label: "⚡ 高光切片" },
          { value: "cflim", label: "🎬 CFLIM 专业拉片", disabled: !video },
        ]}
      />

      {mode === "highlights" ? (
        <div className="lib-bd-sec">
          <div className="lib-bd-bar">
            <span className="hint">
              {highlights?.length ? `共提炼 ${highlights.length} 段高光切片` : "自动识别金句钩子、情绪峰值与核心论点"}
            </span>
            <Button
              size="sm"
              variant="primary"
              className="cp-pill"
              loading={runningHl}
              icon={<Icon icon={SparklesIcon} size={14} />}
              onClick={runHighlights}
            >
              {runningHl ? "正在提取…" : highlights?.length ? "重新提取" : "AI 提取高光片段"}
            </Button>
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

          {highlights && highlights.length > 0 && (
            <>
              <div className="lib-hl-list">
                {highlights.map((clip) => {
                  const checked = selectedIds.has(clip.id);
                  const score = Math.round(clip.score <= 1 ? clip.score * 100 : clip.score);
                  return (
                    <div key={clip.id} className="lib-hl-card" data-checked={checked || undefined}>
                      <div className="lib-hl-head">
                        <Checkbox
                          checked={checked}
                          aria-label={`选择片段：${clip.title}`}
                          onChange={() => toggleClip(clip.id)}
                        />
                        <button
                          type="button"
                          className="lib-tc-pill num"
                          title="点击跳转到该片段起点播放"
                          onClick={() => onSeek(clip.startS)}
                        >
                          ▶ {mmss(clip.startS)}–{mmss(clip.endS)}
                        </button>
                        <Badge tone={score >= 88 ? "success" : "info"} size="sm" className="lib-hl-score">
                          {score} 分
                        </Badge>
                      </div>
                      <div className="lib-hl-title">{clip.title}</div>
                      {clip.hook && <div className="lib-hl-hook">「{clip.hook}」</div>}
                      {clip.reason && <div className="lib-hl-reason">{clip.reason}</div>}
                    </div>
                  );
                })}
              </div>

              <div className="lib-bd-foot">
                <button
                  type="button"
                  className="cp-link"
                  onClick={() =>
                    setSelectedIds((prev) =>
                      prev.size === highlights.length ? new Set() : new Set(highlights.map((c) => c.id)),
                    )
                  }
                >
                  {selectedIds.size === highlights.length ? "取消全选" : "全选"}
                </button>
                <Button
                  size="sm"
                  variant="primary"
                  className="cp-pill"
                  disabled={selectedIds.size === 0}
                  loading={batchCutting}
                  icon={<Icon icon={ScissorIcon} size={14} />}
                  onClick={cutSelectedClips}
                >
                  {batchCutting ? `正在切出 ${batchStep}` : `切出选中片段 (${selectedIds.size})`}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="lib-bd-sec">
          {aiStatus && !aiStatus.vision && (
            <div className="cp-note lib-bd-banner" data-tone="warn">
              <Icon icon={Alert02Icon} size={16} />
              <div className="grow">
                CFLIM 专业拉片需要支持看画面的视觉模型（如千问 VL / Gemini / 本地 Qwen2.5-VL）
                <small>
                  <button type="button" className="cp-link" onClick={() => openDialog("settings", "ai")}>
                    去切换模型
                  </button>
                </small>
              </div>
            </div>
          )}

          <div className="lib-cflim-ctrl">
            <div className="lib-cflim-range">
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
                label="结束（默认前 2 分钟）"
                placeholder="02:00"
                value={endStr}
                error={badRange ? "结束需晚于起始" : undefined}
                inputClassName="mono num"
                disabled={runningCflim}
                onChange={(e) => setEndStr(e.target.value)}
              />
            </div>
            <div className="lib-cflim-acts">
              {cflim && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="cp-pill"
                  loading={exporting}
                  icon={<Icon icon={Download04Icon} size={14} />}
                  onClick={exportMarkdown}
                >
                  导出 .md 报告
                </Button>
              )}
              <Button
                size="sm"
                variant="primary"
                className="cp-pill"
                loading={runningCflim}
                disabled={badRange || Boolean(aiStatus && !aiStatus.vision)}
                icon={<Icon icon={SparklesIcon} size={14} />}
                onClick={runCflim}
              >
                {runningCflim ? "正在看片拉片…" : cflim ? "重新拉片" : "开始看片拉片"}
              </Button>
            </div>
          </div>

          {runningCflim && (
            <div className="lib-bd-prog">
              <div className="top">
                <span>{cflimTask?.note || cflimTask?.title || "正在抽帧读取画面并生成镜头级拉片证据…"}</span>
                <span className="num">{etaText(cflimTask?.eta) || `${Math.round(cflimTask?.pct ?? 0)}%`}</span>
              </div>
              <ProgressBar p={(cflimTask?.pct ?? 0) / 100} indeterminate={!cflimTask || cflimTask.pct <= 0} tick={500} label="CFLIM 拉片进度" />
            </div>
          )}

          {cflim && cflim.windows.length > 0 && (
            <div className="lib-cflim-list">
              <div className="lib-cflim-meta num">
                <span>
                  分析区间 {mmss(cflim.rangeStartS)}–{mmss(cflim.rangeEndS)} · {cflim.windows.length} 个镜头窗
                </span>
                {cflim.model && <span className="mono">{cflim.model}</span>}
              </div>
              {cflim.windows.map((w, idx) => (
                <CflimWindowCard
                  key={`${w.window.startS}-${w.window.endS}-${idx}`}
                  w={w}
                  idx={idx}
                  cutting={cuttingWin === idx}
                  onSeek={onSeek}
                  onCut={() => cutWindow(w, idx)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CflimWindowCard({
  w,
  idx,
  cutting,
  onSeek,
  onCut,
}: {
  w: CflimWindow;
  idx: number;
  cutting: boolean;
  onSeek: (sec: number) => void;
  onCut: () => void;
}) {
  const [open, setOpen] = useState(idx < 4);
  const [openHyp, setOpenHyp] = useState<Record<number, boolean>>({});

  const toggleHyp = (k: number) => setOpenHyp((prev) => ({ ...prev, [k]: !prev[k] }));

  return (
    <div className="lib-cflim-win" data-open={open || undefined}>
      <div className="lib-cflim-whead">
        <button
          type="button"
          className="lib-tc-pill num"
          title="点击跳转到此时间窗播放"
          onClick={() => onSeek(w.window.startS)}
        >
          ▶ {mmss(w.window.startS)}–{mmss(w.window.endS)}
        </button>
        <button type="button" className="lib-cflim-wtog" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span>镜头窗 #{idx + 1}</span>
          <Icon icon={ArrowDown01Icon} size={13} className="chev" />
        </button>
        <Button
          variant="ghost"
          size="sm"
          className="lib-cflim-cut"
          loading={cutting}
          icon={<Icon icon={ScissorIcon} size={13} />}
          onClick={onCut}
        >
          切出此窗
        </Button>
      </div>

      <Collapse open={open}>
        <div className="lib-cflim-wbody">
          {w.observations.length > 0 && (
            <div className="lib-cflim-blk">
              <h4>画面与花字事实</h4>
              <ul>
                {w.observations.map((line, i) => {
                  const parsed = parseObservation(line);
                  return (
                    <li key={i}>
                      {parsed.sec != null && (
                        <button
                          type="button"
                          className="lib-ts-chip num"
                          title="点击跳转到该帧时刻"
                          onClick={() => onSeek(parsed.sec!)}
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

          {w.cameraAndEditing.length > 0 && (
            <div className="lib-cflim-blk">
              <h4>景别·运镜·剪辑</h4>
              <ul>
                {w.cameraAndEditing.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          )}

          {w.characterEvidence.length > 0 && (
            <div className="lib-cflim-blk">
              <h4>人物与表演证据</h4>
              <ul>
                {w.characterEvidence.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          )}

          {w.narrativeHypotheses.length > 0 && (
            <div className="lib-cflim-blk">
              <h4>叙事假设与正反证</h4>
              <div className="lib-hyp-list">
                {w.narrativeHypotheses.map((h, k) => {
                  const conf = Math.round(h.confidence <= 1 ? h.confidence * 100 : h.confidence);
                  const expanded = Boolean(openHyp[k]);
                  const hasEvidence = h.support.length > 0 || h.counterevidence.length > 0 || Boolean(h.alternative?.trim());
                  return (
                    <div key={k} className="lib-hyp-item">
                      <div className="lib-hyp-top">
                        <span className="claim">{h.claim}</span>
                        <Badge tone={conf >= 75 ? "success" : conf >= 50 ? "info" : "warning"} size="sm">
                          {conf}%
                        </Badge>
                      </div>
                      {hasEvidence && (
                        <>
                          <button
                            type="button"
                            className="lib-hyp-tog"
                            aria-expanded={expanded}
                            onClick={() => toggleHyp(k)}
                          >
                            <span>{expanded ? "收起正反证" : "支撑证据 / 反证 / 替代解释"}</span>
                            <Icon icon={ArrowDown01Icon} size={12} className="chev" />
                          </button>
                          <Collapse open={expanded}>
                            <div className="lib-hyp-ev">
                              {h.support.length > 0 && (
                                <div className="ev-row">
                                  <b data-kind="ok">支撑证据</b>
                                  <span>{h.support.join("；")}</span>
                                </div>
                              )}
                              {h.counterevidence.length > 0 && (
                                <div className="ev-row">
                                  <b data-kind="warn">反证</b>
                                  <span>{h.counterevidence.join("；")}</span>
                                </div>
                              )}
                              {h.alternative?.trim() && (
                                <div className="ev-row">
                                  <b data-kind="alt">替代解释</b>
                                  <span>{h.alternative}</span>
                                </div>
                              )}
                            </div>
                          </Collapse>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {w.uncertainties.length > 0 && (
            <div className="lib-cflim-blk subtle">
              <h4>待确认细节</h4>
              <ul>
                {w.uncertainties.map((u, i) => (
                  <li key={i}>{u}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
}
