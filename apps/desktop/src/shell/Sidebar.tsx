// 侧栏（蓝本：Perplexity Computer Mac 版的侧栏）：logo、导航、进行中、浏览器里发现的、预设、AI 助手状态。
// 侧栏是最高频的操作：悬停和选中都即时，不做过渡（实测 m2 I 节也是一帧切换；配方 a）。
import {
  AiBrain01Icon,
  Album02Icon,
  ClosedCaptionIcon,
  Delete02Icon,
  Download04Icon,
  FileVideoIcon,
  Globe02Icon,
  Image01Icon,
  MusicNote01Icon,
  Notification03Icon,
  PlayListIcon,
  PuzzleIcon,
  ScissorIcon,
  Search01Icon,
  Settings02Icon,
  SidebarLeftIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { IconButton } from "@/components/ui/icon-button";
import { Popover } from "@/components/ui/popover";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { joinList, t, tAny } from "@/i18n";
import { errText, invoke, native, platform, windowCtl } from "@/lib/bridge";
import { notify } from "@/lib/notify";
import { shortcut } from "@/lib/os";
import { go, useRoute, type Page } from "@/lib/route";
import { isActive, onEvent, useApp } from "@/lib/store";
import type { AiStatus, IdleIndexStatus } from "@/lib/types";
import { remember } from "@/pages/library/data";
import type { Asset } from "@/pages/library/model";
import { CaptaeLogo, Icon, MiniRing, type HugeIcon } from "@/parts";
import { openCommandPalette } from "@/parts/CommandPalette";
import { EngineOrb, useCaptureLive, useEngineState } from "@/parts/EngineOrb";
import { Checklist } from "@/dialogs/Onboarding";
import { UpdateRow } from "./AppUpdate";
import { downloadSniffed, openDialog } from "./actions";

type ThemeMode = "light" | "dark" | "system";

function readThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem("sdown-theme");
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {
    /* ignore */
  }
  return "system";
}

function applyThemeMode(mode: ThemeMode) {
  try {
    localStorage.setItem("sdown-theme", mode);
  } catch {
    /* ignore */
  }
  if (mode === "system") {
    const prefersDark = typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = prefersDark ? "dark" : "light";
  } else {
    document.documentElement.dataset.theme = mode;
  }
}

const SNIFF_ICON: Record<string, HugeIcon> = { list: PlayListIcon, film: FileVideoIcon, music: MusicNote01Icon, image: Image01Icon };
/** 侧栏「浏览器里发现的」最多放几条 */
const SIDE_FOUND = 3;

/** macOS 的红绿灯：sdown 里用系统自己的（位置在 tauri.conf.json 里定），这里只留出位置；
 *  在浏览器里看演示数据时没有系统的，画三个圆点，截图才和真窗口一样。
 *  Windows、Linux 不用红绿灯：窗口按钮在右上角，跟着系统的样子（WindowControls.tsx） */
export function WindowDots() {
  if (platform !== "mac") return null;
  if (native) return <span className="cp-lights-space" aria-hidden />;
  return (
    <span className="cp-traffic" aria-label={t("窗口")}>
      <button className="dot" aria-label={t("关闭")} onClick={() => windowCtl("close")} />
      <button className="dot" aria-label={t("最小化")} onClick={() => windowCtl("min")} />
      <button className="dot" aria-label={t("放大§窗口的最大化按钮")} onClick={() => windowCtl("max")} />
    </span>
  );
}

export function Sidebar({ onToggle }: { onToggle: () => void }) {
  const { page } = useRoute();
  const jobs = useApp((s) => s.jobs);
  const sniffed = useApp((s) => s.sniffed);
  // 「浏览器里发现的」侧栏只放最近 3 条视频和声音：开着很多网页时找到的东西很多（图片最多），全列出来太占地方；
  // 全部（含图片）在「浏览器插件」页，标题右边的链接写着一共几个
  const found = sniffed.filter((s) => s.i !== "image").slice(0, SIDE_FOUND);
  const libraryCount = useApp((s) => s.libraryCount);
  const settings = useApp((s) => s.settings);
  const clients = useApp((s) => s.mcpClients);
  const capLive = useCaptureLive();
  const eng = useEngineState();

  const [popOpen, setPopOpen] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readThemeMode);
  const [aiInfo, setAiInfo] = useState<AiStatus | null>(null);
  const [idxStatus, setIdxStatus] = useState<IdleIndexStatus | null>(null);
  const [libDrag, setLibDrag] = useState<{ active: boolean; ids: number[]; over: "tag" | "trash" | "lib" | null }>({
    active: false,
    ids: [],
    over: null,
  });
  const recentDragIds = useRef<number[]>([]);

  useEffect(() => {
    invoke<AiStatus>("ai_status")
      .then(setAiInfo)
      .catch(() => undefined);
  }, []);

  // 订阅后台静默台词索引进度（idle_index_status + sdown://index-progress）
  useEffect(() => {
    let dead = false;
    const refreshIndex = () => {
      invoke<IdleIndexStatus>("idle_index_status")
        .then((st) => {
          if (!dead && st) setIdxStatus(st);
        })
        .catch(() => undefined);
    };
    refreshIndex();

    const offLib = onEvent("library", refreshIndex);
    const offSet = onEvent("settings", refreshIndex);
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshIndex();
    }, 8000);

    const onDomProg = (ev: Event) => {
      const payload = (ev as CustomEvent<IdleIndexStatus>).detail;
      if (payload && typeof payload.total === "number") setIdxStatus(payload);
    };
    window.addEventListener("sdown://index-progress", onDomProg);

    let unlistenTauri: (() => void) | null = null;
    if (native) {
      try {
        listen<IdleIndexStatus>("sdown://index-progress", (e) => {
          if (!dead && e.payload) setIdxStatus(e.payload);
        })
          .then((fn) => {
            if (dead) fn();
            else unlistenTauri = fn;
          })
          .catch(() => undefined);
      } catch {
        // ignore
      }
    }

    return () => {
      dead = true;
      offLib();
      offSet();
      clearInterval(timer);
      window.removeEventListener("sdown://index-progress", onDomProg);
      unlistenTauri?.();
    };
  }, []);

  const handleImportLocal = useCallback(async () => {
    try {
      const imported = await invoke<Asset[]>("pick_import_files");
      if (!imported || imported.length === 0) return;
      imported.forEach(remember);
      const first = imported[0];
      if (page === "subtitles") {
        go("subtitles", { asset: first.id });
        notify("已导入并载入「双语字幕与压制」", first.title);
      } else if (page === "studio") {
        go("studio", { asset: first.id });
        notify("已导入并载入「AI 镜头拉片」", first.title);
      } else if (page === "quotes") {
        go("quotes", { asset: first.id });
        notify("已导入并开始建立台词索引", first.title);
        for (const a of imported) {
          if (a.type === "video" || a.type === "audio") {
            invoke("task_subtitle", {
              id: a.id,
              opts: { source: "whisper", language: null, format: "srt", translate_to: null, bilingual: false },
              burn: false,
            }).catch(() => undefined);
          }
        }
      } else {
        window.dispatchEvent(new CustomEvent("sdown-imported-card", { detail: { assets: imported } }));
      }
    } catch (e) {
      notify("导入本地媒体未完成", errText(e));
    }
  }, [page]);

  useEffect(() => {
    if (!popOpen) return;
    setThemeMode(readThemeMode());
    invoke<AiStatus>("ai_status")
      .then(setAiInfo)
      .catch(() => undefined);
  }, [popOpen]);

  // 监听素材库拖拽自定义事件（sdown-lib-drag）
  useEffect(() => {
    const onCustomDrag = (ev: Event) => {
      const detail = (ev as CustomEvent<{ active?: boolean; ids?: number[] }>).detail;
      const active = !!detail?.active;
      const ids = Array.isArray(detail?.ids) ? detail.ids.map(Number).filter((n) => Number.isFinite(n)) : [];
      if (active) {
        recentDragIds.current = ids;
        setLibDrag((prev) => ({ active: true, ids, over: prev.over }));
      } else {
        setLibDrag({ active: false, ids: [], over: null });
        window.setTimeout(() => {
          recentDragIds.current = [];
        }, 160);
      }
    };
    window.addEventListener("sdown-lib-drag", onCustomDrag);
    return () => window.removeEventListener("sdown-lib-drag", onCustomDrag);
  }, []);

  const parseTransferIds = (dt: DataTransfer | null): number[] => {
    if (!dt) return recentDragIds.current;
    const raw = dt.getData("application/x-sdown-assets") || dt.getData("text/plain") || "";
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map(Number).filter((n) => Number.isFinite(n));
      } catch {
        const split = raw
          .split(",")
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n > 0);
        if (split.length) return split;
      }
    }
    return recentDragIds.current;
  };

  const hasAssetTransfer = (dt: DataTransfer | null) =>
    !!dt && (Array.from(dt.types).includes("application/x-sdown-assets") || libDrag.active);

  const runDropAction = async (kind: "tag" | "trash", ids: number[]) => {
    const unique = [...new Set(ids.filter((n) => Number.isFinite(n) && n > 0))];
    setLibDrag({ active: false, ids: [], over: null });
    recentDragIds.current = [];
    if (!unique.length) return;
    try {
      if (kind === "tag") {
        await Promise.all(unique.map((id) => invoke("library_tags", { id, add: "精选" })));
        notify("已打上「精选」标签", `共 ${unique.length} 项素材`);
      } else {
        await Promise.all(unique.map((id) => invoke("library_trash", { id })));
        notify("已移到废纸篓", `共 ${unique.length} 项素材`);
      }
      window.dispatchEvent(new CustomEvent("sdown-lib-mutated", { detail: { kind, ids: unique } }));
    } catch (e) {
      notify("操作未完成", errText(e));
    }
  };

  const handleSideDragOver = (e: DragEvent<HTMLElement>) => {
    if (!hasAssetTransfer(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (!libDrag.active) {
      setLibDrag((p) => ({ ...p, active: true }));
    }
  };

  const handleSideDragLeave = (e: DragEvent<HTMLElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    if (!recentDragIds.current.length) {
      setLibDrag({ active: false, ids: [], over: null });
    } else {
      setLibDrag((p) => ({ ...p, over: null }));
    }
  };

  const captureActive = capLive.recording || capLive.snifferOpen || capLive.proxyRunning;
  const captureTip = capLive.recording
    ? "正在后台静默录制中"
    : capLive.proxyRunning
      ? "正在监听微信视频号"
      : capLive.snifferOpen
        ? "网页嗅探窗口已打开"
        : undefined;

  // 「下载」后面的数和下载页「进行中」页签一致：还没下完的、以及需要登录或验证的失败任务（避免和「失败」页签重复计数）
  const { active, open } = useMemo(() => {
    const all = Object.values(jobs);
    return {
      active: all.filter(isActive).sort((a, b) => a.pri - b.pri),
      open: all.filter((j) => j.state !== "done" && (j.state !== "failed" || j.fail?.action === "login" || j.fail?.action === "verify")).length,
    };
  }, [jobs]);

  const navAcquire: [Page, HugeIcon, string, number | ""][] = [
    ["downloads", Download04Icon, t("下载§侧栏、顶栏里的页面名（Downloads）"), open || ""],
    ["capture", Globe02Icon, "视频号与嗅探", ""],
    ["subscriptions", Notification03Icon, "订阅追更", ""],
  ];

  const navStudio: [Page, HugeIcon, string, number | ""][] = [
    ["library", Album02Icon, t("素材库"), libraryCount || ""],
    ["quotes", ScissorIcon, "台词快切", ""],
    ["subtitles", ClosedCaptionIcon, "双语字幕", ""],
    ["studio", SparklesIcon, "AI 拉片", ""],
  ];

  // 「AI 助手」那一行的真实连接状态（mcp_status，30 秒看一次）
  const mcpOn = settings?.mcpOn ?? true;
  const live = clients ? clients.filter((c) => c.connected) : null;
  const mcpText = !mcpOn ? t("已关闭") : !live ? t("已开启") : live.length > 1 ? t("已连接{n}个", { n: live.length }) : live.length ? t("已连接") : t("未连接");
  const mcpTip = !mcpOn ? t("AI 助手现在用不了 sdown") : !live ? "" : live.length ? t("已连接：{names}", { names: joinList(live.map((c) => tAny(c.name))) }) : t("现在没有 AI 助手连着");
  const aiConnected = !!(aiInfo?.hasApiKey || aiInfo?.ollama?.running);

  return (
    <aside
      className="cp-side"
      aria-label={t("侧栏")}
      onDragOver={handleSideDragOver}
      onDragLeave={handleSideDragLeave}
    >
      {/* macOS：红绿灯 + 收起侧栏；Windows、Linux 的这两样在窗口最上面的标题条里（WindowControls.tsx 的 TitleBar） */}
      {platform === "mac" && (
        <div className="cp-side-top" data-tauri-drag-region>
          <WindowDots />
          <span className="end">
            <IconButton icon={SidebarLeftIcon} label={t("收起侧栏")} size="sm" onClick={onToggle} />
          </span>
        </div>
      )}

      <div className="cp-side-scroll">
        <div className="cp-brand">
          <button className="cp-brand-home" onClick={() => go("downloads")} aria-label="sdown，回到下载">
            <CaptaeLogo size={22} />
            sdown
          </button>
          <span className="end">
            <IconButton icon={Search01Icon} label={t("搜索素材 {key}", { key: shortcut("K") })} size="sm" onClick={() => openCommandPalette()} />
          </span>
        </div>

        <nav className="cp-nav" aria-label={t("页面")}>
          {navAcquire.map(([id, icon, label, count]) => (
            <button
              key={id}
              className="cp-nav-item"
              aria-current={page === id ? "page" : undefined}
              onClick={() => go(id)}
            >
              <Icon icon={icon} size={16} />
              {label}
              {id === "capture" && captureActive && (
                <span className="cp-nav-live" data-rec={capLive.recording || undefined} title={captureTip} aria-label={captureTip} />
              )}
              {count !== "" && <span className="count">{count}</span>}
            </button>
          ))}
        </nav>

        <div className="cp-side-label">
          <span>整理与智剪</span>
          <button
            type="button"
            className="cp-side-link"
            onClick={handleImportLocal}
            title="从电脑导入本地视频或音频到素材库"
          >
            + 导入本地媒体
          </button>
        </div>
        <nav className="cp-nav" aria-label="整理与智剪">
          {navStudio.map(([id, icon, label, count]) => {
            const quotesIndexing =
              id === "quotes" &&
              idxStatus != null &&
              idxStatus.enabled !== false &&
              idxStatus.total > 0 &&
              (Boolean(idxStatus.runningId) || idxStatus.indexed < idxStatus.total);
            const quotesReadyCount =
              id === "quotes" &&
              idxStatus != null &&
              idxStatus.total > 0 &&
              idxStatus.indexed >= idxStatus.total
                ? idxStatus.indexed
                : null;

            return (
              <button
                key={id}
                className="cp-nav-item"
                aria-current={page === id ? "page" : undefined}
                data-drop-ready={id === "library" && libDrag.active ? "true" : undefined}
                data-drop-over={id === "library" && libDrag.over === "lib" ? "true" : undefined}
                onClick={() => go(id)}
                onDragOver={
                  id === "library"
                    ? (e) => {
                        if (!hasAssetTransfer(e.dataTransfer)) return;
                        e.preventDefault();
                        setLibDrag((p) => (p.over === "lib" ? p : { ...p, active: true, over: "lib" }));
                      }
                    : undefined
                }
                onDrop={
                  id === "library"
                    ? (e) => {
                        e.preventDefault();
                        runDropAction("tag", parseTransferIds(e.dataTransfer));
                      }
                    : undefined
                }
              >
                <Icon icon={icon} size={16} />
                {label}
                {id === "studio" && eng.state === "ai" && (
                  <span className="cp-nav-live" title="AI 智剪与转写运行中" aria-label="AI 智剪与转写运行中" />
                )}
                {quotesIndexing ? (
                  <span
                    className="cp-side-idx-pill"
                    title={
                      idxStatus?.runningTitle
                        ? `正在静默识别台词：${idxStatus.runningTitle} (${idxStatus.indexed}/${idxStatus.total})`
                        : `正在后台静默建立台词索引 (${idxStatus?.indexed}/${idxStatus?.total})`
                    }
                  >
                    <span className="cp-side-idx-dot" aria-hidden />
                    <span>
                      {idxStatus?.indexed}/{idxStatus?.total}
                    </span>
                  </span>
                ) : quotesReadyCount != null ? (
                  <span className="count">{quotesReadyCount}</span>
                ) : (
                  count !== "" && <span className="count">{count}</span>
                )}
              </button>
            );
          })}
        </nav>

        {libDrag.active && (
          <div className="cp-side-dropzone" role="region" aria-label="素材拖拽快捷操作">
            <button
              type="button"
              className="cp-side-dropbtn"
              data-over={libDrag.over === "tag" || undefined}
              onDragOver={(e) => {
                e.preventDefault();
                setLibDrag((p) => (p.over === "tag" ? p : { ...p, over: "tag" }));
              }}
              onDragLeave={() => setLibDrag((p) => (p.over === "tag" ? { ...p, over: null } : p))}
              onDrop={(e) => {
                e.preventDefault();
                runDropAction("tag", parseTransferIds(e.dataTransfer));
              }}
              onPointerUp={() => {
                const ids = libDrag.ids.length ? libDrag.ids : recentDragIds.current;
                if (ids.length) runDropAction("tag", ids);
              }}
            >
              <Icon icon={SparklesIcon} size={13} />
              <span>打上「精选」标签</span>
            </button>
            <button
              type="button"
              className="cp-side-dropbtn danger"
              data-over={libDrag.over === "trash" || undefined}
              onDragOver={(e) => {
                e.preventDefault();
                setLibDrag((p) => (p.over === "trash" ? p : { ...p, over: "trash" }));
              }}
              onDragLeave={() => setLibDrag((p) => (p.over === "trash" ? { ...p, over: null } : p))}
              onDrop={(e) => {
                e.preventDefault();
                runDropAction("trash", parseTransferIds(e.dataTransfer));
              }}
              onPointerUp={() => {
                const ids = libDrag.ids.length ? libDrag.ids : recentDragIds.current;
                if (ids.length) runDropAction("trash", ids);
              }}
            >
              <Icon icon={Delete02Icon} size={13} />
              <span>移到废纸篓</span>
            </button>
          </div>
        )}

        {active.length > 0 && (
          <>
            <div className="cp-side-label">{t("进行中")}</div>
            {active.slice(0, 4).map((j) => (
              <button key={j.id} className="cp-side-row" onClick={() => go("downloads", { t: j.id })}>
                <span className="glyph">
                  {/* 只有真在干活、又不知道进度（读取中、不知道大小）时才呼吸；暂停和排队是静止的 */}
                  <MiniRing p={j.size ? j.got / j.size : 0} busy={j.state === "run" && (j.phase === "probe" || (j.phase === "dl" && !j.size))} />
                </span>
                <span className="t">{j.phase === "probe" && j.state === "run" ? t("正在读取…") : j.title}</span>
                {j.state !== "run" && <span className="trail">{j.choose ? t("等你选") : j.state === "pause" ? t("已暂停") : j.boost ? t("正在开始") : t("排队")}</span>}
              </button>
            ))}
          </>
        )}

        {found.length > 0 && (
          <>
            <div className="cp-side-label">
              {t("浏览器里发现的")}
              <button className="cp-side-link" onClick={() => go("extension")}>
                {sniffed.length > found.length ? t("全部{n}个", { n: sniffed.length }) : t("看看插件")}
              </button>
            </div>
            {found.map((s) => (
              <button key={s.url} className="cp-side-row" title={t("点一下下载 · {meta}", { meta: s.m })} onClick={() => downloadSniffed(s.url)}>
                <span className="glyph">
                  <Icon icon={SNIFF_ICON[s.i] ?? FileVideoIcon} size={15} />
                </span>
                <span className="t">{s.t}</span>
                <span className="cp-dot-new" aria-label={t("新发现")} />
              </button>
            ))}
          </>
        )}
        <div className="cp-side-label">连接与扩展</div>
        <button
          className="cp-side-row cp-side-subnav"
          aria-current={page === "extension" ? "page" : undefined}
          onClick={() => go("extension")}
        >
          <span className="glyph">
            <Icon icon={PuzzleIcon} size={15} />
          </span>
          <span className="t">{t("浏览器插件")}</span>
          {sniffed.length > 0 && <span className="trail num">{sniffed.length}</span>}
        </button>
        <button
          className="cp-side-row cp-side-subnav"
          aria-current={page === "agent" ? "page" : undefined}
          title={mcpTip}
          onClick={() => go("agent")}
        >
          <span className="glyph">
            <Icon icon={AiBrain01Icon} size={15} />
          </span>
          <span className="t">{t("AI 助手")}</span>
          <span className="trail">{mcpText}</span>
        </button>

        <div className="cp-side-ck">
          <Checklist />
          <UpdateRow />
        </div>
      </div>

      <div className="cp-side-foot">
        <div className="cp-foot-pop-wrap">
          <button
            type="button"
            className="cp-side-row cp-engine-btn"
            aria-expanded={popOpen}
            onClick={() => setPopOpen((v) => !v)}
          >
            <EngineOrb size={18} />
            <span className="t">{eng.label}</span>
            <span className="trail">{aiConnected ? "AI 就绪" : mcpText}</span>
          </button>

          <Popover
            open={popOpen}
            onClose={() => setPopOpen(false)}
            side="top"
            align="start"
            offset={8}
            width={284}
            className="cp-engine-pop"
          >
            <div className="cp-epop-head">
              <EngineOrb size={24} interactive />
              <div className="txt">
                <b>sdown 引擎状态</b>
                <span>{eng.label}</span>
              </div>
            </div>

            <div className="cp-epop-list">
              <button
                type="button"
                className="cp-epop-row"
                onClick={() => {
                  setPopOpen(false);
                  openDialog("settings", "engines");
                }}
              >
                <span className="cp-epop-dot" data-tone="ok" />
                <span className="k">下载引擎</span>
                <span className="v">就绪</span>
              </button>

              <button
                type="button"
                className="cp-epop-row"
                onClick={() => {
                  setPopOpen(false);
                  openDialog("settings", "ai");
                }}
              >
                <span className="cp-epop-dot" data-tone={aiInfo?.whisperReady ? "ok" : "muted"} />
                <span className="k">本地语音识别</span>
                <span className="v">{aiInfo?.whisperReady ? "Metal 加速" : "按需安装"}</span>
              </button>

              <button
                type="button"
                className="cp-epop-row"
                onClick={() => {
                  setPopOpen(false);
                  openDialog("settings", "ai");
                }}
              >
                <span className="cp-epop-dot" data-tone={aiConnected ? "ok" : "muted"} />
                <span className="k">AI 看片拉片</span>
                <span className="v">{aiConnected ? "已连接" : "去配置"}</span>
              </button>

              <button
                type="button"
                className="cp-epop-row"
                onClick={() => {
                  setPopOpen(false);
                  go("extension");
                }}
              >
                <span className="cp-epop-dot" data-tone={sniffed.length > 0 ? "ok" : "muted"} />
                <span className="k">浏览器插件</span>
                <span className="v">{sniffed.length > 0 ? `已发现 ${sniffed.length} 项` : "去查看"}</span>
              </button>

              <button
                type="button"
                className="cp-epop-row"
                onClick={() => {
                  setPopOpen(false);
                  go("agent");
                }}
              >
                <span className="cp-epop-dot" data-tone={mcpOn && live?.length ? "ok" : "muted"} />
                <span className="k">MCP 智能体</span>
                <span className="v">{mcpText}</span>
              </button>
            </div>

            <div className="cp-epop-theme">
              <span className="lbl">外观</span>
              <SegmentedControl<ThemeMode>
                size="sm"
                aria-label="外观模式"
                value={themeMode}
                onChange={(next) => {
                  setThemeMode(next);
                  applyThemeMode(next);
                }}
                options={[
                  { value: "light", label: "浅色" },
                  { value: "dark", label: "深色" },
                  { value: "system", label: "跟随系统" },
                ]}
              />
            </div>
          </Popover>
        </div>
        <IconButton icon={Settings02Icon} label={t("设置")} size="sm" onClick={() => openDialog("settings")} />
      </div>
    </aside>
  );
}
