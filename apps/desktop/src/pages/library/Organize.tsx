// 素材库「AI 自动归类」与「管理分类」弹窗（支持本机 ACP、云端 API、内置离线 Metal 小模型，预览确认后一次性写入）。
import { AlertCircleIcon, Delete02Icon, GitMergeIcon, MoreHorizontalIcon, PlusSignIcon, SparklesIcon } from "@hugeicons/core-free-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu, type DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ShimmerText } from "@/components/ui/shimmer-loader";
import { TextField } from "@/components/ui/text-field";
import { t } from "@/i18n";
import { errText, fileSrc, invoke } from "@/lib/bridge";
import { notify } from "@/lib/notify";
import { loadCategories, useApp } from "@/lib/store";
import type { Category } from "@/lib/types";
import { Icon, ProgressBar, Swap } from "@/parts";
import { openDialog } from "@/shell/actions";
import { deleteCategory, mergeCategory, saveCategory, tokenText, type Edit, type Estimate, type Proposal } from "./categories";
import "./organize.css";

export type OrganizeMode = "organize" | "manage";
type Step = "intro" | "run" | "review" | "error";

const EASE_HEIGHT = [0.25, 1, 0.5, 1] as const;
const EXIT = { duration: 0.15, ease: [0.23, 1, 0.32, 1] as const };

function AutoHeight({ children }: { children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  const [h, setH] = useState<number | "auto">("auto");
  const reduce = useReducedMotion();
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <motion.div animate={{ height: h }} initial={false} transition={reduce ? { duration: 0 } : { duration: 0.27, ease: EASE_HEIGHT }} style={{ overflow: "hidden" }}>
      <div ref={inner}>{children}</div>
    </motion.div>
  );
}

export function OrganizeDialog({ open, mode, onClose, onMode }: { open: boolean; mode: OrganizeMode; onClose: () => void; onMode: (m: OrganizeMode) => void }) {
  return mode === "manage" ? <Manage open={open} onClose={onClose} onOrganize={() => onMode("organize")} /> : <Organize open={open} onClose={onClose} />;
}

function Organize({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [step, setStep] = useState<Step>("intro");
  const [est, setEst] = useState<Estimate | null>(null);
  const [prop, setProp] = useState<Proposal | null>(null);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const tasks = useApp((s) => s.tasks);
  const since = useRef(0);
  const runGen = useRef(0);
  const settings = useApp((s) => s.settings);

  useEffect(() => {
    runGen.current += 1;
    if (!open) return;
    setStep("intro");
    setProp(null);
    setEdits({});
    setErr("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    invoke<Estimate>("categorize_estimate")
      .then((v) => {
        if (alive) setEst(v);
      })
      .catch(() => {
        if (alive) setEst(null);
      });
    return () => {
      alive = false;
    };
  }, [open, settings?.llmBaseUrl, settings?.llmModel, settings?.localLlmModel, settings?.aiSendCovers]);

  const task = useMemo(() => {
    if (step !== "run") return null;
    const L = Object.values(tasks).filter((x) => x.kind === "categorize" && x.id > since.current);
    return L.sort((a, b) => b.id - a.id)[0] ?? null;
  }, [tasks, step]);

  const start = async () => {
    const gen = ++runGen.current;
    since.current = Math.max(0, ...Object.keys(tasks).map(Number));
    setStep("run");
    try {
      const p = await invoke<Proposal>("categorize_propose");
      if (gen !== runGen.current) {
        invoke("categorize_discard").catch(() => undefined);
        return;
      }
      setProp(p);
      setEdits({});
      setStep("review");
    } catch (e) {
      if (gen !== runGen.current) return;
      const m = errText(e);
      if (m === "CANCELLED") setStep("intro");
      else {
        setErr(m.replace(/^[A-Z_]+: /, ""));
        setStep("error");
      }
    }
  };

  const close = () => {
    runGen.current += 1;
    if (step === "run" && task) invoke("task_cancel", { id: task.id }).catch(() => undefined);
    if (step === "review") invoke("categorize_discard").catch(() => undefined);
    onClose();
  };

  const kept = prop ? prop.categories.filter((c) => !edits[c.key]?.drop && !edits[c.key]?.into) : [];
  const counts = useMemo(() => {
    const m: Record<string, number> = {};
    let none = prop?.none ?? 0;
    if (!prop) return { m, none };
    const target = (k: string): string | null => {
      for (let i = 0, cur = k; i < 16; i++) {
        const e = edits[cur];
        if (e?.drop) return null;
        if (e?.into && e.into !== cur) cur = e.into;
        else return cur;
      }
      return null;
    };
    for (const c of prop.categories) {
      const to = target(c.key);
      if (to) m[to] = (m[to] ?? 0) + c.count;
      else none += c.count;
    }
    return { m, none };
  }, [prop, edits]);

  const apply = async () => {
    setBusy(true);
    try {
      const list: Edit[] = prop!.categories.map((c) => ({ ...edits[c.key], key: c.key }));
      const r = await invoke<{ categories: number; filed: number; none: number }>("categorize_apply", { edits: list });
      await loadCategories();
      onClose();
      const note = [`${r.filed} 项已归入分类`, r.none ? `${r.none} 项暂留在未分类` : ""].filter(Boolean).join("，");
      notify(`整理完成：共 ${r.categories} 个分类`, note);
    } catch (e) {
      notify("未能应用这套分类", errText(e));
    } finally {
      setBusy(false);
    }
  };

  const title = step === "review" ? `拟定 ${kept.length} 个分类` : "用 AI 自动整理素材库";

  const footer =
    step === "intro" ? (
      <>
        <Button variant="secondary" className="cp-pill" onClick={close}>
          {t("取消")}
        </Button>
        {est?.hasModel ? (
          <Button className="cp-pill" icon={<Icon icon={SparklesIcon} size={14} />} disabled={!est.items} onClick={start} data-autofocus>
            开始整理
          </Button>
        ) : (
          <Button
            className="cp-pill"
            data-autofocus
            onClick={() => {
              onClose();
              openDialog("settings", "ai");
            }}
          >
            去设置 AI 引擎
          </Button>
        )}
      </>
    ) : step === "run" ? (
      <Button variant="secondary" className="cp-pill" onClick={close}>
        取消整理
      </Button>
    ) : step === "error" ? (
      <>
        <Button variant="secondary" className="cp-pill" onClick={onClose}>
          {t("关闭")}
        </Button>
        <Button className="cp-pill" onClick={start} data-autofocus>
          再试一次
        </Button>
      </>
    ) : (
      <>
        <Button variant="secondary" className="cp-pill" onClick={close}>
          不用了
        </Button>
        <Button className="cp-pill" disabled={!kept.length || busy} onClick={apply} data-autofocus>
          应用这套分类
        </Button>
      </>
    );

  return (
    <Dialog
      className="cp org-dlg"
      open={open}
      onOpenChange={(o) => !o && close()}
      size="md"
      title={title}
      closeLabel={t("关闭")}
      closeOnBackdrop={step !== "run" && step !== "review"}
      footer={footer}
    >
      <AutoHeight>
        <Swap k={step}>
          {step === "intro" && <Intro est={est} />}
          {step === "run" && <Running pct={task?.pct ?? 0} note={task?.note} />}
          {step === "error" && (
            <div className="cp-note org-err" data-tone="err">
              <Icon icon={AlertCircleIcon} size={16} />
              <div className="grow">
                这次整理未能完成
                <small>{err}</small>
              </div>
            </div>
          )}
          {step === "review" && prop && (
            <Review
              prop={prop}
              kept={kept}
              counts={counts}
              edit={(k, e) => setEdits((E) => ({ ...E, [k]: { ...E[k], ...e, key: k } }))}
            />
          )}
        </Swap>
      </AutoHeight>
    </Dialog>
  );
}

function Intro({ est }: { est: Estimate | null }) {
  if (!est) return <div className="org-body org-wait" />;
  return (
    <div className="org-body">
      <p className="cp-dlg-p">
        按内容主题将素材归纳为不超过 8 个清晰分类，并补充 2–3 个检索标签。先预览再确认，支持直接改名、合并或删除；后续新下载的素材可自动归入对应分类。
      </p>
      {!est.hasModel ? (
        <div className="cp-note" data-tone="warn">
          <Icon icon={SparklesIcon} size={16} />
          <div className="grow">
            尚未检测到可用的 AI 引擎
            <small>可在「设置 › 字幕与 AI」启用本机 ACP 智能体、一键下载内置离线小模型，或填写任意 OpenAI 兼容 API。</small>
          </div>
        </div>
      ) : !est.items ? (
        <div className="cp-note">
          <div className="grow">{est.existing ? "全部素材已由你手动固定分类，暂无待整理项目" : "素材库还是空的，先下载或导入一些素材再来"}</div>
        </div>
      ) : (
        <dl className="cp-kv org-kv">
          <dt>执行引擎</dt>
          <dd>
            <span className="mono">{est.host}</span> · {est.model}
          </dd>
          <dt>整理范围</dt>
          <dd>
            {est.items} 项素材的标题、简介与来源信息
            {est.covers > 0 && <small>其中 {est.covers} 项简介较少，将自动识别封面辅助判断</small>}
            {est.speech > 0 && <small>其中 {est.speech} 项将附带字幕前 240 字辅助判断</small>}
          </dd>
          <dt>预计规模</dt>
          <dd>
            约 {tokenText(est.tokens)} tokens
            <small>确认前不会修改素材库，随时可取消</small>
          </dd>
          {est.existing > 0 && (
            <>
              <dt>已有保护</dt>
              <dd>{est.userFiled ? `你自建的分类与手动固定的 ${est.userFiled} 项素材保持不动` : "你自建的分类保持不动，AI 分类将重新梳理"}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}

function Running({ pct, note }: { pct: number; note?: string }) {
  return (
    <div className="org-body org-run">
      <ProgressBar p={pct / 100} indeterminate={pct <= 0} tick={400} label="整理进度" />
      <div className="org-run-note" aria-live="polite">
        {note && /\d/.test(note) ? note : <ShimmerText className="cp-wait">{note || "正在准备素材摘要…"}</ShimmerText>}
      </div>
      <p className="org-run-hint">关闭此窗口即可取消；已生成的封面描述会自动缓存，无需重复识别。</p>
    </div>
  );
}

function Covers({ samples }: { samples: { id: number; title: string; thumb?: string | null }[] }) {
  return (
    <div className="org-covers" aria-hidden>
      {samples.slice(0, 3).map((s) => (s.thumb ? <img key={s.id} src={fileSrc(s.thumb)} alt="" loading="lazy" decoding="async" /> : <span key={s.id} className="ph" />))}
      {!samples.length && <span className="ph" />}
    </div>
  );
}

function Review({
  prop,
  kept,
  counts,
  edit,
}: {
  prop: Proposal;
  kept: Proposal["categories"];
  counts: { m: Record<string, number>; none: number };
  edit: (key: string, e: Partial<Edit>) => void;
}) {
  const reduce = useReducedMotion();
  return (
    <div className="org-body">
      <p className="cp-dlg-p">
        已梳理 {prop.total} 项素材{prop.engine ? `（${prop.engine}）` : ""}。可直接改名、合并进其他类或删去多余类，点击「应用这套分类」后生效。
      </p>
      <motion.ul className="org-list" layoutScroll>
        <AnimatePresence mode="popLayout" initial={false}>
          {kept.map((c) => {
            const others = kept.filter((x) => x.key !== c.key);
            const items: DropdownMenuItem[] = [
              ...(others.length ? [{ label: "并入其他分类", icon: GitMergeIcon, submenu: others.map((o) => ({ label: o.name, onSelect: () => edit(c.key, { into: o.key }) })) }] : []),
              { label: "不要这一类", icon: Delete02Icon, danger: true, divider: others.length > 0, onSelect: () => edit(c.key, { drop: true }) },
            ];
            return (
              <motion.li
                key={c.key}
                layout={reduce ? false : "position"}
                className="org-row"
                exit={{ opacity: 0, scale: reduce ? 1 : 0.95, transition: EXIT }}
                transition={{ type: "spring", duration: 0.3, bounce: 0 }}
              >
                <Covers samples={c.samples} />
                <div className="org-main">
                  {c.fixed ? (
                    <b className="org-fixed">{c.name}</b>
                  ) : (
                    <NameField value={c.name} label="分类名" onChange={(name) => edit(c.key, { name })} />
                  )}
                  {c.desc && <small>{c.desc}</small>}
                </div>
                <span className="org-n num">{counts.m[c.key] ?? 0} 项</span>
                {c.fixed ? (
                  <span className="org-tag">已固定</span>
                ) : (
                  <DropdownMenu
                    align="end"
                    aria-label="分类操作"
                    items={items}
                    trigger={({ triggerProps }) => (
                      <button className="cp-round org-more" aria-label="分类操作" {...triggerProps}>
                        <Icon icon={MoreHorizontalIcon} size={16} />
                      </button>
                    )}
                  />
                )}
              </motion.li>
            );
          })}
        </AnimatePresence>
      </motion.ul>
      {counts.none > 0 && <p className="org-none">另有 {counts.none} 项置信度较低，暂留在未分类，之后可随时手动调整。</p>}
    </div>
  );
}

function NameField({ value, label, onChange, placeholder }: { value: string; label: string; onChange: (v: string) => void; placeholder?: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const commit = () => {
    const n = v.trim();
    if (n && n !== value) onChange(n);
    else setV(value);
  };
  return (
    <TextField
      size="sm"
      aria-label={label}
      placeholder={placeholder}
      className="org-name"
      value={v}
      maxLength={24}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          e.stopPropagation();
          setV(value);
        }
      }}
    />
  );
}

function Manage({ open, onClose, onOrganize }: { open: boolean; onClose: () => void; onOrganize: () => void }) {
  const cats = useApp((s) => s.categories);
  const none = useApp((s) => s.uncategorized);
  const reduce = useReducedMotion();
  const [adding, setAdding] = useState("");

  const menu = (c: Category): DropdownMenuItem[] => {
    const others = cats.filter((x) => x.id !== c.id);
    return [
      ...(others.length ? [{ label: "并入其他分类", icon: GitMergeIcon, submenu: others.map((o) => ({ label: o.name, onSelect: () => mergeCategory(c, o) })) }] : []),
      { label: "删除这一类", icon: Delete02Icon, danger: true, divider: others.length > 0, onSelect: () => deleteCategory(c) },
    ];
  };

  const add = async () => {
    const n = adding.trim();
    if (!n) return;
    if (await saveCategory(n)) setAdding("");
  };

  return (
    <Dialog
      className="cp org-dlg"
      open={open}
      onOpenChange={(o) => !o && onClose()}
      size="md"
      title="管理素材分类"
      closeLabel={t("关闭")}
      footer={
        <>
          <Button variant="secondary" className="cp-pill" icon={<Icon icon={SparklesIcon} size={14} />} onClick={onOrganize}>
            AI 重新整理
          </Button>
          <Button className="cp-pill" onClick={onClose} data-autofocus>
            {t("完成")}
          </Button>
        </>
      }
    >
      <div className="org-body">
        <p className="cp-dlg-p">改名、合并或删除立即生效。删除分类不会删除素材文件，里面的素材会放回未分类。</p>
        <motion.ul className="org-list" layoutScroll>
          <AnimatePresence mode="popLayout" initial={false}>
            {cats.map((c) => (
              <motion.li
                key={c.id}
                layout={reduce ? false : "position"}
                className="org-row"
                exit={{ opacity: 0, scale: reduce ? 1 : 0.95, transition: EXIT }}
                transition={{ type: "spring", duration: 0.3, bounce: 0 }}
              >
                <div className="org-main">
                  <NameField value={c.name} label="分类名" onChange={(name) => saveCategory(name, c.id)} />
                  {c.desc && <small>{c.desc}</small>}
                </div>
                <span className="org-n num">{c.count} 项</span>
                <DropdownMenu
                  align="end"
                  aria-label="分类操作"
                  items={menu(c)}
                  trigger={({ triggerProps }) => (
                    <button className="cp-round org-more" aria-label="分类操作" {...triggerProps}>
                      <Icon icon={MoreHorizontalIcon} size={16} />
                    </button>
                  )}
                />
              </motion.li>
            ))}
          </AnimatePresence>
          <li className="org-row org-add">
            <div className="org-main">
              <TextField
                size="sm"
                aria-label="新建分类名"
                placeholder="输入新分类名称，按回车创建"
                prefix={<Icon icon={PlusSignIcon} size={14} />}
                value={adding}
                maxLength={24}
                onChange={(e) => setAdding(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void add();
                  }
                }}
              />
            </div>
          </li>
        </motion.ul>
        {none > 0 && <p className="org-none">当前还有 {none} 项素材未分类。</p>}
      </div>
    </Dialog>
  );
}
