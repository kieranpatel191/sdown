// 演示后端：素材库的命令。返回结构照真实后端写（apps/desktop/src-tauri/src/main.rs、library_cmds.rs，
// 素材字段见 crates/captae-core/src/library.rs 的 Asset），界面拿到的东西和在 Captae 里一样。
//
// 演示数据：一共 128 条（和侧栏的数一致），最新的十几条是手写的：视频、音频、图片都有，
// YouTube 和哔哩哔哩的带网站字幕，X 和 blender.org 的没有；「Big Buck Bunny · 预告片」「Sintel_poster」两条的文件已经不在了。
// 再往前的是按模板生成的，用来试翻页（一页 60 条）。下载页里已完成的四个任务就是这里的 128、127、126、125。
//
// 网址参数（和 mock.ts 的一起用）：
//   &whisper   语音转文字已经装好（默认没装，字幕面板会引导安装）
//   &fail      转换、字幕、剪辑、拼接都会失败（看出错的样子）
//   &ltask     打开时已经有一个转换在跑（124 号 Sintel，停在 37%，截图用）
//   ?mock=empty 素材库是空的
// 想一打开就选中某一条，用真实的跳转地址：#/library?asset=124
import type { AssetAnalysis, CflimReport, HighlightClip } from "@/lib/types";
import type { Asset, Cue, CueHit, SubInfo, Track } from "@/pages/library/model";
import type { MockCtx, MockHandler } from "./mock";

const qs = new URLSearchParams(location.search);
const EMPTY = qs.get("mock") === "empty";
const WHISPER = qs.has("whisper");
const FAIL = qs.has("fail");
const T0 = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Img = MockCtx["img"];
type Seed = Partial<Asset> & Pick<Asset, "id" | "type" | "title" | "src" | "fmt" | "path"> & { ago: number; transcript?: string; hasAudio?: boolean };

/* ---------------- 和后端一样的派生字段 ---------------- */

function humanSize(b: number): string {
  if (b >= 1e9) return (b / 1e9).toFixed(2) + " GB";
  if (b >= 1e6) return Math.round(b / 1e6) + " MB";
  if (b >= 1e3) return Math.round(b / 1e3) + " KB";
  return b + " B";
}
function clock(s?: number | null): string {
  if (!s || s <= 0) return "";
  const r = Math.round(s);
  const h = Math.floor(r / 3600),
    m = Math.floor((r % 3600) / 60),
    x = String(r % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${x}` : `${m}:${x}`;
}
/** util.rs 的 when：今天 10:12 / 昨天 22:15 / 3 天前 */
function when(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.max(0, Math.ceil((today.getTime() - new Date(d).setHours(0, 0, 0, 0)) / DAY));
  const hm = d.toTimeString().slice(0, 5);
  if (days <= 0) return Date.now() - ms < MIN ? "刚刚" : `今天 ${hm}`;
  if (days === 1) return `昨天 ${hm}`;
  return `${days} 天前`;
}

const transcripts = new Map<number, string>();
const silent = new Set<number>();

function make(s: Seed): Asset {
  const created = T0 - s.ago;
  if (s.transcript) transcripts.set(s.id, s.transcript);
  if (s.hasAudio === false) silent.add(s.id);
  const w = s.width ?? null,
    h = s.height ?? null;
  return {
    id: s.id,
    type: s.type,
    title: s.title,
    desc: s.desc ?? "",
    url: s.url ?? "",
    page: s.page ?? "",
    src: s.src,
    uploader: s.uploader ?? "",
    path: s.path,
    fmt: s.fmt,
    width: w,
    height: h,
    durS: s.durS ?? null,
    bytes: s.bytes ?? 0,
    thumb: s.thumb ?? null,
    tags: s.tags ?? [],
    created_at: created,
    parent_id: s.parent_id ?? null,
    has_transcript: !!s.transcript,
    res: w && h ? `${w}×${h}` : "—",
    dur: clock(s.durS),
    size: humanSize(s.bytes ?? 0),
    when: when(created),
    day: Math.floor((T0 - created) / DAY),
    exists: s.exists ?? true,
  };
}

const MOV = "/Users/demo/Movies/sdown/";
const MUS = "/Users/demo/Music/sdown/";
const PIC = "/Users/demo/Pictures/sdown/";

/** 手写的那十几条（最新的在前）。128–125 和下载页里已完成的四个任务一一对应 */
function handmade(img: Img): Seed[] {
  return [
    {
      id: 128,
      type: "video",
      title: "Big Buck Bunny · 60fps 4K",
      desc: "一只大兔子和三只捣蛋的啮齿动物。Blender 基金会 2008 年的开放电影。",
      page: "https://www.youtube.com/watch?v=aqz-KE-bpKQ",
      url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ",
      src: "YouTube",
      uploader: "Blender",
      path: MOV + "Big Buck Bunny 60fps 4K.mp4",
      fmt: "MP4",
      width: 3840,
      height: 2160,
      durS: 634,
      bytes: 640e6,
      thumb: img.bbb,
      tags: ["短片", "动画"],
      ago: 2 * MIN,
      transcript: "早上好 森林 阳光 兔子 蓝色 蝴蝶 松鼠 树洞",
    },
    {
      id: 127,
      type: "video",
      title: "Sintel · 预告片",
      desc: "风雪高地与断剑信物，少女踏上寻找幼龙的旅程。Blender 开放电影先行预告。",
      url: "https://download.blender.org/durian/trailer/sintel_trailer-1080p.mp4",
      src: "blender.org",
      path: MOV + "sintel_trailer-1080p.mp4",
      fmt: "MP4",
      width: 1920,
      height: 818,
      durS: 52,
      bytes: 48e6,
      thumb: img.sintel3,
      tags: ["预告"],
      ago: 41 * MIN,
      transcript: "风雪 寻找 龙 剑 过去 北方高地",
    },
    {
      id: 126,
      type: "video",
      title: "Tears of Steel · 4K 片段",
      desc: "阿姆斯特丹新教堂穹顶实验室，科学家与战士在机械危机前试图改写过去。",
      url: "https://mango.blender.org/tos/4k/master.m3u8",
      page: "https://mango.blender.org/",
      src: "blender.org",
      path: MOV + "Tears of Steel 4K.mp4",
      fmt: "MP4",
      width: 3840,
      height: 1714,
      durS: 192,
      bytes: 412e6,
      thumb: img.tos5,
      tags: ["科幻"],
      ago: 3 * HOUR,
      transcript: "科学 穹顶 过去 记忆 信号 剑",
    },
    {
      id: 125,
      type: "audio",
      title: "Elephants Dream · 原声",
      page: "https://www.youtube.com/watch?v=TLkA0RELQ1g",
      url: "https://www.youtube.com/watch?v=TLkA0RELQ1g",
      src: "YouTube",
      path: MUS + "Elephants Dream.mp3",
      fmt: "MP3",
      durS: 654,
      bytes: 11e6,
      tags: ["配乐"],
      ago: 26 * HOUR,
    },
    {
      id: 124,
      type: "video",
      title: "Sintel · 完整版短片",
      desc: "少女 Sintel 在寒冷的高地上寻找她的小龙。Blender 基金会 2010 年的开放电影。",
      page: "https://www.bilibili.com/video/BV1qJ411m7Sg",
      url: "https://www.bilibili.com/video/BV1qJ411m7Sg",
      src: "哔哩哔哩",
      uploader: "Blender 基金会",
      path: MOV + "Sintel 完整版短片.mp4",
      fmt: "MP4",
      width: 1920,
      height: 818,
      durS: 888,
      bytes: 312e6,
      thumb: img.sintel1,
      tags: ["短片"],
      ago: 27 * HOUR,
      transcript: "小龙 雪山 卫兵 寻找 森林 剑 过去 你见过一只龙吗",
    },
    {
      id: 123,
      type: "audio",
      title: "Sintel · 原声",
      page: "https://www.bilibili.com/video/BV1qJ411m7Sg",
      url: "https://www.bilibili.com/video/BV1qJ411m7Sg",
      src: "哔哩哔哩",
      path: MUS + "Sintel 原声.mp3",
      fmt: "MP3",
      durS: 888,
      bytes: 34e6,
      tags: ["配乐"],
      ago: 27 * HOUR + 4 * MIN,
      transcript: "纯音乐 配乐 弦乐",
    },
    {
      id: 122,
      type: "video",
      title: "Tears of Steel · 完整版",
      desc: "一群科学家和战士在阿姆斯特丹试图挽回过去。Blender 基金会 2012 年的开放电影。",
      url: "https://mango.blender.org/tos/master.m3u8",
      page: "https://mango.blender.org/",
      src: "blender.org",
      path: MOV + "Tears of Steel 完整版.mp4",
      fmt: "MP4",
      width: 1920,
      height: 800,
      durS: 734,
      bytes: 420e6,
      thumb: img.tos1,
      tags: ["科幻"],
      ago: 28 * HOUR,
      transcript: "科学 过去 记忆 阿姆斯特丹 实验室 桥上",
    },
    {
      id: 121,
      type: "video",
      title: "Elephants Dream · 片段 1",
      desc: "巨型机械迷宫里的电缆与悬浮走廊，Proog 带着 Emo 穿行其中。",
      page: "https://x.com/BlenderFoundation/status/1856200118852337664",
      url: "https://video.twimg.com/ext_tw_video/1856200118852337664/pu/vid/1280x720/ed1.mp4",
      src: "X",
      uploader: "Blender",
      path: MOV + "Elephants Dream 片段 1.mp4",
      fmt: "MP4",
      width: 1280,
      height: 720,
      durS: 30,
      bytes: 8.4e6,
      thumb: img.edEmo,
      ago: 2 * DAY + 2 * HOUR,
    },
    {
      id: 120,
      type: "video",
      title: "Elephants Dream · 片段 2",
      desc: "升降平台在深渊中急速延展，两人在齿轮与轰鸣声里争执真相。",
      page: "https://x.com/BlenderFoundation/status/1856200118852337664",
      url: "https://video.twimg.com/ext_tw_video/1856200118852337664/pu/vid/1280x720/ed2.mp4",
      src: "X",
      uploader: "Blender",
      path: MOV + "Elephants Dream 片段 2.mp4",
      fmt: "MP4",
      width: 1280,
      height: 720,
      durS: 78,
      bytes: 21e6,
      thumb: img.edPlat,
      ago: 2 * DAY + 2 * HOUR + MIN,
    },
    {
      id: 119,
      type: "image",
      title: "Tears_of_Steel_frame_05",
      url: "https://mango.blender.org/wp-content/gallery/4k-renders/05_thom_robot.jpg",
      page: "https://mango.blender.org/production/4k-renders/",
      src: "blender.org",
      path: PIC + "Tears_of_Steel_frame_05.jpg",
      fmt: "JPG",
      width: 960,
      height: 400,
      bytes: 182e3,
      thumb: img.tos5,
      ago: 2 * DAY + 4 * HOUR,
    },
    {
      id: 118,
      type: "image",
      title: "Elephants_Dream_platform",
      url: "https://orange.blender.org/wp-content/uploads/platform.jpg",
      src: "blender.org",
      path: PIC + "Elephants_Dream_platform.jpg",
      fmt: "JPG",
      width: 960,
      height: 540,
      bytes: 204e3,
      thumb: img.edPlat,
      tags: ["参考"],
      ago: 3 * DAY,
    },
    {
      id: 117,
      type: "video",
      title: "Big Buck Bunny · 预告片",
      page: "https://www.youtube.com/watch?v=YE7VzlLtp-4",
      url: "https://www.youtube.com/watch?v=YE7VzlLtp-4",
      src: "YouTube",
      path: "/Users/demo/Desktop/Big Buck Bunny 预告片.mp4",
      fmt: "MP4",
      width: 1280,
      height: 720,
      durS: 33,
      bytes: 9.8e6,
      thumb: img.bbb,
      ago: 4 * DAY,
      exists: false,
    },
    {
      id: 116,
      type: "image",
      title: "Sintel_poster",
      url: "https://durian.blender.org/wp-content/uploads/2010/06/poster.jpg",
      page: "https://durian.blender.org/",
      src: "blender.org",
      path: PIC + "Sintel_poster.jpg",
      fmt: "JPG",
      width: 1240,
      height: 1754,
      bytes: 1.2e6,
      thumb: null,
      ago: 4 * DAY + HOUR,
      exists: false,
    },
    {
      id: 115,
      type: "video",
      title: "Big Buck Bunny 60fps 4K 片段",
      page: "https://www.youtube.com/watch?v=aqz-KE-bpKQ",
      url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ",
      src: "YouTube",
      path: MOV + "Big Buck Bunny 60fps 4K 片段.mp4",
      fmt: "MP4",
      width: 3840,
      height: 2160,
      durS: 12,
      bytes: 18e6,
      thumb: img.bbb,
      tags: ["短片", "动画"],
      parent_id: 128,
      ago: 5 * DAY,
      transcript: "蝴蝶 森林 阳光",
    },
    {
      id: 114,
      type: "video",
      title: "Tears of Steel 完整版",
      url: "https://mango.blender.org/tos/master.m3u8",
      page: "https://mango.blender.org/",
      src: "blender.org",
      path: MOV + "Tears of Steel 完整版.mov",
      fmt: "MOV",
      width: 1920,
      height: 800,
      durS: 734,
      bytes: 9.6e9,
      thumb: img.tos1,
      tags: ["科幻"],
      parent_id: 122,
      ago: 5 * DAY + 2 * HOUR,
      transcript: "科学 过去 记忆",
    },
    {
      id: 113,
      type: "audio",
      title: "开放电影是怎么做出来的 · 播客",
      desc: "Blender Studio 的导演和美术聊开放电影的制作流程。",
      page: "https://www.youtube.com/watch?v=WhWc3b3KhnY",
      url: "https://www.youtube.com/watch?v=WhWc3b3KhnY",
      src: "YouTube",
      path: MUS + "开放电影是怎么做出来的.m4a",
      fmt: "M4A",
      durS: 2712,
      bytes: 41e6,
      tags: ["播客"],
      ago: 6 * DAY,
      transcript: "开放电影 渲染 分镜 预算 社区",
    },
    {
      id: 112,
      type: "subtitle",
      title: "Sintel 完整版短片.zh",
      page: "https://www.bilibili.com/video/BV1qJ411m7Sg",
      src: "哔哩哔哩",
      path: MOV + "Sintel 完整版短片.zh.srt",
      fmt: "SRT",
      bytes: 18e3,
      parent_id: 124,
      ago: 6 * DAY + HOUR,
    },
    {
      id: 111,
      type: "video",
      title: "城市夜景延时",
      src: "本地",
      path: "/Users/demo/Movies/延时/城市夜景延时.mov",
      fmt: "MOV",
      width: 3840,
      height: 2160,
      durS: 46,
      bytes: 1.1e9,
      thumb: img.tos1,
      ago: 7 * DAY,
      hasAudio: false,
      transcript: "无声延时摄影",
    },
  ];
}

/** 再往前的：按模板生成，试翻页用 */
function generated(img: Img, from: number): Seed[] {
  const T: { t: string; type: Asset["type"]; src: string; fmt: string; thumb?: keyof Img; dur?: number; w?: number; h?: number; page?: string; tags?: string[] }[] = [
    { t: "Big Buck Bunny · 镜头", type: "video", src: "YouTube", fmt: "MP4", thumb: "bbb", dur: 18, w: 1920, h: 1080, page: "https://www.youtube.com/watch?v=aqz-KE-bpKQ", tags: ["动画"] },
    { t: "Sintel · 镜头", type: "video", src: "哔哩哔哩", fmt: "MP4", thumb: "sintel1", dur: 24, w: 1920, h: 818, page: "https://www.bilibili.com/video/BV1qJ411m7Sg" },
    { t: "Tears of Steel · 镜头", type: "video", src: "blender.org", fmt: "MP4", thumb: "tos1", dur: 31, w: 1920, h: 800 },
    { t: "Elephants Dream · 镜头", type: "video", src: "X", fmt: "MP4", thumb: "edEmo", dur: 15, w: 1280, h: 720, page: "https://x.com/BlenderFoundation/status/1856200118852337664" },
    { t: "环境声 · 第", type: "audio", src: "archive.org", fmt: "MP3", dur: 182, page: "https://archive.org/details/ambient" },
    { t: "剧照 ", type: "image", src: "blender.org", fmt: "JPG", thumb: "tos5", w: 960, h: 400 },
    { t: "Sintel · 预告片镜头", type: "video", src: "YouTube", fmt: "WEBM", thumb: "sintel3", dur: 9, w: 1280, h: 545, page: "https://www.youtube.com/watch?v=eRsGyueVLvQ", tags: ["预告"] },
    { t: "Elephants Dream · 场景", type: "image", src: "blender.org", fmt: "PNG", thumb: "edPlat", w: 960, h: 540 },
  ];
  const out: Seed[] = [];
  for (let id = from, k = 0; id >= 1; id--, k++) {
    const x = T[k % T.length];
    const n = Math.floor(k / T.length) + 1;
    const title = x.type === "image" ? `${x.t}${String(n).padStart(2, "0")}` : x.type === "audio" ? `${x.t} ${n} 段` : `${x.t} ${n}`;
    const dir = x.type === "audio" ? MUS : x.type === "image" ? PIC : MOV;
    out.push({
      id,
      type: x.type,
      title,
      src: x.src,
      fmt: x.fmt,
      page: x.page ?? "",
      url: x.page ?? `https://${x.src}/media/${id}`,
      path: `${dir}${title}.${x.fmt.toLowerCase()}`,
      width: x.w,
      height: x.h,
      durS: x.dur ? x.dur + (k % 7) * 3 : null,
      bytes: x.type === "image" ? 150e3 + (k % 5) * 40e3 : x.type === "audio" ? 3e6 + (k % 4) * 1e6 : 12e6 + (k % 9) * 6e6,
      thumb: x.thumb ? img[x.thumb] : null,
      tags: x.tags ?? [],
      ago: 8 * DAY + k * 9 * HOUR,
      transcript: x.type === "video" || x.type === "audio" ? "开放电影 镜头 素材 归档" : undefined,
    });
  }
  return out;
}

/* ---------------- 演示库 ---------------- */

let db: Map<number, Asset> | null = null;
const gone = new Set<number>();
const SITE_NAME: Record<string, string> = { youtube: "YouTube", bilibili: "哔哩哔哩", x: "X", tiktok: "TikTok", douyin: "抖音", instagram: "Instagram" };

function lib(ctx: MockCtx): Map<number, Asset> {
  if (!db) {
    db = new Map();
    if (!EMPTY) {
      const hand = handmade(ctx.img);
      const low = Math.min(...hand.map((s) => s.id));
      for (const s of [...hand, ...generated(ctx.img, low - 1)]) db.set(s.id, make(s));
    }
  }
  // 下载页里刚下完的任务（演示后端给它们分了新的 assetId）也放进来
  for (const j of ctx.state.jobs.values()) {
    if (j.state !== "done" || j.assetId == null || db.has(j.assetId) || gone.has(j.assetId)) continue;
    const isAudio = j.audio;
    db.set(
      j.assetId,
      make({
        id: j.assetId,
        type: isAudio ? "audio" : "video",
        title: j.title,
        url: j.url,
        page: j.plat ? j.url : "",
        src: j.plat ? (SITE_NAME[j.plat] ?? j.plat) : j.src.split("/")[0].replace(/^www\./, ""),
        path: j.path ?? MOV + j.title + ".mp4",
        fmt: isAudio ? "MP3" : "MP4",
        width: isAudio ? null : 1920,
        height: isAudio ? null : 1080,
        durS: parseClock(j.dur),
        bytes: j.size * 1e6,
        thumb: isAudio ? null : (j.thumb ?? null),
        ago: T0 - (j.doneAt ?? Date.now()),
      }),
    );
  }
  return db;
}

function parseClock(s?: string): number | null {
  if (!s) return null;
  const p = s.split(":").map(Number);
  if (p.some((x) => !isFinite(x))) return null;
  return p.reduce((a, b) => a * 60 + b, 0);
}

const DEMO_CUES: Record<number, Cue[]> = {
  128: [
    { start: 14, end: 18.5, text: "早上好！森林里的阳光刚刚穿过树梢，露珠还挂在草叶上。" },
    { start: 42, end: 47.5, text: "大兔子蹲在草地上，看着一只蓝色的蝴蝶轻轻落在花瓣边。" },
    { start: 84, end: 89.5, text: "三只松鼠躲在森林树洞后面，悄悄瞄准那只飞起的蝴蝶。" },
    { start: 165, end: 171, text: "兔子深吸一口气，在森林空地上搭起弹弓准备反击。" },
    { start: 298, end: 304, text: "微风吹过山坡，蓝色蝴蝶重新飞回安静的草地。 Morning in the forest!" },
  ],
  127: [
    { start: 5, end: 10.5, text: "你一直在风雪里寻找什么？Searching through the storm alone." },
    { start: 16, end: 21.5, text: "握紧手里的断剑，过去的伤痕还在隐隐作痛。" },
    { start: 29, end: 35, text: "哪怕翻越整座北方冰峰，我也要找到那只失散的龙。" },
    { start: 41, end: 47, text: "当阴影掠过云层，那双熟悉的金色龙瞳再次睁开。" },
  ],
  126: [
    { start: 11, end: 17, text: "启动穹顶同步！科学团队只剩下最后四十秒窗口。 Hold the dome!" },
    { start: 46, end: 52.5, text: "如果我们不能改写那段过去的记忆，整座城市都会被机械吞没。" },
    { start: 98, end: 104.5, text: "收起武器与长剑，真正能拯救未来的不是火力，而是真相。" },
    { start: 148, end: 155, text: "科学实验的信号终于接通，过去的画面在全息屏上重现。" },
  ],
  124: [
    { start: 7, end: 11, text: "你好？风雪哨所里还有人吗？" },
    { start: 12, end: 17.5, text: "我一直在寻找一只小龙，你见过一只龙吗？ I'm searching for a dragon." },
    { start: 26, end: 31.5, text: "卫兵按住腰间的剑柄：往北方高地走吧，穿过黑森林就是古城遗迹。" },
    { start: 84, end: 90, text: "过去那个冬天，幼龙蜷缩在屋檐下，右翼有一道刚刚包扎好的裂口。" },
    { start: 214, end: 221, text: "她拔出磨亮的短剑踏入竹林，发誓绝不再让小龙独自面对危险。" },
    { start: 512, end: 519.5, text: "原来寻找的尽头，早已被过去的记忆写下伏笔。" },
  ],
  122: [
    { start: 18, end: 24.5, text: "四十年前的阿姆斯特丹桥头，那句脱口而出的话改变了一切。" },
    { start: 76, end: 83, text: "科学家调出神经回路：我们不是在制造幻觉，而是在修复过去的错误。" },
    { start: 194, end: 201, text: "外面的机械防线快撑不住了，给实验室再争取三分钟！ Science needs three more minutes." },
    { start: 418, end: 425, text: "放下对过去的执念，信号才能真正完成闭环。" },
  ],
  113: [
    { start: 32, end: 39, text: "做一部开放电影，最难的是让分镜师和科学工具链在同一套流程里迭代。" },
    { start: 118, end: 125, text: "渲染森林与龙鳞光影的时候，有限预算反而逼出了更好的美术风格。" },
    { start: 245, end: 252, text: "社区寻找并修复的每一行补丁，最后都直接跑在了电影成片里。" },
  ],
};

const TRANSCRIBED_FALLBACK_CUES: Record<number, Cue[]> = {
  121: [
    { start: 3, end: 8.5, text: "小心脚下的电缆！在这座机械森林里每一步都要看清方向。" },
    { start: 12, end: 18, text: "你到底在寻找什么？这里除了齿轮根本没有出口。" },
    { start: 21, end: 27, text: "相信你的眼睛，过去的机器还在为我们运转。" },
  ],
  120: [
    { start: 6, end: 12.5, text: "升降平台启动了，抓紧护栏别往深渊下面看！" },
    { start: 28, end: 35, text: "这不是科学幻觉，整座巨塔都是由记忆驱动的。" },
    { start: 54, end: 61.5, text: "听见那阵回声了吗？过去的门正在打开。" },
  ],
};

function matches(a: Asset, text: string): boolean {
  const t = text.toLowerCase();
  const cueText = a.has_transcript ? (DEMO_CUES[a.id] ?? []).map((c) => c.text).join("\n") : "";
  const hay = [a.title, a.desc, a.src, ...a.tags, a.has_transcript ? (transcripts.get(a.id) ?? "") : "", cueText].join("\n").toLowerCase();
  return hay.includes(t);
}

function counted(L: string[]): [string, number][] {
  const m = new Map<string, number>();
  for (const x of L) if (x) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const copy = (a: Asset): Asset => ({ ...a, tags: [...a.tags] });

function need(ctx: MockCtx, id: number): Asset {
  const a = lib(ctx).get(Number(id));
  if (!a) throw new Error("素材不存在");
  return a;
}
function needFile(ctx: MockCtx, id: number): Asset {
  const a = need(ctx, id);
  if (!a.exists) throw new Error(`文件已经不在了：${a.path}`);
  return a;
}

/* ---------------- 后台任务（进度走 task 事件） ---------------- */

let taskSeq = 500;

/** 还在跑、能取消的演示任务（素材库的处理、AI 助手页的试运行）→ 点了取消没有 */
const live = new Map<number, boolean>();
/** 演示任务开始 / 结束（mock-agent 的试运行也用） */
export const liveStart = (id: number) => void live.set(id, false);
export const liveEnd = (id: number) => void live.delete(id);
/** 这个任务被取消了吗（取消了就从表里拿掉） */
export const liveCancelled = (id: number) => live.get(id) === true && live.delete(id);

/** 跑一个后台任务：每 ~250ms 发一次进度，跑完返回；带 &fail 时跑到一半失败。&still 时一下子跑完。
 *  被取消（task_cancel）时下一步就停下：发 st = cancel，命令返回 CANCELLED（和 core tasks.rs 一样） */
async function runTask(ctx: MockCtx, kind: string, title: string, assetId: number | undefined, ms: number, fail?: string): Promise<void> {
  const id = ++taskSeq;
  const send = (pct: number, st: "run" | "ok" | "err" | "cancel", err?: string) => {
    const t = { id, kind, title, assetId, pct, st, err };
    ctx.state.tasks.set(id, t);
    ctx.emit({ type: "task", task: t });
  };
  send(0, "run");
  liveStart(id);
  const steps = ctx.still ? 1 : Math.max(4, Math.round(ms / 250));
  let last = 0;
  for (let i = 1; i <= steps; i++) {
    await sleep(ctx.still ? 0 : ms / steps);
    if (liveCancelled(id)) {
      send(last, "cancel", "CANCELLED");
      throw new Error("CANCELLED");
    }
    const pct = Math.min(100, Math.round((i / steps) * 1000) / 10);
    last = pct;
    if (FAIL && pct >= 55) {
      const e = fail ?? "ffmpeg 出错：Conversion failed!";
      liveEnd(id);
      send(pct, "err", e);
      throw new Error(e);
    }
    if (pct >= 100) liveEnd(id);
    send(pct, pct >= 100 ? "ok" : "run");
  }
}

/** 转换、剪辑、拼接出来的新文件：继承原素材的来源和标签，入库 */
function addChild(ctx: MockCtx, parent: Asset, patch: Partial<Asset> & Pick<Asset, "path" | "fmt" | "type">): number {
  const id = ++ctx.state.libraryCount;
  const stem = patch.path.split("/").pop()!.replace(/\.[^.]+$/, "");
  const a = make({
    ...parent,
    ...patch,
    id,
    title: patch.title ?? stem,
    parent_id: parent.id,
    exists: true,
    ago: T0 - Date.now(),
    tags: [...parent.tags],
  } as Seed);
  lib(ctx).set(id, a);
  ctx.emit({ type: "library" });
  return id;
}

const EXT: Record<string, string> = { "prores 422": "mov", mov: "mov", mp4: "mp4", webm: "webm", mp3: "mp3", aac: "m4a", flac: "flac", wav: "wav", png: "png", webp: "webp", avif: "avif", jpg: "jpg" };

/** 一条声音的波形：按 id 算出来的「像真的」的峰值（0..1） */
function peaks(id: number, n: number, speech: boolean): number[] {
  let s = id * 9301 + 49297;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = i / n;
    const env = speech ? 0.55 + 0.25 * Math.sin(x * 23 + id) : 0.35 + 0.45 * Math.sin(x * Math.PI) * (0.8 + 0.2 * Math.sin(x * 9 + id));
    const gap = speech && rnd() < 0.12 ? 0.15 : 1;
    out.push(Math.max(0.04, Math.min(1, env * gap * (0.55 + 0.45 * rnd()))));
  }
  return out;
}

const YT_TRACKS: Track[] = [
  { code: "en", name: "English", auto: false },
  { code: "zh-Hans", name: "中文（简体）", auto: false },
  { code: "en-orig", name: "English（自动生成）", auto: true },
];
const BILI_TRACKS: Track[] = [{ code: "ai-zh", name: "中文（自动生成）", auto: true }];

const CUES: [string, string][] = [
  ["0:00", "（风声）"],
  ["0:07", "你好？有人在吗？"],
  ["0:12", "我在找一只小龙，你见过它吗？"],
  ["0:19", "它大概这么大，翅膀是红色的。"],
  ["0:26", "往山上走吧，那里还有人。"],
  ["0:33", "谢谢你。"],
];

const analysisCache = new Map<number, AssetAnalysis>();

/* ---------------- 多角色拉片技能引擎与报告演示数据 ---------------- */

type MockBreakdownSkill = {
  id: string;
  name: string;
  icon: string;
  tagline: string;
  category: string;
  builtin: boolean;
  modified: boolean;
  frameCount: number;
  includeTranscript: boolean;
  systemPrompt: string;
  promptTemplate: string;
  outputGuide: string;
};

type MockSkillKeyframe = {
  sec: number;
  label: string;
  path: string;
};

type MockSkillReport = {
  id: string;
  assetId: number;
  skillId: string;
  skillName: string;
  skillIcon: string;
  routeLabel: string;
  createdAt: number;
  rangeStartS: number;
  rangeEndS: number;
  keyframes: MockSkillKeyframe[];
  markdown: string;
  conceptImagePath: string | null;
};

const SHARED_MOCK_TPL =
  "## 片源档案\n- **影片标题**：《{{video_title}}》\n- **全片时长**：{{duration}} ｜ **拉片区间**：{{time_range}} ｜ **画幅规格**：{{resolution}}\n\n## 时序关键帧\n{{keyframes_list}}\n\n## 同步台词时间轴\n{{transcript}}";

function factorySkills(): MockBreakdownSkill[] {
  return [
    {
      id: "cflim-evidence",
      name: "CFLIM 电影学证据拉片",
      icon: "🎬",
      tagline: "四维客观视觉事实与正反证叙事推演",
      category: "电影视听",
      builtin: true,
      modified: false,
      frameCount: 10,
      includeTranscript: true,
      systemPrompt:
        "你是遵循 CFLIM 证据优先电影拉片学派的首席视听分析师，严格区分肉眼可见画面事实与正反证叙事推演，每处镜头引用必须携带 [MM:SS] 时间锚点。",
      promptTemplate: `请对以下影片区间执行标准 CFLIM 四维证据优先拉片拆解：\n\n${SHARED_MOCK_TPL}`,
      outputGuide:
        "按【客观画面事实 / 人物微表情表征 / 视听语法表格 / 正反证叙事推演 / 留白悬念】五章输出，每条证据带 `[MM:SS]`。",
    },
    {
      id: "director-dp",
      name: "导演与摄影视听调度",
      icon: "🎥",
      tagline: "景别焦段 · 运镜轴线 · 光影色温与场面调度",
      category: "电影视听",
      builtin: true,
      modified: false,
      frameCount: 10,
      includeTranscript: true,
      systemPrompt:
        "你是院线长片导演兼摄影指导（DP），擅长从透视反推焦段、光比色温冷暖对撞、180° 轴线与演员摄影机联合调度。",
      promptTemplate: `请以导演与摄影指导双重视角深度拆解本片镜头语言与场面调度：\n\n${SHARED_MOCK_TPL}`,
      outputGuide:
        "输出【整体视觉系统总评 / 逐镜分镜调度表 / 空间轴线与视觉重心 / 现场实拍复刻清单】，关键节点带 `[MM:SS]`。",
    },
    {
      id: "viral-operator",
      name: "爆款短视频操盘手",
      icon: "🔥",
      tagline: "黄金前3秒钩子 · 完播情绪曲线 · 1:1 可套用翻拍脚本",
      category: "爆款运营",
      builtin: true,
      modified: false,
      frameCount: 8,
      includeTranscript: true,
      systemPrompt:
        "你是千万播放短视频操盘手，围绕 3 秒停留率、完播斜率、互动槽点与社交货币拆解流量机制，并输出明天即可开机翻拍的 1:1 脚本。",
      promptTemplate: `请对这条视频进行爆款增长结构拆解并输出同款翻拍脚本：\n\n${SHARED_MOCK_TPL}`,
      outputGuide:
        "输出【黄金前 3 秒钩子解剖 / 完播情绪心电图 / 评论槽点与备选标题 / 1:1 翻拍模板脚本表】，全部带 `[MM:SS]`。",
    },
    {
      id: "screenwriter-beat",
      name: "编剧叙事节拍与潜台词",
      icon: "✍️",
      tagline: "戏剧节拍器 · 人物欲望与潜台词 · 冲突与草蛇灰线",
      category: "叙事编剧",
      builtin: true,
      modified: false,
      frameCount: 8,
      includeTranscript: true,
      systemPrompt:
        "你是资深戏剧编剧与剧本医生，专注价值电荷正负翻转、表层欲望 vs 深层需求、表面台词 vs 真实潜台词与道具伏笔呼应。",
      promptTemplate: `请从剧作节拍与人物潜台词维度深度拆解本片：\n\n${SHARED_MOCK_TPL}`,
      outputGuide:
        "输出【核心戏剧驱动力 / 逐拍戏剧节拍器 / 表面台词与潜台词三栏译码 / 草蛇灰线伏笔】，带 `[MM:SS]`。",
    },
    {
      id: "art-colorist",
      name: "美术指导与色彩美学师",
      icon: "🎨",
      tagline: "构图几何 · 服化道隐喻 · 电影色板与 AI 分镜生图词反推",
      category: "视觉美术",
      builtin: true,
      modified: false,
      frameCount: 10,
      includeTranscript: true,
      systemPrompt:
        "你是电影美术指导兼 DI 数字调色师，精通构图几何分割、材质做旧隐喻、冷暖色调分离与高精度 AI 生图提示词反推。",
      promptTemplate: `请进行电影美术设定、DI 色彩拆解并反推生图提示词：\n\n${SHARED_MOCK_TPL}`,
      outputGuide:
        "输出【电影色板 HEX 与调色曲线 / 构图几何与负空间 / 服化道符号隐喻 / 代表帧中英文 AI 生图 Prompt】，带 `[MM:SS]`。",
    },
    {
      id: "sound-rhythm",
      name: "剪辑节奏与声画对位师",
      icon: "🎧",
      tagline: "平均镜长节奏 · J/L-Cut 衔接 · 留白呼吸与配乐卡点",
      category: "电影视听",
      builtin: true,
      modified: false,
      frameCount: 8,
      includeTranscript: true,
      systemPrompt:
        "你是电影剪辑指导与声音设计师，擅长洞察平均镜长加减速曲线、动作顺接切点、J/L-Cut 声画错位与静默留白的情绪张力。",
      promptTemplate: `请从剪辑节奏与声画对位关系角度深度拉片：\n\n${SHARED_MOCK_TPL}`,
      outputGuide:
        "输出【剪辑呼吸曲线与镜长节奏 / 关键切点细读 / 声画关系与环境音层次 / 后期精剪实操技巧】，带 `[MM:SS]`。",
    },
    {
      id: "knowledge-essay",
      name: "深度知识精粹与长文主笔",
      icon: "📝",
      tagline: "核心模型提炼 · 时间戳金句 · 公众号/小红书成稿级长文",
      category: "知识精粹",
      builtin: true,
      modified: false,
      frameCount: 6,
      includeTranscript: true,
      systemPrompt:
        "你是深度科技人文媒体总主笔，擅长从高密度视频中提炼结构化思维模型、时间戳金句与可直接发布的出版级专栏长文。",
      promptTemplate: `请提炼本片知识模型、高光金句并撰写成稿级深度长文：\n\n${SHARED_MOCK_TPL}`,
      outputGuide:
        "输出【30 秒核心洞察 TL;DR / 结构化论证模型 / 时间戳金句库 / 可直接发布的公众号长图文成稿】，带 `[MM:SS]`。",
    },
  ];
}

let mockSkillsStore: MockBreakdownSkill[] = factorySkills();
const skillReportsCache = new Map<number, MockSkillReport[]>();

function mmss(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function buildMockKeyframes(ctx: MockCtx, a: Asset, s0: number, e0: number, count: number): MockSkillKeyframe[] {
  const pool = [a.thumb, ctx.img.sintel1, ctx.img.tos5, ctx.img.edPlat, ctx.img.bbb, ctx.img.sintel3, ctx.img.tos1, ctx.img.edEmo].filter(
    Boolean,
  ) as string[];
  const n = Math.max(6, Math.min(16, count || 8));
  const span = Math.max(6, e0 - s0);
  return Array.from({ length: n }, (_, i) => {
    const sec = Math.round((s0 + ((i + 0.5) / n) * span) * 10) / 10;
    return {
      sec,
      label: mmss(sec),
      path: pool[(i + a.id) % pool.length],
    };
  });
}

function buildMockSkillMarkdown(a: Asset, skill: MockBreakdownSkill, kfs: MockSkillKeyframe[]): string {
  const t = (idx: number) => `[${kfs[Math.min(idx, kfs.length - 1)]?.label ?? "00:12"}]`;
  if (skill.id === "viral-operator") {
    return [
      `## 一、黄金前 3 秒钩子解剖`,
      `- ${t(0)} **高反差视觉开篇**：开场第一帧直接用强环境反差（高饱和主视觉与动态前景横掠）锁住视线，零废话切入核心情境，前 3 秒完播留存抓手极强。`,
      `- ${t(1)} **悬念钩子抛出**：伴随人物第一句核心动作/台词落点，迅速在观众脑海建立「接下来会发生什么」的未完成张力。`,
      ``,
      `## 二、完播率留存机关与情绪心电图`,
      `- ${t(2)} **第一次节奏提速（防划走节点）**：景别从全景骤然切入近景特写，信息密度翻倍，打断匀速疲劳。`,
      `- ${t(4)} **情绪波峰对撞**：冲突正面爆发，音乐与动作卡在重拍上，形成全片收藏与反复回看峰值。`,
      `- ${t(kfs.length - 1)} **余韵留白收束**：不把结局说满，留出评论区讨论开口。`,
      ``,
      `## 三、1:1 可迁移同款翻拍模板脚本`,
      `| 时间锚点 | 景别与运镜设计 | 口播/台词替换模板 | 音效与花字提示 |`,
      `| :--- | :--- | :--- | :--- |`,
      `| ${t(0)} | 大远景低机位缓推 | 「90% 的人第一次看到这个细节都会忽略……」 | 低频氛围音 + 左上极简纪实字标 |`,
      `| ${t(2)} | 肩上近景快速切入 | 抛出核心冲突道具或反常识对比事实 | 呼吸停顿 0.4s 后接干脆硬切 |`,
      `| ${t(5)} | 极特写跟拍动作 | 展示关键反转时刻与高光金句收尾 | 弦乐骤停留白 1 秒引发评论 |`,
    ].join("\n");
  }
  if (skill.id === "art-colorist") {
    return [
      `## 一、电影色板与 DI 调色曲线解析`,
      `- **主色调体系**：暗部压入深青蓝（\`#182432\`，约占 55%），高光与人物肤色/火光保留克制暖琥珀（\`#D88B44\`，约占 25%），点缀高纯度信物色彩（\`#B8332A\`），形成经典冷暖互补胶片反差。`,
      `- ${t(1)} **中间调过渡**：采用柔和 S 型对比曲线，高光滚降（Roll-off）细腻，未出现数码死白溢出。`,
      ``,
      `## 二、构图几何与空间负空间美学`,
      `- ${t(0)} **三分法与大体量负空间**：人物置于画面右下交叉点，上方 2/3 留给压迫感环境肌理，外化孤独处境。`,
      `- ${t(3)} **前景遮挡框式构图**：利用前景虚化器物构成天然画框，纵深感拉满三层空间。`,
      ``,
      `## 三、代表帧 AI 概念生图提示词反推（可直接复制生图）`,
      `- ${t(2)} **关键气氛帧反推**：`,
      `  - **中文描述**：电影宽银幕剧照，冷冽风雪与温暖室内火光冷暖对撞，35mm 变形宽银幕镜头，浅景深，细腻胶片颗粒。`,
      `  - **Prompt**: \`Cinematic 2.39:1 anamorphic film still inspired by "${a.title}", dramatic teal-and-amber split lighting, volumetric atmospheric haze, tactile weathered textures, shallow depth of field, 35mm Cooke anamorphic lens, Kodak Vision3 500T film grain\``,
    ].join("\n");
  }
  return [
    `## 一、客观视听事实与关键帧证据台账`,
    `- ${t(0)} **空间建立镜**：宽画幅远景交代环境基调，主光源自侧逆方向勾勒主体轮廓，画面重心稳健。`,
    `- ${t(2)} **动作与道具细节**：切入中近景，人物手部动作与视线落点形成明确指向，前景与背景景深分离清晰。`,
    `- ${t(4)} **情绪转折切点**：在台词尾音尚未完全落下前提前 6 帧切入反应镜头（L-Cut），真实捕捉微表情变化。`,
    ``,
    `## 二、分镜视听语法拆解表`,
    `| 时间点 | 景别与机位 | 运镜与光色 | 叙事与调度功能 |`,
    `| :--- | :--- | :--- | :--- |`,
    `| ${t(0)} | 大远景 · 平视偏低 | 固定镜头 + 横向环境动势 | 建立世界观尺度与环境压迫感 |`,
    `| ${t(3)} | 近景 · 过肩正反打 | 85mm 浅景深微呼吸手持 | 压缩心理距离，聚焦人物潜台词交锋 |`,
    `| ${t(kfs.length - 2)} | 特写 · 局部信物 | 缓慢推进 + 侧逆轮廓高光 | 完成核心叙事锚点确认与情绪蓄力 |`,
    ``,
    `## 三、正反证叙事推演与创作启发`,
    `- **核心论断**（置信度：高）：导演通过克制的台词留白与高反差冷暖光区分割（见 ${t(2)} 至 ${t(5)}），将人物内心抉择完全外化为空间走位。`,
    `  - **支撑证据**：${t(3)} 人物停顿转身时恰好跨过冷暖光影交界线，视觉隐喻与剧作节拍严丝合缝。`,
    `  - **反证与边界**：若脱离前半段铺垫单独观看该切点，观众可能仅将其理解为常规物理位移。`,
  ].join("\n");
}

function ensureSeededSkillReports(ctx: MockCtx, a: Asset): MockSkillReport[] {
  if (EMPTY || qs.get("bd") === "none") return skillReportsCache.get(a.id) ?? [];
  if (!skillReportsCache.has(a.id) && (a.id === 128 || a.id === 124 || qs.has("bd"))) {
    const sk = mockSkillsStore[0];
    const s0 = 0;
    const e0 = Math.min(120, a.durS || 120);
    const kfs = buildMockKeyframes(ctx, a, s0, e0, sk.frameCount);
    skillReportsCache.set(a.id, [
      {
        id: `rep-${a.id}-seed`,
        assetId: a.id,
        skillId: sk.id,
        skillName: sk.name,
        skillIcon: sk.icon,
        routeLabel: ctx.getRouteLabel("vision"),
        createdAt: T0 - 8 * MIN,
        rangeStartS: s0,
        rangeEndS: e0,
        keyframes: kfs,
        markdown: buildMockSkillMarkdown(a, sk, kfs),
        conceptImagePath: a.id === 124 ? ctx.img.sintel3 : null,
      },
    ]);
  }
  return skillReportsCache.get(a.id) ?? [];
}

function buildDemoHighlights(a: Asset): HighlightClip[] {
  const max = a.durS && a.durS > 30 ? a.durS : 180;
  const clamp = (x: number) => Math.min(max, x);
  if (a.id === 128 || /Bunny/i.test(a.title)) {
    return [
      {
        id: `hl-${a.id}-1`,
        startS: clamp(38),
        endS: clamp(56),
        title: "治愈开场钩子：大兔子与蓝蝴蝶的清晨邂逅",
        hook: "大兔子蹲在草地上，看着一只蓝色的蝴蝶轻轻落在花瓣边。",
        reason: "暖阳逆光构图与柔和弦乐在 3 秒内建立治愈氛围，极适合做情绪反差开篇。",
        score: 95,
      },
      {
        id: `hl-${a.id}-2`,
        startS: clamp(82),
        endS: clamp(106),
        title: "冲突骤起：树洞松鼠突袭引爆喜剧张力",
        hook: "三只松鼠躲在森林树洞后面，悄悄瞄准那只飞起的蝴蝶。",
        reason: "平静氛围瞬间打破，人物眼神从温柔转为震惊，完播留存曲线最高。",
        score: 92,
      },
      {
        id: `hl-${a.id}-3`,
        startS: clamp(162),
        endS: clamp(194),
        title: "高能反击蒙太奇：森林机关密集卡点",
        hook: "兔子深吸一口气，在森林空地上搭起弹弓准备反击。",
        reason: "快切动作配合鼓点节奏，适合剪成 30 秒高燃喜剧短片。",
        score: 88,
      },
    ];
  }
  if (a.id === 126 || a.id === 122 || /Tears of Steel/i.test(a.title)) {
    return [
      {
        id: `hl-${a.id}-1`,
        startS: clamp(10),
        endS: clamp(32),
        title: "末日倒计时钩子：穹顶实验室最后 40 秒同步",
        hook: "启动穹顶同步！科学团队只剩下最后四十秒窗口。",
        reason: "高密度视效与紧迫台词开场即抓住注意力，信息密度极高。",
        score: 94,
      },
      {
        id: `hl-${a.id}-2`,
        startS: clamp(44),
        endS: clamp(72),
        title: "核心命题金句：改写过去才能阻止机械危机",
        hook: "如果我们不能改写那段过去的记忆，整座城市都会被机械吞没。",
        reason: "软科幻情感内核与硬核机甲画面交织，最具转发讨论度。",
        score: 90,
      },
    ];
  }
  return [
    {
      id: `hl-${a.id}-1`,
      startS: clamp(12),
      endS: clamp(34),
      title: "核心悬念建立：主角道出寻龙动机",
      hook: "我一直在寻找一只小龙，你见过一只龙吗？",
      reason: "人物冲突与情绪钩子在前 3 秒直接抛出，适合作为短视频开篇切片。",
      score: 94,
    },
    {
      id: `hl-${a.id}-2`,
      startS: clamp(72),
      endS: clamp(108),
      title: "情绪转折高潮：屋檐下救起受伤幼龙",
      hook: "过去那个冬天，幼龙蜷缩在屋檐下，右翼有一道刚刚包扎好的裂口。",
      reason: "特写镜头与配乐情绪同步拉满，完播率与互动潜力最高。",
      score: 91,
    },
    {
      id: `hl-${a.id}-3`,
      startS: clamp(132),
      endS: clamp(168),
      title: "高燃动作段落：风雪山脊拔剑追逐",
      hook: "她拔出磨亮的短剑踏入竹林，发誓绝不再让小龙独自面对危险。",
      reason: "画面动势强、视觉奇观集中，适合混剪与预告卡点。",
      score: 86,
    },
  ];
}

function buildDemoCflim(a: Asset, startS: number, endS: number): CflimReport {
  const s0 = Math.max(0, startS);
  const e0 = Math.max(s0 + 18, endS);
  const mid = Math.round((s0 + Math.min(e0, s0 + 36)) / 2);
  const w2End = Math.min(e0, s0 + 36);
  return {
    assetId: a.id,
    model: "Qwen2.5-VL-72B-Instruct",
    createdAt: Date.now(),
    rangeStartS: s0,
    rangeEndS: e0,
    windows: [
      {
        window: { startS: s0, endS: mid },
        observations: [
          `${s0.toFixed(1)}s: 极远景冷色调雪原开场，风雪颗粒自右向左横掠画面，左上角淡入片名花字。`,
          `${(s0 + 6.4).toFixed(1)}s: 主角拄杖走入画面黄金分割点，斗篷边缘结霜细节清晰。`,
          `${(s0 + 12.6).toFixed(1)}s: 切至面部近景，嘴唇干裂，目光向画外右上方停顿约 1.2 秒。`,
        ],
        cameraAndEditing: [
          "景别递进：大远景（交代严酷环境）→ 中景跟拍 → 近景主观视线切出，3 个镜头完成空间与人物锚定。",
          "运镜与节奏：首镜采用低机位缓慢横摇，平均镜长 5.8 秒，营造孤独压抑的叙事基调。",
        ],
        characterEvidence: [
          "人物步态沉重但握杖指节用力，表明体力濒临透支但目标感极强。",
          "视线抬起时瞳孔微缩，暗示前方出现预期之外的地标或威胁。",
        ],
        narrativeHypotheses: [
          {
            claim: "主角正在独自深入无人险境追寻失散的重要伙伴",
            support: ["单人远行装备磨损严重", "不顾暴风雪逆风向高海拔区域行进"],
            counterevidence: ["尚未出现明确被追寻对象的信物画面"],
            alternative: "主角可能正在逃离身后聚落的追捕而非主动搜寻",
            confidence: 0.84,
          },
        ],
        uncertainties: ["远处山脊黑影受风雪遮挡，暂无法确认是建筑哨所还是巨型生物轮廓。"],
      },
      {
        window: { startS: mid, endS: w2End },
        observations: [
          `${mid.toFixed(1)}s: 室内暖色火光与门外冷蓝风雪形成强烈冷暖色温对撞。`,
          `${(mid + 5.2).toFixed(1)}s: 桌面特写出现破损的红色鳞片信物，景深虚化处卫兵手按剑柄。`,
        ],
        cameraAndEditing: [
          "正反打轴线保持在门口火盆连线一侧，越轴前用道具特写作为视觉缓冲。",
          "剪辑点卡在风雪声骤停的静默帧上，强化对话张力。",
        ],
        characterEvidence: [
          "卫兵身体后倾半步但未拔剑，体现戒备中带着同情的复杂态度。",
        ],
        narrativeHypotheses: [
          {
            claim: "哨所卫兵知晓高地古城的秘密但忌惮某种禁忌而不愿明说",
            support: ["听到关键词后眼神立刻回避火光", "手部防卫动作先紧后松"],
            counterevidence: ["台词仍给出了往北方高地行进的方向指引"],
            alternative: "卫兵只是因久居边哨对外来者保持本能警惕",
            confidence: 0.78,
          },
        ],
        uncertainties: [],
      },
    ],
  };
}

/** &ltask：打开时就有一个转换在跑，停在 37%（截图用） */
let demoTask = false;
function startDemoTask(ctx: MockCtx) {
  if (demoTask || !qs.has("ltask")) return;
  demoTask = true;
  const t = { id: 499, kind: "convert", title: "Sintel · 完整版短片 → ProRes 422", assetId: 124, pct: 37, st: "run" as const };
  ctx.state.tasks.set(t.id, t);
  ctx.emit({ type: "task", task: t });
}

/* ---------------- 命令 ---------------- */

export const libraryHandlers: Record<string, MockHandler> = {
  // 取消后台任务（task_cmds.rs task_cancel）：跑着的下一步停下；停住的演示任务（&ltask、&still 时的试运行）直接算取消。已经结束的回 false
  task_cancel: ({ id }, ctx) => {
    if (live.has(id)) {
      live.set(id, true);
      return true;
    }
    const t = ctx.state.tasks.get(id);
    if (!t || t.st !== "run") return false;
    const c = { ...t, st: "cancel" as const, err: "CANCELLED" };
    ctx.state.tasks.set(id, c);
    ctx.emit({ type: "task", task: c });
    return true;
  },
  library_query: ({ q = {} }, ctx) => {
    startDemoTask(ctx);
    const all = [...lib(ctx).values()];
    let L = all;
    if (q.kind) L = L.filter((a) => a.type === q.kind);
    if (q.site) L = L.filter((a) => a.src.toLowerCase() === String(q.site).toLowerCase());
    if (q.format) L = L.filter((a) => a.fmt.toUpperCase() === String(q.format).toUpperCase());
    if (q.days) L = L.filter((a) => a.created_at >= Date.now() - Number(q.days) * DAY);
    for (const t of (q.tags ?? []) as string[]) L = L.filter((a) => a.tags.includes(t));
    const text = String(q.q ?? "").trim();
    if (text) L = L.filter((a) => matches(a, text));
    L = L.sort((a, b) => b.created_at - a.created_at);
    const offset = Number(q.offset ?? 0),
      limit = Math.min(1000, Number(q.limit ?? 200));
    const pageItems = L.slice(offset, offset + limit).map(copy);
    let cueHits: Record<string, CueHit[]> | undefined;
    if (text) {
      const needle = text.toLowerCase();
      cueHits = {};
      for (const a of pageItems) {
        if (!a.has_transcript) continue;
        const cues = DEMO_CUES[a.id] ?? [];
        const hits = cues
          .filter((c) => c.text.toLowerCase().includes(needle))
          .map((c) => ({ assetId: a.id, startS: c.start, endS: c.end, text: c.text }));
        if (hits.length > 0) {
          cueHits[String(a.id)] = hits;
        } else if ((transcripts.get(a.id) ?? "").toLowerCase().includes(needle)) {
          cueHits[String(a.id)] = [{ assetId: a.id, startS: 12, endS: 17, text: transcripts.get(a.id)! }];
        }
      }
    }
    return {
      items: pageItems,
      total: L.length,
      all: all.length,
      sites: counted(all.map((a) => a.src)),
      tags: counted(all.flatMap((a) => a.tags)),
      cueHits,
    };
  },
  library_get: ({ id }, ctx) => {
    const a = lib(ctx).get(Number(id));
    return a ? copy(a) : null;
  },
  library_cues: ({ id, assetId }, ctx): Cue[] => {
    const a = need(ctx, id ?? assetId);
    if (!a.has_transcript) return [];
    return DEMO_CUES[a.id] ?? CUES.map(([, txt], i) => ({ start: i * 7, end: i * 7 + 5, text: txt }));
  },
  ai_get_analysis: ({ id }, ctx): AssetAnalysis => {
    const a = need(ctx, id);
    const preseeded = (qs.has("bd") || a.id === 128 || a.id === 124) && qs.get("bd") !== "none";
    if (preseeded && !analysisCache.has(a.id)) {
      analysisCache.set(a.id, {
        highlights: buildDemoHighlights(a),
        cflim: buildDemoCflim(a, 0, Math.min(120, a.durS || 120)),
      });
    }
    return analysisCache.get(a.id) ?? { highlights: null, cflim: null };
  },
  ai_analyze_highlights: async ({ id }, ctx): Promise<HighlightClip[]> => {
    const a = needFile(ctx, id);
    await runTask(ctx, "ai_highlights", `提炼「${a.title}」高光切片`, a.id, 2200, "AI 高光分析连接超时");
    const clips = buildDemoHighlights(a);
    const prev = analysisCache.get(a.id) ?? { highlights: null, cflim: null };
    analysisCache.set(a.id, { ...prev, highlights: clips });
    return clips;
  },
  ai_analyze_cflim: async ({ id, startS, endS }, ctx): Promise<CflimReport> => {
    const a = needFile(ctx, id);
    const s0 = startS != null ? Number(startS) : 0;
    const e0 = endS != null ? Number(endS) : Math.min(120, a.durS || 120);
    await runTask(ctx, "ai_cflim", `CFLIM 拉片「${a.title}」`, a.id, 2800, "视觉拉片抽帧分析失败");
    const rep = buildDemoCflim(a, s0, e0);
    const prev = analysisCache.get(a.id) ?? { highlights: null, cflim: null };
    analysisCache.set(a.id, { ...prev, cflim: rep });
    return rep;
  },
  ai_export_cflim_md: async ({ id }, ctx) => {
    const a = need(ctx, id);
    await sleep(ctx.still ? 0 : 180);
    return { path: a.path.replace(/\.[^./]+$/, "") + ".cflim.md" };
  },
  acp_generate_image: async ({ prompt, reportId, assetId, id, importToLibrary }, ctx) => {
    const aid = assetId != null ? Number(assetId) : id != null ? Number(id) : undefined;
    const trimmed = String(prompt ?? "").trim();
    if (!trimmed) throw new Error("请输入画面生成提示词");
    await runTask(ctx, "ai_image", "生成视觉概念图", aid, 1800, "生图引擎连接超时");
    const pool = [ctx.img.tos5, ctx.img.sintel3, ctx.img.edPlat, ctx.img.sintel1, ctx.img.bbb];
    const chosen = pool[Math.abs(trimmed.length + (aid ?? 0)) % pool.length];
    let newAssetId: number | null = null;
    if (importToLibrary && aid != null && lib(ctx).has(aid)) {
      const parent = lib(ctx).get(aid)!;
      newAssetId = addChild(ctx, parent, {
        path: chosen,
        fmt: "PNG",
        type: "image",
        title: `${parent.title} · AI 视觉概念图`,
        thumb: chosen,
        width: 1280,
        height: 720,
        bytes: 1.4e6,
      });
    }
    if (aid != null && reportId) {
      const list = skillReportsCache.get(aid) ?? [];
      const rep = list.find((r) => r.id === String(reportId));
      if (rep) rep.conceptImagePath = chosen;
    }
    return {
      path: chosen,
      assetId: newAssetId,
      provider: "acp:codex",
      routeLabel: ctx.getRouteLabel("image"),
    };
  },
  skills_list: () => mockSkillsStore.map((s) => ({ ...s })),
  skills_save: ({ skill }) => {
    const incoming = (skill ?? {}) as Partial<MockBreakdownSkill>;
    const name = String(incoming.name ?? "").trim();
    if (!name) throw new Error("请填写技能角色名称");
    const id = String(incoming.id ?? "").trim() || `custom-${Date.now()}`;
    const factory = factorySkills().find((f) => f.id === id);
    const saved: MockBreakdownSkill = {
      id,
      name,
      icon: String(incoming.icon ?? (factory?.icon || "✨")).trim() || "✨",
      tagline: String(incoming.tagline ?? "").trim(),
      category: String(incoming.category ?? (factory?.category || "自定义")).trim() || "自定义",
      builtin: Boolean(factory),
      modified: Boolean(factory),
      frameCount: Math.max(6, Math.min(16, Number(incoming.frameCount || 8))),
      includeTranscript: incoming.includeTranscript !== false,
      systemPrompt: String(incoming.systemPrompt ?? ""),
      promptTemplate: String(incoming.promptTemplate ?? SHARED_MOCK_TPL),
      outputGuide: String(incoming.outputGuide ?? ""),
    };
    const idx = mockSkillsStore.findIndex((s) => s.id === id);
    if (idx >= 0) mockSkillsStore[idx] = saved;
    else mockSkillsStore = [...mockSkillsStore, saved];
    return mockSkillsStore.map((s) => ({ ...s }));
  },
  skills_delete: ({ id }) => {
    const target = String(id ?? "");
    if (factorySkills().some((f) => f.id === target)) {
      throw new Error("内置大师角色技能不可删除；若修改过提示词，可点击「恢复默认」还原出厂设定");
    }
    mockSkillsStore = mockSkillsStore.filter((s) => s.id !== target);
    return mockSkillsStore.map((s) => ({ ...s }));
  },
  skills_reset: ({ id }) => {
    const target = String(id ?? "");
    const factory = factorySkills().find((f) => f.id === target);
    if (factory) {
      mockSkillsStore = mockSkillsStore.map((s) => (s.id === target ? { ...factory } : s));
    }
    return mockSkillsStore.map((s) => ({ ...s }));
  },
  skills_get_reports: ({ id, assetId }, ctx) => {
    const a = need(ctx, id ?? assetId);
    return ensureSeededSkillReports(ctx, a).map((r) => ({
      ...r,
      keyframes: r.keyframes.map((k) => ({ ...k })),
    }));
  },
  skills_run: async ({ id, assetId, skillId, startS, endS, start, end }, ctx) => {
    const a = needFile(ctx, id ?? assetId);
    const sk = mockSkillsStore.find((s) => s.id === String(skillId)) ?? mockSkillsStore[0];
    const s0 = Math.max(0, Number(startS ?? start ?? 0));
    const e0 = Math.max(s0 + 6, Number(endS ?? end ?? (a.durS || 120)));

    const tid = ++taskSeq;
    liveStart(tid);
    const phases: [number, string][] = [
      [12, "正在按时间窗抽取高清关键帧…"],
      [28, "正在对齐本片台词时间轴与角色提示词…"],
      [58, "正在通过拉片模型深度拆解画面与叙事…"],
      [92, "正在归档拉片报告与关键帧索引…"],
      [100, "深度拉片报告已生成"],
    ];
    for (const [pct, note] of phases) {
      await sleep(ctx.still ? 0 : 360);
      if (liveCancelled(tid)) {
        const cancelled = { id: tid, kind: "ai_skill", title: `${sk.name} · ${a.title}`, assetId: a.id, pct, st: "cancel" as const, err: "CANCELLED" };
        ctx.state.tasks.set(tid, cancelled);
        ctx.emit({ type: "task", task: cancelled });
        throw new Error("CANCELLED");
      }
      if (pct >= 100) liveEnd(tid);
      const st = pct >= 100 ? ("ok" as const) : ("run" as const);
      const t = { id: tid, kind: "ai_skill", title: `${sk.name} · ${a.title}`, assetId: a.id, pct, st, note };
      ctx.state.tasks.set(tid, t);
      ctx.emit({ type: "task", task: t });
    }

    const kfs = buildMockKeyframes(ctx, a, s0, e0, sk.frameCount);
    const rep: MockSkillReport = {
      id: `rep-${a.id}-${Date.now()}`,
      assetId: a.id,
      skillId: sk.id,
      skillName: sk.name,
      skillIcon: sk.icon,
      routeLabel: ctx.getRouteLabel("vision"),
      createdAt: Date.now(),
      rangeStartS: s0,
      rangeEndS: e0,
      keyframes: kfs,
      markdown: buildMockSkillMarkdown(a, sk, kfs),
      conceptImagePath: null,
    };
    const prev = ensureSeededSkillReports(ctx, a);
    skillReportsCache.set(a.id, [rep, ...prev].slice(0, 30));
    return { ...rep, keyframes: rep.keyframes.map((k) => ({ ...k })) };
  },
  skills_update_report: ({ assetId, id, reportId, markdown }, ctx) => {
    const a = need(ctx, assetId ?? id);
    const list = ensureSeededSkillReports(ctx, a);
    const rep = list.find((r) => r.id === String(reportId));
    if (!rep) throw new Error("未找到对应的拉片报告");
    rep.markdown = String(markdown ?? "");
    return { ...rep, keyframes: rep.keyframes.map((k) => ({ ...k })) };
  },
  skills_delete_report: ({ assetId, id, reportId }, ctx) => {
    const a = need(ctx, assetId ?? id);
    const next = ensureSeededSkillReports(ctx, a).filter((r) => r.id !== String(reportId));
    skillReportsCache.set(a.id, next);
    return next.map((r) => ({ ...r, keyframes: r.keyframes.map((k) => ({ ...k })) }));
  },
  skills_export_md: async ({ assetId, id, reportId }, ctx) => {
    const a = need(ctx, assetId ?? id);
    const list = ensureSeededSkillReports(ctx, a);
    const rep = list.find((r) => r.id === String(reportId)) ?? list[0];
    await sleep(ctx.still ? 0 : 160);
    const safeTitle = a.title.replace(/[<>:"/\\|?*]+/g, "_").trim() || "video";
    const safeSkill = (rep?.skillName ?? "深度拉片").replace(/[<>:"/\\|?*]+/g, "_").trim();
    return { path: `/Users/demo/Downloads/${safeTitle} - ${safeSkill}.md` };
  },
  library_tags: ({ id, add, remove }, ctx) => {
    const a = need(ctx, id);
    if (remove) a.tags = a.tags.filter((t) => t !== remove);
    else if (add && !a.tags.includes(add)) a.tags = [...a.tags, add];
    ctx.emit({ type: "library" });
    return [...a.tags];
  },
  library_remove: ({ id }, ctx) => {
    need(ctx, id);
    lib(ctx).delete(Number(id));
    gone.add(Number(id));
    ctx.emit({ type: "library" });
  },
  library_trash: async ({ id }, ctx) => {
    need(ctx, id);
    await sleep(ctx.still ? 0 : 200);
    lib(ctx).delete(Number(id));
    gone.add(Number(id));
    ctx.emit({ type: "library" });
  },
  library_share: async ({ id }, ctx) => {
    const a = needFile(ctx, id);
    await runTask(ctx, "share", `把「${a.title}」发给 AI`, a.id, 2400, "没能整理好文字稿");
    return { copied: true, dir: `/Users/demo/Library/Caches/Captae/share/${a.id}`, frames: 12, transcript: transcripts.has(a.id) ? "subtitles" : "whisper" };
  },
  library_frames: async ({ id, n = 10 }, ctx) => {
    const a = needFile(ctx, id);
    if (!a.durS) throw new Error("不知道这个视频有多长");
    await sleep(ctx.still ? 0 : 450);
    // 演示：没有真的抽帧，用几张剧照轮着当画面
    const pool = [a.thumb, ctx.img.tos1, ctx.img.sintel1, ctx.img.edEmo, ctx.img.bbb, ctx.img.tos5, ctx.img.edPlat, ctx.img.sintel3].filter(Boolean) as string[];
    return Array.from({ length: Math.max(1, Math.min(30, Number(n))) }, (_, k) => pool[(k * 3 + a.id) % pool.length]);
  },
  library_waveform: async ({ id, n = 48 }, ctx) => {
    const a = needFile(ctx, id);
    await sleep(ctx.still ? 0 : 260);
    return peaks(a.id, Math.max(8, Math.min(400, Number(n))), /播客|podcast/i.test(a.title));
  },
  subtitle_tracks: async ({ id }, ctx): Promise<SubInfo> => {
    const a = need(ctx, id);
    await sleep(ctx.still ? 0 : 650);
    const tracks = a.src === "YouTube" ? YT_TRACKS : a.src === "哔哩哔哩" ? BILI_TRACKS : [];
    return { tracks, err: null, hasAudio: a.exists && (a.type === "video" || a.type === "audio") && !silent.has(a.id), whisper: WHISPER, canBurn: true };
  },
  pick_audio_file: async () => {
    await sleep(300);
    return "/Users/demo/Music/背景音乐 · 夏天.m4a";
  },
  task_convert: async ({ id, format, height }, ctx) => {
    const a = needFile(ctx, id);
    const f = String(format);
    const ext = EXT[f.toLowerCase()] ?? f.toLowerCase();
    const stem = a.path.replace(/\.[^./]+$/, "");
    const same = a.path.toLowerCase().endsWith("." + ext);
    const path = `${stem}${same ? " (转换)" : ""}.${ext}`;
    await runTask(ctx, "convert", `${a.title} → ${f}`, a.id, f.startsWith("ProRes") ? 4200 : 2600);
    const audio = ["mp3", "m4a", "flac", "wav"].includes(ext);
    const h = height && a.height && a.height > height ? Number(height) : a.height;
    const w = h && a.width && a.height ? Math.round((a.width * h) / a.height / 2) * 2 : a.width;
    const nid = addChild(ctx, a, {
      path,
      fmt: ext.toUpperCase(),
      type: audio ? "audio" : a.type,
      width: audio ? null : w,
      height: audio ? null : h,
      thumb: audio ? null : a.thumb,
      bytes: f.startsWith("ProRes") ? a.bytes * 18 : audio ? (a.durS ?? 60) * 24e3 : a.bytes * 0.8,
    });
    return { path, assetId: nid };
  },
  task_subtitle: async ({ id, opts = {}, burn }, ctx) => {
    const a = needFile(ctx, id);
    const fmt = String(opts.format ?? "srt").toLowerCase();
    const lang = opts.language || (opts.source === "whisper" ? "zh" : "en");
    await runTask(ctx, "subtitle", `${a.title} 的字幕`, a.id, burn ? 5200 : opts.source === "whisper" ? 4200 : 1800, "没能下载字幕：HTTP Error 429");
    const path = a.path.replace(/\.[^./]+$/, "") + `.${lang}.${fmt}`;
    const preview = opts.bilingual
      ? CUES.map(([tcStr, zhTxt]) => [tcStr, `${zhTxt} / [EN] ${zhTxt}`] as [string, string])
      : CUES;
    a.has_transcript = true;
    if (!DEMO_CUES[a.id]) {
      DEMO_CUES[a.id] = TRANSCRIBED_FALLBACK_CUES[a.id] ?? CUES.map(([, txt], i) => ({ start: i * 7, end: i * 7 + 5, text: txt }));
    }
    transcripts.set(a.id, DEMO_CUES[a.id].map((c) => c.text).join(" "));
    const r: Record<string, unknown> = { path, source: opts.source === "whisper" ? "whisper" : "platform", language: lang, cues: DEMO_CUES[a.id].length, preview };
    if (burn) {
      const bpath = a.path.replace(/\.[^./]+$/, "") + " (字幕).mp4";
      r.burned = bpath;
      r.burnedId = addChild(ctx, a, { path: bpath, fmt: "MP4", type: "video" });
    } else {
      ctx.emit({ type: "library" });
    }
    return r;
  },
  task_trim: async ({ id, opts = {} }, ctx) => {
    const a = needFile(ctx, id);
    const len = Math.max(0.1, Number(opts.end) - Number(opts.start));
    await runTask(ctx, "trim", `${a.title} 片段`, a.id, opts.precise ? 3200 : 1600);
    const ext = a.path.split(".").pop() ?? "mp4";
    const path = a.path.replace(/\.[^./]+$/, "") + ` 片段.${ext}`;
    const nid = addChild(ctx, a, { path, fmt: a.fmt, type: a.type, durS: len, bytes: (a.bytes * len) / Math.max(1, a.durS ?? len) });
    return { path, assetId: nid };
  },
  task_concat: async ({ ids }, ctx) => {
    const L = (ids as number[]).map((i) => needFile(ctx, i));
    if (L.length < 2) throw new Error("至少选两段视频");
    const bad = L.find((a) => a.type !== "video");
    if (bad) throw new Error(`「${bad.title}」不是视频，只能拼接视频`);
    await runTask(ctx, "concat", `拼接 ${L.length} 段视频`, L[0].id, 3600);
    const path = L[0].path.replace(/\.[^./]+$/, "") + " (拼接).mp4";
    const nid = addChild(ctx, L[0], {
      path,
      fmt: "MP4",
      type: "video",
      title: `${L[0].title} 等 ${L.length} 段`,
      durS: L.reduce((s, a) => s + (a.durS ?? 0), 0),
      bytes: L.reduce((s, a) => s + a.bytes, 0),
    });
    return { path, assetId: nid };
  },
  library_import_files: ({ paths = [] }, ctx): Asset[] => {
    return importMockLocalFiles(ctx, Array.isArray(paths) ? (paths as string[]) : []);
  },
  pick_import_files: async (_args, ctx): Promise<Asset[]> => {
    await sleep(ctx.still ? 0 : 240);
    return importMockLocalFiles(ctx, [`/Users/demo/Movies/桌面实拍素材_${ctx.state.libraryCount + 1}.mov`]);
  },
  copy_files_clipboard: ({ paths = [] }): number => {
    return (Array.isArray(paths) ? paths : []).filter((p) => typeof p === "string" && p.trim().length > 0).length;
  },
  start_native_file_drag: ({ paths = [] }): boolean => {
    return (Array.isArray(paths) ? paths : []).some((p) => typeof p === "string" && p.trim().length > 0);
  },
  library_save_cues: ({ id, cues = [] }, ctx) => {
    const a = need(ctx, id);
    const list: Cue[] = (Array.isArray(cues) ? cues : [])
      .map((c: Cue) => ({
        start: Number(c.start) || 0,
        end: Number(c.end) || 0,
        text: String(c.text ?? ""),
      }))
      .filter((c) => c.text.trim().length > 0);
    DEMO_CUES[a.id] = list;
    const joined = list.map((c) => c.text).join(" ");
    if (joined) transcripts.set(a.id, joined);
    else transcripts.delete(a.id);
    a.has_transcript = list.length > 0;
    ctx.emit({ type: "library" });
    return { saved: list.length };
  },
  task_burn_ass: async (args, ctx) => {
    const a = needFile(ctx, Number(args.id));
    const cues = Array.isArray(args.cues) ? (args.cues as Cue[]) : undefined;
    if (cues && cues.length > 0) {
      DEMO_CUES[a.id] = cues;
      transcripts.set(a.id, cues.map((c) => c.text).join(" "));
      a.has_transcript = true;
    }
    const ass = String(args.assContent ?? args.ass_content ?? "");
    if (!ass.trim() && (!cues || cues.length === 0)) {
      throw new Error("缺少可压制的 ASS 字幕内容");
    }
    await runTask(ctx, "subtitle", `压制双语硬字幕 · ${a.title}`, a.id, 3000, "硬件字幕压制失败");
    const burned = a.path.replace(/\.[^./]+$/, "") + " (字幕).mp4";
    const burnedId = addChild(ctx, a, { path: burned, fmt: "MP4", type: "video" });
    return { path: burned, assetId: burnedId, burned, burnedId };
  },
  save_export_file: async (args, ctx) => {
    await sleep(ctx.still ? 0 : 160);
    const rawName = String(args.filename || "sdown-export.png").split(/[\\/]/).pop() || "sdown-export.png";
    const cleanName = rawName.replace(/[<>:"/\\|?*]+/g, "_").trim() || "sdown-export.png";
    return { path: `/Users/demo/Downloads/${cleanName}` };
  },
  probe_url_quick: async ({ raw }, ctx) => {
    const cleanUrl = extractMockUrl(String(raw ?? ""));
    if (!cleanUrl) throw new Error("未识别到有效的网页或媒体链接");
    const timestampSec = parseMockUrlTimestamp(cleanUrl);
    const baseClean = stripMockTimestamp(cleanUrl);
    const existing = [...lib(ctx).values()].find(
      (a) => a.exists && (a.url === cleanUrl || a.page === cleanUrl || a.url === baseClean || a.page === baseClean),
    );
    await sleep(ctx.still ? 0 : 260);
    const u = cleanUrl.toLowerCase();
    const isBili = u.includes("bilibili.com") || u.includes("b23.tv");
    const isDouyin = u.includes("douyin.com");
    const isXhs = u.includes("xiaohongshu.com") || u.includes("xhslink.com");
    return {
      normalizedUrl: cleanUrl,
      timestampSec,
      existingAsset: existing ? copy(existing) : null,
      title:
        existing?.title ??
        (isBili
          ? "Sintel · 完整版短片 (4K 杜比视界)"
          : isDouyin
            ? "横断山脉雪峰日照金山 · 4K 航拍实录"
            : isXhs
              ? "桌面极简剪辑工作台搭建与灯光布景分享"
              : "Big Buck Bunny · 60fps 4K"),
      thumb: existing?.thumb ?? (isBili ? ctx.img.sintel1 : isDouyin ? ctx.img.sintel3 : isXhs ? ctx.img.tos5 : ctx.img.bbb),
      duration: existing?.durS ?? (isBili ? 888 : isDouyin ? 58 : isXhs ? 96 : 634),
      uploader: existing?.uploader || (isBili ? "Blender 基金会" : isDouyin ? "星球地理影像" : isXhs ? "造物设计志" : "Blender"),
      site: existing?.src || (isBili ? "哔哩哔哩" : isDouyin ? "抖音" : isXhs ? "小红书" : "YouTube"),
      estSizeMb: existing ? Math.max(1, Math.round((existing.bytes / 1_048_576) * 10) / 10) : isBili ? 312 : isDouyin ? 34.5 : 186,
    };
  },
  idle_index_status: (_args, ctx) => {
    const media = [...lib(ctx).values()].filter((a) => (a.type === "video" || a.type === "audio") && a.exists);
    const indexed = media.filter((a) => a.has_transcript).length;
    const enabled = (ctx.state.settings as Record<string, unknown>).idleAutoIndex !== false;
    return {
      enabled,
      indexed,
      total: media.length,
      runningId: null,
      runningTitle: null,
    };
  },
};

const ALLOWED_MOCK_IMPORT_EXTS = new Set([
  "mp4",
  "mov",
  "mkv",
  "webm",
  "m4v",
  "avi",
  "ts",
  "mp3",
  "m4a",
  "flac",
  "wav",
  "ogg",
  "aac",
  "jpg",
  "jpeg",
  "png",
  "webp",
  "avif",
  "gif",
  "srt",
  "vtt",
  "ass",
]);

function importMockLocalFiles(ctx: MockCtx, rawPaths: string[]): Asset[] {
  const imported: Asset[] = [];
  for (const raw of rawPaths) {
    const p = String(raw ?? "").trim();
    if (!p) continue;
    const ext = (p.split(".").pop() ?? "").toLowerCase();
    if (!ALLOWED_MOCK_IMPORT_EXTS.has(ext)) continue;
    const existing = [...lib(ctx).values()].find((x) => x.path === p);
    if (existing) {
      imported.push(copy(existing));
      continue;
    }
    const id = ++ctx.state.libraryCount;
    const fileName = p.split(/[\\/]/).pop() ?? `local-${id}.${ext}`;
    const stem = fileName.replace(/\.[^.]+$/, "");
    const isAudio = ["mp3", "m4a", "flac", "wav", "ogg", "aac"].includes(ext);
    const isImage = ["jpg", "jpeg", "png", "webp", "avif", "gif"].includes(ext);
    const isSub = ["srt", "vtt", "ass"].includes(ext);
    const type: Asset["type"] = isAudio ? "audio" : isImage ? "image" : isSub ? "subtitle" : "video";
    const a = make({
      id,
      type,
      title: stem,
      src: "本地",
      path: p,
      fmt: ext.toUpperCase(),
      width: type === "video" || type === "image" ? 1920 : null,
      height: type === "video" || type === "image" ? 1080 : null,
      durS: type === "video" || type === "audio" ? 128 : null,
      bytes: type === "video" ? 46e6 : type === "audio" ? 8.5e6 : type === "image" ? 920e3 : 24e3,
      thumb: type === "video" ? ctx.img.sintel1 : type === "image" ? ctx.img.tos5 : null,
      ago: 0,
      exists: true,
    });
    lib(ctx).set(id, a);
    imported.push(copy(a));
  }
  ctx.emit({ type: "library" });
  return imported;
}

function extractMockUrl(raw: string): string | null {
  const m = raw.match(/https?:\/\/[^\s\u3000<>[\]()（）【】「」『』《》“”‘’，。！？；：、]+/i);
  if (!m) return null;
  return m[0].replace(/[.,;:!?)\]}"'，。！？；：、】）」』》]+$/g, "") || null;
}

function parseMockTimestampToken(token: string): number | null {
  const s = token.trim().toLowerCase();
  if (!s) return null;
  const numStr = s.endsWith("s") && !/[hm:]/.test(s) ? s.slice(0, -1) : s;
  if (/^\d+(\.\d+)?$/.test(numStr)) return Math.floor(Number(numStr));
  if (s.includes(":")) {
    const parts = s.split(":").map(Number);
    if (parts.some((x) => !isFinite(x))) return null;
    if (parts.length === 2) return Math.floor(parts[0] * 60 + parts[1]);
    if (parts.length === 3) return Math.floor(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  }
  const hm = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?$/);
  if (hm && (hm[1] || hm[2] || hm[3]) && /[hms]/.test(s)) {
    return (Number(hm[1] || 0) * 3600) + (Number(hm[2] || 0) * 60) + Math.floor(Number(hm[3] || 0));
  }
  return null;
}

function parseMockUrlTimestamp(urlStr: string): number | null {
  try {
    const u = new URL(urlStr);
    for (const k of ["t", "start", "time_continue"]) {
      const v = u.searchParams.get(k);
      if (v) {
        const sec = parseMockTimestampToken(v);
        if (sec != null) return sec;
      }
    }
    if (u.hash) {
      const hash = u.hash.replace(/^#/, "");
      for (const pair of hash.split("&")) {
        const [k, v] = pair.split("=");
        if ((k === "t" || k === "start") && v) {
          const sec = parseMockTimestampToken(v);
          if (sec != null) return sec;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function stripMockTimestamp(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    u.searchParams.delete("t");
    u.searchParams.delete("start");
    u.searchParams.delete("time_continue");
    u.hash = "";
    return u.toString();
  } catch {
    return urlStr;
  }
}
