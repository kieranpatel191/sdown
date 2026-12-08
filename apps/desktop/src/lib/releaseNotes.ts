// 更新说明：每个版本一份 apps/desktop/release-notes/<版本>.json，每条一句话，支持 **粗体** 开头作为小标题。
import { lang, type Lang } from "@/i18n";
import { newerVersion } from "./appUpdate";

export type Notes = Partial<Record<Lang, string[]>>;
type NotesFile = { version: string; notes: Notes };

const files = import.meta.glob<NotesFile>("../../release-notes/*.json", { eager: true, import: "default" });
let sorted: NotesFile[] | null = null;

function bundled(): NotesFile[] {
  sorted ??= Object.values(files)
    .filter((f) => typeof f?.version === "string" && !!f.notes && typeof f.notes === "object")
    .sort((a, b) => (newerVersion(a.version, b.version) ? -1 : newerVersion(b.version, a.version) ? 1 : 0));
  return sorted;
}

export function pickNotes(n: Notes | null | undefined, l: Lang = lang()): string[] {
  if (!n) return [];
  const order: Lang[] = l === "zh-TW" ? ["zh-TW", "zh-CN", "en"] : l === "en" ? ["en", "zh-CN"] : [l, "zh-CN", "en"];
  for (const k of order) {
    const v = n[k];
    if (Array.isArray(v)) {
      const items = v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
      if (items.length) return items;
    }
  }
  return [];
}

export function parseNotes(s?: string | null): Notes | null {
  if (!s) return null;
  try {
    const v: unknown = JSON.parse(s);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Notes;
  } catch {
    /* 非 JSON 格式则按普通文本回退 */
  }
  return null;
}

export function upcomingNotes(raw?: string | null): string[] {
  return pickNotes(parseNotes(raw));
}

export function notesOf(version: string): string[] {
  return pickNotes(bundled().find((f) => f.version === version)?.notes);
}

export function notesSince(from: string | null | undefined, to: string): { version: string; items: string[] }[] {
  return bundled()
    .filter((f) => (!from || newerVersion(f.version, from)) && !newerVersion(f.version, to))
    .map((f) => ({ version: f.version, items: pickNotes(f.notes) }))
    .filter((g) => g.items.length > 0);
}

export function noteParts(s: string): { text: string; bold: boolean }[] {
  return s
    .split(/\*\*(.+?)\*\*/)
    .map((text, i) => ({ text, bold: i % 2 === 1 }))
    .filter((p) => p.text !== "");
}
