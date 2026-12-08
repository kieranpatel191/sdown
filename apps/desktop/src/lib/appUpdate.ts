// sdown 应用自身更新：界面侧操作（后端 src-tauri/src/app_update.rs）。
// 状态存放在 store.appUpdate（启动时取一次，后续由 app_update 事件实时推送）。
import { useSyncExternalStore } from "react";
import { t } from "@/i18n";
import { errText, invoke, openUrl } from "./bridge";
import { notify } from "./notify";
import { upcomingNotes } from "./releaseNotes";
import { getState, isActive, setState } from "./store";
import type { AppUpdateStatus, Job } from "./types";

const DOWNLOAD_SITE = "https://sdown.sopc.club/";

/** 「0.10.0」比「0.9.2」新：按点分段比较数字 */
export function newerVersion(a: string, b: string): boolean {
  const x = a.split(".").map((n) => parseInt(n, 10) || 0);
  const y = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

/** 官网下载页地址 */
export function releaseUrl(_version?: string | null): string {
  return DOWNLOAD_SITE;
}

export function openRelease(version?: string | null) {
  openUrl(releaseUrl(version)).catch((e) => notify("未能打开网页", errText(e)));
}

/** 装不了的原因（和后端 app_update::blocked_text 一致） */
export function blockedText(b: AppUpdateStatus["blocked"]): string {
  switch (b) {
    case "dmg":
      return "在磁盘映像里打开的 sdown 不能自动更新，请先把它拖进「应用程序」文件夹";
    case "translocated":
      return "请先把 sdown 拖进「应用程序」文件夹再打开，才能自动更新";
    case "readonly":
      return "sdown 所在的文件夹没有写入权限，不能自动更新";
    case "no_pkexec":
      return "系统缺少提权组件 pkexec，不能自动更新";
    case "test":
      return "测试数据目录下不自动更新";
    default:
      return "当前运行方式不支持自动更新";
  }
}

function apply(st: AppUpdateStatus) {
  setState({ appUpdate: st }, true);
  return st;
}

/** 手动检查更新 */
export async function checkUpdate() {
  try {
    const st = apply(await invoke<AppUpdateStatus>("app_update_check"));
    if (st.error?.step === "check" && st.state !== "downloading") notify("未能检查更新", st.error.message);
    else if (!st.latest && st.state === "idle") notify("已是最新版本", `sdown v${st.current}`);
    else if (st.state === "available") notify(`发现新版本 v${st.latest ?? ""}`, st.blocked ? blockedText(st.blocked) : undefined);
  } catch (e) {
    notify("未能检查更新", errText(e));
  }
}

let restartWhenReady = false;

/** 手动「下载并更新」 */
export async function downloadUpdate() {
  restartWhenReady = true;
  try {
    const st = apply(await invoke<AppUpdateStatus>("app_update_download"));
    if (st.state === "ready") onUpdateStatus(st);
    else if (st.state === "available" && st.error) {
      restartWhenReady = false;
      notify("更新包下载失败", st.error.message);
    } else if (st.state === "idle") {
      restartWhenReady = false;
      notify("已是最新版本", `sdown v${st.current}`);
    }
  } catch (e) {
    restartWhenReady = false;
    notify("更新包下载失败", errText(e));
  }
}

/** 收到 app_update 事件时调用：用户主动点了「下载并更新」后，下好即触发重启提示 */
export function onUpdateStatus(st: AppUpdateStatus) {
  if (st.state === "ready" && restartWhenReady) {
    restartWhenReady = false;
    requestRestart();
  }
}

/* ---------------- 重新打开前的确认 ---------------- */

export function interrupted(jobs: Record<number, Job> = getState().jobs) {
  let downloads = 0;
  let recordings = 0;
  for (const j of Object.values(jobs)) {
    if (!isActive(j) || j.state === "pause") continue;
    const rec = j.state === "run" && j.phase === "dl" && !!j.rec && j.rec.until == null && !j.rec.stopping;
    if (rec) recordings++;
    else downloads++;
  }
  return { downloads, recordings };
}

let asking = false;
const subs = new Set<() => void>();
export const useRestartAsk = () =>
  useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => {
        subs.delete(f);
      };
    },
    () => asking,
  );
export function setRestartAsk(v: boolean) {
  asking = v;
  subs.forEach((f) => f());
}

/** 点「重新打开」：新版本有说明或有运行中任务时先弹窗确认，否则直接安装重启 */
export function requestRestart() {
  const { downloads, recordings } = interrupted();
  if (downloads || recordings || upcomingNotes(getState().appUpdate?.notes).length) setRestartAsk(true);
  else void restartNow().catch(() => undefined);
}

export async function restartNow(): Promise<void> {
  try {
    await invoke("app_update_restart");
  } catch (e) {
    notify("未能完成更新", errText(e));
    throw e;
  }
}

let announced = false;
export function announceUpdated(st: AppUpdateStatus | null) {
  if (announced || !st?.updatedFrom) return;
  announced = true;
  notify(`已更新到 sdown v${st.current}`, undefined, { label: "访问官网", run: () => openRelease(st.current) }, { duration: 8000 });
}
