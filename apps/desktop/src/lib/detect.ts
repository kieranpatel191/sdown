// 输入框里的链接识别：粘贴后马上告诉用户这是什么、会怎么下。只用来显示，真正的判断在后端（detect.rs）。
import { t, tAny } from "@/i18n";
import { host } from "./format";

export type LinkKind = "page" | "hls" | "dash" | "file";
export type Detected = {
  /** 补全了 https:// 的网址，加任务时用它 */
  url: string;
  host: string;
  kind: LinkKind;
  /** 「YouTube 视频」「MP4 文件」（按当前语言，detect 时生成） */
  label: string;
  /** 一句说明：会怎么下 */
  note: string;
  /** 站点代号，给 SiteIcon 用 */
  site?: string;
  /** 这一次还不支持（视频号），不让提交 */
  unsupported?: boolean;
};

/** [域名, 显示名, 站点代号]。显示名是存下来的原文（中文站点名在 i18n/sites.ts 里标了），显示时 tAny */
const SITES: [string, string, string][] = [
  ["youtube.com", "YouTube", "youtube"],
  ["youtu.be", "YouTube", "youtube"],
  ["bilibili.com", "哔哩哔哩", "bilibili"],
  ["b23.tv", "哔哩哔哩", "bilibili"],
  ["douyin.com", "抖音", "douyin"],
  ["tiktok.com", "TikTok", "tiktok"],
  ["x.com", "X", "x"],
  ["twitter.com", "X", "x"],
  ["instagram.com", "Instagram", "instagram"],
  ["vimeo.com", "Vimeo", "vimeo"],
  ["xiaohongshu.com", "小红书", "xiaohongshu"],
  ["rednote.com", "小红书", "xiaohongshu"],
  ["xhslink.com", "小红书", "xiaohongshu"],
  ["kuaishou.com", "快手", "kuaishou"],
  ["weibo.com", "微博", "weibo"],
];

const NAMES: Record<string, string> = Object.fromEntries(SITES.map(([, n, k]) => [k, n]));

function siteOf(h: string) {
  return SITES.find(([d]) => h === d || h.endsWith("." + d));
}

/** 支持直接粘贴中文分享文案（小红书 / 抖音 / B站 / 视频号 / 快手口令），自动抽出其中的有效链接 */
export function normalizeUrl(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  let candidate = s;
  if (/\s/.test(s) || !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const m = s.match(/https?:\/\/[^\s\u3000<>\[\]()（）【】「」『』《》“”‘’，。！？；：、]+/i);
    if (m) {
      candidate = m[0].replace(/[.,;:!?)\]\}]+$/, "");
    } else if (/\s/.test(s)) {
      return null;
    }
  }
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) ? candidate : /^[\w-]+(\.[\w-]+)+([/:?#]|$)/.test(candidate) ? "https://" + candidate : null;
  if (!full) return null;
  try {
    const u = new URL(full);
    if (!/^(https?|ftp):$/.test(u.protocol) || !u.hostname.includes(".")) return null;
    return full;
  } catch {
    return null;
  }
}

/** 从多行或混排文本中提取所有有效 HTTP(S) 链接并去重，供多链接批量粘贴使用 */
export function extractUrls(input: string): string[] {
  const re = /https?:\/\/[^\s\u3000<>\[\]()（）【】「」『』《》“”‘’，。！？；：、]+/gi;
  const out: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    const cleaned = m[0].replace(/[.,;:!?)\]\}]+$/, "");
    const norm = normalizeUrl(cleaned);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/** 微信视频号 */
const isChannels = (u: URL) =>
  u.hostname === "channels.weixin.qq.com" ||
  u.hostname === "finder.video.qq.com" ||
  (u.hostname.endsWith("weixin.qq.com") && u.pathname.startsWith("/sph"));

export function detect(input: string): Detected | null {
  const url = normalizeUrl(input);
  if (!url) return null;
  const u = new URL(url);
  const h = u.hostname.replace(/^www\./, "");
  const p = u.pathname.toLowerCase();
  if (isChannels(u)) {
    return {
      url,
      host: h,
      kind: h === "finder.video.qq.com" ? "file" : "page",
      label: "微信视频号",
      note: "可直接解析，也可在左侧「万能捕获」里边播边抓",
      site: "wechat",
    };
  }
  const s = siteOf(h);
  if (s) {
    if (s[2] === "xiaohongshu") {
      return { url, host: h, kind: "page", label: "小红书 笔记", note: "支持无水印视频、高清图集和实况照片", site: s[2] };
    }
    const note =
      s[2] === "douyin"
        ? "支持无水印高清视频和图集"
        : t("会自动选最清晰的版本");
    return { url, host: h, kind: "page", label: t("{site} 视频", { site: tAny(s[1]) }), note, site: s[2] };
  }
  if (p.endsWith(".m3u8")) return { url, host: h, kind: "hls", label: t("在线视频（M3U8）"), note: t("读到以后可以选清晰度，下完存成 MP4") };
  if (p.endsWith(".mpd") || p.endsWith(".ism/manifest")) return { url, host: h, kind: "dash", label: "在线视频（DASH）", note: "高速多线程下载，完成后自动存成 MP4" };
  if (/(^|\.)(pixiv\.net|artstation\.com|deviantart\.com|patreon\.com|fanbox\.cc|danbooru\.donmai\.us|gelbooru\.com|yande\.re|behance\.net|dribbble\.com|zcool\.com\.cn|huaban\.com|lofter\.com|flickr\.com|500px\.com|unsplash\.com|pexels\.com|pinterest\.com|pin\.it|imgur\.com|tumblr\.com|skeb\.jp|mangadex\.org)$/.test(h)) {
    return { url, host: h, kind: "page", label: "图集 / 作品页", note: "自动抓取整套高清原图与动图" };
  }
  if (h === "mp.weixin.qq.com") {
    return { url, host: h, kind: "page", label: "微信公众号图文", note: "自动提取文章里的视频，或批量保存正文高清原图" };
  }
  const m = p.match(/\.(mp4|mov|webm|mkv|mp3|m4a|flac|wav|png|jpe?g|webp|avif|gif)$/);
  if (m) return { url, host: h, kind: "file", label: t("{fmt} 文件", { fmt: m[1].toUpperCase() }), note: t("直接下载，暂停后可以继续") };
  return { url, host: h, kind: "page", label: t("网页"), note: t("会找出网页里的视频") };
}

/** 后端 errors.rs 的 site_name 认得、上面那张表里没有的网站（只给 siteLabel 用：不改输入框的识别和网站图标） */
const MORE: [string, string][] = [
  ["iesdouyin.com", "抖音"],
  ["fb.watch", "Facebook"],
  ["facebook.com", "Facebook"],
  ["twitch.tv", "Twitch"],
  ["weibo.cn", "微博"],
  ["xhslink.com", "小红书"],
  ["rednote.com", "小红书"],
  ["kuaishou.com", "快手"],
  ["reddit.com", "Reddit"],
  ["soundcloud.com", "SoundCloud"],
  ["dailymotion.com", "Dailymotion"],
  ["threads.net", "Threads"],
  ["threads.com", "Threads"],
  ["weixin.qq.com", "微信"],
  ["v.qq.com", "腾讯视频"],
  ["iqiyi.com", "爱奇艺"],
  ["youku.com", "优酷"],
  ["nicovideo.jp", "niconico"],
  ["ixigua.com", "西瓜视频"],
  ["zhihu.com", "知乎"],
  ["acfun.cn", "AcFun"],
  ["mgtv.com", "芒果TV"],
  ["music.163.com", "网易云音乐"],
  ["ximalaya.com", "喜马拉雅"],
  ["patreon.com", "Patreon"],
  ["flickr.com", "Flickr"],
  ["pixiv.net", "pixiv"],
  ["9gag.com", "9GAG"],
  ["imgur.com", "Imgur"],
  ["lemon8-app.com", "Lemon8"],
];

/** 任务来自哪个网站：「YouTube」「哔哩哔哩」「芒果TV」，不认识的显示域名。
 *  返回的是存下来的原文（判断「是不是 YouTube」用它），显示时 tAny(…)。
 *  named：后端在失败信息里给的名字（Failure.site，和那句说法用的是同一个），有就用它。
 *  先按域名认、再按站点代号：后端给抖音的代号是 tiktok（和 TikTok 共用图标），先看代号会在读取时显示成「TikTok」 */
export function siteLabel(plat: string | null | undefined, url: string, named?: string | null): string {
  if (named) return named;
  const h = host(url);
  const s = siteOf(h);
  if (s) return s[1];
  if (plat && NAMES[plat]) return NAMES[plat];
  const m = MORE.find(([d]) => h === d || h.endsWith("." + d));
  return m ? m[1] : h;
}
