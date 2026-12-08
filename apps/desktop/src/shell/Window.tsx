// 窗口骨架：侧栏 + 主区面板 + 弹窗 + 提示条，以及几件全局的事（剪贴板提示、下载完成提示、⌘K）。
import { SidebarLeftIcon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Toaster } from "sonner";
import { IconButton } from "@/components/ui/icon-button";
import { t } from "@/i18n";
import { addJob, getState, onEvent, useApp } from "@/lib/store";
import { errText, invoke } from "@/lib/bridge";
import { bare } from "@/lib/format";
import { notify } from "@/lib/notify";
import { isMac, modKey } from "@/lib/os";
import { getPref, setPref } from "@/lib/prefs";
import { go, PAGES, useRoute } from "@/lib/route";
import { Downloads } from "@/pages/Downloads";
import { Library } from "@/pages/Library";
import { Quotes } from "@/pages/Quotes";
import { Subtitles } from "@/pages/Subtitles";
import { Studio } from "@/pages/Studio";
import { Capture } from "@/pages/Capture";
import { Subscriptions } from "@/pages/Subscriptions";
import { Agent } from "@/pages/Agent";
import { Extension } from "@/pages/Extension";
import { translateTarget, type SubInfo, type SubResult } from "@/pages/library/model";
import { CommandPalette, type CmdkOpenDetail } from "@/parts/CommandPalette";
import { DropPortal } from "@/parts/DropPortal";
import { openQuickLook, QuickLookModal } from "@/parts/QuickLookModal";
import "@/parts/wow-overlays.css";
import { SettingsDialog } from "@/dialogs/Settings";
import { OnboardingHost } from "@/dialogs/Onboarding";
import { getDialog, openDialog, subscribeDialog } from "./actions";
import { AppUpdateHost } from "./AppUpdate";
import { Sidebar, WindowDots } from "./Sidebar";
import { TitleBar } from "./WindowControls";

declare global {
  interface Window {
    __sdownPostDl?: Record<number, string>;
  }
}

export function registerPostDownloadAction(jobId: number, action: string) {
  if (!Number.isFinite(jobId) || jobId <= 0) return;
  const clean = action.trim();
  window.__sdownPostDl = window.__sdownPostDl ?? {};
  if (!clean || clean === "none") {
    delete window.__sdownPostDl[jobId];
    try {
      localStorage.removeItem(`sdown-post-dl:${jobId}`);
    } catch {
      // ignore
    }
    return;
  }
  window.__sdownPostDl[jobId] = clean;
  try {
    localStorage.setItem(`sdown-post-dl:${jobId}`, clean);
  } catch {
    // ignore
  }
}

function consumePostDownloadAction(jobId: number): string | null {
  let act = window.__sdownPostDl?.[jobId] ?? null;
  if (window.__sdownPostDl && jobId in window.__sdownPostDl) {
    delete window.__sdownPostDl[jobId];
  }
  try {
    const stored = localStorage.getItem(`sdown-post-dl:${jobId}`);
    if (stored) {
      if (!act) act = stored;
      localStorage.removeItem(`sdown-post-dl:${jobId}`);
    }
  } catch {
    // ignore
  }
  if (!act) {
    const fallback = getState().settings?.postDownloadAction?.trim();
    if (fallback && fallback !== "none") act = fallback;
  }
  return act;
}

const narrowQuery = matchMedia("(max-width: 760px)");
const darkQuery = matchMedia("(prefers-color-scheme: dark)");

function applyDocumentTheme() {
  if (typeof document === "undefined") return;
  const pref = localStorage.getItem("sdown-theme") || "system";
  const dark = pref === "dark" || (pref === "system" && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
applyDocumentTheme();

export function Window() {
  const { page } = useRoute();
  const offline = useApp((s) => s.offline);
  // 下载页有任务时输入框浮在底部，提示条要停在它上面，不能盖住它
  const dockBelow = useApp((s) => page === "downloads" && !s.offline && Object.keys(s.jobs).length > 0);
  const dialog = useSyncExternalStore(subscribeDialog, getDialog);
  const [sideOff, setSideOff] = useState(() => getPref("sideOff", false));
  const [narrow, setNarrow] = useState(narrowQuery.matches);
  const [sideOpen, setSideOpen] = useState(false); // 窄窗口时侧栏盖在上面
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState("");

  useEffect(() => {
    const f = () => setNarrow(narrowQuery.matches);
    narrowQuery.addEventListener("change", f);
    return () => narrowQuery.removeEventListener("change", f);
  }, []);

  useEffect(() => {
    applyDocumentTheme();
    darkQuery.addEventListener("change", applyDocumentTheme);
    addEventListener("storage", applyDocumentTheme);
    addEventListener("sdown-theme-change", applyDocumentTheme);
    return () => {
      darkQuery.removeEventListener("change", applyDocumentTheme);
      removeEventListener("storage", applyDocumentTheme);
      removeEventListener("sdown-theme-change", applyDocumentTheme);
    };
  }, []);

  const collapsed = narrow ? !sideOpen : sideOff;
  const toggle = () => {
    if (narrow) setSideOpen((v) => !v);
    else
      setSideOff((v) => {
        setPref("sideOff", !v);
        return !v;
      });
  };
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;

  // 换页面时，窄窗口里盖着的侧栏收起来
  useEffect(() => setSideOpen(false), [page]);

  // 全局唤起 ⌘K 胶囊与注册下载后置流水线自定义事件（零耦合）
  useEffect(() => {
    const onCmdk = (ev: Event) => {
      const detail = (ev as CustomEvent<CmdkOpenDetail>).detail;
      if (detail?.query !== undefined) {
        setCmdQuery(detail.query);
        setCmdOpen(true);
      } else if (detail?.toggle) {
        setCmdQuery("");
        setCmdOpen((v) => !v);
      } else {
        setCmdQuery("");
        setCmdOpen(true);
      }
    };
    const onRegPostDl = (ev: Event) => {
      const d = (ev as CustomEvent<{ jobId?: number; id?: number; action?: string }>).detail;
      const jid = Number(d?.jobId ?? d?.id);
      if (Number.isFinite(jid) && jid > 0) {
        registerPostDownloadAction(jid, String(d?.action ?? ""));
      }
    };
    window.addEventListener("sdown-cmdk", onCmdk);
    window.addEventListener("sdown-register-post-dl", onRegPostDl);
    window.addEventListener("sdown-post-dl", onRegPostDl);
    return () => {
      window.removeEventListener("sdown-cmdk", onCmdk);
      window.removeEventListener("sdown-register-post-dl", onRegPostDl);
      window.removeEventListener("sdown-post-dl", onRegPostDl);
    };
  }, []);

  // 全局快捷键：⌘K 唤起全能指令胶囊、⌘, 设置、⌘B 收起/展开侧栏、⌘1..⌘6 切换页面；Esc 收起盖着的侧栏
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el?.closest("input, textarea, select, [contenteditable]");
      const inDialog = getDialog() !== null || !!el?.closest("dialog");
      if (modKey(e) && !e.shiftKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === "k" && !inDialog) {
          e.preventDefault();
          setCmdQuery("");
          setCmdOpen((v) => !v);
          return;
        }
        if (!typing && !inDialog) {
          if (e.key === ",") {
            e.preventDefault();
            openDialog("settings");
            return;
          }
          if (k === "b") {
            e.preventDefault();
            toggleRef.current();
            return;
          }
          if (e.key >= "1" && e.key <= "9") {
            const target = PAGES[Number(e.key) - 1];
            if (target) {
              e.preventDefault();
              go(target);
              return;
            }
          }
        }
      }
      if (e.key === "Escape") setSideOpen(false);
    };
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, []);

  // 剪贴板提示：复制了视频链接、1 分钟内把 sdown 拿到前面时后端发 clipboard 事件（复制那一刻什么都不弹，见 src-tauri/src/clip_ask.rs）。
  // 刚打开 sdown 的那一下，后端等页面开始听事件了才问：这里（子组件的监听都挂好以后）告诉它一声
  useEffect(() => {
    invoke("clip_check").catch(() => undefined);
  }, []);

  // 下载页自己在输入框上方提示；别的页面弹一条提示条
  useEffect(
    () =>
      onEvent("clipboard", (ev) => {
        if (location.hash.startsWith("#/downloads") || location.hash === "" || location.hash === "#/") return;
        notify(
          t("你刚复制了一个视频链接"),
          bare(ev.url).slice(0, 60),
          {
            label: t("下载"),
            run: () =>
              addJob({ url: ev.url })
                .then((j) => go("downloads", { t: j.id }))
                .catch((e) => notify(t("没有开始下载"), errText(e))),
          },
          { duration: 8000 },
        );
      }),
    [],
  );

  // 下载完成：若预约了下载后自动流水线（双语字幕 / 硬字幕压制 / AI 拉片）则自动接力，否则弹标准入库提示
  useEffect(
    () =>
      onEvent("finished", (ev) => {
        const postAction = consumePostDownloadAction(ev.id);
        const assetId = ev.asset_id;
        if (
          assetId != null &&
          (postAction === "subs_bilingual" || postAction === "burn_bilingual" || postAction === "highlights")
        ) {
          if (postAction === "highlights") {
            notify("下载完成 · 正在自动 AI 拉片提炼高光", ev.title);
            invoke("ai_analyze_highlights", { id: assetId })
              .then(() => {
                notify("AI 高光拉片已完成", ev.title, {
                  label: "查看成片",
                  run: () => go("studio", { asset: assetId }),
                });
              })
              .catch((e) => notify("自动 AI 拉片未能完成", errText(e)));
            return;
          }

          const burn = postAction === "burn_bilingual";
          notify(
            burn ? "下载完成 · 正在自动生成并压制双语硬字幕" : "下载完成 · 正在自动生成双语字幕",
            ev.title,
          );
          void (async () => {
            try {
              const info = await invoke<SubInfo>("subtitle_tracks", { id: assetId }).catch(() => null);
              const source = info?.tracks?.length ? "platform" : "whisper";
              const res = await invoke<SubResult>("task_subtitle", {
                id: assetId,
                opts: {
                  source,
                  language: null,
                  format: "srt",
                  translate_to: "auto",
                  bilingual: true,
                  write_file: false,
                },
                burn,
              });
              const outAssetId = res?.burnedId ?? assetId;
              notify(burn ? "双语硬字幕成片已就绪" : "双语字幕已自动生成", ev.title, {
                label: "查看成片",
                run: () => {
                  if (burn) openQuickLook(outAssetId);
                  else go("subtitles", { asset: assetId });
                },
              });
            } catch (e) {
              notify("自动双语字幕流水线未完成", errText(e));
            }
          })();
          return;
        }

        notify(
          t("下载完成"),
          t("{title} · 已放进素材库", { title: ev.title }),
          assetId != null ? { label: t("查看"), run: () => go("library", { asset: assetId }) } : undefined,
        );
      }),
    [],
  );

  // 第一次打开的上手引导由 OnboardingHost 自己打开：等启动快照到了、后台正常、还没看过时才出现

  // 弹窗和提示条放在网格外面：它们不是版面的一格（Sonner 的外框是普通元素，放进网格会多出一行）
  return (
    <>
      <div className="cp cp-window" data-side={collapsed ? "off" : "on"} data-narrow={narrow || undefined}>
        {/* Windows、Linux：窗口最上面一条，放「收起 / 展开侧栏」和窗口按钮（主窗口无边框，系统不画标题栏） */}
        {!isMac && <TitleBar collapsed={collapsed} onToggle={toggle} />}
        <Sidebar onToggle={toggle} />
        {/* 遮罩在窄窗口里一直挂着、用 data-open 开关：收起时和侧栏一起淡出（原来一收就卸掉，遮罩第一帧就没了，侧栏还在往外滑） */}
        {narrow && <div className="cp-side-scrim" data-open={sideOpen || undefined} onClick={() => setSideOpen(false)} />}
        {collapsed && isMac && (
          <div className="cp-side-float" data-tauri-drag-region>
            <WindowDots />
            <IconButton icon={SidebarLeftIcon} label={t("展开侧栏")} size="sm" onClick={toggle} />
          </div>
        )}
        {offline ? (
          <main className="cp-main solo">
            <div className="cp-offline">
              <b>{t("sdown 的后台没有响应")}</b>
              <span>{t("退出 sdown 再打开一次试试。还是不行的话，把下面这行字发给我们。")}</span>
              <code>{offline}</code>
            </div>
          </main>
        ) : page === "library" ? (
          <Library />
        ) : page === "quotes" ? (
          <Quotes />
        ) : page === "subtitles" ? (
          <Subtitles />
        ) : page === "studio" ? (
          <Studio />
        ) : page === "capture" ? (
          <Capture />
        ) : page === "subscriptions" ? (
          <Subscriptions />
        ) : page === "agent" ? (
          <Agent />
        ) : page === "extension" ? (
          <Extension />
        ) : (
          <Downloads />
        )}
      </div>
      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} initialQuery={cmdQuery} />
      <QuickLookModal />
      <DropPortal />
      <SettingsDialog open={dialog === "settings"} onClose={() => openDialog(null)} />
      <OnboardingHost open={dialog === "onboarding"} onClose={() => openDialog(null)} />
      <AppUpdateHost />
      <ToastLayer offset={dockBelow ? 204 : 24} />
    </>
  );
}

/** 提示条：Sonner 原样，只换外观（unstyled + 自己的 class），进出场用它自带的动效（课 02/03 讲的就是它）。
 *  放在浏览器的「顶层」里：设置这类模态弹窗（affectUI 的 Dialog 用 showModal）也在顶层，不这样提示条会被弹窗盖住，
 *  在设置里改了保存位置、检查更新的结果都看不到。弹窗打开以后把这一层重新放一次，它就排在弹窗上面
 *  （弹窗开着时背后都是 inert 的，提示条看得见、点不了，只是提示，不影响）。不支持 popover 的老系统照旧画在页面里。 */
function ToastLayer({ offset }: { offset: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof el.showPopover !== "function") return;
    const lift = () => {
      try {
        if (el.matches(":popover-open")) el.hidePopover();
        el.showPopover();
      } catch {
        // 不支持或者这一刻放不上去：留在页面里
      }
    };
    lift();
    const mo = new MutationObserver((list) => {
      if (list.some((m) => m.target instanceof HTMLDialogElement && m.target.open)) lift();
    });
    mo.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"] });
    return () => mo.disconnect();
  }, []);
  return (
    <div ref={ref} popover="manual" className="cp-toast-layer">
      <Toaster containerAriaLabel={t("通知")} position="bottom-center" offset={offset} visibleToasts={3} toastOptions={{ unstyled: true, classNames: { toast: "cp-toast", actionButton: "cp-toast-action" } }} />
    </div>
  );
}
