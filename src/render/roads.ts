// Road geometry drawing: casings, fills, medians, lane markings and lane-use tints.
import type { Graphics } from 'pixi.js';
import type { Network } from '../game/network';
import { LANE_W, ROAD_SPECS, laneOffset, segWidth } from '../game/roads';
import { offsetPts } from '../game/geom';
import type { SegData } from '../game/types';

export const LEVELS = 6;
/** Render level: 0 tunnel, 1 grade, 2+ bridge decks every 7 m. */
export const levelOf = (z: number) => (z < -3 ? 0 : z <= 2 ? 1 : Math.min(LEVELS - 1, 2 + Math.floor((z - 2) / 7)));
export const EXPLODE = 3; // exploded view: screen-space lift per metre of elevation

export interface RoadOpts { scale: number; elevColor: boolean; exploded: boolean; markings: boolean }
/** Per level: shadow (unused: the flat map has no shadows; 3D mode casts real ones), casing, fill, marks. */
export type LevelG = [Graphics, Graphics, Graphics, Graphics];

type P = { x: number; y: number; z: number };
const MIN_PX: Record<string, number> = { local: 1.1, collector: 1.5, arterial: 2, expressway: 2.4, motorway: 3, busway: 1.5 };

export function elevColor(z: number) {
  if (z < -3) return 0x5866b8;
  const t = Math.max(0, Math.min(1, z / 24));
  const a = [0x7a, 0x82, 0x90], b = [0xe8, 0xc0, 0x5a], c = [0xe8, 0x56, 0x5a];
  const [p, q, k] = t < 0.5 ? [a, b, t * 2] : [b, c, t * 2 - 1];
  return (Math.round(p[0] + (q[0] - p[0]) * k) << 16) | (Math.round(p[1] + (q[1] - p[1]) * k) << 8) | Math.round(p[2] + (q[2] - p[2]) * k);
}

function path(g: Graphics, pts: P[], ex: boolean, dx = 0, dy = 0) {
  g.moveTo(pts[0].x + dx, pts[0].y + dy - (ex ? pts[0].z * EXPLODE : 0));
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x + dx, pts[i].y + dy - (ex ? pts[i].z * EXPLODE : 0));
}

function dashed(g: Graphics, pts: P[], ex: boolean, on: number, off: number) {
  let draw = true, left = on;
  const Y = (p: P) => p.y - (ex ? p.z * EXPLODE : 0);
  g.moveTo(pts[0].x, Y(pts[0]));
  for (let i = 1; i < pts.length; i++) {
    let ax = pts[i - 1].x, ay = Y(pts[i - 1]);
    const bx = pts[i].x, by = Y(pts[i]);
    let seg = Math.hypot(bx - ax, by - ay);
    while (seg > 0) {
      const step = Math.min(seg, left), k = step / seg;
      ax += (bx - ax) * k; ay += (by - ay) * k; seg -= step; left -= step;
      if (draw) g.lineTo(ax, ay); else g.moveTo(ax, ay);
      if (left <= 1e-6) { draw = !draw; left = draw ? on : off; }
    }
  }
}

/** Bridge piers every ~45 m: a cross-bar under the deck, or in the exploded view a column down to the ground. */
function piers(g: Graphics, pts: P[], ex: boolean, halfW: number, px: number) {
  let acc = 22;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], d = Math.hypot(b.x - a.x, b.y - a.y);
    for (acc += d; acc >= 45; acc -= 45) {
      const k = 1 - (acc - 45) / d, x = a.x + (b.x - a.x) * k, y = a.y + (b.y - a.y) * k, z = a.z + (b.z - a.z) * k;
      if (ex) { g.moveTo(x, y); g.lineTo(x, y - z * EXPLODE); continue; }
      const nx = -(b.y - a.y) / d * (halfW + 4 * Math.max(1, px)), ny = (b.x - a.x) / d * (halfW + 4 * Math.max(1, px));
      g.moveTo(x - nx, y - ny); g.lineTo(x + nx, y + ny);
    }
  }
}

/** Split a polyline into runs that share a render level (runs overlap by one point). */
function runs(pts: P[]) {
  const out: { lv: number; pts: P[] }[] = [];
  let cur: { lv: number; pts: P[] } | null = null;
  for (const p of pts) {
    const lv = levelOf(p.z);
    if (!cur || cur.lv !== lv) { if (cur) cur.pts.push(p); cur = { lv, pts: cur ? [cur.pts[cur.pts.length - 2] ?? p, p] : [p] }; out.push(cur); }
    else cur.pts.push(p);
  }
  return out.filter((r) => r.pts.length > 1);
}

export function drawSeg(net: Network, s: SegData, L: (lv: number) => LevelG, o: RoadOpts, alpha = 1) {
  const sp = ROAD_SPECS[s.type], w = segWidth(s), px = 1 / o.scale;
  const fw = Math.max(w, MIN_PX[s.type] * px), ex = o.exploded;
  for (const r of runs(net.geo(s.id).pts)) {
    const [, gc, gf, gm] = L(r.lv), tunnel = r.lv === 0, bridge = r.lv >= 2;
    const zm = r.pts[Math.floor(r.pts.length / 2)].z;
    const color = o.elevColor ? elevColor(zm) : sp.color;
    if (tunnel) {
      path(gf, r.pts, ex); gf.stroke({ width: fw, color, alpha: 0.18 * alpha, cap: 'butt', join: 'round' });
      dashed(gm, r.pts, ex, 6 * Math.max(1, px * 4), 5 * Math.max(1, px * 4)); gm.stroke({ width: Math.max(0.8, px * 1.2), color, alpha: 0.7 * alpha });
      continue;
    }
    if (bridge && fw * o.scale > 3) { piers(gc, r.pts, ex, fw / 2, px); gc.stroke({ width: Math.max(2.2, 1.6 * px), color: 0x3a4350, alpha }); }
    path(gc, r.pts, ex); gc.stroke({ width: fw + Math.max(bridge ? 3 : 1.6, (bridge ? 2.4 : 1.4) * px), color: bridge ? 0x05070a : 0x0b0e12, alpha, cap: 'round', join: 'round' });
    path(gf, r.pts, ex); gf.stroke({ width: fw, color, alpha: 0.9 * alpha, cap: 'round', join: 'round' });
    if (s.lanesF && s.lanesB && s.median >= 2 && w * o.scale > 6) { path(gf, r.pts, ex); gf.stroke({ width: s.median * 0.7, color: 0x14181d, alpha, cap: 'butt' }); }
    if (s.toll > 0 && w * o.scale > 4) { path(gm, r.pts, ex); gm.stroke({ width: fw * 0.25, color: 0xf0d060, alpha: 0.5 * alpha }); }
    laneDetail(gm, s, r.pts, o, alpha);
  }
}

function laneDetail(g: Graphics, s: SegData, pts: P[], o: RoadOpts, alpha: number) {
  const ex = o.exploded;
  for (const dir of [0, 1] as const) {
    const n = dir ? s.lanesB : s.lanesF, use = dir ? s.useB : s.useF;
    const sgn = dir ? -1 : 1;
    for (let i = 0; i < n; i++) {
      const u = use[i] ?? 'all';
      if (u === 'all') continue;
      path(g, offsetPts(pts, sgn * laneOffset(s, dir, i)), ex);
      g.stroke({ width: LANE_W * 0.85, color: u === 'bus' ? 0xc0503c : u === 'hov' ? 0x5a86d0 : 0x3a3f46, alpha: (u === 'closed' ? 0.9 : 0.55) * alpha });
    }
    if (!o.markings) continue;
    // MUTCD 3A.06: broken white lane lines, 10 ft (3 m) segments with 30 ft (9 m) gaps
    for (let i = 0; i + 1 < n; i++) {
      dashed(g, offsetPts(pts, sgn * (laneOffset(s, dir, i) + LANE_W / 2)), ex, 3, 9);
      g.stroke({ width: 0.15, color: WHITE, alpha: 0.55 * alpha });
    }
    // MUTCD 3B.06/3B.07: edge lines on freeways and expressways, white on the right, yellow on the left where the
    // left edge is a median or the road is one-way (a two-way undivided road has its yellow center line there)
    if (n && (s.type === 'motorway' || s.type === 'expressway')) {
      const other = dir ? s.lanesF : s.lanesB;
      path(g, offsetPts(pts, sgn * (laneOffset(s, dir, n - 1) + LANE_W / 2)), ex); g.stroke({ width: 0.15, color: WHITE, alpha: 0.55 * alpha });
      if (!other || s.median >= 2) { path(g, offsetPts(pts, sgn * (laneOffset(s, dir, 0) - LANE_W / 2)), ex); g.stroke({ width: 0.15, color: YELLOW, alpha: 0.7 * alpha }); }
    }
  }
  // MUTCD 3B.01: an undivided two-way road is split by a double solid yellow center line (no passing in town)
  if (o.markings && s.lanesF && s.lanesB && s.median < 2) {
    const off = Math.max(s.median / 2, 0.15);
    for (const k of [-off, off]) { path(g, offsetPts(pts, k), ex); g.stroke({ width: 0.12, color: YELLOW, alpha: 0.7 * alpha }); }
  }
}

const WHITE = 0xe8ecf0, YELLOW = 0xe8c860;
