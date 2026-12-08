// 「视频号与嗅探」工作台：默认「微信视频号」，次标签「网页嗅探与录制」。
// 严格遵循 docs/design/README.md 与 docs/MOTION.md：中性近白、轻玻璃顶栏、近黑胶囊主按钮、零工程师黑话，同时兼容原生与 ?mock 预览。
import "./agent/agent.css";
import "./channels/channels.css";
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  EyeIcon,
  FileVideoIcon,
  Folder01Icon,
  Globe02Icon,
  Image01Icon,
  PlayIcon,
  RefreshIcon,
  SecurityCheckIcon,
  StopIcon,
  ViewOffSlashIcon,
} from "@hugeicons/core-free-icons";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { TextField } from "@/components/ui/text-field";
import { errText, invoke, native, reveal } from "@/lib/bridge";
import { bytes, clock } from "@/lib/format";
import { notify } from "@/lib/notify";
import { clearParams, go, useRoute } from "@/lib/route";
import { addJob, onEvent } from "@/lib/store";
import type { ImageBatchResult, SniffedImage, SniffedStream, SnifferStatus } from "@/lib/types";
import { Collapse, Icon, SiteIcon } from "@/parts";
import { EngineOrb, setCaptureLivePatch } from "@/parts/EngineOrb";
import { copyWithToast, openSiteLogin } from "@/shell/actions";
import { Topbar } from "@/shell/Topbar";

export type ChannelsSpec = {
  fileFormat: string;
  label: string;
  width: number;
  height: number;
  bitrate: number;
  size?: number | null;
  codingFormat: string;
};

export type ChannelsFeed = {
  id: string;
  title: string;
  author: string;
  cover?: string | null;
  durationMs: number;
  size?: number | null;
  url: string;
  urlToken: string;
  decodeKey?: string | null;
  encLen: number;
  specs: ChannelsSpec[];
  capturedAt: number;
  source: string;
};

type WxProxyStatus = {
  running: boolean;
  port: number;
  mode: "wechat" | "universal" | string;
  systemProxy: boolean;
  service: string;
  certPath: string;
  certTrusted: boolean;
  trustCmd: string;
  feedsCount: number;
  upstreamProxy?: string | null;
};

type YuanbaoStatus = {
  loggedIn: boolean;
  source: "login" | "manual" | "none" | string;
  hasManualCookie: boolean;
};

const WECHAT_CHANNELS_RE = /(?:^https?:\/\/)?(?:weixin\.qq\.com\/sph\/|channels\.weixin\.qq\.com\/(?:web|finder-preview)\/)/i;

function isWechatChannelsUrl(raw: string): boolean {
  return WECHAT_CHANNELS_RE.test(raw.trim());
}

const KIND_BADGE: Record<string, string> = {
  hls: "高清分片流",
  dash: "自适应流",
  mp4: "MP4 直链",
  audio: "音频流",
  mse: "网页播放流",
  webrtc: "实时音视频",
  canvas: "画布画面",
};

function fmtSecs(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function Capture() {
  const route = useRoute();
  const initialIncomingUrl = route.params.get("url")?.trim() || "";
  const initialTab =
    route.params.get("tab") === "desktop" || isWechatChannelsUrl(initialIncomingUrl)
      ? "desktop"
      : route.params.get("tab") === "web" || initialIncomingUrl
        ? "web"
        : "desktop";
  const [tab, setTab] = useState<"desktop" | "web">(initialTab);

  // ---------- 0. 微信视频号分享链接 · 腾讯元宝免代理直下 ----------
  const [ybStatus, setYbStatus] = useState<YuanbaoStatus | null>(null);
  const [shareUrl, setShareUrl] = useState(isWechatChannelsUrl(initialIncomingUrl) ? initialIncomingUrl : "");
  const [shareBusy, setShareBusy] = useState(false);
  const [showYbCookie, setShowYbCookie] = useState(false);
  const [ybCookieRaw, setYbCookieRaw] = useState("");
  const [ybCookieBusy, setYbCookieBusy] = useState(false);

  // ---------- 1. 微信视频号与桌面应用监听 ----------
  const [st, setSt] = useState<WxProxyStatus | null>(null);
  const [feeds, setFeeds] = useState<ChannelsFeed[]>([]);
  const [busy, setBusy] = useState(false);
  const [proxyMode, setProxyMode] = useState<"wechat" | "universal">("wechat");
  const [autoSysProxy, setAutoSysProxy] = useState(true);
  const [pickedSpec, setPickedSpec] = useState<Record<string, string>>({});
  const [brokenCovers, setBrokenCovers] = useState<Record<string, boolean>>({});
  const [showCertDetail, setShowCertDetail] = useState(false);
  const [showManual, setShowManual] = useState(false);

  const [manualTab, setManualTab] = useState<"file" | "url">("file");
  const [manualUrl, setManualUrl] = useState("");
  const [manualKey, setManualKey] = useState("");
  const [manualTitle, setManualTitle] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [localKey, setLocalKey] = useState("");
  const [manualBusy, setManualBusy] = useState(false);

  // ---------- 2. 网页嗅探与静默后台录制 ----------
  const [snUrl, setSnUrl] = useState("");
  const [snStatus, setSnStatus] = useState<SnifferStatus | null>(null);
  const [streams, setStreams] = useState<SniffedStream[]>([]);
  const [images, setImages] = useState<SniffedImage[]>([]);
  const [selImgs, setSelImgs] = useState<Record<string, boolean>>({});
  const [minWidth, setMinWidth] = useState<number>(0);
  const [imgBusy, setImgBusy] = useState(false);
  const [imgScanning, setImgScanning] = useState(false);
  const imgScanTimer = useRef<number | null>(null);
  const [brokenImgs, setBrokenImgs] = useState<Record<string, boolean>>({});
  const [snBusy, setSnBusy] = useState(false);
  const [silentAudio, setSilentAudio] = useState(true);
  const [recSaving, setRecSaving] = useState(false);

  const reloadYuanbao = useCallback(async () => {
    try {
      const s = await invoke<YuanbaoStatus>("yuanbao_status");
      setYbStatus(s);
    } catch {
      /* 非原生环境忽略 */
    }
  }, []);

  const reloadProxy = useCallback(async () => {
    try {
      const [status, list] = await Promise.all([
        invoke<WxProxyStatus>("wx_proxy_status"),
        invoke<ChannelsFeed[]>("wx_proxy_feeds"),
      ]);
      setSt(status);
      setProxyMode(status.mode === "universal" ? "universal" : "wechat");
      setFeeds(list);
      setCaptureLivePatch({ proxyRunning: !!status.running });
    } catch {
      /* 忽略未在 sdown 环境下的初始化错误 */
    }
  }, []);

  const loadSniffer = useCallback(async () => {
    try {
      const [s, list, imgs] = await Promise.all([
        invoke<SnifferStatus>("sniffer_status"),
        invoke<SniffedStream[]>("sniffer_streams"),
        invoke<SniffedImage[]>("sniffer_images"),
      ]);
      setSnStatus(s);
      setStreams(list);
      setImages(imgs);
      setSelImgs((prev) => {
        const next: Record<string, boolean> = {};
        for (const im of imgs) next[im.id] = prev[im.id] ?? true;
        return next;
      });
      setCaptureLivePatch({ snifferOpen: !!s.open, recording: !!s.recording });
    } catch {
      /* 忽略未在 sdown 环境下的初始化错误 */
    }
  }, []);

  // 同步外部跳转（例如从下载页带链接跳入 #/capture?tab=web&url=...&auto=1）
  useEffect(() => {
    const q = route.params.get("tab");
    const incomingUrl = route.params.get("url")?.trim() || "";
    const autoRaw = route.params.get("auto") ?? route.params.get("autoOpen");
    const shouldAuto = autoRaw === "1" || autoRaw === "true" || autoRaw === "";

    if (incomingUrl && isWechatChannelsUrl(incomingUrl)) {
      setTab("desktop");
      setShareUrl(incomingUrl);
      clearParams();
      if (q === "web") {
        notify("视频号分享链接需走「腾讯元宝直链」通道", "网页端会强制要求微信扫码无法播放，已为你切到上方直链解析区");
      }
      return;
    }

    if (q === "desktop" || q === "web") setTab(q);
    if (incomingUrl) {
      if (q !== "desktop") setTab("web");
      setSnUrl(incomingUrl);
      clearParams();
      if (shouldAuto) {
        setSnBusy(true);
        invoke<SnifferStatus>("sniffer_open", { url: incomingUrl, hidden: false })
          .then((nextSt) => {
            setSnStatus(nextSt);
            setCaptureLivePatch({ snifferOpen: !!nextSt.open, recording: !!nextSt.recording });
            void loadSniffer();
          })
          .catch((e) => notify("未能打开网页嗅探", errText(e)))
          .finally(() => setSnBusy(false));
      }
    }
  }, [route.params, loadSniffer]);

  useEffect(() => {
    if (snStatus?.open && snStatus.currentUrl) {
      setSnUrl((prev) => (prev.trim() ? prev : snStatus.currentUrl));
    }
  }, [snStatus?.open, snStatus?.currentUrl]);

  useEffect(() => {
    reloadYuanbao();
    return onEvent("login", (ev) => {
      if (ev.site === "yuanbao") void reloadYuanbao();
    });
  }, [reloadYuanbao]);

  useEffect(() => {
    reloadProxy();
    if (!native) return;
    let unlisten: (() => void) | null = null;
    let dead = false;
    listen<ChannelsFeed>("wx-feed", (ev) => {
      const item = ev.payload;
      setFeeds((prev) => [item, ...prev.filter((x) => x.id !== item.id)].slice(0, 100));
    })
      .then((u) => {
        if (dead) u();
        else unlisten = u;
      })
      .catch(() => undefined);
    return () => {
      dead = true;
      unlisten?.();
    };
  }, [reloadProxy]);

  useEffect(() => {
    loadSniffer();
    if (!native) return;
    let dead = false;
    const unsubs: (() => void)[] = [];
    Promise.all([
      listen<SnifferStatus>("sniffer-status", (ev) => {
        setSnStatus(ev.payload);
        setCaptureLivePatch({ snifferOpen: !!ev.payload?.open, recording: !!ev.payload?.recording });
      }),
      listen<SniffedStream>("sniffer-stream", (ev) => {
        const it = ev.payload;
        setStreams((prev) => [it, ...prev.filter((x) => x.id !== it.id)].slice(0, 120));
      }),
      listen<SniffedImage[]>("sniffer-images", (ev) => {
        if (imgScanTimer.current) {
          window.clearTimeout(imgScanTimer.current);
          imgScanTimer.current = null;
        }
        setImgScanning(false);
        setBrokenImgs({});
        const list = ev.payload || [];
        setImages(list);
        setSelImgs((prev) => {
          const next: Record<string, boolean> = {};
          for (const im of list) next[im.id] = prev[im.id] ?? true;
          return next;
        });
      }),
      listen<string>("sniffer-rec-error", (ev) => notify("录制提示", ev.payload)),
    ])
      .then((fns) => {
        if (dead) fns.forEach((f) => f());
        else unsubs.push(...fns);
      })
      .catch(() => undefined);
    return () => {
      dead = true;
      if (imgScanTimer.current) {
        window.clearTimeout(imgScanTimer.current);
        imgScanTimer.current = null;
      }
      unsubs.forEach((f) => f());
    };
  }, [loadSniffer]);

  // 录制时每秒刷新前端展示时长与体积（原生与 ?mock 均生效）
  useEffect(() => {
    if (!snStatus?.recording) return;
    const id = setInterval(() => {
      invoke<SnifferStatus>("sniffer_status")
        .then((s) => {
          setSnStatus(s);
          setCaptureLivePatch({ snifferOpen: !!s.open, recording: !!s.recording });
        })
        .catch(() => undefined);
    }, 1000);
    return () => clearInterval(id);
  }, [snStatus?.recording]);

  /* ---------------- 微信视频号操作 ---------------- */

  const toggleProxy = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (st?.running) {
        const next = await invoke<WxProxyStatus>("wx_proxy_stop");
        setSt(next);
        setCaptureLivePatch({ proxyRunning: !!next.running });
        notify("已停止监听", "系统网络连接已恢复原样");
      } else {
        const next = await invoke<WxProxyStatus>("wx_proxy_start", {
          port: 18888,
          setSystemProxy: autoSysProxy,
          mode: proxyMode,
        });
        setSt(next);
        setCaptureLivePatch({ proxyRunning: !!next.running });
        const list = await invoke<ChannelsFeed[]>("wx_proxy_feeds").catch(() => null);
        if (list) setFeeds(list);
        if (!next.certTrusted) {
          notify(
            "已开启监听 · 还差一步证书信任",
            "请点页面上的「复制安装命令」完成首次信任，即可识别加密视频流",
          );
        } else {
          notify(
            proxyMode === "universal" ? "已开始监听桌面音视频" : "已开始监听微信视频号",
            "现在去微信电脑版点开任意视频号播放，原画会自动出现在列表里",
          );
        }
      }
    } catch (e) {
      notify("未能切换监听状态", errText(e));
    } finally {
      setBusy(false);
    }
  };

  const downloadFeed = async (f: ChannelsFeed) => {
    const spec = pickedSpec[f.id] || f.specs[0]?.fileFormat || null;
    try {
      const job = await invoke<{ id: number }>("wx_download_feed", { feedId: f.id, specFormat: spec });
      notify("已开始下载原画", f.decodeKey ? "下载完成后将自动解密并存入素材库" : f.title);
      go("downloads", { t: job.id });
    } catch (e) {
      notify("未能开始下载", errText(e));
    }
  };

  const clearFeeds = async () => {
    await invoke("wx_proxy_clear").catch(() => undefined);
    setFeeds([]);
    setBrokenCovers({});
  };

  const submitManualUrl = async () => {
    if (manualBusy) return;
    if (!manualUrl.trim()) {
      notify("请粘贴视频流链接");
      return;
    }
    setManualBusy(true);
    try {
      const job = await invoke<{ id: number }>("wx_decrypt_manual", {
        url: manualUrl.trim(),
        decodeKey: manualKey.trim(),
        title: manualTitle.trim() || null,
      });
      setManualUrl("");
      setManualKey("");
      setManualTitle("");
      notify("已加入下载并自动解密");
      go("downloads", { t: job.id });
    } catch (e) {
      notify("未能添加任务", errText(e));
    } finally {
      setManualBusy(false);
    }
  };

  const submitLocalDecrypt = async () => {
    if (manualBusy) return;
    if (!localPath.trim() || !localKey.trim()) {
      notify("请选择缓存文件并填写解密密钥");
      return;
    }
    setManualBusy(true);
    try {
      const out = await invoke<string>("wx_decrypt_local_file", { inputPath: localPath.trim(), decodeKey: localKey.trim() });
      notify("已解密并存入素材库", out, { label: "在访达显示", run: () => reveal(out) });
      setLocalPath("");
      setLocalKey("");
    } catch (e) {
      notify("解密未完成", errText(e));
    } finally {
      setManualBusy(false);
    }
  };

  /* ---------------- 腾讯元宝直链解析与 Cookie 管理 ---------------- */

  const startYuanbaoLogin = async () => {
    await openSiteLogin({ site: "yuanbao" });
  };

  const submitShareDownload = async () => {
    if (shareBusy) return;
    const raw = shareUrl.trim();
    const matched = raw.match(/https?:\/\/[^\s]+/i)?.[0] ?? raw;
    if (!matched) {
      notify("请先粘贴微信视频号分享链接", "例如 https://weixin.qq.com/sph/...");
      return;
    }
    if (!isWechatChannelsUrl(matched)) {
      notify("这不是微信视频号分享链接", "已支持 https://weixin.qq.com/sph/... 链接");
      return;
    }
    if (!ybStatus?.loggedIn) {
      notify("请先微信扫码登录一次腾讯元宝", "登录完成后系统会自动开始解析并下载");
      try {
        const j = await addJob({ url: matched, origin: "ui" });
        await invoke("login_open", { site: "yuanbao", jobId: j.id, kind: "login" });
        go("downloads", { t: j.id });
      } catch (e) {
        notify("未能打开腾讯元宝登录", errText(e));
      }
      return;
    }
    setShareBusy(true);
    try {
      const j = await addJob({ url: matched, origin: "ui" });
      setShareUrl("");
      notify("已通过腾讯元宝开始解析并下载", "完成后自动存入素材库");
      go("downloads", { t: j.id });
    } catch (e) {
      notify("未能添加视频号下载任务", errText(e));
    } finally {
      setShareBusy(false);
    }
  };

  const saveManualYuanbaoCookie = async () => {
    if (ybCookieBusy) return;
    if (!ybCookieRaw.trim()) {
      notify("请先粘贴腾讯元宝 Cookie");
      return;
    }
    setYbCookieBusy(true);
    try {
      const res = await invoke<{ loggedIn: boolean; retried: number }>("yuanbao_save_cookie", { raw: ybCookieRaw.trim() });
      setYbCookieRaw("");
      setShowYbCookie(false);
      await reloadYuanbao();
      notify(
        "已保存腾讯元宝 Cookie",
        res.retried > 0 ? `已自动重试 ${res.retried} 个等待中的视频号任务` : "现在可直接粘贴视频号分享链接下载原画 MP4",
      );
    } catch (e) {
      notify("Cookie 格式未通过校验", errText(e));
    } finally {
      setYbCookieBusy(false);
    }
  };

  const clearManualYuanbaoCookie = async () => {
    try {
      await invoke("yuanbao_clear_cookie");
      await reloadYuanbao();
      notify("已清除手动保存的元宝 Cookie");
    } catch (e) {
      notify("清除失败", errText(e));
    }
  };

  /* ---------------- 网页嗅探与录制操作 ---------------- */

  const openSniffer = async (hidden = false) => {
    if (snBusy) return;
    const u = snUrl.trim();
    if (!u) {
      notify("请先输入或粘贴网页地址");
      return;
    }
    if (isWechatChannelsUrl(u)) {
      setTab("desktop");
      setShareUrl(u);
      notify(
        "视频号分享链接无需网页嗅探",
        "微信网页端会强制扫码且无法播放，已切到「腾讯元宝免代理直下」通道，一键即可下原画 MP4",
      );
      return;
    }
    setSnBusy(true);
    try {
      const next = await invoke<SnifferStatus>("sniffer_open", { url: u, hidden });
      setSnStatus(next);
      setCaptureLivePatch({ snifferOpen: !!next.open, recording: !!next.recording });
      await loadSniffer();
      if (hidden) {
        notify("已在后台打开网页", "网页开始播放后可随时静默录制");
      }
    } catch (e) {
      notify("未能打开网页嗅探", errText(e));
    } finally {
      setSnBusy(false);
    }
  };

  const toggleSnifferVisible = async () => {
    if (!snStatus?.open) return;
    try {
      const next = await invoke<SnifferStatus>("sniffer_toggle_visibility", { hidden: !snStatus.hidden });
      setSnStatus(next);
    } catch (e) {
      notify("切换窗口失败", errText(e));
    }
  };

  const closeSniffer = async () => {
    try {
      const next = await invoke<SnifferStatus>("sniffer_close");
      setSnStatus(next);
      setCaptureLivePatch({ snifferOpen: !!next.open, recording: !!next.recording });
    } catch (e) {
      notify("关闭窗口失败", errText(e));
    }
  };

  const startBgRecord = async (hideWindow = true) => {
    try {
      if (!snStatus?.open) {
        const u = snUrl.trim();
        if (!u) {
          notify("请先输入网页地址并打开播放");
          return;
        }
        if (isWechatChannelsUrl(u)) {
          setTab("desktop");
          setShareUrl(u);
          notify("视频号分享链接无需网页录制", "已切到「腾讯元宝免代理直下」通道，登录元宝后可直接下载无水印原画 MP4");
          return;
        }
        const opened = await invoke<SnifferStatus>("sniffer_open", { url: u, hidden: false });
        setSnStatus(opened);
      }
      const next = await invoke<SnifferStatus>("sniffer_record_start", { hideWindow, silentSpeakers: silentAudio });
      setSnStatus(next);
      setCaptureLivePatch({ snifferOpen: !!next.open, recording: !!next.recording });
      notify("已开始静默后台录制", "录制期间不会打扰你的屏幕与扬声器，完成后点「停止并保存」即可");
    } catch (e) {
      notify("未能开始后台录制", errText(e));
    }
  };

  const stopBgRecord = async () => {
    if (recSaving) return;
    setRecSaving(true);
    try {
      const saved = await invoke<string>("sniffer_record_stop", { closeBrowser: true });
      notify("录制已保存为 MP4 并放入素材库", saved, { label: "在访达显示", run: () => reveal(saved) });
      await loadSniffer();
    } catch (e) {
      notify("保存录制失败", errText(e));
    } finally {
      setRecSaving(false);
    }
  };

  const downloadSniffedStream = async (item: SniffedStream) => {
    if (item.kind === "mse" || item.kind === "webrtc" || item.kind === "canvas") {
      await startBgRecord(true);
      return;
    }
    try {
      const job = await invoke<{ id: number }>("sniffer_download_stream", { streamId: item.id });
      notify("已加入下载", item.title);
      go("downloads", { t: job.id });
    } catch (e) {
      notify("未能开始下载", errText(e));
    }
  };

  const clearSniffed = async () => {
    await invoke("sniffer_clear").catch(() => undefined);
    setStreams([]);
    setImages([]);
    setSelImgs({});
    setBrokenImgs({});
  };

  const scanPageImages = async () => {
    if (imgScanning) return;
    setImgScanning(true);
    if (imgScanTimer.current) window.clearTimeout(imgScanTimer.current);
    imgScanTimer.current = window.setTimeout(() => {
      setImgScanning(false);
      imgScanTimer.current = null;
    }, 5000);
    try {
      await invoke("sniffer_scan_images");
      const imgs = await invoke<SniffedImage[]>("sniffer_images").catch(() => null);
      if (imgs) {
        if (imgScanTimer.current) {
          window.clearTimeout(imgScanTimer.current);
          imgScanTimer.current = null;
        }
        setImgScanning(false);
        setImages(imgs);
        setSelImgs((prev) => {
          const next: Record<string, boolean> = {};
          for (const im of imgs) next[im.id] = prev[im.id] ?? true;
          return next;
        });
      }
      notify("已扫描本页高清原图", "自动去除缩略图裁切参数，提取无压缩大图");
    } catch (e) {
      if (imgScanTimer.current) {
        window.clearTimeout(imgScanTimer.current);
        imgScanTimer.current = null;
      }
      setImgScanning(false);
      notify("扫描原图失败", errText(e));
    }
  };

  const visibleImages = images.filter((im) => minWidth === 0 || Math.max(im.width, im.height) >= minWidth || im.width === 0);
  const pickedImgIds = visibleImages.filter((im) => selImgs[im.id] !== false).map((im) => im.id);

  const downloadPickedImages = async () => {
    if (imgBusy) return;
    if (pickedImgIds.length === 0) {
      notify("请至少勾选 1 张图片");
      return;
    }
    setImgBusy(true);
    try {
      const res = await invoke<ImageBatchResult>("sniffer_download_images", { imageIds: pickedImgIds });
      notify(`已保存 ${res.saved} 张高清原图到素材库`, res.dir, { label: "在访达显示", run: () => reveal(res.dir) });
    } catch (e) {
      notify("保存图片失败", errText(e));
    } finally {
      setImgBusy(false);
    }
  };

  const running = !!st?.running;
  const liveRec = !!snStatus?.recording;

  const topSub = liveRec
    ? `静默录制中 · ${fmtSecs(snStatus!.recSecs)} · ${bytes(snStatus!.recBytes) || "0 MB"}`
    : running
      ? `正在监听视频号${feeds.length ? ` · 已发现 ${feeds.length} 条` : ""}`
      : snStatus?.open
        ? `网页嗅探已开启${snStatus.hidden ? " · 后台运行" : ""}`
        : "";

  return (
    <main className="cp-main solo">
      <div className="cp-col cp-page">
        <Topbar
          title="视频号与嗅探"
          sub={topSub}
          mid={
            <SegmentedControl
              size="sm"
              aria-label="捕获方式"
              value={tab}
              onChange={(v) => setTab(v as "desktop" | "web")}
              options={[
                { value: "desktop", label: "微信视频号", count: feeds.length || undefined },
                { value: "web", label: "网页嗅探与录制", count: streams.length || undefined },
              ]}
            />
          }
        />

        <div className="cp-page-in sd-cap-wrap">
          {tab === "desktop" ? (
            <div className="sd-cap-stack">
              {/* 0. 方式一：微信视频号分享链接 · 腾讯元宝免代理直下（推荐） */}
              <section className="cp-pane sd-wx-hero sd-yb-hero">
                <div className="sd-wx-hero-top">
                  <div className="sd-yb-badge-ico" aria-hidden="true">
                    <SiteIcon site="yuanbao" size={22} />
                  </div>
                  <div className="sd-wx-hero-copy">
                    <div className="sd-yb-title-row">
                      <h2>粘贴视频号分享链接 · 腾讯元宝免代理直下</h2>
                      <span className="sd-yb-pill" data-on={ybStatus?.loggedIn ? "true" : "false"}>
                        {ybStatus?.loggedIn
                          ? ybStatus.source === "manual"
                            ? "元宝 Cookie 已就绪"
                            : "腾讯元宝已登录"
                          : "待登录腾讯元宝"}
                      </span>
                    </div>
                    <p>
                      无需安装证书或改动系统代理。用微信扫码登录一次腾讯元宝后，在首页下载框或下方直接粘贴{" "}
                      <code>weixin.qq.com/sph/...</code> 即可直下无水印原画 MP4。
                    </p>
                  </div>
                  <div className="sd-wx-hero-act">
                    <Button
                      size="sm"
                      className="cp-pill"
                      variant={ybStatus?.loggedIn ? "secondary" : "primary"}
                      icon={<Icon icon={ybStatus?.loggedIn ? CheckmarkCircle02Icon : Globe02Icon} size={14} />}
                      onClick={startYuanbaoLogin}
                    >
                      {ybStatus?.loggedIn ? "重新登录元宝" : "扫码登录腾讯元宝"}
                    </Button>
                  </div>
                </div>

                <div className="sd-sn-bar">
                  <TextField
                    value={shareUrl}
                    onChange={(e) => setShareUrl(e.target.value)}
                    placeholder="粘贴微信视频号分享链接（https://weixin.qq.com/sph/...）"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void submitShareDownload();
                    }}
                  />
                  <Button
                    size="sm"
                    className="cp-pill"
                    variant="primary"
                    loading={shareBusy}
                    icon={<Icon icon={Download04Icon} size={14} />}
                    onClick={submitShareDownload}
                  >
                    {ybStatus?.loggedIn ? "解析并下载" : "登录并下载"}
                  </Button>
                </div>

                <div className="sd-yb-foot">
                  <button
                    type="button"
                    className="cp-rawbtn"
                    aria-expanded={showYbCookie}
                    onClick={() => setShowYbCookie((v) => !v)}
                  >
                    <span>无法扫码？手动粘贴浏览器里的元宝 Cookie</span>
                    <Icon icon={ArrowDown01Icon} size={13} className="chev" />
                  </button>
                  {ybStatus?.hasManualCookie && (
                    <Button size="sm" variant="ghost" onClick={clearManualYuanbaoCookie}>
                      清除手动 Cookie
                    </Button>
                  )}
                </div>

                <Collapse open={showYbCookie}>
                  <div className="sd-yb-cookie-box">
                    <p>
                      在浏览器登录 <code>yuanbao.tencent.com</code> 后，按 F12 打开开发者工具 → Network → 复制任意请求头里的完整{" "}
                      <code>Cookie</code>（需包含 <code>hy_user</code> 与 <code>hy_token</code>），仅以 <code>0600</code> 权限保存在本机。
                    </p>
                    <div className="sd-sn-bar">
                      <TextField
                        value={ybCookieRaw}
                        onChange={(e) => setYbCookieRaw(e.target.value)}
                        placeholder="hy_source=web; hy_user=...; hy_token=..."
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void saveManualYuanbaoCookie();
                        }}
                      />
                      <Button
                        size="sm"
                        variant="secondary"
                        className="cp-pill"
                        loading={ybCookieBusy}
                        onClick={saveManualYuanbaoCookie}
                      >
                        保存 Cookie
                      </Button>
                    </div>
                  </div>
                </Collapse>
              </section>

              {/* 1. 方式二：微信电脑版播放捕获代理 */}
              <section className="cp-pane sd-wx-hero">
                <div className="sd-wx-hero-top">
                  <EngineOrb size={38} state={running ? "sniff" : "idle"} interactive />
                  <div className="sd-wx-hero-copy">
                    <h2>方式二：在微信电脑版点开播放，自动捕获原画</h2>
                    <p>
                      适合在 Mac 微信内边刷边存（无需复制分享链接）。开启监听后打开微信电脑版播放视频号或小程序视频，原画内容会自动出现在下方列表；关闭监听或退出 sdown 时自动恢复系统网络。
                    </p>
                  </div>
                  <div className="sd-wx-hero-act">
                    <Button
                      size="sm"
                      className="cp-pill"
                      variant={running ? "secondary" : "primary"}
                      loading={busy}
                      icon={<Icon icon={running ? StopIcon : PlayIcon} size={14} />}
                      onClick={toggleProxy}
                    >
                      {running ? "停止监听" : "开始监听视频号"}
                    </Button>
                  </div>
                </div>

                <div className="sd-wx-scope-bar">
                  <div className="scope-left">
                    <span className="lbl">监听范围</span>
                    <SegmentedControl
                      size="sm"
                      aria-label="监听范围"
                      value={proxyMode}
                      onChange={(v) => {
                        if (running) {
                          notify("请先停止监听再切换范围");
                          return;
                        }
                        setProxyMode(v as "wechat" | "universal");
                      }}
                      options={[
                        { value: "wechat", label: "仅微信视频号（推荐）" },
                        { value: "universal", label: "全部桌面应用" },
                      ]}
                    />
                  </div>
                  <div className="scope-right">
                    <Switch
                      size="sm"
                      label="开启时自动配置网络"
                      checked={autoSysProxy}
                      disabled={running}
                      onChange={(e) => setAutoSysProxy(e.target.checked)}
                    />
                  </div>
                </div>

                {st && !st.certTrusted && (
                  <div className="sd-wx-cert">
                    <div className="sd-wx-cert-bar">
                      <div className="meta">
                        <Icon icon={SecurityCheckIcon} size={15} />
                        <span>首次使用需信任一次本地安全证书，才能识别加密视频流</span>
                      </div>
                      <div className="acts">
                        <Button
                          size="sm"
                          variant="secondary"
                          className="cp-pill"
                          icon={<Icon icon={Copy01Icon} size={13} />}
                          onClick={() =>
                            copyWithToast(
                              st.trustCmd,
                              "已复制安装命令",
                              "打开「终端」粘贴运行并输入开机密码，完成后点「刷新」",
                            )
                          }
                        >
                          复制安装命令
                        </Button>
                        <Button size="sm" variant="ghost" onClick={reloadProxy}>
                          刷新
                        </Button>
                        <button
                          type="button"
                          className="cp-rawbtn"
                          aria-expanded={showCertDetail}
                          onClick={() => setShowCertDetail((v) => !v)}
                        >
                          <span>详情</span>
                          <Icon icon={ArrowDown01Icon} size={13} className="chev" />
                        </button>
                      </div>
                    </div>
                    <Collapse open={showCertDetail}>
                      <div className="sd-wx-cert-more">
                        <code className="sd-wx-cmd">{st.trustCmd}</code>
                        <div className="sd-wx-cert-foot">
                          <span>证书仅在本机生成与使用，不会上传任何流量。</span>
                          {st.certPath && (
                            <button type="button" className="cp-link" onClick={() => reveal(st.certPath)}>
                              在访达查看证书文件
                            </button>
                          )}
                        </div>
                      </div>
                    </Collapse>
                  </div>
                )}
              </section>

              {/* 2. 已捕获的视频号原画卡片列表 */}
              <section className="cp-sec">
                <div className="cp-sec-h">
                  <h2>发现的原画内容{feeds.length ? `（${feeds.length}）` : ""}</h2>
                  {feeds.length > 0 && (
                    <span className="end">
                      <Button size="sm" variant="ghost" icon={<Icon icon={Delete02Icon} size={14} />} onClick={clearFeeds}>
                        清空列表
                      </Button>
                    </span>
                  )}
                </div>

                {feeds.length === 0 ? (
                  <div className="cp-pane cp-pane-empty">
                    <EmptyState
                      bare
                      title={running ? "正在等待微信播放画面…" : "还没有捕获到视频号内容"}
                      text={
                        running
                          ? "打开微信电脑版，点开任意视频号视频或小程序播放，原画就会自动出现在这里。"
                          : "点上方「开始监听视频号」，再去微信里点开想保存的视频即可。"
                      }
                    />
                  </div>
                ) : (
                  <div className="sd-feed-cards">
                    {feeds.map((f) => {
                      const sel = pickedSpec[f.id] || f.specs[0]?.fileFormat || "";
                      const activeSpec = f.specs.find((sp) => sp.fileFormat === sel) ?? f.specs[0];
                      const feedSize = bytes(activeSpec?.size ?? f.size);
                      return (
                        <article className="sd-feed-card" key={f.id}>
                          <div className="cp-thumb">
                            {f.cover && !brokenCovers[f.id] ? (
                              <img
                                src={f.cover}
                                alt=""
                                referrerPolicy="no-referrer"
                                onError={() => setBrokenCovers((p) => (p[f.id] ? p : { ...p, [f.id]: true }))}
                              />
                            ) : (
                              <div className="sd-img-fallback" aria-hidden="true">
                                <SiteIcon site="wechat" size={18} />
                              </div>
                            )}
                            {f.durationMs > 0 && <span className="dur">{clock(f.durationMs / 1000)}</span>}
                          </div>

                          <div className="sd-feed-body">
                            <div className="sd-feed-title" title={f.title}>
                              {f.title}
                            </div>
                            <div className="sd-feed-meta">
                              <SiteIcon site="wechat" size={13} />
                              <span>{f.author || "微信视频号"}</span>
                              {feedSize && (
                                <>
                                  <span className="sep">·</span>
                                  <span>{feedSize}</span>
                                </>
                              )}
                              {f.decodeKey && (
                                <>
                                  <span className="sep">·</span>
                                  <span className="ok-hint">
                                    <Icon icon={CheckmarkCircle02Icon} size={12} />
                                    自动解密原画
                                  </span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="sd-feed-ops">
                            {f.specs.length > 1 ? (
                              <Select
                                size="sm"
                                aria-label="选择清晰度"
                                value={sel}
                                onChange={(v) => setPickedSpec((p) => ({ ...p, [f.id]: v }))}
                                options={f.specs.map((sp) => {
                                  const sz = bytes(sp.size);
                                  return {
                                    value: sp.fileFormat,
                                    label: sz ? `${sp.label} · ${sz}` : sp.label,
                                  };
                                })}
                              />
                            ) : activeSpec ? (
                              <span className="sd-spec-pill">{activeSpec.label}</span>
                            ) : null}
                            <Button
                              size="sm"
                              variant="primary"
                              className="cp-pill"
                              icon={<Icon icon={Download04Icon} size={14} />}
                              onClick={() => downloadFeed(f)}
                            >
                              下载原画
                            </Button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* 3. 安静的底部手动解密折叠入口 */}
              <section className="sd-manual-sec">
                <button
                  type="button"
                  className="sd-manual-toggle"
                  aria-expanded={showManual}
                  onClick={() => setShowManual((v) => !v)}
                >
                  <span>已有缓存文件或加密链接？手动解密入库</span>
                  <Icon icon={ArrowDown01Icon} size={14} className="chev" />
                </button>

                <Collapse open={showManual}>
                  <div className="cp-pane sd-wx-form">
                    <SegmentedControl
                      size="sm"
                      aria-label="手动解密方式"
                      value={manualTab}
                      onChange={(v) => setManualTab(v as "file" | "url")}
                      options={[
                        { value: "file", label: "解密本地缓存文件" },
                        { value: "url", label: "通过链接下载解密" },
                      ]}
                    />

                    {manualTab === "file" ? (
                      <>
                        <div className="sd-file-pick-row">
                          <TextField
                            size="sm"
                            label="本地缓存视频文件"
                            value={localPath}
                            onChange={(e) => setLocalPath(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.nativeEvent.isComposing) submitLocalDecrypt();
                            }}
                            placeholder="点击右侧在访达中选择加密的 MP4 文件"
                          />
                          <Button
                            size="sm"
                            variant="secondary"
                            className="cp-pill"
                            icon={<Icon icon={Folder01Icon} size={14} />}
                            onClick={() => {
                              invoke<string | null>("wx_pick_encrypted_file")
                                .then((p) => {
                                  if (p) setLocalPath(p);
                                })
                                .catch((e) => notify("选择文件失败", errText(e)));
                            }}
                          >
                            选择文件…
                          </Button>
                        </div>
                        <TextField
                          size="sm"
                          label="解密密钥"
                          value={localKey}
                          onChange={(e) => setLocalKey(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) submitLocalDecrypt();
                          }}
                          placeholder="输入对应视频的十进制密钥数字"
                        />
                        <div>
                          <Button size="sm" variant="primary" className="cp-pill" loading={manualBusy} onClick={submitLocalDecrypt}>
                            解密并存入素材库
                          </Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <TextField
                          size="sm"
                          label="视频流地址"
                          value={manualUrl}
                          onChange={(e) => setManualUrl(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) submitManualUrl();
                          }}
                          placeholder="https://finder.video.qq.com/..."
                        />
                        <TextField
                          size="sm"
                          label="解密密钥"
                          optional
                          value={manualKey}
                          onChange={(e) => setManualKey(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) submitManualUrl();
                          }}
                          placeholder="如为加密流请填入十进制密钥，普通视频流可留空"
                        />
                        <TextField
                          size="sm"
                          label="保存标题"
                          optional
                          value={manualTitle}
                          onChange={(e) => setManualTitle(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) submitManualUrl();
                          }}
                          placeholder="留空则自动生成标题"
                        />
                        <div>
                          <Button size="sm" variant="primary" className="cp-pill" loading={manualBusy} onClick={submitManualUrl}>
                            下载原画并入库
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                </Collapse>
              </section>
            </div>
          ) : (
            /* ---------------- Tab 2：网页嗅探与录制 ---------------- */
            <div className="sd-cap-stack">
              <section className="cp-pane sd-wx-ctl">
                <p className="sd-web-lead">
                  遇到复制不到直链、或需要登录播放的网页，在下方打开网页播放即可自动抓出视频流与整页高清原图。
                </p>

                <div className="sd-sn-bar">
                  <TextField
                    size="sm"
                    value={snUrl}
                    onChange={(e) => setSnUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) openSniffer(false);
                    }}
                    placeholder="输入或粘贴网页地址，例如 https://..."
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    className="cp-pill"
                    loading={snBusy}
                    icon={<Icon icon={Globe02Icon} size={14} />}
                    onClick={() => openSniffer(false)}
                  >
                    打开网页嗅探
                  </Button>
                  {liveRec ? (
                    <Button
                      size="sm"
                      variant="primary"
                      className="cp-pill"
                      loading={recSaving}
                      icon={<Icon icon={StopIcon} size={13} />}
                      onClick={stopBgRecord}
                    >
                      停止并保存 MP4
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="cp-pill"
                      icon={<Icon icon={ViewOffSlashIcon} size={14} />}
                      onClick={() => startBgRecord(true)}
                    >
                      静默后台录制
                    </Button>
                  )}
                </div>

                {snStatus?.open && (
                  <div className="sd-wx-row">
                    <div className="meta">
                      <span className="cp-live" data-rec={liveRec ? "true" : undefined} data-off={!liveRec || undefined} />
                      <span>
                        {liveRec
                          ? `正在静默后台录制 · ${fmtSecs(snStatus.recSecs)} · ${bytes(snStatus.recBytes) || "0 MB"}`
                          : `${snStatus.hidden ? "后台页面：" : "正在浏览："}${snStatus.currentTitle || snStatus.currentUrl}`}
                      </span>
                    </div>
                    <div className="acts">
                      <Button
                        size="sm"
                        variant="secondary"
                        className="cp-pill"
                        loading={imgScanning}
                        icon={<Icon icon={Image01Icon} size={13} />}
                        onClick={scanPageImages}
                      >
                        扫描本页原图
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Icon icon={snStatus.hidden ? EyeIcon : ViewOffSlashIcon} size={13} />}
                        onClick={toggleSnifferVisible}
                      >
                        {snStatus.hidden ? "显示窗口" : "隐藏窗口"}
                      </Button>
                      {!liveRec && (
                        <Button size="sm" variant="ghost" onClick={closeSniffer}>
                          关闭窗口
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                <div className="sd-wx-row">
                  <Switch
                    placement="end"
                    label="录制时静音本机扬声器"
                    description="后台独立采集完整原声，不影响你同时看别的视频或开会"
                    checked={silentAudio}
                    disabled={liveRec}
                    onChange={(e) => setSilentAudio(e.target.checked)}
                  />
                </div>

                {snStatus?.drmBlocked && snStatus.drmNotice && (
                  <div className="sd-drm-note">
                    <Icon icon={AlertCircleIcon} size={15} />
                    <span>{snStatus.drmNotice}</span>
                  </div>
                )}
              </section>

              {/* 捕获到的媒体流 */}
              <section className="cp-sec">
                <div className="cp-sec-h">
                  <h2>发现的视频与音频{streams.length ? `（${streams.length}）` : ""}</h2>
                  {streams.length > 0 && (
                    <span className="end">
                      <Button size="sm" variant="ghost" icon={<Icon icon={Delete02Icon} size={14} />} onClick={clearSniffed}>
                        清空
                      </Button>
                    </span>
                  )}
                </div>

                {streams.length === 0 ? (
                  <div className="cp-pane cp-pane-empty">
                    <EmptyState
                      bare
                      title="等待网页播放画面"
                      text="在上方输入网址打开网页并点击播放，抓到的视频流与音频会实时列在这里。"
                    />
                  </div>
                ) : (
                  <div className="cp-pane sd-wx-feeds">
                    {streams.map((s) => {
                      const isLiveMem = s.kind === "mse" || s.kind === "webrtc" || s.kind === "canvas";
                      const sz = bytes(s.size);
                      return (
                        <div className="sd-wx-feed" key={s.id}>
                          <div className="sd-stream-ico">
                            <Icon icon={FileVideoIcon} size={16} />
                          </div>
                          <div className="info">
                            <div className="title" title={s.title || s.url}>
                              {s.title || s.url}
                            </div>
                            <div className="sub">
                              <span className="sd-kind-tag">{KIND_BADGE[s.kind] ?? s.kind.toUpperCase()}</span>
                              {sz && <span>{sz}</span>}
                              {s.drm && <span style={{ color: "var(--warn)" }}>受版权加密保护</span>}
                              <span className="sd-url-trim">{s.pageUrl || s.url}</span>
                            </div>
                          </div>
                          <div className="ops">
                            <Button
                              size="sm"
                              className="cp-pill"
                              variant={isLiveMem ? "secondary" : "primary"}
                              disabled={s.drm}
                              icon={<Icon icon={isLiveMem ? ViewOffSlashIcon : Download04Icon} size={14} />}
                              onClick={() => downloadSniffedStream(s)}
                            >
                              {isLiveMem ? "静默后台录制" : "下载"}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* 整页高清原图网格 */}
              {(snStatus?.open || images.length > 0) && (
                <section className="cp-sec">
                  <div className="cp-sec-h">
                    <h2>整页高清原图（{visibleImages.length}）</h2>
                    <span className="end sd-img-acts">
                      <SegmentedControl
                        size="sm"
                        aria-label="尺寸筛选"
                        value={String(minWidth)}
                        onChange={(v) => setMinWidth(Number(v))}
                        options={[
                          { value: "0", label: "全部" },
                          { value: "600", label: "≥600px" },
                          { value: "1080", label: "≥1080px" },
                        ]}
                      />
                      <Button size="sm" variant="ghost" loading={imgScanning} icon={<Icon icon={RefreshIcon} size={13} />} onClick={scanPageImages}>
                        重新扫描
                      </Button>
                      {visibleImages.length > 0 && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              const allOn = pickedImgIds.length === visibleImages.length;
                              const next = { ...selImgs };
                              for (const im of visibleImages) next[im.id] = !allOn;
                              setSelImgs(next);
                            }}
                          >
                            {pickedImgIds.length === visibleImages.length ? "取消全选" : "全选"}
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            className="cp-pill"
                            loading={imgBusy}
                            icon={<Icon icon={Download04Icon} size={13} />}
                            onClick={downloadPickedImages}
                          >
                            保存选中（{pickedImgIds.length}）
                          </Button>
                        </>
                      )}
                    </span>
                  </div>

                  {visibleImages.length === 0 ? (
                    <div className="cp-pane cp-pane-empty">
                      <EmptyState
                        bare
                        title="点击「扫描本页原图」提取当前网页大图"
                        text="向下滚动加载完页面图片后点重新扫描，即可一键打包保存全部高清原图。"
                      />
                    </div>
                  ) : (
                    <div className="cp-pane sd-img-grid">
                      {visibleImages.map((im) => {
                        const checked = selImgs[im.id] !== false;
                        return (
                          <button
                            type="button"
                            key={im.id}
                            className="sd-img-card"
                            data-on={checked || undefined}
                            title={im.alt || im.origUrl}
                            onClick={() => setSelImgs((p) => ({ ...p, [im.id]: !checked }))}
                          >
                            <div className="sd-img-box">
                              {brokenImgs[im.id] ? (
                                <div className="sd-img-fallback" aria-label="预览受限，仍可保存原图">
                                  <Icon icon={Image01Icon} size={18} />
                                  <span>可保存原图</span>
                                </div>
                              ) : (
                                <img
                                  src={im.url}
                                  alt={im.alt}
                                  loading="lazy"
                                  referrerPolicy="no-referrer"
                                  onError={() => setBrokenImgs((p) => (p[im.id] ? p : { ...p, [im.id]: true }))}
                                />
                              )}
                              <span className="sd-img-check">{checked ? "✓" : ""}</span>
                            </div>
                            <div className="sd-img-meta">
                              <span>{im.width && im.height ? `${im.width}×${im.height}` : "原图"}</span>
                              {im.upgraded && <span className="sd-img-up">高清原图</span>}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
