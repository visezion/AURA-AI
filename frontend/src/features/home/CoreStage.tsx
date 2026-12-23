import { Boxes, FileText, Megaphone, Radar, Users, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AuraMark } from "./AuraMark";
import { CountUp, useReducedMotion } from "./motion";
import type { ChipTone } from "./runReasons";

/** Stage coordinate system. Everything in the SVG and every node position is expressed in these units. */
const W = 760;
const H = 480;
const CX = W / 2;
const CY = H / 2;
const ORB_R = 118;

export type StageNode = {
  key: string;
  label: string;
  to: string;
  icon: LucideIcon;
  /** numeric value to count up; null while loading or unavailable */
  value: number | null;
  /** text after the number, e.g. "leads" */
  unit?: string;
  /** shown instead of a value (the Research status chip) */
  chip?: { label: string; tone: ChipTone };
  /** display override such as "100+" */
  text?: string;
  warn?: boolean;
  /** accessible name */
  name: string;
};

type Slot = { x: number; y: number; end: [number, number] };
const NODE_W = 190;
const SLOTS: Record<string, Slot> = {
  products: { x: 50, y: 9, end: [CX, 0.09 * H + 28] },
  research: { x: 14, y: 27, end: [0.14 * W + NODE_W / 2, 0.27 * H] },
  campaigns: { x: 86, y: 27, end: [0.86 * W - NODE_W / 2, 0.27 * H] },
  audience: { x: 16, y: 76, end: [0.16 * W + NODE_W / 2, 0.76 * H] },
  content: { x: 84, y: 76, end: [0.84 * W - NODE_W / 2, 0.76 * H] },
};

function connector(end: [number, number]) {
  const dx = end[0] - CX;
  const dy = end[1] - CY;
  const len = Math.hypot(dx, dy) || 1;
  const sx = CX + (dx / len) * (ORB_R + 2);
  const sy = CY + (dy / len) * (ORB_R + 2);
  return { d: `M${sx.toFixed(1)} ${sy.toFixed(1)} L${end[0].toFixed(1)} ${end[1].toFixed(1)}`, ex: end[0], ey: end[1] };
}

const ellipse = (rx: number, ry: number, reverse = false) =>
  reverse
    ? `M${CX + rx} ${CY} a${rx} ${ry} 0 1 1 ${-2 * rx} 0 a${rx} ${ry} 0 1 1 ${2 * rx} 0`
    : `M${CX - rx} ${CY} a${rx} ${ry} 0 1 0 ${2 * rx} 0 a${rx} ${ry} 0 1 0 ${-2 * rx} 0`;

function Rings({ animate }: { animate: boolean }) {
  return (
    <svg className="stage-rings" viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="ring-a" x1="0" x2="1"><stop offset="0" stopColor="#19e6c1" stopOpacity="0.55" /><stop offset="1" stopColor="#8b5cf6" stopOpacity="0.55" /></linearGradient>
        <radialGradient id="dot-glow"><stop offset="0" stopColor="#fff" /><stop offset="0.35" stopColor="#7df9e4" /><stop offset="1" stopColor="#19e6c1" stopOpacity="0" /></radialGradient>
      </defs>
      <g transform={`rotate(-12 ${CX} ${CY})`}>
        <ellipse className="ring ring-a" cx={CX} cy={CY} rx="300" ry="150" />
        {animate && (
          <>
            <circle r="7" fill="url(#dot-glow)"><animateMotion dur="19s" repeatCount="indefinite" path={ellipse(300, 150)} /></circle>
            <circle r="5" fill="url(#dot-glow)" opacity="0.8"><animateMotion dur="19s" begin="-9.5s" repeatCount="indefinite" path={ellipse(300, 150)} /></circle>
          </>
        )}
      </g>
      <g transform={`rotate(17 ${CX} ${CY})`}>
        <ellipse className="ring ring-b" cx={CX} cy={CY} rx="238" ry="118" />
        {animate && <circle r="6" fill="url(#dot-glow)" className="dot-violet"><animateMotion dur="14s" repeatCount="indefinite" path={ellipse(238, 118, true)} /></circle>}
      </g>
    </svg>
  );
}

function Connectors({ nodes, hot, animate }: { nodes: StageNode[]; hot: string | null; animate: boolean }) {
  return (
    <svg className="stage-lines" viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="line-g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={W} y2={H}><stop offset="0" stopColor="#19e6c1" /><stop offset="0.55" stopColor="#4d8dff" /><stop offset="1" stopColor="#a47bff" /></linearGradient>
      </defs>
      {nodes.map((n, i) => {
        const c = connector(SLOTS[n.key].end);
        const isHot = hot === n.key;
        return (
          <g key={n.key} className={`conn${isHot ? " hot" : ""}${n.warn ? " warn" : ""}`} style={{ ["--i" as string]: i }}>
            <path className="conn-glow" d={c.d} pathLength={1} />
            <path className="conn-line" d={c.d} pathLength={1} />
            <circle className="conn-end" cx={c.ex} cy={c.ey} r="3.6" />
            {animate && <circle className="conn-spark" r="2.4"><animateMotion dur={`${3.2 + i * 0.4}s`} begin={`${i * 0.7}s`} repeatCount="indefinite" path={c.d} /></circle>}
            {animate && isHot && <circle className="conn-pulse" r="5"><animateMotion dur="0.9s" repeatCount="indefinite" path={c.d} /></circle>}
          </g>
        );
      })}
    </svg>
  );
}

function NodeValue({ n }: { n: StageNode }) {
  if (n.chip) return <span className={`chip chip-${n.chip.tone}`}>{n.chip.label}</span>;
  if (n.text) return <span className="node-val">({n.text}{n.unit ? ` ${n.unit}` : ""})</span>;
  if (n.value === null) return <span className="node-val" aria-hidden="true">(-)</span>;
  return <span className="node-val">(<CountUp value={n.value} />{n.unit ? ` ${n.unit}` : ""})</span>;
}

function Node({ n, index, onHot }: { n: StageNode; index: number; onHot: (key: string | null) => void }) {
  const slot = SLOTS[n.key];
  const Icon = n.icon;
  return (
    <Link
      to={n.to}
      className={`node node-${n.key}${n.warn ? " is-warn" : ""}`}
      aria-label={n.name}
      style={{ ["--x" as string]: `${slot.x}%`, ["--y" as string]: `${slot.y}%`, ["--i" as string]: index }}
      onPointerEnter={() => onHot(n.key)}
      onPointerLeave={() => onHot(null)}
      onFocus={() => onHot(n.key)}
      onBlur={() => onHot(null)}
    >
      <span className="node-icon" aria-hidden="true"><Icon size={18} /></span>
      <span className="node-text" aria-hidden="true"><span className="node-label">{n.label}</span><NodeValue n={n} /></span>
    </Link>
  );
}

/** The glowing AURA Core sphere: layered gradients, a rotating conic swirl and a breathing glow. All motion is transform or opacity. */
export function CoreOrb({ orbRef }: { orbRef: React.RefObject<HTMLDivElement | null> }) {
  return (
    <div className="core-orb" ref={orbRef} role="img" aria-label="AURA Core, autonomous marketing">
      <div className="orb-tilt" aria-hidden="true">
        <div className="orb-breath">
          <span className="orb-halo" />
          <span className="orb-sphere">
            <span className="orb-swirl orb-swirl-a" />
            <span className="orb-swirl orb-swirl-b" />
            <span className="orb-blobs" />
            <span className="orb-shade" />
            <span className="orb-rim" />
            <span className="orb-gloss" />
          </span>
          <span className="orb-content">
            <AuraMark size={44} className="orb-mark" />
            <span className="orb-title">AURA Core</span>
            <span className="orb-sub">AUTONOMOUS MARKETING</span>
          </span>
        </div>
      </div>
    </div>
  );
}

export function CoreStage({ nodes, children }: { nodes: StageNode[]; children?: ReactNode }) {
  const reduced = useReducedMotion();
  const [hot, setHot] = useState<string | null>(null);
  const orbRef = useRef<HTMLDivElement>(null);
  const raf = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);

  // Pointer tilt: writes two CSS variables on the orb, once per frame. No React state, no layout reads except one rect per frame.
  const onMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (reduced || e.pointerType === "touch") return;
    const { clientX, clientY } = e;
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      const stage = stageRef.current;
      const orb = orbRef.current;
      if (!stage || !orb) return;
      const r = stage.getBoundingClientRect();
      const nx = Math.max(-1, Math.min(1, ((clientX - r.left) / r.width - 0.5) * 2));
      const ny = Math.max(-1, Math.min(1, ((clientY - r.top) / r.height - 0.5) * 2));
      orb.style.setProperty("--tx", `${(nx * 10).toFixed(1)}px`);
      orb.style.setProperty("--ty", `${(ny * 8).toFixed(1)}px`);
      orb.style.setProperty("--ry", `${(nx * 6).toFixed(1)}deg`);
      orb.style.setProperty("--rx", `${(-ny * 5).toFixed(1)}deg`);
    });
  }, [reduced]);
  const onLeave = useCallback(() => {
    cancelAnimationFrame(raf.current);
    const orb = orbRef.current;
    if (!orb) return;
    for (const v of ["--tx", "--ty", "--rx", "--ry"]) orb.style.removeProperty(v);
  }, []);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  return (
    <div className="stage" ref={stageRef} onPointerMove={onMove} onPointerLeave={onLeave}>
      <Rings animate={!reduced} />
      <Connectors nodes={nodes} hot={hot} animate={!reduced} />
      <CoreOrb orbRef={orbRef} />
      {nodes.map((n, i) => <Node key={n.key} n={n} index={i} onHot={setHot} />)}
      {children}
    </div>
  );
}

export const STAGE_ICONS = { products: Boxes, research: Radar, campaigns: Megaphone, audience: Users, content: FileText };
