// sdown 应用自身更新在界面上的几处：侧栏的一行（下好了 / 有新版时出现）、重新打开确认弹窗、更新后首次启动的「已更新到」。
import { CircleArrowUp01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { AlertDialog, Dialog } from "@/components/ui/dialog";
import { t } from "@/i18n";
import {
  announceUpdated,
  downloadUpdate,
  interrupted,
  onUpdateStatus,
  openRelease,
  requestRestart,
  restartNow,
  setRestartAsk,
  useRestartAsk,
} from "@/lib/appUpdate";
import { noteParts, notesSince, upcomingNotes } from "@/lib/releaseNotes";
import { useApp } from "@/lib/store";
import { Collapse, Icon } from "@/parts";

export function NoteList({ items }: { items: string[] }) {
  return (
    <ul className="cp-notes">
      {items.map((x, i) => (
        <li key={i}>
          {noteParts(x).map((p, j) => (p.bold ? <b key={j}>{p.text}</b> : <span key={j}>{p.text}</span>))}
        </li>
      ))}
    </ul>
  );
}

/** 侧栏提示行：仅在可安装的新版本已就绪或可用时显示 */
export function UpdateRow() {
  const st = useApp((s) => s.appUpdate);
  const ready = st?.state === "ready";
  const show = !!st && !st.blocked && !!st.latest && (ready || st.state === "available");
  return (
    <Collapse open={show}>
      <div className="cp-side-update">
        <button className="cp-side-row" onClick={() => (ready ? requestRestart() : void downloadUpdate())}>
          <span className="glyph">
            <Icon icon={CircleArrowUp01Icon} size={15} />
          </span>
          <span className="t">{ready ? `更新到 v${st?.latest ?? ""}` : `有新版本 v${st?.latest ?? ""}`}</span>
          <span className="trail">{ready ? "重新打开" : "更新"}</span>
        </button>
      </div>
    </Collapse>
  );
}

let whatsNewChecked = false;

/** 挂在主窗口：处理更新后首次启动提示、手动下载完成后触发重启、以及重启确认弹窗 */
export function AppUpdateHost() {
  const st = useApp((s) => s.appUpdate);
  const jobs = useApp((s) => s.jobs);
  const open = useRestartAsk();
  const [since, setSince] = useState<{ version: string; items: string[] }[] | null>(null);

  useEffect(() => {
    if (!st) return;
    if (st.updatedFrom && !whatsNewChecked) {
      whatsNewChecked = true;
      const groups = notesSince(st.updatedFrom, st.current);
      if (groups.length) setSince(groups);
      else announceUpdated(st);
    }
    onUpdateStatus(st);
  }, [st]);

  const { downloads, recordings } = interrupted(jobs);
  const coming = upcomingNotes(st?.notes);
  const v = st?.latest ?? "";

  return (
    <>
      <AlertDialog
        className="cp"
        open={open}
        onOpenChange={(o) => !o && setRestartAsk(false)}
        size={coming.length ? "md" : "sm"}
        title={coming.length && v ? `更新到 sdown v${v}` : "重新打开 sdown 并更新？"}
        description={coming.length ? "这一版有什么新内容" : undefined}
        confirmLabel="重新打开"
        cancelLabel="以后再说"
        onConfirm={() => restartNow()}
      >
        {coming.length > 0 && <NoteList items={coming} />}
        {downloads > 0 && <p className="cp-dlg-p">还有 {downloads} 个任务在下载，重新打开后会自动接着下载。</p>}
        {recordings > 0 && <p className="cp-dlg-p">正在录制的 {recordings} 个直播会先安全停止，已录制部分会保留完整。</p>}
      </AlertDialog>
      {st && (
        <WhatsNew
          groups={since ?? []}
          open={!!since}
          onClose={() => setSince(null)}
          from={st.updatedFrom ?? ""}
          current={st.current}
        />
      )}
    </>
  );
}

function WhatsNew({
  groups,
  open,
  onClose,
  from,
  current,
}: {
  groups: { version: string; items: string[] }[];
  open: boolean;
  onClose: () => void;
  from: string;
  current: string;
}) {
  const [shown, setShown] = useState(groups);
  useEffect(() => {
    if (groups.length) setShown(groups);
  }, [groups]);
  const many = shown.length > 1;
  return (
    <Dialog
      className="cp"
      open={open}
      onOpenChange={(o) => !o && onClose()}
      size="md"
      title={`已更新到 sdown v${current}`}
      description={many ? `从 v${from} 到 v${current} 的新内容` : "这一版有什么新内容"}
      closeLabel={t("关闭")}
      footer={
        <>
          <Button variant="secondary" className="cp-pill" onClick={() => openRelease(current)}>
            前往官网查看
          </Button>
          <Button className="cp-pill" data-autofocus onClick={onClose}>
            好的
          </Button>
        </>
      }
    >
      {many ? (
        shown.map((g) => (
          <section key={g.version} className="cp-notes-v">
            <h4>v{g.version}</h4>
            <NoteList items={g.items} />
          </section>
        ))
      ) : (
        <NoteList items={shown[0]?.items ?? []} />
      )}
    </Dialog>
  );
}
