// 设置 › 字幕与 AI：
// 1) 三大 AI 能力路由总台（大语言模型 · 视觉看片拉片 · 图片生成 —— 支持本机 ACP 免密钥直连与 API 混搭）
// 2) 本机 ACP 智能体检测与管理（已装优先、探测刷新模型、唤起终端登录、一键套用全部路由、未安装折叠抽屉、自定义 ACP 命令）
// 3) API 与本地 Ollama 备用网关配置（全 ACP 时自动收起为次级折叠卡，任一路由用 API 时自动展开，完整保留自建千问等配置）
// 4) 本地语音转文字（内置 Apple Silicon Metal 引擎 · 免 Python）与下载后自动化流水线
import {
  Alert02Icon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Download04Icon,
  FileVideoIcon,
  Image01Icon,
  RefreshIcon,
  RepeatIcon,
  SparklesIcon,
  SquareArrowUpRight02Icon,
  SubtitleIcon,
  TerminalIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { TextField } from "@/components/ui/text-field";
import { t } from "@/i18n";
import { errText, invoke, openUrl, platform } from "@/lib/bridge";
import { bare, etaText } from "@/lib/format";
import { notify } from "@/lib/notify";
import { getState, setSettings, useApp } from "@/lib/store";
import type {
  AcpRoutesConfig,
  AcpRouteSlot,
  AcpRouteTestResult,
  AcpStatusPayload,
  AiSaveConfigReq,
  AiStatus,
  AiTestResult,
  ImageRouteConfig,
  LocalAcpAgent,
  ModalityRoute,
  Settings,
} from "@/lib/types";
import { installWhisper, modelInfo, useWhisper, WHISPER_MODELS } from "@/lib/whisper";
import { Collapse, Icon, ProgressBar } from "@/parts";
import "./settings-ai.css";

/* ---------------- 常量与预设 ---------------- */

type AiMode = "cloud" | "ollama" | "custom";
type RouteMode = "acp" | "api";

type CloudPreset = {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  vision: boolean;
  keyUrl: string;
  desc: string;
};

const CLOUD_PRESETS: CloudPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    vision: false,
    keyUrl: "https://platform.deepseek.com/api_keys",
    desc: "高性价比文本推理，适合台词高光提取与双语字幕精译",
  },
  {
    id: "gemini",
    label: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    vision: true,
    keyUrl: "https://aistudio.google.com/apikey",
    desc: "原生多模态看片，支持 CFLIM 镜头级拉片、高光切片与字幕翻译",
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    vision: true,
    keyUrl: "https://platform.openai.com/api-keys",
    desc: "支持视觉看图拉片、高光提取与多语种双语字幕翻译",
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-VL-72B-Instruct",
    vision: true,
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    desc: "国内直连免代理 · 预置 Qwen2.5-VL 视觉大模型，支持深度拉片",
  },
  {
    id: "qwen",
    label: "通义千问",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-vl-max",
    vision: true,
    keyUrl: "https://bailian.console.aliyun.com/?apiKey=1",
    desc: "阿里云百炼直连 · 预置 qwen-vl-max 视觉看片与双语翻译能力",
  },
];

type ImageApiPreset = {
  id: "kolors" | "flux" | "openai" | "custom";
  label: string;
  tag?: string;
  provider: string;
  baseUrl: string;
  model: string;
  keyUrl?: string;
};

const IMAGE_API_PRESETS: ImageApiPreset[] = [
  {
    id: "kolors",
    label: "硅基流动 Kolors 免费/高速",
    tag: "免费",
    provider: "siliconflow",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Kwai-Kolors/Kolors",
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
  },
  {
    id: "flux",
    label: "FLUX.1-schnell",
    provider: "siliconflow",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "black-forest-labs/FLUX.1-schnell",
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
  },
  {
    id: "openai",
    label: "OpenAI gpt-image-1",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-image-1",
    keyUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "custom",
    label: "自定义 /v1/images/generations",
    provider: "custom",
    baseUrl: "",
    model: "",
  },
];

const REASONING_OPTIONS = [
  { value: "", label: "思考：默认" },
  { value: "low", label: "思考：low" },
  { value: "medium", label: "思考：medium" },
  { value: "high", label: "思考：high" },
];

const DEFAULT_ACP_ROUTES: AcpRoutesConfig = {
  textRoute: { mode: "acp", agent: "dsh", model: "", reasoning: "" },
  visionRoute: { mode: "acp", agent: "codex", model: "", reasoning: "" },
  imageRoute: {
    mode: "api",
    agent: "codex",
    apiProvider: "siliconflow",
    apiBaseUrl: "https://api.siliconflow.cn/v1",
    apiModel: "Kwai-Kolors/Kolors",
    hasApiKey: false,
    apiKeyHint: "",
  },
  customAcpBin: "",
  customAcpArgs: "",
};

const AGENT_MONOGRAM: Record<string, string> = {
  dsh: "DS",
  agy: "AG",
  codex: "CX",
  claude: "CL",
  gemini: "GM",
  kimi: "KM",
  qwen: "QW",
  opencode: "OC",
  "cursor-agent": "CU",
  traecli: "TR",
  custom: "⌘",
};

function detectImagePresetId(r: ImageRouteConfig): ImageApiPreset["id"] {
  const u = (r.apiBaseUrl || "").toLowerCase();
  const m = (r.apiModel || "").trim();
  if ((r.apiProvider === "siliconflow" || u.includes("siliconflow.cn")) && /flux\.1-schnell/i.test(m)) {
    return "flux";
  }
  if ((r.apiProvider === "siliconflow" || u.includes("siliconflow.cn")) && (!m || /kolors/i.test(m))) {
    return "kolors";
  }
  if ((r.apiProvider === "openai" || u.includes("api.openai.com")) && (!m || m === "gpt-image-1")) {
    return "openai";
  }
  return "custom";
}

function detectCloudId(provider: string, baseUrl: string): string | null {
  const byId = CLOUD_PRESETS.find((p) => p.id === provider);
  if (byId) return byId.id;
  const u = baseUrl.toLowerCase();
  if (u.includes("deepseek.com")) return "deepseek";
  if (u.includes("generativelanguage.googleapis.com")) return "gemini";
  if (u.includes("api.openai.com")) return "openai";
  if (u.includes("siliconflow.cn")) return "siliconflow";
  if (u.includes("dashscope.aliyuncs.com")) return "qwen";
  return null;
}

function inferMode(st: AiStatus | null, s: Settings): AiMode {
  const p = st?.provider || s.llmProvider || "";
  const u = st?.baseUrl || s.llmBaseUrl || "";
  if (p === "ollama" || u.includes(":11434")) return "ollama";
  if (p === "qwen_self" || p === "custom") return "custom";
  if (detectCloudId(p, u)) return "cloud";
  if (u.trim()) return "custom";
  return "cloud";
}

function formatVersion(v?: string | null): string {
  if (!v) return "";
  const clean = v.trim().replace(/^v/i, "");
  return clean ? `v${clean}` : "";
}

function describeApiProvider(ai: AiStatus | null, s: Settings): {
  providerLabel: string;
  modelName: string;
  hostName: string;
  configured: boolean;
  visionOn: boolean;
} {
  const p = ai?.provider || s.llmProvider || "";
  const u = ai?.baseUrl || s.llmBaseUrl || "";
  const m = ai?.model || s.llmModel || "";
  const visionOn = ai ? ai.vision : Boolean(s.llmVision);

  let providerLabel = "API 网关";
  if (p === "qwen_self") providerLabel = "自建千问";
  else if (p === "ollama" || u.includes(":11434")) providerLabel = "本地 Ollama";
  else {
    const cid = detectCloudId(p, u);
    const preset = cid ? CLOUD_PRESETS.find((x) => x.id === cid) : null;
    if (preset) providerLabel = preset.label;
    else if (u.trim()) providerLabel = "自定义网关";
  }

  const configured = Boolean((u.trim() && m.trim()) || (p === "ollama" && ai?.ollama.installed));
  return {
    providerLabel,
    modelName: m.trim() || "未指定模型",
    hostName: u.trim() ? bare(u).slice(0, 32) : "",
    configured,
    visionOn,
  };
}

const isVisionModelName = (m: string) => /vl|vision|gpt-4o|gpt-4\.1|gemini|claude-3|claude-sonnet-4|llava|minicpm-v|pixtral|gemma3|qwen3\.8/i.test(m);

type SlotTestState = {
  ok: boolean;
  latencyMs?: number;
  routeLabel?: string;
  reply?: string;
  detail?: string;
  err?: string;
};

/* ---------------- 主入口：4 大分区协同 ---------------- */

export function SettingsAi({ s, open }: { s: Settings; open: boolean }) {
  const [ai, setAi] = useState<AiStatus | null>(null);
  const [agents, setAgents] = useState<LocalAcpAgent[]>([]);
  const [routes, setRoutes] = useState<AcpRoutesConfig>(DEFAULT_ACP_ROUTES);
  const [acpLoaded, setAcpLoaded] = useState(false);
  const [acpRefreshing, setAcpRefreshing] = useState(false);

  const [imgPreset, setImgPreset] = useState<ImageApiPreset["id"]>(() => detectImagePresetId(DEFAULT_ACP_ROUTES.imageRoute));
  const [imgApiKey, setImgApiKey] = useState("");
  const [clearImgKey, setClearImgKey] = useState(false);

  const [dirty, setDirty] = useState(false);
  const [routeSaving, setRouteSaving] = useState(false);
  const [routeSavedFlash, setRouteSavedFlash] = useState(false);
  const [savedLabel, setSavedLabel] = useState("已生效");

  const [testingSlot, setTestingSlot] = useState<AcpRouteSlot | null>(null);
  const [slotTests, setSlotTests] = useState<Partial<Record<AcpRouteSlot, SlotTestState>>>({});

  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [loginId, setLoginId] = useState<string | null>(null);

  const [gatewayExpanded, setGatewayExpanded] = useState<boolean>(() => false);
  const gatewayRef = useRef<HTMLDivElement | null>(null);
  const routeFlashTimer = useRef<number | null>(null);

  const usesApiInRoutes = routes.textRoute.mode === "api" || routes.visionRoute.mode === "api";

  useEffect(() => {
    if (usesApiInRoutes) setGatewayExpanded(true);
  }, [usesApiInRoutes]);

  useEffect(
    () => () => {
      if (routeFlashTimer.current != null) window.clearTimeout(routeFlashTimer.current);
    },
    [],
  );

  const flashSaved = (text = "已生效") => {
    setSavedLabel(text);
    setRouteSavedFlash(true);
    if (routeFlashTimer.current != null) window.clearTimeout(routeFlashTimer.current);
    routeFlashTimer.current = window.setTimeout(() => setRouteSavedFlash(false), 2200);
  };

  const loadAcpStatus = (manual = false) => {
    if (manual) setAcpRefreshing(true);
    return invoke<AcpStatusPayload>("acp_status")
      .then((res) => {
        setAgents(res.agents ?? []);
        if (res.routes) {
          setRoutes(res.routes);
          setImgPreset(detectImagePresetId(res.routes.imageRoute));
          if (res.routes.textRoute.mode === "api" || res.routes.visionRoute.mode === "api") {
            setGatewayExpanded(true);
          }
        }
        setDirty(false);
        setImgApiKey("");
        setClearImgKey(false);
        setAcpLoaded(true);
      })
      .catch(() => {
        setAcpLoaded(true);
      })
      .finally(() => {
        if (manual) setAcpRefreshing(false);
      });
  };

  const loadAcpRef = useRef(loadAcpStatus);
  loadAcpRef.current = loadAcpStatus;

  useEffect(() => {
    if (open) void loadAcpRef.current(false);
  }, [open]);

  const persistRoutes = async (
    nextRoutes: AcpRoutesConfig,
    opts?: { silentFlash?: boolean; flashText?: string; keyOverride?: string | null; clearOverride?: boolean },
  ): Promise<boolean> => {
    setRouteSaving(true);
    const keyVal = opts?.keyOverride !== undefined ? opts.keyOverride : imgApiKey.trim() ? imgApiKey.trim() : null;
    const clrVal = opts?.clearOverride !== undefined ? opts.clearOverride : clearImgKey || undefined;
    try {
      const res = await invoke<AcpStatusPayload>("acp_save_routes", {
        routes: nextRoutes,
        imageApiKey: keyVal,
        clearImageKey: clrVal,
      });
      if (res?.agents) setAgents(res.agents);
      if (res?.routes) {
        setRoutes(res.routes);
        setImgPreset(detectImagePresetId(res.routes.imageRoute));
      } else {
        setRoutes(nextRoutes);
      }
      setImgApiKey("");
      setClearImgKey(false);
      setDirty(false);
      if (!opts?.silentFlash) {
        flashSaved(opts?.flashText || "已生效");
      }
      return true;
    } catch (e) {
      notify("路由配置保存失败", errText(e));
      return false;
    } finally {
      setRouteSaving(false);
    }
  };

  const updateTextRoute = (patch: Partial<ModalityRoute>, autoSave = false) => {
    const next: AcpRoutesConfig = {
      ...routes,
      textRoute: { ...routes.textRoute, ...patch },
    };
    setRoutes(next);
    setSlotTests((prev) => ({ ...prev, text: undefined }));
    if (autoSave && !imgApiKey.trim() && !clearImgKey) {
      void persistRoutes(next);
    } else {
      setDirty(true);
    }
  };

  const updateVisionRoute = (patch: Partial<ModalityRoute>, autoSave = false) => {
    const next: AcpRoutesConfig = {
      ...routes,
      visionRoute: { ...routes.visionRoute, ...patch },
    };
    setRoutes(next);
    setSlotTests((prev) => ({ ...prev, vision: undefined }));
    if (autoSave && !imgApiKey.trim() && !clearImgKey) {
      void persistRoutes(next);
    } else {
      setDirty(true);
    }
  };

  const updateImageRoute = (patch: Partial<ImageRouteConfig>, autoSave = false) => {
    const next: AcpRoutesConfig = {
      ...routes,
      imageRoute: { ...routes.imageRoute, ...patch },
    };
    setRoutes(next);
    setSlotTests((prev) => ({ ...prev, image: undefined }));
    if (autoSave && !imgApiKey.trim() && !clearImgKey) {
      void persistRoutes(next);
    } else {
      setDirty(true);
    }
  };

  const runSlotTest = async (slot: AcpRouteSlot) => {
    setSlotTests((prev) => ({ ...prev, [slot]: undefined }));
    if (dirty || imgApiKey.trim() || clearImgKey) {
      const ok = await persistRoutes(routes, { silentFlash: true });
      if (!ok) return;
    }
    setTestingSlot(slot);
    try {
      const res = await invoke<AcpRouteTestResult>("acp_test_route", { slot });
      setSlotTests((prev) => ({
        ...prev,
        [slot]: {
          ok: res.ok,
          latencyMs: res.latencyMs,
          routeLabel: res.routeLabel,
          reply: res.reply,
          detail: res.detail,
        },
      }));
    } catch (e) {
      setSlotTests((prev) => ({
        ...prev,
        [slot]: {
          ok: false,
          err: errText(e),
        },
      }));
    } finally {
      setTestingSlot(null);
    }
  };

  const inspectAgent = async (agentId: string) => {
    setInspectingId(agentId);
    try {
      const updated = await invoke<LocalAcpAgent>("acp_inspect_agent", { agentId });
      setAgents((prev) => {
        const exists = prev.some((a) => a.id === updated.id);
        return exists ? prev.map((a) => (a.id === updated.id ? updated : a)) : [...prev, updated];
      });
      const modelHint = updated.models.length > 0 ? `已发现 ${updated.models.length} 个模型` : updated.installed ? "状态已刷新" : "当前未检测到可执行文件";
      notify(`${updated.label} 探测完成`, modelHint);
    } catch (e) {
      notify("智能体探测失败", errText(e));
    } finally {
      setInspectingId(null);
    }
  };

  const openAgentTerminalLogin = async (agentId: string) => {
    setLoginId(agentId);
    try {
      const res = await invoke<{ command: string; launched: boolean }>("acp_open_terminal_login", { agentId });
      notify(res.launched ? "已在终端唤起登录" : "请在终端执行登录命令", res.command);
    } catch (e) {
      notify("唤起终端失败", errText(e));
    } finally {
      setLoginId(null);
    }
  };

  const applyAgentToAllRoutes = async (agent: LocalAcpAgent) => {
    const next: AcpRoutesConfig = {
      ...routes,
      textRoute: {
        mode: "acp",
        agent: agent.id,
        model: "",
        reasoning: routes.textRoute.reasoning,
      },
      visionRoute: agent.supportsVision
        ? {
            mode: "acp",
            agent: agent.id,
            model: "",
            reasoning: routes.visionRoute.reasoning,
          }
        : routes.visionRoute,
      imageRoute: agent.supportsImageGen
        ? {
            ...routes.imageRoute,
            mode: "acp",
            agent: agent.id,
          }
        : routes.imageRoute,
    };
    setSlotTests({});
    const scopes = ["文本"];
    if (agent.supportsVision) scopes.push("看片");
    if (agent.supportsImageGen) scopes.push("生图");
    await persistRoutes(next, { flashText: `已套用 ${agent.label}（${scopes.join(" · ")}）` });
  };

  const jumpToGateway = () => {
    setGatewayExpanded(true);
    window.setTimeout(() => {
      gatewayRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 60);
  };

  return (
    <div className="cp-ai-wrap">
      <AcpRoutingHubCard
        s={s}
        ai={ai}
        agents={agents}
        routes={routes}
        imgPreset={imgPreset}
        setImgPreset={setImgPreset}
        imgApiKey={imgApiKey}
        setImgApiKey={setImgApiKey}
        clearImgKey={clearImgKey}
        setClearImgKey={setClearImgKey}
        dirty={dirty}
        routeSaving={routeSaving}
        routeSavedFlash={routeSavedFlash}
        savedLabel={savedLabel}
        acpRefreshing={acpRefreshing}
        testingSlot={testingSlot}
        slotTests={slotTests}
        inspectingId={inspectingId}
        loginId={loginId}
        onUpdateText={updateTextRoute}
        onUpdateVision={updateVisionRoute}
        onUpdateImage={updateImageRoute}
        onSaveRoutes={() => persistRoutes(routes)}
        onRefreshAcp={() => loadAcpStatus(true)}
        onInspectAgent={inspectAgent}
        onTestSlot={runSlotTest}
        onOpenTerminalLogin={openAgentTerminalLogin}
        onJumpGateway={jumpToGateway}
      />

      <LocalAcpAgentsCard
        agents={agents}
        routes={routes}
        acpLoaded={acpLoaded}
        inspectingId={inspectingId}
        loginId={loginId}
        routeSaving={routeSaving}
        onInspect={inspectAgent}
        onLogin={openAgentTerminalLogin}
        onApplyAll={applyAgentToAllRoutes}
        onChangeCustom={(patch) => {
          setRoutes((prev) => ({ ...prev, ...patch }));
          setDirty(true);
        }}
        onSaveCustom={async (useForText) => {
          const next: AcpRoutesConfig = useForText
            ? { ...routes, textRoute: { ...routes.textRoute, mode: "acp", agent: "custom", model: "" } }
            : routes;
          const ok = await persistRoutes(next, { flashText: useForText ? "自定义 ACP 已生效" : "自定义命令已保存" });
          if (ok && next.customAcpBin.trim()) {
            await inspectAgent("custom");
          }
        }}
      />

      <div ref={gatewayRef} className="cp-ai-gateway-anchor">
        <LlmStudioCard
          s={s}
          open={open}
          ai={ai}
          onAiChange={setAi}
          expanded={gatewayExpanded}
          usesApiInRoutes={usesApiInRoutes}
          onToggleExpand={() => setGatewayExpanded((v) => !v)}
        />
      </div>

      <WhisperCard />
      <AutomationCard s={s} />
    </div>
  );
}

/* ---------------- Section 1: 三大 AI 能力路由总台 ---------------- */

function AcpRoutingHubCard({
  s,
  ai,
  agents,
  routes,
  imgPreset,
  setImgPreset,
  imgApiKey,
  setImgApiKey,
  clearImgKey,
  setClearImgKey,
  dirty,
  routeSaving,
  routeSavedFlash,
  savedLabel,
  acpRefreshing,
  testingSlot,
  slotTests,
  inspectingId,
  loginId,
  onUpdateText,
  onUpdateVision,
  onUpdateImage,
  onSaveRoutes,
  onRefreshAcp,
  onInspectAgent,
  onTestSlot,
  onOpenTerminalLogin,
  onJumpGateway,
}: {
  s: Settings;
  ai: AiStatus | null;
  agents: LocalAcpAgent[];
  routes: AcpRoutesConfig;
  imgPreset: ImageApiPreset["id"];
  setImgPreset: (id: ImageApiPreset["id"]) => void;
  imgApiKey: string;
  setImgApiKey: (v: string) => void;
  clearImgKey: boolean;
  setClearImgKey: (v: boolean) => void;
  dirty: boolean;
  routeSaving: boolean;
  routeSavedFlash: boolean;
  savedLabel: string;
  acpRefreshing: boolean;
  testingSlot: AcpRouteSlot | null;
  slotTests: Partial<Record<AcpRouteSlot, SlotTestState>>;
  inspectingId: string | null;
  loginId: string | null;
  onUpdateText: (patch: Partial<ModalityRoute>, autoSave?: boolean) => void;
  onUpdateVision: (patch: Partial<ModalityRoute>, autoSave?: boolean) => void;
  onUpdateImage: (patch: Partial<ImageRouteConfig>, autoSave?: boolean) => void;
  onSaveRoutes: () => void;
  onRefreshAcp: () => void;
  onInspectAgent: (agentId: string) => void;
  onTestSlot: (slot: AcpRouteSlot) => void;
  onOpenTerminalLogin: (agentId: string) => void;
  onJumpGateway: () => void;
}) {
  const apiInfo = useMemo(() => describeApiProvider(ai, s), [ai, s]);

  const sortedAgents = useMemo(() => {
    return [...agents].sort((a, b) => Number(b.installed) - Number(a.installed));
  }, [agents]);

  const textAgentOptions = useMemo(() => {
    const hasCustom = Boolean(routes.customAcpBin.trim() || routes.textRoute.agent === "custom");
    const list = sortedAgents.filter((a) => a.id !== "custom" || hasCustom);
    const opts = list.map((a) => ({
      value: a.id,
      label: a.installed ? a.label : `${a.label}（未安装）`,
      description: `${a.installed ? (a.auth === "signed-out" ? "待登录" : "已就绪") : "未安装"}${a.version ? ` · ${formatVersion(a.version)}` : ""} · ${a.protocol}`,
    }));
    if (routes.textRoute.agent && !opts.some((o) => o.value === routes.textRoute.agent)) {
      opts.unshift({
        value: routes.textRoute.agent,
        label: routes.textRoute.agent === "custom" ? "自定义 ACP 命令" : routes.textRoute.agent,
        description: "当前已选智能体",
      });
    }
    return opts.length > 0 ? opts : [{ value: "dsh", label: "DeepSeek Harness (dsh)", description: "默认本机智能体" }];
  }, [sortedAgents, routes.customAcpBin, routes.textRoute.agent]);

  const visionAgentOptions = useMemo(() => {
    const hasCustom = Boolean(routes.customAcpBin.trim() || routes.visionRoute.agent === "custom");
    const list = sortedAgents.filter(
      (a) => a.supportsVision || (a.id === "custom" && hasCustom) || a.id === routes.visionRoute.agent,
    );
    const opts = list.map((a) => {
      const tag = a.id === "codex" && !a.label.includes("多模态") ? `${a.label} · 多模态抽帧` : a.label;
      return {
        value: a.id,
        label: a.installed ? tag : `${tag}（未安装）`,
        description: `${a.installed ? (a.auth === "signed-out" ? "待登录" : "支持看图") : "未安装"} · ${a.protocol}`,
      };
    });
    if (routes.visionRoute.agent && !opts.some((o) => o.value === routes.visionRoute.agent)) {
      opts.unshift({
        value: routes.visionRoute.agent,
        label: routes.visionRoute.agent,
        description: "当前已选多模态智能体",
      });
    }
    return opts.length > 0 ? opts : [{ value: "codex", label: "Codex · 多模态抽帧", description: "默认多模态智能体" }];
  }, [sortedAgents, routes.customAcpBin, routes.visionRoute.agent]);

  const imageAgentOptions = useMemo(() => {
    const list = sortedAgents.filter(
      (a) => a.id === "codex" || a.supportsImageGen || a.id === routes.imageRoute.agent,
    );
    const opts = list.map((a) => ({
      value: a.id,
      label: a.id === "codex" ? "Codex 内置生图" : a.label,
      description: a.installed
        ? a.supportsImageGen
          ? "已检测到内置生图能力"
          : "已安装 · 待启用生图特性或登录"
        : "尚未安装此客户端",
    }));
    if (!opts.some((o) => o.value === (routes.imageRoute.agent || "codex"))) {
      opts.unshift({
        value: routes.imageRoute.agent || "codex",
        label: (routes.imageRoute.agent || "codex") === "codex" ? "Codex 内置生图" : routes.imageRoute.agent,
        description: "本机 ACP 生图智能体",
      });
    }
    return opts;
  }, [sortedAgents, routes.imageRoute.agent]);

  const selectedTextAgent = agents.find((a) => a.id === routes.textRoute.agent);
  const selectedVisionAgent = agents.find((a) => a.id === routes.visionRoute.agent);
  const selectedImgAgent = agents.find((a) => a.id === (routes.imageRoute.agent || "codex"));

  const showTextReasoning = routes.textRoute.agent === "codex" || routes.textRoute.agent === "agy";
  const showVisionReasoning = routes.visionRoute.agent === "codex" || routes.visionRoute.agent === "agy";

  const activeImgPreset = IMAGE_API_PRESETS.find((p) => p.id === imgPreset) ?? IMAGE_API_PRESETS[0];
  const hasSavedImgKey = Boolean(routes.imageRoute.hasApiKey && !clearImgKey);
  const imgKeyPlaceholder = hasSavedImgKey
    ? `已保存密钥（${routes.imageRoute.apiKeyHint || "****"}），留空保持不变`
    : "sk-...（独立 0600 权限存储）";

  const selectImgPreset = (p: ImageApiPreset) => {
    setImgPreset(p.id);
    if (p.id === "custom") {
      onUpdateImage({
        apiProvider: "custom",
      });
    } else {
      onUpdateImage(
        {
          apiProvider: p.provider,
          apiBaseUrl: p.baseUrl,
          apiModel: p.model,
        },
        Boolean(routes.imageRoute.hasApiKey && !imgApiKey.trim()),
      );
    }
  };

  return (
    <>
      <h3 className="cp-set-h">模型能力路由 · 支持本机 ACP 免密钥直连</h3>
      <p className="cp-set-p">
        像 dsh 一样直接复用这台电脑已登录的本机智能体（Codex / Claude / DSH / Antigravity ACP），无需重复填写 API Key；也可按用途混搭自建千问或云端接口。
      </p>

      <div className="cp-group cp-acp-routes">
        {/* 1. 大语言模型 */}
        <div className="cp-route-slot">
          <div className="cp-route-head">
            <div className="cp-route-title">
              <span className="cp-route-ico" aria-hidden="true">
                <Icon icon={SubtitleIcon} size={15} />
              </span>
              <div className="txt">
                <b>大语言模型</b>
                <small>双语字幕翻译 · 台词高光提炼</small>
              </div>
            </div>
            <div className="cp-route-head-acts">
              <SegmentedControl<RouteMode>
                size="sm"
                aria-label="大语言模型路由方式"
                value={routes.textRoute.mode}
                onChange={(m) => onUpdateText({ mode: m }, true)}
                options={[
                  { value: "acp", label: "本机 ACP 智能体" },
                  { value: "api", label: "API / 本地模型" },
                ]}
              />
              <Button
                variant="secondary"
                size="sm"
                className="cp-pill cp-route-test-btn"
                loading={testingSlot === "text"}
                onClick={() => onTestSlot("text")}
              >
                ⚡ 实测
              </Button>
            </div>
          </div>

          {routes.textRoute.mode === "acp" ? (
            <div className="cp-route-controls" data-cols={showTextReasoning ? "3" : "2"}>
              <Select
                size="sm"
                aria-label="大语言模型智能体"
                value={routes.textRoute.agent}
                onChange={(v) => onUpdateText({ agent: v, model: "" }, true)}
                options={textAgentOptions}
              />
              <AgentModelControl
                ariaLabel="大语言模型名称"
                agent={selectedTextAgent}
                value={routes.textRoute.model}
                refreshing={Boolean(selectedTextAgent && inspectingId === selectedTextAgent.id)}
                onRefresh={selectedTextAgent?.installed ? () => onInspectAgent(selectedTextAgent.id) : undefined}
                onChange={(v, immediate) => onUpdateText({ model: v }, immediate)}
                onCommit={onSaveRoutes}
              />
              {showTextReasoning && (
                <Select
                  size="sm"
                  aria-label="大语言模型思考强度"
                  value={routes.textRoute.reasoning || ""}
                  onChange={(v) => onUpdateText({ reasoning: v }, true)}
                  options={REASONING_OPTIONS}
                />
              )}
            </div>
          ) : (
            <div className="cp-route-api-bar">
              <div className="meta">
                <Badge tone={apiInfo.configured ? "info" : "warning"} size="sm" dot>
                  {apiInfo.providerLabel}
                </Badge>
                <code className="mono">{apiInfo.modelName}</code>
                {apiInfo.hostName && <span className="host">{apiInfo.hostName}</span>}
              </div>
              <Button variant="ghost" size="sm" className="cp-route-jump" onClick={onJumpGateway}>
                配置网关 ↓
              </Button>
            </div>
          )}

          {routes.textRoute.mode === "acp" && selectedTextAgent && (!selectedTextAgent.installed || selectedTextAgent.auth === "signed-out") && (
            <div className="cp-route-inline-hint">
              <span>
                {!selectedTextAgent.installed
                  ? `本机尚未检测到 ${selectedTextAgent.label}（${selectedTextAgent.bin}），请切换其他已就绪智能体或前往安装。`
                  : `${selectedTextAgent.label} 当前未登录，完成终端登录后即可免密钥调用。`}
              </span>
              {selectedTextAgent.installed ? (
                <button
                  type="button"
                  className="cp-link"
                  disabled={loginId === selectedTextAgent.id}
                  onClick={() => onOpenTerminalLogin(selectedTextAgent.id)}
                >
                  唤起终端登录
                </button>
              ) : (
                selectedTextAgent.website && (
                  <button type="button" className="cp-link" onClick={() => openUrl(selectedTextAgent.website)}>
                    前往官网 ↗
                  </button>
                )
              )}
            </div>
          )}

          <RouteTestFeedback state={slotTests.text} />
        </div>

        {/* 2. 视觉看片与多维拉片模型 */}
        <div className="cp-route-slot">
          <div className="cp-route-head">
            <div className="cp-route-title">
              <span className="cp-route-ico" aria-hidden="true">
                <Icon icon={FileVideoIcon} size={15} />
              </span>
              <div className="txt">
                <b>视觉看片与多维拉片模型</b>
                <small>多角色 Skill 分镜深拆 · CFLIM</small>
              </div>
            </div>
            <div className="cp-route-head-acts">
              <SegmentedControl<RouteMode>
                size="sm"
                aria-label="视觉看片模型路由方式"
                value={routes.visionRoute.mode}
                onChange={(m) => onUpdateVision({ mode: m }, true)}
                options={[
                  { value: "acp", label: "本机 ACP 多模态" },
                  { value: "api", label: "视觉 API / 自建看片模型" },
                ]}
              />
              <Button
                variant="secondary"
                size="sm"
                className="cp-pill cp-route-test-btn"
                loading={testingSlot === "vision"}
                onClick={() => onTestSlot("vision")}
              >
                ⚡ 实测看图
              </Button>
            </div>
          </div>

          {routes.visionRoute.mode === "acp" ? (
            <div className="cp-route-controls" data-cols={showVisionReasoning ? "3" : "2"}>
              <Select
                size="sm"
                aria-label="多模态看片智能体"
                value={routes.visionRoute.agent}
                onChange={(v) => onUpdateVision({ agent: v, model: "" }, true)}
                options={visionAgentOptions}
              />
              <AgentModelControl
                ariaLabel="多模态看片模型名称"
                agent={selectedVisionAgent}
                value={routes.visionRoute.model}
                refreshing={Boolean(selectedVisionAgent && inspectingId === selectedVisionAgent.id)}
                onRefresh={selectedVisionAgent?.installed ? () => onInspectAgent(selectedVisionAgent.id) : undefined}
                onChange={(v, immediate) => onUpdateVision({ model: v }, immediate)}
                onCommit={onSaveRoutes}
              />
              {showVisionReasoning && (
                <Select
                  size="sm"
                  aria-label="多模态思考强度"
                  value={routes.visionRoute.reasoning || ""}
                  onChange={(v) => onUpdateVision({ reasoning: v }, true)}
                  options={REASONING_OPTIONS}
                />
              )}
            </div>
          ) : (
            <div className="cp-route-api-bar">
              <div className="meta">
                <Badge tone={apiInfo.configured && apiInfo.visionOn ? "success" : "warning"} size="sm" dot>
                  {apiInfo.providerLabel}
                </Badge>
                <code className="mono">{apiInfo.modelName}</code>
                {!apiInfo.visionOn && <span className="warn-txt">需在下方网关开启「支持视觉看图」</span>}
                {apiInfo.visionOn && apiInfo.hostName && <span className="host">{apiInfo.hostName}</span>}
              </div>
              <Button variant="ghost" size="sm" className="cp-route-jump" onClick={onJumpGateway}>
                配置看片网关 ↓
              </Button>
            </div>
          )}

          {routes.visionRoute.mode === "acp" && selectedVisionAgent && (!selectedVisionAgent.installed || selectedVisionAgent.auth === "signed-out") && (
            <div className="cp-route-inline-hint">
              <span>
                {!selectedVisionAgent.installed
                  ? `尚未安装 ${selectedVisionAgent.label}，可切换已安装的本机多模态智能体或使用自建千问看片网关。`
                  : `${selectedVisionAgent.label} 尚未登录账号，登录后可直接读取抽帧画面做分镜拉片。`}
              </span>
              {selectedVisionAgent.installed && (
                <button
                  type="button"
                  className="cp-link"
                  disabled={loginId === selectedVisionAgent.id}
                  onClick={() => onOpenTerminalLogin(selectedVisionAgent.id)}
                >
                  唤起终端登录
                </button>
              )}
            </div>
          )}

          <RouteTestFeedback state={slotTests.vision} />
        </div>

        {/* 3. 图片生成模型 */}
        <div className="cp-route-slot">
          <div className="cp-route-head">
            <div className="cp-route-title">
              <span className="cp-route-ico" aria-hidden="true">
                <Icon icon={Image01Icon} size={15} />
              </span>
              <div className="txt">
                <b>图片生成模型</b>
                <small>拉片概念分镜插画 · 视觉重绘</small>
              </div>
            </div>
            <div className="cp-route-head-acts">
              <SegmentedControl<RouteMode>
                size="sm"
                aria-label="图片生成路由方式"
                value={routes.imageRoute.mode}
                onChange={(m) => onUpdateImage({ mode: m }, true)}
                options={[
                  { value: "acp", label: "本机 ACP 生图" },
                  { value: "api", label: "生图 API 接口" },
                ]}
              />
              <Button
                variant="secondary"
                size="sm"
                className="cp-pill cp-route-test-btn"
                loading={testingSlot === "image"}
                onClick={() => onTestSlot("image")}
              >
                {routes.imageRoute.mode === "acp" ? "⚡ 检查就绪" : "⚡ 测试"}
              </Button>
            </div>
          </div>

          {routes.imageRoute.mode === "acp" ? (
            <div className="cp-route-img-acp">
              <div className="cp-route-img-acp-main">
                <Select
                  size="sm"
                  aria-label="本机生图智能体"
                  className="cp-route-img-sel"
                  value={routes.imageRoute.agent || "codex"}
                  onChange={(v) => onUpdateImage({ agent: v }, true)}
                  options={imageAgentOptions}
                />
                {selectedImgAgent?.installed && selectedImgAgent.supportsImageGen ? (
                  <Badge tone="success" size="sm" dot>
                    生图能力已就绪
                  </Badge>
                ) : selectedImgAgent?.installed ? (
                  <Badge tone="warning" size="sm" dot>
                    {selectedImgAgent.auth === "signed-out" ? "需登录账号" : "待开启 image_generation"}
                  </Badge>
                ) : (
                  <Badge tone="neutral" size="sm" dot>
                    未检测到客户端
                  </Badge>
                )}
              </div>

              {(!selectedImgAgent?.installed || !selectedImgAgent.supportsImageGen) && (
                <div className="cp-route-inline-hint">
                  <span>
                    {selectedImgAgent?.installed
                      ? "请确保已完成 codex login 并在 ~/.codex/config.toml 开启 image_generation 特性；也可切换到「生图 API 接口」使用硅基流动免费 Kolors。"
                      : "当前电脑未检测到 Codex CLI，可先安装登录，或切至「生图 API 接口」一键启用硅基流动 Kolors。"}
                  </span>
                  {selectedImgAgent?.installed ? (
                    <button
                      type="button"
                      className="cp-link"
                      disabled={loginId === selectedImgAgent.id}
                      onClick={() => onOpenTerminalLogin(selectedImgAgent.id)}
                    >
                      终端登录 Codex
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cp-link"
                      onClick={() => onUpdateImage({ mode: "api" }, true)}
                    >
                      改用硅基流动生图 →
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="cp-route-img-api">
              <div className="cp-ai-pills-bar">
                <div className="cp-ai-pills" role="radiogroup" aria-label="生图接口预设">
                  {IMAGE_API_PRESETS.map((p) => {
                    const on = imgPreset === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        className="cp-ai-provider-pill"
                        data-active={on || undefined}
                        onClick={() => selectImgPreset(p)}
                      >
                        <span>{p.label}</span>
                        {p.tag && <i className="vl">{p.tag}</i>}
                      </button>
                    );
                  })}
                </div>
                {activeImgPreset.keyUrl && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="cp-ai-keylink"
                    iconRight={<Icon icon={SquareArrowUpRight02Icon} size={13} />}
                    onClick={() => openUrl(activeImgPreset.keyUrl!)}
                  >
                    获取 API Key
                  </Button>
                )}
              </div>

              <div className="cp-route-img-grid">
                <TextField
                  size="sm"
                  label={t("接口地址")}
                  placeholder="https://api.siliconflow.cn/v1"
                  value={routes.imageRoute.apiBaseUrl}
                  inputClassName="mono"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => {
                    const v = e.target.value;
                    onUpdateImage({ apiBaseUrl: v });
                  }}
                  onKeyDown={(e) => e.key === "Enter" && onSaveRoutes()}
                />
                <ApiModelControl
                  label={t("模型")}
                  placeholder="Kwai-Kolors/Kolors"
                  value={routes.imageRoute.apiModel}
                  baseUrl={routes.imageRoute.apiBaseUrl}
                  apiKey={imgApiKey}
                  provider={routes.imageRoute.apiProvider}
                  useImageKey
                  onChange={(v) => onUpdateImage({ apiModel: v })}
                  onEnter={onSaveRoutes}
                />
                <TextField
                  size="sm"
                  type="password"
                  label={
                    <span className="cp-field-lbl">
                      <span>生图 API Key</span>
                      {hasSavedImgKey && (
                        <button
                          type="button"
                          className="cp-link cp-ai-clearkey"
                          onClick={() => setClearImgKey(true)}
                        >
                          清除
                        </button>
                      )}
                    </span>
                  }
                  placeholder={imgKeyPlaceholder}
                  value={imgApiKey}
                  inputClassName="mono"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => {
                    setImgApiKey(e.target.value);
                    if (clearImgKey && e.target.value) setClearImgKey(false);
                  }}
                  onKeyDown={(e) => e.key === "Enter" && onSaveRoutes()}
                />
              </div>
            </div>
          )}

          <RouteTestFeedback state={slotTests.image} />
        </div>

        {/* 总台底部保存与状态栏 */}
        <div className="cp-acp-routes-foot">
          <div className="left">
            {routeSavedFlash ? (
              <span className="cp-saved-hint" role="status">
                <Icon icon={Tick02Icon} size={13} stroke={2.2} />
                {savedLabel}
              </span>
            ) : dirty || imgApiKey.trim() || clearImgKey ? (
              <span className="cp-acp-dirty-hint">有未保存的路由修改</span>
            ) : (
              <span className="cp-acp-foot-note">三大能力各自独立寻址 · 切换选项自动生效</span>
            )}
          </div>
          <div className="acts">
            <Button
              variant="ghost"
              size="sm"
              loading={acpRefreshing}
              icon={<Icon icon={RefreshIcon} size={13} />}
              onClick={onRefreshAcp}
            >
              重新扫描智能体
            </Button>
            <Button
              variant="primary"
              size="sm"
              className="cp-pill"
              loading={routeSaving}
              onClick={onSaveRoutes}
            >
              保存路由配置
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}

/* ---------------- 模型选择 / 拉取 / 自定义输入双模组件 ---------------- */

function AgentModelControl({
  ariaLabel,
  agent,
  value,
  refreshing,
  onRefresh,
  onChange,
  onCommit,
}: {
  ariaLabel: string;
  agent?: LocalAcpAgent;
  value: string;
  refreshing?: boolean;
  onRefresh?: () => void;
  onChange: (val: string, immediate?: boolean) => void;
  onCommit: () => void;
}) {
  // 去掉与「跟随默认模型」重复的 "default" 占位项，保留所有真实可用模型
  const discovered = useMemo(() => {
    const out: string[] = [];
    for (const raw of agent?.models ?? []) {
      const m = raw.trim();
      if (!m || m.toLowerCase() === "default") continue;
      if (!out.includes(m)) out.push(m);
    }
    return out;
  }, [agent?.models]);

  const normalizedVal = value.trim().toLowerCase() === "default" ? "" : value;
  const [manual, setManual] = useState<boolean>(() => Boolean(normalizedVal && discovered.length > 0 && !discovered.includes(normalizedVal)));

  useEffect(() => {
    if (normalizedVal && discovered.length > 0 && !discovered.includes(normalizedVal)) {
      setManual(true);
    } else if (!normalizedVal && discovered.length > 0) {
      setManual(false);
    }
  }, [agent?.id, discovered, normalizedVal]);

  const refreshBtn = onRefresh ? (
    <Button
      variant="ghost"
      size="sm"
      className="cp-model-fetch-btn"
      loading={refreshing}
      title="实时拉取该智能体当前可用模型列表"
      icon={<Icon icon={RefreshIcon} size={13} />}
      onClick={onRefresh}
    >
      拉取
    </Button>
  ) : null;

  if (discovered.length > 0 && !manual) {
    const options = [
      {
        value: "",
        label: "跟随默认模型",
        description: discovered[0] ? `智能体默认（如 ${discovered[0]}）` : "使用客户端当前配置的默认模型",
      },
      ...discovered.map((m) => ({ value: m, label: m })),
      { value: "__custom_model__", label: "手动输入模型名…" },
    ];
    return (
      <div className="cp-model-picker">
        <Select
          size="sm"
          aria-label={ariaLabel}
          value={discovered.includes(normalizedVal) ? normalizedVal : ""}
          onChange={(v) => {
            if (v === "__custom_model__") {
              setManual(true);
            } else {
              onChange(v, true);
            }
          }}
          options={options}
        />
        {refreshBtn}
      </div>
    );
  }

  return (
    <div className="cp-model-picker">
      <TextField
        size="sm"
        aria-label={ariaLabel}
        placeholder="输入模型名或点右侧拉取"
        value={normalizedVal}
        inputClassName="mono"
        spellCheck={false}
        autoComplete="off"
        clearable={Boolean(normalizedVal)}
        suffix={
          discovered.length > 0 ? (
            <button
              type="button"
              className="cp-acp-model-list-btn"
              onClick={() => {
                setManual(false);
                if (normalizedVal && !discovered.includes(normalizedVal)) onChange("", true);
              }}
            >
              列表({discovered.length})
            </button>
          ) : undefined
        }
        onChange={(e) => onChange(e.target.value, false)}
        onBlur={() => onCommit()}
        onKeyDown={(e) => e.key === "Enter" && onCommit()}
      />
      {refreshBtn}
    </div>
  );
}

/** 通用 API / 本地模型双模选择器：同时支持「实时一键拉取 `/v1/models` 或 Ollama `/api/tags`」+「随时手动输入模型名」 */
function ApiModelControl({
  label,
  placeholder,
  value,
  baseUrl,
  apiKey,
  provider,
  useImageKey,
  initialModels,
  onChange,
  onEnter,
}: {
  label: string;
  placeholder: string;
  value: string;
  baseUrl: string;
  apiKey?: string;
  provider?: string;
  useImageKey?: boolean;
  initialModels?: string[];
  onChange: (val: string) => void;
  onEnter?: () => void;
}) {
  const [cacheByUrl, setCacheByUrl] = useState<Record<string, string[]>>({});
  const [fetching, setFetching] = useState(false);
  const [manual, setManual] = useState<boolean>(true);
  const urlKey = (baseUrl || provider || "").trim().toLowerCase();

  const models = useMemo(() => {
    const out: string[] = [];
    for (const m of [...(cacheByUrl[urlKey] ?? []), ...(initialModels ?? [])]) {
      const clean = m.trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  }, [cacheByUrl, urlKey, initialModels]);

  // 初次拿到了本地模型列表（例如 Ollama）且当前值在列表中时默认展示下拉列表；用户点「手动输入」后绝不强制切回
  const userToggledRef = useRef(false);
  useEffect(() => {
    if (userToggledRef.current) return;
    if (models.length > 0 && (!value.trim() || models.includes(value.trim()))) {
      setManual(false);
    }
  }, [models, value]);

  const fetchModels = async () => {
    if (fetching) return;
    const effectiveBase = baseUrl.trim() || (provider === "ollama" ? "http://127.0.0.1:11434/v1" : "");
    if (!effectiveBase) {
      notify("请先填写接口地址", "填好 Base URL 后即可自动拉取该网关下的可用模型");
      return;
    }
    setFetching(true);
    try {
      const list = await invoke<string[]>("ai_fetch_models", {
        baseUrl: effectiveBase,
        apiKey: apiKey?.trim() ? apiKey.trim() : null,
        provider: provider || null,
        useImageKey: Boolean(useImageKey),
      });
      setCacheByUrl((prev) => ({ ...prev, [urlKey]: list }));
      if (list.length > 0) {
        userToggledRef.current = false;
        setManual(false);
        if (!value.trim()) onChange(list[0]);
        notify(`已拉取 ${list.length} 个可用模型`, "可直接从下拉框选择，也可随时切回手动输入");
      } else {
        notify("未返回可用模型", "可直接手动输入模型名称");
      }
    } catch (e) {
      notify("拉取模型列表失败", errText(e));
    } finally {
      setFetching(false);
    }
  };

  const labelBar = (
    <span className="cp-field-lbl cp-model-lbl-row">
      <span>{label}</span>
      <span className="cp-model-lbl-acts">
        {models.length > 0 && (
          <button
            type="button"
            className="cp-link"
            onClick={() => {
              userToggledRef.current = true;
              setManual((v) => !v);
            }}
          >
            {manual ? `从列表选 (${models.length})` : "手动输入"}
          </button>
        )}
        <button
          type="button"
          className="cp-link"
          disabled={fetching}
          onClick={() => void fetchModels()}
        >
          {fetching ? "拉取中…" : "拉取模型"}
        </button>
      </span>
    </span>
  );

  if (models.length > 0 && !manual) {
    const trimmed = value.trim();
    const opts = [
      ...(trimmed && !models.includes(trimmed)
        ? [{ value: trimmed, label: `${trimmed}（当前已填）`, description: "自定义模型名" }]
        : []),
      ...models.map((m) => ({
        value: m,
        label: m,
        description: !useImageKey && isVisionModelName(m) ? "支持视觉看片与翻译" : undefined,
      })),
      { value: "__custom_api_model__", label: "手动输入模型名…" },
    ];
    return (
      <div className="cp-api-model-field">
        <div className="cp-api-model-hd">{labelBar}</div>
        <Select
          size="sm"
          aria-label={label}
          value={trimmed || models[0]}
          onChange={(v) => {
            if (v === "__custom_api_model__") {
              userToggledRef.current = true;
              setManual(true);
            } else {
              onChange(v);
            }
          }}
          options={opts}
        />
      </div>
    );
  }

  return (
    <TextField
      size="sm"
      label={labelBar}
      placeholder={placeholder}
      value={value}
      inputClassName="mono"
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => e.key === "Enter" && onEnter?.()}
    />
  );
}

/* ---------------- 单项路由实测结果横幅 ---------------- */

function RouteTestFeedback({ state }: { state?: SlotTestState }) {
  return (
    <Collapse open={Boolean(state)}>
      {state && (
        <div className="cp-note cp-route-test-note" data-tone={state.ok ? "ok" : "err"}>
          <Icon icon={state.ok ? CheckmarkCircle02Icon : Alert02Icon} size={15} />
          <div className="grow">
            {state.ok ? (
              <>
                <span className="num">
                  ✓ 连通实测通过{typeof state.latencyMs === "number" ? ` (${state.latencyMs}ms)` : ""}
                  {state.routeLabel ? ` · ${state.routeLabel}` : ""}
                </span>
                {(state.reply || state.detail) && <small>{state.reply || state.detail}</small>}
              </>
            ) : (
              <>
                <span>实测未通过{state.routeLabel ? ` · ${state.routeLabel}` : ""}</span>
                <small>{state.err || state.detail || state.reply || "请检查智能体登录状态或接口密钥设置"}</small>
              </>
            )}
          </div>
        </div>
      )}
    </Collapse>
  );
}

/* ---------------- Section 2: 本机 ACP 智能体检测与管理 ---------------- */

function LocalAcpAgentsCard({
  agents,
  routes,
  acpLoaded,
  inspectingId,
  loginId,
  routeSaving,
  onInspect,
  onLogin,
  onApplyAll,
  onChangeCustom,
  onSaveCustom,
}: {
  agents: LocalAcpAgent[];
  routes: AcpRoutesConfig;
  acpLoaded: boolean;
  inspectingId: string | null;
  loginId: string | null;
  routeSaving: boolean;
  onInspect: (agentId: string) => void;
  onLogin: (agentId: string) => void;
  onApplyAll: (agent: LocalAcpAgent) => void;
  onChangeCustom: (patch: Pick<AcpRoutesConfig, "customAcpBin" | "customAcpArgs"> | Partial<Pick<AcpRoutesConfig, "customAcpBin" | "customAcpArgs">>) => void;
  onSaveCustom: (useForText: boolean) => void;
}) {
  const [showUninstalled, setShowUninstalled] = useState(false);
  const [showCustom, setShowCustom] = useState(() => Boolean(routes.customAcpBin.trim()));

  const installedAgents = useMemo(
    () => agents.filter((a) => a.installed && a.id !== "custom"),
    [agents],
  );
  const uninstalledAgents = useMemo(
    () => agents.filter((a) => !a.installed && a.id !== "custom"),
    [agents],
  );
  const customAgent = useMemo(
    () => agents.find((a) => a.id === "custom"),
    [agents],
  );

  return (
    <>
      <h3 className="cp-set-h">这台电脑上的 ACP / CLI 智能体</h3>
      <div className="cp-group cp-acp-agents-group">
        {!acpLoaded ? (
          <div className="cp-acp-empty-row">
            <span>正在扫描这台电脑上的本机智能体…</span>
          </div>
        ) : installedAgents.length === 0 ? (
          <div className="cp-acp-empty-row">
            <div>
              <b>暂未检测到已安装的本机 ACP 智能体</b>
              <small>可展开下方支持列表安装 DSH、Codex、Claude Code、Antigravity 等客户端，或使用下方 API 网关</small>
            </div>
          </div>
        ) : (
          <div className="cp-acp-installed-list">
            {installedAgents.map((agent) => {
              const ver = formatVersion(agent.version);
              const signedOut = agent.auth === "signed-out";
              const activeInRoutes = [
                routes.textRoute.mode === "acp" && routes.textRoute.agent === agent.id ? "文本" : null,
                routes.visionRoute.mode === "acp" && routes.visionRoute.agent === agent.id ? "看片" : null,
                routes.imageRoute.mode === "acp" && routes.imageRoute.agent === agent.id ? "生图" : null,
              ].filter(Boolean);

              return (
                <div key={agent.id} className="cp-acp-agent-row">
                  <div className="cp-acp-agent-main">
                    <span className="cp-acp-avatar mono" aria-hidden="true">
                      {AGENT_MONOGRAM[agent.id] || agent.label.slice(0, 2).toUpperCase()}
                    </span>
                    <div className="cp-acp-agent-info">
                      <div className="cp-acp-agent-top">
                        <b>{agent.label}</b>
                        <Badge tone={signedOut ? "warning" : "success"} size="sm" dot>
                          {signedOut ? "待登录" : "已就绪"}
                        </Badge>
                        {ver && <span className="cp-acp-ver num">{ver}</span>}
                        {agent.protocol && <span className="cp-acp-proto">{agent.protocol}</span>}
                        {agent.supportsVision && <span className="cp-acp-cap">看图</span>}
                        {agent.supportsImageGen && <span className="cp-acp-cap">生图</span>}
                        {activeInRoutes.length > 0 && (
                          <Badge tone="info" size="sm">
                            路由中：{activeInRoutes.join("·")}
                          </Badge>
                        )}
                      </div>
                      <small>
                        {agent.note}
                        {agent.models.length > 0
                          ? ` · 已发现 ${agent.models.length} 个模型（${agent.models.slice(0, 3).join(", ")}${agent.models.length > 3 ? "…" : ""}）`
                          : ""}
                      </small>
                    </div>
                  </div>
                  <div className="cp-acp-agent-acts">
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={inspectingId === agent.id}
                      icon={<Icon icon={RefreshIcon} size={13} />}
                      onClick={() => onInspect(agent.id)}
                    >
                      探测/刷新模型
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={loginId === agent.id}
                      icon={<Icon icon={TerminalIcon} size={13} />}
                      onClick={() => onLogin(agent.id)}
                    >
                      终端登录
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      className="cp-pill"
                      disabled={routeSaving}
                      onClick={() => onApplyAll(agent)}
                    >
                      一键套用到全部路由
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* 折叠抽屉 1：查看其他支持的客户端 (未安装) */}
        {uninstalledAgents.length > 0 && (
          <div className="cp-acp-drawer">
            <button
              type="button"
              className="cp-acp-drawer-btn"
              aria-expanded={showUninstalled}
              onClick={() => setShowUninstalled((v) => !v)}
            >
              <span className="lbl">
                <span>查看其他支持的客户端 (未安装)</span>
                <Badge tone="neutral" size="sm" count={uninstalledAgents.length} />
              </span>
              <Icon icon={ArrowDown01Icon} size={15} className="cp-acp-chev" />
            </button>
            <Collapse open={showUninstalled}>
              <div className="cp-acp-uninstalled-grid">
                {uninstalledAgents.map((agent) => (
                  <div key={agent.id} className="cp-acp-uninstalled-item">
                    <div className="info">
                      <div className="hd">
                        <b>{agent.label}</b>
                        <code className="mono">{agent.bin}</code>
                        {agent.supportsVision && <span className="cp-acp-cap">看图</span>}
                        {agent.supportsImageGen && <span className="cp-acp-cap">生图</span>}
                      </div>
                      <small>{agent.note}</small>
                    </div>
                    <div className="acts">
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={inspectingId === agent.id}
                        onClick={() => onInspect(agent.id)}
                      >
                        检测
                      </Button>
                      {agent.website && (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="cp-pill"
                          iconRight={<Icon icon={SquareArrowUpRight02Icon} size={12} />}
                          onClick={() => openUrl(agent.website)}
                        >
                          下载
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </Collapse>
          </div>
        )}

        {/* 折叠抽屉 2：自定义 ACP 命令 (高级) */}
        <div className="cp-acp-drawer">
          <button
            type="button"
            className="cp-acp-drawer-btn"
            aria-expanded={showCustom}
            onClick={() => setShowCustom((v) => !v)}
          >
            <span className="lbl">
              <span>自定义 ACP 命令 (高级)</span>
              {routes.customAcpBin.trim() && (
                <Badge tone={customAgent?.installed ? "success" : "info"} size="sm">
                  {customAgent?.installed ? "可执行已就绪" : "已填写"}
                </Badge>
              )}
            </span>
            <Icon icon={ArrowDown01Icon} size={15} className="cp-acp-chev" />
          </button>
          <Collapse open={showCustom}>
            <div className="cp-acp-custom-box">
              <div className="cp-ai-grid2">
                <TextField
                  size="sm"
                  label="自定义 ACP 可执行程序"
                  placeholder="/usr/local/bin/custom-acp"
                  value={routes.customAcpBin}
                  inputClassName="mono"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => onChangeCustom({ customAcpBin: e.target.value })}
                />
                <TextField
                  size="sm"
                  label="启动参数（按空格切分）"
                  placeholder="acp --stdio"
                  value={routes.customAcpArgs}
                  inputClassName="mono"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => onChangeCustom({ customAcpArgs: e.target.value })}
                />
              </div>
              <div className="cp-acp-custom-foot">
                <small>支持任意兼容标准 ACP JSON-RPC stdio 协议或单轮 CLI 输出的本地智能体包装器</small>
                <div className="acts">
                  <Button
                    variant="secondary"
                    size="sm"
                    className="cp-pill"
                    loading={routeSaving || inspectingId === "custom"}
                    disabled={!routes.customAcpBin.trim()}
                    onClick={() => onSaveCustom(false)}
                  >
                    保存并探测
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="cp-pill"
                    loading={routeSaving}
                    disabled={!routes.customAcpBin.trim()}
                    onClick={() => onSaveCustom(true)}
                  >
                    设为文本 ACP 路由
                  </Button>
                </div>
              </div>
            </div>
          </Collapse>
        </div>
      </div>
    </>
  );
}

/* ---------------- Section 3: API 与本地 Ollama 备用网关配置 ---------------- */

function LlmStudioCard({
  s,
  open,
  ai,
  onAiChange,
  expanded,
  usesApiInRoutes,
  onToggleExpand,
}: {
  s: Settings;
  open: boolean;
  ai: AiStatus | null;
  onAiChange: (st: AiStatus) => void;
  expanded: boolean;
  usesApiInRoutes: boolean;
  onToggleExpand: () => void;
}) {
  const tasks = useApp((st) => st.tasks);
  const [mode, setMode] = useState<AiMode>(() => inferMode(null, s));
  const [cloudId, setCloudId] = useState<string>(() => detectCloudId(s.llmProvider ?? "", s.llmBaseUrl ?? "") ?? "deepseek");
  const [customProvider, setCustomProvider] = useState<string>(() => (s.llmProvider === "qwen_self" ? "qwen_self" : "custom"));
  const [baseUrl, setBaseUrl] = useState(s.llmBaseUrl ?? "");
  const [model, setModel] = useState(s.llmModel ?? "");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [vision, setVision] = useState<boolean>(s.llmVision ?? false);
  const [thinking, setThinking] = useState<boolean>(s.llmThinking ?? false);

  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testRes, setTestRes] = useState<AiTestResult | null>(null);
  const [testErr, setTestErr] = useState<string | null>(null);
  const [pulling, setPulling] = useState(false);
  const [refreshingOllama, setRefreshingOllama] = useState(false);
  const flashTimer = useRef<number | null>(null);

  const syncFromStatus = (st: AiStatus) => {
    onAiChange(st);
    const nextMode = inferMode(st, getState().settings ?? s);
    setMode(nextMode);
    if (nextMode === "cloud") {
      const cid = detectCloudId(st.provider, st.baseUrl) ?? "deepseek";
      const preset = CLOUD_PRESETS.find((p) => p.id === cid) ?? CLOUD_PRESETS[0];
      setCloudId(preset.id);
      setBaseUrl(st.baseUrl || preset.baseUrl);
      setModel(st.model || preset.model);
      setVision(st.baseUrl ? st.vision : preset.vision);
    } else if (nextMode === "ollama") {
      setBaseUrl(st.baseUrl || "http://127.0.0.1:11434/v1");
      const defModel = st.model || st.ollama.models[0] || "qwen2.5vl:7b";
      setModel(defModel);
      setVision(st.baseUrl ? st.vision : isVisionModelName(defModel));
    } else {
      setCustomProvider(st.provider === "qwen_self" ? "qwen_self" : "custom");
      setBaseUrl(st.baseUrl);
      setModel(st.model);
      setVision(st.vision);
    }
    setThinking(st.thinking);
    setApiKey("");
    setClearKey(false);
  };

  const loadStatus = (onlyOllama = false) => {
    if (onlyOllama) setRefreshingOllama(true);
    return invoke<AiStatus>("ai_status")
      .then((st) => {
        if (onlyOllama) {
          onAiChange(st);
          if (st.ollama.models.length > 0 && !model.trim()) {
            const first = st.ollama.models[0];
            setModel(first);
            setVision(isVisionModelName(first));
          }
        } else {
          syncFromStatus(st);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (onlyOllama) setRefreshingOllama(false);
      });
  };

  const loadOnOpen = useRef(loadStatus);
  loadOnOpen.current = loadStatus;

  useEffect(() => {
    if (open) void loadOnOpen.current(false);
  }, [open]);

  useEffect(
    () => () => {
      if (flashTimer.current != null) window.clearTimeout(flashTimer.current);
    },
    [],
  );

  // Ollama 拉取模型的实时进度（kind === "setup"）
  const pullTask = useMemo(() => {
    const setupTasks = Object.values(tasks)
      .filter((tk) => tk.kind === "setup")
      .sort((a, b) => b.id - a.id);
    return setupTasks.find((tk) => /ollama|qwen/i.test(`${tk.title} ${tk.note ?? ""}`)) ?? (pulling ? setupTasks[0] : undefined);
  }, [tasks, pulling]);

  const isPulling = pulling || (pullTask?.st === "run" && /ollama|qwen/i.test(`${pullTask.title} ${pullTask.note ?? ""}`));

  const switchMode = (next: AiMode) => {
    setMode(next);
    setTestRes(null);
    setTestErr(null);
    if (next === "cloud") {
      const preset = CLOUD_PRESETS.find((p) => p.id === cloudId) ?? CLOUD_PRESETS[0];
      setBaseUrl(preset.baseUrl);
      setModel(preset.model);
      setVision(preset.vision);
    } else if (next === "ollama") {
      setBaseUrl("http://127.0.0.1:11434/v1");
      const m = ai?.ollama.models[0] || "qwen2.5vl:7b";
      setModel(m);
      setVision(isVisionModelName(m));
    } else {
      if (ai && (ai.provider === "custom" || ai.provider === "qwen_self") && ai.baseUrl) {
        setCustomProvider(ai.provider);
        setBaseUrl(ai.baseUrl);
        setModel(ai.model);
        setVision(ai.vision);
      } else if (baseUrl.includes(":11434") || CLOUD_PRESETS.some((p) => p.baseUrl === baseUrl)) {
        setCustomProvider("custom");
        setBaseUrl("");
        setModel("");
      }
    }
  };

  const selectCloudPreset = (p: CloudPreset) => {
    setCloudId(p.id);
    setBaseUrl(p.baseUrl);
    setModel(p.model);
    setVision(p.vision);
    setTestRes(null);
    setTestErr(null);
  };

  const buildSaveReq = (): AiSaveConfigReq => {
    const provider = mode === "cloud" ? cloudId : mode === "ollama" ? "ollama" : customProvider;
    const url = mode === "ollama" ? baseUrl.trim() || "http://127.0.0.1:11434/v1" : baseUrl.trim();
    return {
      provider,
      baseUrl: url,
      model: model.trim(),
      vision,
      thinking,
      apiKey: apiKey.trim() ? apiKey.trim() : null,
      clearKey: clearKey || undefined,
    };
  };

  const persistConfig = async (silent = false): Promise<boolean> => {
    const req = buildSaveReq();
    setSaving(true);
    try {
      const next = await invoke<AiStatus>("ai_save_config", { req });
      onAiChange(next);
      setApiKey("");
      setClearKey(false);
      // 同步本地 settings 摘要，确保字幕面板立即感知 llmBaseUrl / llmModel 已就绪
      const cur = getState().settings;
      if (cur && (cur.llmBaseUrl !== next.baseUrl || cur.llmModel !== next.model || cur.llmVision !== next.vision)) {
        setSettings({
          llmProvider: next.provider,
          llmBaseUrl: next.baseUrl,
          llmModel: next.model,
          llmVision: next.vision,
          llmThinking: next.thinking,
        });
      }
      if (!silent) {
        setSavedFlash(true);
        if (flashTimer.current != null) window.clearTimeout(flashTimer.current);
        flashTimer.current = window.setTimeout(() => setSavedFlash(false), 2000);
      }
      return true;
    } catch (e) {
      notify("配置保存失败", errText(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTestRes(null);
    setTestErr(null);
    const saved = await persistConfig(true);
    if (!saved) return;
    setTesting(true);
    try {
      const res = await invoke<AiTestResult>("ai_test_connection");
      setTestRes(res);
    } catch (e) {
      setTestErr(errText(e));
    } finally {
      setTesting(false);
    }
  };

  const pullQwenVl = async () => {
    if (isPulling) return;
    setPulling(true);
    try {
      const r = await invoke<{ model: string }>("ai_ollama_pull", { model: "qwen2.5vl:7b" });
      const pulled = r?.model || "qwen2.5vl:7b";
      setModel(pulled);
      setBaseUrl("http://127.0.0.1:11434/v1");
      setVision(true);
      await loadStatus(true);
      notify("Qwen2.5-VL 看片模型已就绪", "点击下方「保存配置」即可用于免费拉片与双语翻译");
    } catch (e) {
      notify("模型拉取未完成", errText(e));
    } finally {
      setPulling(false);
    }
  };

  const activeCloud = CLOUD_PRESETS.find((p) => p.id === cloudId) ?? CLOUD_PRESETS[0];
  const hasSavedKey = Boolean(ai?.hasApiKey && !clearKey);
  const keyPlaceholder = hasSavedKey ? `已保存密钥（${ai?.apiKeyHint || "****"}），留空保持不变` : "sk-...";
  const effectiveUrl = ai?.baseUrl || s.llmBaseUrl || "";
  const effectiveModel = ai?.model || s.llmModel || "";
  const summarySub = effectiveUrl
    ? `${t("已设置")} · ${bare(effectiveUrl).slice(0, 34)}${effectiveModel ? ` · ${effectiveModel}` : ""}`
    : t("填一个 OpenAI 兼容的接口，本地的 Ollama 也可以");

  return (
    <>
      <h3 className="cp-set-h">API 与本地 Ollama 备用网关配置</h3>
      <div className="cp-group cp-ai-gateway-group">
        <button
          type="button"
          className="cp-ai-gateway-head"
          aria-expanded={expanded}
          onClick={onToggleExpand}
        >
          <div className="txt">
            <b>
              <span>OpenAI 兼容接口 · 自建千问 · 本地 Ollama</span>
              {usesApiInRoutes ? (
                <Badge tone="info" size="sm" dot>
                  当前路由使用中
                </Badge>
              ) : effectiveModel ? (
                <Badge tone="neutral" size="sm">
                  备用已保留
                </Badge>
              ) : null}
            </b>
            <small>{summarySub}</small>
          </div>
          <span className="cp-ai-gateway-toggle">
            <span>{expanded ? "收起" : "展开配置"}</span>
            <Icon icon={ArrowDown01Icon} size={15} className="cp-acp-chev" />
          </span>
        </button>

        <Collapse open={expanded}>
          <div className="cp-ai-card-inner">
            <div className="cp-ai-seg-wrap">
              <SegmentedControl<AiMode>
                size="sm"
                fullWidth
                aria-label="AI 接入方式"
                value={mode}
                onChange={switchMode}
                options={[
                  { value: "cloud", label: "云端 API · 推荐" },
                  { value: "ollama", label: "本地免费模型 · Ollama" },
                  { value: "custom", label: "自托管 / 自定义兼容网关" },
                ]}
              />
            </div>

            {mode === "cloud" && (
              <div className="cp-ai-body">
                <div className="cp-ai-pills-bar">
                  <div className="cp-ai-pills" role="radiogroup" aria-label="云端服务商">
                    {CLOUD_PRESETS.map((p) => {
                      const on = cloudId === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          className="cp-ai-provider-pill"
                          data-active={on || undefined}
                          onClick={() => selectCloudPreset(p)}
                        >
                          <span>{p.label}</span>
                          {p.vision && <i className="vl">VL</i>}
                        </button>
                      );
                    })}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="cp-ai-keylink"
                    iconRight={<Icon icon={SquareArrowUpRight02Icon} size={13} />}
                    onClick={() => openUrl(activeCloud.keyUrl)}
                  >
                    获取 API Key
                  </Button>
                </div>
                <p className="cp-ai-preset-desc">{activeCloud.desc}</p>
                <div className="cp-ai-grid2">
                  <ApiModelControl
                    label={t("模型")}
                    placeholder={activeCloud.model}
                    value={model}
                    baseUrl={baseUrl || activeCloud.baseUrl}
                    apiKey={apiKey}
                    provider={cloudId}
                    onChange={(v) => {
                      setModel(v);
                      if (v.trim()) setVision(isVisionModelName(v));
                    }}
                  />
                  <TextField
                    size="sm"
                    type="password"
                    label={
                      <span className="cp-field-lbl">
                        <span>API Key（{hasSavedKey ? t("修改") : t("填写")}）</span>
                        {hasSavedKey && (
                          <button type="button" className="cp-link cp-ai-clearkey" onClick={() => setClearKey(true)}>
                            清除已存密钥
                          </button>
                        )}
                      </span>
                    }
                    placeholder={keyPlaceholder}
                    value={apiKey}
                    inputClassName="mono"
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      if (clearKey && e.target.value) setClearKey(false);
                    }}
                  />
                </div>
                <div className="cp-ai-switches">
                  <Switch
                    placement="end"
                    size="sm"
                    label="支持视觉看图 / 拉片"
                    description="开启后可使用镜头级抽帧拉片；纯文本模型请关闭"
                    checked={vision}
                    onChange={(e) => setVision(e.target.checked)}
                  />
                  <Switch
                    placement="end"
                    size="sm"
                    label="深度思考模式 (Thinking)"
                    description="复杂叙事正反证推理更深入；日常双语字幕翻译建议关闭以提速"
                    checked={thinking}
                    onChange={(e) => setThinking(e.target.checked)}
                  />
                </div>
              </div>
            )}

            {mode === "ollama" && (
              <div className="cp-ai-body">
                {!ai?.ollama.installed ? (
                  <div className="cp-ai-ollama-empty">
                    <div className="txt">
                      <b>当前电脑未检测到 Ollama（免费在本地跑看片与翻译模型）</b>
                      <small>安装后无需 API Key，视频画面与台词全程在本机完成分析，零费用且保护隐私</small>
                    </div>
                    <div className="acts">
                      <Button
                        variant="primary"
                        size="sm"
                        className="cp-pill"
                        iconRight={<Icon icon={SquareArrowUpRight02Icon} size={13} />}
                        onClick={() => openUrl("https://ollama.com/download")}
                      >
                        前往下载 Ollama
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="cp-pill"
                        loading={refreshingOllama}
                        icon={<Icon icon={RepeatIcon} size={13} />}
                        onClick={() => loadStatus(true)}
                      >
                        重新检测
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="cp-ai-ollama-head">
                      <div className="st">
                        <Badge tone={ai.ollama.running ? "success" : "warning"} size="md" dot>
                          {ai.ollama.running ? "Ollama 正在运行" : "已安装 Ollama（调用时自动唤醒）"}
                        </Badge>
                        <span className="sub num">已装 {ai.ollama.models.length} 个本地模型</span>
                      </div>
                      <div className="acts">
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={refreshingOllama}
                          icon={<Icon icon={RepeatIcon} size={13} />}
                          onClick={() => loadStatus(true)}
                        >
                          重新检测
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          className="cp-pill"
                          loading={isPulling}
                          icon={<Icon icon={Download04Icon} size={14} />}
                          onClick={pullQwenVl}
                        >
                          一键拉取 Qwen2.5-VL 7B 看片模型
                        </Button>
                      </div>
                    </div>

                    {isPulling && (
                      <div className="cp-ai-pull-prog">
                        <div className="top">
                          <span>{pullTask?.note || pullTask?.title || "正在拉取 Qwen2.5-VL 7B 视觉看片模型…"}</span>
                          <span className="num">{etaText(pullTask?.eta) || `${Math.round(pullTask?.pct ?? 0)}%`}</span>
                        </div>
                        <ProgressBar p={(pullTask?.pct ?? 0) / 100} indeterminate={!pullTask || pullTask.pct <= 0} tick={500} label="拉取 Ollama 模型" />
                      </div>
                    )}

                    <div className="cp-ai-grid2">
                      <ApiModelControl
                        label={t("模型")}
                        placeholder="qwen2.5vl:7b"
                        value={model}
                        baseUrl={baseUrl || "http://127.0.0.1:11434/v1"}
                        provider="ollama"
                        initialModels={ai.ollama.models}
                        onChange={(v) => {
                          setModel(v);
                          if (v.trim()) setVision(isVisionModelName(v));
                        }}
                      />
                      <TextField
                        size="sm"
                        label={t("接口地址")}
                        placeholder="http://127.0.0.1:11434/v1"
                        value={baseUrl}
                        inputClassName="mono"
                        spellCheck={false}
                        onChange={(e) => setBaseUrl(e.target.value)}
                      />
                    </div>
                    <div className="cp-ai-switches">
                      <Switch
                        placement="end"
                        size="sm"
                        label="支持视觉看图 / 拉片"
                        description="Qwen2.5-VL / LLaVA / Gemma3 等多模态模型可开启"
                        checked={vision}
                        onChange={(e) => setVision(e.target.checked)}
                      />
                      <Switch
                        placement="end"
                        size="sm"
                        label="深度思考模式 (Thinking)"
                        checked={thinking}
                        onChange={(e) => setThinking(e.target.checked)}
                      />
                    </div>
                  </>
                )}
              </div>
            )}

            {mode === "custom" && (
              <div className="cp-ai-body">
                <TextField
                  size="sm"
                  label={t("接口地址")}
                  placeholder="https://emapi.morewater.top/v1"
                  value={baseUrl}
                  inputClassName="mono"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
                <div className="cp-ai-grid2">
                  <ApiModelControl
                    label={t("模型")}
                    placeholder="huihui-qwen3.8-27b-abliterated-nvfp4"
                    value={model}
                    baseUrl={baseUrl}
                    apiKey={apiKey}
                    provider={customProvider}
                    onChange={(v) => {
                      setModel(v);
                      if (v.trim()) setVision(isVisionModelName(v));
                    }}
                  />
                  <TextField
                    size="sm"
                    type="password"
                    label={
                      <span className="cp-field-lbl">
                        <span>{t("密钥（本地的可以不填）")}</span>
                        {hasSavedKey && (
                          <button type="button" className="cp-link cp-ai-clearkey" onClick={() => setClearKey(true)}>
                            清除
                          </button>
                        )}
                      </span>
                    }
                    placeholder={keyPlaceholder}
                    value={apiKey}
                    inputClassName="mono"
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      if (clearKey && e.target.value) setClearKey(false);
                    }}
                  />
                </div>
                <div className="cp-ai-switches">
                  <Switch
                    placement="end"
                    size="sm"
                    label="支持视觉看图 / 拉片"
                    description="开启后测试连接会加跑双色块视觉自检，用于多维分镜深度拉片"
                    checked={vision}
                    onChange={(e) => setVision(e.target.checked)}
                  />
                  <Switch
                    placement="end"
                    size="sm"
                    label="深度思考模式 (Thinking)"
                    description="适配自托管 Qwen3 / DeepSeek-R1 等推理模型"
                    checked={thinking}
                    onChange={(e) => setThinking(e.target.checked)}
                  />
                </div>
              </div>
            )}

            <div className="cp-ai-foot">
              <div className="left">
                {savedFlash && (
                  <span className="cp-saved-hint" role="status">
                    <Icon icon={Tick02Icon} size={13} stroke={2.2} />
                    网关配置已保存
                  </span>
                )}
              </div>
              <div className="acts">
                <Button
                  variant="secondary"
                  size="sm"
                  className="cp-pill"
                  loading={testing}
                  disabled={!baseUrl.trim() || !model.trim() || saving}
                  icon={<Icon icon={SparklesIcon} size={14} />}
                  onClick={runTest}
                >
                  测试连接与视觉自检
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="cp-pill"
                  loading={saving}
                  disabled={!baseUrl.trim() || !model.trim() || testing}
                  onClick={() => persistConfig(false)}
                >
                  保存网关配置
                </Button>
              </div>
            </div>

            <Collapse open={Boolean(testRes || testErr)}>
              {(testRes || testErr) && (
                <div
                  className="cp-note cp-ai-test-note"
                  data-tone={testErr || !testRes?.ok ? "err" : testRes.visionTested && testRes.visionOk ? "ok" : "warn"}
                >
                  <Icon icon={testErr || !testRes?.ok ? Alert02Icon : CheckmarkCircle02Icon} size={16} />
                  <div className="grow">
                    {testErr ? (
                      <>
                        连接测试未通过
                        <small>{testErr}</small>
                      </>
                    ) : !testRes?.ok ? (
                      <>
                        连接测试未通过
                        <small>{testRes?.reply || testRes?.visionNote || "请检查接口地址、模型名称与 API Key"}</small>
                      </>
                    ) : testRes.visionTested && testRes.visionOk ? (
                      <>
                        <span className="num">✓ 连通正常 ({testRes.latencyMs}ms) · 视觉双色块自检通过（支持深度拉片与高光切片）</span>
                        {(testRes.visionNote || testRes.reply) && <small>{testRes.visionNote || testRes.reply}</small>}
                      </>
                    ) : (
                      <>
                        <span className="num">
                          ✓ 文本对话正常 ({testRes.latencyMs}ms) · 当前模型不支持看图（可使用台词高光切片与双语字幕翻译）
                        </span>
                        {testRes.visionNote && <small>{testRes.visionNote}</small>}
                      </>
                    )}
                  </div>
                </div>
              )}
            </Collapse>
          </div>
        </Collapse>
      </div>
    </>
  );
}

/* ---------------- Section 4A: 本地语音转文字（内置 Metal 引擎 · 免 Python） ---------------- */

function WhisperCard() {
  const { state, model, task } = useWhisper();
  const m = modelInfo(model);
  const sub =
    state === "checking"
      ? t("正在检查…")
      : state === "ready"
        ? t("可以用 · 在这台电脑上识别，不上传")
        : state === "need_model"
          ? t("「{name}」模型还没下载 · {size}", { name: m.label, size: m.model })
          : state === "installing"
            ? task?.note || t("正在准备…")
            : t("给没有字幕的视频生成字幕 · 要下载 {size}", { size: m.full });

  return (
    <>
      <h3 className="cp-set-h">
        {t("字幕")} · 本地语音转文字（{platform === "mac" ? "内置 Metal 引擎" : "内置原生离线引擎"} · 免 Python）
      </h3>
      <div className="cp-group">
        <div className="cp-set-row">
          <div>
            <b>
              {t("语音转文字")}
              {state === "ready" && (
                <Badge tone="success" size="sm" dot>
                  {platform === "mac" ? "Metal 就绪" : "引擎就绪"}
                </Badge>
              )}
            </b>
            <small>{sub}</small>
            <small className="cp-ai-metal-note">
              {platform === "mac"
                ? "内置 Apple Silicon Metal 加速引擎，无需安装 Python；自动优选国内高速镜像下载模型"
                : "内置原生离线语音识别引擎，无需安装 Python；自动优选国内高速镜像下载模型"}
            </small>
            {state === "installing" && (
              <div className="cp-tprog">
                <ProgressBar p={(task?.pct ?? 0) / 100} indeterminate={!task || task.pct <= 0} tick={900} label={t("安装语音识别")} />
                <span className="num">{etaText(task?.eta) || `${Math.round(task?.pct ?? 0)}%`}</span>
              </div>
            )}
          </div>
          <div className="acts">
            <Select
              size="sm"
              aria-label={t("识别模型")}
              className="cp-set-select"
              value={model}
              disabled={state === "installing"}
              onChange={(v) => setSettings({ whisperModel: v })}
              options={WHISPER_MODELS.map((x) => ({ value: x.value, label: x.label, description: x.model }))}
            />
            {(state === "need_model" || state === "need_install") && (
              <Button variant="secondary" size="sm" className="cp-pill" onClick={installWhisper}>
                {state === "need_model" ? t("下载") : t("安装")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/* ---------------- Section 4B: 自动化流水线与外部联动 ---------------- */

function AutomationCard({ s }: { s: Settings }) {
  const presets = useApp((st) => st.presets);
  const [hookCmd, setHookCmd] = useState(s.postHookCmd ?? "");
  const [hookSaved, setHookSaved] = useState(false);
  const [testingHook, setTestingHook] = useState(false);
  const [hookRes, setHookRes] = useState<{ exitCode: number; output: string } | null>(null);
  const [hookErr, setHookErr] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => setHookCmd(s.postHookCmd ?? ""), [s.postHookCmd]);
  useEffect(
    () => () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const saveHook = () => {
    const trimmed = hookCmd.trim();
    if (trimmed === (s.postHookCmd ?? "")) return;
    setSettings({ postHookCmd: trimmed }).then(() => {
      setHookSaved(true);
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setHookSaved(false), 1600);
    });
  };

  const testHook = async () => {
    const cmd = hookCmd.trim();
    if (!cmd) return;
    setTestingHook(true);
    setHookRes(null);
    setHookErr(null);
    if (cmd !== (s.postHookCmd ?? "")) await setSettings({ postHookCmd: cmd });
    try {
      const res = await invoke<{ exitCode: number; output: string }>("ai_run_hook_test", { cmd });
      setHookRes(res);
    } catch (e) {
      setHookErr(errText(e));
    } finally {
      setTestingHook(false);
    }
  };

  const presetOptions = [{ value: "", label: "不使用预设" }, ...presets.map((p) => ({ value: p.name, label: p.name }))];

  return (
    <>
      <h3 className="cp-set-h">自动化流水线与外部联动</h3>
      <div className="cp-group">
        <div className="cp-set-sw">
          <Switch
            placement="end"
            label="复制视频链接后自动静默加入下载"
            description="检测到复制视频链接后无需确认直接入队，适合连续采集素材"
            checked={s.clipAutoAdd ?? false}
            onChange={(e) => setSettings({ clipAutoAdd: e.target.checked })}
          />
        </div>
        <div className="cp-set-row">
          <div>
            <b>静默入队默认预设</b>
            <small>自动加入下载时顺带执行的后处理流水线</small>
          </div>
          <Select
            size="sm"
            aria-label="静默入队默认预设"
            className="cp-set-select wide"
            value={s.clipDefaultPreset ?? ""}
            onChange={(v) => setSettings({ clipDefaultPreset: v })}
            options={presetOptions}
          />
        </div>
        <div className="cp-ai-hook-box">
          <div className="cp-ai-hook-row">
            <TextField
              size="sm"
              className="grow"
              label={
                <span className="cp-field-lbl">
                  <span>下载完成后联动命令 (Post-Hook)</span>
                  {hookSaved && (
                    <span className="cp-saved-hint" role="status">
                      <Icon icon={Tick02Icon} size={12} stroke={2.2} />
                      已保存
                    </span>
                  )}
                </span>
              }
              placeholder='例如：dsh upload --video "{file}" --title "{title}"'
              hint="可用占位符 {file} {title} {url} 与环境变量 SDOWN_FILE / SDOWN_TITLE / SDOWN_URL"
              value={hookCmd}
              inputClassName="mono"
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => {
                setHookCmd(e.target.value);
                if (hookSaved) setHookSaved(false);
              }}
              onBlur={saveHook}
              onKeyDown={(e) => e.key === "Enter" && saveHook()}
            />
            <Button
              variant="secondary"
              size="sm"
              className="cp-pill cp-ai-hook-btn"
              loading={testingHook}
              disabled={!hookCmd.trim()}
              onClick={testHook}
            >
              测试钩子
            </Button>
          </div>
          <Collapse open={Boolean(hookRes || hookErr)}>
            {(hookRes || hookErr) && (
              <div className="cp-ai-hook-out" data-ok={hookRes?.exitCode === 0 || undefined} data-err={Boolean(hookErr || (hookRes && hookRes.exitCode !== 0)) || undefined}>
                <div className="hd num">
                  {hookErr ? "✕ 执行出错" : hookRes?.exitCode === 0 ? "✓ 钩子测试通过 · 返回码 0" : `✕ 返回码 ${hookRes?.exitCode}`}
                </div>
                <pre className="mono">{(hookErr || hookRes?.output || "（无标准输出）").trim().slice(0, 600)}</pre>
              </div>
            )}
          </Collapse>
        </div>
      </div>
    </>
  );
}
