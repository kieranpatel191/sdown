// 影视后期工业级交付引擎：
// 1. Final Cut Pro / DaVinci Resolve / Premiere 通用 FCPXML 1.9 粗剪时间线生成器
// 2. Criterion / A24 电影级 1600px HiDPI 双语台词分享海报渲染器（支持暖白纸感与暗房胶片双主题）
// 3. 2000px HiDPI 导演分镜联系表（Director's Contact Sheet）海报渲染器
// 4. 原生文件剪贴板直拷（直粘剪映 / Final Cut Pro / 微信）与导出保存桥接

import { errText, invoke, native, reveal } from "./bridge";
import { notify } from "./notify";

export type FcpxmlClipInput = {
  assetTitle: string;
  filePath: string;
  assetDurS: number;
  startS: number;
  endS: number;
  width?: number | null;
  height?: number | null;
  label?: string;
};

export type QuoteShareCardOpts = {
  title: string;
  uploader?: string;
  src?: string;
  timecode: string;
  primaryQuote: string;
  secondaryQuote?: string;
  frameSrc?: string | null;
  theme?: "paper" | "cinema";
};

export type ContactSheetOpts = {
  title: string;
  resolution: string;
  duration: string;
  model?: string;
  swatches: string[];
  frames: { src: string; tc: string; note?: string }[];
  summary?: string;
};

/* ================ 1. FCPXML 1.9 标准时间线生成与导出 ================ */

function escapeXml(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeFileStem(name: string, fallback: string): string {
  const cleaned = String(name ?? "")
    .replace(/[\\/:*?"<>|\r\n\t]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
  return cleaned || fallback;
}

/** 将秒对齐至 30fps 有理数帧时间（100/3000s 基准，兼容 FCP / DaVinci Resolve / Premiere） */
function secToFcpxTicks(sec: number): number {
  const safe = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  return Math.round(safe * 30) * 100;
}

function fmtFcpxTime(ticks: number): string {
  return `${Math.max(0, Math.round(ticks))}/3000s`;
}

/** 将本地磁盘路径安全编码为标准 file:// URI */
function toFileUri(filePath: string): string {
  const trimmed = String(filePath ?? "").trim();
  if (!trimmed) return "file:///unknown.mp4";
  if (/^(file|https?):\/\//i.test(trimmed)) {
    try {
      return encodeURI(decodeURI(trimmed)).replace(/#/g, "%23").replace(/\?/g, "%3F");
    } catch {
      return encodeURI(trimmed).replace(/#/g, "%23").replace(/\?/g, "%3F");
    }
  }
  const slashPath = trimmed.replace(/\\/g, "/");
  const rooted = /^[A-Za-z]:\//.test(slashPath)
    ? `/${slashPath}`
    : slashPath.startsWith("/")
      ? slashPath
      : `/${slashPath}`;
  return `file://${encodeURI(rooted).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}

function deterministicUid(seed: string): string {
  let h1 = 0xdeadbeef ^ seed.length;
  let h2 = 0x41c6ce57 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0").toUpperCase();
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0").toUpperCase();
  return `CAPTAE-${hex1.slice(0, 8)}-${hex2.slice(0, 4)}-4${hex2.slice(5, 8)}-A${hex1.slice(1, 4)}-${hex1}${hex2.slice(0, 4)}`;
}

/** 生成兼容 Apple Final Cut Pro / DaVinci Resolve / Premiere Pro 的 FCPXML 1.9 工程文件 */
export function buildFcpxml19(projectName: string, clips: FcpxmlClipInput[]): string {
  const safeProject = projectName.trim() || "Captae 粗剪时间线";
  const firstSized = clips.find((c) => (c.width ?? 0) > 0 && (c.height ?? 0) > 0);
  const seqW = firstSized?.width && firstSized.width > 0 ? Math.round(firstSized.width) : 1920;
  const seqH = firstSized?.height && firstSized.height > 0 ? Math.round(firstSized.height) : 1080;
  const fmtName =
    seqW === 3840 && seqH === 2160
      ? "FFVideoFormat3840x2160p30"
      : seqW === 1280 && seqH === 720
        ? "FFVideoFormat720p30"
        : `FFVideoFormat${seqH}p30`;

  type DedupAsset = {
    refId: string;
    title: string;
    filePath: string;
    uri: string;
    uid: string;
    maxTicks: number;
  };

  const assetByPath = new Map<string, DedupAsset>();
  let nextResNum = 2;

  for (const c of clips) {
    const key = c.filePath || c.assetTitle;
    const endNeed = Math.max(c.assetDurS || 0, c.endS || 0, 1);
    const needTicks = Math.max(100, secToFcpxTicks(endNeed));
    const existing = assetByPath.get(key);
    if (existing) {
      existing.maxTicks = Math.max(existing.maxTicks, needTicks);
    } else {
      const refId = `r${nextResNum++}`;
      assetByPath.set(key, {
        refId,
        title: c.assetTitle || "媒体素材",
        filePath: c.filePath,
        uri: toFileUri(c.filePath),
        uid: deterministicUid(key),
        maxTicks: needTicks,
      });
    }
  }

  let runningOffsetTicks = 0;
  const spineLines: string[] = [];

  for (const c of clips) {
    const key = c.filePath || c.assetTitle;
    const assetEntry = assetByPath.get(key);
    if (!assetEntry) continue;

    const startTicks = secToFcpxTicks(Math.max(0, c.startS));
    const rawEndTicks = secToFcpxTicks(Math.max(c.startS + 0.04, c.endS));
    const durTicks = Math.max(100, rawEndTicks - startTicks);
    if (startTicks + durTicks > assetEntry.maxTicks) {
      assetEntry.maxTicks = startTicks + durTicks;
    }

    const clipLabel = (c.label || c.assetTitle || "片段").replace(/\r?\n/g, " ").trim();
    spineLines.push(
      `            <asset-clip name="${escapeXml(clipLabel)}" ref="${assetEntry.refId}" offset="${fmtFcpxTime(runningOffsetTicks)}" start="${fmtFcpxTime(startTicks)}" duration="${fmtFcpxTime(durTicks)}" format="r1" tcFormat="NDF"/>`,
    );
    runningOffsetTicks += durTicks;
  }

  const resourceAssetLines = [...assetByPath.values()].map(
    (a) =>
      `    <asset id="${a.refId}" name="${escapeXml(a.title)}" uid="${a.uid}" start="0/3000s" duration="${fmtFcpxTime(a.maxTicks)}" hasVideo="1" hasAudio="1" format="r1" audioSources="1" audioChannels="2" audioRate="48000">\n      <media-rep kind="original-media" src="${escapeXml(a.uri)}"/>\n    </asset>`,
  );

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE fcpxml>`,
    `<fcpxml version="1.9">`,
    `  <resources>`,
    `    <format id="r1" name="${escapeXml(fmtName)}" frameDuration="100/3000s" width="${seqW}" height="${seqH}" colorSpace="1-1-1 (Rec. 709)"/>`,
    ...resourceAssetLines,
    `  </resources>`,
    `  <library>`,
    `    <event name="Captae 智剪粗剪">`,
    `      <project name="${escapeXml(safeProject)}">`,
    `        <sequence format="r1" duration="${fmtFcpxTime(runningOffsetTicks)}" tcStart="0/3000s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    `          <spine>`,
    ...spineLines,
    `          </spine>`,
    `        </sequence>`,
    `      </project>`,
    `    </event>`,
    `  </library>`,
    `</fcpxml>`,
    ``,
  ].join("\n");
}

function triggerBrowserBlobDownload(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1800);
}

/** 导出 .fcpxml 时间线并自动写入系统文件剪贴板 */
export async function exportFcpxmlFile(
  projectName: string,
  clips: FcpxmlClipInput[],
): Promise<string | null> {
  if (!clips.length) {
    notify("暂无可导出的时间线片段");
    return null;
  }
  const safeName = sanitizeFileStem(projectName, "Captae_粗剪时间线");
  const filename = safeName.toLowerCase().endsWith(".fcpxml") ? safeName : `${safeName}.fcpxml`;
  const xml = buildFcpxml19(projectName, clips);

  try {
    const res = await invoke<{ path: string }>("save_export_file", {
      filename,
      text: xml,
      copyToClipboard: true,
    });
    if (res?.path) {
      notify(
        "已导出 FCP / 达芬奇粗剪时间线 (.fcpxml)",
        "文件已保存并复制到剪贴板，双击即可在剪辑软件打开整条时间线",
        {
          label: "在访达中显示",
          run: () => {
            void reveal(res.path).catch(() => undefined);
          },
        },
      );
      return res.path;
    }
  } catch (e) {
    if (native) {
      notify("导出 FCPXML 时间线失败", errText(e));
      return null;
    }
  }

  // 非原生浏览器环境兜底下载
  triggerBrowserBlobDownload(filename, new Blob([xml], { type: "application/xml;charset=utf-8" }));
  notify(
    "已导出 FCP / 达芬奇粗剪时间线 (.fcpxml)",
    "文件已保存并复制到剪贴板，双击即可在剪辑软件打开整条时间线",
  );
  return filename;
}

/* ================ 2. HiDPI Canvas 排版与安全图像加载底层 ================ */

const CJK_NO_START = new Set([
  "，",
  "。",
  "！",
  "？",
  "；",
  "：",
  "、",
  "”",
  "’",
  "）",
  "】",
  "》",
  "〉",
  "」",
  "』",
  ",",
  ".",
  "!",
  "?",
  ";",
  ":",
  ")",
  "]",
]);

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

/** 支持中英混排与中文避头点（Kinsoku）的 Canvas 多行折行器 */
function wrapEditorialText(
  ctx: CanvasRenderingContext2D,
  rawText: string,
  maxWidth: number,
  maxLines = 6,
): string[] {
  const cleaned = String(rawText ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned) return [];

  const paragraphs = cleaned.split("\n").map((p) => p.trim()).filter(Boolean);
  const lines: string[] = [];

  // 将一段话切分为「英文单词+尾随空格」或「单个中日韩字符」的排版原子
  const tokenize = (para: string): string[] => {
    const out: string[] = [];
    const re = /[A-Za-z0-9_'"“”‘’—–-]+(?:[.,!?;:)]+)?\s*|[\s\S]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(para)) !== null) {
      out.push(m[0]);
    }
    return out;
  };

  for (const para of paragraphs) {
    const tokens = tokenize(para);
    let cur = "";
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const cand = cur + tok;
      if (cur && ctx.measureText(cand.trimEnd()).width > maxWidth) {
        // 若下一个 token 是避头标点，顺延附着在本行末尾
        if (CJK_NO_START.has(tok.trim()) && cur.length > 1) {
          lines.push((cur + tok).trimEnd());
          cur = "";
          continue;
        }
        lines.push(cur.trimEnd());
        cur = tok.trimStart();
      } else {
        cur = cand;
      }
    }
    if (cur.trim()) {
      lines.push(cur.trimEnd());
    }
  }

  if (lines.length <= maxLines) return lines;
  const clipped = lines.slice(0, maxLines);
  let last = clipped[maxLines - 1];
  while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
    last = last.slice(0, -1).trimEnd();
  }
  clipped[maxLines - 1] = `${last}…`;
  return clipped;
}

function isUntaintedImage(img: HTMLImageElement): boolean {
  try {
    const probe = document.createElement("canvas");
    probe.width = 2;
    probe.height = 2;
    const pctx = probe.getContext("2d");
    if (!pctx) return false;
    pctx.drawImage(img, 0, 0, 2, 2);
    probe.toDataURL("image/png");
    return true;
  } catch {
    return false;
  }
}

function tryLoadImage(src: string, useAnonymousCors: boolean, timeoutMs = 3500): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const done = (res: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(res);
    };
    const timer = window.setTimeout(() => done(null), timeoutMs);
    if (useAnonymousCors) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => {
      if (img.naturalWidth > 0 && isUntaintedImage(img)) {
        done(img);
      } else {
        done(null);
      }
    };
    img.onerror = () => done(null);
    img.src = src;
  });
}

/** 安全加载可用于 Canvas 导出的图片（若 CORS 受限或缺失则平滑回退，绝不抛 SecurityError） */
async function loadSafeCanvasImage(src?: string | null): Promise<HTMLImageElement | null> {
  const url = String(src ?? "").trim();
  if (!url) return null;
  if (url.startsWith("data:") || url.startsWith("blob:")) {
    return tryLoadImage(url, false, 2500);
  }
  const withCors = await tryLoadImage(url, true, 3200);
  if (withCors) return withCors;
  return tryLoadImage(url, false, 2200);
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
) {
  const iw = Math.max(1, img.naturalWidth);
  const ih = Math.max(1, img.naturalHeight);
  const scale = Math.max(dw / iw, dh / ih);
  const sw = dw / scale;
  const sh = dh / scale;
  const sx = (iw - sw) / 2;
  const sy = (ih - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
}

function drawAtmosphericFallbackStill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  seedTitle: string,
  accentHex = "#3C6E91",
) {
  const grad = ctx.createLinearGradient(x, y, x + w, y + h);
  grad.addColorStop(0, "#1A1E29");
  grad.addColorStop(0.52, accentHex);
  grad.addColorStop(1, "#0E1015");
  ctx.fillStyle = grad;
  ctx.fillRect(x, y, w, h);

  const glow = ctx.createRadialGradient(
    x + w * 0.34,
    y + h * 0.38,
    w * 0.04,
    x + w * 0.42,
    y + h * 0.46,
    w * 0.65,
  );
  glow.addColorStop(0, "rgba(255, 224, 178, 0.22)");
  glow.addColorStop(0.55, "rgba(120, 166, 214, 0.08)");
  glow.addColorStop(1, "rgba(0, 0, 0, 0.46)");
  ctx.fillStyle = glow;
  ctx.fillRect(x, y, w, h);

  // 胶片画幅暗角与微弱光栅线
  ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
  ctx.lineWidth = 1;
  const barH = Math.round(h * 0.09);
  ctx.fillStyle = "rgba(8, 9, 12, 0.52)";
  ctx.fillRect(x, y, w, barH);
  ctx.fillRect(x, y + h - barH, w, barH);

  ctx.fillStyle = "rgba(255, 255, 255, 0.32)";
  ctx.font = '500 22px "Inter", "PingFang SC", -apple-system, sans-serif';
  ctx.textBaseline = "middle";
  const label = seedTitle.trim().slice(0, 36);
  ctx.fillText(label, x + 42, y + h - barH / 2);
}

/* ================ 3. Criterion / A24 电影台词分享海报渲染器 (1600px HiDPI) ================ */

export async function renderQuoteShareCardPng(opts: QuoteShareCardOpts): Promise<string> {
  const theme = opts.theme === "cinema" ? "cinema" : "paper";
  const isPaper = theme === "paper";

  const W = 1600;
  const padX = 96;
  const padTop = 92;
  const padBottom = 80;
  const innerW = W - padX * 2; // 1408
  const frameH = Math.round((innerW * 9) / 16); // 792

  const primaryRaw = opts.primaryQuote.trim() || "—";
  const secondaryRaw = (opts.secondaryQuote ?? "").trim();

  // 先用测量画布排版折行，精确计算卡片总高度
  const measureCanvas = document.createElement("canvas");
  measureCanvas.width = 16;
  measureCanvas.height = 16;
  const mctx = measureCanvas.getContext("2d")!;

  const priFont = '600 46px "Songti SC", "Noto Serif SC", "STSong", "PingFang SC", Georgia, serif';
  const secFont = '450 28px "Inter", "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif';
  const priLineH = 68;
  const secLineH = 42;
  const quoteMaxW = innerW - 28;

  mctx.font = priFont;
  const priLines = wrapEditorialText(mctx, primaryRaw, quoteMaxW, 5);

  mctx.font = secFont;
  const secLines = secondaryRaw ? wrapEditorialText(mctx, secondaryRaw, quoteMaxW, 4) : [];

  const gapFrameToQuote = 66;
  const priBlockH = priLines.length * priLineH;
  const secBlockH = secLines.length > 0 ? 20 + secLines.length * secLineH : 0;
  const gapQuoteToRule = 54;
  const metaBlockH = 74;

  const H = padTop + frameH + gapFrameToQuote + priBlockH + secBlockH + gapQuoteToRule + metaBlockH + padBottom;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d")!;

  // 1. 留白画纸 / 暗房底色与画廊细线外框
  ctx.fillStyle = isPaper ? "#F6F4EF" : "#121316";
  ctx.fillRect(0, 0, W, H);

  ctx.strokeStyle = isPaper ? "rgba(23, 23, 28, 0.08)" : "rgba(255, 255, 255, 0.08)";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(34, 34, W - 68, H - 68);

  // 2. 16:9 剧照画幅（带柔和投影与圆角裁切）
  const frameX = padX;
  const frameY = padTop;
  const frameRadius = 14;

  ctx.save();
  ctx.shadowColor = isPaper ? "rgba(18, 19, 24, 0.16)" : "rgba(0, 0, 0, 0.55)";
  ctx.shadowBlur = 36;
  ctx.shadowOffsetY = 14;
  roundRectPath(ctx, frameX, frameY, innerW, frameH, frameRadius);
  ctx.fillStyle = "#14161B";
  ctx.fill();
  ctx.restore();

  const img = await loadSafeCanvasImage(opts.frameSrc);
  ctx.save();
  roundRectPath(ctx, frameX, frameY, innerW, frameH, frameRadius);
  ctx.clip();
  if (img) {
    drawCoverImage(ctx, img, frameX, frameY, innerW, frameH);
    const vig = ctx.createLinearGradient(0, frameY + frameH * 0.68, 0, frameY + frameH);
    vig.addColorStop(0, "rgba(0, 0, 0, 0)");
    vig.addColorStop(1, "rgba(0, 0, 0, 0.36)");
    ctx.fillStyle = vig;
    ctx.fillRect(frameX, frameY, innerW, frameH);
  } else {
    drawAtmosphericFallbackStill(ctx, frameX, frameY, innerW, frameH, opts.title);
  }
  ctx.restore();

  // 剧照内侧 1px 光学描边
  ctx.save();
  roundRectPath(ctx, frameX, frameY, innerW, frameH, frameRadius);
  ctx.strokeStyle = isPaper ? "rgba(23, 23, 28, 0.10)" : "rgba(255, 255, 255, 0.14)";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();

  // 3. 高对比度双语台词正文排版（左侧克制竖向标尺线 + 宽行距人文排版）
  const quoteStartY = frameY + frameH + gapFrameToQuote;
  const quoteBarH = priBlockH + secBlockH - 12;

  ctx.fillStyle = isPaper ? "rgba(23, 23, 28, 0.22)" : "rgba(255, 214, 10, 0.58)";
  roundRectPath(ctx, padX, quoteStartY + 8, 4, Math.max(36, quoteBarH), 2);
  ctx.fill();

  const textX = padX + 26;
  ctx.textBaseline = "top";
  ctx.font = priFont;
  ctx.fillStyle = isPaper ? "#16161A" : "#F5F3EE";
  priLines.forEach((line, i) => {
    ctx.fillText(line, textX, quoteStartY + i * priLineH);
  });

  if (secLines.length > 0) {
    const secStartY = quoteStartY + priBlockH + 20;
    ctx.font = secFont;
    ctx.fillStyle = isPaper ? "#575760" : "#A1A1AA";
    secLines.forEach((line, i) => {
      ctx.fillText(line, textX, secStartY + i * secLineH);
    });
  }

  // 4. 底部分隔细线与影片档案铭牌 + 等宽时间码徽章
  const ruleY = quoteStartY + priBlockH + secBlockH + gapQuoteToRule;
  ctx.strokeStyle = isPaper ? "rgba(23, 23, 28, 0.12)" : "rgba(255, 255, 255, 0.12)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(padX, ruleY);
  ctx.lineTo(W - padX, ruleY);
  ctx.stroke();

  const metaY = ruleY + 26;

  // 右侧等宽时间码胶囊
  const tcText = `AT  ${opts.timecode || "00:00"}`;
  ctx.font = '600 21px ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace';
  const tcTextW = ctx.measureText(tcText).width;
  const badgePadX = 22;
  const badgeW = Math.round(tcTextW + badgePadX * 2);
  const badgeH = 46;
  const badgeX = W - padX - badgeW;
  const badgeY = metaY + 2;

  roundRectPath(ctx, badgeX, badgeY, badgeW, badgeH, 23);
  ctx.fillStyle = isPaper ? "#EAE6DC" : "#1E2026";
  ctx.fill();
  ctx.strokeStyle = isPaper ? "rgba(23, 23, 28, 0.12)" : "rgba(255, 255, 255, 0.14)";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = isPaper ? "#1F1F24" : "#FFD60A";
  ctx.textBaseline = "middle";
  ctx.fillText(tcText, badgeX + badgePadX, badgeY + badgeH / 2 + 1);

  // 左侧片名与来源说明
  const maxMetaW = badgeX - padX - 28;
  ctx.textBaseline = "top";
  ctx.font = '600 25px "Inter", "PingFang SC", -apple-system, sans-serif';
  ctx.fillStyle = isPaper ? "#17171C" : "#F4F4F6";
  const titleLine = wrapEditorialText(ctx, opts.title || "未命名影片", maxMetaW, 1)[0] ?? "";
  ctx.fillText(titleLine, padX, metaY - 2);

  const subParts = [opts.uploader?.trim(), opts.src?.trim(), "CAPTAE FRAME EDITION"].filter(Boolean);
  ctx.font = '450 19px "Inter", "PingFang SC", -apple-system, sans-serif';
  ctx.fillStyle = isPaper ? "#71717A" : "#8E8E98";
  const subLine = wrapEditorialText(ctx, subParts.join("  ·  "), maxMetaW, 1)[0] ?? "";
  ctx.fillText(subLine, padX, metaY + 32);

  return canvas.toDataURL("image/png");
}

/* ================ 4. 2000px HiDPI 导演分镜联系表海报渲染器 (3×4 / 4×2) ================ */

export async function renderContactSheetPng(opts: ContactSheetOpts): Promise<string> {
  const W = 2000;
  const padX = 76;
  const padTop = 72;
  const padBottom = 68;
  const innerW = W - padX * 2; // 1848

  const items = opts.frames.length > 0
    ? opts.frames.slice(0, 12)
    : [{ src: "", tc: "00:00", note: "关键镜头采样" }];

  const cols = items.length === 8 ? 4 : items.length === 4 ? 2 : 3;
  const rows = Math.max(1, Math.ceil(items.length / cols));
  const colGap = 28;
  const rowGap = 34;

  const cellW = Math.floor((innerW - colGap * (cols - 1)) / cols);
  const thumbH = Math.round((cellW * 9) / 16);
  const noteAreaH = 62;
  const cellH = thumbH + 12 + noteAreaH;

  // 预排版总评文案
  const mCanvas = document.createElement("canvas");
  mCanvas.width = 16;
  mCanvas.height = 16;
  const mctx = mCanvas.getContext("2d")!;
  const summaryFont = '440 21px "Inter", "PingFang SC", -apple-system, sans-serif';
  mctx.font = summaryFont;
  const summaryLines = opts.summary?.trim()
    ? wrapEditorialText(mctx, opts.summary.trim(), innerW, 2)
    : [];

  const headerH = 108;
  const summaryH = summaryLines.length > 0 ? 22 + summaryLines.length * 32 + 24 : 20;
  const gridH = rows * cellH + (rows - 1) * rowGap;
  const footerH = 62;

  const H = padTop + headerH + summaryH + gridH + footerH + padBottom;

  // 并行加载所有关键帧图像
  const loadedImgs = await Promise.all(items.map((f) => loadSafeCanvasImage(f.src)));

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d")!;

  // 1. 暗房胶片印相相纸背景
  ctx.fillStyle = "#101114";
  ctx.fillRect(0, 0, W, H);

  ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(28, 28, W - 56, H - 56);

  // 2. 顶部右侧：提取的 4 枚色彩情绪圆点与 #HEX 标尺
  const swatches = (opts.swatches ?? []).filter(Boolean).slice(0, 4);
  const swatchSlotW = 108;
  const paletteTotalW = swatches.length * swatchSlotW;
  const paletteStartX = W - padX - paletteTotalW;

  swatches.forEach((hex, idx) => {
    const cx = paletteStartX + idx * swatchSlotW + swatchSlotW / 2;
    const cy = padTop + 30;
    ctx.beginPath();
    ctx.arc(cx, cy, 18, 0, Math.PI * 2);
    ctx.fillStyle = hex;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
    ctx.stroke();

    ctx.font = '500 15px ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = "#A1A1AA";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(hex.toUpperCase(), cx, cy + 26);
  });
  ctx.textAlign = "left";

  // 3. 顶部左侧：影片主标题与技术场记板参数
  const titleMaxW = Math.max(600, paletteStartX - padX - 36);
  ctx.textBaseline = "top";
  ctx.font = '600 40px "Inter", "PingFang SC", -apple-system, sans-serif';
  ctx.fillStyle = "#F5F3EE";
  const safeTitle = wrapEditorialText(ctx, opts.title || "未命名拉片工程", titleMaxW, 1)[0] ?? "";
  ctx.fillText(safeTitle, padX, padTop);

  const techMeta = [
    opts.resolution && opts.resolution !== "—" ? `RES ${opts.resolution}` : "HD 16:9",
    `DUR ${opts.duration || "00:00"}`,
    `${items.length} FRAMES`,
    opts.model ? `ENGINE ${opts.model}` : "CFLIM VISION",
  ].join("   ·   ");
  ctx.font = '500 19px ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = "#E5B567";
  ctx.fillText(techMeta, padX, padTop + 56);

  // 分隔线 + 导演视听总评
  let cursorY = padTop + headerH;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padX, cursorY);
  ctx.lineTo(W - padX, cursorY);
  ctx.stroke();

  if (summaryLines.length > 0) {
    cursorY += 20;
    ctx.font = summaryFont;
    ctx.fillStyle = "#C4C4CE";
    summaryLines.forEach((line, i) => {
      ctx.fillText(line, padX, cursorY + i * 32);
    });
    cursorY += summaryLines.length * 32 + 24;
  } else {
    cursorY += 20;
  }

  // 4. 3×4 / 4×2 接触印相分镜网格
  const noteFont = '440 18px "Inter", "PingFang SC", -apple-system, sans-serif';
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const r = Math.floor(i / cols);
    const c = i % cols;
    const x = padX + c * (cellW + colGap);
    const y = cursorY + r * (cellH + rowGap);

    // 画面缩略图
    ctx.save();
    roundRectPath(ctx, x, y, cellW, thumbH, 9);
    ctx.clip();
    const img = loadedImgs[i];
    if (img) {
      drawCoverImage(ctx, img, x, y, cellW, thumbH);
    } else {
      drawAtmosphericFallbackStill(
        ctx,
        x,
        y,
        cellW,
        thumbH,
        `SHOT ${String(i + 1).padStart(2, "0")}`,
        swatches[i % Math.max(1, swatches.length)] || "#3C6E91",
      );
    }
    const bottomGrad = ctx.createLinearGradient(0, y + thumbH * 0.65, 0, y + thumbH);
    bottomGrad.addColorStop(0, "rgba(0, 0, 0, 0)");
    bottomGrad.addColorStop(1, "rgba(0, 0, 0, 0.62)");
    ctx.fillStyle = bottomGrad;
    ctx.fillRect(x, y, cellW, thumbH);
    ctx.restore();

    // 缩略图 1px 细描边
    ctx.save();
    roundRectPath(ctx, x, y, cellW, thumbH, 9);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    // 左上角 Kodak 琥珀胶片帧号
    const shotNo = `#${String(i + 1).padStart(2, "0")}`;
    ctx.font = '600 16px ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace';
    const noW = ctx.measureText(shotNo).width + 20;
    roundRectPath(ctx, x + 12, y + 12, noW, 28, 6);
    ctx.fillStyle = "rgba(14, 15, 19, 0.80)";
    ctx.fill();
    ctx.fillStyle = "#E5B567";
    ctx.textBaseline = "middle";
    ctx.fillText(shotNo, x + 22, y + 26);

    // 右下角等宽时间码
    const tcLabel = item.tc || "00:00";
    const tcW = ctx.measureText(tcLabel).width + 22;
    roundRectPath(ctx, x + cellW - tcW - 12, y + thumbH - 38, tcW, 28, 6);
    ctx.fillStyle = "rgba(14, 15, 19, 0.82)";
    ctx.fill();
    ctx.fillStyle = "#FFFFFF";
    ctx.fillText(tcLabel, x + cellW - tcW - 1, y + thumbH - 24);

    // 帧下方导演拉片批注（最多 2 行）
    ctx.textBaseline = "top";
    ctx.font = noteFont;
    ctx.fillStyle = "#B8B8C2";
    const noteLines = wrapEditorialText(
      ctx,
      item.note?.trim() || `镜头采样点 ${tcLabel}`,
      cellW - 4,
      2,
    );
    noteLines.forEach((nl, li) => {
      ctx.fillText(nl, x + 2, y + thumbH + 12 + li * 26);
    });
  }

  // 5. 底部版权与暗房印相页脚
  const footRuleY = cursorY + gridH + 22;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.09)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padX, footRuleY);
  ctx.lineTo(W - padX, footRuleY);
  ctx.stroke();

  ctx.font = '500 16px ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = "#71717A";
  ctx.textBaseline = "top";
  ctx.fillText("DIRECTOR'S CONTACT SHEET  ·  CFLIM MULTIMODAL SHOT BREAKDOWN", padX, footRuleY + 18);

  const rightMark = "CAPTAE STUDIO  ·  ON-DEVICE";
  const rmW = ctx.measureText(rightMark).width;
  ctx.fillText(rightMark, W - padX - rmW, footRuleY + 18);

  return canvas.toDataURL("image/png");
}

/* ================ 5. 海报 PNG 保存并复制 + 原生视频文件直拷剪贴板 ================ */

export async function saveOrCopyDataUrlPng(
  dataUrl: string,
  filename: string,
): Promise<string | null> {
  const safeName = filename.toLowerCase().endsWith(".png") ? filename : `${filename}.png`;
  const contentBase64 = dataUrl.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");

  try {
    const res = await invoke<{ path: string }>("save_export_file", {
      filename: safeName,
      contentBase64,
      copyToClipboard: true,
    });
    if (res?.path) {
      notify(
        "高清海报已保存并复制到剪贴板",
        "可直接 ⌘V 粘贴到微信、小红书、飞书或文稿中",
        {
          label: "在访达中显示",
          run: () => {
            void reveal(res.path).catch(() => undefined);
          },
        },
      );
      return res.path;
    }
  } catch (e) {
    if (native) {
      notify("保存海报失败", errText(e));
      return null;
    }
  }

  // 非原生浏览器环境兜底触发 <a download>
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  notify("高清海报已下载", safeName);
  return safeName;
}

/** 将一个或多个本地视频文件写入系统剪贴板，支持直粘剪映 / FCP / 微信 */
export async function copyFilesToClipboardWithToast(
  paths: string[],
  successTitle = "成片文件已复制到剪贴板",
  successDesc = "可直接 ⌘V 粘贴进剪映、Final Cut Pro、达芬奇或微信对话框",
): Promise<boolean> {
  const valid = paths.map((p) => String(p ?? "").trim()).filter(Boolean);
  if (!valid.length) {
    notify("文件路径为空，无法复制");
    return false;
  }
  try {
    await invoke<number>("copy_files_clipboard", { paths: valid });
    notify(successTitle, successDesc);
    return true;
  } catch (e) {
    if (!native && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(valid.join("\n")).catch(() => undefined);
      notify(successTitle, successDesc);
      return true;
    }
    notify("复制文件到剪贴板失败", errText(e));
    return false;
  }
}
