// 和后端（crates/captae-core）序列化出来的 JSON 一一对应。
// 后端只加字段、不改旧字段，所以这一轮新加的字段（fail、choose、entries……）都写成可选，旧数据也能显示。

export type JobState = "queue" | "run" | "pause" | "done" | "failed";
export type Phase = "probe" | "pick" | "dl" | "merge" | "post" | "done";
export type Engine = "yt-dlp" | "aria2" | "M3U8" | "N_m3u8DL-RE" | "BBDown" | "gallery-dl" | "web-images";
/** 分片状态：0 还没开始 / 1 正在下载 / 2 已下载 / 3 正在重新下载 / 4 没下载成功 */
export type SegState = 0 | 1 | 2 | 3 | 4;
/** [时间戳毫秒, 文字, 级别] */
export type LogLine = [number, string, "" | "warn" | "err"];
/** M3U8 的一档清晰度 */
export type Variant = { r: string; p: string; b: number; mb: number };

export type ErrorCode =
  | "need_login"
  | "need_verify"
  | "drm"
  | "geo"
  | "blocked"
  | "unavailable"
  | "unsupported"
  | "no_media"
  | "live_upcoming"
  | "live"
  | "rate_limited"
  | "network"
  | "disk"
  | "tool"
  | "unknown";

/** 一次失败：错误码 + 给人看的一句话 + 原文（第一阶段加的，见 errors.rs 的 Failure::to_json） */
/** site：后端说法里用的网站名字（「芒果TV」「哔哩哔哩」），按钮「登录芒果TV」用同一个；认不出的网站没有，界面退回主机名 */
/** reason：同一个错误码下的细分（image_post 图片帖、radio 电台流）；brief：去掉「可以用浏览器插件在网页里下」的短说法（errors.rs）。
 *  message 跟着界面语言变，判断情况用 code、reason，不要看 message 里的字 */
export type Failure = { code: ErrorCode; message: string; raw?: string; action?: string; next?: string; startsAt?: number; site?: string; reason?: string; brief?: string };

/** 播放列表、多视频帖子里的一条（model.rs 的 Entry）。选好以后把 id 传给 choose_entries */
export type Entry = { id: string; title: string; dur?: number | null; thumb?: string | null; url: string; n: number; item?: number };

export type Job = {
  id: number;
  title: string;
  /** 标题还是读取前的占位（「youtube.com · 正在读取标题…」，跟着界面语言变），真标题还没拿到 */
  untitled?: boolean;
  /** 这一次读取信息从什么时候开始（毫秒） */
  probeAt?: number;
  /** 不带协议的地址，显示用 */
  src: string;
  url: string;
  plat?: string;
  eng: Engine;
  fmt: string;
  dur: string;
  thumb?: string;
  audio: boolean;
  /** MB */
  size: number;
  got: number;
  /** MB/s */
  speed: number;
  state: JobState;
  phase: Phase;
  pri: number;
  /** 用户手动开始的，不排队 */
  boost: boolean;
  err?: string;
  when?: string;
  doneAt?: number;
  log: LogLine[];
  segs?: SegState[];
  tries?: number[];
  vars?: Variant[];
  vIdx: number;
  /** 清晰度倒计时结束的时刻（毫秒） */
  pickUntil?: number;
  /** 合并 / 后处理进度 0–100 */
  merge: number;
  path?: string;
  assetId?: number;
  fail?: Failure;
  /** 播放列表 / 多视频帖子：停在 state=pause、phase=probe，等用户选条目 */
  choose?: boolean;
  entries?: Entry[];
  /** 这个视频属于哪个播放列表（YouTube watch?v=…&list=…，默认只下这一个）。B 站分 P：index 是第几 P，count 是一共几 P（读不到就没有） */
  playlist?: { id: string; url: string; count?: number; index?: number };
  /** 读取时认出来是正在进行的直播，而且要从现在开始录（record_live） */
  live?: boolean;
  /** 录直播（model.rs 的 Rec）：since 开始录的时刻；until 停下的时刻；secs 录了几秒（整理好以后才有）；
   *  stopping 点了「停止并保存」、正在保存；interrupted 录制被中断（Captae 退出时还在录，下次打开才整理好） */
  rec?: { since: number; until?: number; raw?: string; out?: string; secs?: number; stopping?: boolean; interrupted?: boolean; max?: number; full?: boolean };
  /** 网站要求放慢（rate_limited）时，什么时候自动重试（毫秒） */
  retryAt?: number;
  /** 从哪台手机加的（手机名，「iPhone」）：任务行上写「来自 iPhone」（crates/captae-remote，model.rs 的 from） */
  from?: string;
};

export type Settings = {
  concurrency: number;
  threads: number;
  clipboard: boolean;
  mcpOn: boolean;
  adv: boolean;
  toolsOff: string[];
  pickSeconds: number;
  whisperModel: string;
  llmBaseUrl: string;
  llmModel: string;
  llmApiKey: string;
  ytdlpPath: string;
  ffmpegPath: string;
  aria2Path?: string;
  pythonPath: string;
  ytdlpUseAria2?: boolean;
  saveDir: string;
  browser: string;
  jsRuntimePath?: string;
  autoUpdate?: boolean;
  /** sdown 应用自身是否自动后台下载更新 */
  appAutoUpdate?: boolean;
  /** 新下载入库素材是否自动归入已有 AI 分类 */
  aiAutoCategorize?: boolean;
  /** AI 归类时对简介较少的素材是否附上封面 */
  aiSendCovers?: boolean;
  proxyMode?: "system" | "none" | "manual";
  proxyUrl?: string;
  /** 也读取浏览器里的登录状态（yt-dlp --cookies-from-browser）：空 = 不读；chrome / safari / edge / brave / firefox / vivaldi / opera / chromium */
  cookiesFromBrowser?: string;
  /** 界面语言：空 = 跟随系统；zh-CN / en / zh-TW / ja / ko / es / fr / de（i18n/index.ts 的 LANGS） */
  language?: string;
  /** 全局限速（KB/s），0 表示不限速 */
  speedLimitKbps?: number;
  /** 默认内嵌软字幕 / 弹幕 */
  embedSubs?: boolean;
  /** 默认嵌入章节 */
  embedChapters?: boolean;
  /** SponsorBlock："" | "mark" | "remove" */
  sponsorblock?: string;
  /** 直播从开播起点录 */
  liveFromStart?: boolean;
  /** 优先使用 N_m3u8DL-RE 处理 DASH 与复杂流媒体 */
  useRe?: boolean;
  /** 哔哩哔哩优先使用 BBDown 高规格引擎 */
  useBbdown?: boolean;
  /** 图集站优先使用 gallery-dl */
  useGalleryDl?: boolean;
  /** YouTube PO Token 服务地址（bgutil） */
  potServerUrl?: string;
  /** 自定义 yt-dlp 参数 */
  extraYtdlpArgs?: string;
  /** 下载后 Shell 钩子命令 */
  postHookCmd?: string;
  /** AI 接入提供商标识 */
  llmProvider?: string;
  /** 当前模型是否支持视觉看图 / 拉片 */
  llmVision?: boolean;
  /** 当前模型是否开启深度思考模式 */
  llmThinking?: boolean;
  /** 复制链接后自动静默加入下载队列 */
  clipAutoAdd?: boolean;
  /** 自动静默入队默认执行的预设名称 */
  clipDefaultPreset?: string;
  /** 空闲时自动静默识别视频台词建立索引 */
  idleAutoIndex?: boolean;
  /** 关闭主窗口时驻留在顶部菜单栏（macOS） */
  closeToTray?: boolean;
  /** 默认下载完成后自动动作 */
  postDownloadAction?: string;
  /** 下载/入库后自动字幕策略：bilingual（自动中英双语）/ orig（仅原声）/ off（关闭） */
  subtitleAutoMode?: string;
  /** 播放器默认字幕显示模式：zh-en / en-zh / zh / en / orig / off */
  subtitleDisplayMode?: string;
  /** 字幕翻译引擎来源：auto / local / ai */
  subtitleTranslateEngine?: string;
  /** 内置离线翻译小模型 ID：hunyuan-mt-7b / translategemma-4b / hy-mt-1.8b */
  localLlmModel?: string;
  /** 后台双语翻译完成后自动无损写入原 MP4/MKV 软字幕轨 */
  subtitleAutoEmbedMp4?: boolean;
};

export type LocalLlmModelItem = {
  id: string;
  name: string;
  tagline: string;
  badge: string;
  sizeLabel: string;
  ramLabel: string;
  speedHint: string;
  approxBytes: number;
  recommended: boolean;
  installed: boolean;
  active: boolean;
  fileBytes: number;
};

export type LocalLlmStatus = {
  binaryReady: boolean;
  binaryPath: string | null;
  selectedModel: string;
  runningModel: string | null;
  installedCount: number;
  translationReady?: boolean;
  models: LocalLlmModelItem[];
};

/** 浏览器插件发现的资源 */
export type Sniffed = {
  t: string;
  m: string;
  host: string;
  url: string;
  /** 图标：list(m3u8) / film / music / image */
  i: string;
  page_url: string;
  page_title: string;
  size?: number | null;
  content_type?: string | null;
  variants: string[];
  headers: Record<string, string>;
  at: number;
};

export type Preset = { name: string; steps: string[]; agent: boolean; dir?: string };

export type AddRequest = {
  url: string;
  quality?: string | null;
  format?: string | null;
  audio_only?: boolean;
  preset?: string | null;
  output_dir?: string | null;
  page_url?: string | null;
  page_title?: string | null;
  headers?: Record<string, string>;
  from_sniff?: boolean;
  origin?: string;
  /** 正在进行的直播：从现在开始录（失败码 live 的「从现在开始录」按钮用；字段名等第一阶段日志确认） */
  record_live?: boolean;
  /** 浏览器插件带来的 cookies（chrome.cookies.getAll 的结果）和 User-Agent。只给这一次下载用，桌面端界面自己不用 */
  cookies?: unknown[];
  user_agent?: string | null;
  clip_range?: string | null;
  section?: { start: number; end?: number | null; precise?: boolean } | null;
  embed_subs?: boolean | null;
  embed_chapters?: boolean | null;
  sponsorblock?: string | null;
  live_from_start?: boolean | null;
  engine_override?: string | null;
};

export type SniffedStream = {
  id: string;
  url: string;
  kind: "hls" | "dash" | "mp4" | "audio" | "mse" | "webrtc" | "canvas" | string;
  title: string;
  pageUrl: string;
  mime: string;
  size?: number | null;
  drm: boolean;
  capturedAt: number;
};

export type SniffedImage = {
  id: string;
  url: string;
  origUrl: string;
  width: number;
  height: number;
  alt: string;
  pageUrl: string;
  upgraded: boolean;
};

export type ImageBatchResult = {
  saved: number;
  dir: string;
};

export type SnifferStatus = {
  open: boolean;
  hidden: boolean;
  currentUrl: string;
  currentTitle: string;
  streamsCount: number;
  imagesCount?: number;
  recording: boolean;
  recBytes: number;
  recSecs: number;
  recMime: string;
  recSource: string;
  drmBlocked: boolean;
  drmNotice?: string | null;
};

export type SubItem = {
  id: string;
  title: string;
  url: string;
  thumb?: string | null;
  publishedAt?: string | null;
  downloaded: boolean;
};

export type Subscription = {
  id: string;
  name: string;
  url: string;
  kind: "rss" | "channel" | string;
  enabled: boolean;
  intervalMins: number;
  autoDownload: boolean;
  createdAt: number;
  lastCheck?: number | null;
  lastError?: string | null;
  seenIds: string[];
  recent: SubItem[];
};

export type CheckResult = {
  subId: string;
  newCount: number;
  queued: number;
  error?: string | null;
};

export type PotStatus = {
  pluginInstalled: boolean;
  pluginPath: string;
  serverUrl: string;
};

/** 后台任务（转换、字幕、剪辑、预设、安装语音识别）的进度 */
export type TaskStatus = {
  id: number;
  kind: string;
  title: string;
  assetId?: number;
  pct: number;
  st: "run" | "ok" | "err" | "cancel";
  result?: unknown;
  err?: string;
  note?: string;
  eta?: number;
};

/** AI 助手调用记录 */
export type CallRecord = { id: number; at: number; who: string; tool: string; args: unknown; st: "run" | "ok" | "err"; res?: unknown; ms?: number | null };

/** 素材库分类（library.rs 的 Category） */
export type Category = {
  id: number;
  name: string;
  desc: string;
  sort: number;
  by: "user" | "ai" | string;
  count: number;
};

export type Boot = {
  /** 系统的首选语言里第一个支持的（都不支持时 en）；settings.language 为空时用它 */
  systemLang?: string;
  /** 后端现在用的语言（测试时环境变量 CAPTAE_LANG 能改它） */
  lang?: string;
  settings: Settings;
  jobs: Job[];
  sniffed: Sniffed[];
  presets: Preset[];
  libraryCount: number;
  categories?: Category[];
  uncategorized?: number;
  tools: { name: string; label: string }[];
  calls: CallRecord[];
  mcpCommand: unknown;
};

export type CaptaeEvent =
  | { type: "job"; job: Job }
  | { type: "job_removed"; id: number }
  | { type: "finished"; id: number; title: string; path: string; asset_id?: number | null }
  | { type: "library" }
  | { type: "agent_call"; call: CallRecord }
  | { type: "sniffed"; item: Sniffed }
  | { type: "clipboard"; url: string }
  | { type: "task"; task: TaskStatus }
  | { type: "settings"; settings: Settings }
  /** 预设试运行的一步（agent_cmds.rs preset_trial；step 是 presets.rs StepResult） */
  | { type: "preset_step"; task: number; step: { index: number; step: string; status: "run" | "ok" | "skip" | "err"; detail: string; output?: string } }
  /** 登录窗口：开始等（open）、登录好了 / 点了完成（done，retried 是重试了几个任务）、关了（closed）。jobs 是等着这个网站的任务 */
  | { type: "login"; state: "open" | "done" | "closed"; site: string; name: string; kind: "login" | "verify"; jobs: number[]; retried: number; how?: "login" | "verify" | null }
  /** 只提示一次的事（比如第一次用 YouTube 账号下载） */
  | { type: "notice"; key: string; title: string; text: string }
  /** 「设置 › 手机」有变化：配对了、撤销了、手机连上 / 断开、开关变了（src-tauri/src/remote_cmds.rs）。页面收到后再调 remote_status */
  | { type: "remote" }
  /** sdown 应用自身更新状态变化（src-tauri/src/app_update.rs） */
  | { type: "app_update"; status: AppUpdateStatus };

/** sdown 应用自身更新状态（app_update_status / app_update_check / app_update_download） */
export type AppUpdateStatus = {
  current: string;
  state: "idle" | "checking" | "downloading" | "ready" | "available" | "installing";
  latest?: string | null;
  notes?: string | null;
  progress?: number | null;
  lastCheck?: number | null;
  error?: { step: "check" | "download" | "install"; message: string; at: number } | null;
  blocked?: "dmg" | "translocated" | "readonly" | "no_pkexec" | "unsupported" | "test" | null;
  kind: "app" | "nsis" | "appimage" | "deb" | "unknown";
  updatedFrom?: string | null;
  installOnQuit: boolean;
  auto: boolean;
};

/** 一台配对过的手机（captae-remote server::DeviceView） */
export type RemoteDevice = { id: string; name: string; platform: "ios" | "android" | "other"; pairedAt: number; lastSeen?: number; online: boolean };

/** 「让手机连接这台电脑」的状态（remote_status / remote_enable / remote_revoke，captae-remote server::Status） */
export type RemoteStatus = { enabled: boolean; running: boolean; port?: number | null; hosts: string[]; name: string; error?: string; devices: RemoteDevice[] };

/** 现在显示的配对码（remote_pairing，captae-remote server::PairingView）：uri 是二维码内容，code 是 6 位数；
 *  void：6 位数错了 5 次、作废了（二维码到期前照样能用）；left：6 位数还能试几次 */
export type RemotePairing = { uri: string; code: string; expiresAt: number; void: boolean; left: number };

/** 外部工具的状态（deps_status）：ytdlp / ffmpeg / aria2 / deno（JS 运行时）/ whisper；source 是 custom / managed / bundled / system */
export type DepStatus = { key: "ytdlp" | "ffmpeg" | "aria2" | "deno" | "whisper" | string; ok: boolean; version?: string; path?: string; source?: string; models?: string[] };

/** AI 助手的连接状态（mcp_status） */
export type McpClient = { name: string; connected: boolean; [k: string]: unknown };

/** 设置里「已登录的网站」的一行（login_sites，见 src-tauri/src/login.rs）。
 *  site：youtube / bilibili / x …，其他网站是 host:example.com；at：在 Captae 里登录 / 验证的时间（毫秒，可能没有）；
 *  health：ok | expiring（<=7天） | expired | out；remainingDays：距离过期剩余天数；keepaliveSupported：是否支持空闲无感保活 */
export type LoginSite = {
  site: string;
  name: string;
  state: "in" | "verified" | "out";
  health?: "ok" | "expiring" | "expired" | "out";
  expiresAt?: number | null;
  remainingDays?: number | null;
  keepaliveSupported?: boolean;
  note?: string;
  gain?: string;
  at?: number | null;
};

/** 登录窗口顶上那条工具条的状态（login_bar_state，Rust 也会主动推给 window.captaeLoginBar） */
export type LoginBarState = {
  kind: "login" | "verify";
  site: string;
  name: string;
  /** 网站那块现在打开的主机名（登录 YouTube 时是 accounts.google.com） */
  host: string;
  secure: boolean;
  /** 登录好以后接着下载几个任务 */
  waiting: number;
  /** 登录好会自己关窗（有登录规则的网站） */
  auto: boolean;
  /** 和主界面一样的语言 */
  lang?: string;
  /** 「在浏览器里登录」按钮状态（仅登录模式，验证模式为 null） */
  browser?: { state: "ready" } | { state: "waiting"; name: string } | { state: "noext" } | null;
};

/** yt-dlp 用的 JS 运行时（tools.rs 的 JsRuntime） */
export type JsRuntime = { kind: string; path: string; source: "custom" | "bundled" | "system" | string };

/** 下载引擎的版本和自动更新情况（engine_status，见 updater.rs 的 status） */
export type EngineStatus = {
  version?: string | null;
  /** custom 设置里指定的 / managed 自动更新下载的 / bundled 安装包自带的 / system 系统里装的 */
  source?: string;
  path?: string | null;
  bundled?: string | null;
  autoUpdate?: boolean;
  checking?: boolean;
  active?: string | null;
  previous?: string | null;
  latest?: string | null;
  /** 上次检查的时间（毫秒） */
  lastCheck?: number | null;
  lastResult?: string | null;
  lastError?: string | null;
  bad?: string[];
  log?: [number, string][];
  jsRuntime?: JsRuntime | null;
};

/** 「检查更新」的结果（engine_update，updater.rs 的 Report） */
export type EngineReport = {
  result: "updated" | "latest" | "skipped" | "rejected" | "failed";
  message: string;
  current?: string | null;
  latest?: string | null;
  active?: string | null;
  steps: string[];
};

/** 现在走的代理（proxy_status，net.rs 的 status） */
export type ProxyStatus = {
  mode: "system" | "manual" | "none" | string;
  http?: string | null;
  https?: string | null;
  noProxy?: string[];
  pac?: boolean;
  system?: { http?: string | null; https?: string | null; socks?: string | null; exceptions?: string[]; pac?: boolean } | null;
  /** aria2 用得上这个代理（它只认 http 代理） */
  aria2?: boolean;
};

/** AI 与本地识别引擎状态（ai_status） */
export type AiStatus = {
  provider: string; // "qwen_self" | "deepseek" | "gemini" | "openai" | "siliconflow" | "ollama" | "custom"
  baseUrl: string;
  model: string;
  vision: boolean;
  thinking: boolean;
  hasApiKey: boolean;
  apiKeyHint: string;
  whisperReady: boolean;
  whisperInstalledModels: string[];
  ollama: { installed: boolean; running: boolean; models: string[] };
};

export type AiSaveConfigReq = {
  provider: string;
  baseUrl: string;
  model: string;
  vision: boolean;
  thinking: boolean;
  apiKey?: string | null;
  clearKey?: boolean;
};

export type AiTestResult = {
  ok: boolean;
  latencyMs: number;
  model: string;
  reply: string;
  visionTested: boolean;
  visionOk: boolean;
  visionNote: string;
};

export type HighlightClip = {
  id: string;
  startS: number;
  endS: number;
  title: string;
  hook: string;
  reason: string;
  score: number;
};

export type NarrativeHypothesis = {
  claim: string;
  support: string[];
  counterevidence: string[];
  alternative: string;
  confidence: number;
};

export type CflimWindow = {
  window: { startS: number; endS: number };
  observations: string[];
  characterEvidence: string[];
  cameraAndEditing: string[];
  narrativeHypotheses: NarrativeHypothesis[];
  uncertainties: string[];
};

export type CflimReport = {
  assetId: number;
  model: string;
  createdAt: number;
  rangeStartS: number;
  rangeEndS: number;
  windows: CflimWindow[];
};

export type AssetAnalysis = {
  highlights: HighlightClip[] | null;
  cflim: CflimReport | null;
};

/** 素材库条目结构（与 pages/library/model.ts 的 Asset 一一对应；独立写在 types.ts 里避免插件面板静态依赖拉入 pages/） */
export type QuickProbeAsset = {
  id: number;
  type: "video" | "audio" | "image" | "subtitle" | "other" | string;
  title: string;
  desc: string;
  url: string;
  page: string;
  src: string;
  uploader: string;
  path: string;
  fmt: string;
  width?: number | null;
  height?: number | null;
  durS?: number | null;
  bytes: number;
  thumb?: string | null;
  tags: string[];
  created_at: number;
  parent_id?: number | null;
  has_transcript: boolean;
  res: string;
  dur: string;
  size: string;
  when: string;
  day: number;
  exists: boolean;
};

/** 链接极速预检（probe_url_quick）：去重命中、时间戳提取、封面与体积估算 */
export type QuickProbeResult = {
  normalizedUrl: string;
  timestampSec: number | null;
  existingAsset: QuickProbeAsset | null;
  title?: string | null;
  thumb?: string | null;
  duration?: number | null;
  uploader?: string | null;
  site?: string | null;
  estSizeMb?: number | null;
};

/** 后台静默台词索引状态（idle_index_status / sdown://index-progress） */
export type IdleIndexStatus = {
  enabled: boolean;
  indexed: number;
  total: number;
  runningId?: number | null;
  runningTitle?: string | null;
};

/** 本机 ACP / CLI 智能体探测结果（acp_status / acp_inspect_agent） */
export type LocalAcpAgent = {
  id: string; // "dsh" | "agy" | "codex" | "claude" | "gemini" | "kimi" | "qwen" | "opencode" | "cursor-agent" | "traecli" | "custom"
  label: string;
  bin: string;
  binPath?: string | null;
  installed: boolean;
  version?: string | null;
  auth: "signed-in" | "signed-out" | "ready" | "unknown" | string;
  protocol: string;
  supportsVision: boolean;
  supportsImageGen: boolean;
  models: string[];
  note: string;
  website: string;
};

export type ModalityRoute = {
  mode: "acp" | "api";
  agent: string;
  model: string;
  reasoning: string;
};

export type ImageRouteConfig = {
  mode: "acp" | "api";
  agent: string;
  apiProvider: string; // "siliconflow" | "openai" | "custom"
  apiBaseUrl: string;
  apiModel: string;
  hasApiKey: boolean;
  apiKeyHint: string;
};

export type AcpRoutesConfig = {
  textRoute: ModalityRoute;
  visionRoute: ModalityRoute;
  imageRoute: ImageRouteConfig;
  customAcpBin: string;
  customAcpArgs: string;
};

export type AcpStatusPayload = {
  agents: LocalAcpAgent[];
  routes: AcpRoutesConfig;
};

export type AcpRouteSlot = "text" | "vision" | "image";

export type AcpRouteTestResult = {
  ok: boolean;
  latencyMs: number;
  routeLabel: string;
  reply: string;
  detail?: string;
};

export type BreakdownSkill = {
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

export type SkillKeyframe = { sec: number; label: string; path: string };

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

