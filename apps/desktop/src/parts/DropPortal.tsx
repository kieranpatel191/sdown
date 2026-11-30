// 全局磁吸投递门户（DropPortal）：同时接管 Tauri 2 原生窗口文件拖拽与 HTML5 文件/链接拖拽（忽略素材库内部拖拽），
// 按当前所在工作台智能路由（双语字幕 / AI 拉片 / 台词快切 / 通用入库分流微卡）。
import { Cancel01Icon, Download04Icon, FileVideoIcon } from "@hugeicons/core-free-icons";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useCallback, useEffect, useRef, useState } from "react";
import { IconButton } from "@/components/ui/icon-button";
import { errText, invoke, native } from "@/lib/bridge";
import { extractUrls, normalizeUrl } from "@/lib/detect";
import { notify } from "@/lib/notify";
import { go, useRoute } from "@/lib/route";
import { addJob } from "@/lib/store";
import { remember } from "@/pages/library/data";
import { fileName, type Asset } from "@/pages/library/model";
import { Icon } from "./index";

function hasInternalAssetTransfer(dt: DataTransfer | null, internalActive: boolean): boolean {
  if (internalActive) return true;
  if (!dt) return false;
  return Array.from(dt.types).includes("application/x-sdown-assets");
}

function hasExternalDropPayload(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types);
  if (types.includes("application/x-sdown-assets")) return false;
  return types.includes("Files") || types.includes("text/uri-list") || types.includes("text/plain");
}

export function DropPortal() {
  const { page } = useRoute();
  const [hovering, setHovering] = useState(false);
  const [hoverNames, setHoverNames] = useState<string[]>([]);
  const [importedBatch, setImportedBatch] = useState<Asset[] | null>(null);

  const internalDragRef = useRef(false);
  const lastDropAtRef = useRef(0);
  const dragDepthRef = useRef(0);
  const pageRef = useRef(page);
  pageRef.current = page;

  // 监听素材库内部卡片拖拽，避免误触全局磁吸门户
  useEffect(() => {
    const onLibDrag = (ev: Event) => {
      const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
      internalDragRef.current = Boolean(detail?.active);
      if (detail?.active) {
        setHovering(false);
        setHoverNames([]);
      }
    };
    window.addEventListener("sdown-lib-drag", onLibDrag);
    return () => window.removeEventListener("sdown-lib-drag", onLibDrag);
  }, []);

  // 监听外部（如侧栏「+ 导入本地媒体」或 ⌘K）触发的导入后分流微卡
  useEffect(() => {
    const onImportedCard = (ev: Event) => {
      const assets = (ev as CustomEvent<{ assets?: Asset[] }>).detail?.assets;
      if (Array.isArray(assets) && assets.length > 0) {
        setImportedBatch(assets);
      }
    };
    window.addEventListener("sdown-imported-card", onImportedCard);
    return () => window.removeEventListener("sdown-imported-card", onImportedCard);
  }, []);

  // 分流微卡 9 秒后自动温和收起
  useEffect(() => {
    if (!importedBatch) return;
    const t = window.setTimeout(() => setImportedBatch(null), 9000);
    return () => clearTimeout(t);
  }, [importedBatch]);

  const routeImportedFiles = useCallback(async (paths: string[]) => {
    const clean = paths.map((p) => String(p).trim()).filter(Boolean);
    if (!clean.length) return;

    const now = Date.now();
    if (now - lastDropAtRef.current < 260) return;
    lastDropAtRef.current = now;

    try {
      const imported = await invoke<Asset[]>("library_import_files", { paths: clean });
      if (!imported || imported.length === 0) {
        notify("没有可导入的音视频或媒体文件");
        return;
      }
      imported.forEach(remember);
      const first = imported[0];
      const curPage = pageRef.current;

      if (curPage === "subtitles") {
        go("subtitles", { asset: first.id });
        notify("已导入并载入「双语字幕与压制」", first.title);
        return;
      }
      if (curPage === "studio") {
        go("studio", { asset: first.id });
        notify("已导入并载入「AI 镜头拉片」", first.title);
        return;
      }
      if (curPage === "quotes") {
        go("quotes", { asset: first.id });
        notify("已导入并开始后台建立台词索引", first.title);
        for (const a of imported) {
          if (a.type === "video" || a.type === "audio") {
            invoke("task_subtitle", {
              id: a.id,
              opts: { source: "whisper", language: null, format: "srt", translate_to: null, bilingual: false },
              burn: false,
            }).catch(() => undefined);
          }
        }
        return;
      }

      setImportedBatch(imported);
    } catch (e) {
      notify("导入本地文件未完成", errText(e));
    }
  }, []);

  const routeDroppedUrls = useCallback(async (urls: string[]) => {
    if (!urls.length) return;
    const now = Date.now();
    if (now - lastDropAtRef.current < 260) return;
    lastDropAtRef.current = now;

    let count = 0;
    let lastJobId: number | null = null;
    for (const url of urls) {
      try {
        const j = await addJob({ url, origin: "drop" });
        count++;
        lastJobId = j.id;
      } catch {
        // ignore single failure
      }
    }
    if (count > 0) {
      notify(
        count === 1 ? "已投递链接开始下载" : `已批量投递 ${count} 条链接开始下载`,
        urls[0].slice(0, 64),
        lastJobId != null ? { label: "查看进度", run: () => go("downloads", { t: lastJobId! }) } : undefined,
      );
    }
  }, []);

  // 1) Tauri 2 原生窗口文件拖拽事件订阅（安全包裹 try/catch）
  useEffect(() => {
    if (!native) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    try {
      getCurrentWebview()
        .onDragDropEvent((event) => {
          const payload = event.payload;
          if (payload.type === "enter") {
            if (internalDragRef.current) return;
            setHoverNames((payload.paths ?? []).map(fileName).filter(Boolean));
            setHovering(true);
          } else if (payload.type === "over") {
            if (internalDragRef.current) return;
            setHovering(true);
          } else if (payload.type === "drop") {
            setHovering(false);
            setHoverNames([]);
            if (internalDragRef.current) return;
            if (payload.paths?.length) {
              void routeImportedFiles(payload.paths);
            }
          } else if (payload.type === "leave") {
            setHovering(false);
            setHoverNames([]);
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => undefined);
    } catch {
      // 非桌面 WebView 环境安全忽略
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [routeImportedFiles]);

  // 2) HTML5 拖拽事件（支持网页链接拖入 & 浏览器演示模式文件拖入）
  useEffect(() => {
    const resetHover = () => {
      dragDepthRef.current = 0;
      setHovering(false);
      setHoverNames([]);
    };

    const onDragEnter = (e: DragEvent) => {
      if (hasInternalAssetTransfer(e.dataTransfer, internalDragRef.current)) return;
      if (!hasExternalDropPayload(e.dataTransfer)) return;
      dragDepthRef.current += 1;
      e.preventDefault();
      const items = Array.from(e.dataTransfer?.items ?? []);
      const fileCount = items.filter((it) => it.kind === "file").length;
      if (fileCount > 0) {
        setHoverNames([`${fileCount} 个外部文件`]);
      }
      setHovering(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (hasInternalAssetTransfer(e.dataTransfer, internalDragRef.current)) return;
      if (!hasExternalDropPayload(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      if (!hovering) setHovering(true);
    };

    const onDragLeave = (e: DragEvent) => {
      if (hasInternalAssetTransfer(e.dataTransfer, internalDragRef.current)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0 || e.relatedTarget === null) {
        resetHover();
      }
    };

    const onDrop = (e: DragEvent) => {
      if (hasInternalAssetTransfer(e.dataTransfer, internalDragRef.current)) return;
      const dt = e.dataTransfer;
      if (!hasExternalDropPayload(dt)) {
        resetHover();
        return;
      }
      e.preventDefault();
      resetHover();
      if (!dt) return;

      const files = Array.from(dt.files ?? []);
      if (files.length > 0) {
        const paths = files
          .map((f) => (f as File & { path?: string }).path || f.name)
          .filter(Boolean);
        if (paths.length > 0) {
          void routeImportedFiles(paths);
          return;
        }
      }

      const rawUri = dt.getData("text/uri-list") || dt.getData("text/plain") || "";
      const urls = extractUrls(rawUri);
      if (urls.length > 0) {
        void routeDroppedUrls(urls);
      } else {
        const single = normalizeUrl(rawUri);
        if (single) void routeDroppedUrls([single]);
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("blur", resetHover);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("blur", resetHover);
    };
  }, [hovering, routeImportedFiles, routeDroppedUrls]);

  const portalContextText =
    page === "subtitles"
      ? "松手立即导入并进入「双语字幕与压制」"
      : page === "studio"
        ? "松手立即导入并进入「AI 镜头拉片」"
        : page === "quotes"
          ? "松手导入并建立台词快切索引"
          : "松手导入本地音视频，或投递网页链接直接下载";

  const firstImported = importedBatch?.[0] ?? null;

  return (
    <>
      {hovering && (
        <div className="cp-drop-portal" role="status" aria-live="polite">
          <div className="cp-drop-card">
            <div className="cp-drop-orb">
              <Icon icon={page === "downloads" ? Download04Icon : FileVideoIcon} size={24} />
            </div>
            <h3 className="cp-drop-title">松手投递到 sdown</h3>
            <p className="cp-drop-sub">{portalContextText}</p>
            {hoverNames.length > 0 && (
              <div className="cp-drop-files">
                {hoverNames.length === 1 ? hoverNames[0] : `${hoverNames[0]} 等 ${hoverNames.length} 个文件`}
              </div>
            )}
          </div>
        </div>
      )}

      {importedBatch && firstImported && (
        <div className="cp-import-dock" role="region" aria-label="本地媒体导入完成快捷操作">
          <div className="cp-import-dock-top">
            <span className="cp-import-dock-title">
              已导入 {importedBatch.length} 个本地媒体 · {firstImported.title}
            </span>
            <IconButton icon={Cancel01Icon} label="收起提示" size="sm" onClick={() => setImportedBatch(null)} />
          </div>
          <div className="cp-import-dock-acts">
            <button
              type="button"
              className="cp-import-dock-btn accent"
              onClick={() => {
                const id = firstImported.id;
                setImportedBatch(null);
                go("subtitles", { asset: id });
              }}
            >
              去双语字幕
            </button>
            <button
              type="button"
              className="cp-import-dock-btn"
              onClick={() => {
                const id = firstImported.id;
                setImportedBatch(null);
                go("studio", { asset: id });
              }}
            >
              去 AI 拉片
            </button>
            <button
              type="button"
              className="cp-import-dock-btn"
              onClick={() => {
                const id = firstImported.id;
                setImportedBatch(null);
                go("library", { asset: id });
              }}
            >
              在素材库查看
            </button>
          </div>
        </div>
      )}
    </>
  );
}
