// Interchange presets. Each one is generated as ordinary road geometry (a Blueprint), so after
// placement every ramp, lane and node is editable like any hand-drawn road.
// Frame: main road along x (z = 0), cross road along y, y points down, right-hand traffic.
import { BpBuilder, type Blueprint } from './blueprint';
import type { V2 } from './geom';
import type { SegProps } from './network';
import type { RoadType } from './types';

export const PRESETS = ['diamond', 'cloverleaf', 'trumpet', 'stack', 'turbine', 'ddi', 'roundabout'] as const;
export type PresetName = (typeof PRESETS)[number];
export const PRESET_LABELS: Record<PresetName, string> = {
  diamond: 'Diamond', cloverleaf: 'Cloverleaf', trumpet: 'Trumpet', stack: 'Stack', turbine: 'Turbine', ddi: 'Diverging diamond', roundabout: 'Roundabout',
};
export interface PresetOpts { main: RoadType; cross: RoadType; rampLanes: number }

type Pt = [number, number, number?];
interface Ramp { pts: Pt[]; h0?: number; h1?: number; speed?: number }
const HD: V2[] = [{ x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }, { x: 0, y: -1 }]; // E, S, W, N travel headings

const rotP = ([x, y, z]: Pt, k: number): Pt => { for (let i = 0; i < k; i++) [x, y] = [-y, x]; return [x, y, z]; };
const rots = (r: Ramp, ks: number[], zf?: (k: number, z: number | undefined) => number | undefined): Ramp[] =>
  ks.map((k) => ({ ...r, pts: r.pts.map((p) => { const q = rotP(p, k); return zf ? [q[0], q[1], zf(k, q[2])] as Pt : q; }), h0: r.h0 === undefined ? undefined : (r.h0 + k) % 4, h1: r.h1 === undefined ? undefined : (r.h1 + k) % 4 }));

/** Cross road height: a bridge deck of `deck` over |s| <= flat, easing down to grade at |s| = end. */
const deckZ = (deck: number, flat: number, end: number) => (s: number) => deck * Math.max(0, Math.min(1, (end - Math.abs(s)) / (end - flat)));

interface Spec {
  R: number; ramps: Ramp[]; crossZ: (s: number) => number;
  cross: [number, number] | null;  // extent of the two-way cross road along y
  signals?: [number, number][];
  noMain?: boolean;
  extra?: (b: BpBuilder, o: PresetOpts) => void;
}

function assemble(name: string, sp: Spec, o: PresetOpts): Blueprint {
  const b = new BpBuilder(), R = sp.R;
  const onMain = (p: Pt) => Math.abs(p[1]) < 0.5;
  const onCross = (p: Pt) => !!sp.cross && Math.abs(p[0]) < 0.5 && p[1] >= sp.cross[0] - 0.5 && p[1] <= sp.cross[1] + 0.5;
  const xs = new Set([-R, R]), ys = new Set<number>(sp.cross ?? []);
  for (const r of sp.ramps) for (const p of [r.pts[0], r.pts[r.pts.length - 1]]) {
    if (p[2] !== undefined) continue;
    if (onMain(p)) xs.add(p[0]); else if (onCross(p)) ys.add(p[1]);
  }
  const mainP: SegProps = { type: o.main }, crossP: SegProps = { type: o.cross };
  const axis = (vals: Set<number>, at: (v: number) => [number, number, number], props: SegProps) => {
    const s = [...vals].sort((a, c) => a - c);
    const ks = s.map((v) => { const [x, y, z] = at(v); return b.node(x, y, z, Math.abs(v) === R); });
    for (let i = 0; i + 1 < ks.length; i++) b.seg(ks[i], ks[i + 1], props);
  };
  if (!sp.noMain) axis(xs, (x) => [x, 0, 0], mainP);
  if (sp.cross) axis(ys, (y) => [0, y, sp.crossZ(y)], crossP);
  sp.extra?.(b, o);
  for (const r of sp.ramps) {
    const zs = r.pts.map((p, i) => p[2] ?? (i === 0 || i === r.pts.length - 1 ? (onMain(p) ? 0 : sp.crossZ(p[1])) : undefined));
    const cum = [0]; for (let i = 1; i < r.pts.length; i++) cum.push(cum[i - 1] + Math.hypot(r.pts[i][0] - r.pts[i - 1][0], r.pts[i][1] - r.pts[i - 1][1]));
    for (let i = 0; i < zs.length; i++) if (zs[i] === undefined) {
      let a = i - 1; while (zs[a] === undefined) a--;
      let c = i + 1; while (zs[c] === undefined) c++;
      zs[i] = zs[a]! + (zs[c]! - zs[a]!) * ((cum[i] - cum[a]) / (cum[c] - cum[a]));
    }
    const props: SegProps = { type: 'expressway', lanesF: o.rampLanes, lanesB: 0, median: 0, shoulder: true, speed: r.speed ?? 70 };
    b.chain(r.pts.map((p, i) => ({ x: p[0], y: p[1], z: Math.round(zs[i]! * 10) / 10 })), props,
      r.h0 === undefined ? undefined : HD[r.h0], r.h1 === undefined ? undefined : HD[r.h1]);
  }
  for (const [x, y] of sp.signals ?? []) for (const n of b.nodes) if (Math.hypot(n.x - x, n.y - y) < 0.5) n.control = 'signal';
  return b.build(name);
}

const SPECS: Record<PresetName, (o: PresetOpts) => Spec> = {
  diamond: () => ({
    R: 300, cross: [-300, 300], crossZ: deckZ(8, 50, 280), signals: [[0, 45], [0, -45]],
    ramps: [
      ...rots({ pts: [[-190, 0], [-70, 38], [0, 45]], h0: 0, h1: 0 }, [0, 2]),
      ...rots({ pts: [[0, 45], [70, 38], [190, 0]], h0: 0, h1: 0 }, [0, 2]),
    ],
  }),
  cloverleaf: () => ({
    R: 360, cross: [-360, 360], crossZ: deckZ(8, 30, 330),
    ramps: [
      // loop: 270° right turn for the left movement; outer: right turn around the loop
      ...rots({ pts: [[28, 0], [70, 22], [118, 70], [70, 118], [22, 70], [0, 28]], h0: 0, h1: 3, speed: 40 }, [0, 1, 2, 3]),
      ...rots({ pts: [[0, 250], [40, 200], [150, 150], [200, 40], [250, 0]], h0: 3, h1: 0 }, [0, 1, 2, 3]),
    ],
  }),
  trumpet: () => ({
    R: 360, cross: [-55, 360], crossZ: (y) => (y <= 45 ? 7 : y >= 160 ? 0 : 7 * (160 - y) / 115),
    ramps: [
      { pts: [[0, 160], [160, 0]], h0: 3, h1: 0 },
      { pts: [[-160, 0], [0, 160]], h0: 0, h1: 1 },
      { pts: [[0, -55], [10, -80], [55, -120], [100, -75], [55, -30], [-70, 0]], h0: 3, h1: 2, speed: 40 },
      { pts: [[200, 0], [150, -55], [95, -155], [25, -170], [-20, -115], [0, -55]], h0: 2, h1: 1 },
    ],
  }),
  stack: () => ({
    R: 420, cross: [-420, 420], crossZ: deckZ(8, 30, 260),
    ramps: [
      ...rots({ pts: [[-300, 0], [0, 300]], h0: 0, h1: 1 }, [0, 1, 2, 3]),
      // left-turn flyovers on two levels: opposite pairs share a level
      ...rots({ pts: [[-180, 0], [-100, 38, 8], [20, 20, 0], [38, -100, 8], [0, -180]], h0: 0, h1: 3 }, [0, 1, 2, 3], (k, z) => (z === 0 ? (k % 2 ? 22 : 15) : z)),
    ],
  }),
  turbine: () => ({
    R: 480, cross: [-480, 480], crossZ: deckZ(8, 30, 100),
    ramps: [
      ...rots({ pts: [[-380, 0], [0, 380]], h0: 0, h1: 1 }, [0, 1, 2, 3]),
      // each left turn sweeps a quarter circle: under one through road, over the other
      ...rots({ pts: [[-220, 0], [-120, 80, -3], [0, 120, -7], [85, 85, 0], [120, 0, 7], [55, -150, 3], [0, -220]], h0: 0, h1: 3 }, [0, 1, 2, 3]),
    ],
  }),
  ddi: () => ({
    R: 340, cross: null, crossZ: () => 0, signals: [[0, 70], [0, -70]],
    ramps: [
      ...rots({ pts: [[-190, 0], [-65, 55, 4]], h0: 0 }, [0, 2]),
      ...rots({ pts: [[-65, 55, 4], [-8, 30, 8]], h1: 3 }, [0, 2]),
      ...rots({ pts: [[-65, 55, 4], [-8, 110, 3]], h1: 1 }, [0, 2]),
      ...rots({ pts: [[8, 30, 8], [65, 55, 4]] }, [0, 2]),
      ...rots({ pts: [[8, 110, 3], [65, 55, 4]] }, [0, 2]),
      ...rots({ pts: [[65, 55, 4], [190, 0]], h1: 0 }, [0, 2]),
    ],
    extra: (b, o) => {
      const two: SegProps = { type: o.cross };
      for (const sgn of [1, -1]) b.seg(b.node(0, 340 * sgn, 0, true), b.node(0, 150 * sgn, 1.5), two);
      // carriageways swap sides between the two signalised crossovers
      const nb: Pt[] = [[0, 150, 1.5], [8, 110, 3], [0, 70, 6], [-8, 30, 8], [-8, -30, 8], [0, -70, 6], [8, -110, 3], [0, -150, 1.5]];
      const one: SegProps = { type: o.cross, lanesB: 0, median: 0 };
      for (const [pts, h] of [[nb, 3], [nb.map((p) => rotP(p, 2)), 1]] as [Pt[], number][])
        b.chain(pts.map(([x, y, z]) => ({ x, y, z: z! })), one, HD[h], HD[h]);
    },
  }),
  roundabout: () => ({
    R: 160, cross: null, crossZ: () => 0, ramps: [], noMain: true,
    extra: (b, o) => {
      const r = 32, k = 0.5523 * r;
      // circulating anticlockwise on screen (right-hand traffic); approaches are ordinary two-way roads
      const ring = [b.node(r, 0), b.node(0, -r), b.node(-r, 0), b.node(0, r)];
      const rp: SegProps = { type: o.cross, lanesF: Math.max(1, o.rampLanes), lanesB: 0, median: 0, speed: 30, ring: true };
      for (let i = 0; i < 4; i++) {
        const A = b.nodes[ring[i]], B = b.nodes[ring[(i + 1) % 4]];
        const tA = HD[(3 - i + 4) % 4], tB = HD[(2 - i + 4) % 4]; // headings: E node heads N, N node heads W, ...
        b.seg(ring[i], ring[(i + 1) % 4], rp, { x: A.x + tA.x * k, y: A.y + tA.y * k }, { x: B.x - tB.x * k, y: B.y - tB.y * k });
      }
      for (let i = 0; i < 4; i++) { const p = rotP([160, 0], (4 - i) % 4); b.seg(b.node(p[0], p[1], 0, true), ring[i], { type: o.cross }); }
    },
  }),
};

export function makePreset(name: PresetName, o: PresetOpts): Blueprint {
  return assemble(PRESET_LABELS[name], SPECS[name](o), o);
}

export const DEFAULT_PRESET_OPTS: Record<PresetName, PresetOpts> = {
  diamond: { main: 'motorway', cross: 'arterial', rampLanes: 1 },
  cloverleaf: { main: 'motorway', cross: 'expressway', rampLanes: 1 },
  trumpet: { main: 'motorway', cross: 'expressway', rampLanes: 1 },
  stack: { main: 'motorway', cross: 'motorway', rampLanes: 2 },
  turbine: { main: 'motorway', cross: 'motorway', rampLanes: 1 },
  ddi: { main: 'motorway', cross: 'arterial', rampLanes: 1 },
  roundabout: { main: 'collector', cross: 'collector', rampLanes: 1 },
};
