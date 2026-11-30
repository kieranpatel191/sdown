// 订阅追更页：创作者频道与 RSS 自动巡检、新片提醒与一键入库。
import "./agent/agent.css";
import "./channels/channels.css";
import {
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Download04Icon,
  FileVideoIcon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { AlertDialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { IconButton } from "@/components/ui/icon-button";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { TextField } from "@/components/ui/text-field";
import { errText, invoke } from "@/lib/bridge";
import { whenLabel } from "@/lib/format";
import { notify } from "@/lib/notify";
import { go } from "@/lib/route";
import { addJob } from "@/lib/store";
import type { CheckResult, SubItem, Subscription } from "@/lib/types";
import { Collapse, Icon, SiteIcon } from "@/parts";
import { Topbar } from "@/shell/Topbar";

function formatInterval(mins: number): string {
  if (mins === 30) return "每 30 分钟";
  if (mins === 60) return "每小时";
  if (mins === 360) return "每 6 小时";
  if (mins === 1440) return "每天";
  if (mins >= 1440 && mins % 1440 === 0) return `每 ${mins / 1440} 天`;
  if (mins >= 60 && mins % 60 === 0) return `每 ${mins / 60} 小时`;
  return `每 ${mins} 分钟`;
}

export function Subscriptions() {
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [url, setUrl] = useState("");
  const [interval, setIntervalVal] = useState("60");
  const [autoDl, setAutoDl] = useState(true);
  const [dlLatest, setDlLatest] = useState(false);
  const [adding, setAdding] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [removing, setRemoving] = useState<Subscription | null>(null);
  const autoExpandedOnce = useRef(false);
  const lastRemove = useRef<Subscription | null>(null);
  if (removing) lastRemove.current = removing;
  const rSub = lastRemove.current;

  const load = useCallback(async () => {
    try {
      const list = await invoke<Subscription[]>("subs_list");
      setSubs(list);
      if (!autoExpandedOnce.current && list.length > 0 && list[0].recent.length > 0) {
        autoExpandedOnce.current = true;
        setExpanded((prev) => (Object.keys(prev).length ? prev : { [list[0].id]: true }));
      }
    } catch {
      /* 忽略初始化错误 */
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const add = async () => {
    if (adding) return;
    const u = url.trim();
    if (!u) {
      notify("请粘贴创作者主页或 RSS 链接");
      return;
    }
    setAdding(true);
    try {
      const created = await invoke<Subscription>("subs_add", {
        url: u,
        intervalMins: Number(interval),
        autoDownload: autoDl,
        downloadLatestNow: dlLatest,
      });
      setUrl("");
      setSubs((prev) => [created, ...prev.filter((x) => x.id !== created.id)]);
      if (created.recent.length > 0) {
        setExpanded((prev) => ({ ...prev, [created.id]: true }));
      }
      notify("已关注更新", `${created.name} · 有新作品时将${autoDl ? "自动下载入库" : "列在这里等你挑选"}`);
    } catch (e) {
      notify("未能添加订阅", errText(e));
    } finally {
      setAdding(false);
    }
  };

  const checkOne = async (id: string) => {
    if (checkingId) return;
    setCheckingId(id);
    try {
      const res = await invoke<CheckResult>("subs_check", { id });
      await load();
      if (res.error) notify("检查更新未完成", res.error);
      else if (res.newCount > 0) {
        setExpanded((prev) => ({ ...prev, [id]: true }));
        notify(`发现 ${res.newCount} 条新内容`, res.queued > 0 ? `已自动加入下载 ${res.queued} 条` : "已在下方展开，点一下即可下载");
      } else notify("已经是最新内容", "暂时没有发现新发布的作品");
    } catch (e) {
      notify("检查失败", errText(e));
    } finally {
      setCheckingId(null);
    }
  };

  const checkAll = async () => {
    if (checkingAll) return;
    setCheckingAll(true);
    try {
      const list = await invoke<CheckResult[]>("subs_check_all");
      await load();
      const totalNew = list.reduce((a, b) => a + b.newCount, 0);
      const totalQueued = list.reduce((a, b) => a + b.queued, 0);
      const failed = list.filter((r) => !!r.error).length;
      if (failed > 0) {
        const parts: string[] = [];
        if (totalNew > 0) parts.push(`新增 ${totalNew} 条`);
        if (totalQueued > 0) parts.push(`已开始下载 ${totalQueued} 条`);
        parts.push(`${failed} 个订阅源暂时无法连接`);
        notify("已完成检查", parts.join(" · "));
      } else {
        notify(
          totalNew > 0 ? `检查完成 · 发现 ${totalNew} 条更新` : "全部已是最新",
          totalQueued > 0 ? `已自动加入下载 ${totalQueued} 条` : undefined,
        );
      }
    } catch (e) {
      notify("检查更新失败", errText(e));
    } finally {
      setCheckingAll(false);
    }
  };

  const toggleAuto = async (sub: Subscription, v: boolean) => {
    try {
      const next = await invoke<Subscription[]>("subs_toggle", { id: sub.id, autoDownload: v });
      setSubs(next);
    } catch (e) {
      notify("切换自动下载失败", errText(e));
    }
  };

  const toggleEnabled = async (sub: Subscription) => {
    const nextEnabled = !sub.enabled;
    try {
      const next = await invoke<Subscription[]>("subs_toggle", { id: sub.id, enabled: nextEnabled });
      setSubs(next);
      notify(nextEnabled ? "已恢复更新检查" : "已暂停更新检查", sub.name);
    } catch (e) {
      notify("操作未完成", errText(e));
    }
  };

  const remove = async (sub: Subscription) => {
    try {
      const next = await invoke<Subscription[]>("subs_remove", { id: sub.id });
      setSubs(next);
      notify("已取消订阅", sub.name);
    } catch (e) {
      notify("取消订阅失败", errText(e));
    }
  };

  const downloadItem = async (it: SubItem) => {
    try {
      const j = await addJob({ url: it.url, page_title: it.title, origin: "ui" });
      notify("已加入下载", it.title);
      go("downloads", { t: j.id });
    } catch (e) {
      notify("未能开始下载", errText(e));
    }
  };

  const activeCount = subs.filter((s) => s.enabled).length;

  return (
    <main className="cp-main solo">
      <div className="cp-col cp-page">
        <Topbar
          title="订阅追更"
          sub={subs.length ? `${activeCount} 个频道追更中` : ""}
          end={
            subs.length > 0 ? (
              <Button size="sm" variant="secondary" className="cp-pill" loading={checkingAll} icon={<Icon icon={RefreshIcon} size={14} />} onClick={checkAll}>
                立即检查更新
              </Button>
            ) : undefined
          }
        />

        <div className="cp-page-in sd-cap-wrap">
          <div className="sd-cap-stack">
            <section className="cp-pane sd-wx-ctl">
              <div className="sd-sub-composer-head">
                <b>添加常看的创作者或播客</b>
                <span>粘贴 YouTube 频道、B 站个人空间或 RSS 地址；首次添加只记录当前进度，不会把往期旧视频全部下载下来。</span>
              </div>

              <div className="sd-sn-bar">
                <TextField
                  size="sm"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) add();
                  }}
                  placeholder="粘贴 YouTube 频道 (@名称)、B 站主页或 RSS 链接"
                />
                <Select
                  size="sm"
                  aria-label="检查频率"
                  value={interval}
                  onChange={setIntervalVal}
                  options={[
                    { value: "30", label: "每 30 分钟" },
                    { value: "60", label: "每小时" },
                    { value: "360", label: "每 6 小时" },
                    { value: "1440", label: "每天" },
                  ]}
                />
                <Button size="sm" variant="primary" className="cp-pill" loading={adding} icon={<Icon icon={PlusSignIcon} size={14} />} onClick={add}>
                  添加订阅
                </Button>
              </div>

              <div className="sd-sub-opts">
                <Switch size="sm" label="有新作品时自动下载到素材库" checked={autoDl} onChange={(e) => setAutoDl(e.target.checked)} />
                <Switch size="sm" label="顺便下载最新一期" checked={dlLatest} onChange={(e) => setDlLatest(e.target.checked)} />
              </div>
            </section>

            <section className="cp-sec">
              <div className="cp-sec-h">
                <h2>关注的创作者{subs.length ? `（${subs.length}）` : ""}</h2>
              </div>

              {subs.length === 0 ? (
                <div className="cp-pane cp-pane-empty">
                  <EmptyState
                    bare
                    title="还没有关注任何频道"
                    text="把常追的创作者主页粘贴在上方，新视频发布后会自动帮你存进素材库。"
                  />
                </div>
              ) : (
                <div className="sd-sub-cards">
                  {subs.map((s) => {
                    const open = !!expanded[s.id];
                    return (
                      <article className="cp-pane sd-sub-card" data-paused={!s.enabled ? "true" : undefined} key={s.id}>
                        <div className="sd-sub-head">
                          <div className="sd-sub-avatar">
                            <SiteIcon site={s.url} size={17} />
                          </div>

                          <div className="sd-sub-info">
                            <div className="sd-sub-title-row">
                              <span className="name">{s.name}</span>
                              <span className="sd-kind-tag">{formatInterval(s.intervalMins)}</span>
                              {!s.enabled && <span className="sd-kind-tag">已暂停</span>}
                            </div>
                            <div className="sd-sub-meta">
                              {s.lastCheck ? <span>上次检查：{whenLabel(s.lastCheck)}</span> : <span>刚刚添加</span>}
                              <span className="sep">·</span>
                              <span className="url">{s.url.replace(/^https?:\/\/(www\.)?/, "")}</span>
                              {s.lastError && <span className="err">{s.lastError}</span>}
                            </div>
                          </div>

                          <div className="sd-sub-ops">
                            <Switch
                              size="sm"
                              label="自动下载"
                              checked={s.autoDownload}
                              onChange={(e) => toggleAuto(s, e.target.checked)}
                            />
                            {s.recent.length > 0 && (
                              <button
                                type="button"
                                className="sd-sub-expand"
                                aria-expanded={open}
                                onClick={() => setExpanded((p) => ({ ...p, [s.id]: !open }))}
                              >
                                <span>近期作品 ({s.recent.length})</span>
                                <Icon icon={ArrowDown01Icon} size={13} className="chev" />
                              </button>
                            )}
                            <Button
                              size="sm"
                              variant="ghost"
                              loading={checkingId === s.id}
                              icon={<Icon icon={RefreshIcon} size={13} />}
                              onClick={() => checkOne(s.id)}
                            >
                              检查
                            </Button>
                            <IconButton
                              size="sm"
                              icon={s.enabled ? PauseIcon : PlayIcon}
                              label={s.enabled ? "暂停追更" : "恢复追更"}
                              onClick={() => toggleEnabled(s)}
                            />
                            <IconButton
                              size="sm"
                              icon={Delete02Icon}
                              label="取消订阅"
                              onClick={() => setRemoving(s)}
                            />
                          </div>
                        </div>

                        <Collapse open={open && s.recent.length > 0}>
                          <div className="sd-sub-eps">
                            {s.recent.map((it) => (
                              <div className="sd-sub-ep" key={it.id}>
                                <div className="ep-thumb">
                                  {it.thumb ? (
                                    <img src={it.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" />
                                  ) : (
                                    <Icon icon={FileVideoIcon} size={14} />
                                  )}
                                </div>
                                <div className="ep-body">
                                  <div className="ep-title" title={it.title}>
                                    {it.title}
                                  </div>
                                  <div className="ep-meta">
                                    {it.publishedAt && <span>{it.publishedAt}</span>}
                                    {it.downloaded && (
                                      <span className="ep-saved">
                                        <Icon icon={CheckmarkCircle02Icon} size={12} />
                                        已存素材库
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <Button
                                  size="sm"
                                  variant={it.downloaded ? "ghost" : "secondary"}
                                  className="cp-pill"
                                  icon={<Icon icon={Download04Icon} size={13} />}
                                  onClick={() => downloadItem(it)}
                                >
                                  {it.downloaded ? "再下一次" : "下载"}
                                </Button>
                              </div>
                            ))}
                          </div>
                        </Collapse>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>

      <AlertDialog
        className="cp"
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title="取消这个订阅？"
        description={rSub?.name}
        confirmLabel="取消订阅"
        cancelLabel="保留"
        danger
        onConfirm={() => {
          if (rSub) remove(rSub);
        }}
      >
        <p className="cp-dlg-p">取消后将不再自动检查该创作者的新视频，已经下载到素材库的内容不会受影响。</p>
      </AlertDialog>
    </main>
  );
}
