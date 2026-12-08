// 极简「字幕与离线翻译」设置块（3 项人话配置 + 内置 3 档 16GB M4 离线无限制小模型一键下载）
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { errText, invoke } from "@/lib/bridge";
import { notify } from "@/lib/notify";
import { setSettings, useApp } from "@/lib/store";
import type { LocalLlmStatus, Settings } from "@/lib/types";
import "./settings-sub.css";

function Row({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return (
    <div className="cp-set-row">
      <div className="cp-set-row-l">
        <div className="cp-set-row-t">{title}</div>
        {sub && <div className="cp-set-row-s">{sub}</div>}
      </div>
      <div className="cp-set-row-r">{children}</div>
    </div>
  );
}

export function SettingsSubtitleSection({ s, open }: { s: Settings; open: boolean }) {
  const tasks = useApp((st) => st.tasks);
  const [status, setStatus] = useState<LocalLlmStatus | null>(null);
  const [busyModel, setBusyModel] = useState<string | null>(null);
  const [unloading, setUnloading] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await invoke<LocalLlmStatus>("local_llm_status");
      setStatus(res);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const activeDownload = Object.values(tasks).find(
    (tk) => tk.st === "run" && tk.kind === "setup" && tk.title.includes("下载本地翻译模型"),
  );
  const hadDownloadRef = useRef(false);
  useEffect(() => {
    const running = Boolean(activeDownload);
    if (hadDownloadRef.current && !running) {
      void refresh();
    }
    hadDownloadRef.current = running;
  }, [activeDownload, refresh]);

  const autoMode = (s.subtitleAutoMode || (s.idleAutoIndex === false ? "off" : "bilingual")) as "off" | "orig" | "bilingual";
  const displayMode = s.subtitleDisplayMode || "zh-en";
  const translateEngine = s.subtitleTranslateEngine || "auto";

  const handleDownload = async (modelId: string, name: string) => {
    if (busyModel || activeDownload) return;
    setBusyModel(modelId);
    try {
      await invoke("local_llm_download", { model: modelId });
      await setSettings({ localLlmModel: modelId });
      await refresh();
      notify(`${name} 已就绪`, "新下载与历史视频将自动补齐中英双语，翻完闲置 3 分钟自动释放内存");
    } catch (e) {
      const msg = errText(e);
      if (msg !== "CANCELLED") notify("模型下载未完成", msg);
    } finally {
      setBusyModel(null);
    }
  };

  const handleDelete = async (modelId: string, name: string) => {
    if (busyModel) return;
    setBusyModel(modelId);
    try {
      await invoke("local_llm_delete", { model: modelId });
      const nextStatus = await invoke<LocalLlmStatus>("local_llm_status").catch(() => null);
      if (nextStatus) {
        setStatus(nextStatus);
        if (s.localLlmModel === modelId) {
          const fallback = nextStatus.models.find((m) => m.installed)?.id ?? "hunyuan-mt-7b";
          await setSettings({ localLlmModel: fallback });
        }
      } else {
        await refresh();
      }
      notify(`已删除 ${name}`, "已释放磁盘与显存空间");
    } catch (e) {
      notify("删除模型失败", errText(e));
    } finally {
      setBusyModel(null);
    }
  };

  const handleUnload = async () => {
    setUnloading(true);
    try {
      await invoke("local_llm_unload");
      await refresh();
      notify("已释放本地翻译模型内存", "下次需要翻译时将自动在 2 秒内热加载");
    } catch {
      /* ignore */
    } finally {
      setUnloading(false);
    }
  };

  return (
    <>
      <h3 className="cp-set-h">自动双语字幕与离线翻译</h3>
      <div className="cp-group">
        <Row
          title="新视频入库自动字幕"
          sub="后台空闲时自动识别原声并按语种双向补齐中英双语（只存库，不在视频目录乱生成 .srt）"
        >
          <SegmentedControl
            size="sm"
            aria-label="新视频入库自动字幕"
            value={autoMode}
            onChange={(v) => setSettings({ subtitleAutoMode: v, idleAutoIndex: v !== "off" })}
            options={[
              { value: "off", label: "关闭" },
              { value: "orig", label: "仅原声" },
              { value: "bilingual", label: "自动中英双语" },
            ]}
          />
        </Row>

        <Row title="看片默认字幕显示" sub="在素材库、空格速览、台词快切播放时默认生效（看片时随时按 C 键切换）">
          <Select
            size="sm"
            aria-label="看片默认字幕显示"
            className="cp-set-select wide"
            value={displayMode}
            onChange={(v) => setSettings({ subtitleDisplayMode: v })}
            options={[
              { value: "zh-en", label: "中英双语（中上英下）" },
              { value: "en-zh", label: "英中双语（英上中下）" },
              { value: "zh", label: "仅中文" },
              { value: "en", label: "仅英文" },
              { value: "orig", label: "仅原声" },
              { value: "off", label: "默认关闭" },
            ]}
          />
        </Row>

        <Row
          title="自动无损封装进原 MP4"
          sub="后台双语翻完后自动将「双语 / 中文 / 英文」软字幕轨无损写入原视频（-c copy 零画质损失，QuickTime / IINA / 手机直接切轨）"
        >
          <Switch
            size="sm"
            aria-label="自动无损封装进原 MP4"
            checked={Boolean(s.subtitleAutoEmbedMp4)}
            onChange={(e) => setSettings({ subtitleAutoEmbedMp4: e.target.checked })}
          />
        </Row>

        <Row title="字幕翻译引擎" sub="可自由使用内置离线无限制小模型，或切换到下方配置的云端 API / Ollama / ACP">
          <Select
            size="sm"
            aria-label="字幕翻译引擎"
            className="cp-set-select wide"
            value={translateEngine}
            onChange={(v) => setSettings({ subtitleTranslateEngine: v })}
            options={[
              { value: "auto", label: "自动（优先本机离线小模型）" },
              { value: "local", label: "仅本机离线小模型" },
              { value: "ai", label: "跟随下方 AI 引擎（云端 / Ollama / ACP）" },
            ]}
          />
        </Row>

        {translateEngine !== "ai" && status && (
          <div className="sub-llm-block">
            <div className="sub-llm-head">
              <div>
                <div className="sub-llm-head-title">内置离线翻译小模型（无需安装 Ollama · 适配 16GB M4）</div>
                <div className="sub-llm-head-sub">
                  与 Whisper 严格错峰串行，翻完闲置 3 分钟自动卸载归零内存，几乎零拒答
                </div>
              </div>
              {status.runningModel && (
                <Button size="sm" variant="secondary" disabled={unloading} onClick={handleUnload}>
                  {unloading ? "释放中…" : "立即释放内存"}
                </Button>
              )}
            </div>

            <div className="sub-llm-grid">
              {status.models.map((m) => {
                const isDownloading = activeDownload?.title.includes(m.name) || busyModel === m.id;
                return (
                  <div key={m.id} className="sub-llm-card" data-active={m.active && m.installed ? "true" : undefined}>
                    <div className="sub-llm-info">
                      <div className="sub-llm-name-row">
                        <span className="sub-llm-name">{m.name}</span>
                        <span className="sub-llm-badge">{m.badge}</span>
                        {m.installed && (
                          <span className="sub-llm-badge" data-tone="ok">
                            {m.active ? "使用中" : "已下载"}
                          </span>
                        )}
                      </div>
                      <div className="sub-llm-desc">{m.tagline}</div>
                      <div className="sub-llm-meta">
                        体积 {m.sizeLabel} · 内存 {m.ramLabel} · {m.speedHint}
                      </div>
                      {isDownloading && activeDownload && (
                        <div className="sub-llm-prog">
                          <div className="sub-llm-prog-bar">
                            <div
                              className="sub-llm-prog-fill"
                              style={{ width: `${Math.round((activeDownload.pct ?? 0) * 100)}%` }}
                            />
                          </div>
                          <div className="sub-llm-prog-note">
                            {activeDownload.note || "正在高速下载模型…"} · {Math.round((activeDownload.pct ?? 0) * 100)}%
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="sub-llm-actions">
                      {!m.installed ? (
                        isDownloading && activeDownload ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => invoke("task_cancel", { id: activeDownload.id }).catch(() => undefined)}
                          >
                            取消下载
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant={m.recommended ? "primary" : "secondary"}
                            disabled={!!busyModel || !!activeDownload}
                            onClick={() => handleDownload(m.id, m.name)}
                          >
                            {isDownloading ? "准备中…" : "一键下载"}
                          </Button>
                        )
                      ) : (
                        <>
                          {!m.active && (
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={!!busyModel || !!activeDownload}
                              onClick={async () => {
                                await setSettings({ localLlmModel: m.id });
                                await refresh();
                                notify(`已切换为 ${m.name}`);
                              }}
                            >
                              设为默认
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!!busyModel || !!activeDownload}
                            onClick={() => handleDelete(m.id, m.name)}
                          >
                            删除
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {!status.binaryReady && (
              <div className="sub-llm-foot">
                <span>提示：当前环境未检测到内置 llama-server，可安装正式安装包或切换为下方云端 API / Ollama。</span>
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
