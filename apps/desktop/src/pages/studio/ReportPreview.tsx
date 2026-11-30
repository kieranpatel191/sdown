// 杂志级结构化拉片报告预览与交互审片台（ReportPreview.tsx）
// 支持：纯 React GFM 表格/代码块/引用渲染、行内与单元格 [MM:SS] 时间码一键跳播、自动目录大纲（TOC）、
// 抽帧证据胶片条、分屏/内联 Markdown 编辑保存、AI 视觉概念配图生成，以及一键导出 .md 文件。
import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  Edit02Icon,
  Folder01Icon,
  Image02Icon,
  PlayIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertDialog } from "@/components/ui/dialog";
import { ShimmerText } from "@/components/ui/shimmer-loader";
import { Tooltip } from "@/components/ui/tooltip";
import { errText, fileSrc, invoke, reveal } from "@/lib/bridge";
import { saveOrCopyDataUrlPng } from "@/lib/fcpxml";
import { home } from "@/lib/format";
import { notify } from "@/lib/notify";
import { Icon } from "@/parts";
import { copyWithToast } from "@/shell/actions";
import { mmss } from "../library/model";

export type SkillKeyframe = {
  sec: number;
  label: string;
  path: string;
};

export type SkillReport = {
  id: string;
  assetId: number;
  skillId: string;
  skillName: string;
  skillIcon: string;
  routeLabel: string;
  createdAt: number;
  rangeStartS: number;
  rangeEndS: number;
  keyframes: SkillKeyframe[];
  markdown: string;
  conceptImagePath?: string | null;
};

export type ReportPreviewProps = {
  report: SkillReport;
  assetTitle: string;
  fallbackThumb?: string | null;
  fallbackFrames?: string[];
  totalDur: number;
  currentSec: number;
  onSeek: (sec: number) => void;
  onEditSkillPrompt?: (skillId: string) => void;
  onReportUpdated: (updated: SkillReport) => void;
  onReportDeleted: (remaining: SkillReport[], deletedId: string) => void;
};

type TocItem = {
  id: string;
  text: string;
  level: 2 | 3;
};

type TableAlign = "left" | "center" | "right";

type MdBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string; anchorId?: string }
  | { kind: "hr" }
  | { kind: "code"; lang: string; code: string }
  | { kind: "blockquote"; lines: string[] }
  | { kind: "table"; headers: string[]; aligns: TableAlign[]; rows: string[][] }
  | { kind: "list"; ordered: boolean; items: MdListItem[] }
  | { kind: "paragraph"; text: string };

type MdListItem = {
  text: string;
  checked?: boolean | null;
  children?: { ordered: boolean; items: MdListItem[] };
};

const ASPECT_PAIRS = new Set(["16:9", "9:16", "4:3", "3:4", "21:9", "18:9", "16:10", "1:1", "2:1"]);

/** 解析单段时间码字符串（如 01:24、00:18.5、01:02:15）为秒数；非法返回 null */
function parseTcPart(raw: string): number | null {
  const clean = raw.trim();
  const parts = clean.split(":");
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = parseFloat(parts[1]);
    if (!Number.isFinite(m) || !Number.isFinite(s) || m < 0 || s < 0 || s >= 60) return null;
    return m * 60 + s;
  }
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = parseFloat(parts[2]);
    if (
      !Number.isFinite(h) ||
      !Number.isFinite(m) ||
      !Number.isFinite(s) ||
      h < 0 ||
      m < 0 ||
      m >= 60 ||
      s < 0 ||
      s >= 60
    ) {
      return null;
    }
    return h * 3600 + m * 60 + s;
  }
  return null;
}

function formatGeneratedAt(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return "刚刚生成";
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const d = new Date(ms);
  if (isNaN(d.getTime())) return "刚刚生成";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  if (!t.includes("|")) return false;
  const cells = splitTableRow(t);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function parseTableAligns(line: string, count: number): TableAlign[] {
  const cells = splitTableRow(line);
  return Array.from({ length: count }, (_, i) => {
    const c = (cells[i] ?? "").trim();
    if (c.startsWith(":") && c.endsWith(":")) return "center";
    if (c.endsWith(":")) return "right";
    return "left";
  });
}

/** 将 GFM Markdown 解析为干净的块级 AST，并同步提取 ## 大纲目录 */
function parseMarkdownBlocks(md: string): { blocks: MdBlock[]; toc: TocItem[] } {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  const toc: TocItem[] = [];
  let secSeq = 0;
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 1. 围栏代码块 / 提示词块 ```lang ... ``` 或 ~~~
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // 2. 水平分割线
    if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }

    // 3. ATX 标题 (# ~ ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      const text = headingMatch[2].trim();
      let anchorId: string | undefined;
      if (level === 2) {
        anchorId = `st-rep-sec-${secSeq++}`;
        toc.push({ id: anchorId, text: stripInlineMarkdown(text), level: 2 });
      }
      blocks.push({ kind: "heading", level, text, anchorId });
      i++;
      continue;
    }

    // 4. GFM 表格（表头行 + 分隔行 | --- | --- |）
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(rawLine);
      const aligns = parseTableAligns(lines[i + 1], headers.length);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowTrim = lines[i].trim();
        if (!rowTrim || !rowTrim.includes("|") || /^(#{1,4})\s+/.test(rowTrim) || /^(`{3,}|~{3,})/.test(rowTrim)) {
          break;
        }
        const cells = splitTableRow(lines[i]);
        const normalized = Array.from({ length: headers.length }, (_, k) => cells[k] ?? "");
        rows.push(normalized);
        i++;
      }
      blocks.push({ kind: "table", headers, aligns, rows });
      continue;
    }

    // 5. 引用块 (> ...)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ kind: "blockquote", lines: quoteLines });
      continue;
    }

    // 6. 有序或无序列表（支持二级缩进子列表与 [x]/[ ] 任务项）
    const listMatch = rawLine.match(/^(\s*)(?:([-*+])|(\d+[.)]))\s+(.*)$/);
    if (listMatch) {
      const baseIndent = listMatch[1].length;
      const ordered = Boolean(listMatch[3]);
      const items: MdListItem[] = [];

      while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
          // 若空行后紧跟同级列表项，继续合并
          if (i + 1 < lines.length && /^(\s*)(?:[-*+]|\d+[.)])\s+/.test(lines[i + 1])) {
            i++;
            continue;
          }
          break;
        }
        const m = line.match(/^(\s*)(?:([-*+])|(\d+[.)]))\s+(.*)$/);
        if (!m) {
          // 列表项折行续写
          if (items.length > 0 && /^\s{2,}/.test(line)) {
            items[items.length - 1].text += ` ${line.trim()}`;
            i++;
            continue;
          }
          break;
        }
        const indent = m[1].length;
        const itemOrdered = Boolean(m[3]);
        let itemText = m[4].trim();
        let checked: boolean | null = null;
        const taskMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          checked = taskMatch[1].toLowerCase() === "x";
          itemText = taskMatch[2];
        }

        if (indent > baseIndent && items.length > 0) {
          const parent = items[items.length - 1];
          if (!parent.children) {
            parent.children = { ordered: itemOrdered, items: [] };
          }
          parent.children.items.push({ text: itemText, checked });
        } else {
          items.push({ text: itemText, checked });
        }
        i++;
      }

      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // 7. 普通段落（合并连续非特殊行）
    const paraLines: string[] = [trimmed];
    i++;
    while (i < lines.length) {
      const nextRaw = lines[i];
      const nextTrim = nextRaw.trim();
      if (
        !nextTrim ||
        /^(`{3,}|~{3,})/.test(nextTrim) ||
        /^(#{1,4})\s+/.test(nextTrim) ||
        /^>\s?/.test(nextTrim) ||
        /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(nextTrim) ||
        /^(\s*)(?:[-*+]|\d+[.)])\s+/.test(nextRaw) ||
        (nextTrim.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(nextTrim);
      i++;
    }
    blocks.push({ kind: "paragraph", text: paraLines.join(" ") });
  }

  return { blocks, toc };
}

/** 从文本片段中识别时间码（如 [01:24]、(00:42)、01:15–01:32、00:18.5）并渲染为可点跳播胶囊 */
function renderTextWithTimecodes(
  text: string,
  currentSec: number,
  onSeek: (sec: number) => void,
  keyPrefix: string,
): ReactNode[] {
  if (!text) return [];
  // 匹配括号包裹时间码、区间时间码或标准补零时间码（排除 16:9 / 9:16 等画幅比例）
  const tcRegex =
    /(\[|\(|（)(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)(?:\s*([–—~-])\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?))?(\]|\)|）)|(?<![\d:/A-Za-z])(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*([–—~-])\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)(?![\d:])|(?<![\d:/A-Za-z])(\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)(?![\d:])/g;

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let seq = 0;

  while ((match = tcRegex.exec(text)) !== null) {
    const full = match[0];
    const idx = match.index;

    let startRaw = "";
    let endRaw = "";
    let sep = "–";
    const bracketed = Boolean(match[1]);

    if (bracketed) {
      startRaw = match[2];
      sep = match[3] || "–";
      endRaw = match[4] || "";
    } else if (match[6]) {
      startRaw = match[6];
      sep = match[7] || "–";
      endRaw = match[8] || "";
    } else if (match[9]) {
      startRaw = match[9];
    }

    // 排除常见画幅比例误判（如未加括号的 16:10）
    const beforeCtx = text.slice(Math.max(0, idx - 6), idx);
    const afterCtx = text.slice(idx + full.length, idx + full.length + 4);
    if (!bracketed && !endRaw && (ASPECT_PAIRS.has(startRaw) || /画幅|比例|屏幕/.test(beforeCtx + afterCtx))) {
      continue;
    }

    const startSec = parseTcPart(startRaw);
    if (startSec == null) continue;
    const endSec = endRaw ? parseTcPart(endRaw) : null;

    if (idx > lastIndex) {
      nodes.push(text.slice(lastIndex, idx));
    }

    const label = endRaw ? `${startRaw}${sep === "-" ? "–" : sep}${endRaw}` : startRaw;
    const hitEnd = endSec != null && endSec > startSec ? endSec : startSec + 3.5;
    const isNear = currentSec >= startSec - 0.5 && currentSec <= hitEnd;

    nodes.push(
      <button
        key={`${keyPrefix}-tc-${seq++}`}
        type="button"
        className="st-md-tc num"
        data-active={isNear || undefined}
        title={`跳转到视频 ${label}`}
        onClick={(e) => {
          e.stopPropagation();
          onSeek(startSec);
        }}
      >
        ▶ {label}
      </button>,
    );

    lastIndex = idx + full.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes.length > 0 ? nodes : [text];
}

/** 行内 Markdown 渲染（支持 `code`、**bold**、*italic*、[link](url)，并在内部递归激活时间码胶囊） */
function renderInline(
  raw: string,
  currentSec: number,
  onSeek: (sec: number) => void,
  keyPrefix: string,
): ReactNode[] {
  if (!raw) return [];
  const tokenRe =
    /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(!\[[^\]]*\]\([^)]+\))|(\[[^\]]+\]\([^)]+\))|(\*[^*\s][^*]*\*)/g;

  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;

  while ((m = tokenRe.exec(raw)) !== null) {
    if (m.index > last) {
      out.push(...renderTextWithTimecodes(raw.slice(last, m.index), currentSec, onSeek, `${keyPrefix}-t${k++}`));
    }
    const tok = m[0];

    if (m[1]) {
      // 反引号包裹：若整个内容恰好是一个时间码（如 `[01:24]` 或 `00:15-00:30`），智能升级为可点时间码胶囊
      const inner = tok.slice(1, -1).trim();
      const pureTc = inner.match(
        /^\[?(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)(?:\s*[–—~-]\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?))?\]?$/,
      );
      const sec = pureTc && !ASPECT_PAIRS.has(inner) ? parseTcPart(pureTc[1]) : null;
      if (sec != null) {
        out.push(...renderTextWithTimecodes(`[${inner.replace(/^\[|\]$/g, "")}]`, currentSec, onSeek, `${keyPrefix}-c${k++}`));
      } else {
        out.push(
          <code key={`${keyPrefix}-code-${k++}`} className="st-md-code-inline">
            {tok.slice(1, -1)}
          </code>,
        );
      }
    } else if (m[2] || m[3]) {
      const inner = tok.slice(2, -2);
      out.push(
        <strong key={`${keyPrefix}-b-${k++}`}>
          {renderTextWithTimecodes(inner, currentSec, onSeek, `${keyPrefix}-bi${k}`)}
        </strong>,
      );
    } else if (m[4]) {
      const imgMatch = tok.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
      if (imgMatch) {
        out.push(
          <img
            key={`${keyPrefix}-img-${k++}`}
            className="st-md-inline-img"
            src={fileSrc(imgMatch[2])}
            alt={imgMatch[1]}
            loading="lazy"
          />,
        );
      }
    } else if (m[5]) {
      const linkMatch = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch) {
        out.push(
          <a
            key={`${keyPrefix}-a-${k++}`}
            className="st-md-link"
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
          >
            {linkMatch[1]}
          </a>,
        );
      }
    } else if (m[6]) {
      const inner = tok.slice(1, -1);
      out.push(
        <em key={`${keyPrefix}-i-${k++}`}>
          {renderTextWithTimecodes(inner, currentSec, onSeek, `${keyPrefix}-ii${k}`)}
        </em>,
      );
    }

    last = m.index + tok.length;
  }

  if (last < raw.length) {
    out.push(...renderTextWithTimecodes(raw.slice(last), currentSec, onSeek, `${keyPrefix}-tail`));
  }
  return out;
}

/** 根据视频片名、角色视角与报告摘要预填视觉概念配图提示词 */
function deriveDefaultConceptPrompt(assetTitle: string, report: SkillReport): string {
  const plainLines = report.markdown
    .split("\n")
    .map((l) => stripInlineMarkdown(l.replace(/^[#>*\-\d.)\s|]+/, "")))
    .filter((l) => l.length >= 12 && !/^[-:|]+$/.test(l));
  const snippet = plainLines.slice(0, 2).join("；").slice(0, 96);
  return `电影级概念分镜视觉插画，《${assetTitle}》（${report.skillName}视角）：${
    snippet || "极具叙事张力的电影光影构图、细腻胶片质感、16:9 宽银幕剧照"
  }，高动态范围景深，克制高级色调，无文字水印`;
}

export function ReportPreview({
  report,
  assetTitle,
  fallbackThumb,
  fallbackFrames = [],
  totalDur,
  currentSec,
  onSeek,
  onEditSkillPrompt,
  onReportUpdated,
  onReportDeleted,
}: ReportPreviewProps) {
  const [editing, setEditing] = useState(false);
  const [splitPreview, setSplitPreview] = useState(true);
  const [draftMd, setDraftMd] = useState(report.markdown);
  const [savingMd, setSavingMd] = useState(false);
  const [exportingMd, setExportingMd] = useState(false);

  const [conceptBarOpen, setConceptBarOpen] = useState(false);
  const [conceptPrompt, setConceptPrompt] = useState(() => deriveDefaultConceptPrompt(assetTitle, report));
  const [selectedRefIdx, setSelectedRefIdx] = useState<number>(-1);
  const [generatingImg, setGeneratingImg] = useState(false);
  const [conceptRoute, setConceptRoute] = useState("");
  const [badConceptImg, setBadConceptImg] = useState(false);
  const [badKfSet, setBadKfSet] = useState<Record<number, boolean>>({});

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);

  // 切换报告时同步重置编辑器与概念图输入
  useEffect(() => {
    setEditing(false);
    setDraftMd(report.markdown);
    setConceptBarOpen(false);
    setConceptPrompt(deriveDefaultConceptPrompt(assetTitle, report));
    setSelectedRefIdx(report.keyframes.length > 0 ? 0 : -1);
    setConceptRoute("");
    setBadConceptImg(false);
    setBadKfSet({});
  }, [report.id, assetTitle]);

  useEffect(() => {
    if (!editing) {
      setDraftMd(report.markdown);
    }
  }, [report.markdown, editing]);

  const activeMarkdown = editing ? draftMd : report.markdown;
  const { blocks, toc } = useMemo(() => parseMarkdownBlocks(activeMarkdown), [activeMarkdown]);

  const conceptImgSrc = useMemo(() => {
    if (!report.conceptImagePath || badConceptImg) return "";
    return fileSrc(report.conceptImagePath);
  }, [report.conceptImagePath, badConceptImg]);

  const handleExportMd = async () => {
    if (exportingMd) return;
    setExportingMd(true);
    try {
      const res = await invoke<{ path: string } | string>("skills_export_md", {
        assetId: report.assetId,
        reportId: report.id,
      });
      const outPath = typeof res === "string" ? res : res?.path ?? "";
      notify(
        "已导出拉片报告 (.md)",
        outPath ? home(outPath) : `${assetTitle} — ${report.skillName}`,
        outPath
          ? {
              label: "在访达中显示",
              run: () => {
                reveal(outPath).catch(() => undefined);
              },
            }
          : undefined,
      );
    } catch (e) {
      notify("导出 Markdown 报告未完成", errText(e));
    } finally {
      setExportingMd(false);
    }
  };

  const handleSaveEdit = async () => {
    if (savingMd) return;
    setSavingMd(true);
    try {
      const updated = await invoke<SkillReport>("skills_update_report", {
        assetId: report.assetId,
        reportId: report.id,
        markdown: draftMd,
      });
      onReportUpdated(updated ?? { ...report, markdown: draftMd });
      setEditing(false);
      notify("已保存拉片报告修改", `${report.skillName} · 正文已更新`);
    } catch (e) {
      notify("保存报告正文失败", errText(e));
    } finally {
      setSavingMd(false);
    }
  };

  const handleGenerateConceptImage = async () => {
    const promptTrimmed = conceptPrompt.trim();
    if (!promptTrimmed || generatingImg) return;
    setGeneratingImg(true);
    try {
      const refKf = selectedRefIdx >= 0 ? report.keyframes[selectedRefIdx] : undefined;
      const res = await invoke<{ path: string; routeLabel: string }>("acp_generate_image", {
        prompt: promptTrimmed,
        referencePath: refKf?.path || null,
        reportId: report.id,
        assetId: report.assetId,
      });
      if (res?.path) {
        setBadConceptImg(false);
        setConceptRoute(res.routeLabel || "");
        onReportUpdated({ ...report, conceptImagePath: res.path });
        setConceptBarOpen(false);
        notify("视觉概念配图已生成", res.routeLabel ? `生成通道：${res.routeLabel}` : undefined);
      }
    } catch (e) {
      notify("生成视觉概念配图未完成", errText(e));
    } finally {
      setGeneratingImg(false);
    }
  };

  const handleRevealOrSaveConcept = async () => {
    const rawPath = report.conceptImagePath;
    if (!rawPath) return;
    if (rawPath.startsWith("data:image/")) {
      const safeStem = assetTitle.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 40) || "概念配图";
      await saveOrCopyDataUrlPng(rawPath, `${safeStem}_${report.skillName}_概念配图.png`);
      return;
    }
    reveal(rawPath).catch((e) => notify("无法打开原图位置", errText(e)));
  };

  const handleConfirmDelete = async () => {
    const remaining = await invoke<SkillReport[]>("skills_delete_report", {
      assetId: report.assetId,
      reportId: report.id,
    });
    onReportDeleted(Array.isArray(remaining) ? remaining : [], report.id);
    notify("已删除该份拉片报告", report.skillName);
  };

  const jumpToHeading = (anchorId: string) => {
    const el = contentRef.current?.querySelector<HTMLElement>(`#${CSS.escape(anchorId)}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const rangeLabel =
    report.rangeStartS <= 0.5 && totalDur > 0 && Math.abs(report.rangeEndS - totalDur) <= 2
      ? `全片 (${mmss(report.rangeEndS || totalDur)})`
      : `${mmss(report.rangeStartS)}–${mmss(report.rangeEndS)}`;

  const renderMarkdownAst = () => (
    <div ref={contentRef} className="st-md-prose">
      {blocks.map((b, idx) => {
        const key = `md-b-${idx}`;
        switch (b.kind) {
          case "heading": {
            const inner = renderInline(b.text, currentSec, onSeek, key);
            if (b.level === 1) return <h1 key={key} className="st-md-h1">{inner}</h1>;
            if (b.level === 2) return <h2 key={key} id={b.anchorId} className="st-md-h2">{inner}</h2>;
            if (b.level === 3) return <h3 key={key} className="st-md-h3">{inner}</h3>;
            return <h4 key={key} className="st-md-h4">{inner}</h4>;
          }
          case "hr":
            return <hr key={key} className="st-md-hr" />;
          case "code": {
            const isPromptLike = !b.lang || /^(prompt|text|md|markdown|mj|midjourney|flux|sd|json|yaml)$/i.test(b.lang);
            const langTitle = b.lang ? b.lang.toUpperCase() : "PROMPT · 提示词 / 结构模板";
            return (
              <div key={key} className="st-md-code-wrap">
                <div className="st-md-code-head">
                  <span className="mono">{langTitle}</span>
                  <button
                    type="button"
                    className="st-md-copy-btn"
                    onClick={() =>
                      copyWithToast(
                        b.code,
                        isPromptLike ? "已复制提示词内容" : "已复制代码内容",
                        report.skillName,
                      )
                    }
                  >
                    <Icon icon={Copy01Icon} size={12} />
                    <span>{isPromptLike ? "复制提示词" : "复制内容"}</span>
                  </button>
                </div>
                <pre className="st-md-pre">
                  <code>{b.code}</code>
                </pre>
              </div>
            );
          }
          case "blockquote":
            return (
              <blockquote key={key} className="st-md-quote">
                {b.lines.map((ln, li) => (
                  <p key={li}>{renderInline(ln, currentSec, onSeek, `${key}-q${li}`)}</p>
                ))}
              </blockquote>
            );
          case "table":
            return (
              <div key={key} className="st-md-table-wrap">
                <table className="st-md-table">
                  <thead>
                    <tr>
                      {b.headers.map((h, hi) => (
                        <th key={hi} style={{ textAlign: b.aligns[hi] }}>
                          {renderInline(h, currentSec, onSeek, `${key}-th${hi}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((cell, ci) => (
                          <td key={ci} style={{ textAlign: b.aligns[ci] }}>
                            {renderInline(cell, currentSec, onSeek, `${key}-c${ri}-${ci}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "list": {
            const ListTag = b.ordered ? "ol" : "ul";
            return (
              <ListTag key={key} className="st-md-list">
                {b.items.map((item, li) => {
                  const SubTag = item.children?.ordered ? "ol" : "ul";
                  return (
                    <li key={li} data-task={item.checked != null ? "" : undefined}>
                      {item.checked != null && (
                        <span className="st-md-check" data-checked={item.checked || undefined} aria-hidden="true">
                          {item.checked ? "✓" : ""}
                        </span>
                      )}
                      <span>{renderInline(item.text, currentSec, onSeek, `${key}-li${li}`)}</span>
                      {item.children && item.children.items.length > 0 && (
                        <SubTag className="st-md-sublist">
                          {item.children.items.map((sub, si) => (
                            <li key={si}>
                              {renderInline(sub.text, currentSec, onSeek, `${key}-sub${li}-${si}`)}
                            </li>
                          ))}
                        </SubTag>
                      )}
                    </li>
                  );
                })}
              </ListTag>
            );
          }
          case "paragraph":
            return (
              <p key={key} className="st-md-p">
                {renderInline(b.text, currentSec, onSeek, key)}
              </p>
            );
        }
      })}
    </div>
  );

  return (
    <article className="st-rep-card" aria-label={`${report.skillName} 拉片报告`}>
      {/* 1. 报告报头与操作工具栏 */}
      <header className="st-rep-head">
        <div className="st-rep-title-row">
          <div className="st-rep-title-wrap">
            <h2 className="st-rep-title">
              <span className="st-rep-emoji" aria-hidden="true">{report.skillIcon || "🎭"}</span>
              <span>
                {assetTitle} — {report.skillName}
              </span>
            </h2>
            <div className="st-rep-meta num">
              <span className="st-rep-meta-pill" data-accent="">
                模型通道：{report.routeLabel || "多模态视觉引擎"}
              </span>
              <span className="st-rep-meta-pill">区间 {rangeLabel}</span>
              <span className="st-rep-meta-pill">抽帧 {report.keyframes.length} 张</span>
              <span className="st-rep-meta-pill">{formatGeneratedAt(report.createdAt)}</span>
              {onEditSkillPrompt && (
                <button
                  type="button"
                  className="st-rep-meta-link"
                  onClick={() => onEditSkillPrompt(report.skillId)}
                >
                  查看/微调此角色提示词 ↗
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="st-rep-toolbar">
          <button
            type="button"
            className="st-rep-act primary"
            disabled={exportingMd}
            onClick={() => void handleExportMd()}
          >
            <Icon icon={Download04Icon} size={13.5} />
            <span>{exportingMd ? "正在导出…" : "📄 导出 Markdown (.md)"}</span>
          </button>

          <button
            type="button"
            className="st-rep-act"
            onClick={() =>
              copyWithToast(
                activeMarkdown,
                "已复制 Markdown 全文",
                "可直接粘贴至 Notion、飞书或 Obsidian",
              )
            }
          >
            <Icon icon={Copy01Icon} size={13.5} />
            <span>📋 复制全文</span>
          </button>

          {!editing ? (
            <button
              type="button"
              className="st-rep-act"
              onClick={() => {
                setDraftMd(report.markdown);
                setEditing(true);
              }}
            >
              <Icon icon={Edit02Icon} size={13.5} />
              <span>✏️ 编辑正文</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                className="st-rep-act accent"
                disabled={savingMd}
                onClick={() => void handleSaveEdit()}
              >
                <Icon icon={CheckmarkCircle02Icon} size={13.5} />
                <span>{savingMd ? "保存中…" : "保存修改"}</span>
              </button>
              <button
                type="button"
                className="st-rep-act"
                disabled={savingMd}
                onClick={() => {
                  setDraftMd(report.markdown);
                  setEditing(false);
                }}
              >
                <Icon icon={Cancel01Icon} size={13} />
                <span>取消编辑</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="st-rep-act"
            data-open={conceptBarOpen || undefined}
            onClick={() => setConceptBarOpen((v) => !v)}
          >
            <Icon icon={SparklesIcon} size={13.5} />
            <span>🎨 生成视觉概念配图</span>
          </button>

          <Tooltip content="删除此份拉片报告">
            <button
              type="button"
              className="st-rep-icon-del"
              aria-label="删除此报告"
              onClick={() => setConfirmDeleteOpen(true)}
            >
              <Icon icon={Delete02Icon} size={14} />
            </button>
          </Tooltip>
        </div>
      </header>

      {/* 2. 内联 AI 视觉概念配图生成面板 */}
      {conceptBarOpen && (
        <section className="st-concept-composer" aria-label="生成视觉概念配图">
          <div className="st-concept-composer-head">
            <div className="st-concept-composer-title">
              <Icon icon={Image02Icon} size={14} />
              <b>生成本片视觉概念配图</b>
              <span>基于已配置的 ACP / API 生图模型绘制电影级概念视觉图并置顶嵌入报告</span>
            </div>
            <button
              type="button"
              className="st-concept-close"
              aria-label="收起配图面板"
              onClick={() => setConceptBarOpen(false)}
            >
              <Icon icon={Cancel01Icon} size={13} />
            </button>
          </div>

          <textarea
            className="st-concept-input"
            rows={2}
            value={conceptPrompt}
            disabled={generatingImg}
            placeholder="描述画面构图、色调、光影氛围与镜头景别…"
            onChange={(e) => setConceptPrompt(e.target.value)}
          />

          <div className="st-concept-composer-foot">
            {report.keyframes.length > 0 ? (
              <div className="st-concept-refs num">
                <span>参考帧垫图：</span>
                <button
                  type="button"
                  className="st-concept-ref-pill"
                  data-on={selectedRefIdx === -1 || undefined}
                  onClick={() => setSelectedRefIdx(-1)}
                >
                  纯文本生图
                </button>
                {report.keyframes.slice(0, 5).map((kf, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="st-concept-ref-pill"
                    data-on={selectedRefIdx === idx || undefined}
                    onClick={() => setSelectedRefIdx(idx)}
                  >
                    帧 {mmss(kf.sec)}
                  </button>
                ))}
              </div>
            ) : (
              <span className="st-concept-hint">支持 Midjourney / Flux / Gemini Image / ACP 通道生图</span>
            )}

            <button
              type="button"
              className="st-rep-act primary"
              disabled={generatingImg || !conceptPrompt.trim()}
              onClick={() => void handleGenerateConceptImage()}
            >
              <Icon icon={SparklesIcon} size={13} />
              <span>{generatingImg ? "正在绘制概念配图…" : "立即生成配图"}</span>
            </button>
          </div>

          {generatingImg && (
            <ShimmerText className="st-concept-wait">
              正在调用本机 ACP / 生图引擎渲染高清视觉概念图…
            </ShimmerText>
          )}
        </section>
      )}

      {/* 3. 已生成的报告顶部视觉概念配图画幅 */}
      {conceptImgSrc && (
        <figure className="st-concept-hero">
          <div className="st-concept-img-frame">
            <img
              src={conceptImgSrc}
              alt={`${assetTitle} 视觉概念配图`}
              onError={() => setBadConceptImg(true)}
            />
          </div>
          <figcaption className="st-concept-caption">
            <div className="st-concept-cap-left">
              <span className="st-concept-badge">🎨 AI 视觉概念配图</span>
              {conceptRoute && <span className="num">{conceptRoute}</span>}
            </div>
            <div className="st-concept-cap-acts">
              <button
                type="button"
                className="st-concept-link"
                onClick={() => void handleRevealOrSaveConcept()}
              >
                <Icon icon={Folder01Icon} size={12.5} />
                <span>保存 / 查看原图</span>
              </button>
              <button
                type="button"
                className="st-concept-link"
                onClick={() => setConceptBarOpen(true)}
              >
                <span>重新生成</span>
              </button>
            </div>
          </figcaption>
        </figure>
      )}

      {/* 4. 报告抽帧证据胶片条（点击任意关键帧即刻跳转左侧监视台） */}
      {report.keyframes.length > 0 && (
        <section className="st-rep-filmstrip-wrap" aria-label="拉片抽帧证据胶片条">
          <div className="st-rep-filmstrip-head">
            <span className="lbl">拉片抽样关键帧证据（点击画面同步跳转左侧监视器）</span>
            <span className="cnt num">共 {report.keyframes.length} 帧</span>
          </div>
          <div className="st-rep-filmstrip">
            {report.keyframes.map((kf, i) => {
              const fallbackPoolSrc =
                fallbackFrames.length > 0
                  ? fallbackFrames[
                      Math.min(
                        fallbackFrames.length - 1,
                        Math.floor((kf.sec / Math.max(1, totalDur)) * fallbackFrames.length),
                      )
                    ]
                  : fallbackThumb
                    ? fileSrc(fallbackThumb)
                    : "";
              const resolvedSrc = !badKfSet[i] && kf.path ? fileSrc(kf.path) : fallbackPoolSrc;
              const isNear = Math.abs(currentSec - kf.sec) < Math.max(2, totalDur / 24);

              return (
                <button
                  key={`${kf.sec}-${i}`}
                  type="button"
                  className="st-rep-kf"
                  data-active={isNear || undefined}
                  title={`跳转播放 ${mmss(kf.sec)} · ${kf.label || `关键帧 #${i + 1}`}`}
                  onClick={() => onSeek(kf.sec)}
                >
                  <div className="st-rep-kf-img">
                    {resolvedSrc ? (
                      <img
                        src={resolvedSrc}
                        alt={kf.label || `关键帧 ${mmss(kf.sec)}`}
                        loading="lazy"
                        onError={() => {
                          if (!badKfSet[i] && fallbackPoolSrc) {
                            setBadKfSet((prev) => ({ ...prev, [i]: true }));
                          }
                        }}
                      />
                    ) : (
                      <div className="st-rep-kf-placeholder">
                        <Icon icon={PlayIcon} size={14} />
                      </div>
                    )}
                    <span className="st-rep-kf-tc num">▶ {mmss(kf.sec)}</span>
                  </div>
                  {kf.label && <span className="st-rep-kf-lbl">{kf.label}</span>}
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* 5. 自动提取章节大纲导航（TOC Pills） */}
      {toc.length > 0 && !editing && (
        <nav className="st-rep-toc" aria-label="报告章节目录">
          <span className="st-rep-toc-lbl">章节速览</span>
          <div className="st-rep-toc-pills">
            {toc.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className="st-rep-toc-pill"
                onClick={() => jumpToHeading(item.id)}
              >
                <span className="num">{idx + 1}.</span>
                <span>{item.text}</span>
              </button>
            ))}
          </div>
        </nav>
      )}

      {/* 6. 正文阅读区 / 分屏实时 Markdown 编辑区 */}
      {editing ? (
        <div className="st-rep-editor-shell" data-split={splitPreview || undefined}>
          <div className="st-rep-editor-bar">
            <span>支持标准 GFM 表格与 `[MM:SS]` 时间码语法，保存后自动联动视频跳转</span>
            <div className="st-rep-editor-bar-acts">
              <button
                type="button"
                className="st-concept-ref-pill"
                data-on={splitPreview || undefined}
                onClick={() => setSplitPreview((v) => !v)}
              >
                {splitPreview ? "分屏实时预览" : "切换分屏预览"}
              </button>
            </div>
          </div>

          <div className="st-rep-editor-grid" data-split={splitPreview || undefined}>
            <textarea
              className="st-rep-md-textarea mono"
              value={draftMd}
              spellCheck={false}
              onChange={(e) => setDraftMd(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "s") {
                  e.preventDefault();
                  void handleSaveEdit();
                }
              }}
            />
            {splitPreview && <div className="st-rep-live-pane">{renderMarkdownAst()}</div>}
          </div>
        </div>
      ) : (
        <div className="st-rep-body">{renderMarkdownAst()}</div>
      )}

      {/* 删除确认弹窗 */}
      <AlertDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title="删除此份拉片报告？"
        description={`将移除「${report.skillName}」（区间 ${rangeLabel}）的拉片报告，原视频素材不受任何影响。`}
        confirmLabel="确认删除"
        cancelLabel="保留报告"
        danger
        onConfirm={handleConfirmDelete}
      />
    </article>
  );
}
