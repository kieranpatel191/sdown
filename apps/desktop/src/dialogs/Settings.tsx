// 设置弹窗（第三版）：macOS 原生分栏式设置中心（左导航 + 右内容），保留全部设置项并补齐外观主题、深链定位与字段保存反馈。
// 分组沿用浅灰圆角块装设置行（macOS 系统设置的写法），全部颜色取语义 token，亮/暗双模式自适应。
// 「已登录的网站」「检查更新」「代理现状」的命令由后端提供：后端还没有这些命令时，对应的那一块不显示。
import {
  Add01Icon,
  AiBrain01Icon,
  Globe02Icon,
  InformationCircleIcon,
  Logout01Icon,
  RefreshIcon,
  Settings02Icon,
  SmartPhone01Icon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { TextField } from "@/components/ui/text-field";
import { lang, LANGS, N_, t, tAny } from "@/i18n";
import { errText, invoke, platform } from "@/lib/bridge";
import { blockedText, checkUpdate, downloadUpdate, openRelease, requestRestart } from "@/lib/appUpdate";
import { normalizeUrl } from "@/lib/detect";
import { dayLabel, home, whenLabel } from "@/lib/format";
import { notify } from "@/lib/notify";
import { notesOf, upcomingNotes } from "@/lib/releaseNotes";
import { effectiveLang, getSystemLang, loadDeps, onEvent, setSettings, useApp } from "@/lib/store";
import type { AppUpdateStatus, EngineReport, EngineStatus, LoginSite, PotStatus, ProxyStatus, Settings } from "@/lib/types";
import { Collapse, Icon, ProgressBar, SdownLogo, SiteIcon, type HugeIcon } from "@/parts";
import { NoteList } from "@/shell/AppUpdate";
import { restartOnboarding } from "@/dialogs/Onboarding";
import { SettingsAi } from "@/dialogs/SettingsAi";
import { SettingsSubtitleSection } from "@/dialogs/SettingsSubtitleSection";
import { Phones } from "@/dialogs/SettingsPhones";
import { getDialogSection, openSiteLogin, subscribeDialog, type SettingsSection } from "@/shell/actions";
import "./settings-login.css";

const SECTIONS: { id: SettingsSection; icon: HugeIcon; label: string }[] = [
  { id: "general", icon: Settings02Icon, label: "通用与下载" },
  { id: "network", icon: Globe02Icon, label: "账号与网络" },
  { id: "ai", icon: AiBrain01Icon, label: "字幕与 AI" },
  { id: "phones", icon: SmartPhone01Icon, label: "手机遥控" },
  { id: "engines", icon: SparklesIcon, label: "引擎与高级" },
  { id: "help", icon: InformationCircleIcon, label: "帮助与关于" },
];

const SECTION_SET = new Set<SettingsSection>(SECTIONS.map((s) => s.id));

function readRequestedSection(): SettingsSection | null {
  const sec = getDialogSection();
  return sec && SECTION_SET.has(sec) ? sec : null;
}

/** 换了界面语言以后整个窗口重新挂一次（main.tsx），设置弹窗也是新挂的：焦点放回语言这一栏，不跳到「完成」。
 *  语言那一栏挂好时把它的下拉框放进 langFocus，弹窗打开时按 initialFocus 把焦点给它，用完清掉 */
let refocusLanguage = false;
const langFocus: { current: HTMLElement | null } = { current: null };

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const s = useApp((st) => st.settings);
  const [section, setSection] = useState<SettingsSection>(() => (refocusLanguage ? "general" : (readRequestedSection() ?? "general")));

  useEffect(() => {
    if (!open) return;
    loadDeps();
    if (refocusLanguage) {
      setSection("general");
      return;
    }
    const target = readRequestedSection();
    if (target) setSection(target);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return subscribeDialog(() => {
      if (refocusLanguage) return;
      const target = readRequestedSection();
      if (target) setSection(target);
    });
  }, [open]);

  return (
    <Dialog
      className="cp cp-set-dialog"
      open={open}
      onOpenChange={(o) => !o && onClose()}
      width={780}
      title={t("设置")}
      closeLabel={t("关闭")}
      initialFocus={langFocus}
      footer={
        <Button variant="primary" size="sm" className="cp-pill" data-autofocus onClick={onClose}>
          {t("完成")}
        </Button>
      }
    >
      {s && <Body s={s} open={open} section={section} onSection={setSection} />}
    </Dialog>
  );
}

function Body({
  s,
  open,
  section,
  onSection,
}: {
  s: Settings;
  open: boolean;
  section: SettingsSection;
  onSection: (sec: SettingsSection) => void;
}) {
  const paneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (paneRef.current) paneRef.current.scrollTop = 0;
  }, [section]);

  return (
    <div className="cp-set-split">
      <nav className="cp-set-rail" role="tablist" aria-label={t("设置")} aria-orientation="vertical">
        {SECTIONS.map((item) => {
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`cp-set-tab-${item.id}`}
              aria-selected={active}
              aria-controls={`cp-set-panel-${item.id}`}
              className="cp-set-nav"
              onClick={() => onSection(item.id)}
            >
              <Icon icon={item.icon} size={15} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div
        ref={paneRef}
        className="cp-set-pane"
        role="tabpanel"
        id={`cp-set-panel-${section}`}
        aria-labelledby={`cp-set-tab-${section}`}
      >
        {section === "general" && <GeneralPane s={s} open={open} />}
        {section === "network" && <NetworkPane s={s} open={open} />}
        {section === "ai" && <AiPane s={s} open={open} />}
        {section === "phones" && <Phones open={open} />}
        {section === "engines" && <EnginesPane s={s} open={open} />}
        {section === "help" && <HelpPane s={s} />}
      </div>
    </div>
  );
}

/* ---------------- 1. 通用与下载 ---------------- */

type ThemeMode = "system" | "light" | "dark";

function readThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem("sdown-theme");
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {
    // 忽略存储权限异常
  }
  return "system";
}

function applyThemeMode(mode: ThemeMode) {
  try {
    localStorage.setItem("sdown-theme", mode);
  } catch {
    // 忽略存储权限异常
  }
  if (mode === "system") {
    const prefersDark = typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = prefersDark ? "dark" : "light";
  } else {
    document.documentElement.dataset.theme = mode;
  }
}

function Appearance({ open }: { open: boolean }) {
  const [mode, setMode] = useState<ThemeMode>(readThemeMode);

  useEffect(() => {
    if (open) setMode(readThemeMode());
  }, [open]);

  useEffect(() => {
    if (mode !== "system" || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      document.documentElement.dataset.theme = mq.matches ? "dark" : "light";
    };
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [mode]);

  return (
    <Row title="外观" sub="选择浅色、深色或跟随系统外观">
      <SegmentedControl<ThemeMode>
        size="sm"
        aria-label="外观"
        value={mode}
        onChange={(next) => {
          setMode(next);
          applyThemeMode(next);
        }}
        options={[
          { value: "system", label: "跟随系统" },
          { value: "light", label: "浅色" },
          { value: "dark", label: "深色" },
        ]}
      />
    </Row>
  );
}

function GeneralPane({ s, open }: { s: Settings; open: boolean }) {
  return (
    <>
      <h3 className="cp-set-h">{t("通用")}</h3>
      <div className="cp-group">
        <Appearance open={open} />
        <Language s={s} />
        <div className="cp-set-sw">
          <Switch
            placement="end"
            label="空闲时自动识别视频字幕与双语"
            description="新视频入库及电脑空闲时静默建台词索引（默认自动补全中英双语，可在「字幕与 AI」切换离线小模型）"
            checked={s.idleAutoIndex !== false && s.subtitleAutoMode !== "off"}
            onChange={(e) =>
              setSettings({
                idleAutoIndex: e.target.checked,
                subtitleAutoMode: e.target.checked ? (s.subtitleAutoMode === "orig" ? "orig" : "bilingual") : "off",
              })
            }
          />
        </div>
        {(platform === "mac" || platform === "win") && (
          <div className="cp-set-sw">
            <Switch
              placement="end"
              label={platform === "mac" ? "关闭主窗口时驻留在顶部菜单栏" : "关闭主窗口时最小化到系统托盘"}
              description={
                platform === "mac"
                  ? "点左上角红点隐藏窗口到菜单栏微岛，随时拖入链接下载；按 ⌘Q 完全退出"
                  : "点右上角关闭按钮隐藏到右下角系统托盘，左键托盘图标随时恢复，右键托盘菜单完全退出"
              }
              checked={s.closeToTray !== false}
              onChange={(e) => setSettings({ closeToTray: e.target.checked })}
            />
          </div>
        )}
      </div>

      <h3 className="cp-set-h">{t("下载§设置里的一组")}</h3>
      <div className="cp-group">
        <SaveDir s={s} />
        <div className="cp-set-sw">
          <Switch
            placement="end"
            label={t("复制链接时问我要不要下载")}
            description={t("复制了视频链接、1 分钟内回到 sdown 时，在输入框上方问一句")}
            checked={s.clipboard}
            onChange={(e) => setSettings({ clipboard: e.target.checked })}
          />
        </div>
        <Row title={t("同时下载")} sub={t("最多同时下载几个")}>
          <Select
            size="sm"
            aria-label={t("同时下载")}
            className="cp-set-select"
            value={String(s.concurrency)}
            onChange={(v) => setSettings({ concurrency: Number(v) })}
            options={[1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: t("{n} 个§同时下载几个", { n }) }))}
          />
        </Row>
        <Row title="下载限速" sub="限制单个任务的下载带宽，避免占满办公或会议网络">
          <Select
            size="sm"
            aria-label="下载限速"
            className="cp-set-select wide"
            value={String(s.speedLimitKbps ?? 0)}
            onChange={(v) => setSettings({ speedLimitKbps: Number(v) })}
            options={[
              { value: "0", label: "不限速" },
              { value: "1024", label: "1 MB/s" },
              { value: "2048", label: "2 MB/s" },
              { value: "5120", label: "5 MB/s" },
              { value: "10240", label: "10 MB/s" },
              { value: "20480", label: "20 MB/s" },
            ]}
          />
        </Row>
        <Row title={t("下载加速")} sub={t("大文件分成几段同时下，网速好时更快")}>
          <Select
            size="sm"
            aria-label={t("下载加速")}
            className="cp-set-select"
            value={String(s.threads)}
            onChange={(v) => setSettings({ threads: Number(v) })}
            options={[
              { value: "4", label: t("标准") },
              { value: "8", label: t("较快") },
              { value: "16", label: t("最快") },
            ]}
          />
        </Row>
        <div className="cp-set-sw">
          <Switch
            placement="end"
            label="默认内嵌软字幕与弹幕"
            description="支持把中英字幕封进视频容器，B 站 BBDown 引擎同步下载 ASS 弹幕"
            checked={s.embedSubs ?? false}
            onChange={(e) => setSettings({ embedSubs: e.target.checked })}
          />
        </div>
        <div className="cp-set-sw">
          <Switch
            placement="end"
            label="默认嵌入章节书签"
            description="保留 YouTube / B 站等视频的分段章节，播放器可直接跳转"
            checked={s.embedChapters ?? true}
            onChange={(e) => setSettings({ embedChapters: e.target.checked })}
          />
        </div>
        <Row title="SponsorBlock" sub="跳过赞助商口播与片头片尾">
          <Select
            size="sm"
            aria-label="SponsorBlock"
            className="cp-set-select wide"
            value={s.sponsorblock ?? ""}
            onChange={(v) => setSettings({ sponsorblock: v })}
            options={[
              { value: "", label: "关闭" },
              { value: "mark", label: "标记为章节" },
              { value: "remove", label: "自动裁切跳过" },
            ]}
          />
        </Row>
        <div className="cp-set-sw">
          <Switch
            placement="end"
            label="直播从开播起点录制"
            description="支持回溯的直播尽量从开播起点开始录"
            checked={s.liveFromStart ?? false}
            onChange={(e) => setSettings({ liveFromStart: e.target.checked })}
          />
        </div>
      </div>
    </>
  );
}

/* ---------------- 2. 账号与网络 ---------------- */

function NetworkPane({ s, open }: { s: Settings; open: boolean }) {
  return (
    <>
      <LoginSites s={s} open={open} />
      <h3 className="cp-set-h">{t("网络")}</h3>
      <div className="cp-group">
        <Proxy s={s} open={open} />
      </div>
    </>
  );
}

/* ---------------- 3. 字幕与 AI ---------------- */

function AiPane({ s, open }: { s: Settings; open: boolean }) {
  return (
    <>
      <SettingsSubtitleSection s={s} open={open} />
      <SettingsAi s={s} open={open} />

      <h3 className="cp-set-h">{t("AI 助手")}</h3>
      <div className="cp-group">
        <div className="cp-set-sw">
          <Switch
            placement="end"
            label={t("让 AI 助手使用 sdown")}
            description={t("Claude、Cursor 等可以帮你下载和找素材")}
            checked={s.mcpOn}
            onChange={(e) => setSettings({ mcpOn: e.target.checked })}
          />
        </div>
      </div>
    </>
  );
}

/* ---------------- 5. 引擎与高级 ---------------- */

function EnginesPane({ s, open }: { s: Settings; open: boolean }) {
  const hasAdvanced = Boolean(s.extraYtdlpArgs?.trim() || s.postHookCmd?.trim());
  const [advOpen, setAdvOpen] = useState(false);

  return (
    <>
      <h3 className="cp-set-h">{t("下载引擎")}</h3>
      <div className="cp-group">
        <Engines s={s} open={open} />
      </div>

      <h3 className="cp-set-h">高级与自动化</h3>
      <div className="cp-group">
        <Row
          title="自定义参数与下载后命令"
          sub={hasAdvanced ? "已配置自定义规则 · 展开查看或编辑" : "自定义 yt-dlp 附加参数与下载完成后的本机 Shell 命令"}
        >
          <Button variant="secondary" size="sm" className="cp-pill" aria-expanded={advOpen} onClick={() => setAdvOpen((v) => !v)}>
            {advOpen ? t("收起") : "展开"}
          </Button>
        </Row>
        <Collapse open={advOpen}>
          <div className="cp-set-fields">
            <LazyField
              k="extraYtdlpArgs"
              value={s.extraYtdlpArgs ?? ""}
              label="自定义 yt-dlp 附加参数"
              placeholder="例如 --retries 10 --concurrent-fragments 8"
            />
            <LazyField
              k="postHookCmd"
              value={s.postHookCmd ?? ""}
              label="下载完成后执行 Shell 命令"
              placeholder='例如 open -R "$SDOWN_FILE"'
              hint="仅填你信任的本机命令；变量：$SDOWN_FILE / $SDOWN_TITLE / $SDOWN_URL"
            />
          </div>
        </Collapse>
      </div>
    </>
  );
}

/* ---------------- 6. 帮助与关于 ---------------- */

function AboutNotes({ st }: { st: AppUpdateStatus }) {
  const [open, setOpen] = useState(false);
  const next = !!st.latest && (st.state === "available" || st.state === "downloading" || st.state === "ready");
  const items = next ? upcomingNotes(st.notes) : notesOf(st.current);
  if (!items.length) return null;
  return (
    <div className="cp-set-notes">
      <button className="cp-link" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? "收起说明" : next ? `v${st.latest ?? ""} 有什么新内容` : "这一版有什么新内容"}
      </button>
      <Collapse open={open}>
        <NoteList items={items} />
      </Collapse>
    </div>
  );
}

function HelpPane({ s }: { s: Settings }) {
  const st = useApp((x) => x.appUpdate);
  const v = st?.latest ?? "";
  const failed = !!st?.error && st.state !== "checking" && st.state !== "downloading" && st.state !== "installing";

  const pill = (label: string, run: () => void, loading = false) => (
    <Button variant="secondary" size="sm" className="cp-pill" loading={loading} onClick={run}>
      {label}
    </Button>
  );

  let sub: ReactNode = "检查 sdown.sopc.club 最新版本并一键升级";
  let action: ReactNode = null;
  if (st) {
    if (st.state === "checking") {
      sub = "正在检查更新…";
      action = pill("检查更新", () => void checkUpdate(), true);
    } else if (st.state === "downloading") {
      sub = `正在下载 v${v}…`;
    } else if (st.state === "installing") {
      sub = `正在安装 v${v}…`;
    } else if (st.state === "ready") {
      sub =
        st.error?.step === "install"
          ? `v${v} 已下载就绪，上次安装失败：${st.error.message}`
          : `v${v} 已下载就绪，重新打开即为新版`;
      action = pill("重新打开", requestRestart);
    } else if (st.blocked && st.blocked !== "unsupported" && st.state === "available") {
      sub = `有新版本 v${v} · ${blockedText(st.blocked)}`;
      action = pill("前往官网", () => openRelease(v));
    } else if (st.state === "available") {
      sub =
        failed && st.error?.step !== "check"
          ? `有新版本 v${v} · 上次下载失败：${st.error!.message}`
          : `有新版本 v${v}`;
      action = pill(failed ? "再试一次" : "下载并更新", () => void downloadUpdate());
    } else if (st.blocked) {
      sub = blockedText(st.blocked);
      action = pill("前往官网", () => openRelease(null));
    } else {
      sub =
        st.error?.step === "check"
          ? `上次检查失败：${st.error.message}`
          : st.lastCheck
            ? `已是最新版本 · 上次检查：${whenLabel(st.lastCheck)}`
            : "尚未检查更新";
      action = pill("检查更新", () => void checkUpdate());
    }
  }

  return (
    <>
      <h3 className="cp-set-h">{t("帮助")}</h3>
      <div className="cp-group">
        <Row title={t("上手引导")} sub={t("再看一遍第一次打开时的介绍，侧栏的上手清单也会回来")}>
          <Button variant="secondary" size="sm" className="cp-pill" onClick={restartOnboarding}>
            {t("重新查看")}
          </Button>
        </Row>
      </div>

      <h3 className="cp-set-h">关于与更新</h3>
      <div className="cp-group">
        <div className="cp-about-row">
          <div className="cp-about-brand">
            <SdownLogo size={28} />
            <div>
              <b>sdown {st ? `v${st.current}` : "v0.4.0"}</b>
              <small>{sub}</small>
              {st?.state === "downloading" && (
                <div className="cp-tprog" style={{ marginTop: 6 }}>
                  <ProgressBar p={st.progress ?? 0} indeterminate={st.progress == null} tick={250} label="下载新版本" />
                  <span className="num">{st.progress != null ? `${Math.round(st.progress * 100)}%` : ""}</span>
                </div>
              )}
            </div>
          </div>
          {action ?? <span className="cp-about-ver">sdown v0.4.0</span>}
        </div>
        {st && <AboutNotes st={st} />}
        {st && st.blocked !== "unsupported" && st.blocked !== "test" && (
          <div className="cp-set-sw">
            <Switch
              placement="end"
              label="自动更新 sdown"
              description="有新版本时在后台下载并校验签名，下次重新打开即自动升级。仅连接 sdown.sopc.club 检查版本，不上传任何隐私信息。"
              checked={s.appAutoUpdate ?? true}
              onChange={(e) => {
                const on = e.target.checked;
                void setSettings({ appAutoUpdate: on }).then(() => {
                  if (on && st.state === "available" && !st.blocked) void checkUpdate();
                });
              }}
            />
          </div>
        )}
      </div>
    </>
  );
}

/** 界面语言。行标题在英文以外的语言里后面带「· Language」：万一切到看不懂的语言，还找得回来。
 *  下拉框的值「system」= 设置里存空（跟随系统） */
function Language({ s }: { s: Settings }) {
  const wrap = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!refocusLanguage) return;
    refocusLanguage = false;
    langFocus.current = wrap.current?.querySelector<HTMLElement>("button") ?? null;
  }, []);
  useEffect(() => {
    langFocus.current = null;
  }, []);
  const sys = LANGS.find((l) => l.code === getSystemLang())?.name ?? "English";
  const options = [{ value: "system", label: t("跟随系统（{lang}）", { lang: sys }) }, ...LANGS.map((l) => ({ value: l.code, label: l.name }))];
  return (
    <Row
      title={
        <>
          {t("语言")}
          {lang() !== "en" && <span className="cp-set-en"> · Language</span>}
        </>
      }
      sub={t("界面、提示和命令行用的语言")}
    >
      <div ref={wrap} style={{ display: "contents" }}>
        <Select
          size="sm"
          aria-label={lang() === "en" ? "Language" : `${t("语言")} · Language`}
          className="cp-set-select lang"
          value={s.language || "system"}
          onChange={(v) => {
            const language = v === "system" ? "" : v;
            // 真的换了语言才会重新挂载
            refocusLanguage = effectiveLang({ ...s, language }) !== lang();
            setSettings({ language });
          }}
          options={options}
        />
      </div>
    </Row>
  );
}

function Row({ title, sub, children }: { title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="cp-set-row">
      <div>
        <b>{title}</b>
        {sub && <small>{sub}</small>}
      </div>
      {children ?? <span />}
    </div>
  );
}

/* ---------------- 保存位置 ---------------- */

function SaveDir({ s }: { s: Settings }) {
  const choose = () =>
    invoke<string | null>("choose_save_dir")
      .then((d) => d && notify(t("保存位置已更改"), home(d)))
      .catch((e) => notify(t("没有更改"), errText(e)));
  return (
    <Row title={t("保存位置")} sub={s.saveDir ? home(s.saveDir) : platform === "mac" ? t("按类型存到 影片 / 音乐 / 图片 › sdown") : t("按类型存到 视频 / 音乐 / 图片 › sdown")}>
      <div className="acts">
        {s.saveDir && (
          <Button variant="ghost" size="sm" onClick={() => setSettings({ saveDir: "" })}>
            {t("恢复默认")}
          </Button>
        )}
        <Button variant="secondary" size="sm" className="cp-pill" onClick={choose}>
          {t("更改")}
        </Button>
      </div>
    </Row>
  );
}

/* ---------------- 已登录的网站（第二阶段，后端见 src-tauri/src/login.rs） ---------------- */

/** yt-dlp --cookies-from-browser 读得了的浏览器（Arc 读不了：它的钥匙串项 yt-dlp 解不开）。Safari 只有 macOS 有 */
const BROWSERS = [
  { value: "chrome", label: "Chrome" },
  { value: "safari", label: "Safari" },
  { value: "edge", label: "Edge" },
  { value: "brave", label: "Brave" },
  { value: "firefox", label: "Firefox" },
  { value: "vivaldi", label: "Vivaldi" },
  { value: "opera", label: "Opera" },
  { value: "chromium", label: "Chromium" },
].filter((b) => platform === "mac" || b.value !== "safari");

/** Windows 上的 Chrome、Edge（127 起）给登录信息加了只有它自己能解开的加密（app-bound），yt-dlp 读不了 */
const SEALED = (b: string) => platform === "win" && (b === "chrome" || b === "edge");

/** 读这个浏览器的时候用户要做什么 */
function browserHint(b: string): string {
  if (b === "safari") return t("先在「系统设置 › 隐私与安全性 › 完全磁盘访问权限」里打开 sdown");
  if (b === "firefox") return t("直接读，不用授权");
  if (SEALED(b)) return t("Windows 上读不了：它给登录信息加了只有它自己能解开的加密。建议改读 Firefox");
  if (platform === "win") return t("读的时候要先关掉这个浏览器，它开着时不让别的程序读");
  if (platform === "linux") return t("要用系统的密钥环（GNOME Keyring / KWallet）解密，密钥环锁着时会请你解锁");
  return t("第一次读会弹出钥匙串授权，点「始终允许」");
}

/** 开关下面那句说明：各系统读浏览器登录状态时要注意的不一样 */
const COOKIES_NOTE =
  platform === "mac"
    ? N_("在 sdown 里没登录的网站，用浏览器里的登录状态下载。读 Chrome 会弹出钥匙串授权，读 Safari 要在系统设置里给「完全磁盘访问权限」。YouTube 也只在需要时才带")
    : platform === "win"
      ? N_("在 sdown 里没登录的网站，用浏览器里的登录状态下载。Windows 上的 Chrome、Edge 读不了（加了只有它们自己能解开的加密），建议读 Firefox。YouTube 也只在需要时才带")
      : N_("在 sdown 里没登录的网站，用浏览器里的登录状态下载。读 Chrome 这类浏览器要用系统的密钥环（GNOME Keyring / KWallet）。YouTube 也只在需要时才带");

/** 每一行的第二行字：什么时候登录的、登录以后有什么用（gain、note 是后端按当时的语言写好的） */
function siteNote(x: LoginSite): string {
  const day = dayLabel(x.at);
  if (x.state === "in") return [day && t("{day}登录", { day }), x.gain].filter(Boolean).join(" · ");
  if (x.state === "verified") return day ? t("{day}验证过", { day }) : t("验证过");
  return x.note || x.gain || "";
}

function siteState(x: LoginSite): { label: string; cls: string } {
  if (x.state === "in") {
    if (x.health === "expiring") {
      const d = x.remainingDays != null ? `剩 ${x.remainingDays} 天` : "即将过期";
      return { label: `即将过期 · ${d}`, cls: "st warn" };
    }
    if (x.remainingDays != null && x.remainingDays > 0) {
      return { label: `已登录 · 剩 ${x.remainingDays} 天`, cls: "st on" };
    }
    return { label: `${t("已登录")} · 长期有效`, cls: "st on" };
  }
  if (x.state === "verified") return { label: t("验证过"), cls: "st on" };
  if (x.health === "expired") return { label: "登录已失效", cls: "st err" };
  return { label: t("没有登录"), cls: "st" };
}

function LoginSites({ s, open }: { s: Settings; open: boolean }) {
  const [sites, setSites] = useState<LoginSite[] | null>(null);
  const [refreshing, setRefreshing] = useState<Record<string, boolean>>({});
  const [other, setOther] = useState(false);
  const [url, setUrl] = useState("");
  const load = () =>
    invoke<LoginSite[]>("login_sites")
      .then(setSites)
      .catch(() => setSites(null));
  useEffect(() => {
    if (open) load();
    else setOther(false);
  }, [open]);
  // 在登录窗口里登录好了、清除了、关了：刷新这一组
  useEffect(() => onEvent("login", (ev) => void (open && ev.state !== "open" && load())), [open]);
  if (!sites) return null;
  // 网站名存的是中文原文（哔哩哔哩），显示时翻译；YouTube 这类没有译文的原样显示
  const logout = (x: LoginSite) =>
    invoke("login_logout", { site: x.site })
      .then(() => {
        notify(x.state === "verified" ? t("已清除{site}的验证", { site: tAny(x.name) }) : t("已退出{site}", { site: tAny(x.name) }), t("这台电脑上存的登录状态已经删掉"));
        return load();
      })
      .catch((e) => notify(t("没有退出"), errText(e)));
  const refreshSite = async (x: LoginSite) => {
    if (refreshing[x.site]) return;
    setRefreshing((prev) => ({ ...prev, [x.site]: true }));
    try {
      const res = await invoke<{ loggedIn: boolean; remainingDays?: number | null }>("login_refresh_site", { site: x.site });
      await load();
      if (res.loggedIn) {
        notify(`已刷新${tAny(x.name)}登录态`, res.remainingDays != null ? `当前剩余有效期约 ${res.remainingDays} 天` : "登录态有效且已续活");
      } else {
        notify(`${tAny(x.name)}登录已失效`, "请点击重新登录以恢复下载能力");
      }
    } catch (e) {
      notify("刷新未完成", errText(e));
    } finally {
      setRefreshing((prev) => ({ ...prev, [x.site]: false }));
    }
  };
  const typed = normalizeUrl(url);
  const openOther = () => {
    if (!typed) return;
    openSiteLogin({ url: typed }).then((ok) => {
      if (ok) {
        setUrl("");
        setOther(false);
      }
    });
  };
  const browser = s.cookiesFromBrowser ?? "";
  // 打开开关时先用上手引导里选的浏览器（Arc 读不了，换成 Chrome）；Windows 上 Chrome、Edge 读不了，先用 Firefox
  const picked = BROWSERS.some((b) => b.value === s.browser) ? s.browser : "chrome";
  const firstBrowser = SEALED(picked) ? "firefox" : picked;
  return (
    <>
      <h3 className="cp-set-h">{t("已登录的网站")}</h3>
      <p className="cp-set-p">{t("在 sdown 里登录过的网站。登录状态只存在这台电脑上；AI 助手看不到，它让 sdown 下载时和你自己下载一样会带上。")}</p>
      <div className="cp-group">
        {sites.map((x) => {
          const badge = siteState(x);
          const isRefreshing = !!refreshing[x.site];
          return (
            <div className="cp-set-row cp-site" key={x.site}>
              <div className="who">
                <SiteIcon site={x.site} size={16} />
                <div>
                  <b>
                    {tAny(x.name)}
                    <span className={badge.cls}>{badge.label}</span>
                  </b>
                  {siteNote(x) && <small>{siteNote(x)}</small>}
                </div>
              </div>
              <div className="cp-site-acts">
                {x.state === "in" && x.keepaliveSupported && (
                  <Button
                    variant={x.health === "expiring" ? "secondary" : "ghost"}
                    size="sm"
                    className={x.health === "expiring" ? "cp-pill" : undefined}
                    loading={isRefreshing}
                    icon={<Icon icon={RefreshIcon} size={13} />}
                    onClick={() => void refreshSite(x)}
                  >
                    刷新保活
                  </Button>
                )}
                {x.state === "out" ? (
                  <Button variant="secondary" size="sm" className="cp-pill" onClick={() => openSiteLogin({ site: x.site })}>
                    {x.health === "expired" ? "重新登录" : t("登录")}
                  </Button>
                ) : (
                  <Button variant="secondary" size="sm" className="cp-pill" icon={<Icon icon={Logout01Icon} size={14} />} onClick={() => logout(x)}>
                    {x.state === "verified" ? t("清除") : t("退出")}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
        <div className="cp-site-more">
          <Button variant="ghost" size="sm" icon={<Icon icon={Add01Icon} size={14} />} aria-expanded={other} onClick={() => setOther(!other)}>
            {t("登录其他网站")}
          </Button>
        </div>
        <Collapse open={other}>
          <div className="cp-site-other">
            <TextField
              size="sm"
              aria-label={t("要登录的网站")}
              placeholder={t("网址，比如 https://www.example.com")}
              value={url}
              inputClassName="mono"
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && openOther()}
              error={url.trim() && !typed ? t("这不像一个网址") : undefined}
            />
            <Button variant="secondary" size="sm" className="cp-pill" disabled={!typed} onClick={openOther}>
              {t("打开")}
            </Button>
          </div>
        </Collapse>
      </div>
      <div className="cp-group cp-group-next">
        <div className="cp-set-sw">
          <Switch
            placement="end"
            label={t("也读取浏览器里的登录状态")}
            description={t(COOKIES_NOTE)}
            checked={!!browser}
            onChange={(e) => setSettings({ cookiesFromBrowser: e.target.checked ? firstBrowser : "" })}
          />
        </div>
        <Collapse open={!!browser}>
          <Row title={t("从哪个浏览器读")} sub={browserHint(browser)}>
            <Select size="sm" aria-label={t("从哪个浏览器读")} className="cp-set-select" value={browser || firstBrowser} onChange={(v) => setSettings({ cookiesFromBrowser: v })} options={BROWSERS} />
          </Row>
        </Collapse>
      </div>
    </>
  );
}

/* ---------------- 网络 ---------------- */

const PROXY_RE = /^(https?|socks5h?):\/\/[^\s/]+:\d+\/?$/i;

function Proxy({ s, open }: { s: Settings; open: boolean }) {
  const mode = s.proxyMode ?? "system";
  const [net, setNet] = useState<ProxyStatus | null>(null);
  useEffect(() => {
    if (open)
      invoke<ProxyStatus>("proxy_status")
        .then(setNet)
        .catch(() => setNet(null));
  }, [open, mode, s.proxyUrl]);
  const sys = net?.system;
  const sysAddr = sys?.https || sys?.http || (sys?.socks ? `socks5://${sys.socks}` : "");
  const sub =
    mode === "none"
      ? t("不经过代理，直接连接")
      : mode === "manual"
        ? t("用下面填的地址")
        : !net
          ? t("跟随系统设置")
          : sys?.pac
            ? t("跟随系统：系统用的是自动代理配置（PAC），sdown 按直连处理")
            : sysAddr
              ? t("跟随系统：{addr}", { addr: sysAddr })
              : t("跟随系统：系统里没有设代理");
  return (
    <>
      <Row title={t("代理")} sub={sub}>
        <Select
          size="sm"
          aria-label={t("代理")}
          className="cp-set-select wide"
          value={mode}
          onChange={(v) => setSettings({ proxyMode: v as Settings["proxyMode"] })}
          options={[
            { value: "system", label: t("跟随系统") },
            { value: "none", label: t("不用代理") },
            { value: "manual", label: t("手动填写") },
          ]}
        />
      </Row>
      <Collapse open={mode === "manual"}>
        <div className="cp-set-fields">
          <LazyField
            k="proxyUrl"
            value={s.proxyUrl ?? ""}
            label={t("代理地址")}
            placeholder={t("http://127.0.0.1:7890 或 socks5://127.0.0.1:1080")}
            check={(v) => (v && !PROXY_RE.test(v) ? t("要写成 协议://地址:端口，比如 http://127.0.0.1:7890") : undefined)}
          />
        </div>
      </Collapse>
    </>
  );
}

/* ---------------- 下载引擎 ---------------- */

const DEP_NAME: Record<string, string> = {
  ffmpeg: "ffmpeg",
  aria2: "aria2",
  deno: "deno",
  python: "Python",
  re: "N_m3u8DL-RE",
  bbdown: "BBDown",
  gallery_dl: "gallery-dl",
};

/** 「deno 2.9.8 (stable, release, aarch64-apple-darwin)」「ffmpeg version 8.0.1 Copyright…」只留版本号 */
function shortVersion(v?: string | null): string {
  const m = (v ?? "").match(/\d+(\.\d+)+/);
  return m ? m[0] : (v ?? "");
}

function Engines({ s, open }: { s: Settings; open: boolean }) {
  const deps = useApp((st) => st.deps);
  // undefined：还没查；null：后端还没有这个命令（第一阶段做完以前）
  const [eng, setEng] = useState<EngineStatus | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [pot, setPot] = useState<PotStatus | null>(null);
  const [installingGdl, setInstallingGdl] = useState(false);
  const [installingPot, setInstallingPot] = useState(false);
  const loadEng = () => {
    invoke<EngineStatus>("engine_status")
      .then(setEng)
      .catch(() => setEng(null));
    invoke<PotStatus>("pot_status")
      .then(setPot)
      .catch(() => setPot(null));
  };
  useEffect(() => {
    if (open) loadEng();
  }, [open]);
  const yt = deps?.find((d) => d.key === "ytdlp");
  const version = eng?.version ?? yt?.version;
  const ytPath = eng?.path ?? yt?.path ?? undefined;
  const custom = eng?.source === "custom";
  const sub = !version
    ? deps
      ? t("没找到下载组件，重新安装 sdown 可以修好")
      : t("正在检查…")
    : custom
      ? t("用的是你在设置里指定的 yt-dlp，不会自动更新")
      : eng?.checking
        ? t("正在检查更新…")
        : eng?.latest && eng.latest !== version
          ? t("有新版{version}", { version: eng.latest })
          : eng?.lastError
            ? t("上次没检查成：{error}", { error: eng.lastError })
            : eng?.lastCheck
              ? t("已经是最新的 · 上次检查：{when}", { when: whenLabel(eng.lastCheck) })
              : t("网站改版以后，要新版的下载引擎才读得到视频");
  const check = () => {
    setChecking(true);
    invoke<EngineReport>("engine_update")
      .then((r) => {
        if (r.result === "updated") notify(t("下载引擎已更新到{version}", { version: r.active ?? r.latest ?? "" }), t("之后的下载都用新版本"));
        else if (r.result === "latest") notify(t("已经是最新的"), `yt-dlp ${r.current ?? version ?? ""}`);
        else notify(r.result === "skipped" ? t("这次没有检查") : t("没有更新"), r.message);
      })
      .catch((e) => notify(t("没有检查成"), errText(e)))
      .finally(() => {
        setChecking(false);
        loadEng();
        loadDeps();
      });
  };
  // JS 运行时：yt-dlp 读 YouTube 要用（安装包自带 deno；设置里指定的、系统里的 node / bun 也行）
  const js = deps?.find((d) => d.key === "deno");
  const jsKind = eng?.jsRuntime?.kind ?? "deno";
  const jsPath = eng?.jsRuntime?.path ?? js?.path;
  const gdl = deps?.find((d) => d.key === "gallery_dl");
  const others = (deps ?? []).filter((d) => d.key !== "ytdlp" && d.key !== "whisper" && d.key !== "deno");

  const installGdl = () => {
    setInstallingGdl(true);
    invoke<string>("install_gallery_dl")
      .then((ver) => {
        notify("gallery-dl 安装完成", ver || "已支持 400+ 图集与插画站");
        loadDeps();
      })
      .catch((e) => notify("安装 gallery-dl 失败", errText(e)))
      .finally(() => setInstallingGdl(false));
  };

  const installPot = () => {
    setInstallingPot(true);
    invoke<PotStatus>("install_pot_plugin")
      .then((st) => {
        setPot(st);
        notify("YouTube PO Token 插件已就绪", "可在下方填入本地 bgutil 服务地址（如 http://127.0.0.1:4416）");
      })
      .catch((e) => notify("安装 PO Token 插件失败", errText(e)))
      .finally(() => setInstallingPot(false));
  };
  return (
    <>
      <Row title={<span title={ytPath}>{`yt-dlp${version ? ` ${version}` : ""}`}</span>} sub={sub}>
        {eng !== null && !custom && (
          <Button variant="secondary" size="sm" className="cp-pill" loading={checking || !!eng?.checking} onClick={check}>
            {t("检查更新")}
          </Button>
        )}
      </Row>
      <div className="cp-set-sw">
        <Switch
          placement="end"
          label={t("自动更新下载引擎")}
          description={t("网站改版后旧版本会读不到视频。每天查一次，核对官方签名后才换，新版出问题会自动换回旧版")}
          checked={s.autoUpdate ?? true}
          onChange={(e) => setSettings({ autoUpdate: e.target.checked })}
        />
      </div>
      <div className="cp-set-sw">
        <Switch
          placement="end"
          label="DASH / 复杂流优先使用 N_m3u8DL-RE"
          description="原生支持 .mpd / .m3u8 极速并发拉片、广告过滤与 ffmpeg 无损混流"
          checked={s.useRe ?? true}
          onChange={(e) => setSettings({ useRe: e.target.checked })}
        />
      </div>
      <div className="cp-set-sw">
        <Switch
          placement="end"
          label="哔哩哔哩优先使用 BBDown 高规格引擎"
          description="支持 8K、HDR、杜比视界/全景声、Hi-Res 与 ASS 弹幕；不适用时自动回退 yt-dlp"
          checked={s.useBbdown ?? true}
          onChange={(e) => setSettings({ useBbdown: e.target.checked })}
        />
      </div>
      <div className="cp-set-sw">
        <Switch
          placement="end"
          label="图集与插画站优先使用 gallery-dl"
          description="Pixiv（含动图转 MP4）、ArtStation、Patreon、Pinterest、微博、花瓣等 400+ 站点自动抓取原图；其余任意网页自动走网页原图嗅探器"
          checked={s.useGalleryDl ?? true}
          onChange={(e) => setSettings({ useGalleryDl: e.target.checked })}
        />
      </div>
      <Row
        title={<span title={gdl?.path}>{`gallery-dl${gdl?.ok ? ` ${shortVersion(gdl.version)}` : ""}`}</span>}
        sub={
          gdl?.ok
            ? gdl.source === "bundled"
              ? "已随包内置就绪（4,986 个站点提取器）· 如需追最新站点可一键安装隔离升级版"
              : "已安装隔离升级版 · 覆盖 400+ 图集、插画与创作者相册站点"
            : "一键安装到独立隔离环境，不污染本机 Python，覆盖 400+ 图集与插画站"
        }
      >
        <Button variant="secondary" size="sm" className="cp-pill" loading={installingGdl} onClick={installGdl}>
          {gdl?.ok ? "升级最新版" : "一键安装"}
        </Button>
      </Row>
      <Row title="YouTube PO Token (bgutil)" sub={pot?.pluginInstalled ? "yt-dlp 插件已装好 · 配合 bgutil 服务显著降低 YouTube 403 与人机验证" : "一键下载官方 bgutil-ytdlp-pot-provider 插件解决 YouTube 风控"}>
        <Button variant="secondary" size="sm" className="cp-pill" loading={installingPot} onClick={installPot}>
          {pot?.pluginInstalled ? "重新安装" : "安装插件"}
        </Button>
      </Row>
      {pot?.pluginInstalled && (
        <div className="cp-set-fields">
          <LazyField k="potServerUrl" value={s.potServerUrl ?? ""} label="PO Token 服务地址（可选）" placeholder="http://127.0.0.1:4416" />
        </div>
      )}
      {(js || others.length > 0) && (
        <div className="cp-engines">
          {js && (
            <span
              className="cp-engine-pill"
              data-bad={!js.ok || undefined}
              title={jsPath ? `${jsKind} · ${jsPath}` : undefined}
            >
              <i className="dot" aria-hidden />
              {jsKind} {js.ok ? shortVersion(js.version) : t("没找到")}
              <small>{js.ok ? t("读取 YouTube 用") : t("YouTube 可能读不了")}</small>
            </span>
          )}
          {others.map((d) => {
            const name = DEP_NAME[d.key] ?? d.key;
            const optionalMissing = !d.ok && d.key === "aria2";
            const tip = d.path ? `${name} · ${d.path}` : d.ok ? `${name} ${shortVersion(d.version)}` : optionalMissing ? "可选加速引擎（未安装时自动使用内置多线程下载）" : undefined;
            return (
              <span
                key={d.key}
                className="cp-engine-pill"
                data-bad={!d.ok && !optionalMissing ? true : undefined}
                data-optional={optionalMissing || undefined}
                title={tip}
              >
                <i className="dot" aria-hidden />
                {name} {d.ok ? shortVersion(d.version) : optionalMissing ? "可选" : "未安装"}
              </span>
            );
          })}
        </div>
      )}
    </>
  );
}

/** 输入框：打字时只改本地，离开输入框（或回车）才保存，免得每个字都写一次设置；保存成功后显示 1.5 秒「已保存」提示 */
function LazyField({
  k,
  value,
  label,
  placeholder,
  hint,
  type,
  check,
}: {
  k: "llmBaseUrl" | "llmModel" | "llmApiKey" | "proxyUrl" | "potServerUrl" | "extraYtdlpArgs" | "postHookCmd";
  value: string;
  label: string;
  placeholder?: string;
  hint?: ReactNode;
  type?: string;
  check?: (v: string) => string | undefined;
}) {
  const [v, setV] = useState(value);
  const [saved, setSaved] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => setV(value), [value]);
  useEffect(
    () => () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const err = check?.(v.trim());
  const save = () => {
    const val = v.trim();
    if (!err && val !== value) {
      setSettings({ [k]: val } as Partial<Settings>).then(() => {
        setSaved(true);
        if (timerRef.current != null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setSaved(false), 1500);
      });
    }
  };

  return (
    <TextField
      size="sm"
      label={
        <span className="cp-field-lbl">
          <span>{label}</span>
          {saved && (
            <span className="cp-saved-hint" role="status">
              <Icon icon={Tick02Icon} size={12} stroke={2.2} />
              已保存
            </span>
          )}
        </span>
      }
      placeholder={placeholder}
      hint={hint}
      type={type}
      value={v}
      error={err}
      inputClassName="mono"
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => {
        setV(e.target.value);
        if (saved) setSaved(false);
      }}
      onBlur={save}
      onKeyDown={(e) => e.key === "Enter" && save()}
    />
  );
}
