// 素材库分类与「AI 自动归类」前端命令封装（后端 category_cmds.rs / core categorize.rs）。
import { lang } from "@/i18n";
import { errText, invoke } from "@/lib/bridge";
import { notify } from "@/lib/notify";
import { getState, loadCategories } from "@/lib/store";
import type { Category } from "@/lib/types";

export type Estimate = {
  hasModel: boolean;
  host: string;
  model: string;
  vision: string;
  items: number;
  covers: number;
  speech: number;
  tokens: number;
  existing: number;
  userFiled: number;
};

export type PCat = {
  key: string;
  name: string;
  desc: string;
  count: number;
  samples: { id: number; title: string; thumb?: string | null }[];
  id?: number | null;
  fixed: boolean;
};

export type Proposal = {
  categories: PCat[];
  total: number;
  none: number;
  usage: { prompt: number; completion: number };
  engine?: string;
};

export type Edit = {
  key: string;
  name?: string;
  desc?: string;
  into?: string;
  drop?: boolean;
};

export const categoryName = (id: number | null | undefined, cats: Category[] = getState().categories) =>
  id == null ? null : (cats.find((c) => c.id === id)?.name ?? null);

/** 手动将素材移入分类（cat 为 null 表示未分类），写入后标记为 user 受保护，AI 不会覆写 */
export async function setCategory(ids: number[], cat: number | null): Promise<boolean> {
  try {
    await invoke("asset_set_category", { ids, cat });
    await loadCategories();
    return true;
  } catch (e) {
    notify("未能移入分类", errText(e));
    return false;
  }
}

export async function setCategoryMany(ids: number[], cat: number | null) {
  if (!(await setCategory(ids, cat))) return false;
  const name = categoryName(cat);
  notify(name ? `已将 ${ids.length} 项移入「${name}」` : `已将 ${ids.length} 项放回未分类`);
  return true;
}

export async function saveCategory(name: string, id?: number, desc?: string): Promise<number | null> {
  try {
    const r = await invoke<number>("category_save", { id: id ?? null, name, desc: desc ?? null });
    await loadCategories();
    return r;
  } catch (e) {
    notify(id ? "未能重命名分类" : "未能新建分类", errText(e));
    return null;
  }
}

export async function deleteCategory(c: Category) {
  try {
    await invoke("category_delete", { id: c.id });
    await loadCategories();
    notify(`已删除「${c.name}」`, c.count ? `其中 ${c.count} 项素材已放回未分类` : undefined);
  } catch (e) {
    notify("未能删除分类", errText(e));
  }
}

export async function mergeCategory(from: Category, into: Category) {
  try {
    await invoke("category_merge", { from: from.id, into: into.id });
    await loadCategories();
    notify(`「${from.name}」已合并至「${into.name}」`);
  } catch (e) {
    notify("未能合并分类", errText(e));
  }
}

export async function fileRest() {
  notify("正在给未分类素材归类", "完成后会自动刷新素材库");
  try {
    const r = await invoke<{ filed: number; none: number }>("categorize_rest");
    await loadCategories();
    const note = [`${r.filed} 项已归入分类`, r.none ? `${r.none} 项暂留在未分类` : ""].filter(Boolean).join("，");
    notify("归类完成", note);
  } catch (e) {
    const msg = errText(e);
    if (msg !== "CANCELLED") notify("归类未完成", msg.replace(/^[A-Z_]+: /, ""));
  }
}

export async function clearAiTags() {
  try {
    const n = await invoke<number>("ai_tags_clear");
    notify(n ? `已清理 ${n} 个 AI 标签` : "当前没有 AI 自动添加的标签");
  } catch (e) {
    notify("未能清理 AI 标签", errText(e));
  }
}

export function tokenText(n: number): string {
  const rounded = n < 10000 ? Math.ceil(n / 100) * 100 : Math.ceil(n / 1000) * 1000;
  return rounded.toLocaleString(lang());
}
