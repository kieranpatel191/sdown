// 多角色拉片 Skill 可视化设计工坊与提示词编辑器（SkillWorkshopModal.tsx）
// 支持：官方 7 大预置大师角色微调与一键恢复默认、新建/克隆自定义角色、光标处一键插入动态变量、JSON 导入导出。
import {
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  Folder01Icon,
  PlusSignIcon,
  RefreshIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, type SelectOption } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { TextField } from "@/components/ui/text-field";
import { errText, invoke } from "@/lib/bridge";
import { notify } from "@/lib/notify";
import { Icon } from "@/parts";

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

export type AcpStatusPayload = {
  agents: { id: string; label: string; installed: boolean }[];
  routes: {
    visionRoute: { mode: string; agent: string; model: string };
    imageRoute: { mode: string; agent: string; apiProvider: string; apiModel: string };
  };
};

/** 离线兜底 7 大内置大师拉片角色（正常情况下优先采用后端 skills_list 返回值） */
export const FALLBACK_MASTER_SKILLS: BreakdownSkill[] = [
  {
    id: "director_camera",
    name: "导演与摄影视听调度",
    icon: "🎥",
    tagline: "逐镜拆解景别递进、机位轴线、场面调度与情绪光影张力",
    category: "导演视听",
    builtin: true,
    modified: false,
    frameCount: 10,
    includeTranscript: true,
    systemPrompt:
      "你是拥有二十年电影与广告执导经验的摄影指导（DP）与导演讲师，只基于真实画面帧与台词证据剖析视听语言，绝不空谈套话，所有关键判断均标注精确 [MM:SS] 时间码。",
    promptTemplate:
      "请对影片《{{video_title}}》（总时长 {{duration}}，分辨率 {{resolution}}，本次拆解区间 {{time_range}}）进行导演与摄影视听拉片。\n\n【抽帧时间轴清单】\n{{keyframes_list}}\n\n【带时间戳台词字幕轨】\n{{transcript}}",
    outputGuide:
      "## 1. 全片视听风格总评\n## 2. 逐镜视听调度拆解表（含 镜号 | 时间码 | 景别与运镜 | 光影与构图 | 导演叙事意图）\n## 3. 核心高光调度段落精析\n## 4. 可复用的实拍机位与布光清单",
  },
  {
    id: "viral_short",
    name: "爆款短视频操盘手",
    icon: "🔥",
    tagline: "解剖前 3 秒黄金钩子、完播留存卡点、情绪共鸣与同款翻拍脚本",
    category: "爆款运营",
    builtin: true,
    modified: false,
    frameCount: 10,
    includeTranscript: true,
    systemPrompt:
      "你是千万级爆款短视频内容策略总监，精通黄金前 3 秒视觉/文案双钩子、信息密度节奏、情绪过山车与评论区互动锚点，输出可直接落地的像素级翻拍表格。",
    promptTemplate:
      "请从爆款增长与完播率视角拆解《{{video_title}}》（区间 {{time_range}}，总时长 {{duration}}）。\n\n【关键帧采样】\n{{keyframes_list}}\n\n【逐字稿与台词轨】\n{{transcript}}",
    outputGuide:
      "## 1. 爆款基因与前 3 秒钩子诊断\n## 2. 留存节奏与情绪波峰拆解\n## 3. 1:1 可复用翻拍分镜脚本表（时间区间 | 画面动作 | 口播文案/花字 | 留存心机）\n## 4. 标题与评论区转化钩子建议",
  },
  {
    id: "screenwriter_arc",
    name: "剧作叙事与情绪曲线",
    icon: "✍️",
    tagline: "梳理起承转合节拍表、人物潜台词、冲突升级与信息差悬念",
    category: "编剧叙事",
    builtin: true,
    modified: false,
    frameCount: 6,
    includeTranscript: true,
    systemPrompt:
      "你是资深电影剧本医生与叙事结构学者，擅长从视听细节与对白交锋中还原人物欲望、阻碍、潜台词与叙事节拍（Beat Sheet）。",
    promptTemplate:
      "请对《{{video_title}}》（分析区间 {{time_range}}）做剧作结构与人物潜台词拉片。\n\n【画面关键帧】\n{{keyframes_list}}\n\n【台词字幕轨】\n{{transcript}}",
    outputGuide:
      "## 1. 核心戏剧冲突与叙事母题\n## 2. 剧作节拍表（时间码 | 叙事节拍 | 表面动作/台词 | 人物真实潜台词）\n## 3. 情绪升降曲线与悬念铺垫\n## 4. 叙事亮点与可优化空间",
  },
  {
    id: "art_color_prompt",
    name: "美术色彩与生图反推",
    icon: "🎨",
    tagline: "提炼电影级配色方案、服化道质感，反推 MJ / Flux 中英双语提示词",
    category: "美术与生图",
    builtin: true,
    modified: false,
    frameCount: 10,
    includeTranscript: false,
    systemPrompt:
      "你是电影美术指导（Production Designer）兼 AI 视觉提示词专家，精准提炼主辅色温对比、材质肌理、镜头焦段，并为代表性画面编写可直接用于 Midjourney / Flux / 即梦的高还原度提示词。",
    promptTemplate:
      "请拆解《{{video_title}}》（分辨率 {{resolution}}，区间 {{time_range}}）的美术置景、色彩情绪，并反推代表镜头的生图/生视频提示词。\n\n【关键帧清单】\n{{keyframes_list}}",
    outputGuide:
      "## 1. 视觉美学体系与色彩冷暖母题\n## 2. 置景、道具与材质细节拆解\n## 3. 代表镜头视觉时间码档案表\n## 4. 高还原 AI 生图 / 生视频反推提示词（代码块可直接复制）",
  },
  {
    id: "sound_rhythm",
    name: "声音设计与剪辑卡点",
    icon: "🎧",
    tagline: "剖析剪辑气口、动势顺接（Match Cut）、配乐情绪转折与留白",
    category: "声音与剪辑",
    builtin: true,
    modified: false,
    frameCount: 16,
    includeTranscript: true,
    systemPrompt:
      "你是金剪刀级剪辑指导与声音设计师，对镜头长短呼吸（ASL）、动势切点、J-Cut / L-Cut 声画错位以及环境音留白极度敏锐。",
    promptTemplate:
      "请剖析《{{video_title}}》（区间 {{time_range}}，总时长 {{duration}}）的剪辑节奏与声画关系。\n\n【高密抽帧清单】\n{{keyframes_list}}\n\n【台词与音频时间轴】\n{{transcript}}",
    outputGuide:
      "## 1. 剪辑节奏总评与平均镜长呼吸感\n## 2. 关键切点与转场技巧逐段表（时间码 | 前后镜衔接方式 | 声音/台词配合 | 节奏作用）\n## 3. 声画对位与情绪留白精析\n## 4. 粗剪与精剪实操借鉴",
  },
  {
    id: "knowledge_notes",
    name: "深度访谈与知识提炼",
    icon: "📝",
    tagline: "为播客、公开课与深度测评构建结构化论证脑图、金句与行动清单",
    category: "知识提炼",
    builtin: true,
    modified: false,
    frameCount: 6,
    includeTranscript: true,
    systemPrompt:
      "你是深度内容主编与研究分析师，擅长从长访谈、演讲与知识视频中剥离噪音，提炼核心论点、真实案例数据、反常识洞见，并保留精准时间码索引。",
    promptTemplate:
      "请将《{{video_title}}》（总时长 {{duration}}，分析区间 {{time_range}}）整理为可直接归档至 Notion / Obsidian 的深度结构化学习报告。\n\n【画面板书/PPT 关键帧】\n{{keyframes_list}}\n\n【完整带时间戳字幕】\n{{transcript}}",
    outputGuide:
      "## 1. 三句话核心结论（TL;DR）\n## 2. 章节逻辑与核心论点拆解（附 [MM:SS] 定位）\n## 3. 原话高光金句摘录表（时间码 | 原话金句 | 适用场景）\n## 4. 立即可执行的行动清单（Action Items）",
  },
  {
    id: "commercial_ad",
    name: "商业广告与转化拆解",
    icon: "💡",
    tagline: "拆解人群痛点唤醒、信任背书锚点、产品视觉锤与 CTA 转化闭环",
    category: "广告创意",
    builtin: true,
    modified: false,
    frameCount: 10,
    includeTranscript: true,
    systemPrompt:
      "你是顶尖商业品牌创意总监与效果广告投放专家，精通痛点场景化、产品视觉锤（Visual Hammer）、信任状建立与临门一脚转化说服模型。",
    promptTemplate:
      "请从品牌心智与商业转化双视角拆解《{{video_title}}》（区间 {{time_range}}）。\n\n【关键帧画面】\n{{keyframes_list}}\n\n【口播与字幕文案】\n{{transcript}}",
    outputGuide:
      "## 1. 目标受众与核心买点定位\n## 2. 说服链路逐秒拆解表（时间码 | 说服阶段 | 视觉呈现/卖点演示 | 文案话术）\n## 3. 视觉锤与信任背书亮点\n## 4. 同品类投放测试变体建议（A/B Hooks）",
  },
];

const EMOJI_PALETTE = ["🎬", "🎥", "🔥", "✍️", "🎨", "🎧", "📝", "💡", "🧠", "🎭", "🔍", "🏆"];

const PRESET_CATEGORIES = [
  "导演视听",
  "爆款运营",
  "编剧叙事",
  "美术与生图",
  "声音与剪辑",
  "知识提炼",
  "广告创意",
  "自定义视角",
];

const TEMPLATE_VARIABLES: { label: string; token: string }[] = [
  { label: "+ 片名 {{video_title}}", token: "{{video_title}}" },
  { label: "+ 总时长 {{duration}}", token: "{{duration}}" },
  { label: "+ 分析区间 {{time_range}}", token: "{{time_range}}" },
  { label: "+ 分辨率 {{resolution}}", token: "{{resolution}}" },
  { label: "+ 台词字幕轨 {{transcript}}", token: "{{transcript}}" },
  { label: "+ 抽帧清单 {{keyframes_list}}", token: "{{keyframes_list}}" },
];

function createBlankCustomSkill(): BreakdownSkill {
  return {
    id: `custom_${Date.now().toString(36)}`,
    name: "我的专属拉片视角",
    icon: "🎭",
    tagline: "聚焦特定创作维度的自定义深度拉片分析",
    category: "自定义视角",
    builtin: false,
    modified: false,
    frameCount: 10,
    includeTranscript: true,
    systemPrompt:
      "你是资深影视与新媒体内容拆解专家。请严格结合抽样画面帧与台词时间戳给出有理有据的分析，所有关键镜头与结论请标注 [MM:SS] 时间码。",
    promptTemplate:
      "请对视频《{{video_title}}》（总时长 {{duration}}，分辨率 {{resolution}}，分析区间 {{time_range}}）进行深度拉片拆解。\n\n【画面抽帧清单】\n{{keyframes_list}}\n\n【带时间戳台词轨】\n{{transcript}}",
    outputGuide:
      "## 1. 核心视听与内容总评\n## 2. 逐段关键节点拆解表（时间码 | 画面事实 | 表达亮点 | 可借鉴手法）\n## 3. 核心实操复用建议",
  };
}

export type SkillWorkshopModalProps = {
  open: boolean;
  initialSkillId?: string | null;
  skills: BreakdownSkill[];
  onOpenChange: (open: boolean) => void;
  onSkillsChanged: (nextSkills: BreakdownSkill[], preferSelectId?: string) => void;
};

export function SkillWorkshopModal({
  open,
  initialSkillId,
  skills,
  onOpenChange,
  onSkillsChanged,
}: SkillWorkshopModalProps) {
  const [activeId, setActiveId] = useState<string>("");
  const [draft, setDraft] = useState<BreakdownSkill>(() => skills[0] ?? createBlankCustomSkill());
  const [unsavedCustom, setUnsavedCustom] = useState<BreakdownSkill | null>(null);
  const [busyAction, setBusyAction] = useState<"" | "save" | "reset" | "delete" | "import">("");

  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 打开工坊时定位到指定角色（若无则选中首项）
  useEffect(() => {
    if (!open) return;
    setUnsavedCustom(null);
    const target =
      (initialSkillId ? skills.find((s) => s.id === initialSkillId) : null) ??
      skills[0] ??
      createBlankCustomSkill();
    setActiveId(target.id);
    setDraft({ ...target });
  }, [open, initialSkillId]);

  const combinedSkills = useMemo(() => {
    if (!unsavedCustom) return skills;
    if (skills.some((s) => s.id === unsavedCustom.id)) return skills;
    return [...skills, unsavedCustom];
  }, [skills, unsavedCustom]);

  const builtinSkills = useMemo(() => combinedSkills.filter((s) => s.builtin), [combinedSkills]);
  const customSkills = useMemo(() => combinedSkills.filter((s) => !s.builtin), [combinedSkills]);

  const categoryOptions: SelectOption[] = useMemo(() => {
    const set = new Set(PRESET_CATEGORIES);
    if (draft.category?.trim()) set.add(draft.category.trim());
    return Array.from(set).map((c) => ({ value: c, label: c }));
  }, [draft.category]);

  const frameSegValue = useMemo<"6" | "10" | "16">(() => {
    if (draft.frameCount <= 7) return "6";
    if (draft.frameCount >= 14) return "16";
    return "10";
  }, [draft.frameCount]);

  const selectSkillInSidebar = (s: BreakdownSkill) => {
    setActiveId(s.id);
    if (unsavedCustom && s.id === unsavedCustom.id) {
      setDraft({ ...unsavedCustom });
    } else {
      setDraft({ ...s });
    }
  };

  const handleCreateNewRole = () => {
    const fresh = createBlankCustomSkill();
    setUnsavedCustom(fresh);
    setActiveId(fresh.id);
    setDraft(fresh);
    requestAnimationFrame(() => {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    });
  };

  const handleCloneAsNew = () => {
    const cloned: BreakdownSkill = {
      ...draft,
      id: `custom_${Date.now().toString(36)}`,
      name: `${draft.name.replace(/（副本）$/, "")}（副本）`,
      builtin: false,
      modified: false,
    };
    setUnsavedCustom(cloned);
    setActiveId(cloned.id);
    setDraft(cloned);
    notify("已复制为新角色草稿", "修改名称或提示词后点击右下角保存即可生效");
    requestAnimationFrame(() => {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    });
  };

  const insertVariableAtCursor = (token: string) => {
    const el = promptRef.current;
    if (!el) {
      setDraft((prev) => ({
        ...prev,
        promptTemplate: `${prev.promptTemplate}${prev.promptTemplate.endsWith("\n") ? "" : " "}${token}`,
      }));
      return;
    }
    const start = el.selectionStart ?? draft.promptTemplate.length;
    const end = el.selectionEnd ?? start;
    const before = draft.promptTemplate.slice(0, start);
    const after = draft.promptTemplate.slice(end);
    const nextVal = `${before}${token}${after}`;
    setDraft((prev) => ({ ...prev, promptTemplate: nextVal }));
    requestAnimationFrame(() => {
      el.focus();
      const caret = start + token.length;
      el.setSelectionRange(caret, caret);
    });
  };

  const handleSaveSkill = async () => {
    const cleanName = draft.name.trim();
    if (!cleanName) {
      notify("请填写角色名称", "例如「纪录片叙事顾问」或「带货脚本拆解师」");
      nameInputRef.current?.focus();
      return;
    }
    if (busyAction) return;
    setBusyAction("save");
    const payload: BreakdownSkill = {
      ...draft,
      name: cleanName,
      icon: draft.icon.trim() || "🎭",
      category: draft.category.trim() || "自定义视角",
      tagline: draft.tagline.trim() || "自定义结构化视频拉片视角",
      modified: draft.builtin ? true : false,
    };
    try {
      const updatedList = await invoke<BreakdownSkill[]>("skills_save", { skill: payload });
      const finalList =
        Array.isArray(updatedList) && updatedList.length > 0
          ? updatedList
          : combinedSkills.map((s) => (s.id === payload.id ? payload : s));
      setUnsavedCustom(null);
      onSkillsChanged(finalList, payload.id);
      notify(`已保存拉片角色「${payload.name}」`, "现已可在工作台直接选用该角色拉片");
      onOpenChange(false);
    } catch (e) {
      notify("保存拉片 Skill 失败", errText(e));
    } finally {
      setBusyAction("");
    }
  };

  const handleResetBuiltin = async () => {
    if (!draft.builtin || busyAction) return;
    setBusyAction("reset");
    try {
      const updatedList = await invoke<BreakdownSkill[]>("skills_reset", { id: draft.id });
      if (Array.isArray(updatedList) && updatedList.length > 0) {
        onSkillsChanged(updatedList, draft.id);
        const restored = updatedList.find((s) => s.id === draft.id);
        if (restored) setDraft({ ...restored });
      }
      notify("已恢复官方默认提示词", draft.name);
    } catch (e) {
      notify("恢复默认提示词失败", errText(e));
    } finally {
      setBusyAction("");
    }
  };

  const handleDeleteCustom = async () => {
    if (draft.builtin || busyAction) return;
    // 若是尚未落盘的临时草稿，直接移除草稿并切回首个内置角色
    if (unsavedCustom && draft.id === unsavedCustom.id && !skills.some((s) => s.id === draft.id)) {
      setUnsavedCustom(null);
      const fallback = skills[0] ?? FALLBACK_MASTER_SKILLS[0];
      setActiveId(fallback.id);
      setDraft({ ...fallback });
      return;
    }
    setBusyAction("delete");
    try {
      const updatedList = await invoke<BreakdownSkill[]>("skills_delete", { id: draft.id });
      const finalList =
        Array.isArray(updatedList) && updatedList.length > 0
          ? updatedList
          : skills.filter((s) => s.id !== draft.id);
      const nextTarget = finalList[0] ?? FALLBACK_MASTER_SKILLS[0];
      onSkillsChanged(finalList, nextTarget.id);
      setActiveId(nextTarget.id);
      setDraft({ ...nextTarget });
      notify("已删除自定义拉片角色", draft.name);
    } catch (e) {
      notify("删除自定义角色失败", errText(e));
    } finally {
      setBusyAction("");
    }
  };

  const handleExportJson = () => {
    const exportPayload = customSkills.length > 0 ? customSkills : [draft];
    const jsonText = JSON.stringify(exportPayload, null, 2);
    const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName =
      exportPayload.length === 1
        ? `captae-skill-${exportPayload[0].id}.json`
        : "captae-custom-skills.json";
    a.href = url;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("已导出拉片角色 JSON", `共包含 ${exportPayload.length} 个角色配置`);
  };

  const handleImportJsonFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusyAction("import");
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const valid: BreakdownSkill[] = items
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string"))
        .map((x, idx) => ({
          id:
            typeof x.id === "string" && x.id.trim() && !skills.some((b) => b.builtin && b.id === x.id)
              ? x.id.trim()
              : `custom_${Date.now().toString(36)}_${idx}`,
          name: String(x.name || "导入角色").trim(),
          icon: typeof x.icon === "string" && x.icon.trim() ? x.icon.trim() : "🎭",
          tagline: typeof x.tagline === "string" ? x.tagline : "从 JSON 导入的拉片视角",
          category: typeof x.category === "string" && x.category.trim() ? x.category.trim() : "自定义视角",
          builtin: false,
          modified: false,
          frameCount: typeof x.frameCount === "number" && x.frameCount > 0 ? x.frameCount : 10,
          includeTranscript: typeof x.includeTranscript === "boolean" ? x.includeTranscript : true,
          systemPrompt: typeof x.systemPrompt === "string" ? x.systemPrompt : "",
          promptTemplate: typeof x.promptTemplate === "string" ? x.promptTemplate : "",
          outputGuide: typeof x.outputGuide === "string" ? x.outputGuide : "",
        }));

      if (!valid.length) {
        notify("JSON 格式无法识别", "请选择包含拉片角色字段的有效 JSON 文件");
        return;
      }

      let latestList = skills;
      for (const item of valid) {
        const res = await invoke<BreakdownSkill[]>("skills_save", { skill: item });
        if (Array.isArray(res) && res.length > 0) latestList = res;
      }
      const picked = latestList.find((s) => s.id === valid[0].id) ?? valid[0];
      setUnsavedCustom(null);
      onSkillsChanged(latestList, picked.id);
      setActiveId(picked.id);
      setDraft({ ...picked });
      notify(`成功导入 ${valid.length} 个拉片角色`, picked.name);
    } catch (err) {
      notify("导入 JSON 失败", errText(err));
    } finally {
      setBusyAction("");
    }
  };

  return (
    <Dialog
      className="cp st-ws-dlg"
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      width={920}
      title="🎭 多角色拉片 Skill 设计工坊"
      description="自由审阅与微调 7 大官方大师提示词，或创建属于你团队的专属审片/拆解角色"
      closeLabel="关闭"
      footer={
        <div className="st-ws-foot">
          <div className="st-ws-foot-left">
            <Button
              size="sm"
              variant="secondary"
              className="cp-pill"
              disabled={Boolean(busyAction)}
              icon={<Icon icon={Copy01Icon} size={13.5} />}
              onClick={handleCloneAsNew}
            >
              复制为新角色
            </Button>

            {draft.builtin && draft.modified && (
              <Button
                size="sm"
                variant="ghost"
                loading={busyAction === "reset"}
                disabled={Boolean(busyAction)}
                icon={<Icon icon={RefreshIcon} size={13.5} />}
                onClick={() => void handleResetBuiltin()}
              >
                恢复官方默认提示词
              </Button>
            )}

            {!draft.builtin && (
              <Button
                size="sm"
                variant="destructive"
                className="cp-pill"
                loading={busyAction === "delete"}
                disabled={Boolean(busyAction)}
                icon={<Icon icon={Delete02Icon} size={13.5} />}
                onClick={() => void handleDeleteCustom()}
              >
                删除角色
              </Button>
            )}
          </div>

          <div className="st-ws-foot-right">
            <Button
              size="sm"
              variant="secondary"
              className="cp-pill"
              disabled={Boolean(busyAction)}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              className="cp-pill"
              loading={busyAction === "save"}
              disabled={Boolean(busyAction)}
              icon={<Icon icon={SparklesIcon} size={13.5} />}
              onClick={() => void handleSaveSkill()}
            >
              保存此拉片 Skill
            </Button>
          </div>
        </div>
      }
    >
      <div className="st-ws-layout">
        {/* 左栏（250px）：角色分组列表 + 新建 + 导入导出 JSON */}
        <aside className="st-ws-sidebar" aria-label="拉片角色列表">
          <button
            type="button"
            className="st-ws-new-btn"
            onClick={handleCreateNewRole}
          >
            <Icon icon={PlusSignIcon} size={14} />
            <span>+ 新建拉片角色</span>
          </button>

          <div className="st-ws-list-scroll">
            <div className="st-ws-group">
              <div className="st-ws-group-hd">
                <span>官方预置大师角色</span>
                <span className="num">{builtinSkills.length}</span>
              </div>
              {builtinSkills.map((s) => {
                const selected = s.id === activeId;
                return (
                  <button
                    key={s.id}
                    type="button"
                    className="st-ws-nav-item"
                    aria-selected={selected}
                    onClick={() => selectSkillInSidebar(s)}
                  >
                    <span className="st-ws-nav-ico" aria-hidden="true">{s.icon}</span>
                    <span className="st-ws-nav-name">{s.name}</span>
                    {s.modified && <span className="st-ws-mod-badge">已改</span>}
                  </button>
                );
              })}
            </div>

            <div className="st-ws-group">
              <div className="st-ws-group-hd">
                <span>我的自定义角色</span>
                <span className="num">{customSkills.length}</span>
              </div>
              {customSkills.length === 0 ? (
                <div className="st-ws-empty-custom">
                  点击上方「+ 新建拉片角色」或克隆任意大师角色即可定制专属视角
                </div>
              ) : (
                customSkills.map((s) => {
                  const selected = s.id === activeId;
                  const isDraftOnly = unsavedCustom?.id === s.id && !skills.some((x) => x.id === s.id);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      className="st-ws-nav-item"
                      aria-selected={selected}
                      onClick={() => selectSkillInSidebar(s)}
                    >
                      <span className="st-ws-nav-ico" aria-hidden="true">{s.icon}</span>
                      <span className="st-ws-nav-name">{s.name}</span>
                      {isDraftOnly && <span className="st-ws-mod-badge">草稿</span>}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="st-ws-io-bar">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: "none" }}
              onChange={(e) => void handleImportJsonFile(e)}
            />
            <button
              type="button"
              className="st-ws-io-btn"
              disabled={Boolean(busyAction)}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon icon={Folder01Icon} size={12.5} />
              <span>导入 JSON</span>
            </button>
            <button
              type="button"
              className="st-ws-io-btn"
              disabled={Boolean(busyAction)}
              onClick={handleExportJson}
            >
              <Icon icon={Download04Icon} size={12.5} />
              <span>导出 JSON</span>
            </button>
          </div>
        </aside>

        {/* 右栏：可视化提示词设计面板 */}
        <div className="st-ws-main">
          {/* 图标与身份基础信息 */}
          <div className="st-ws-section">
            <div className="st-ws-emoji-bar" role="group" aria-label="选择角色图标">
              {EMOJI_PALETTE.map((em) => (
                <button
                  key={em}
                  type="button"
                  className="st-ws-emoji-btn"
                  aria-pressed={draft.icon === em}
                  onClick={() => setDraft((prev) => ({ ...prev, icon: em }))}
                >
                  {em}
                </button>
              ))}
            </div>

            <div className="st-ws-meta-grid">
              <TextField
                ref={nameInputRef}
                size="sm"
                label="角色名称"
                placeholder="例如：爆款短视频操盘手"
                value={draft.name}
                onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
              />
              <Select
                size="sm"
                label="所属分类"
                value={draft.category}
                options={categoryOptions}
                onChange={(val) => setDraft((prev) => ({ ...prev, category: val }))}
              />
            </div>

            <TextField
              size="sm"
              label="一句话简介"
              placeholder="用一句话说明该角色聚焦拆解视频的哪些核心指标…"
              value={draft.tagline}
              onChange={(e) => setDraft((prev) => ({ ...prev, tagline: e.target.value }))}
            />
          </div>

          {/* 采样与上下文注入策略 */}
          <div className="st-ws-strategy">
            <div className="st-ws-strategy-col">
              <span className="st-ws-field-lbl">视频关键帧采样密度</span>
              <SegmentedControl<"6" | "10" | "16">
                size="sm"
                aria-label="抽帧密度"
                value={frameSegValue}
                onChange={(v) => setDraft((prev) => ({ ...prev, frameCount: Number(v) }))}
                options={[
                  { value: "6", label: "6 帧 极速" },
                  { value: "10", label: "10 帧 标准" },
                  { value: "16", label: "16 帧 逐镜" },
                ]}
              />
            </div>

            <div className="st-ws-strategy-sw">
              <Switch
                size="md"
                placement="end"
                label="自动注入本片带时间戳台词字幕"
                description="若本片已提取或包含字幕轨，自动附带 [MM:SS] 逐字稿供模型声画联合印证"
                checked={draft.includeTranscript}
                onChange={(e) => setDraft((prev) => ({ ...prev, includeTranscript: e.target.checked }))}
              />
            </div>
          </div>

          {/* 1. 角色人设与专业准则 */}
          <div className="st-ws-prompt-block">
            <div className="st-ws-prompt-hd">
              <label htmlFor="ws-sys-prompt">1. 角色人设与专业准则 (System Prompt)</label>
              <span>定义专家身份、审片方法论与严禁空话的证据底线</span>
            </div>
            <textarea
              id="ws-sys-prompt"
              className="st-ws-textarea"
              rows={3}
              value={draft.systemPrompt}
              placeholder="定义该角色的行业资历、审美标尺以及必须引用 [MM:SS] 时间码的分析纪律…"
              onChange={(e) => setDraft((prev) => ({ ...prev, systemPrompt: e.target.value }))}
            />
          </div>

          {/* 2. 拉片任务提示词模板 + 一键插入动态变量胶囊 */}
          <div className="st-ws-prompt-block">
            <div className="st-ws-prompt-hd">
              <label htmlFor="ws-tpl-prompt">2. 拉片任务提示词模板 (Prompt Template)</label>
              <span>点击下方变量胶囊可在光标处直接插入本片实时上下文</span>
            </div>
            <div className="st-ws-var-chips" role="group" aria-label="插入模板变量">
              {TEMPLATE_VARIABLES.map((v) => (
                <button
                  key={v.token}
                  type="button"
                  className="st-ws-var-chip mono"
                  onClick={() => insertVariableAtCursor(v.token)}
                >
                  {v.label}
                </button>
              ))}
            </div>
            <textarea
              id="ws-tpl-prompt"
              ref={promptRef}
              className="st-ws-textarea mono"
              rows={5}
              value={draft.promptTemplate}
              placeholder="编写具体拉片指令，自由组合 {{video_title}}、{{keyframes_list}}、{{transcript}} 等动态变量…"
              onChange={(e) => setDraft((prev) => ({ ...prev, promptTemplate: e.target.value }))}
            />
          </div>

          {/* 3. 报告章节结构规范 */}
          <div className="st-ws-prompt-block">
            <div className="st-ws-prompt-hd">
              <label htmlFor="ws-out-guide">3. 报告章节结构规范 (Output Guide)</label>
              <span>指定模型输出的 Markdown 二级标题与 GFM 表格列头，自动生成章节大纲</span>
            </div>
            <textarea
              id="ws-out-guide"
              className="st-ws-textarea mono"
              rows={4}
              value={draft.outputGuide}
              placeholder="例如：## 1. 核心诊断\n## 2. 逐镜拆解表（时间码 | 景别 | 画面内容 | 创作心机）…"
              onChange={(e) => setDraft((prev) => ({ ...prev, outputGuide: e.target.value }))}
            />
          </div>
        </div>
      </div>
    </Dialog>
  );
}
