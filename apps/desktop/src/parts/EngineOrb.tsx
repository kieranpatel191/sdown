// 轻量级实时状态棱镜（EngineOrb）：HiDPI Canvas 3D 光学玻璃多面体 + 双轴陀螺高光环。
// 遵循 docs/design/README.md 与 docs/MOTION.md：克制通透（Apple 冥想 / 光学棱镜质感，绝无霓虹发光块），
// 严格响应 prefers-reduced-motion 与窗口可见性，后台零空转。
import { listen } from "@tauri-apps/api/event";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { decimal } from "@/i18n";
import { invoke, native } from "@/lib/bridge";
import { useApp } from "@/lib/store";

export type EngineOrbState = "idle" | "sniff" | "download" | "ai" | "done";

export type CaptureLiveState = {
  snifferOpen: boolean;
  recording: boolean;
  proxyRunning: boolean;
};

/* ---------------- 全局嗅探 / 视频号监听实时状态同步（原生事件 + ?mock 即时联动） ---------------- */

let capState: CaptureLiveState = {
  snifferOpen: false,
  recording: false,
  proxyRunning: false,
};
const capListeners = new Set<() => void>();
let capBooted = false;

function emitCap() {
  capListeners.forEach((fn) => fn());
}

export function setCaptureLivePatch(patch: Partial<CaptureLiveState>) {
  const next = { ...capState, ...patch };
  if (
    next.snifferOpen === capState.snifferOpen &&
    next.recording === capState.recording &&
    next.proxyRunning === capState.proxyRunning
  ) {
    return;
  }
  capState = next;
  emitCap();
}

export function refreshCaptureLive() {
  invoke<{ open?: boolean; recording?: boolean }>("sniffer_status")
    .then((s) => {
      if (s) setCaptureLivePatch({ snifferOpen: !!s.open, recording: !!s.recording });
    })
    .catch(() => undefined);
  invoke<{ running?: boolean }>("wx_proxy_status")
    .then((s) => {
      if (s) setCaptureLivePatch({ proxyRunning: !!s.running });
    })
    .catch(() => undefined);
}

function ensureCapBooted() {
  if (capBooted) return;
  capBooted = true;
  refreshCaptureLive();
  if (!native) return;
  listen<{ open?: boolean; recording?: boolean }>("sniffer-status", (e) => {
    setCaptureLivePatch({
      snifferOpen: !!e.payload?.open,
      recording: !!e.payload?.recording,
    });
  }).catch(() => undefined);
  listen<{ running?: boolean }>("wx-proxy-status", (e) => {
    setCaptureLivePatch({ proxyRunning: !!e.payload?.running });
  }).catch(() => undefined);
}

export function useCaptureLive(): CaptureLiveState {
  useEffect(() => {
    ensureCapBooted();
  }, []);
  return useSyncExternalStore(
    (fn) => {
      capListeners.add(fn);
      return () => {
        capListeners.delete(fn);
      };
    },
    () => capState,
  );
}

/* ---------------- 实时引擎综合状态推导 Hook ---------------- */

export type DerivedEngineState = {
  state: EngineOrbState;
  speedMbps: number;
  speedMBps: number;
  activeDownloads: number;
  aiRunning: number;
  captureActive: boolean;
  recording: boolean;
  label: string;
};

export function useEngineState(): DerivedEngineState {
  const jobs = useApp((s) => s.jobs);
  const tasks = useApp((s) => s.tasks);
  const cap = useCaptureLive();

  return useMemo(() => {
    const allJobs = Object.values(jobs);
    const runningJobs = allJobs.filter((j) => j.state === "run");
    const speedMBps = runningJobs.reduce((acc, j) => acc + (j.phase === "dl" ? j.speed : 0), 0);
    const speedMbps = speedMBps * 8;

    const allTasks = Object.values(tasks);
    const aiTasks = allTasks.filter(
      (tk) =>
        tk.st === "run" &&
        /subtitle|ai|highlight|cflim|whisper|share|preset/i.test(tk.kind),
    );
    const anyTaskRunning = aiTasks.length > 0 || allTasks.some((tk) => tk.st === "run");

    const captureActive = cap.recording || cap.proxyRunning || cap.snifferOpen;
    const now = Date.now();
    const recentDone = allJobs.some((j) => j.state === "done" && j.doneAt != null && now - j.doneAt < 4000);

    let state: EngineOrbState = "idle";
    let label = "引擎就绪";

    if (anyTaskRunning) {
      state = "ai";
      label = aiTasks[0]?.title ? `正在处理 · ${aiTasks[0].title}` : "AI 与媒体处理中";
    } else if (runningJobs.length > 0) {
      state = "download";
      label =
        speedMBps > 0.05
          ? `下载中 · ${decimal(speedMBps, 1)} MB/s`
          : `正在解析 ${runningJobs.length} 个链接`;
    } else if (captureActive) {
      state = "sniff";
      label = cap.recording
        ? "正在静默录制"
        : cap.proxyRunning
          ? "正在监听视频号"
          : "网页嗅探已开启";
    } else if (recentDone) {
      state = "done";
      label = "下载已完成";
    }

    return {
      state,
      speedMbps,
      speedMBps,
      activeDownloads: runningJobs.length,
      aiRunning: aiTasks.length,
      captureActive,
      recording: cap.recording,
      label,
    };
  }, [jobs, tasks, cap]);
}

/* ---------------- 3D 光学多面体几何定义（14 顶点 · 24 晶面冠部八面体） ---------------- */

type Vec3 = [number, number, number];

const BASE_VERTS: Vec3[] = (() => {
  const v: Vec3[] = [[0, 0.94, 0]];
  const r = 0.76;
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    v.push([r * Math.cos(a), 0.28, r * Math.sin(a)]);
  }
  for (let i = 0; i < 6; i++) {
    const a = ((i + 0.5) * Math.PI) / 3;
    v.push([r * Math.cos(a), -0.28, r * Math.sin(a)]);
  }
  v.push([0, -0.94, 0]);
  return v;
})();

const FACES: [number, number, number][] = (() => {
  const f: [number, number, number][] = [];
  for (let i = 0; i < 6; i++) {
    const n = (i + 1) % 6;
    f.push([0, 1 + i, 1 + n]);
    f.push([1 + i, 7 + i, 1 + n]);
    f.push([1 + n, 7 + i, 7 + n]);
    f.push([13, 7 + n, 7 + i]);
  }
  return f;
})();

function rot3(p: Vec3, rx: number, ry: number, rz: number): Vec3 {
  let [x, y, z] = p;
  // X
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const y1 = y * cx - z * sx;
  const z1 = y * sx + z * cx;
  y = y1;
  z = z1;
  // Y
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const x2 = x * cy + z * sy;
  const z2 = -x * sy + z * cy;
  x = x2;
  z = z2;
  // Z
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  return [x * cz - y * sz, x * sz + y * cz, z];
}

function norm3(x: number, y: number, z: number): Vec3 {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

const LIGHT_KEY = norm3(-0.46, -0.64, 0.61);
const HALF_VEC = norm3(-0.26, -0.38, 0.88);
const STILL_PARAM = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("still");

export type EngineOrbProps = {
  size?: number;
  state?: EngineOrbState;
  speedMbps?: number;
  interactive?: boolean;
  className?: string;
};

export function EngineOrb({
  size = 20,
  state: stateProp,
  speedMbps: speedProp,
  interactive = false,
  className,
}: EngineOrbProps) {
  const derived = useEngineState();
  const state = stateProp ?? derived.state;
  const speedMbps = speedProp ?? derived.speedMbps;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveRef = useRef({ state, speedMbps, interactive, size });
  liveRef.current = { state, speedMbps, interactive, size };

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext("2d");
    if (!ctx) return;

    const mqReduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let reduced = STILL_PARAM || !!mqReduce?.matches;

    let pointerTarget = { x: 0, y: 0 };
    let pointerCur = { x: 0, y: 0 };
    let cachedRect: DOMRect | null = null;
    let rectAt = 0;

    const onPointerMove = (e: PointerEvent) => {
      if (!liveRef.current.interactive || reduced) return;
      const now = performance.now();
      if (!cachedRect || now - rectAt > 400) {
        cachedRect = cvs.getBoundingClientRect();
        rectAt = now;
      }
      const cx = cachedRect.left + cachedRect.width * 0.5;
      const cy = cachedRect.top + cachedRect.height * 0.5;
      const dx = e.clientX - cx;
      const dy = e.clientY - cy;
      const maxDist = Math.max(140, liveRef.current.size * 3.2);
      const dist = Math.hypot(dx, dy);
      if (dist < maxDist) {
        const falloff = 1 - dist / maxDist;
        // 最大约 ±8°（0.14 rad）的磁吸微倾角
        pointerTarget = {
          x: (dy / maxDist) * 0.14 * falloff * 1.6,
          y: (dx / maxDist) * 0.14 * falloff * 1.6,
        };
      } else {
        pointerTarget = { x: 0, y: 0 };
      }
    };

    const onPointerLeave = () => {
      pointerTarget = { x: 0, y: 0 };
    };

    if (interactive) {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
      window.addEventListener("pointerleave", onPointerLeave, { passive: true });
    }

    let rafId = 0;
    let phaseRot = 0;
    let lastTs = performance.now();

    const drawFrame = (ts: number, staticPose: boolean) => {
      const { state: st, speedMbps: mbps, size: sz } = liveRef.current;
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const px = Math.round(sz * dpr);
      if (cvs.width !== px || cvs.height !== px) {
        cvs.width = px;
        cvs.height = px;
      }

      const dt = staticPose ? 0 : Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;
      const t = staticPose ? 1.15 : ts / 1000;

      const isDark = document.documentElement.dataset.theme === "dark";
      const compact = sz <= 24;

      // 磁吸平滑插值
      if (staticPose) {
        pointerCur = { x: 0, y: 0 };
      } else {
        pointerCur.x += (pointerTarget.x - pointerCur.x) * Math.min(1, dt * 10);
        pointerCur.y += (pointerTarget.y - pointerCur.y) * Math.min(1, dt * 10);
      }

      // 状态驱动角速度与呼吸节律
      const dlFactor = Math.min(1, Math.max(0, mbps / 120));
      const angSpeed =
        st === "download"
          ? 0.95 + dlFactor * 1.65
          : st === "sniff"
            ? 0.62
            : st === "ai"
              ? 0.54
              : st === "done"
                ? 0.28
                : 0.22;
      phaseRot += dt * angSpeed;
      const ryBase = staticPose ? 0.58 : phaseRot;

      // 4.8s 呼吸节律（idle）
      const breath =
        st === "idle"
          ? 1 + 0.032 * Math.sin((t * Math.PI * 2) / 4.8)
          : st === "sniff"
            ? 1 + 0.025 * Math.sin(t * 2.2)
            : st === "ai"
              ? 1 + 0.022 * Math.sin(t * 2.6)
              : 1;

      const rx = 0.34 + 0.12 * Math.sin(t * 0.7) + pointerCur.x * 2.1;
      const ry = ryBase + pointerCur.y * 2.4;
      const rz = 0.14 * Math.cos(t * 0.52);

      // 主色调：克制光学蓝 / 嗅探翠青蓝 / AI 柔靛蓝 / 完成翠绿
      let tintR = isDark ? 10 : 0;
      let tintG = isDark ? 132 : 122;
      let tintB = 255;
      if (st === "sniff") {
        const mix = 0.45 + 0.2 * Math.sin(t * 1.8);
        tintR = Math.round(tintR * (1 - mix) + (isDark ? 48 : 31) * mix);
        tintG = Math.round(tintG * (1 - mix) + (isDark ? 209 : 143) * mix);
        tintB = Math.round(tintB * (1 - mix) + (isDark ? 88 : 96) * mix);
      } else if (st === "ai") {
        const mix = 0.42 + 0.22 * Math.sin(t * 2.1);
        tintR = Math.round(tintR * (1 - mix) + 92 * mix);
        tintG = Math.round(tintG * (1 - mix) + 96 * mix);
        tintB = 255;
      } else if (st === "done") {
        tintR = isDark ? 48 : 31;
        tintG = isDark ? 209 : 143;
        tintB = isDark ? 88 : 80;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, sz, sz);

      const cx = sz * 0.5;
      const cy = sz * 0.5;
      const radius = sz * (compact ? 0.36 : 0.34) * breath;
      const fov = 3.4;

      const project = (p: Vec3): [number, number, number] => {
        const persp = fov / (fov - p[2]);
        return [cx + p[0] * radius * persp, cy + p[1] * radius * persp, p[2]];
      };

      // 1. 柔和底光晕（极低不透明度，仅提供玻璃悬浮体积感）
      const haloAlpha = st === "idle" ? (isDark ? 0.12 : 0.08) : isDark ? 0.18 : 0.12;
      const halo = ctx.createRadialGradient(cx, cy, radius * 0.1, cx, cy, sz * 0.48);
      halo.addColorStop(0, `rgba(${tintR}, ${tintG}, ${tintB}, ${haloAlpha})`);
      halo.addColorStop(1, `rgba(${tintR}, ${tintG}, ${tintB}, 0)`);
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, sz * 0.48, 0, Math.PI * 2);
      ctx.fill();

      // 2. 生成两条陀螺高光轨道（3D 采样点，拆分为后半环 z < 0 与前半环 z >= 0）
      const ringRadius = radius * (compact ? 1.24 : 1.28);
      const ringProject = (p: Vec3): [number, number, number] => {
        const persp = fov / (fov - p[2]);
        return [cx + p[0] * ringRadius * persp, cy + p[1] * ringRadius * persp, p[2]];
      };

      const ring1TiltX =
        st === "sniff"
          ? 1.08 + 0.24 * Math.sin(t * 1.9) + pointerCur.x * 1.6
          : 1.12 + 0.1 * Math.sin(t * 0.8) + pointerCur.x * 1.6;
      const ring1TiltY = (staticPose ? 0.4 : phaseRot * 0.85) + pointerCur.y * 1.6;
      const ring2TiltX = -0.82 + 0.14 * Math.cos(t * 0.9) + pointerCur.x * 1.4;
      const ring2TiltZ = (staticPose ? -0.5 : -phaseRot * 0.62) + 0.45;

      const sampleRing = (rxR: number, ryR: number, rzR: number, scale = 1) => {
        const segs = compact ? 32 : 48;
        const pts: [number, number, number][] = [];
        for (let i = 0; i <= segs; i++) {
          const a = (i / segs) * Math.PI * 2;
          const v = rot3([Math.cos(a) * scale, 0, Math.sin(a) * scale], rxR, ryR, rzR);
          pts.push(ringProject(v));
        }
        return pts;
      };

      const ringA = sampleRing(ring1TiltX, ring1TiltY, 0.22, 1);
      const ringB = sampleRing(ring2TiltX, ring1TiltY * 0.5, ring2TiltZ, 0.9);

      const drawRingHalf = (pts: [number, number, number][], front: boolean, baseAlpha: number) => {
        ctx.lineWidth = compact ? 0.75 : 0.85;
        for (let i = 0; i < pts.length - 1; i++) {
          const p0 = pts[i];
          const p1 = pts[i + 1];
          const zMid = (p0[2] + p1[2]) * 0.5;
          if (front ? zMid < 0 : zMid >= 0) continue;
          const depthBoost = front ? 0.55 + 0.45 * Math.max(0, zMid) : 0.35;
          const a = baseAlpha * depthBoost;
          ctx.strokeStyle = front && isDark
            ? `rgba(220, 238, 255, ${a})`
            : front
              ? `rgba(${tintR}, ${tintG}, ${tintB}, ${a})`
              : isDark
                ? `rgba(255, 255, 255, ${a * 0.65})`
                : `rgba(${tintR}, ${tintG}, ${tintB}, ${a * 0.7})`;
          ctx.beginPath();
          ctx.moveTo(p0[0], p0[1]);
          ctx.lineTo(p1[0], p1[1]);
          ctx.stroke();
        }
      };

      const ringAlpha = st === "idle" ? 0.28 : st === "download" ? 0.52 : 0.42;

      // 嗅探态：3D 雷达水波扩散环（后半）
      let ripplePts: [number, number, number][] | null = null;
      let rippleAlpha = 0;
      if (st === "sniff" && !staticPose) {
        const prog = (t * 0.58) % 1;
        const rScale = 0.86 + prog * 0.52;
        rippleAlpha = (1 - prog) * (isDark ? 0.38 : 0.3);
        ripplePts = sampleRing(1.16 + pointerCur.x, 0.2 + pointerCur.y, 0.08, rScale);
        drawRingHalf(ripplePts, false, rippleAlpha);
      }

      // 后半陀螺环
      drawRingHalf(ringA, false, ringAlpha);
      drawRingHalf(ringB, false, ringAlpha * 0.72);

      // 3. 变换多面体顶点（AI 状态叠加柔和多平面折叠波）
      const worldVerts: Vec3[] = BASE_VERTS.map((bv, idx) => {
        let [vx, vy, vz] = bv;
        if (st === "ai" && !staticPose) {
          const wave = 1 + 0.065 * Math.sin(t * 3.1 + vy * 3.4 + idx * 0.7);
          vx *= wave;
          vz *= wave;
          vy *= 1 + 0.04 * Math.cos(t * 2.4 + idx);
        }
        return rot3([vx, vy, vz], rx, ry, rz);
      });

      const projVerts = worldVerts.map(project);

      // 计算面深度并由远及近排序（画家算法）
      const sortedFaces = FACES.map(([i0, i1, i2]) => {
        const w0 = worldVerts[i0];
        const w1 = worldVerts[i1];
        const w2 = worldVerts[i2];
        const cx3 = (w0[0] + w1[0] + w2[0]) / 3;
        const cy3 = (w0[1] + w1[1] + w2[1]) / 3;
        const cz3 = (w0[2] + w1[2] + w2[2]) / 3;
        const ux = w1[0] - w0[0];
        const uy = w1[1] - w0[1];
        const uz = w1[2] - w0[2];
        const vx = w2[0] - w0[0];
        const vy = w2[1] - w0[1];
        const vz = w2[2] - w0[2];
        let [nx, ny, nz] = norm3(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
        // 保证法线朝向晶体外侧
        if (nx * cx3 + ny * cy3 + nz * cz3 < 0) {
          nx = -nx;
          ny = -ny;
          nz = -nz;
        }
        return { i0, i1, i2, z: cz3, nx, ny, nz };
      }).sort((a, b) => a.z - b.z);

      for (const face of sortedFaces) {
        const p0 = projVerts[face.i0];
        const p1 = projVerts[face.i1];
        const p2 = projVerts[face.i2];

        ctx.beginPath();
        ctx.moveTo(p0[0], p0[1]);
        ctx.lineTo(p1[0], p1[1]);
        ctx.lineTo(p2[0], p2[1]);
        ctx.closePath();

        const frontFacing = face.nz >= -0.02;
        const ndotl = Math.max(0, face.nx * LIGHT_KEY[0] + face.ny * LIGHT_KEY[1] + face.nz * LIGHT_KEY[2]);
        const spec = Math.pow(
          Math.max(0, face.nx * HALF_VEC[0] + face.ny * HALF_VEC[1] + face.nz * HALF_VEC[2]),
          16,
        );
        const fresnel = Math.pow(1 - Math.min(1, Math.abs(face.nz)), 2.1);

        if (!frontFacing) {
          // 背面折射层：极淡通透内壁
          const backAlpha = isDark ? 0.08 : 0.065;
          ctx.fillStyle = `rgba(${tintR}, ${tintG}, ${tintB}, ${backAlpha})`;
          ctx.fill();
        } else {
          // 正面光学切面：12–22% 强调色折射 + 镜面高光混合
          const baseTintAlpha =
            (st === "idle" ? 0.13 : 0.17) + ndotl * 0.09 + fresnel * 0.06;
          ctx.fillStyle = `rgba(${tintR}, ${tintG}, ${tintB}, ${Math.min(0.28, baseTintAlpha)})`;
          ctx.fill();

          // 白色玻璃高光切面层
          const whiteGlow = isDark
            ? 0.05 + ndotl * 0.16 + spec * 0.42
            : 0.22 + ndotl * 0.34 + spec * 0.44;
          ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(0.78, whiteGlow)})`;
          ctx.fill();

          // 锐利光学棱线
          const edgeAlpha = isDark
            ? 0.18 + spec * 0.45 + fresnel * 0.2
            : 0.36 + spec * 0.48;
          ctx.strokeStyle = isDark
            ? `rgba(235, 245, 255, ${Math.min(0.75, edgeAlpha)})`
            : `rgba(255, 255, 255, ${Math.min(0.92, edgeAlpha)})`;
          ctx.lineWidth = compact ? 0.55 : 0.65;
          ctx.stroke();

          // 细微轮廓折射边
          ctx.strokeStyle = `rgba(${tintR}, ${tintG}, ${tintB}, ${isDark ? 0.22 : 0.16})`;
          ctx.lineWidth = 0.4;
          ctx.stroke();
        }
      }

      // 4. 前半陀螺高光环 + 轨道微粒
      drawRingHalf(ringA, true, ringAlpha);
      drawRingHalf(ringB, true, ringAlpha * 0.76);
      if (ripplePts) {
        drawRingHalf(ripplePts, true, rippleAlpha);
      }

      // 轨道微粒（idle 1 颗静谧星点；download/sniff/ai 2–3 颗灵动光点）
      const dotCount = st === "download" ? 3 : st === "sniff" || st === "ai" ? 2 : 1;
      for (let k = 0; k < dotCount; k++) {
        const ring = k % 2 === 0 ? ringA : ringB;
        const stride = (t * (st === "download" ? 0.55 + dlFactor * 0.6 : 0.2) + k * 0.37) % 1;
        const idx = Math.min(ring.length - 1, Math.floor(stride * (ring.length - 1)));
        const pt = ring[idx];
        if (!pt) continue;
        // 背面时压淡、正面时清亮
        const vis = pt[2] >= 0 ? 0.88 : 0.26;
        const dotR = (compact ? 1.05 : 1.45) * (pt[2] >= 0 ? 1.08 : 0.82);
        ctx.fillStyle = `rgba(${tintR}, ${tintG}, ${tintB}, ${vis * 0.85})`;
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], dotR * 1.35, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = `rgba(255, 255, 255, ${vis})`;
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], dotR * 0.72, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const loop = (ts: number) => {
      drawFrame(ts, false);
      if (!reduced && !document.hidden) {
        rafId = requestAnimationFrame(loop);
      } else {
        rafId = 0;
      }
    };

    const startOrSnap = () => {
      cancelAnimationFrame(rafId);
      rafId = 0;
      reduced = STILL_PARAM || !!mqReduce?.matches;
      if (reduced || document.hidden) {
        drawFrame(performance.now(), true);
      } else {
        lastTs = performance.now();
        rafId = requestAnimationFrame(loop);
      }
    };

    const onVisibility = () => startOrSnap();
    const onReduceChange = () => startOrSnap();

    document.addEventListener("visibilitychange", onVisibility);
    mqReduce?.addEventListener?.("change", onReduceChange);

    // 监听主题切换时在静态模式下也立即重绘一帧
    const mo = new MutationObserver(() => {
      if (reduced || document.hidden) drawFrame(performance.now(), true);
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    startOrSnap();

    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVisibility);
      mqReduce?.removeEventListener?.("change", onReduceChange);
      mo.disconnect();
      if (interactive) {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerleave", onPointerLeave);
      }
    };
  }, [interactive, state, size]);

  return (
    <span
      className={["cp-orb", className].filter(Boolean).join(" ")}
      data-state={state}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} style={{ width: size, height: size, display: "block" }} />
    </span>
  );
}
