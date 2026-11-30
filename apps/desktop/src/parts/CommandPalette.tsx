// Raycast 级全能指令胶囊（⌘K）：单框融通「链接/口令极速预检下载」「跨全库台词秒搜定位与 ±3s 秒切」「本地导入与全局导航」。
import {
  Album02Icon,
  ClipboardIcon,
  ClosedCaptionIcon,
  Download04Icon,
  FileVideoIcon,
  Globe02Icon,
  MusicNote01Icon,
  PlayIcon,
  PlusSignIcon,
  ScissorIcon,
  Search01Icon,
  Settings02Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { errText, fileSrc, invoke } from "@/lib/bridge";
import { detect, normalizeUrl } from "@/lib/detect";
import { bare, clock, mb } from "@/lib/format";
import { notify } from "@/lib/notify";
import { modKey, shortcut } from "@/lib/os";
import { go } from "@/lib/route";
import { addJob } from "@/lib/store";
import type { QuickProbeResult } from "@/lib/types";
import { knownAsset, remember } from "@/pages/library/data";
import { mmss, type Asset, type CueHit, type LibPage, type NewFile } from "@/pages/library/model";
import { openDialog } from "@/shell/actions";
import { Icon, SiteIcon, type HugeIcon } from "./index";
import { openQuickLook } from "./QuickLookModal";

export type CmdkOpenDetail = {
  query?: string;
  toggle?: boolean;
};

/** 任意位置唤起 ⌘K 全能指令胶囊 */
export function openCommandPalette(query?: string) {
  window.dispatchEvent(new CustomEvent<CmdkOpenDetail>("sdown-cmdk", { detail: { query } }));
}

function parseUrlTimestampSec(url: string): number | null {
  try {
    const u = new URL(url);
    const raw = u.searchParams.get("t") || u.searchParams.get("start") || u.hash.replace(/^#t=/i, "");
    if (!raw) return null;
    if (/^\d+(\.\d+)?$/.test(raw)) return Math.floor(Number(raw));
    const hms = raw.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?/i);
    if (hms && (hms[1] || hms[2] || hms[3])) {
      const h = Number(hms[1] || 0);
      const m = Number(hms[2] || 0);
      const s = Number(hms[3] || 0);
      const total = Math.floor(h * 3600 + m * 60 + s);
      return total > 0 ? total : null;
    }
  } catch {
    // ignore
  }
  return null;
}

type PaletteItem = {
  id: string;
  section: string;
  icon: HugeIcon;
  label: string;
  sub?: string;
  trail?: string;
  run: () => void | Promise<void>;
  altLabel?: string;
  runAlt?: () => void | Promise<void>;
};

function registerPostDlJob(jobId: number, action: "subs_bilingual" | "burn_bilingual" | "highlights") {
  try {
    localStorage.setItem(`sdown-post-dl:${jobId}`, action);
  } catch {
    // ignore
  }
  window.dispatchEvent(new CustomEvent("sdown-register-post-dl", { detail: { jobId, action } }));
}

export function CommandPalette({
  open,
  onClose,
  initialQuery = "",
}: {
  open: boolean;
  onClose: () => void;
  initialQuery?: string;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [activeIdx, setActiveIdx] = useState(0);
  const [probe, setProbe] = useState<QuickProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [libPage, setLibPage] = useState<LibPage | null>(null);
  const [searching, setSearching] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery(initialQuery);
    setActiveIdx(0);
    window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 10);
  }, [open, initialQuery]);

  const detectedUrl = useMemo(() => normalizeUrl(query), [query]);
  const localDetect = useMemo(() => (detectedUrl ? detect(query) : null), [detectedUrl, query]);

  // 模式 1：包含链接或口令分享文案 -> 220ms 防抖极速预检
  useEffect(() => {
    if (!open || !detectedUrl) {
      setProbe(null);
      setProbing(false);
      return;
    }
    let cancelled = false;
    setProbing(true);
    const timer = window.setTimeout(() => {
      invoke<QuickProbeResult>("probe_url_quick", { raw: query.trim() })
        .then((res) => {
          if (!cancelled) {
            if (res?.existingAsset) remember(res.existingAsset);
            setProbe(res);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setProbe({
              normalizedUrl: detectedUrl,
              timestampSec: parseUrlTimestampSec(detectedUrl),
              existingAsset: null,
            });
          }
        })
        .finally(() => {
          if (!cancelled) setProbing(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, detectedUrl, query]);

  // 模式 2：非链接文本 -> 160ms 防抖全库台词与媒体秒搜
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || detectedUrl || trimmed.length < 1) {
      setLibPage(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      invoke<LibPage>("library_query", { q: { q: trimmed, limit: 12 } })
        .then((res) => {
          if (!cancelled) {
            res.items?.forEach(remember);
            setLibPage(res);
          }
        })
        .catch(() => {
          if (!cancelled) setLibPage(null);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 160);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, detectedUrl, query]);

  const cutDialogueClip = useCallback(
    async (asset: Asset, hit: CueHit) => {
      const maxDur = asset.durS && asset.durS > 0 ? asset.durS : hit.endS + 30;
      const start = Math.max(0, Math.round((hit.startS - 3) * 10) / 10);
      const end = Math.min(maxDur, Math.max(start + 1, Math.round((hit.endS + 3) * 10) / 10));
      onClose();
      notify("正在秒切台词片段 (±3s)…", `${asset.title} · ${mmss(start)}–${mmss(end)}`);
      try {
        const res = await invoke<NewFile>("task_trim", {
          id: asset.id,
          opts: { start, end, mute: false, precise: false, replace_audio: null },
        });
        if (res?.path) {
          await invoke<number>("copy_files_clipboard", { paths: [res.path] }).catch(() => 0);
        }
        notify(
          "台词片段已切出入库并复制",
          `「${hit.text.slice(0, 28)}」· 可直接 ⌘V 粘贴到剪映`,
          res?.assetId != null ? { label: "查看", run: () => go("library", { asset: res.assetId }) } : undefined,
        );
      } catch (e) {
        notify("秒切台词片段未完成", errText(e));
      }
    },
    [onClose],
  );

  const handleImportFiles = useCallback(async () => {
    onClose();
    try {
      const imported = await invoke<Asset[]>("pick_import_files");
      if (!imported || imported.length === 0) return;
      imported.forEach(remember);
      window.dispatchEvent(new CustomEvent("sdown-imported-card", { detail: { assets: imported } }));
    } catch (e) {
      notify("导入本地媒体未完成", errText(e));
    }
  }, [onClose]);

  const handlePasteAndDownload = useCallback(async () => {
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) {
        notify("剪贴板里还没有内容");
        return;
      }
      const norm = normalizeUrl(clip);
      if (!norm) {
        setQuery(clip);
        return;
      }
      onClose();
      const job = await addJob({ url: norm, origin: "cmdk" });
      notify("已开始下载剪贴板链接", bare(norm).slice(0, 56), {
        label: "查看进度",
        run: () => go("downloads", { t: job.id }),
      });
    } catch (e) {
      notify("读取剪贴板未完成", errText(e));
    }
  }, [onClose]);

  const toggleTheme = useCallback(() => {
    const isDark = document.documentElement.dataset.theme === "dark";
    const next = isDark ? "light" : "dark";
    try {
      localStorage.setItem("sdown-theme", next);
    } catch {
      // ignore
    }
    document.documentElement.dataset.theme = next;
    window.dispatchEvent(new Event("sdown-theme-change"));
    onClose();
    notify(next === "dark" ? "已切换为深色外观" : "已切换为浅色外观");
  }, [onClose]);

  const baseCommands = useMemo<PaletteItem[]>(
    () => [
      {
        id: "act-import",
        section: "快捷动作",
        icon: PlusSignIcon,
        label: "+ 导入电脑上的本地音视频…",
        sub: "直接拖入或选择本地 MP4 / MOV / MP3，一键做双语字幕、台词快切与 AI 拉片",
        trail: "↵",
        run: handleImportFiles,
      },
      {
        id: "act-paste-dl",
        section: "快捷动作",
        icon: ClipboardIcon,
        label: "粘贴剪贴板链接并下载",
        sub: "自动提取分享口令中的真实视频地址并以最高画质入队",
        trail: "↵",
        run: handlePasteAndDownload,
      },
      {
        id: "nav-quotes",
        section: "工作台跳转",
        icon: ScissorIcon,
        label: "台词快切",
        sub: "跨全库检索视频里说过的每一句话，毫秒级定位与金句混剪",
        trail: "跳转",
        run: () => {
          onClose();
          go("quotes");
        },
      },
      {
        id: "nav-subtitles",
        section: "工作台跳转",
        icon: ClosedCaptionIcon,
        label: "双语字幕",
        sub: "时间轴双语对照精修、AI 翻译补全与影院级硬字幕压制",
        trail: "跳转",
        run: () => {
          onClose();
          go("subtitles");
        },
      },
      {
        id: "nav-studio",
        section: "工作台跳转",
        icon: SparklesIcon,
        label: "AI 拉片",
        sub: "高光钩子片段提炼与镜头叙事拆解",
        trail: "跳转",
        run: () => {
          onClose();
          go("studio");
        },
      },
      {
        id: "nav-capture",
        section: "工作台跳转",
        icon: Globe02Icon,
        label: "视频号与嗅探",
        sub: "微信视频号无感捕获与网页流媒体嗅探",
        trail: "跳转",
        run: () => {
          onClose();
          go("capture");
        },
      },
      {
        id: "nav-library",
        section: "工作台跳转",
        icon: Album02Icon,
        label: "素材库",
        sub: "浏览全部已下载与本地导入的视频、音频和图片",
        trail: "跳转",
        run: () => {
          onClose();
          go("library");
        },
      },
      {
        id: "sys-theme",
        section: "偏好与系统",
        icon: SparklesIcon,
        label: "切换深色 / 浅色外观",
        sub: "即时切换轻玻璃亮色与曜石深色界面",
        trail: "切换",
        run: toggleTheme,
      },
      {
        id: "sys-settings",
        section: "偏好与系统",
        icon: Settings02Icon,
        label: `打开设置 (${shortcut(",")})`,
        sub: "下载目录、浏览器登录态、AI 模型与静默索引偏好",
        trail: shortcut(","),
        run: () => {
          onClose();
          openDialog("settings");
        },
      },
    ],
    [handleImportFiles, handlePasteAndDownload, onClose, toggleTheme],
  );

  // 组装统一可导航条目列表
  const items = useMemo<PaletteItem[]>(() => {
    const trimmed = query.trim();

    // 1) URL 模式
    if (detectedUrl) {
      const targetUrl = probe?.normalizedUrl || detectedUrl;
      const ts = probe?.timestampSec ?? parseUrlTimestampSec(targetUrl);
      const displayTitle = probe?.title || probe?.existingAsset?.title || localDetect?.label || bare(targetUrl);
      const out: PaletteItem[] = [
        {
          id: "url-dl-best",
          section: "链接极速操作",
          icon: Download04Icon,
          label: "↵ 立即下载最高画质",
          sub: probe?.estSizeMb
            ? `自动优选最佳音视频流合并封装 · 预计约 ${mb(probe.estSizeMb)}`
            : localDetect?.note || "自动优选最高分辨率与无损音轨",
          trail: "↵",
          run: async () => {
            onClose();
            try {
              const job = await addJob({ url: targetUrl, origin: "cmdk" });
              notify("已加入最高画质下载", displayTitle, {
                label: "查看",
                run: () => go("downloads", { t: job.id }),
              });
            } catch (e) {
              notify("没有开始下载", errText(e));
            }
          },
        },
      ];

      if (ts != null && ts >= 0) {
        const clipStart = Math.max(0, Math.floor(ts - 15));
        const clipEnd = Math.floor(ts + 15);
        const clipSpec = `${mmss(clipStart)}-${mmss(clipEnd)}`;
        out.push({
          id: "url-dl-clip30",
          section: "链接极速操作",
          icon: ScissorIcon,
          label: "✂ 只秒下时间点前后 30 秒片段",
          sub: `已识别时间点 ${mmss(ts)} · 仅拉取 ${clipSpec} 关键帧区间，无需下完整部视频`,
          trail: clipSpec,
          run: async () => {
            onClose();
            try {
              const job = await addJob({ url: targetUrl, clip_range: clipSpec, origin: "cmdk" });
              notify("正在秒下 30 秒区间片段", `${displayTitle} (${clipSpec})`, {
                label: "查看",
                run: () => go("downloads", { t: job.id }),
              });
            } catch (e) {
              notify("片段下载未能开始", errText(e));
            }
          },
        });
      }

      out.push(
        {
          id: "url-dl-bilingual",
          section: "链接极速操作",
          icon: ClosedCaptionIcon,
          label: "🎬 下载并自动压制双语硬字幕成片",
          sub: "下载完成后自动提取/识别语音、翻译中英双语并压制出片入库",
          trail: "全自动流水线",
          run: async () => {
            onClose();
            try {
              const job = await addJob({ url: targetUrl, origin: "cmdk" });
              registerPostDlJob(job.id, "burn_bilingual");
              notify("已启动「下载 + 双语硬字幕成片」流水线", "下载完成后将自动接力压制双语字幕", {
                label: "查看进度",
                run: () => go("downloads", { t: job.id }),
              });
            } catch (e) {
              notify("流水线未能启动", errText(e));
            }
          },
        },
        {
          id: "url-dl-mp3",
          section: "链接极速操作",
          icon: MusicNote01Icon,
          label: "🎵 仅提取音频 MP3",
          sub: "直接保存高码率纯音频轨，适合播客、音乐与听打素材",
          trail: "MP3",
          run: async () => {
            onClose();
            try {
              const job = await addJob({ url: targetUrl, audio_only: true, format: "mp3", origin: "cmdk" });
              notify("已加入音频提取队列", displayTitle, {
                label: "查看",
                run: () => go("downloads", { t: job.id }),
              });
            } catch (e) {
              notify("没有开始下载", errText(e));
            }
          },
        },
      );

      if (probe?.existingAsset) {
        const ex = probe.existingAsset;
        out.push({
          id: "url-open-existing",
          section: "已在素材库",
          icon: PlayIcon,
          label: `▶ 直接速览库内已有素材：${ex.title}`,
          sub: `${ex.res && ex.res !== "—" ? ex.res + " · " : ""}${ex.fmt} · ${ex.size}`,
          trail: "速览",
          run: () => {
            onClose();
            openQuickLook(ex, ts ?? undefined);
          },
        });
      }

      return out;
    }

    // 2) 空输入模式：展示分组快捷动作
    if (!trimmed) {
      return baseCommands;
    }

    // 3) 台词秒搜 + 媒体匹配 + 指令过滤模式
    const out: PaletteItem[] = [];
    const itemsById = new Map<number, Asset>();
    for (const a of libPage?.items ?? []) itemsById.set(a.id, a);

    const cueMap = libPage?.cueHits ?? {};
    let cueCount = 0;
    for (const [aidStr, hits] of Object.entries(cueMap)) {
      const aid = Number(aidStr);
      const asset = itemsById.get(aid) ?? knownAsset(aid);
      if (!asset || !Array.isArray(hits)) continue;
      for (const hit of hits) {
        if (cueCount >= 8) break;
        cueCount++;
        out.push({
          id: `cue-${aid}-${hit.startS}-${cueCount}`,
          section: "跨全库台词秒搜",
          icon: PlayIcon,
          label: `▶ ${mmss(hit.startS)} · 「${hit.text}」 — ${asset.title}`,
          sub: `回车跳到 ${mmss(hit.startS)} 影院速览 · 按 ${shortcut("↵")} 直接秒切前后 3 秒入剪贴板`,
          trail: "↵ 速览",
          altLabel: "✂ ±3s",
          run: () => {
            onClose();
            openQuickLook(asset, hit.startS);
          },
          runAlt: () => cutDialogueClip(asset, hit),
        });
      }
      if (cueCount >= 8) break;
    }

    for (const a of (libPage?.items ?? []).slice(0, 6)) {
      out.push({
        id: `asset-${a.id}`,
        section: "匹配的媒体素材",
        icon: FileVideoIcon,
        label: a.title,
        sub: [a.src || "本地", a.res && a.res !== "—" ? a.res : "", a.fmt, a.dur || a.size].filter(Boolean).join(" · "),
        trail: a.type === "video" || a.type === "audio" ? "↵ 速览" : "打开",
        altLabel: "素材库 ↗",
        run: () => {
          onClose();
          if (a.type === "video" || a.type === "audio") openQuickLook(a);
          else go("library", { asset: a.id });
        },
        runAlt: () => {
          onClose();
          go("library", { asset: a.id });
        },
      });
    }

    const lower = trimmed.toLowerCase();
    for (const cmd of baseCommands) {
      if (cmd.label.toLowerCase().includes(lower) || (cmd.sub && cmd.sub.toLowerCase().includes(lower))) {
        out.push({ ...cmd, section: "快捷指令" });
      }
    }

    return out;
  }, [query, detectedUrl, probe, localDetect, baseCommands, libPage, onClose, cutDialogueClip]);

  // 保证高亮索引合法
  useEffect(() => {
    setActiveIdx((i) => (items.length === 0 ? 0 : Math.min(i, items.length - 1)));
  }, [items.length]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  // 滚动当前选中项入视口
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-cmd-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open]);

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) setActiveIdx((i) => (i + 1) % items.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) setActiveIdx((i) => (i - 1 + items.length) % items.length);
      return;
    }
    if (e.key === "Enter") {
      const picked = items[activeIdx];
      if (!picked) return;
      e.preventDefault();
      if (modKey(e) && picked.runAlt) {
        void picked.runAlt();
      } else {
        void picked.run();
      }
    }
  };

  if (!open) return null;

  // 按 section 分组渲染但保留连续全局下标
  const sections: { name: string; entries: { item: PaletteItem; idx: number }[] }[] = [];
  items.forEach((item, idx) => {
    const last = sections[sections.length - 1];
    if (last && last.name === item.section) {
      last.entries.push({ item, idx });
    } else {
      sections.push({ name: item.section, entries: [{ item, idx }] });
    }
  });

  const probeThumb = fileSrc(probe?.thumb || probe?.existingAsset?.thumb);
  const probeTitle = probe?.title || probe?.existingAsset?.title || localDetect?.label || (detectedUrl ? bare(detectedUrl) : "");
  const probeSubParts = [
    probe?.site || localDetect?.host || "",
    probe?.uploader || "",
    probe?.duration ? clock(probe.duration) : "",
    probe?.estSizeMb ? `约 ${mb(probe.estSizeMb)}` : "",
    probing ? "正在预检画质与体积…" : "",
  ].filter(Boolean);

  return (
    <div
      className="cp-cmdk-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="全能指令与台词秒搜"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="cp-cmdk-panel">
        <div className="cp-cmdk-bar">
          <Icon icon={Search01Icon} size={17} />
          <input
            ref={inputRef}
            type="text"
            className="cp-cmdk-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="粘贴链接直接下载、输入一句台词秒搜全库、或输入指令…"
            spellCheck={false}
            autoComplete="off"
          />
          <button type="button" className="cp-cmdk-esc" onClick={onClose} aria-label="关闭">
            ESC
          </button>
        </div>

        {detectedUrl && (
          <div className="cp-cmdk-probe">
            <div className="cp-cmdk-probe-thumb">
              {probeThumb ? (
                <img src={probeThumb} alt="" referrerPolicy="no-referrer" />
              ) : (
                <SiteIcon site={probe?.site || localDetect?.site || detectedUrl} size={20} />
              )}
            </div>
            <div className="cp-cmdk-probe-info">
              <div className="cp-cmdk-probe-title-row">
                <span className="cp-cmdk-probe-title">{probeTitle}</span>
                {probe?.existingAsset && <span className="cp-cmdk-dup-badge">已在素材库</span>}
              </div>
              <span className="cp-cmdk-probe-sub">{probeSubParts.join(" · ") || bare(detectedUrl)}</span>
            </div>
          </div>
        )}

        <div ref={listRef} className="cp-cmdk-list" role="listbox">
          {sections.length === 0 ? (
            <div className="cp-cmdk-empty">
              {searching ? "正在跨全库检索台词与媒体…" : "没有匹配的台词或素材，换个词或直接粘贴视频链接试试"}
            </div>
          ) : (
            sections.map((sec) => (
              <div key={sec.name}>
                <div className="cp-cmdk-sec">
                  <span>{sec.name}</span>
                </div>
                {sec.entries.map(({ item, idx }) => {
                  const active = idx === activeIdx;
                  return (
                    <div
                      key={item.id}
                      role="option"
                      aria-selected={active}
                      data-cmd-idx={idx}
                      data-active={active ? "true" : undefined}
                      className="cp-cmdk-item"
                      onMouseMove={() => {
                        if (activeIdx !== idx) setActiveIdx(idx);
                      }}
                      onClick={() => void item.run()}
                    >
                      <span className="cp-cmdk-ico">
                        <Icon icon={item.icon} size={15} />
                      </span>
                      <span className="cp-cmdk-body">
                        <span className="cp-cmdk-label">{item.label}</span>
                        {item.sub && <span className="cp-cmdk-sub">{item.sub}</span>}
                      </span>
                      <span className="cp-cmdk-trail">
                        {item.altLabel && item.runAlt && (
                          <button
                            type="button"
                            className="cp-cmdk-mini-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              void item.runAlt?.();
                            }}
                            title={`快捷键 ${shortcut("↵")}`}
                          >
                            {item.altLabel}
                          </button>
                        )}
                        {item.trail && <span>{item.trail}</span>}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <footer className="cp-cmdk-foot">
          <div className="cp-cmdk-foot-keys">
            <span>
              <kbd>↑↓</kbd>选择
            </span>
            <span>
              <kbd>↵</kbd>执行 / 跳播
            </span>
            {!detectedUrl && query.trim().length > 0 && (
              <span>
                <kbd>{shortcut("↵")}</kbd>秒切 ±3s
              </span>
            )}
          </div>
          <span>sdown Omni</span>
        </footer>
      </div>
    </div>
  );
}
