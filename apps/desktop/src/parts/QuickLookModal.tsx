// macOS 空格键影院级速览（QuickLookModal）+ 声学波形 I/O 毫秒级快切入库并直粘剪映。
// 全局通过 openQuickLook(assetOrId, startS?) 或 window CustomEvent("sdown-quicklook") 唤起。
import {
  Cancel01Icon,
  ClosedCaptionIcon,
  Copy01Icon,
  MusicNote01Icon,
  PauseIcon,
  PlayIcon,
  ScissorIcon,
  Search01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { IconButton } from "@/components/ui/icon-button";
import { errText, fileSrc, invoke, native } from "@/lib/bridge";
import { notify } from "@/lib/notify";
import { toggleMediaMute, toggleVideoFullscreen } from "@/lib/playerKeys";
import { go } from "@/lib/route";
import { knownAsset, remember } from "@/pages/library/data";
import { mmss, tc, type Asset, type Cue, type NewFile } from "@/pages/library/model";
import { Icon } from "./index";
import { VideoCaptionOverlay } from "./VideoCaptionOverlay";

export type QuickLookOpenDetail = {
  assetId?: number;
  asset?: Asset;
  startS?: number;
};

/** 在任意列表、时间轴或搜索命中处一键唤起空格键影院速览 */
export function openQuickLook(target: number | Asset, startS?: number) {
  const detail: QuickLookOpenDetail =
    typeof target === "number"
      ? { assetId: target, startS }
      : { asset: target, assetId: target.id, startS };
  window.dispatchEvent(new CustomEvent<QuickLookOpenDetail>("sdown-quicklook", { detail }));
}

function buildFallbackWave(seedId: number, count = 64): number[] {
  const out: number[] = [];
  let x = (seedId * 2654435761) >>> 0;
  for (let i = 0; i < count; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    const base = 0.22 + ((x & 0xff) / 255) * 0.68;
    const env = Math.sin((i / Math.max(1, count - 1)) * Math.PI);
    out.push(Math.max(0.14, Math.min(0.96, base * (0.55 + 0.45 * env))));
  }
  return out;
}

export function QuickLookModal() {
  const [open, setOpen] = useState(false);
  const [asset, setAsset] = useState<Asset | null>(null);
  const [cues, setCues] = useState<Cue[]>([]);
  const [wave, setWave] = useState<number[]>([]);
  const [curTime, setCurTime] = useState(0);
  const [durS, setDurS] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [simMode, setSimMode] = useState(false);
  const [inS, setInS] = useState<number | null>(null);
  const [outS, setOutS] = useState<number | null>(null);
  const [slicing, setSlicing] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const waveTrackRef = useRef<HTMLDivElement | null>(null);
  const scrubbingRef = useRef(false);
  const openedAtRef = useRef(0);
  const pendingStartRef = useRef<number | null>(null);
  const reqSeqRef = useRef(0);

  const close = useCallback(() => {
    const v = videoRef.current;
    if (v) {
      try {
        v.pause();
      } catch {
        // ignore
      }
    }
    setOpen(false);
    setPlaying(false);
  }, []);

  // 订阅全局 sdown-quicklook 事件
  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = ((ev as CustomEvent<QuickLookOpenDetail>).detail ?? {}) as QuickLookOpenDetail & { id?: number };
      const id = detail.assetId ?? detail.asset?.id ?? detail.id;
      const initial = detail.asset ?? (id != null ? knownAsset(id) ?? null : null);
      if (!initial && id == null) return;

      openedAtRef.current = performance.now();
      const start = detail.startS != null && Number.isFinite(detail.startS) ? Math.max(0, detail.startS) : 0;
      pendingStartRef.current = start;

      setInS(null);
      setOutS(null);
      setCues([]);
      setCurTime(start);
      setPlaying(true);

      const canPlayReal = Boolean(
        initial &&
          initial.type === "video" &&
          ((native && initial.exists) || /^(https?:|blob:|data:)/.test(initial.path)),
      );
      setSimMode(!canPlayReal);

      if (initial) {
        remember(initial);
        setAsset(initial);
        setDurS(Math.max(1, initial.durS || 60));
        setWave(buildFallbackWave(initial.id, 64));
      }
      setOpen(true);

      const targetId = id ?? initial?.id;
      const seq = ++reqSeqRef.current;
      if (targetId != null) {
        invoke<Asset | null>("library_get", { id: targetId })
          .then((fresh) => {
            if (!fresh || reqSeqRef.current !== seq) return;
            remember(fresh);
            setAsset(fresh);
            setDurS((prev) => (fresh.durS && fresh.durS > 0 ? fresh.durS : prev || 60));
            const realOk =
              fresh.type === "video" && ((native && fresh.exists) || /^(https?:|blob:|data:)/.test(fresh.path));
            setSimMode(!realOk);
            if (!initial) setWave(buildFallbackWave(fresh.id, 64));
          })
          .catch(() => undefined);

        invoke<Cue[]>("library_cues", { id: targetId })
          .then((list) => {
            if (reqSeqRef.current === seq && Array.isArray(list)) setCues(list);
          })
          .catch(() => {
            if (reqSeqRef.current === seq) setCues([]);
          });

        invoke<number[]>("library_waveform", { id: targetId, n: 64 })
          .then((peaks) => {
            if (reqSeqRef.current === seq && Array.isArray(peaks) && peaks.length > 0) {
              setWave(peaks.map((p) => Math.max(0.1, Math.min(1, Number(p) || 0.15))));
            }
          })
          .catch(() => undefined);
      }
    };

    window.addEventListener("sdown-quicklook", onOpen);
    return () => window.removeEventListener("sdown-quicklook", onOpen);
  }, []);

  const effectiveDur = Math.max(1, durS || asset?.durS || 60);

  const seekTo = useCallback(
    (nextS: number) => {
      const clamped = Math.max(0, Math.min(effectiveDur, nextS));
      setCurTime(clamped);
      const v = videoRef.current;
      if (v && !simMode) {
        try {
          v.currentTime = clamped;
        } catch {
          // ignore
        }
      }
    },
    [effectiveDur, simMode],
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (v && !simMode) {
      if (v.paused) {
        v.play().catch(() => setSimMode(true));
        setPlaying(true);
      } else {
        v.pause();
        setPlaying(false);
      }
    } else {
      setPlaying((p) => !p);
    }
  }, [simMode]);

  // ?mock 或音频/缺失文件模式下的平滑仿真播放头
  useEffect(() => {
    if (!open || !simMode || !playing) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(0.25, Math.max(0, (now - last) / 1000));
      last = now;
      setCurTime((prev) => {
        const next = prev + dt;
        return next >= effectiveDur ? 0 : next;
      });
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [open, simMode, playing, effectiveDur]);

  const validRange = useMemo<[number, number] | null>(() => {
    if (inS == null || outS == null) return null;
    const s = Math.min(inS, outS);
    const e = Math.max(inS, outS);
    if (e - s < 0.2) return null;
    return [Math.round(s * 10) / 10, Math.round(e * 10) / 10];
  }, [inS, outS]);

  const handleCopyFile = useCallback(async () => {
    if (!asset || copyBusy) return;
    setCopyBusy(true);
    try {
      await invoke<number>("copy_files_clipboard", { paths: [asset.path] });
      notify("已复制视频文件到剪贴板", "可直接 ⌘V 粘贴到剪映、Final Cut Pro、微信或飞书");
    } catch (e) {
      notify("复制文件未完成", errText(e));
    } finally {
      setCopyBusy(false);
    }
  }, [asset, copyBusy]);

  const handleSliceSelection = useCallback(async () => {
    if (!asset || !validRange || slicing) return;
    const [start, end] = validRange;
    setSlicing(true);
    try {
      const res = await invoke<NewFile>("task_trim", {
        id: asset.id,
        opts: { start, end, mute: false, precise: false, replace_audio: null },
      });
      if (res?.path) {
        await invoke<number>("copy_files_clipboard", { paths: [res.path] }).catch(() => 0);
      }
      const labelRange = `${mmss(start)}–${mmss(end)}`;
      notify(
        "片段已秒切入库并复制到剪贴板",
        `${asset.title} · ${labelRange}（可直接粘贴到剪映 / 微信）`,
        res?.assetId != null
          ? {
              label: "在素材库查看",
              run: () => {
                close();
                go("library", { asset: res.assetId });
              },
            }
          : undefined,
      );
    } catch (e) {
      notify("秒切片段未能完成", errText(e));
    } finally {
      setSlicing(false);
    }
  }, [asset, validRange, slicing, close]);

  // 模态窗内快捷键（捕获阶段拦截，避免穿透到底层页面）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select, [contenteditable]")) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if (e.code === "Space" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat || performance.now() - openedAtRef.current < 85) return;
        togglePlay();
        return;
      }

      const lower = e.key.toLowerCase();
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (lower === "k") {
          e.preventDefault();
          e.stopPropagation();
          togglePlay();
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          seekTo(curTime - 5);
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          seekTo(curTime + 5);
          return;
        }
        if (lower === "j") {
          e.preventDefault();
          e.stopPropagation();
          seekTo(curTime - 3);
          return;
        }
        if (lower === "l") {
          e.preventDefault();
          e.stopPropagation();
          seekTo(curTime + 3);
          return;
        }
        if (lower === "m" && videoRef.current) {
          e.preventDefault();
          e.stopPropagation();
          toggleMediaMute(videoRef.current);
          return;
        }
        if (lower === "f" && videoRef.current) {
          e.preventDefault();
          e.stopPropagation();
          toggleVideoFullscreen(videoRef.current);
          return;
        }
        if (lower === "i") {
          e.preventDefault();
          e.stopPropagation();
          setInS(Math.round(curTime * 10) / 10);
          return;
        }
        if (lower === "o") {
          e.preventDefault();
          e.stopPropagation();
          setOutS(Math.round(curTime * 10) / 10);
          return;
        }
        if (e.key === "Enter" && validRange) {
          e.preventDefault();
          e.stopPropagation();
          void handleSliceSelection();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close, togglePlay, seekTo, curTime, validRange, handleSliceSelection]);

  const scrubFromClientX = useCallback(
    (clientX: number) => {
      const box = waveTrackRef.current?.getBoundingClientRect();
      if (!box || box.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - box.left) / box.width));
      seekTo(ratio * effectiveDur);
    },
    [effectiveDur, seekTo],
  );

  const onWavePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    scrubbingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    scrubFromClientX(e.clientX);
  };

  const onWavePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    scrubFromClientX(e.clientX);
  };

  const onWavePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  if (!open || !asset) return null;

  const progressPct = Math.max(0, Math.min(100, (curTime / effectiveDur) * 100));
  const inPct = inS != null ? Math.max(0, Math.min(100, (inS / effectiveDur) * 100)) : null;
  const outPct = outS != null ? Math.max(0, Math.min(100, (outS / effectiveDur) * 100)) : null;
  const bandLeft = validRange ? (validRange[0] / effectiveDur) * 100 : null;
  const bandWidth = validRange ? ((validRange[1] - validRange[0]) / effectiveDur) * 100 : null;
  const bars = wave.length ? wave : buildFallbackWave(asset.id, 64);

  return (
    <div
      className="cp-ql-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`速览 · ${asset.title}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="cp-ql-modal">
        <header className="cp-ql-head">
          <div className="cp-ql-title-wrap">
            <h2 className="cp-ql-title" title={asset.title}>
              {asset.title}
            </h2>
            <div className="cp-ql-meta">
              {asset.res && asset.res !== "—" && (
                <>
                  <span>{asset.res}</span>
                  <span className="sep">·</span>
                </>
              )}
              <span>{asset.fmt || "MP4"}</span>
              {asset.size && (
                <>
                  <span className="sep">·</span>
                  <span>{asset.size}</span>
                </>
              )}
              <span className="sep">·</span>
              <span>{mmss(effectiveDur)}</span>
            </div>
          </div>

          <div className="cp-ql-actions">
            <button
              type="button"
              className="cp-ql-act primary-soft"
              disabled={copyBusy}
              draggable={native && asset.exists}
              onDragStart={(e) => {
                if (native && asset.exists) {
                  e.preventDefault();
                  invoke("start_native_file_drag", { paths: [asset.path] }).catch(() => undefined);
                }
              }}
              onClick={handleCopyFile}
              title="复制本地原文件到系统剪贴板，可直接粘贴到剪映、Final Cut Pro、微信或飞书"
            >
              <Icon icon={Copy01Icon} size={13} />
              <span>复制视频文件 (直粘剪映/微信)</span>
            </button>

            <button
              type="button"
              className="cp-ql-act"
              onClick={() => {
                close();
                go("subtitles", { asset: asset.id });
              }}
            >
              <Icon icon={ClosedCaptionIcon} size={13} />
              <span>双语字幕 ↗</span>
            </button>

            <button
              type="button"
              className="cp-ql-act"
              onClick={() => {
                close();
                go("quotes", { asset: asset.id });
              }}
            >
              <Icon icon={Search01Icon} size={13} />
              <span>搜台词 ↗</span>
            </button>

            <button
              type="button"
              className="cp-ql-act"
              onClick={() => {
                close();
                go("studio", { asset: asset.id });
              }}
            >
              <Icon icon={SparklesIcon} size={13} />
              <span>AI 拉片 ↗</span>
            </button>

            <IconButton icon={Cancel01Icon} label="关闭速览" size="sm" onClick={close} />
          </div>
        </header>

        <div className="cp-ql-stage" data-paused={!playing ? "true" : undefined} onClick={togglePlay}>
          {!simMode && asset.type === "video" ? (
            <video
              ref={videoRef}
              className="cp-ql-video"
              src={fileSrc(asset.path)}
              poster={fileSrc(asset.thumb) || undefined}
              playsInline
              autoPlay
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (Number.isFinite(v.duration) && v.duration > 0) {
                  setDurS(v.duration);
                }
                if (pendingStartRef.current != null && pendingStartRef.current > 0) {
                  try {
                    v.currentTime = Math.min(v.duration || pendingStartRef.current, pendingStartRef.current);
                  } catch {
                    // ignore
                  }
                  pendingStartRef.current = null;
                }
              }}
              onTimeUpdate={(e) => {
                if (!scrubbingRef.current) {
                  setCurTime(e.currentTarget.currentTime);
                }
              }}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onError={() => setSimMode(true)}
            />
          ) : asset.thumb ? (
            <img className="cp-ql-poster is-sim" src={fileSrc(asset.thumb)} alt="" draggable={false} />
          ) : (
            <div className="cp-ql-audio-stage">
              <Icon icon={MusicNote01Icon} size={34} />
              <span>{asset.title}</span>
            </div>
          )}

          {simMode && <span className="cp-ql-sim-pill">实时声画时间轴预览 · {tc(curTime)}</span>}

          <div className="cp-ql-play-badge" aria-hidden>
            <Icon icon={PlayIcon} size={22} />
          </div>

          {asset.type === "video" && (
            <VideoCaptionOverlay
              key={asset.id}
              assetId={asset.id}
              cues={cues}
              currentTime={curTime}
              inModal
              onCuesUpdated={setCues}
            />
          )}
        </div>

        <footer className="cp-ql-deck">
          <div
            ref={waveTrackRef}
            className="cp-ql-wave-wrap"
            role="slider"
            aria-label="声学波形进度与快切入出点"
            aria-valuemin={0}
            aria-valuemax={Math.round(effectiveDur)}
            aria-valuenow={Math.round(curTime)}
            onPointerDown={onWavePointerDown}
            onPointerMove={onWavePointerMove}
            onPointerUp={onWavePointerUp}
            onPointerCancel={onWavePointerUp}
          >
            {bandLeft != null && bandWidth != null && (
              <div className="cp-ql-range-band" style={{ left: `${bandLeft}%`, width: `${bandWidth}%` }} />
            )}

            <div className="cp-ql-wave-bars">
              {bars.map((amp, idx) => {
                const barTime = ((idx + 0.5) / bars.length) * effectiveDur;
                const inRange = validRange ? barTime >= validRange[0] && barTime <= validRange[1] : false;
                const past = barTime <= curTime;
                return (
                  <span
                    key={idx}
                    className="cp-ql-wave-bar"
                    data-past={past ? "true" : undefined}
                    data-in-range={inRange ? "true" : undefined}
                    style={{ height: `${Math.round(Math.max(14, amp * 100))}%` }}
                  />
                );
              })}
            </div>

            {inPct != null && (
              <span className="cp-ql-pin" style={{ left: `${inPct}%` }}>
                I {tc(inS!)}
              </span>
            )}
            {outPct != null && (
              <span className="cp-ql-pin" style={{ left: `${outPct}%` }}>
                O {tc(outS!)}
              </span>
            )}

            <div className="cp-ql-playhead" style={{ left: `${progressPct}%` }} />
          </div>

          <div className="cp-ql-controls">
            <div className="cp-ql-transport">
              <button
                type="button"
                className="cp-ql-chip-btn"
                onClick={togglePlay}
                aria-label={playing ? "暂停" : "播放"}
              >
                <Icon icon={playing ? PauseIcon : PlayIcon} size={13} />
                <span>{playing ? "暂停" : "播放"}</span>
              </button>

              <span className="cp-ql-tc">
                {tc(curTime)} <span className="tot">/ {mmss(effectiveDur)}</span>
              </span>

              <div className="cp-ql-hints">
                <span>空格 播/停</span>
                <span>←/→ ±5s</span>
                <span>Esc 退出</span>
              </div>
            </div>

            <div className="cp-ql-io-group">
              <button
                type="button"
                className="cp-ql-chip-btn"
                data-active={inS != null ? "true" : undefined}
                onClick={() => setInS(Math.round(curTime * 10) / 10)}
              >
                <kbd>I</kbd>
                <span>{inS != null ? `入点 ${tc(inS)}` : "设入点"}</span>
              </button>

              <button
                type="button"
                className="cp-ql-chip-btn"
                data-active={outS != null ? "true" : undefined}
                onClick={() => setOutS(Math.round(curTime * 10) / 10)}
              >
                <kbd>O</kbd>
                <span>{outS != null ? `出点 ${tc(outS)}` : "设出点"}</span>
              </button>

              {(inS != null || outS != null) && (
                <button
                  type="button"
                  className="cp-ql-chip-btn"
                  onClick={() => {
                    setInS(null);
                    setOutS(null);
                  }}
                >
                  清除
                </button>
              )}

              <button
                type="button"
                className="cp-ql-slice-btn"
                disabled={!validRange || slicing}
                onClick={() => void handleSliceSelection()}
                title={validRange ? "按 Enter 秒切选区入库并复制文件到剪贴板" : "先按 I 设入点、按 O 设出点"}
              >
                <Icon icon={ScissorIcon} size={13} />
                <span>
                  {slicing
                    ? "正在秒切…"
                    : validRange
                      ? `✂ 秒切选区入库 (${(validRange[1] - validRange[0]).toFixed(1)}s)`
                      : "✂ 秒切选区入库"}
                </span>
              </button>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
