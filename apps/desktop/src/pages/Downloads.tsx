// 下载页（第二版设计稿，蓝本：Perplexity Computer Mac 版）。
// 一个任务都没有：居中的 logo、标题和输入框；有任务：列表 + 浮在底部的毛玻璃输入框 + 右侧详情浮卡。
// 主区不到 900px 宽时，详情改成盖在列表右边的浮卡，点了任务才出来。
// 功能和旧界面（ui/js/page-downloads.js）逐条对齐，并升级零回车链接预判、?t= 时间戳秒切、素材库防重下、下完顺手做 AI 流水线与完成行 3 秒接力。
import "./downloads/downloads.css";
import {
  CheckmarkCircle02Icon,
  Delete02Icon,
  Download04Icon,
  FileVideoIcon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  PlayListIcon,
  Settings02Icon,
  AlertCircleIcon,
  Cancel01Icon,
} from "@hugeicons/core-free-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { AlertDialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { IconButton } from "@/components/ui/icon-button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { decimal, t, tAny } from "@/i18n";
import { errText, invoke } from "@/lib/bridge";
import { detect, extractUrls, normalizeUrl } from "@/lib/detect";
import { bare, mb } from "@/lib/format";
import { useMinute, useWideEnough } from "@/lib/hooks";
import { notify } from "@/lib/notify";
import { modKey } from "@/lib/os";
import { getPref, setPref } from "@/lib/prefs";
import { clearParams, useRoute } from "@/lib/route";
import { addJob, getState, isActive, jobAction, onEvent, setSettings, useApp } from "@/lib/store";
import type { Job } from "@/lib/types";
import { Icon, IconSwap, SiteIcon } from "@/parts";
import { EngineOrb } from "@/parts/EngineOrb";
import { cancelLogin, getDialog, openDialog, openLogin, queueAhead, useLoginWait } from "@/shell/actions";
import { Topbar } from "@/shell/Topbar";
import {
  AT,
  Composer,
  EMPTY_POWER,
  LinkIntentCard,
  parseSectionInput,
  parseUrlTimestampSec,
  POST_DL_META,
  sanitizeMessyPaste,
  type PowerOpts,
  type ProbeQuickAsset,
  type ProbeQuickResult,
} from "./downloads/Composer";
import { Detail } from "./downloads/Detail";
import { JobRow } from "./downloads/JobRow";
import { FMT, groupPendingLogins, inTab, recBusy, untitled, viewOf, type FmtChoice, type Tab } from "./downloads/model";

const EASE = [0.23, 1, 0.32, 1] as const;

/** 空页面上「试试这些链接」：都是 Blender 基金会的开放电影（CC BY），公开、能下。 */
const TRIES = [
  { label: "Sintel 预告片 (1080p MP4)", icon: FileVideoIcon, url: "https://download.blender.org/durian/trailer/sintel_trailer-1080p.mp4" },
  { label: "Tears of Steel (M3U8 多清晰度分片)", icon: PlayListIcon, url: "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8" },
  { label: "Big Buck Bunny (YouTube)", site: "youtube", url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ" },
];

export function Downloads() {
  const jobs = useApp((s) => s.jobs);
  const settings = useApp((s) => s.settings);
  const route = useRoute();
  const reduce = useReducedMotion();
  const wait = useLoginWait();

  const [tab, setTab] = useState<Tab>("run");
  const [sel, setSel] = useState<number | null>(null);
  const [url, setUrl] = useState("");
  const [fmt, setFmtState] = useState<FmtChoice>(() => {
    const f = getPref<string>("fmt", "best");
    return f in FMT ? (f as FmtChoice) : "best";
  });
  const [preset, setPreset] = useState("");
  const [power, setPower] = useState<PowerOpts>(EMPTY_POWER);
  const [busy, setBusy] = useState(false);
  const [clip, setClip] = useState<string | null>(null);
  const [batchUrls, setBatchUrls] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [cancelling, setCancelling] = useState<Job | null>(null);
  const [clearingFail, setClearingFail] = useState(false);
  /** 窄窗口：详情浮卡开着 */
  const [sheet, setSheet] = useState(false);

  /** 零回车预解析状态（按规范化 URL 绑定，杜绝切换链接时闪现上一条缓存） */
  const [probeEntry, setProbeEntry] = useState<{ key: string; data: ProbeQuickResult } | null>(null);
  const [probingKey, setProbingKey] = useState<string | null>(null);
  const [dismissedPrecardUrl, setDismissedPrecardUrl] = useState<string | null>(null);
  const [sanitizedTick, setSanitizedTick] = useState(0);

  const mainRef = useRef<HTMLElement>(null);
  const colRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const lastSubmittedIdRef = useRef<number | null>(null);
  const probeSeqRef = useRef(0);
  const probeCacheRef = useRef<Map<string, ProbeQuickResult>>(new Map());

  const all = useMemo(() => Object.values(jobs), [jobs]);
  const lists = useMemo(
    () => ({
      run: all.filter((j) => inTab(j, "run")).sort((a, b) => a.pri - b.pri),
      done: all.filter((j) => inTab(j, "done")).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || b.id - a.id),
      fail: all.filter((j) => inTab(j, "fail")).sort((a, b) => b.id - a.id),
    }),
    [all],
  );
  const list = lists[tab];
  const { banners: loginBanners, groupedIds: groupedLoginIds } = useMemo(() => groupPendingLogins(list), [list]);
  const selected = list.find((j) => j.id === sel) ?? list[0] ?? null;
  const mode = all.length ? "list" : "empty";
  // 主区 900px 以上才把详情放在右边一列（列表至少还有 540px，行里的清晰度选项放得下）；窄了改成点开才出来的浮卡
  const wide = useWideEnough(mainRef, 900, [mode], () => innerWidth - 16 - (innerWidth <= 760 || getPref("sideOff", false) ? 0 : 244) >= 900);
  const minute = useMinute(tab === "done");

  const cleanInput = useMemo(() => url.replace(AT, "").trim(), [url]);
  const detInput = useMemo(() => (cleanInput ? detect(cleanInput) : null), [cleanInput]);
  const clientTimestampSec = useMemo(() => (detInput ? parseUrlTimestampSec(detInput.url) : null), [detInput]);

  // 本地已完成任务的零延迟查重兜底（不等后端返回也能瞬间提示，probe_url_quick 返回后再以全量 SQLite 库为准）
  const localExistingAsset = useMemo<ProbeQuickAsset | null>(() => {
    if (!detInput) return null;
    const hit = lists.done.find((j) => j.assetId != null && normalizeUrl(j.url) === detInput.url);
    if (!hit || hit.assetId == null) return null;
    return {
      id: hit.assetId,
      title: hit.title,
      dur: hit.dur || undefined,
      fmt: hit.fmt || undefined,
      thumb: hit.thumb ?? null,
    };
  }, [detInput, lists.done]);

  const probe = useMemo<ProbeQuickResult | null>(() => {
    if (!detInput || detInput.unsupported) return null;
    if (probeEntry?.key === detInput.url) return probeEntry.data;
    return probeCacheRef.current.get(detInput.url) ?? null;
  }, [detInput, probeEntry]);
  const probing = !!detInput && !detInput.unsupported && probingKey === detInput.url && !probe;

  // 260ms 防抖调用 probe_url_quick，丰富真实标题、封面、时长、预估大小与全量素材库查重
  useEffect(() => {
    if (!detInput || detInput.unsupported) {
      setProbingKey(null);
      return;
    }
    const key = detInput.url;
    const cached = probeCacheRef.current.get(key);
    if (cached) {
      setProbeEntry({ key, data: cached });
      setProbingKey(null);
      return;
    }
    setProbingKey(key);
    const seq = ++probeSeqRef.current;
    const timer = window.setTimeout(() => {
      invoke<ProbeQuickResult>("probe_url_quick", { raw: cleanInput })
        .then((res) => {
          if (probeSeqRef.current !== seq) return;
          if (res) {
            if (probeCacheRef.current.size >= 40) {
              const oldest = probeCacheRef.current.keys().next().value;
              if (oldest) probeCacheRef.current.delete(oldest);
            }
            probeCacheRef.current.set(key, res);
            setProbeEntry({ key, data: res });
          }
        })
        .catch(() => {
          // 离线或 mock 未实现时静默降级，保留客户端时间戳与本地识别能力
        })
        .finally(() => {
          if (probeSeqRef.current === seq) setProbingKey(null);
        });
    }, 260);
    return () => window.clearTimeout(timer);
  }, [cleanInput, detInput]);

  // 输入框已填入剪贴板同一链接时，收起重复的剪贴板浮条，让位给零回车预判卡
  useEffect(() => {
    if (clip && detInput && normalizeUrl(clip) === detInput.url) {
      setClip(null);
    }
  }, [clip, detInput]);

  // 刚提交的新任务如果瞬间失败：
  // - 仍在「进行中」（例如 need_login / need_verify）：留在当前页签并保持选中，不乱跳；
  // - 掉出「进行中」的普通瞬间失败：自动切到「失败」页签并保留选中，避免“闪退跳掉”错觉。
  useEffect(() => {
    const id = lastSubmittedIdRef.current;
    if (id == null) return;
    const j = jobs[id];
    if (!j) return;
    if (j.state === "done") {
      lastSubmittedIdRef.current = null;
      return;
    }
    if (j.state === "failed") {
      lastSubmittedIdRef.current = null;
      if (tab === "run" && !inTab(j, "run")) {
        setTab("fail");
      }
      setSel(j.id);
      if (j.fail?.reason === "wechat_channels" && (j.fail.code === "need_login" || j.fail.action === "login")) {
        notify("下载视频号需先登录腾讯元宝", "微信扫码登录一次后会自动继续下载无水印 MP4", {
          label: "立即扫码登录",
          run: () => openLogin(j, "login"),
        });
      }
    }
  }, [jobs, tab]);

  // 键盘上下键、行的回调要拿到最新的列表和选中，又不能每次都换函数（行是 memo 的）
  const live = useRef({ list, selected });
  live.current = { list, selected };

  const triggerQuickLook = useCallback((j: Job | null | undefined): boolean => {
    if (!j || j.state !== "done") return false;
    if (j.assetId != null) {
      window.dispatchEvent(new CustomEvent("sdown-quicklook", { detail: { assetId: j.assetId } }));
      return true;
    }
    if (j.path) {
      invoke("open_path", { path: j.path }).catch((err) => notify(tAny("打不开这个文件"), errText(err)));
      return true;
    }
    return false;
  }, []);

  // 这次选中是不是键盘上下键换的：键盘操作不动画，详情直接换（review-animations 第 2 条）
  const keyNav = useRef(false);
  const selectRow = useCallback((id: number) => {
    keyNav.current = false;
    setSel(id);
    setSheet(true);
  }, []);
  const askCancel = useCallback((j: Job) => {
    // 还没下到东西就不用确认，直接取消
    if (j.got <= 0) {
      jobAction(j.id, "cancel").then((ok) => ok && notify(t("已取消"), j.title));
      return;
    }
    setCancelling(j);
  }, []);
  // 上下键换选中的任务（即时不动画）；在聚焦的已完成任务行按 Space 触发悬浮速览
  const onRowKey = useCallback(
    (e: KeyboardEvent<HTMLLIElement>) => {
      if (e.target !== e.currentTarget) return;
      if ((e.key === " " || e.code === "Space") && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const id = Number(e.currentTarget.dataset.id);
        const target = getState().jobs[id] ?? live.current.selected;
        if (triggerQuickLook(target)) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const { list: L, selected: s } = live.current;
      const i = L.findIndex((j) => j.id === s?.id);
      const next = L[Math.max(0, Math.min(L.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
      if (!next) return;
      keyNav.current = true;
      setSel(next.id);
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-id="${next.id}"]`)?.focus({ preventScroll: false }));
    },
    [triggerQuickLook],
  );

  const setFmt = (f: FmtChoice) => {
    setFmtState(f);
    setPref("fmt", f);
  };

  /** 把剪贴板里的链接填进输入框（插件、命令行要求「粘贴」或页面级 ⌘V 时也走这里），带分享口令自动提纯 */
  const pasteClipboard = useCallback(() => {
    invoke<string>("read_clipboard")
      .then((text) => {
        const v = (text ?? "").trim();
        const multi = extractUrls(v);
        if (multi.length >= 2) {
          setBatchUrls(multi);
          return;
        }
        const sanitized = sanitizeMessyPaste(v);
        if (sanitized) {
          setUrl(sanitized.cleanUrl);
          if (sanitized.wasMessy) setSanitizedTick((n) => n + 1);
          return;
        }
        const norm = normalizeUrl(v);
        if (norm) setUrl(norm);
        else if (v) notify(t("剪贴板里不是链接"), bare(v).slice(0, 48));
      })
      .catch(() => undefined)
      .finally(() => requestAnimationFrame(() => inputRef.current?.focus()));
  }, []);

  /** 加任务。fromClip：剪贴板提示卡上点的「下载」，不动输入框里的内容；powerOverride：秒切按钮同步传入最新片段参数 */
  const submit = async (raw: string, opts?: { fromClip?: boolean; powerOverride?: Partial<PowerOpts> }) => {
    const fromClip = !!opts?.fromClip;
    const effectivePower: PowerOpts = opts?.powerOverride ? { ...power, ...opts.powerOverride } : power;
    const d = detect(raw.replace(AT, "").trim());
    if (!d || d.unsupported || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const activeProbe = probeEntry?.key === d.url ? probeEntry.data : probeCacheRef.current.get(d.url) ?? null;
      const targetUrl =
        !fromClip && activeProbe?.normalizedUrl && normalizeUrl(activeProbe.normalizedUrl)
          ? activeProbe.normalizedUrl
          : d.url;
      const j = await addJob({
        url: targetUrl,
        ...FMT[fmt].req,
        preset: preset || null,
        origin: fromClip ? "clipboard" : "ui",
        ...(fromClip
          ? {}
          : {
              clip_range: effectivePower.clipRange.trim() || null,
              section: parseSectionInput(effectivePower.clipRange, effectivePower.clipPrecise),
              engine_override: effectivePower.engine !== "auto" ? effectivePower.engine : null,
              embed_subs: effectivePower.embedSubs,
              sponsorblock: effectivePower.sponsorblock,
              live_from_start: effectivePower.liveFromStart,
            }),
      });
      if (!fromClip && effectivePower.postAction) {
        window.dispatchEvent(
          new CustomEvent("sdown-register-post-dl", {
            detail: { jobId: j.id, action: effectivePower.postAction },
          }),
        );
        notify(POST_DL_META[effectivePower.postAction].toast, !untitled(j) ? j.title : undefined);
      }
      if (!fromClip) {
        setUrl("");
        setPreset("");
        setPower(EMPTY_POWER);
        setProbeEntry(null);
        setDismissedPrecardUrl(null);
      }
      lastSubmittedIdRef.current = j.id;
      setTab("run");
      setSel(j.id);
      colRef.current?.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
      const ahead = queueAhead(j);
      if (ahead) notify(t("已加入排队"), t("前面还有{n}个，想先下它可以点「马上开始」", { n: ahead }));
    } catch (e) {
      notify(t("没有开始下载"), errText(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  // 复制了视频链接、1 分钟内回到 sdown：在输入框上方提示（别的页面由窗口骨架弹提示条；什么时候问由后端定，见 clip_ask.rs）
  useEffect(() => onEvent("clipboard", (ev) => setClip(ev.url)), []);

  // 跳转参数：?t=任务（侧栏、插件、通知点进来）、?paste（插件要求粘贴）、?tab=done|fail（直接看某个页签）；
  // 用完清掉，免得刷新时又来一次
  useEffect(() => {
    if (route.page !== "downloads") return;
    const p = route.params;
    let used = false;
    const tb = p.get("tab");
    if (tb === "run" || tb === "done" || tb === "fail") {
      used = true;
      setTab(tb);
    }
    const t = Number(p.get("t"));
    if (p.has("t") && t) {
      used = true;
      const j = getState().jobs[t];
      if (j) {
        setTab((cur) => (inTab(j, cur) ? cur : j.state === "done" ? "done" : inTab(j, "run") ? "run" : "fail"));
        setSel(t);
        setSheet(true);
        requestAnimationFrame(() => listRef.current?.querySelector(`[data-id="${t}"]`)?.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" }));
      }
    }
    if (p.has("paste")) {
      used = true;
      pasteClipboard();
    }
    const pr = p.get("preset");
    if (pr) {
      used = true;
      setPreset(pr);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
    if (used) clearParams();
  }, [route, reduce, pasteClipboard]);

  // 第一次加任务、页面从空的变成列表时，输入框换了一个，把焦点交给新的
  const firstMode = useRef(mode);
  useEffect(() => {
    if (mode !== firstMode.current) requestAnimationFrame(() => inputRef.current?.focus());
  }, [mode]);

  // 窄窗口：Esc 收起详情浮卡
  useEffect(() => {
    if (wide || !sheet) return;
    const f = (e: globalThis.KeyboardEvent) => e.key === "Escape" && setSheet(false);
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, [wide, sheet]);

  // 页面级 ⌘V：没在输入框或弹窗里时，直接粘贴剪贴板链接到下载输入框
  useEffect(() => {
    const f = (e: globalThis.KeyboardEvent) => {
      if (!modKey(e) || e.key.toLowerCase() !== "v" || e.shiftKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select, [contenteditable], dialog, [popover], [role=menu]")) return;
      if (getDialog() !== null) return;
      e.preventDefault();
      pasteClipboard();
    };
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, [pasteClipboard]);

  const submitBatch = async () => {
    if (!batchUrls.length || batchBusy) return;
    setBatchBusy(true);
    let ok = 0;
    let bad = 0;
    let lastId: number | null = null;
    try {
      for (const rawUrl of batchUrls) {
        const d = detect(rawUrl);
        if (!d || d.unsupported) {
          bad++;
          continue;
        }
        try {
          const j = await addJob({
            url: d.url,
            ...FMT[fmt].req,
            preset: preset || null,
            origin: "ui",
            clip_range: power.clipRange.trim() || null,
            section: parseSectionInput(power.clipRange, power.clipPrecise),
            engine_override: power.engine !== "auto" ? power.engine : null,
            embed_subs: power.embedSubs,
            sponsorblock: power.sponsorblock,
            live_from_start: power.liveFromStart,
          });
          if (power.postAction) {
            window.dispatchEvent(
              new CustomEvent("sdown-register-post-dl", {
                detail: { jobId: j.id, action: power.postAction },
              }),
            );
          }
          ok++;
          lastId = j.id;
        } catch {
          bad++;
        }
      }
      setBatchUrls([]);
      if (ok > 0) {
        const activePost = power.postAction;
        setPreset("");
        setPower(EMPTY_POWER);
        setTab("run");
        if (lastId != null) setSel(lastId);
        colRef.current?.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
        notify(
          `已批量加入 ${ok} 个下载任务`,
          activePost ? POST_DL_META[activePost].toast : bad > 0 ? `另有 ${bad} 条无法识别或不支持` : undefined,
        );
      } else {
        notify("没有可加入的链接", "请检查链接格式或在「视频号与嗅探」里打开");
      }
    } finally {
      setBatchBusy(false);
    }
  };

  const effectiveExistingAsset = probe?.existingAsset ?? localExistingAsset;
  const effectiveTimestampSec =
    (probe?.timestampSec != null && probe.timestampSec > 0 ? probe.timestampSec : null) ?? clientTimestampSec;
  const showPrecard =
    !!detInput &&
    !detInput.unsupported &&
    batchUrls.length < 2 &&
    dismissedPrecardUrl !== detInput.url &&
    !!(
      effectiveExistingAsset ||
      (effectiveTimestampSec != null && effectiveTimestampSec > 0) ||
      probe?.title ||
      probe?.thumb ||
      (probe?.duration != null && probe.duration > 0) ||
      (probe?.estSizeMb != null && probe.estSizeMb > 0)
    );

  const composer = (
    <Composer
      value={url}
      onChange={setUrl}
      fmt={fmt}
      onFmt={setFmt}
      preset={preset}
      onPreset={setPreset}
      power={power}
      onPower={setPower}
      busy={busy}
      probing={probing && !showPrecard}
      sanitizedTick={sanitizedTick}
      onSubmit={() => submit(url)}
      onPaste={pasteClipboard}
      onBatchUrls={setBatchUrls}
      inputRef={inputRef}
      autoFocus={mode === "empty"}
    />
  );

  const preCard = (
    <AnimatePresence>
      {showPrecard && detInput && (
        <LinkIntentCard
          key="precard"
          url={cleanInput}
          det={detInput}
          probe={probe}
          existingAsset={effectiveExistingAsset}
          timestampSec={effectiveTimestampSec}
          busy={busy}
          onQuickLook={(assetId) => {
            window.dispatchEvent(new CustomEvent("sdown-quicklook", { detail: { assetId } }));
          }}
          onRedownload={() => submit(url)}
          onDownloadSlice={(clipRangeValue) => {
            const nextPower = { ...power, clipRange: clipRangeValue };
            setPower(nextPower);
            submit(url, { powerOverride: { clipRange: clipRangeValue } });
          }}
          onDownloadFull={() => {
            const nextPower = { ...power, clipRange: "" };
            setPower(nextPower);
            submit(url, { powerOverride: { clipRange: "" } });
          }}
          onDismiss={() => setDismissedPrecardUrl(detInput.url)}
        />
      )}
    </AnimatePresence>
  );

  const clipCard = (
    <AnimatePresence>
      {batchUrls.length >= 2 && (
        <motion.div
          key="batch"
          className="cp-suggest"
          role="status"
          initial={{ opacity: 0, ...(reduce ? {} : { transform: "translateY(8px)" }) }}
          animate={{ opacity: 1, ...(reduce ? {} : { transform: "translateY(0px)" }) }}
          exit={{ opacity: 0, ...(reduce ? {} : { transform: "translateY(8px)" }), transition: { duration: 0.15, ease: EASE } }}
          transition={{ duration: 0.2, ease: EASE }}
        >
          <span className="ico">
            <Icon icon={PlayListIcon} size={15} />
            <i className="cp-suggest-dot" aria-hidden="true" />
          </span>
          <span className="k">检测到 {batchUrls.length} 个链接</span>
          <span className="t" style={{ pointerEvents: "none" }}>
            {bare(batchUrls[0])} 等
          </span>
          <Button size="sm" variant="primary" className="cp-pill" loading={batchBusy} onClick={submitBatch}>
            全部加入下载
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={batchBusy}
            onClick={() => {
              setUrl(batchUrls[0]);
              setBatchUrls([]);
              requestAnimationFrame(() => inputRef.current?.focus());
            }}
          >
            仅留第 1 个
          </Button>
          <IconButton icon={Cancel01Icon} label={t("不用了")} size="sm" onClick={() => setBatchUrls([])} />
        </motion.div>
      )}
      {clip && batchUrls.length < 2 && !cleanInput && (
        <ClipCard
          key="clip"
          url={clip}
          onDownload={() => {
            const u = clip;
            setClip(null);
            submit(u, { fromClip: true });
          }}
          onFill={() => {
            const sanitized = sanitizeMessyPaste(clip);
            setUrl(sanitized ? sanitized.cleanUrl : clip);
            if (sanitized?.wasMessy) setSanitizedTick((n) => n + 1);
            setClip(null);
            requestAnimationFrame(() => inputRef.current?.focus());
          }}
          onDismiss={() => setClip(null)}
        />
      )}
    </AnimatePresence>
  );

  // 取消确认弹窗退场时还要显示原来那个任务，不能跟着变空（退场规则 1.4 第 7 条）
  const lastCancel = useRef<Job | null>(null);
  if (cancelling) lastCancel.current = cancelling;
  const cj = lastCancel.current;
  // 录直播：取消 = 不要了，录到的删掉；想留下就「停止并保存」
  const cjRec = !!cj && recBusy(cj);
  const cancelDialog = (
    <AlertDialog
      className="cp"
      open={!!cancelling}
      onOpenChange={(o) => !o && setCancelling(null)}
      title={cjRec ? t("取消这次录制？") : t("取消这个下载？")}
      description={cj?.title}
      confirmLabel={cjRec ? t("取消录制") : t("取消下载")}
      cancelLabel={cjRec ? t("继续录") : t("继续下载")}
      danger
      onConfirm={() => {
        if (cj) jobAction(cj.id, "cancel").then((ok) => ok && notify(cjRec ? t("已取消录制") : t("已取消下载"), cj.title));
      }}
    >
      <p className="cp-dlg-p">
        {cjRec
          ? t("已经录的{size}会被删掉。想留下录到的部分，点「停止并保存」。", { size: mb(cj.got) })
          : cj && cj.got > 0
            ? t("已经下载的{size}会被删掉。想以后继续下，可以点「暂停」。", { size: mb(cj.got) })
            : t("想以后继续下，可以点「暂停」。")}
      </p>
    </AlertDialog>
  );

  // 第一次画的时候不做淡入；之后空页面和列表互相换的时候淡入 200ms，避免突然跳（配方 1.10「避免突兀变化」）
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
  }, []);
  const fadeIn = mounted.current ? { opacity: 0 } : false;

  if (mode === "empty")
    return (
      <motion.main key="empty" ref={mainRef} className="cp-main solo" initial={fadeIn} animate={{ opacity: 1 }} transition={{ duration: 0.2, ease: EASE }}>
        <div className="cp-empty" data-tauri-drag-region>
          <div className="cp-empty-in">
            <EngineOrb size={52} state={busy ? "download" : clip || showPrecard ? "sniff" : undefined} interactive className="cp-empty-orb" />
            <h2>{t("粘贴链接，开始下载")}</h2>
            <p>{t("YouTube、B 站、X、抖音等上千个网站都可以，M3U8 和直链也行")}</p>
            <div className="cp-empty-clip">{clipCard}</div>
            {preCard}
            {composer}
            <div className="cp-tries" aria-label={t("试试这些链接")}>
              {TRIES.map((x) => (
                <button
                  key={x.url}
                  className="cp-try"
                  title={x.url}
                  onClick={() => {
                    setUrl(x.url);
                    requestAnimationFrame(() => inputRef.current?.focus());
                  }}
                >
                  {x.site ? <SiteIcon site={x.site} size={13} /> : x.icon ? <Icon icon={x.icon} size={14} /> : null}
                  {tAny(x.label)}
                </button>
              ))}
            </div>
            <div className="foot">{t("装好浏览器插件以后，也可以在网页上直接点视频的「下载」")}</div>
          </div>
        </div>
        {cancelDialog}
      </motion.main>
    );

  /* ---------------- 有任务：列表 ---------------- */

  // 录着的直播不算（「全部暂停」不动它，后端也不让暂停）
  const act = lists.run.filter((j) => isActive(j) && !j.choose && !recBusy(j));
  const allPaused = act.length > 0 && act.every((j) => j.state === "pause");
  const running = all.filter((j) => j.state === "run");
  const speed = running.reduce((s, j) => s + (j.phase === "dl" ? j.speed : 0), 0);
  const sub = running.length
    ? t("{n}个下载中 · {speed} MB/s", { n: running.length, speed: decimal(speed, 1) })
    : act.length
      ? allPaused
        ? t("全部暂停了")
        : t("{n}个等着下载", { n: act.length })
      : "";
  const conc = settings?.concurrency ?? 3;

  /** 清空已完成的（done）或失败的（fail）：按固定的键判断，提示文字整句翻译 */
  const clearAll = (L: Job[], which: "done" | "fail") => {
    Promise.all(L.map((j) => jobAction(j.id, "remove"))).then((r) => {
      const n = r.filter(Boolean).length;
      if (!n) return;
      if (which === "done") notify(t("已清空{n}个已完成的下载", { n }), t("文件还在，素材库里也还有"));
      else notify(t("已清空{n}个失败的下载", { n }));
    });
  };

  const empty = {
    run: { icon: Download04Icon, title: t("没有进行中的下载"), text: t("在下面粘贴链接，或者在浏览器里点视频上的「下载」") },
    done: { icon: CheckmarkCircle02Icon, title: t("还没有下载完成的"), text: t("下载完成的会出现在这里，同时放进素材库") },
    fail: { icon: AlertCircleIcon, title: t("没有失败的下载"), text: t("下载出了问题会在这里说明原因") },
  }[tab];

  return (
    <motion.main key="list" ref={mainRef} className={`cp-main${wide && selected ? "" : " solo"}`} initial={fadeIn} animate={{ opacity: 1 }} transition={{ duration: 0.2, ease: EASE }}>
      <div className="cp-listwrap">
        <div className="cp-col" ref={colRef}>
          <Topbar
            title={t("下载§侧栏、顶栏里的页面名（Downloads）")}
            sub={sub}
            mid={
              <SegmentedControl
                aria-label={t("下载列表")}
                size="sm"
                value={tab}
                onChange={(v) => setTab(v as Tab)}
                options={[
                  { value: "run", label: t("进行中"), count: lists.run.length || undefined },
                  { value: "done", label: t("已完成"), count: lists.done.length || undefined },
                  { value: "fail", label: t("失败"), count: lists.fail.length || undefined },
                ]}
              />
            }
            end={
              <>
                <Tooltip content={allPaused ? t("全部继续") : t("全部暂停")}>
                  <button
                    className="cp-round"
                    aria-label={allPaused ? t("全部继续") : t("全部暂停")}
                    disabled={!act.length}
                    onClick={() => invoke(allPaused ? "resume_all" : "pause_all").catch((e) => notify(t("没有完成"), errText(e)))}
                  >
                    <IconSwap k={allPaused ? "play" : "pause"}>
                      <Icon icon={allPaused ? PlayIcon : PauseIcon} size={15} />
                    </IconSwap>
                  </button>
                </Tooltip>
                <DropdownMenu
                  align="end"
                  aria-label={t("下载的更多操作")}
                  items={[
                    {
                      label: t("同时下载{n}个", { n: conc }),
                      icon: Download04Icon,
                      submenu: [1, 2, 3, 4, 5, 6].map((n) => ({ label: t("{n}个§「同时下载几个」子菜单里的一项", { n }), checked: n === conc, onSelect: () => setSettings({ concurrency: n }) })),
                    },
                    ...(lists.done.length ? [{ label: t("清空已完成"), icon: Delete02Icon, divider: true, onSelect: () => clearAll(lists.done, "done") }] : []),
                    ...(lists.fail.length ? [{ label: t("清空失败的"), icon: Delete02Icon, divider: !lists.done.length, onSelect: () => setClearingFail(true) }] : []),
                    { label: t("下载设置"), icon: Settings02Icon, divider: true, onSelect: () => openDialog("settings") },
                  ]}
                  trigger={({ triggerProps }) => (
                    <button className="cp-round" aria-label={t("更多")} {...triggerProps}>
                      <Icon icon={MoreHorizontalIcon} size={16} />
                    </button>
                  )}
                />
              </>
            }
          />
          {loginBanners.length > 0 && (
            <div className="cp-login-agg-stack" aria-label="同站点待登录汇总">
              <AnimatePresence initial={false}>
                {loginBanners.map((g) => {
                  const waitingJob = g.jobs.find((j) => !!wait[j.id]);
                  const isWaiting = !!waitingJob;
                  const siteName = tAny(g.site);
                  return (
                    <motion.div
                      key={g.key}
                      className="cp-login-agg"
                      data-tone={isWaiting ? "wait" : "warn"}
                      initial={{ opacity: 0, ...(reduce ? {} : { y: -6 }) }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, ...(reduce ? {} : { y: -6 }), transition: { duration: 0.14, ease: EASE } }}
                      transition={{ duration: 0.2, ease: EASE }}
                    >
                      <span className="ico" aria-hidden="true">
                        {isWaiting ? <Spinner size={15} /> : <SiteIcon site={g.icon} size={18} />}
                      </span>
                      <div className="copy">
                        <b>
                          {isWaiting
                            ? `正在等待完成${siteName}${g.kind === "verify" ? "验证" : "登录"}…`
                            : `${g.jobs.length} 个任务等待${g.kind === "verify" ? "验证" : "登录"}${siteName}`}
                        </b>
                        <small>
                          {g.key === "yuanbao"
                            ? `微信扫码登录一次腾讯元宝后，下方 ${g.jobs.length} 个视频号任务将全部自动继续下载`
                            : `完成一次后，下方 ${g.jobs.length} 个任务将全部自动继续下载`}
                        </small>
                      </div>
                      <div className="acts">
                        {isWaiting ? (
                          <Button variant="ghost" size="sm" onClick={() => cancelLogin(waitingJob.id)}>
                            {t("取消")}
                          </Button>
                        ) : (
                          <Button variant="primary" size="sm" className="cp-pill" onClick={() => openLogin(g.jobs[0], g.kind)}>
                            {g.kind === "verify" ? `去验证${siteName}并继续` : `一键登录${siteName}并继续`}
                          </Button>
                        )}
                      </div>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </div>
          )}
          {list.length ? (
            <ul className="cp-jobs" role="listbox" aria-label={t("下载列表")} ref={listRef}>
              {/* 换页签时整个重来、不播进场（功能性数据不重播，配方 c1）；同一页签里的增删才有进退场和让位 */}
              <AnimatePresence key={tab} mode="popLayout" initial={false}>
                {list.map((j) => (
                  <JobRow
                    key={j.id}
                    job={j}
                    view={viewOf(j, !!wait[j.id])}
                    waitKind={wait[j.id]}
                    groupedLogin={groupedLoginIds.has(j.id)}
                    selected={selected?.id === j.id}
                    ahead={queueAhead(j, jobs)}
                    layoutOn={list.length <= 40}
                    minute={tab === "done" ? minute : 0}
                    onSelect={selectRow}
                    onKeyDown={onRowKey}
                    onAskCancel={askCancel}
                  />
                ))}
              </AnimatePresence>
            </ul>
          ) : (
            <div className="cp-listempty">
              <EmptyState bare tall icon={empty.icon} title={empty.title} text={empty.text} />
            </div>
          )}
        </div>
        <div className="cp-dock">
          {clipCard}
          {preCard}
          {composer}
        </div>
      </div>

      {selected && wide && (
        <aside className="cp-detail" aria-label={t("任务详情")}>
          <Detail job={selected} view={viewOf(selected, !!wait[selected.id])} onAskCancel={askCancel} instant={keyNav.current} />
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
            // 窄窗口的详情浮卡：从右边滑进来 200ms ease-out-quart，收起 150ms（配方 e1）；减少动效时只淡入淡出
            <motion.aside
              key="sheet"
              className="cp-detail float"
              aria-label={t("任务详情")}
              // MotionConfig 管不到写成字符串的 transform，减少动效要自己判断：只淡入淡出
              initial={reduce ? { opacity: 0 } : { transform: "translateX(110%)", opacity: 0 }}
              animate={{ ...(reduce ? {} : { transform: "translateX(0%)" }), opacity: 1, transition: { duration: 0.2, ease: [0.165, 0.84, 0.44, 1] } }}
              exit={{ ...(reduce ? {} : { transform: "translateX(110%)" }), opacity: 0, transition: { duration: 0.15, ease: EASE } }}
            >
              <Detail job={selected} view={viewOf(selected, !!wait[selected.id])} onAskCancel={askCancel} instant={keyNav.current} onClose={() => setSheet(false)} />
            </motion.aside>
          )}
        </AnimatePresence>
      )}
      {cancelDialog}
      <AlertDialog
        className="cp"
        open={clearingFail}
        onOpenChange={(o) => !o && setClearingFail(false)}
        title={t("清空失败的")}
        description={tAny("将从下载列表中移除 {n} 个失败的任务", { n: lists.fail.length })}
        confirmLabel={t("清空失败的")}
        cancelLabel={t("取消")}
        danger
        onConfirm={() => {
          setClearingFail(false);
          clearAll(lists.fail, "fail");
        }}
      >
        <p className="cp-dlg-p">{tAny("这些失败任务的记录与链接将被清空，不会影响已下载完成的素材。")}</p>
      </AlertDialog>
    </motion.main>
  );
}

/* ---------------- 剪贴板提示卡 ---------------- */

/** 复制了视频链接：贴在输入框上方。进 200ms、退 150ms、不弹跳（配方 h2）；15 秒后自己收起，鼠标停在上面时不收；
 *  又复制了新链接时原地换文字（150ms 淡入），不重播进场 */
function ClipCard({ url, onDownload, onFill, onDismiss }: { url: string; onDownload: () => void; onFill: () => void; onDismiss: () => void }) {
  const d = detect(url);
  // MotionConfig 管不到写成字符串的 transform，减少动效要自己判断：只淡入淡出
  const reduce = useReducedMotion();
  const shift = (px: number) => (reduce ? {} : { transform: `translateY(${px}px)` });
  const hover = useRef(false);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    let left = 15_000;
    let last = Date.now();
    const t = setInterval(() => {
      const now = Date.now();
      if (!hover.current && !document.hidden) left -= now - last;
      last = now;
      if (left <= 0) dismiss.current();
    }, 500);
    return () => clearInterval(t);
  }, [url]);
  return (
    <motion.div
      className="cp-suggest"
      role="status"
      initial={{ opacity: 0, ...shift(8) }}
      animate={{ opacity: 1, ...shift(0) }}
      exit={{ opacity: 0, ...shift(8), transition: { duration: 0.15, ease: EASE } }}
      transition={{ duration: 0.2, ease: EASE }}
      onPointerEnter={() => (hover.current = true)}
      onPointerLeave={() => (hover.current = false)}
    >
      <span className="ico">
        <SiteIcon site={d?.site ?? url} size={15} />
        <i className="cp-suggest-dot" aria-hidden="true" />
      </span>
      <span className="k">{t("你刚复制了")}</span>
      <motion.button key={url} className="t" title={t("填进输入框，先选格式再下载")} onClick={onFill} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.15 }}>
        {bare(url)}
      </motion.button>
      <Button size="sm" className="cp-pill" disabled={!d || d.unsupported} onClick={onDownload}>
        {t("下载")}
      </Button>
      <IconButton icon={Cancel01Icon} label={t("不用了")} size="sm" onClick={onDismiss} />
    </motion.div>
  );
}
