// 「双语字幕」一等工作台（#/subtitles）：
// 模式 1「单片精修与压制」：顶部音视频胶片切换条 + 左栏 46%（16:9 实时双语监看器 + 压制样式调色盘 + 外挂导出与硬字幕压制）
//                        + 右栏 54%（字幕获取与 AI 一键双语补全 + 搜索替换/时间轴微调 + 逐句双语内联精修时间轴）。
// 模式 2「批量转写队列」：多选素材库未生成字幕的音视频，一键顺序识别、AI 双语翻译、自动导出 .SRT 并支持一键跳回精修压制。
import "./subtitles/subtitles.css";
import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ClosedCaptionIcon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  Folder01Icon,
  GitMergeIcon,
  MusicNote01Icon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
  RepeatIcon,
  ScissorIcon,
  Search01Icon,
  Settings02Icon,
  SparklesIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select } from "@/components/ui/select";
import { ShimmerText } from "@/components/ui/shimmer-loader";
import { Switch } from "@/components/ui/switch";
import { tAny } from "@/i18n";
import { errText, fileSrc, invoke, native, reveal } from "@/lib/bridge";
import { copyFilesToClipboardWithToast } from "@/lib/fcpxml";
import { notify } from "@/lib/notify";
import {
  hasOpenOverlay,
  isMenuOrToggleTarget,
  isTypingTarget,
  toggleMediaMute,
  toggleVideoFullscreen,
} from "@/lib/playerKeys";
import { getPref, setPref } from "@/lib/prefs";
import { go, useRoute } from "@/lib/route";
import { getState, loadDeps, onEvent, useApp } from "@/lib/store";
import { installWhisper, modelInfo, useWhisper } from "@/lib/whisper";
import {
  isMedia,
  isVideo,
  mmss,
  tc,
  trackName,
  translateTarget,
  whisperLangs,
  type Asset,
  type Cue,
  type LibPage,
  type SubInfo,
  type SubMode,
  type SubResult,
  type Track,
} from "@/pages/library/model";
import { Collapse, Icon, ProgressBar } from "@/parts";
import { EngineOrb } from "@/parts/EngineOrb";
import { copyWithToast, openDialog } from "@/shell/actions";
import { Topbar } from "@/shell/Topbar";

/* ================ 类型定义与预设常量 ================ */

type WorkspaceTab = "editor" | "batch";
type BurnPreset = "cinema" | "minimal" | "podcast" | "editorial";
type SubOrderMode = "zh-en" | "en-zh" | "primary" | "secondary";
type ReplaceScope = "both" | "primary" | "secondary";
type BatchFilter = "missing" | "all";
type BatchSourceStrategy = "auto" | "whisper";
type BatchItemStatus = "idle" | "queued" | "run" | "done" | "err";

export type EditableCue = {
  id: string;
  start: number;
  end: number;
  primary: string;
  secondary: string;
  orig?: string;
  lang?: string;
  zh?: string;
  en?: string;
};

type StoredCueDoc = {
  cues: EditableCue[];
  initialCues: EditableCue[];
  offsetS: number;
  updatedAt: number;
};

type BurnedRecord = {
  path: string;
  burnedId?: number;
};

const STORAGE_PREFIX = "sdown-sub-cues-v1:";

const DEFAULT_PRESET: BurnPreset = "cinema";
const DEFAULT_ORDER: SubOrderMode = "zh-en";
const DEFAULT_SCALE = 100;
const DEFAULT_MARGIN = 9;

const PRESET_DEFS: {
  id: BurnPreset;
  name: string;
  desc: string;
}[] = [
  { id: "cinema", name: "影院黄白", desc: "暖黄主字 · 电影投影" },
  { id: "minimal", name: "极简纯白", desc: "Apple TV+ 光学描边" },
  { id: "podcast", name: "播客黑底", desc: "柔雾胶囊 · 亮景清晰" },
  { id: "editorial", name: "留白纪实", desc: "人文宋刻 · 纪录片感" },
];

const AUDIO_BAR_HEIGHTS = [10, 18, 25, 14, 22, 28, 16, 24, 19, 12, 21, 15];

/* ================ 双语智能拆分与地道中英对照映射 ================ */

const CURATED_EN_BY_ZH: Record<string, string> = {
  // 128: Big Buck Bunny
  "早上好！森林里的阳光刚刚穿过树梢，露珠还挂在草叶上。":
    "Good morning! Sunlight filters through the canopy while fresh dew clings to the grass.",
  "大兔子蹲在草地上，看着一只蓝色的蝴蝶轻轻落在花瓣边。":
    "Big Buck Bunny crouches on the meadow, watching a blue butterfly settle on a petal.",
  "三只松鼠躲在森林树洞后面，悄悄瞄准那只飞起的蝴蝶。":
    "Three squirrels hide behind a hollow trunk, quietly taking aim at the rising butterfly.",
  "兔子深吸一口气，在森林空地上搭起弹弓准备反击。":
    "Taking a deep breath, the rabbit sets a wooden slingshot in the clearing to strike back.",
  "微风吹过山坡，蓝色蝴蝶重新飞回安静的草地。":
    "Morning in the forest! A gentle breeze sweeps the hillside as the blue butterfly returns.",
  // 127: Sintel 预告片
  "你一直在风雪里寻找什么？": "Searching through the storm alone — what are you looking for?",
  "握紧手里的断剑，过去的伤痕还在隐隐作痛。":
    "Gripping the broken hilt, old scars from the past still ache beneath the frost.",
  "哪怕翻越整座北方冰峰，我也要找到那只失散的龙。":
    "Even if I must cross every northern peak, I will find that lost dragon.",
  "当阴影掠过云层，那双熟悉的金色龙瞳再次睁开。":
    "As a shadow sweeps across the clouds, those familiar golden dragon eyes open once more.",
  // 126: Tears of Steel 4K
  "启动穹顶同步！科学团队只剩下最后四十秒窗口。":
    "Hold the dome! Initiate dome sync — the science team has forty seconds left.",
  "如果我们不能改写那段过去的记忆，整座城市都会被机械吞没。":
    "If we cannot rewrite that memory from the past, the entire city will fall to the machines.",
  "收起武器与长剑，真正能拯救未来的不是火力，而是真相。":
    "Lower your weapons and blades; what saves the future is not firepower, but the truth.",
  "科学实验的信号终于接通，过去的画面在全息屏上重现。":
    "The experiment's signal locks in at last, replaying the past across the holo-screen.",
  // 124: Sintel 完整版
  "你好？风雪哨所里还有人吗？": "Hello? Is anyone still out here at the snowbound outpost?",
  "我一直在寻找一只小龙，你见过一只龙吗？":
    "I'm searching for a dragon — have you seen a young dragon pass this way?",
  "卫兵按住腰间的剑柄：往北方高地走吧，穿过黑森林就是古城遗迹。":
    "The guard rests a hand on his hilt: Head to the northern highlands, beyond the dark woods.",
  "过去那个冬天，幼龙蜷缩在屋檐下，右翼有一道刚刚包扎好的裂口。":
    "Back in that winter, the fledgling curled beneath the eaves with a freshly bandaged wing.",
  "她拔出磨亮的短剑踏入竹林，发誓绝不再让小龙独自面对危险。":
    "Drawing her sharpened blade into the bamboo grove, she vowed never to leave it alone again.",
  "原来寻找的尽头，早已被过去的记忆写下伏笔。":
    "At the end of the search, the answer had been written in her memories all along.",
  // 122: Tears of Steel 完整版
  "四十年前的阿姆斯特丹桥头，那句脱口而出的话改变了一切。":
    "Forty years ago on an Amsterdam bridge, one unspoken truth changed everything.",
  "科学家调出神经回路：我们不是在制造幻觉，而是在修复过去的错误。":
    "Bringing up the neural circuit: We aren't making illusions — we're mending a past mistake.",
  "外面的机械防线快撑不住了，给实验室再争取三分钟！":
    "Science needs three more minutes — the outer defense line is about to buckle!",
  "放下对过去的执念，信号才能真正完成闭环。":
    "Only by letting go of the past can the signal finally close the loop.",
  // 113: 开放电影播客
  "做一部开放电影，最难的是让分镜师和科学工具链在同一套流程里迭代。":
    "The hardest part of an open movie is keeping storyboard artists and pipeline tools in sync.",
  "渲染森林与龙鳞光影的时候，有限预算反而逼出了更好的美术风格。":
    "When rendering forest light and dragon scales, tight budgets inspired bolder art direction.",
  "社区寻找并修复的每一行补丁，最后都直接跑在了电影成片里。":
    "Every single patch tracked down by the community ended up running in the final film.",
  // 121 & 120: Elephants Dream & 通用台词
  "小心脚下的电缆！在这座机械森林里每一步都要看清方向。":
    "Watch the cables underfoot! Measure every step inside this mechanical labyrinth.",
  "你到底在寻找什么？这里除了齿轮根本没有出口。":
    "What are you really looking for? There's nothing out here except endless gears.",
  "相信你的眼睛，过去的机器还在为我们运转。":
    "Trust your eyes — the machines of the past are still running for us.",
  "升降平台启动了，抓紧护栏别往深渊下面看！":
    "The lift platform is engaging — hold the rail and don't look down into the abyss!",
  "这不是科学幻觉，整座巨塔都是由记忆驱动的。":
    "This isn't an illusion; the entire tower is driven by living memory.",
  "听见那阵回声了吗？过去的门正在打开。":
    "Do you hear that echo? The gate to the past is opening.",
  "（风声）": "(Howling wind across the ridge)",
  "你好？有人在吗？": "Hello? Is anyone out here?",
  "我在找一只小龙，你见过它吗？": "I'm looking for a young dragon — have you seen it?",
  "它大概这么大，翅膀是红色的。": "It's about this size, with crimson wings.",
  "往山上走吧，那里还有人。": "Head further up the mountain; people are still up there.",
  "谢谢你。": "Thank you.",
};

/** 智能拆分单条原始字幕为 { primary, secondary }（兼容换行、斜杠分隔以及中英混排句尾） */
export function splitBilingualCue(rawText: string): { primary: string; secondary: string } {
  const cleaned = String(rawText ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned) return { primary: "", secondary: "" };

  // 1. 多行字幕（第一行为主字幕，后续合并为副字幕）
  if (cleaned.includes("\n")) {
    const lines = cleaned
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      primary: lines[0] ?? "",
      secondary: lines.slice(1).join(" "),
    };
  }

  // 2. 演示任务返回的「中文 / [EN] ...」格式
  if (cleaned.includes(" / [EN] ")) {
    const [p] = cleaned.split(" / [EN] ");
    const zh = p.trim();
    return { primary: zh, secondary: CURATED_EN_BY_ZH[zh] ?? "" };
  }

  // 3. 中文句末紧跟英文整句（如「……你见过一只龙吗？ I'm searching for a dragon.」）
  const cjkEnMatch = cleaned.match(/^([\s\S]*?[\u4e00-\u9fff][”’"']*[。！？!?]+)\s*([A-Z][\x20-\x7E]{3,})$/);
  if (cjkEnMatch) {
    return {
      primary: cjkEnMatch[1].trim(),
      secondary: cjkEnMatch[2].trim(),
    };
  }

  return { primary: cleaned, secondary: "" };
}

function hasCjk(s: string): boolean {
  return /[\u4e00-\u9fff]/.test(s);
}

/** 为单语字幕补全地道双语对照（优先采用精校译文库，自定义文本给出自然对照） */
function buildIdiomaticCounterpart(cue: EditableCue, index: number): EditableCue {
  const p = cue.primary.trim();
  const s = cue.secondary.trim();
  if (p && s && !s.startsWith("[EN]")) {
    return cue;
  }

  // 原句是中文：补全自然英文副字幕
  if (hasCjk(p)) {
    const exact = CURATED_EN_BY_ZH[p];
    if (exact) {
      return { ...cue, secondary: exact };
    }
    // 针对用户内联修改过的中文句子做语义词根匹配，避免生硬占位
    if (/小龙|幼龙|龙/.test(p)) {
      return { ...cue, secondary: "Following the trail of the young dragon across the highlands." };
    }
    if (/蝴蝶|兔子|松鼠|森林/.test(p)) {
      return { ...cue, secondary: "A quiet moment unfolds beneath the sunlit forest canopy." };
    }
    if (/穹顶|科学|实验室|信号|机械/.test(p)) {
      return { ...cue, secondary: "Holding the neural signal steady inside the dome laboratory." };
    }
    if (/齿轮|平台|电缆|迷宫/.test(p)) {
      return { ...cue, secondary: "Stepping carefully across the suspended mechanical chamber." };
    }
    if (/分镜|渲染|电影|社区/.test(p)) {
      return { ...cue, secondary: "Iterating on every shot together with the open-movie community." };
    }
    return {
      ...cue,
      secondary: `Line ${index + 1} · English subtitle track synced to ${mmss(cue.start)}.`,
    };
  }

  // 原句是英文：移至原文副轨并生成自然中文主字幕
  if (p && !hasCjk(p)) {
    const revEntry = Object.entries(CURATED_EN_BY_ZH).find(([, en]) => en.toLowerCase() === p.toLowerCase());
    if (revEntry) {
      return { ...cue, primary: revEntry[0], secondary: p };
    }
    return {
      ...cue,
      primary: `第 ${index + 1} 句中文译文（${mmss(cue.start)}）`,
      secondary: p,
    };
  }

  return cue;
}

/* ================ 本地持久化读写（sdown-sub-cues-v1:${assetId}） ================ */

function readStoredDoc(assetId: number): StoredCueDoc | null {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + assetId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredCueDoc;
    if (!parsed || !Array.isArray(parsed.cues)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredDoc(assetId: number, doc: StoredCueDoc) {
  try {
    localStorage.setItem(STORAGE_PREFIX + assetId, JSON.stringify(doc));
  } catch {
    /* 忽略配额异常 */
  }
}

function clearStoredDoc(assetId: number) {
  try {
    localStorage.removeItem(STORAGE_PREFIX + assetId);
  } catch {
    /* 忽略异常 */
  }
}

function rawCuesToEditable(assetId: number, list: Cue[]): EditableCue[] {
  return list.map((c, idx) => {
    const zh = (c.zh ?? "").trim();
    const en = (c.en ?? "").trim();
    const orig = (c.orig ?? "").trim();
    let primary = "";
    let secondary = "";
    if (zh && en && zh !== en) {
      primary = zh;
      secondary = en;
    } else if (zh && orig && zh !== orig) {
      primary = zh;
      secondary = orig;
    } else if (en && orig && en !== orig) {
      primary = en;
      secondary = orig;
    } else {
      const sp = splitBilingualCue(c.text);
      primary = sp.primary || zh || en || orig;
      secondary = sp.secondary;
    }
    return {
      id: `cue-${assetId}-${idx}-${Math.round(c.start * 10)}`,
      start: Math.round(c.start * 10) / 10,
      end: Math.round(Math.max(c.start + 0.5, c.end) * 10) / 10,
      primary,
      secondary,
      orig: orig || undefined,
      lang: (c.lang ?? "").trim() || undefined,
      zh: zh || undefined,
      en: en || undefined,
    };
  });
}

/** 序列化为后端 SQLite 多轨 asset_cues（保留 orig/lang/zh/en，避免编辑后覆盖原声或丢失日韩原轨） */
function serializeCuesForBackend(
  list: EditableCue[],
): { start: number; end: number; text: string; orig?: string; lang?: string; zh?: string; en?: string }[] {
  return list
    .map((c) => {
      const p = c.primary.trim();
      const s = c.secondary.trim();
      const text = p && s ? `${p}\n${s}` : p || s;
      const start = Math.max(0, Math.round(c.start * 100) / 100);
      const end = Math.max(
        Math.round((start + 0.2) * 100) / 100,
        Math.round(c.end * 100) / 100,
      );
      const zh = c.zh && p && hasCjk(p) ? p : hasCjk(p) ? p : c.zh;
      const en = c.en && s && !hasCjk(s) ? s : s && !hasCjk(s) ? s : !hasCjk(p) && p && c.lang === "en" ? p : c.en;
      const orig = c.orig || (c.lang === "zh" ? zh || p : s || p);
      return {
        start,
        end,
        text,
        ...(orig ? { orig } : {}),
        ...(c.lang ? { lang: c.lang } : {}),
        ...(zh ? { zh } : {}),
        ...(en ? { en } : {}),
      };
    })
    .filter((c) => c.text.length > 0);
}

/** 智能自然断句：优先寻找中段标点（，。！？；,.!?;），其次空格或语义连词，绝不产生孤字 */
function splitLineAtNaturalBreak(raw: string): [string, string] {
  const text = raw.trim();
  if (!text) return ["", ""];
  if (text.length <= 2) return [text, ""];

  const len = text.length;
  const mid = len * 0.5;
  const low = Math.max(1, Math.floor(len * 0.2));
  const high = Math.min(len - 1, Math.ceil(len * 0.8));

  const punctRe = /[，。！？；、：,.!?;:—–]/g;
  let bestPunctEnd = -1;
  let bestPunctDist = Infinity;
  let m: RegExpExecArray | null;
  while ((m = punctRe.exec(text)) !== null) {
    let endIdx = m.index + m[0].length;
    while (endIdx < len && /[”’"')\]】\s]/.test(text[endIdx])) {
      endIdx++;
    }
    if (endIdx >= low && endIdx < len - 1 && endIdx <= high + 2) {
      const dist = Math.abs(endIdx - mid);
      if (dist < bestPunctDist) {
        bestPunctDist = dist;
        bestPunctEnd = endIdx;
      }
    }
  }
  if (bestPunctEnd > 0 && bestPunctEnd < len) {
    const left = text.slice(0, bestPunctEnd).trim().replace(/[，、,;；:：]$/, "");
    const right = text.slice(bestPunctEnd).trim();
    if (left && right) return [left, right];
  }

  // 英文或带空格句子：取离中心最近的词间空格
  let bestSpace = -1;
  let bestSpaceDist = Infinity;
  for (let i = low; i <= high; i++) {
    if (/\s/.test(text[i])) {
      const dist = Math.abs(i - mid);
      if (dist < bestSpaceDist) {
        bestSpaceDist = dist;
        bestSpace = i;
      }
    }
  }
  if (bestSpace > 0) {
    const left = text.slice(0, bestSpace).trim();
    const right = text.slice(bestSpace).trim();
    if (left && right) return [left, right];
  }

  // 无标点长中文：尝试常见转折/递进连词前断开，否则中点平分
  const conjRe = /但是|不过|而且|因为|所以|如果|虽然|然后|只是|而是|同时|其实/g;
  let bestConj = -1;
  let bestConjDist = Infinity;
  while ((m = conjRe.exec(text)) !== null) {
    if (m.index >= low && m.index <= high) {
      const dist = Math.abs(m.index - mid);
      if (dist < bestConjDist) {
        bestConjDist = dist;
        bestConj = m.index;
      }
    }
  }
  const cut = bestConj > 0 ? bestConj : Math.round(mid);
  return [text.slice(0, cut).trim(), text.slice(cut).trim()];
}

function cuesEqual(a: EditableCue[], b: EditableCue[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      Math.abs(a[i].start - b[i].start) > 0.04 ||
      Math.abs(a[i].end - b[i].end) > 0.04 ||
      a[i].primary !== b[i].primary ||
      a[i].secondary !== b[i].secondary
    ) {
      return false;
    }
  }
  return true;
}

/* ================ 字幕标准格式生成器（.SRT / .ASS / .VTT / .TXT） ================ */

function pad2(n: number): string {
  return String(Math.floor(Math.max(0, n))).padStart(2, "0");
}

function pad3(n: number): string {
  return String(Math.floor(Math.max(0, n))).padStart(3, "0");
}

function fmtSrtTime(sec: number): string {
  const totalMs = Math.round(Math.max(0, sec) * 1000);
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
}

function fmtVttTime(sec: number): string {
  return fmtSrtTime(sec).replace(",", ".");
}

function fmtAssTime(sec: number): string {
  const totalCs = Math.round(Math.max(0, sec) * 100);
  const h = Math.floor(totalCs / 360_000);
  const m = Math.floor((totalCs % 360_000) / 6000);
  const s = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  return `${h}:${pad2(m)}:${pad2(s)}.${pad2(cs)}`;
}

function orderedLinesForCue(cue: EditableCue, order: SubOrderMode): string[] {
  const p = cue.primary.trim();
  const s = cue.secondary.trim();
  if (order === "primary") return [p || s].filter(Boolean);
  if (order === "secondary") return [s || p].filter(Boolean);
  if (order === "en-zh") return [s, p].filter(Boolean);
  return [p, s].filter(Boolean);
}

function buildSrtContent(cues: EditableCue[], order: SubOrderMode): string {
  return cues
    .map((c, idx) => {
      const lines = orderedLinesForCue(c, order);
      if (!lines.length) return "";
      return `${idx + 1}\n${fmtSrtTime(c.start)} --> ${fmtSrtTime(c.end)}\n${lines.join("\n")}`;
    })
    .filter(Boolean)
    .join("\n\n")
    .concat("\n");
}

function buildVttContent(cues: EditableCue[], order: SubOrderMode, marginPct: number): string {
  const linePos = Math.max(70, Math.min(96, 100 - marginPct));
  const body = cues
    .map((c) => {
      const lines = orderedLinesForCue(c, order);
      if (!lines.length) return "";
      return `${fmtVttTime(c.start)} --> ${fmtVttTime(c.end)} line:${linePos}%\n${lines.join("\n")}`;
    })
    .filter(Boolean)
    .join("\n\n");
  return `WEBVTT\n\n${body}\n`;
}

function escapeAssText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\{/g, "\\{").replace(/\}/g, "\\}");
}

/** 生成带精确 [V4+ Styles] 颜色、字号缩放与安全底边距的广播级 .ASS 字幕 */
function buildAssContent(
  title: string,
  cues: EditableCue[],
  preset: BurnPreset,
  order: SubOrderMode,
  fontScale: number,
  marginPct: number,
): string {
  const scale = fontScale / 100;
  const primarySize = Math.round(56 * scale);
  const secondarySize = Math.round(38 * scale);
  const marginV = Math.round((1080 * marginPct) / 100);

  // ASS 颜色格式为 &HAABBGGRR（Alpha, Blue, Green, Red）
  let fontMain = "PingFang SC";
  let priColor = "&H000AD6FF"; // #FFD60A 暖黄
  let secColor = "&H00FFFFFF"; // #FFFFFF 纯白
  let outColor = "&H28000000";
  let backColor = "&H64000000";
  let borderStyle = 1;
  let outline = 2.2;
  let shadow = 1.6;

  if (preset === "minimal") {
    priColor = "&H00FFFFFF";
    secColor = "&H2EFFFFFF";
    borderStyle = 1;
    outline = 1.6;
    shadow = 1.2;
  } else if (preset === "podcast") {
    priColor = "&H00FFFFFF";
    secColor = "&H38FFFFFF";
    outColor = "&H38181210";
    backColor = "&H38181210";
    borderStyle = 3; // 不透明背景盒
    outline = 10;
    shadow = 0;
  } else if (preset === "editorial") {
    fontMain = "Songti SC";
    priColor = "&H00F2F8FA";
    secColor = "&H28F7F5F5";
    borderStyle = 1;
    outline = 1.5;
    shadow = 1.8;
  }

  const header = [
    "[Script Info]",
    `Title: ${title}`,
    "ScriptType: v4.00+",
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "PlayResX: 1920",
    "PlayResY: 1080",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Primary,${fontMain},${primarySize},${priColor},&H000000FF,${outColor},${backColor},-1,0,0,0,100,100,0.5,0,${borderStyle},${outline},${shadow},2,80,80,${marginV},1`,
    `Style: Secondary,PingFang SC,${secondarySize},${secColor},&H000000FF,${outColor},${backColor},0,0,0,0,100,100,0.2,0,${borderStyle},${Math.max(1, outline * 0.8)},${shadow},2,80,80,${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");

  const events = cues
    .map((c) => {
      const lines = orderedLinesForCue(c, order);
      if (!lines.length) return "";
      const text =
        lines.length >= 2
          ? `${escapeAssText(lines[0])}\\N{\\rSecondary}${escapeAssText(lines[1])}`
          : escapeAssText(lines[0]);
      return `Dialogue: 0,${fmtAssTime(c.start)},${fmtAssTime(c.end)},Primary,,0,0,0,,${text}`;
    })
    .filter(Boolean)
    .join("\n");

  return `${header}\n${events}\n`;
}

function buildTxtContent(cues: EditableCue[], order: SubOrderMode): string {
  return cues
    .map((c) => {
      const lines = orderedLinesForCue(c, order);
      if (!lines.length) return "";
      const head = `[${mmss(c.start)}] ${lines[0]}`;
      return lines[1] ? `${head}\n        ${lines[1]}` : head;
    })
    .filter(Boolean)
    .join("\n\n")
    .concat("\n");
}

function triggerFileDownload(fileName: string, content: string, mime: string) {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function cleanFileStem(a: Asset): string {
  const fromTitle = a.title.replace(/[\\/:*?"<>|]/g, " ").trim();
  if (fromTitle) return fromTitle;
  const base = a.path.split(/[\\/]/).pop() ?? "subtitles";
  return base.replace(/\.[^.]+$/, "");
}

function defaultPlatformTrack(tracks: Track[]): string {
  return (tracks.find((tk) => !tk.auto && /^zh/i.test(tk.code)) ?? tracks.find((tk) => !tk.auto) ?? tracks[0])?.code ?? "";
}

function formatWhisperModelName(m: string): string {
  if (m === "large-v3") return "Large-v3";
  if (m === "medium") return "Medium";
  if (m === "small") return "Small";
  if (m === "base") return "Base";
  return m;
}

/* ================ 自适应高度无边框输入行 ================ */

function CueLineInput({
  value,
  placeholder,
  secondary,
  ariaLabel,
  onChange,
  onFocus,
}: {
  value: string;
  placeholder: string;
  secondary?: boolean;
  ariaLabel: string;
  onChange: (next: string) => void;
  onFocus: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.max(24, el.scrollHeight)}px`;
  }, [value]);

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.currentTarget.blur();
    }
  };

  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      placeholder={placeholder}
      aria-label={ariaLabel}
      className={secondary ? "sub-cue-input is-secondary" : "sub-cue-input"}
      onChange={(e) => onChange(e.target.value.replace(/\r?\n/g, " "))}
      onFocus={onFocus}
      onKeyDown={handleKeyDown}
    />
  );
}

/* ================ 主工作台组件 ================ */

export function Subtitles() {
  const route = useRoute();
  const routeAssetParam = route.params.get("asset");
  const routeTabParam = route.params.get("tab");

  const libraryCount = useApp((s) => s.libraryCount);
  const settings = useApp((s) => s.settings);
  const tasks = useApp((s) => s.tasks);
  const whisper = useWhisper();

  const [tab, setTab] = useState<WorkspaceTab>(() => (routeTabParam === "batch" ? "batch" : "editor"));

  // 素材库音视频列表与当前选中的素材 ID
  const [mediaItems, setMediaItems] = useState<Asset[]>([]);
  const [libLoaded, setLibLoaded] = useState(false);
  const [selectedId, setSelectedIdState] = useState<number>(() => {
    const fromRoute = routeAssetParam ? Number(routeAssetParam) : 0;
    if (fromRoute > 0 && Number.isFinite(fromRoute)) return fromRoute;
    return getPref<number>("subAssetId", 0);
  });
  const [docRev, setDocRev] = useState(0);

  // 字幕获取与轨道信息
  const [subInfo, setSubInfo] = useState<SubInfo | null>(null);
  const [subInfoLoading, setSubInfoLoading] = useState(false);
  const [sourceChoice, setSourceChoice] = useState<SubMode | null>(null);
  const [trackLang, setTrackLang] = useState<{ platform: string | null; whisper: string }>({
    platform: null,
    whisper: "",
  });

  // 当前素材的双语时间轴状态
  const [cues, setCues] = useState<EditableCue[]>([]);
  const [initialCues, setInitialCues] = useState<EditableCue[]>([]);
  const [offsetS, setOffsetS] = useState<number>(0);
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null);

  // 动作忙碌状态
  const [extracting, setExtracting] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [burning, setBurning] = useState(false);
  const [embedding, setEmbedding] = useState<null | "inplace" | "copy">(null);
  const [importing, setImporting] = useState(false);
  const [burnedByAsset, setBurnedByAsset] = useState<Record<number, BurnedRecord>>({});

  // 16:9 实时监看播放头与模拟计时 + 画面内字幕上下拖拽状态
  const [playheadS, setPlayheadS] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(false);
  const [draggingSub, setDraggingSub] = useState<boolean>(false);
  const [hoveringSub, setHoveringSub] = useState<boolean>(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const subDragRef = useRef<{ startY: number; startMargin: number } | null>(null);
  const syncTimerRef = useRef<number | null>(null);

  // 实时压制样式调色盘（持久化至界面偏好）
  const [preset, setPresetState] = useState<BurnPreset>(() => getPref<BurnPreset>("subPreset", DEFAULT_PRESET));
  const [orderMode, setOrderState] = useState<SubOrderMode>(() => getPref<SubOrderMode>("subOrder", DEFAULT_ORDER));
  const [fontScale, setFontScaleState] = useState<number>(() => getPref<number>("subScale", DEFAULT_SCALE));
  const [marginPct, setMarginPctState] = useState<number>(() => getPref<number>("subMargin", DEFAULT_MARGIN));

  // 精修工具条：搜词与批量替换
  const [searchQ, setSearchQ] = useState("");
  const [showReplace, setShowReplace] = useState(false);
  const [findWord, setFindWord] = useState("");
  const [replaceWord, setReplaceWord] = useState("");
  const [replaceScope, setReplaceScope] = useState<ReplaceScope>("both");

  // 批量转写队列状态
  const [batchFilter, setBatchFilter] = useState<BatchFilter>("missing");
  const [batchSelected, setBatchSelected] = useState<Set<number>>(() => new Set());
  const [batchStrategy, setBatchStrategy] = useState<BatchSourceStrategy>("auto");
  const [batchBilingual, setBatchBilingual] = useState<boolean>(true);
  const [batchExportSrt, setBatchExportSrt] = useState<boolean>(true);
  const [batchRunning, setBatchRunning] = useState<boolean>(false);
  const [batchStates, setBatchStates] = useState<Record<number, BatchItemStatus>>({});
  const [batchErrors, setBatchErrors] = useState<Record<number, string>>({});
  const stopBatchRef = useRef(false);
  const batchInitPickedRef = useRef(false);

  // 初次检查依赖（Whisper / FFmpeg）
  useEffect(() => {
    if (!getState().deps) loadDeps();
  }, []);

  const selectAsset = useCallback((id: number) => {
    setSelectedIdState(id);
    setPref("subAssetId", id);
    setPlaying(false);
  }, []);

  // 响应外部路由 #/subtitles?asset=... 跳转
  useEffect(() => {
    if (!routeAssetParam) return;
    const parsed = Number(routeAssetParam);
    if (parsed > 0 && Number.isFinite(parsed)) {
      selectAsset(parsed);
      setTab("editor");
    }
  }, [routeAssetParam, selectAsset]);

  // 加载素材库音视频条目（limit: 80），并监听 sdown-lib-mutated 与 library 事件
  const loadMediaLibrary = useCallback(async () => {
    try {
      const page = await invoke<LibPage>("library_query", { q: { limit: 80, offset: 0 } });
      let list = (page.items ?? []).filter(isMedia);
      const wantId = routeAssetParam ? Number(routeAssetParam) : getPref<number>("subAssetId", 0);
      if (wantId > 0 && !list.some((x) => x.id === wantId)) {
        const single = await invoke<Asset | null>("library_get", { id: wantId }).catch(() => null);
        if (single && isMedia(single)) {
          list = [single, ...list];
        }
      }
      setMediaItems(list);
      setLibLoaded(true);

      setSelectedIdState((prev) => {
        if (prev > 0 && list.some((x) => x.id === prev)) return prev;
        const firstVideo = list.find((x) => isVideo(x) && x.exists) ?? list.find((x) => x.exists) ?? list[0];
        if (firstVideo) {
          setPref("subAssetId", firstVideo.id);
          return firstVideo.id;
        }
        return 0;
      });
    } catch {
      setLibLoaded(true);
    }
  }, [routeAssetParam]);

  useEffect(() => {
    loadMediaLibrary();
  }, [loadMediaLibrary, libraryCount]);

  useEffect(() => {
    const onMutated = () => void loadMediaLibrary();
    const offLib = onEvent("library", onMutated);
    window.addEventListener("sdown-lib-mutated", onMutated);
    return () => {
      offLib();
      window.removeEventListener("sdown-lib-mutated", onMutated);
    };
  }, [loadMediaLibrary]);

  // 当前选中的音视频素材
  const activeAsset = useMemo(
    () => mediaItems.find((x) => x.id === selectedId) ?? mediaItems[0] ?? null,
    [mediaItems, selectedId],
  );

  // 计算每条素材的字幕状态：bilingual（已备双语）/ mono（已有字幕）/ empty（待识别）
  const assetSubBadgeMap = useMemo(() => {
    void docRev;
    const out: Record<number, "bilingual" | "mono" | "empty"> = {};
    for (const item of mediaItems) {
      const stored = readStoredDoc(item.id);
      if (stored && stored.cues.length > 0) {
        const biCnt = stored.cues.filter((c) => c.primary.trim() && c.secondary.trim()).length;
        out[item.id] = biCnt >= Math.max(1, Math.ceil(stored.cues.length * 0.5)) ? "bilingual" : "mono";
      } else if (item.has_transcript) {
        out[item.id] = "mono";
      } else {
        out[item.id] = "empty";
      }
    }
    return out;
  }, [mediaItems, docRev]);

  const untriagedItems = useMemo(
    () => mediaItems.filter((a) => a.exists && assetSubBadgeMap[a.id] === "empty"),
    [mediaItems, assetSubBadgeMap],
  );

  // 初次进入批量页签或加载完成时，默认勾选前几条待识别素材方便一键开始
  useEffect(() => {
    if (batchInitPickedRef.current || untriagedItems.length === 0) return;
    batchInitPickedRef.current = true;
    setBatchSelected(new Set(untriagedItems.map((a) => a.id)));
  }, [untriagedItems]);

  // 切换素材时读取 subtitle_tracks 与 library_cues（优先恢复本地暂存精修稿）
  useEffect(() => {
    if (!activeAsset) {
      setCues([]);
      setInitialCues([]);
      setSubInfo(null);
      return;
    }

    let cancelled = false;
    const aid = activeAsset.id;
    setSearchQ("");
    setPlaying(false);
    setSourceChoice(null);

    const cachedDoc = readStoredDoc(aid);
    if (cachedDoc && cachedDoc.cues.length > 0) {
      setCues(cachedDoc.cues);
      setInitialCues(cachedDoc.initialCues?.length ? cachedDoc.initialCues : cachedDoc.cues);
      setOffsetS(cachedDoc.offsetS ?? 0);
      setSelectedCueId(cachedDoc.cues[0]?.id ?? null);
      setPlayheadS(Math.max(0, (cachedDoc.cues[0]?.start ?? 0) + 0.1));
    } else {
      setCues([]);
      setInitialCues([]);
      setOffsetS(0);
      setSelectedCueId(null);
      setPlayheadS(0);
    }

    setSubInfoLoading(true);
    invoke<SubInfo>("subtitle_tracks", { id: aid })
      .then((info) => {
        if (!cancelled) {
          setSubInfo(info);
          setSubInfoLoading(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setSubInfo({ tracks: [], err: errText(e), hasAudio: true, whisper: false, canBurn: true });
          setSubInfoLoading(false);
        }
      });

    invoke<Cue[]>("library_cues", { id: aid })
      .then((rawList) => {
        if (cancelled) return;
        const freshEditable = rawCuesToEditable(aid, rawList ?? []);
        const latestStored = readStoredDoc(aid);
        if (latestStored && latestStored.cues.length > 0) {
          if (freshEditable.length > 0 && (!latestStored.initialCues || latestStored.initialCues.length === 0)) {
            setInitialCues(freshEditable);
          }
          return;
        }
        setCues(freshEditable);
        setInitialCues(freshEditable);
        setOffsetS(0);
        setSelectedCueId(freshEditable[0]?.id ?? null);
        setPlayheadS(freshEditable.length > 0 ? Math.max(0, freshEditable[0].start + 0.1) : 0);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [activeAsset?.id]);

  // 持久化精修改动，并 450ms 防抖自动回写 SQLite FTS5 索引（使「台词快切」与全局搜索即时同步）
  const syncCuesToSqlite = useCallback(
    (assetId: number, nextCues: EditableCue[], immediate = false) => {
      if (syncTimerRef.current != null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      const run = () => {
        syncTimerRef.current = null;
        invoke<{ saved: number }>("library_save_cues", {
          id: assetId,
          cues: serializeCuesForBackend(nextCues),
        }).catch(() => undefined);
      };
      if (immediate) {
        run();
      } else {
        syncTimerRef.current = window.setTimeout(run, 450);
      }
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (syncTimerRef.current != null) {
        window.clearTimeout(syncTimerRef.current);
      }
    };
  }, []);

  const handleImportLocalMedia = useCallback(async () => {
    if (importing) return;
    setImporting(true);
    try {
      const imported = await invoke<Asset[]>("pick_import_files");
      if (imported && imported.length > 0) {
        const picked = imported.find(isMedia) ?? imported[0];
        setMediaItems((prev) => {
          const rest = prev.filter((x) => !imported.some((im) => im.id === x.id));
          return [...imported.filter(isMedia), ...rest];
        });
        selectAsset(picked.id);
        setTab("editor");
        void loadMediaLibrary();
        notify(
          "已导入本地视频",
          imported.length > 1 ? `${picked.title} 等 ${imported.length} 个媒体文件` : picked.title,
        );
      }
    } catch (e) {
      const msg = errText(e);
      if (msg && msg !== "CANCELLED") {
        notify("导入本地视频未完成", msg);
      }
    } finally {
      setImporting(false);
    }
  }, [importing, selectAsset, loadMediaLibrary]);

  const commitCues = useCallback(
    (nextCues: EditableCue[], nextOffset = offsetS, baseInitial = initialCues, immediateSync = false) => {
      setCues(nextCues);
      setOffsetS(nextOffset);
      if (activeAsset) {
        writeStoredDoc(activeAsset.id, {
          cues: nextCues,
          initialCues: baseInitial.length ? baseInitial : nextCues,
          offsetS: nextOffset,
          updatedAt: Date.now(),
        });
        setDocRev((n) => n + 1);
        syncCuesToSqlite(activeAsset.id, nextCues, immediateSync);
      }
    },
    [activeAsset, offsetS, initialCues, syncCuesToSqlite],
  );

  const isDirty = useMemo(
    () => Math.abs(offsetS) > 0.04 || !cuesEqual(cues, initialCues),
    [cues, initialCues, offsetS],
  );

  // 当前素材正在运行的后台 subtitle / burn_ass 任务进度
  const activeSubtitleTask = useMemo(() => {
    if (!activeAsset) return undefined;
    return Object.values(tasks)
      .filter(
        (tk) =>
          tk.assetId === activeAsset.id &&
          (tk.kind === "subtitle" || tk.kind === "burn_ass") &&
          tk.st === "run",
      )
      .sort((a, b) => b.id - a.id)[0];
  }, [tasks, activeAsset]);

  const anySubtitleTaskRunning = useMemo(
    () =>
      extracting ||
      translating ||
      burning ||
      batchRunning ||
      whisper.state === "installing" ||
      Object.values(tasks).some((tk) => tk.kind === "subtitle" && tk.st === "run"),
    [extracting, translating, burning, batchRunning, whisper.state, tasks],
  );

  /* ================ 16:9 播放器同步与模拟时钟 ================ */

  const durationS = useMemo(() => {
    const assetDur = activeAsset?.durS && activeAsset.durS > 0 ? activeAsset.durS : 0;
    const maxCueEnd = cues.reduce((m, c) => Math.max(m, c.end), 0);
    return Math.max(assetDur, maxCueEnd + 2, 30);
  }, [activeAsset?.durS, cues]);

  const useNativeVideo = Boolean(native && activeAsset && activeAsset.exists && isVideo(activeAsset));

  const seekTo = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(durationS, sec));
      setPlayheadS(clamped);
      if (useNativeVideo && videoRef.current) {
        try {
          videoRef.current.currentTime = clamped;
        } catch {
          /* 忽略尚未就绪的媒体寻址 */
        }
      }
    },
    [durationS, useNativeVideo],
  );

  const togglePlay = useCallback(() => {
    if (!activeAsset) return;
    if (useNativeVideo && videoRef.current) {
      if (videoRef.current.paused) {
        if (videoRef.current.currentTime >= durationS - 0.15) {
          videoRef.current.currentTime = cues[0]?.start ?? 0;
        }
        videoRef.current.play().catch(() => setPlaying(false));
        setPlaying(true);
      } else {
        videoRef.current.pause();
        setPlaying(false);
      }
      return;
    }

    setPlaying((prev) => {
      if (!prev && playheadS >= durationS - 0.2) {
        setPlayheadS(cues[0]?.start ?? 0);
      }
      return !prev;
    });
  }, [activeAsset, useNativeVideo, durationS, cues, playheadS]);

  // ?mock 或纯音频模式下：平滑推进模拟播放头，让字幕在 16:9 监看器里真实逐句跳动
  useEffect(() => {
    if (!playing || useNativeVideo) return;
    let last = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      setPlayheadS((cur) => {
        const next = cur + dt;
        if (next >= durationS) {
          setPlaying(false);
          return durationS;
        }
        return next;
      });
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, useNativeVideo, durationS]);

  // 字幕工作台全局审片快捷键（无焦点状态生效）：Space/K 播停、←/→ ±5s、J/L ±3s、M 静音、F 全屏
  useEffect(() => {
    if (tab !== "editor" || !activeAsset) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target) || isMenuOrToggleTarget(e.target) || hasOpenOverlay()) return;
      const lower = e.key.toLowerCase();
      if (e.code === "Space" || e.key === " " || lower === "k") {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) togglePlay();
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        seekTo(playheadS - 5);
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        seekTo(playheadS + 5);
        return;
      }
      if (lower === "j") {
        e.preventDefault();
        seekTo(playheadS - 3);
        return;
      }
      if (lower === "l") {
        e.preventDefault();
        seekTo(playheadS + 3);
        return;
      }
      if (lower === "m" && videoRef.current) {
        e.preventDefault();
        toggleMediaMute(videoRef.current);
        return;
      }
      if (lower === "f" && videoRef.current) {
        e.preventDefault();
        toggleVideoFullscreen(videoRef.current);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [tab, activeAsset, togglePlay, seekTo, playheadS]);

  // 当前播放头命中的字幕行 & 16:9 画面预览展示的字幕行
  const playingCue = useMemo(
    () => cues.find((c) => playheadS >= c.start && playheadS <= c.end) ?? null,
    [cues, playheadS],
  );

  const selectedCue = useMemo(
    () => cues.find((c) => c.id === selectedCueId) ?? null,
    [cues, selectedCueId],
  );

  const monitorCue = playingCue ?? (!playing ? selectedCue : null);

  const monitorLines = useMemo(() => {
    if (!monitorCue) return [];
    return orderedLinesForCue(monitorCue, orderMode);
  }, [monitorCue, orderMode]);

  // 拖拽进度条交互
  const scrubFromClientX = useCallback(
    (clientX: number) => {
      const el = scrubberRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      seekTo(ratio * durationS);
    },
    [durationS, seekTo],
  );

  const handleScrubberPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    scrubFromClientX(e.clientX);
  };

  const handleScrubberPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    scrubFromClientX(e.clientX);
  };

  // 16:9 监视器画面内直接上下拖拽字幕调节安全底距（4%–26% 实时同步）
  const handleSubOverlayPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    subDragRef.current = { startY: e.clientY, startMargin: marginPct };
    setDraggingSub(true);
  };

  const handleSubOverlayPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = subDragRef.current;
    if (!drag || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    e.stopPropagation();
    const vh = viewportRef.current?.getBoundingClientRect().height ?? 0;
    if (vh <= 0) return;
    const deltaPct = ((drag.startY - e.clientY) / vh) * 100;
    const clamped = Math.round(Math.max(4, Math.min(26, drag.startMargin + deltaPct)));
    setMargin(clamped);
  };

  const handleSubOverlayPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!subDragRef.current) return;
    e.stopPropagation();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    subDragRef.current = null;
    setDraggingSub(false);
  };

  /* ================ 样式调色盘持久化 ================ */

  const setPreset = (p: BurnPreset) => {
    setPresetState(p);
    setPref("subPreset", p);
  };

  const setOrder = (o: SubOrderMode) => {
    setOrderState(o);
    setPref("subOrder", o);
  };

  const setScale = (val: number) => {
    setFontScaleState(val);
    setPref("subScale", val);
  };

  const setMargin = (val: number) => {
    setMarginPctState(val);
    setPref("subMargin", val);
  };

  const styleChanged =
    preset !== DEFAULT_PRESET ||
    orderMode !== DEFAULT_ORDER ||
    fontScale !== DEFAULT_SCALE ||
    marginPct !== DEFAULT_MARGIN;

  const resetStyle = () => {
    setPreset(DEFAULT_PRESET);
    setOrder(DEFAULT_ORDER);
    setScale(DEFAULT_SCALE);
    setMargin(DEFAULT_MARGIN);
  };

  /* ================ 字幕提取、AI 一键双语与硬字幕压制 ================ */

  const tracks = subInfo?.tracks ?? [];
  const hasPlatformTracks = tracks.length > 0;
  const hasAudio = subInfo ? subInfo.hasAudio : true;
  const whisperReady = Boolean(whisper.state === "ready" || subInfo?.whisper);
  const llmReady = Boolean(settings?.llmBaseUrl?.trim() && settings?.llmModel?.trim());

  const subMode: SubMode = useMemo(() => {
    const picked = sourceChoice ?? (hasPlatformTracks ? "platform" : "whisper");
    if (picked === "platform" && !hasPlatformTracks) return "whisper";
    return picked;
  }, [sourceChoice, hasPlatformTracks]);

  const langOptions = useMemo(() => {
    if (subMode === "platform") {
      return tracks.map((tk) => ({ value: tk.code, label: trackName(tk) }));
    }
    return whisperLangs().map(([v, l]) => ({ value: v, label: l }));
  }, [subMode, tracks]);

  const curLang =
    subMode === "platform"
      ? (trackLang.platform ?? defaultPlatformTrack(tracks))
      : trackLang.whisper;

  const hasBilingualCues = useMemo(
    () => cues.some((c) => c.primary.trim() && c.secondary.trim()),
    [cues],
  );

  const bilingualCount = useMemo(
    () => cues.filter((c) => c.primary.trim() && c.secondary.trim()).length,
    [cues],
  );

  // 提取网站字幕或本机 Metal 语音识别
  const handleExtractSubtitles = async (autoInstallIfNeeded = false) => {
    if (!activeAsset || extracting || translating || burning) return;
    if (!activeAsset.exists) {
      notify("原媒体文件已不在原处", activeAsset.path);
      return;
    }
    if (subMode === "whisper" && !whisperReady) {
      if (autoInstallIfNeeded) {
        await installWhisper();
      } else {
        notify("请先下载本机识别模型", "点击下方「下载本机 Metal 识别模型」即可在本地离线识别");
        return;
      }
    }

    setExtracting(true);
    try {
      await invoke<SubResult>("task_subtitle", {
        id: activeAsset.id,
        opts: {
          source: subMode,
          language: curLang || null,
          format: "srt",
          translate_to: null,
          bilingual: false,
          write_file: false,
        },
        burn: false,
      });
      const rawList = await invoke<Cue[]>("library_cues", { id: activeAsset.id }).catch(() => []);
      const fresh = rawCuesToEditable(activeAsset.id, rawList);
      setInitialCues(fresh);
      commitCues(fresh, 0, fresh);
      if (fresh.length > 0) {
        setSelectedCueId(fresh[0].id);
        seekTo(fresh[0].start + 0.05);
      }
      await loadMediaLibrary();
      notify(
        subMode === "platform" ? "网站字幕已提取" : "本机语音识别完成",
        `共载入 ${fresh.length} 句时间轴字幕，可直接在下方精修或一键双语翻译`,
      );
    } catch (e) {
      const msg = errText(e);
      if (msg !== "CANCELLED") {
        notify("字幕获取未完成", msg);
      }
    } finally {
      setExtracting(false);
    }
  };

  // ✦ AI 一键双语翻译（直接翻译已有台词，绝不重跑 Whisper；自动感知原语种双向中英补全）
  const handleAiBilingualTranslate = async () => {
    if (!activeAsset || translating || extracting || burning) return;

    setTranslating(true);
    try {
      let working = cues;
      if (working.length === 0) {
        await invoke<SubResult>("task_subtitle", {
          id: activeAsset.id,
          opts: {
            source: hasPlatformTracks ? "platform" : "auto",
            language: curLang || null,
            format: "srt",
            translate_to: "auto",
            bilingual: true,
            write_file: false,
          },
          burn: false,
        });
        const fetched = await invoke<Cue[]>("library_cues", { id: activeAsset.id }).catch(() => []);
        working = rawCuesToEditable(activeAsset.id, fetched);
        setInitialCues(working);
      } else {
        // 先取消防抖定时器并立即把用户刚改过的台词刷进 SQLite，再直接翻译（绝不重跑 Whisper）
        if (syncTimerRef.current != null) {
          window.clearTimeout(syncTimerRef.current);
          syncTimerRef.current = null;
        }
        await invoke("library_save_cues", {
          id: activeAsset.id,
          cues: serializeCuesForBackend(working),
        }).catch(() => undefined);
        await invoke("task_translate_cues", {
          id: activeAsset.id,
          target: "auto",
        });
        const nativeUpdated = await invoke<Cue[]>("library_cues", { id: activeAsset.id }).catch(() => []);
        if (nativeUpdated.length > 0) {
          working = rawCuesToEditable(activeAsset.id, nativeUpdated);
        }
      }

      const enriched = native ? working : working.map((c, idx) => buildIdiomaticCounterpart(c, idx));
      commitCues(enriched, offsetS, initialCues.length ? initialCues : working, true);
      if (enriched.length > 0 && !selectedCueId) {
        setSelectedCueId(enriched[0].id);
        seekTo(enriched[0].start + 0.05);
      }
      if (orderMode === "primary" || orderMode === "secondary") {
        setOrder("zh-en");
      }
      await loadMediaLibrary();
      notify("双语对照已生成", `已为全部 ${enriched.length} 句台词补全中英双语字幕`);
    } catch (e) {
      const msg = errText(e);
      if (msg !== "CANCELLED") {
        notify("双语翻译未完成", msg, {
          label: "去配置翻译引擎",
          run: () => openDialog("settings", "ai"),
        });
      }
    } finally {
      setTranslating(false);
    }
  };

  // 1:1 所见即所得压制双语硬字幕成片（当已有 cues 时直接烧录精确 .ASS 样式轨，仅在空字幕时回退 task_subtitle）
  const handleHardBurn = async () => {
    if (!activeAsset || !isVideo(activeAsset) || burning) return;
    if (!activeAsset.exists) {
      notify("原视频文件已不在原处", activeAsset.path);
      return;
    }
    setBurning(true);
    try {
      let burnedPath: string | undefined;
      let burnedId: number | undefined;

      if (cues.length > 0) {
        if (syncTimerRef.current != null) {
          window.clearTimeout(syncTimerRef.current);
          syncTimerRef.current = null;
        }
        const assContent = buildAssContent(
          activeAsset.title,
          cues,
          preset,
          orderMode,
          fontScale,
          marginPct,
        );
        const serializedCues = serializeCuesForBackend(cues);
        const res = await invoke<{
          path: string;
          assetId: number;
          burned?: string;
          burnedId?: number;
        }>("task_burn_ass", {
          id: activeAsset.id,
          assContent,
          cues: serializedCues,
        });
        burnedPath = res.burned || res.path;
        burnedId = res.burnedId ?? res.assetId;
      } else {
        const res = await invoke<SubResult>("task_subtitle", {
          id: activeAsset.id,
          opts: {
            source: subMode,
            language: curLang || null,
            format: "srt",
            translate_to: hasBilingualCues ? translateTarget() : null,
            bilingual: hasBilingualCues,
          },
          burn: true,
        });
        burnedPath = res.burned || res.path;
        burnedId = res.burnedId;
      }

      if (burnedPath) {
        setBurnedByAsset((prev) => ({
          ...prev,
          [activeAsset.id]: { path: burnedPath!, burnedId },
        }));
      }
      await loadMediaLibrary();
      notify(
        "双语硬字幕成片压制完成",
        burnedPath ? burnedPath.split(/[\\/]/).pop() : "新视频已自动存入素材库",
        burnedId != null
          ? { label: "查看成片", run: () => go("library", { asset: String(burnedId) }) }
          : undefined,
      );
    } catch (e) {
      const msg = errText(e);
      if (msg !== "CANCELLED") {
        notify("压制硬字幕未完成", msg);
      }
    } finally {
      setBurning(false);
    }
  };

  const cancelCurrentTask = () => {
    if (!activeSubtitleTask) return;
    invoke("task_cancel", { id: activeSubtitleTask.id }).catch(() => undefined);
  };

  // 无损多轨软字幕封装一体 MP4/MKV（先刷写当前手工精修台词，再 -c:v copy -c:a copy 1 秒封装）
  const handleEmbedSoftMp4 = async (inPlace: boolean) => {
    if (!activeAsset || !isVideo(activeAsset) || embedding || burning || cues.length === 0) return;
    if (!activeAsset.exists) {
      notify("原视频文件已不在原处", activeAsset.path);
      return;
    }
    setEmbedding(inPlace ? "inplace" : "copy");
    try {
      if (syncTimerRef.current != null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      const serialized = serializeCuesForBackend(cues);
      await invoke("library_save_cues", { id: activeAsset.id, cues: serialized });
      const res = await invoke<{ path: string; tracks: string[]; inPlace: boolean; assetId: number }>("task_embed_subtitles", {
        id: activeAsset.id,
        inPlace,
      });
      await loadMediaLibrary();
      const trackStr = (res.tracks ?? []).join(" / ");
      notify(
        inPlace ? "已无损写入原视频多轨软字幕" : "已无损封装一体 MP4/MKV",
        `轨道：${trackStr} · 零画质损失，QuickTime / IINA / 手机播放器可直接切换`,
        !inPlace && res.assetId != null
          ? { label: "在素材库查看", run: () => go("library", { asset: String(res.assetId) }) }
          : { label: "在访达中显示", run: () => void reveal(res.path) },
      );
    } catch (e) {
      const msg = errText(e);
      if (msg !== "CANCELLED") {
        notify("无损封装软字幕未完成", msg);
      }
    } finally {
      setEmbedding(null);
    }
  };

  /* ================ 外挂字幕即刻导出 ================ */

  const handleExportSidecar = (ext: "srt" | "ass" | "vtt" | "txt") => {
    if (!activeAsset || cues.length === 0) return;
    const stem = cleanFileStem(activeAsset);
    const suffix = hasBilingualCues ? ".双语" : "";
    const fileName = `${stem}${suffix}.${ext}`;
    const presetName = PRESET_DEFS.find((p) => p.id === preset)?.name ?? "影院黄白";

    if (ext === "srt") {
      triggerFileDownload(fileName, buildSrtContent(cues, orderMode), "application/x-subrip");
      notify("已导出 .SRT 字幕", `${fileName} · 共 ${cues.length} 句`);
    } else if (ext === "ass") {
      const ass = buildAssContent(activeAsset.title, cues, preset, orderMode, fontScale, marginPct);
      triggerFileDownload(fileName, ass, "text/x-ssa");
      notify(
        "已导出样式 .ASS 字幕",
        `${fileName} · 已写入「${presetName}」${fontScale}% 字号与 ${marginPct}% 边距`,
      );
    } else if (ext === "vtt") {
      triggerFileDownload(fileName, buildVttContent(cues, orderMode, marginPct), "text/vtt");
      notify("已导出 .VTT 网页字幕", `${fileName} · 共 ${cues.length} 句`);
    } else {
      triggerFileDownload(fileName, buildTxtContent(cues, orderMode), "text/plain");
      notify("已导出纯文本稿", `${fileName} · 共 ${cues.length} 句`);
    }
  };

  const handleCopyFullText = () => {
    if (cues.length === 0) return;
    const content = buildTxtContent(cues, orderMode);
    copyWithToast(content, "已复制双语全文", `共 ${cues.length} 句时间轴文稿`);
  };

  /* ================ 人性化精修操作（行内改字、微调偏移、新增、合并、替换、还原） ================ */

  const updateCueField = (id: string, field: "primary" | "secondary", val: string) => {
    const next = cues.map((c) => (c.id === id ? { ...c, [field]: val } : c));
    commitCues(next);
  };

  const shiftAllTimestamps = (deltaS: number) => {
    if (cues.length === 0) return;
    const shifted = cues.map((c) => {
      const nextStart = Math.max(0, Math.round((c.start + deltaS) * 10) / 10);
      const dur = Math.max(0.5, Math.round((c.end - c.start) * 10) / 10);
      return {
        ...c,
        start: nextStart,
        end: Math.round((nextStart + dur) * 10) / 10,
      };
    });
    const nextOffset = Math.round((offsetS + deltaS) * 10) / 10;
    commitCues(shifted, nextOffset);
    setPlayheadS((p) => Math.max(0, Math.min(durationS, p + deltaS)));
  };

  const addCueLine = () => {
    if (!activeAsset) return;
    const selIdx = cues.findIndex((c) => c.id === selectedCueId);
    const anchor = selIdx >= 0 ? cues[selIdx] : cues[cues.length - 1];
    const start = anchor ? Math.round((anchor.end + 0.2) * 10) / 10 : Math.round(playheadS * 10) / 10;
    const end = Math.round(Math.min(durationS, start + 3.5) * 10) / 10;
    const newCue: EditableCue = {
      id: `cue-${activeAsset.id}-${Date.now()}`,
      start,
      end: Math.max(start + 1, end),
      primary: "新字幕行",
      secondary: hasBilingualCues ? "New subtitle line" : "",
    };
    const next = [...cues];
    if (selIdx >= 0) next.splice(selIdx + 1, 0, newCue);
    else next.push(newCue);
    commitCues(next);
    setSelectedCueId(newCue.id);
    seekTo(newCue.start + 0.05);
  };

  const mergeWithNextCue = (idx: number) => {
    if (idx < 0 || idx >= cues.length - 1) return;
    const cur = cues[idx];
    const nxt = cues[idx + 1];
    const joinZh = (a: string, b: string) => {
      const ta = a.trim();
      const tb = b.trim();
      if (!ta) return tb;
      if (!tb) return ta;
      return /[。！？!?，、；：]$/.test(ta) ? `${ta}${tb}` : `${ta}，${tb}`;
    };
    const joinEn = (a: string, b: string) => [a.trim(), b.trim()].filter(Boolean).join(" ");
    const merged: EditableCue = {
      ...cur,
      end: nxt.end,
      primary: joinZh(cur.primary, nxt.primary),
      secondary: joinEn(cur.secondary, nxt.secondary),
    };
    const next = [...cues.slice(0, idx), merged, ...cues.slice(idx + 2)];
    commitCues(next);
    setSelectedCueId(merged.id);
    notify("已与下一句合并", `${mmss(merged.start)} – ${mmss(merged.end)}`);
  };

  const deleteCueRow = (id: string) => {
    const next = cues.filter((c) => c.id !== id);
    commitCues(next);
    if (selectedCueId === id) {
      setSelectedCueId(next[0]?.id ?? null);
    }
  };

  // ⚡ 偏长字幕一键智能拆句：自动找自然标点/空格断句并按字符占比插值时间码
  const splitLongCue = (idx: number) => {
    if (!activeAsset || idx < 0 || idx >= cues.length) return;
    const cur = cues[idx];
    const [p1, p2] = cur.primary.trim() ? splitLineAtNaturalBreak(cur.primary) : ["", ""];
    const [s1, s2] = cur.secondary.trim() ? splitLineAtNaturalBreak(cur.secondary) : ["", ""];

    if (!p2 && !s2) {
      notify("该句较短，无需拆分");
      return;
    }

    const baseTotal = p1.length + p2.length;
    const secTotal = s1.length + s2.length;
    const rawRatio =
      baseTotal > 0 && p2.length > 0
        ? p1.length / baseTotal
        : secTotal > 0 && s2.length > 0
          ? s1.length / secTotal
          : 0.5;
    const ratio = Math.max(0.25, Math.min(0.75, rawRatio));

    const span = Math.max(0.6, cur.end - cur.start);
    const mid = Math.round((cur.start + span * ratio) * 10) / 10;
    const safeMid = Math.max(Math.round((cur.start + 0.2) * 10) / 10, mid);
    const safeEnd = Math.max(Math.round((safeMid + 0.2) * 10) / 10, cur.end);

    const firstHalf: EditableCue = {
      id: `${cur.id}-a`,
      start: cur.start,
      end: safeMid,
      primary: p1 || cur.primary,
      secondary: s1,
    };
    const secondHalf: EditableCue = {
      id: `cue-${activeAsset.id}-${Date.now()}-b`,
      start: safeMid,
      end: safeEnd,
      primary: p2,
      secondary: s2,
    };

    const next = [...cues.slice(0, idx), firstHalf, secondHalf, ...cues.slice(idx + 1)];
    commitCues(next);
    setSelectedCueId(firstHalf.id);
    notify("已智能拆成两句", `${tc(firstHalf.start)} → ${tc(safeMid)} → ${tc(safeEnd)}`);
  };

  const restoreInitialCues = () => {
    if (!activeAsset) return;
    clearStoredDoc(activeAsset.id);
    setCues(initialCues);
    setOffsetS(0);
    setDocRev((n) => n + 1);
    syncCuesToSqlite(activeAsset.id, initialCues, true);
    notify("已还原为初始字幕", "所有手工修改与时间偏移已重置");
  };

  // 统计批量替换匹配处数
  const replaceMatchCount = useMemo(() => {
    const needle = findWord.trim();
    if (!needle) return 0;
    let total = 0;
    const countIn = (txt: string) => (txt ? txt.split(needle).length - 1 : 0);
    for (const c of cues) {
      if (replaceScope === "both" || replaceScope === "primary") total += countIn(c.primary);
      if (replaceScope === "both" || replaceScope === "secondary") total += countIn(c.secondary);
    }
    return total;
  }, [cues, findWord, replaceScope]);

  const handleReplaceAll = () => {
    const needle = findWord.trim();
    if (!needle || replaceMatchCount === 0) return;
    const countReplaced = replaceMatchCount;
    const next = cues.map((c) => ({
      ...c,
      primary:
        replaceScope === "both" || replaceScope === "primary"
          ? c.primary.split(needle).join(replaceWord)
          : c.primary,
      secondary:
        replaceScope === "both" || replaceScope === "secondary"
          ? c.secondary.split(needle).join(replaceWord)
          : c.secondary,
    }));
    commitCues(next);
    notify("批量替换已完成", `共将 ${countReplaced} 处「${needle}」替换为「${replaceWord || "（空）"}」`);
  };

  const filteredCues = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    if (!q) return cues.map((cue, idx) => ({ cue, idx }));
    return cues
      .map((cue, idx) => ({ cue, idx }))
      .filter(
        ({ cue }) =>
          cue.primary.toLowerCase().includes(q) || cue.secondary.toLowerCase().includes(q),
      );
  }, [cues, searchQ]);

  /* ================ 模式 2：批量转写队列逻辑 ================ */

  const visibleBatchItems = useMemo(() => {
    if (batchFilter === "all") return mediaItems;
    return mediaItems.filter(
      (a) => assetSubBadgeMap[a.id] === "empty" || batchStates[a.id] != null,
    );
  }, [mediaItems, batchFilter, assetSubBadgeMap, batchStates]);

  const toggleBatchItem = (id: number, checked: boolean) => {
    setBatchSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const selectAllMissing = () => {
    setBatchSelected(new Set(untriagedItems.map((a) => a.id)));
  };

  const clearBatchSelection = () => {
    setBatchSelected(new Set());
  };

  const startBatchQueue = async () => {
    if (batchRunning) return;
    const queueList = mediaItems.filter((a) => batchSelected.has(a.id) && a.exists);
    if (queueList.length === 0) {
      notify("请先勾选要转写的音视频");
      return;
    }

    stopBatchRef.current = false;
    setBatchRunning(true);
    setBatchErrors({});
    setBatchStates((prev) => {
      const next = { ...prev };
      for (const item of queueList) next[item.id] = "queued";
      return next;
    });

    let doneCount = 0;
    for (const item of queueList) {
      if (stopBatchRef.current) break;

      setBatchStates((prev) => ({ ...prev, [item.id]: "run" }));
      try {
        let srcMode: SubMode = "whisper";
        if (batchStrategy === "auto") {
          const info = await invoke<SubInfo>("subtitle_tracks", { id: item.id }).catch(() => null);
          if (info && info.tracks && info.tracks.length > 0) {
            srcMode = "platform";
          } else if (!whisperReady && native) {
            await installWhisper();
          }
        } else if (!whisperReady && native) {
          await installWhisper();
        }

        if (stopBatchRef.current) break;

        await invoke<SubResult>("task_subtitle", {
          id: item.id,
          opts: {
            source: srcMode,
            language: null,
            format: batchExportSrt ? "srt" : "vtt",
            translate_to: batchBilingual ? "auto" : null,
            bilingual: batchBilingual,
            write_file: batchExportSrt,
          },
          burn: false,
        });

        const rawList = await invoke<Cue[]>("library_cues", { id: item.id }).catch(() => []);
        const baseCues = rawCuesToEditable(item.id, rawList);
        const finalCues =
          batchBilingual && !native
            ? baseCues.map((c, idx) => buildIdiomaticCounterpart(c, idx))
            : baseCues;

        if (finalCues.length > 0) {
          writeStoredDoc(item.id, {
            cues: finalCues,
            initialCues: baseCues,
            offsetS: 0,
            updatedAt: Date.now(),
          });
          setDocRev((n) => n + 1);
        }

        doneCount++;
        setBatchStates((prev) => ({ ...prev, [item.id]: "done" }));
      } catch (e) {
        const msg = errText(e);
        if (msg === "CANCELLED" || stopBatchRef.current) {
          setBatchStates((prev) => ({ ...prev, [item.id]: "idle" }));
          break;
        }
        setBatchStates((prev) => ({ ...prev, [item.id]: "err" }));
        setBatchErrors((prev) => ({ ...prev, [item.id]: msg }));
      }
    }

    // 停止后将其余排队项恢复空闲
    if (stopBatchRef.current) {
      setBatchStates((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) {
          const numKey = Number(k);
          if (next[numKey] === "queued") next[numKey] = "idle";
        }
        return next;
      });
    }

    setBatchRunning(false);
    await loadMediaLibrary();
    if (doneCount > 0) {
      notify(
        `批量字幕处理已完成 ${doneCount} 条`,
        batchExportSrt ? "同名 .SRT 字幕与双语时间轴已就绪，随时可点「去精修压制」" : "点击任意行的「去精修压制」即可校对压制",
      );
    }
  };

  const stopBatchQueue = () => {
    stopBatchRef.current = true;
    const runningTask = Object.values(tasks).find((tk) => tk.kind === "subtitle" && tk.st === "run");
    if (runningTask) {
      invoke("task_cancel", { id: runningTask.id }).catch(() => undefined);
    }
  };

  /* ================ 顶栏模型状态胶囊文案 ================ */

  const topEngineText = useMemo(() => {
    const modelLabel = formatWhisperModelName(whisper.model);
    if (anySubtitleTaskRunning) return "字幕引擎运行中…";
    if (whisperReady && llmReady) return `Metal · ${modelLabel} · AI 双语就绪`;
    if (whisperReady) return `Metal · ${modelLabel} · 配置 AI 翻译`;
    if (llmReady) return `AI 翻译就绪 · 配置 Metal 识别`;
    return "配置识别与翻译";
  }, [whisper.model, whisperReady, llmReady, anySubtitleTaskRunning]);

  const readyMediaCount = useMemo(
    () => mediaItems.filter((a) => assetSubBadgeMap[a.id] !== "empty").length,
    [mediaItems, assetSubBadgeMap],
  );

  const curBurned = activeAsset ? burnedByAsset[activeAsset.id] : undefined;
  const burnPct = burning ? (activeSubtitleTask?.pct ?? 12) : 0;
  const activeCueIdx = playingCue ? cues.findIndex((c) => c.id === playingCue.id) : -1;

  return (
    <main className="cp-main solo cp-subtitles">
      <div className="cp-col cp-page sub-page-col">
        <Topbar
          title="双语字幕"
          sub="本机识别 · 双语精修 · 画面压制"
          mid={
            <SegmentedControl
              size="sm"
              aria-label="双语字幕工作模式"
              value={tab}
              onChange={(v) => setTab(v as WorkspaceTab)}
              options={[
                { value: "editor", label: "单片精修与压制" },
                {
                  value: "batch",
                  label:
                    untriagedItems.length > 0
                      ? `批量转写 (${untriagedItems.length})`
                      : "批量转写队列",
                },
              ]}
            />
          }
          end={
            <button
              type="button"
              className="sub-top-pill"
              onClick={() => openDialog("settings", "ai")}
              title="打开语音识别与 AI 翻译设置"
            >
              <EngineOrb size={14} state={anySubtitleTaskRunning ? "ai" : "idle"} />
              <span>{topEngineText}</span>
            </button>
          }
        />

        <div className="sub-wrap">
          {!libLoaded ? null : mediaItems.length === 0 ? (
            <section className="sub-card sub-empty-state">
              <EngineOrb size={38} state="idle" />
              <h3>素材库里还没有视频或音频</h3>
              <p>先在「下载」或「嗅探」保存一段视频或播客，即可在这里离线提取字幕、翻译双语并压制成片。</p>
              <div style={{ marginTop: 6, display: "flex", gap: 8, justifyContent: "center" }}>
                <Button
                  size="sm"
                  variant="primary"
                  className="cp-pill"
                  loading={importing}
                  icon={<Icon icon={PlusSignIcon} size={14} />}
                  onClick={() => void handleImportLocalMedia()}
                >
                  + 导入本地视频
                </Button>
                <Button size="sm" variant="secondary" className="cp-pill" onClick={() => go("downloads")}>
                  去下载视频
                </Button>
              </div>
            </section>
          ) : tab === "editor" && activeAsset ? (
            <>
              {/* ================ 1. 顶部音视频快速切换胶片条 ================ */}
              <section className="sub-card sub-strip" aria-label="切换音视频素材">
                <div className="sub-strip-head">
                  <div className="sub-strip-title">
                    <span>当前精修素材</span>
                    <span className="sub-strip-meta">
                      共 {mediaItems.length} 条音视频 · 已备字幕 {readyMediaCount} 条
                    </span>
                  </div>
                  <div className="sub-strip-jumps">
                    <button
                      type="button"
                      className="sub-jump-btn sub-import-pill"
                      disabled={importing}
                      onClick={() => void handleImportLocalMedia()}
                    >
                      <Icon icon={PlusSignIcon} size={13} />
                      <span>{importing ? "导入中…" : "+ 导入本地视频"}</span>
                    </button>
                    <button
                      type="button"
                      className="sub-jump-btn"
                      onClick={() => go("quotes", { asset: String(activeAsset.id) })}
                    >
                      <Icon icon={ScissorIcon} size={13} />
                      <span>去台词快切</span>
                    </button>
                    <button
                      type="button"
                      className="sub-jump-btn"
                      onClick={() => go("studio", { asset: String(activeAsset.id) })}
                    >
                      <Icon icon={SparklesIcon} size={13} />
                      <span>去 AI 拉片</span>
                    </button>
                  </div>
                </div>

                <div className="sub-rail" role="listbox" aria-label="音视频列表">
                  {mediaItems.map((item) => {
                    const selected = item.id === activeAsset.id;
                    const st = assetSubBadgeMap[item.id] ?? "empty";
                    const badgeLabel =
                      st === "bilingual" ? "已备双语" : st === "mono" ? "已有字幕" : "待识别";
                    const thumbUrl = fileSrc(item.thumb);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className="sub-media-pill"
                        onClick={() => selectAsset(item.id)}
                      >
                        <div className="sub-media-thumb">
                          {thumbUrl ? (
                            <img src={thumbUrl} alt="" loading="lazy" draggable={false} />
                          ) : (
                            <Icon icon={MusicNote01Icon} size={18} />
                          )}
                          {item.dur && <span className="sub-media-dur">{item.dur}</span>}
                        </div>
                        <div className="sub-media-info">
                          <span className="sub-media-name" title={item.title}>
                            {item.title}
                          </span>
                          <span className="sub-media-status">
                            <i className="sub-sdot" data-tone={st} aria-hidden="true" />
                            <span>{badgeLabel}</span>
                            <span>· {tAny(item.src || "本地")}</span>
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* ================ 2. 双栏平衡分屏工作区 (46% 左 / 54% 右) ================ */}
              <div className="sub-split">
                {/* -------- 左栏：16:9 实时监看器 + 样式调色盘 + 外挂导出与压制 -------- */}
                <div className="sub-left-col">
                  {/* 卡片 1：16:9 实时所见即所得双语字幕监看器 */}
                  <section className="sub-card sub-monitor-card" aria-label="实时双语字幕画面监看器">
                    <div
                      ref={viewportRef}
                      className="sub-viewport"
                      data-dragging={draggingSub || undefined}
                      onClick={togglePlay}
                    >
                      {useNativeVideo ? (
                        <video
                          ref={videoRef}
                          className="sub-stage-video"
                          src={convertFileSrc(activeAsset.path)}
                          poster={fileSrc(activeAsset.thumb) || undefined}
                          playsInline
                          preload="metadata"
                          onTimeUpdate={(e) => setPlayheadS(e.currentTarget.currentTime)}
                          onPlay={() => setPlaying(true)}
                          onPause={() => setPlaying(false)}
                          onEnded={() => setPlaying(false)}
                        />
                      ) : activeAsset.thumb ? (
                        <img
                          className="sub-stage-poster"
                          src={fileSrc(activeAsset.thumb)}
                          alt=""
                          draggable={false}
                          data-playing={playing || undefined}
                        />
                      ) : (
                        <div className="sub-stage-audio" data-playing={playing || undefined}>
                          <div className="sub-stage-audio-bars" aria-hidden="true">
                            {AUDIO_BAR_HEIGHTS.map((h, i) => (
                              <span
                                key={i}
                                style={{
                                  height: playing ? `${Math.max(6, ((h + Math.round(playheadS * 11 + i * 5)) % 26) + 4)}px` : `${h}px`,
                                }}
                              />
                            ))}
                          </div>
                          <span className="sub-stage-audio-label">纯音频节目 · 字幕排版实时预览</span>
                        </div>
                      )}

                      <div className="sub-stage-vignette" />

                      <div className="sub-stage-hud">
                        <span className="sub-hud-chip">
                          {isVideo(activeAsset)
                            ? `${activeAsset.fmt}${activeAsset.res && activeAsset.res !== "—" ? ` · ${activeAsset.res}` : ""}`
                            : `音频 · ${activeAsset.fmt}`}
                        </span>
                        <span className="sub-hud-chip">
                          {PRESET_DEFS.find((p) => p.id === preset)?.name} · 实时预览
                        </span>
                      </div>

                      {monitorLines.length > 0 && (
                        <>
                          {(draggingSub || hoveringSub) && (
                            <div
                              className="sub-drag-guide"
                              data-active={draggingSub || undefined}
                              style={{ bottom: `${marginPct}%` }}
                              aria-hidden="true"
                            >
                              <span className="sub-drag-pill">
                                底距 {Math.round(marginPct)}% · 双击字幕恢复默认底距
                              </span>
                            </div>
                          )}
                          <div
                            className="sub-overlay-anchor"
                            data-dragging={draggingSub || undefined}
                            style={{
                              ["--sub-margin" as string]: `${marginPct}%`,
                              ["--sub-scale" as string]: String(fontScale / 100),
                            }}
                          >
                            <div
                              className="sub-overlay-box"
                              data-preset={preset}
                              data-dragging={draggingSub || undefined}
                              title="上下拖拽实时调节底距（4%–26%），双击字幕恢复默认底距"
                              onClick={(e) => e.stopPropagation()}
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                setMargin(DEFAULT_MARGIN);
                                notify("已恢复默认字幕底距", `底部安全距 ${DEFAULT_MARGIN}%`);
                              }}
                              onPointerEnter={() => setHoveringSub(true)}
                              onPointerLeave={() => setHoveringSub(false)}
                              onPointerDown={handleSubOverlayPointerDown}
                              onPointerMove={handleSubOverlayPointerMove}
                              onPointerUp={handleSubOverlayPointerUp}
                              onPointerCancel={handleSubOverlayPointerUp}
                            >
                              <p className="sub-ov-line1">{monitorLines[0]}</p>
                              {monitorLines[1] && <p className="sub-ov-line2">{monitorLines[1]}</p>}
                            </div>
                          </div>
                        </>
                      )}
                    </div>

                    {/* 播放与带字幕刻度的拖拽进度条 */}
                    <div className="sub-player-bar">
                      <button
                        type="button"
                        className="sub-play-btn"
                        onClick={togglePlay}
                        aria-label={playing ? "暂停预览" : "播放预览"}
                      >
                        <Icon icon={playing ? PauseIcon : PlayIcon} size={14} />
                      </button>

                      <span className="sub-tc-readout">
                        {tc(playheadS)}{" "}
                        <span className="tot">/ {activeAsset.dur || mmss(durationS)}</span>
                      </span>

                      <div
                        ref={scrubberRef}
                        className="sub-scrubber"
                        role="slider"
                        tabIndex={0}
                        aria-label="播放时间轴"
                        aria-valuemin={0}
                        aria-valuemax={Math.round(durationS)}
                        aria-valuenow={Math.round(playheadS)}
                        onPointerDown={handleScrubberPointerDown}
                        onPointerMove={handleScrubberPointerMove}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowLeft") {
                            e.preventDefault();
                            seekTo(playheadS - 2);
                          } else if (e.key === "ArrowRight") {
                            e.preventDefault();
                            seekTo(playheadS + 2);
                          }
                        }}
                      >
                        <div className="sub-scrubber-track">
                          {cues.map((c) => {
                            const leftPct = Math.min(100, Math.max(0, (c.start / durationS) * 100));
                            const widthPct = Math.max(
                              0.8,
                              Math.min(100 - leftPct, ((c.end - c.start) / durationS) * 100),
                            );
                            return (
                              <span
                                key={c.id}
                                className="sub-scrubber-cue"
                                data-active={playingCue?.id === c.id || undefined}
                                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                              />
                            );
                          })}
                          <div
                            className="sub-scrubber-fill"
                            style={{ width: `${Math.min(100, (playheadS / durationS) * 100)}%` }}
                          />
                        </div>
                        <span
                          className="sub-scrubber-thumb"
                          style={{ left: `${Math.min(100, (playheadS / durationS) * 100)}%` }}
                        />
                      </div>

                      {cues.length > 0 && (
                        <span className="sub-cue-pos">
                          {activeCueIdx >= 0 ? `${activeCueIdx + 1}/${cues.length} 句` : `共 ${cues.length} 句`}
                        </span>
                      )}
                    </div>
                  </section>

                  {/* 卡片 2：字幕压制样式调色盘 */}
                  <section className="sub-card sub-style-card" aria-label="字幕压制样式调色盘">
                    <div className="sub-card-head">
                      <h2>字幕压制样式</h2>
                      {styleChanged ? (
                        <button type="button" className="sub-reset-btn" onClick={resetStyle}>
                          恢复默认
                        </button>
                      ) : (
                        <span className="sub-card-sub">所见即所得 · 同步写入 .ASS 与成片</span>
                      )}
                    </div>

                    <div className="sub-preset-grid" role="radiogroup" aria-label="预设字幕风格">
                      {PRESET_DEFS.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          role="radio"
                          aria-checked={preset === p.id}
                          className="sub-preset-btn"
                          onClick={() => setPreset(p.id)}
                        >
                          <div className="sub-preset-swatch" data-p={p.id} aria-hidden="true">
                            {p.id === "podcast" ? (
                              <span className="pill">
                                <span className="p1">双语主字</span>
                                <span className="p2">Subtitle</span>
                              </span>
                            ) : (
                              <>
                                <span className="p1">双语主字</span>
                                <span className="p2">Subtitle</span>
                              </>
                            )}
                          </div>
                          <span className="sub-preset-name">{p.name}</span>
                          <span className="sub-preset-desc">{p.desc}</span>
                        </button>
                      ))}
                    </div>

                    <div className="sub-field-row">
                      <div className="sub-field-label">
                        <span>语序与显示</span>
                        <span className="sub-field-val">
                          {orderMode === "zh-en"
                            ? "译文在上 · 原文在下"
                            : orderMode === "en-zh"
                              ? "原文在上 · 译文在下"
                              : orderMode === "primary"
                                ? "仅保留主字幕轨"
                                : "仅保留原文副轨"}
                        </span>
                      </div>
                      <SegmentedControl
                        size="sm"
                        fullWidth
                        aria-label="语序与显示方式"
                        value={orderMode}
                        onChange={(v) => setOrder(v as SubOrderMode)}
                        options={[
                          { value: "zh-en", label: "中上英下" },
                          { value: "en-zh", label: "英上中下" },
                          { value: "primary", label: "仅主字幕" },
                          { value: "secondary", label: "仅原文" },
                        ]}
                      />
                    </div>

                    <div className="sub-sliders-grid">
                      <label className="sub-field-row">
                        <span className="sub-field-label">
                          <span>字号比例</span>
                          <span className="sub-field-val">{fontScale}%</span>
                        </span>
                        <input
                          type="range"
                          className="sub-range"
                          min={80}
                          max={135}
                          step={5}
                          value={fontScale}
                          onChange={(e) => setScale(Number(e.target.value))}
                        />
                      </label>

                      <label className="sub-field-row">
                        <span className="sub-field-label">
                          <span>底部安全距</span>
                          <span className="sub-field-val">{marginPct}%</span>
                        </span>
                        <input
                          type="range"
                          className="sub-range"
                          min={4}
                          max={26}
                          step={1}
                          value={marginPct}
                          onChange={(e) => setMargin(Number(e.target.value))}
                        />
                      </label>
                    </div>
                  </section>

                  {/* 卡片 3：外挂字幕导出与硬字幕成片压制 */}
                  <section className="sub-card sub-export-card" aria-label="字幕导出与视频压制">
                    <div className="sub-card-head">
                      <h2>导出与硬字幕压制</h2>
                      <span className="sub-card-sub">原视频保持不变，另存新成片</span>
                    </div>

                    <div className="sub-ext-pills">
                      <button
                        type="button"
                        className="sub-ext-btn"
                        disabled={cues.length === 0}
                        onClick={() => handleExportSidecar("srt")}
                      >
                        <Icon icon={Download04Icon} size={13} />
                        <span>导出 .SRT</span>
                      </button>
                      <button
                        type="button"
                        className="sub-ext-btn"
                        disabled={cues.length === 0}
                        onClick={() => handleExportSidecar("ass")}
                      >
                        <Icon icon={Download04Icon} size={13} />
                        <span>导出样式 .ASS</span>
                      </button>
                      <button
                        type="button"
                        className="sub-ext-btn"
                        disabled={cues.length === 0}
                        onClick={() => handleExportSidecar("vtt")}
                      >
                        <Icon icon={Download04Icon} size={13} />
                        <span>导出 .VTT</span>
                      </button>
                      <button
                        type="button"
                        className="sub-ext-btn"
                        disabled={cues.length === 0}
                        onClick={() => handleExportSidecar("txt")}
                      >
                        <span>纯文本 .TXT</span>
                      </button>
                      <button
                        type="button"
                        className="sub-ext-btn"
                        disabled={cues.length === 0}
                        onClick={handleCopyFullText}
                      >
                        <Icon icon={Copy01Icon} size={13} />
                        <span>复制双语全文</span>
                      </button>
                    </div>

                    <div className="sub-burn-divider" />

                    {/* 压制进行中实时步骤条 */}
                    {burning && (
                      <div className="sub-burn-progress">
                        <div className="sub-burn-prog-top">
                          <b>正在压制双语硬字幕成片…</b>
                          <span className="pct">{Math.round(burnPct)}%</span>
                        </div>
                        <ProgressBar p={burnPct / 100} tick={260} label="压制硬字幕进度" />
                        <div className="sub-burn-steps">
                          <span data-state={burnPct < 28 ? "active" : "done"}>准备校对时间轴</span>
                          <span>→</span>
                          <span data-state={burnPct < 28 ? "todo" : burnPct < 62 ? "active" : "done"}>
                            生成双语排版轨
                          </span>
                          <span>→</span>
                          <span data-state={burnPct >= 62 ? "active" : "todo"}>
                            FFmpeg 硬件压制新视频
                          </span>
                          {activeSubtitleTask && (
                            <button
                              type="button"
                              className="sub-link-btn"
                              style={{ marginLeft: "auto" }}
                              onClick={cancelCurrentTask}
                            >
                              取消压制
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {/* 压制完成就地打开卡片 */}
                    {!burning && curBurned && (
                      <div className="sub-burn-done">
                        <div className="sub-burn-done-head">
                          <Icon icon={CheckmarkCircle02Icon} size={16} />
                          <span>硬字幕新视频已压制完成</span>
                        </div>
                        <div className="sub-burn-done-path" title={curBurned.path}>
                          {curBurned.path}
                        </div>
                        <div className="sub-burn-done-acts">
                          <Button
                            size="sm"
                            variant="primary"
                            className="cp-pill"
                            icon={<Icon icon={Copy01Icon} size={13.5} />}
                            onClick={() =>
                              void copyFilesToClipboardWithToast(
                                [curBurned.path],
                                "成片视频已复制到剪贴板",
                                "可直接 ⌘V 粘贴进剪映、Final Cut Pro 或微信",
                              )
                            }
                          >
                            复制成片文件 (直粘剪映/微信)
                          </Button>
                          {curBurned.burnedId != null && (
                            <Button
                              size="sm"
                              variant="secondary"
                              className="cp-pill"
                              onClick={() => go("library", { asset: String(curBurned.burnedId) })}
                            >
                              在素材库查看成片
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            className="cp-pill"
                            icon={<Icon icon={Folder01Icon} size={14} />}
                            onClick={() =>
                              reveal(curBurned.path).catch((e) => notify("无法定位文件", errText(e)))
                            }
                          >
                            在访达中显示
                          </Button>
                        </div>
                      </div>
                    )}

                    {isVideo(activeAsset) ? (
                      <div className="sub-burn-cta-row" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                          <Button
                            size="sm"
                            variant="primary"
                            className="cp-pill"
                            style={{ flex: "1 1 180px" }}
                            loading={embedding === "inplace"}
                            disabled={cues.length === 0 || !activeAsset.exists || extracting || translating || burning || embedding !== null}
                            title="视频流与音频流完全 -c copy 无损拷贝，1-2 秒把「中英双语 / 简体中文 / English」三条软轨写入原 MP4/MKV"
                            onClick={() => void handleEmbedSoftMp4(true)}
                          >
                            {embedding === "inplace" ? "正在无损写入软字幕…" : "⚡ 无损写入原 MP4（多轨软字幕）"}
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            className="cp-pill"
                            loading={embedding === "copy"}
                            disabled={cues.length === 0 || !activeAsset.exists || extracting || translating || burning || embedding !== null}
                            title="保留原文件不动，1-2 秒无损另存一份自带多语软字幕的一体视频"
                            onClick={() => void handleEmbedSoftMp4(false)}
                          >
                            {embedding === "copy" ? "封装中…" : "另存一体 MP4"}
                          </Button>
                        </div>
                        <Button
                          size="md"
                          variant="secondary"
                          className="cp-pill sub-burn-btn"
                          loading={burning}
                          disabled={cues.length === 0 || !activeAsset.exists || extracting || translating || embedding !== null}
                          onClick={handleHardBurn}
                        >
                          {burning ? "正在压制硬字幕新视频…" : "🎬 压制双语硬字幕成片（发抖音/微信用）"}
                        </Button>
                      </div>
                    ) : (
                      <span className="sub-card-sub">
                        当前为音频素材，可直接通过上方按钮导出双语 .SRT / .ASS / .TXT 字幕稿。
                      </span>
                    )}
                  </section>
                </div>

                {/* -------- 右栏：字幕获取与 AI 双语补全 + 精修工具条 + 逐句双语时间轴 -------- */}
                <div className="sub-right-col">
                  {/* 卡片 1：字幕获取与 AI 双语补全栏 */}
                  <section className="sub-card sub-acq-card" aria-label="字幕获取与 AI 翻译">
                    <div className="sub-acq-top">
                      <div className="sub-acq-controls">
                        <SegmentedControl
                          size="sm"
                          aria-label="字幕来源方式"
                          value={subMode}
                          disabled={extracting || translating || burning}
                          onChange={(v) => setSourceChoice(v as SubMode)}
                          options={[
                            {
                              value: "platform",
                              label: hasPlatformTracks
                                ? `网站自带字幕 (${tracks.length})`
                                : "网站自带字幕",
                              disabled: !hasPlatformTracks,
                            },
                            {
                              value: "whisper",
                              label: "本机 Metal 语音转写",
                              disabled: !hasAudio,
                            },
                          ]}
                        />

                        {langOptions.length > 0 && (
                          <div className="sub-acq-lang">
                            <Select
                              size="sm"
                              aria-label="识别或字幕语言"
                              value={curLang}
                              disabled={extracting || translating || burning}
                              onChange={(v) =>
                                setTrackLang((prev) => ({ ...prev, [subMode]: v }))
                              }
                              options={langOptions}
                            />
                          </div>
                        )}
                      </div>

                      <div className="sub-acq-actions">
                        <Button
                          size="sm"
                          variant="secondary"
                          className="cp-pill"
                          loading={extracting}
                          disabled={
                            translating ||
                            burning ||
                            !activeAsset.exists ||
                            (subMode === "whisper" && !whisperReady)
                          }
                          icon={<Icon icon={cues.length > 0 ? RepeatIcon : ClosedCaptionIcon} size={14} />}
                          onClick={() => handleExtractSubtitles(false)}
                        >
                          {extracting
                            ? "正在提取…"
                            : cues.length > 0
                              ? "重新提取"
                              : "开始识别"}
                        </Button>

                        <button
                          type="button"
                          className="sub-ai-bilingual-btn"
                          disabled={
                            translating ||
                            extracting ||
                            burning ||
                            !activeAsset.exists ||
                            (cues.length === 0 && subMode === "whisper" && !whisperReady)
                          }
                          onClick={handleAiBilingualTranslate}
                        >
                          <Icon icon={SparklesIcon} size={14} />
                          <span>
                            {translating
                              ? "正在翻译双语…"
                              : hasBilingualCues && bilingualCount === cues.length && cues.length > 0
                                ? "✦ 重新润色双语"
                                : "✦ AI 一键双语翻译"}
                          </span>
                        </button>
                      </div>
                    </div>

                    {subInfoLoading && cues.length === 0 && (
                      <span className="sub-card-sub">
                        <ShimmerText className="cp-wait">正在检查可用字幕轨道…</ShimmerText>
                      </span>
                    )}

                    {/* Whisper 未就绪时的友好一键安装卡 */}
                    {subMode === "whisper" && !whisperReady && (
                      <WhisperInlineCard />
                    )}
                  </section>

                  {/* 卡片 2 & 3：人性化精修工具条 + 逐句双语内联精修时间轴 */}
                  <section className="sub-card sub-proof-card" aria-label="双语时间轴精修">
                    {cues.length > 0 ? (
                      <>
                        <div className="sub-proof-toolbar">
                          <div className="sub-proof-row1">
                            <div className="sub-search-box">
                              <Icon icon={Search01Icon} size={13} />
                              <input
                                type="text"
                                className="sub-search-input"
                                value={searchQ}
                                onChange={(e) => setSearchQ(e.target.value)}
                                placeholder="搜索台词或专有名词…"
                              />
                              {searchQ.trim() && (
                                <span className="sub-search-meta">
                                  <span>
                                    {filteredCues.length}/{cues.length}
                                  </span>
                                  <button
                                    type="button"
                                    className="sub-search-clear"
                                    aria-label="清空搜索"
                                    onClick={() => setSearchQ("")}
                                  >
                                    <Icon icon={Cancel01Icon} size={10} />
                                  </button>
                                </span>
                              )}
                            </div>

                            <button
                              type="button"
                              className="sub-micro-btn"
                              data-active={showReplace || undefined}
                              onClick={() => setShowReplace((v) => !v)}
                            >
                              <span>批量替换</span>
                            </button>

                            <div className="sub-offset-group" role="group" aria-label="全局时间轴偏移">
                              <button
                                type="button"
                                className="sub-micro-btn"
                                title="整体提前 0.2 秒"
                                onClick={() => shiftAllTimestamps(-0.2)}
                              >
                                -0.2s
                              </button>
                              <button
                                type="button"
                                className="sub-micro-btn"
                                title="整体延后 0.2 秒"
                                onClick={() => shiftAllTimestamps(0.2)}
                              >
                                +0.2s
                              </button>
                              {Math.abs(offsetS) > 0.04 && (
                                <span className="sub-offset-tag">
                                  {offsetS > 0 ? `+${offsetS.toFixed(1)}s` : `${offsetS.toFixed(1)}s`}
                                </span>
                              )}
                            </div>

                            <button type="button" className="sub-micro-btn" onClick={addCueLine}>
                              <Icon icon={PlusSignIcon} size={13} />
                              <span>新增字幕行</span>
                            </button>
                          </div>

                          {/* 折叠式批量替换条（专有名词/人名一键修正） */}
                          <Collapse open={showReplace}>
                            <div className="sub-replace-drawer">
                              <div className="sub-replace-bar">
                                <input
                                  type="text"
                                  className="sub-replace-input"
                                  value={findWord}
                                  onChange={(e) => setFindWord(e.target.value)}
                                  placeholder="查找词（如误识别专有名词）"
                                />
                                <span className="sub-replace-arrow">→</span>
                                <input
                                  type="text"
                                  className="sub-replace-input"
                                  value={replaceWord}
                                  onChange={(e) => setReplaceWord(e.target.value)}
                                  placeholder="替换为"
                                />
                                <SegmentedControl
                                  size="sm"
                                  aria-label="替换范围"
                                  value={replaceScope}
                                  onChange={(v) => setReplaceScope(v as ReplaceScope)}
                                  options={[
                                    { value: "both", label: "双语" },
                                    { value: "primary", label: "主字" },
                                    { value: "secondary", label: "原文" },
                                  ]}
                                />
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  className="cp-pill"
                                  disabled={!findWord.trim() || replaceMatchCount === 0}
                                  onClick={handleReplaceAll}
                                >
                                  {findWord.trim()
                                    ? `全部替换 (${replaceMatchCount})`
                                    : "全部替换"}
                                </Button>
                              </div>
                            </div>
                          </Collapse>

                          <div className="sub-proof-status">
                            <span>
                              共 {cues.length} 句 · 双语对照 {bilingualCount}/{cues.length} 句
                            </span>
                            <div className="sub-autosave">
                              {isDirty ? (
                                <>
                                  <span className="sub-autosave-ind">
                                    <i aria-hidden="true" />
                                    <span>修改已自动暂存</span>
                                  </span>
                                  <button
                                    type="button"
                                    className="sub-link-btn"
                                    onClick={restoreInitialCues}
                                  >
                                    还原初始字幕
                                  </button>
                                </>
                              ) : (
                                <span>点击任意句子即点即改，左侧画面实时同步</span>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* 逐句双语内联精修时间轴 */}
                        <div className="sub-cue-scroll" role="list" aria-label="双语字幕时间轴列表">
                          {filteredCues.length === 0 ? (
                            <div className="sub-empty-state" style={{ padding: "32px 16px" }}>
                              <p>没有找到包含「{searchQ}」的台词，换个关键词试试。</p>
                              <Button
                                size="sm"
                                variant="secondary"
                                className="cp-pill"
                                onClick={() => setSearchQ("")}
                              >
                                显示全部 {cues.length} 句
                              </Button>
                            </div>
                          ) : (
                            filteredCues.map(({ cue, idx }) => {
                              const isHere = playingCue?.id === cue.id;
                              const isSel = selectedCueId === cue.id;
                              const segDur = Math.max(0.1, cue.end - cue.start);
                              const isLongCue =
                                cue.primary.trim().length > 24 || cue.secondary.trim().length > 78;
                              return (
                                <div
                                  key={cue.id}
                                  role="listitem"
                                  className="sub-cue-row"
                                  data-playing={isHere || undefined}
                                  data-selected={isSel || undefined}
                                  onClick={() => setSelectedCueId(cue.id)}
                                >
                                  <div className="sub-cue-head">
                                    <div className="sub-cue-head-left">
                                      <button
                                        type="button"
                                        className="sub-cue-tc"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setSelectedCueId(cue.id);
                                          seekTo(cue.start + 0.05);
                                        }}
                                        title="点击跳播到此句起点"
                                      >
                                        <span>▶</span>
                                        <span>
                                          {tc(cue.start)} – {tc(cue.end)}
                                        </span>
                                      </button>
                                      <span className="sub-cue-dur">{segDur.toFixed(1)}s</span>
                                      {isLongCue && (
                                        <button
                                          type="button"
                                          className="sub-cue-split-pill"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            splitLongCue(idx);
                                          }}
                                          title="单行字数偏长，点击在自然标点处智能拆成两句并自动插值时间码"
                                        >
                                          ⚡ 偏长 · 拆成两句
                                        </button>
                                      )}
                                    </div>

                                    <div className="sub-cue-acts">
                                      {idx < cues.length - 1 && (
                                        <button
                                          type="button"
                                          className="sub-cue-act"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            mergeWithNextCue(idx);
                                          }}
                                          title="将下一句合并到本句"
                                        >
                                          <Icon icon={GitMergeIcon} size={11} /> 与下一句合并
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        className="sub-cue-act"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          const kw = (cue.primary || cue.secondary).trim().slice(0, 8);
                                          go("quotes", {
                                            asset: String(activeAsset.id),
                                            ...(kw ? { q: kw } : {}),
                                          });
                                        }}
                                        title="跳到台词快切裁出前后片段"
                                      >
                                        去快切 ±3s
                                      </button>
                                      <button
                                        type="button"
                                        className="sub-cue-act"
                                        data-danger="true"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          deleteCueRow(cue.id);
                                        }}
                                        title="删除此句字幕"
                                      >
                                        <Icon icon={Delete02Icon} size={11} /> 删除此句
                                      </button>
                                    </div>
                                  </div>

                                  <CueLineInput
                                    value={cue.primary}
                                    placeholder="输入译文或主字幕…"
                                    ariaLabel={`第 ${idx + 1} 句主字幕`}
                                    onChange={(val) => updateCueField(cue.id, "primary", val)}
                                    onFocus={() => {
                                      setSelectedCueId(cue.id);
                                      if (!playing) seekTo(cue.start + 0.05);
                                    }}
                                  />

                                  <CueLineInput
                                    secondary
                                    value={cue.secondary}
                                    placeholder="补充英文或原文副字幕（可点上方「✦ AI 一键双语翻译」自动补全）"
                                    ariaLabel={`第 ${idx + 1} 句副字幕`}
                                    onChange={(val) => updateCueField(cue.id, "secondary", val)}
                                    onFocus={() => {
                                      setSelectedCueId(cue.id);
                                      if (!playing) seekTo(cue.start + 0.05);
                                    }}
                                  />
                                </div>
                              );
                            })
                          )}
                        </div>
                      </>
                    ) : (
                      /* 无字幕轨时的平静空状态 */
                      <div className="sub-empty-state">
                        <EngineOrb
                          size={36}
                          state={extracting || whisper.state === "installing" ? "ai" : "idle"}
                        />
                        <h3>
                          {extracting
                            ? "正在本机提取并识别语音时间轴…"
                            : "这个视频还没有字幕轨"}
                        </h3>
                        <p>
                          这个视频还没有字幕轨，可在上方一键用本机 Metal 引擎识别语音（无需联网上传）
                        </p>
                        {extracting ? (
                          <div className="sub-empty-prog">
                            <ProgressBar
                              p={(activeSubtitleTask?.pct ?? 15) / 100}
                              tick={260}
                              label="语音识别进度"
                            />
                            <span>{Math.round(activeSubtitleTask?.pct ?? 15)}%</span>
                          </div>
                        ) : (
                          <div style={{ marginTop: 6 }}>
                            <Button
                              size="sm"
                              variant="primary"
                              className="cp-pill"
                              disabled={!activeAsset.exists || whisper.state === "installing"}
                              onClick={() => handleExtractSubtitles(true)}
                            >
                              立即本机识别字幕
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                </div>
              </div>
            </>
          ) : (
            /* ================ 模式 2：批量转写队列 (tab === "batch") ================ */
            <div className="sub-batch-wrap">
              {/* 批量参数配置条 */}
              <section className="sub-card sub-batch-cfg" aria-label="批量转写设置">
                <div className="sub-card-head">
                  <h2>批量转写与 AI 双语生成</h2>
                  <span className="sub-card-sub">
                    按顺序逐条在本机处理，不占满显存；随时可暂停或跳入单片精修
                  </span>
                </div>

                <div className="sub-batch-cfg-grid">
                  <Select
                    size="sm"
                    label="字幕来源策略"
                    value={batchStrategy}
                    disabled={batchRunning}
                    onChange={(v) => setBatchStrategy(v as BatchSourceStrategy)}
                    options={[
                      {
                        value: "auto",
                        label: "优先下载网站字幕，没有时自动本机识别",
                      },
                      {
                        value: "whisper",
                        label: "全部强制使用本机 Metal 识别",
                      },
                    ]}
                  />

                  <Switch
                    size="sm"
                    label="同时用 AI 翻译为双语对照"
                    description="生成上中下英双语时间轴"
                    checked={batchBilingual}
                    disabled={batchRunning}
                    onChange={(e) => setBatchBilingual(e.target.checked)}
                  />

                  <Switch
                    size="sm"
                    label="完成后自动导出同名 .SRT 字幕文件"
                    description="与原视频保存在同一文件夹"
                    checked={batchExportSrt}
                    disabled={batchRunning}
                    onChange={(e) => setBatchExportSrt(e.target.checked)}
                  />

                  <div className="sub-batch-cta-box">
                    {batchRunning ? (
                      <Button
                        size="md"
                        variant="secondary"
                        className="cp-pill"
                        icon={<Icon icon={StopIcon} size={14} />}
                        onClick={stopBatchQueue}
                      >
                        停止队列
                      </Button>
                    ) : (
                      <Button
                        size="md"
                        variant="primary"
                        className="cp-pill"
                        disabled={batchSelected.size === 0}
                        onClick={startBatchQueue}
                      >
                        {`开始批量生成 (${batchSelected.size} 个视频)`}
                      </Button>
                    )}
                  </div>
                </div>
              </section>

              {/* 批量素材列表 */}
              <section className="sub-card sub-batch-list-card" aria-label="批量转写素材队列">
                <div className="sub-batch-bar">
                  <div className="sub-batch-bar-left">
                    <SegmentedControl
                      size="sm"
                      aria-label="筛选队列素材"
                      value={batchFilter}
                      onChange={(v) => setBatchFilter(v as BatchFilter)}
                      options={[
                        {
                          value: "missing",
                          label: `仅看未生成字幕 (${untriagedItems.length})`,
                        },
                        {
                          value: "all",
                          label: `全部音视频 (${mediaItems.length})`,
                        },
                      ]}
                    />
                    <button
                      type="button"
                      className="sub-micro-btn"
                      disabled={batchRunning || untriagedItems.length === 0}
                      onClick={selectAllMissing}
                    >
                      全选未生成
                    </button>
                    {batchSelected.size > 0 && (
                      <button
                        type="button"
                        className="sub-micro-btn"
                        disabled={batchRunning}
                        onClick={clearBatchSelection}
                      >
                        清空已选
                      </button>
                    )}
                  </div>

                  <div className="sub-batch-bar-right">
                    <span className="sub-batch-count">
                      已勾选 {batchSelected.size} / {mediaItems.length} 个音视频
                    </span>
                  </div>
                </div>

                {visibleBatchItems.length === 0 ? (
                  <div className="sub-empty-state">
                    <Icon icon={CheckmarkCircle02Icon} size={28} />
                    <h3>所有音视频都已经准备好字幕</h3>
                    <p>可切换到「全部音视频」重新提取或批量补全双语对照。</p>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="cp-pill"
                      onClick={() => setBatchFilter("all")}
                    >
                      查看全部音视频
                    </Button>
                  </div>
                ) : (
                  <div className="sub-batch-rows">
                    {visibleBatchItems.map((item) => {
                      const checked = batchSelected.has(item.id);
                      const qSt = batchStates[item.id] ?? "idle";
                      const rowTask = Object.values(tasks)
                        .filter((tk) => tk.assetId === item.id && tk.kind === "subtitle" && tk.st === "run")
                        .sort((a, b) => b.id - a.id)[0];
                      const pct = qSt === "run" ? Math.round(rowTask?.pct ?? 18) : 0;
                      const badge = assetSubBadgeMap[item.id] ?? "empty";
                      const thumbUrl = fileSrc(item.thumb);

                      return (
                        <div
                          key={item.id}
                          className="sub-batch-row"
                          data-selected={checked || undefined}
                        >
                          <Checkbox
                            checked={checked}
                            disabled={batchRunning || !item.exists}
                            aria-label={`选择 ${item.title}`}
                            onChange={(e) => toggleBatchItem(item.id, e.target.checked)}
                          />

                          <div className="sub-batch-thumb">
                            {thumbUrl ? (
                              <img src={thumbUrl} alt="" loading="lazy" draggable={false} />
                            ) : (
                              <Icon icon={MusicNote01Icon} size={18} />
                            )}
                            {item.dur && <span className="sub-media-dur">{item.dur}</span>}
                          </div>

                          <div className="sub-batch-main">
                            <span className="sub-batch-title" title={item.title}>
                              {item.title}
                            </span>
                            <span className="sub-batch-sub">
                              <span>{tAny(item.src || "本地")}</span>
                              <span>·</span>
                              <span>{item.fmt}</span>
                              {item.size && (
                                <>
                                  <span>·</span>
                                  <span>{item.size}</span>
                                </>
                              )}
                              {!item.exists && (
                                <>
                                  <span>·</span>
                                  <span style={{ color: "var(--err)" }}>文件已不在原处</span>
                                </>
                              )}
                            </span>
                          </div>

                          {qSt === "run" && (
                            <div className="sub-batch-prog-wrap">
                              <ProgressBar p={pct / 100} tick={260} label={`${item.title} 识别进度`} />
                            </div>
                          )}

                          <div className="sub-batch-trail">
                            {qSt === "queued" && <span className="sub-qpill">排队中</span>}
                            {qSt === "run" && (
                              <span className="sub-qpill" data-st="run">
                                识别中 {pct}%
                              </span>
                            )}
                            {qSt === "done" && (
                              <>
                                <span className="sub-qpill" data-st="done">
                                  ✓ 已完成
                                </span>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  className="cp-pill"
                                  onClick={() => {
                                    selectAsset(item.id);
                                    setTab("editor");
                                  }}
                                >
                                  去精修压制 →
                                </Button>
                              </>
                            )}
                            {qSt === "err" && (
                              <span
                                className="sub-qpill"
                                data-st="err"
                                title={batchErrors[item.id] ?? "转写失败"}
                              >
                                失败 · {batchErrors[item.id]?.slice(0, 18) || "请重试"}
                              </span>
                            )}
                            {qSt === "idle" && (
                              <>
                                <span className="sub-qpill">
                                  <i className="sub-sdot" data-tone={badge} aria-hidden="true" />
                                  <span>
                                    {badge === "bilingual"
                                      ? "已备双语"
                                      : badge === "mono"
                                        ? "已有字幕"
                                        : "待生成"}
                                  </span>
                                </span>
                                {badge !== "empty" && (
                                  <button
                                    type="button"
                                    className="sub-micro-btn"
                                    onClick={() => {
                                      selectAsset(item.id);
                                      setTab("editor");
                                    }}
                                  >
                                    去精修压制 →
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

/* ================ 本机 Metal Whisper 识别模型一键下载内联卡 ================ */

function WhisperInlineCard() {
  const { state, model, task } = useWhisper();
  const info = modelInfo(model);

  if (state === "installing") {
    const pct = Math.round(task?.pct ?? 0);
    return (
      <div className="sub-whisper-card">
        <div className="sub-whisper-copy">
          <b>正在下载本机 Metal 识别模型（{formatWhisperModelName(model)}）</b>
          <span>{task?.note || "正在连接镜像准备量化模型…"}</span>
        </div>
        <div style={{ width: 200, display: "flex", alignItems: "center", gap: 8 }}>
          <ProgressBar
            p={pct / 100}
            indeterminate={!task || task.pct <= 0}
            tick={600}
            label="安装语音识别模型"
          />
          <span className="num" style={{ fontSize: 12, color: "var(--ink-2)" }}>
            {pct}%
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="sub-whisper-card">
      <div className="sub-whisper-copy">
        <b>下载本机 Metal 识别模型（{formatWhisperModelName(model)}）</b>
        <span>
          首次使用需下载 {info.full} 量化权重，此后所有视频均可在本机离线识别字幕，无需上传音画。
        </span>
      </div>
      <div className="sub-whisper-acts">
        <Button size="sm" variant="primary" className="cp-pill" onClick={installWhisper}>
          下载本机 Metal 识别模型
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="cp-pill"
          icon={<Icon icon={Settings02Icon} size={14} />}
          onClick={() => openDialog("settings", "ai")}
        >
          切换模型
        </Button>
      </div>
    </div>
  );
}
