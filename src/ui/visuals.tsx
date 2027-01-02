// Small SVG visuals for the interface: tool icons, road cross-sections and interchange diagrams.
import type { Blueprint } from '../game/blueprint';
import { segDefaults } from '../game/network';
import { ROAD_SPECS, LANE_W, SHOULDER_W, segWidth } from '../game/roads';
import type { RoadType } from '../game/types';

const hex = (c: number) => '#' + c.toString(16).padStart(6, '0');

const ICONS: Record<string, string> = {
  select: 'M6 3l12 9-5.5 1L15 20l-2.5 1-2.6-6.8L6 18z',
  road: 'M8 3L4 21M16 3l4 18M12 4v3M12 10.5v3M12 17v3',
  interchange: 'M12 2v20M2 12h20M12 12c0-5 6-6.5 6-2.5S15 12 12 12zM12 12c0 5-6 6.5-6 2.5S9 12 12 12z',
  zone: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  transit: 'M6 3.5h12a2 2 0 012 2V17H4V5.5a2 2 0 012-2zM4 11h16M7.5 14.2h.01M16.5 14.2h.01M7 17v3M17 17v3',
  traffic: 'M9 2.5h6v19H9zM12 6.5h.01M12 12h.01M12 17.5h.01',
  terrain: 'M2.5 20l6.5-11 4 6.5 3-4.5 5.5 9z',
  bulldoze: 'M4 7h16M9.5 7V4h5v3M6 7l1 13.5h10L18 7M10 11v6M14 11v6',
  view: 'M12 3l9 5-9 5-9-5zM3 12.5l9 5 9-5M3 16.5l9 5 9-5',
  upgrade: 'M12 17V5M6.5 10.5L12 5l5.5 5.5M5 20.5h14',
  draw: 'M4 20c4-1 6-5 8-8s4-6 8-7M4 20h.01M20 5h.01',
  capture: 'M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M9 9h6v6H9z',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3',
  redo: 'M15 14l5-5-5-5M20 9H10a6 6 0 000 12h3',
  stats: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  target: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 8a4 4 0 100 8 4 4 0 000-8z',
};

export function Icon({ name, size = 20 }: { name: keyof typeof ICONS | string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      <path d={ICONS[name] ?? ICONS.select} />
    </svg>
  );
}

/** Road cross-section, drawn to scale across the width: shoulders, lanes with direction, median. */
export function CrossSection({ type, lanesF, lanesB, median, shoulder, w = 64, h = 18 }: { type: RoadType; lanesF: number; lanesB: number; median?: number; shoulder?: boolean; w?: number; h?: number }) {
  const sp = ROAD_SPECS[type], med = lanesF && lanesB ? (median ?? sp.median) : 0, sh = shoulder ?? sp.shoulder;
  const total = segWidth({ lanesF, lanesB, median: med, shoulder: sh }), k = (w - 2) / Math.max(total, 14);
  const parts: React.ReactNode[] = [];
  let x = 1 + (w - 2 - total * k) / 2;
  const edge = sh ? SHOULDER_W : 0.4;
  const lane = (dir: 1 | -1, i: number) => {
    const lw = LANE_W * k, cx = x + lw / 2, cy = h / 2 + 1, a = Math.min(3, lw / 3);
    parts.push(<rect key={`l${dir}${i}`} x={x} y={3} width={lw} height={h - 4} fill="#4a525e" />);
    parts.push(<path key={`a${dir}${i}`} d={dir > 0 ? `M${cx - a} ${cy + a / 2}L${cx} ${cy - a}L${cx + a} ${cy + a / 2}` : `M${cx - a} ${cy - a / 2}L${cx} ${cy + a}L${cx + a} ${cy - a / 2}`} stroke="#e8edf2" strokeWidth={1} fill="none" />);
    x += lw;
  };
  parts.push(<rect key="s0" x={x} y={3} width={edge * k} height={h - 4} fill="#2e343c" />); x += edge * k;
  for (let i = 0; i < lanesB; i++) lane(-1, i);
  if (med) { parts.push(<rect key="m" x={x} y={3} width={med * k} height={h - 4} fill="#3f6a45" />); x += med * k; }
  else if (lanesF && lanesB) parts.push(<rect key="c" x={x - 0.6} y={3} width={1.2} height={h - 4} fill="#e0c040" />);
  for (let i = 0; i < lanesF; i++) lane(1, i);
  parts.push(<rect key="s1" x={x} y={3} width={edge * k} height={h - 4} fill="#2e343c" />);
  return (
    <svg className="xsec" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden focusable="false">
      <rect x={0} y={0} width={w} height={2} rx={1} fill={hex(sp.color)} />
      {parts}
    </svg>
  );
}

/** Plan view of a blueprint: roads by type and width (higher decks drawn over lower ones), connection ports as rings. */
export function BlueprintDiagram({ bp, size = 56, mirror = false, rot = 0, ports = true }: { bp: Blueprint; size?: number; mirror?: boolean; rot?: number; ports?: boolean }) {
  const byK = new Map(bp.nodes.map((n) => [n.k, n]));
  const cos = Math.cos(rot), sin = Math.sin(rot);
  const tf = (p: { x: number; y: number }) => { const y = mirror ? -p.y : p.y; return { x: p.x * cos - y * sin, y: p.x * sin + y * cos }; };
  const pts = bp.nodes.map(tf);
  const R = Math.max(1, ...pts.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y)))) * 1.08, k = size / 2 / R;
  const P = (p: { x: number; y: number }) => { const q = tf(p); return `${(size / 2 + q.x * k).toFixed(1)} ${(size / 2 + q.y * k).toFixed(1)}`; };
  const segs = [...bp.segs].sort((a, b) => byK.get(a.a)!.z + byK.get(a.b)!.z - (byK.get(b.a)!.z + byK.get(b.b)!.z));
  return (
    <svg className="bpdia" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden focusable="false">
      {segs.map((s, i) => {
        const A = byK.get(s.a)!, B = byK.get(s.b)!, d = `M${P(A)}C${P(s.c1)} ${P(s.c2)} ${P(B)}`, w = Math.max(1.4, segWidth(segDefaults(s.props)) * k);
        return <g key={i}><path d={d} stroke="#0a0d12" strokeWidth={w + 1.6} fill="none" /><path d={d} stroke={hex(ROAD_SPECS[s.props.type].color)} strokeWidth={w} fill="none" strokeLinecap="round" /></g>;
      })}
      {ports && bp.nodes.filter((n) => n.port).map((n) => { const q = tf(n); return <circle key={n.k} cx={size / 2 + q.x * k} cy={size / 2 + q.y * k} r={Math.max(1.6, size / 40)} fill="#fff" stroke="#0a0d12" strokeWidth={0.8} />; })}
    </svg>
  );
}
