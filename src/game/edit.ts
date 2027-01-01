// Network editing operations shared by the tools: drawing roads, joining crossings, advisory checks.
import { minRadius, type V2 } from './geom';
import { segDefaults, type Network, type SegProps } from './network';
import { segWidth } from './roads';

export interface Anchor { x: number; y: number; z: number; node?: number; seg?: { id: number; t: number } }

/** Resolve an anchor to a node id, splitting a segment if needed. */
export function anchorNode(net: Network, a: Anchor): number {
  if (a.node !== undefined && net.nodes.has(a.node)) return a.node;
  if (a.seg && net.segs.has(a.seg.id)) return net.splitSeg(a.seg.id, a.seg.t).node;
  return net.addNode(a.x, a.y, a.z);
}

/** Cubic control points for a road from A to B: straight, through a quadratic control point C, or given outright. */
export function controls(A: V2, B: V2, C?: V2 | [V2, V2]): [V2, V2] {
  if (Array.isArray(C)) return C;
  if (!C) return [{ x: A.x + (B.x - A.x) / 3, y: A.y + (B.y - A.y) / 3 }, { x: A.x + ((B.x - A.x) * 2) / 3, y: A.y + ((B.y - A.y) * 2) / 3 }];
  return [{ x: A.x + ((C.x - A.x) * 2) / 3, y: A.y + ((C.y - A.y) * 2) / 3 }, { x: B.x + ((C.x - B.x) * 2) / 3, y: B.y + ((C.y - B.y) * 2) / 3 }];
}

/** Direction a road would continue in from a dead end (a node with one segment), if the anchor is one. */
function onward(net: Network, a: Anchor): V2 | null {
  const ids = a.node !== undefined ? net.adj.get(a.node) : undefined;
  if (!ids || ids.length !== 1) return null;
  const h = net.headingFrom(ids[0], a.node!);
  return { x: -h.x, y: -h.y };
}

/** Controls that continue smoothly out of dead ends at A and/or into one at B (no kink). Null when neither end is one or B lies behind. */
export function smoothControls(net: Network, a: Anchor, b: Anchor): [V2, V2] | null {
  const tA = onward(net, a), tBo = onward(net, b), d = Math.hypot(b.x - a.x, b.y - a.y);
  if ((!tA && !tBo) || d < 1) return null;
  const ux = (b.x - a.x) / d, uy = (b.y - a.y) / d;
  if (tA && tA.x * ux + tA.y * uy < 0.2) return null;        // would loop back on itself
  if (tBo && -(tBo.x * ux + tBo.y * uy) < 0.2) return null;  // tBo points out of B, arrival is its reverse
  const k = d * 0.4; // shortcut: fixed handle length, not a true clothoid; fine for gentle joins
  const c1 = tA ? { x: a.x + tA.x * k, y: a.y + tA.y * k } : null;
  const c2 = tBo ? { x: b.x + tBo.x * k, y: b.y + tBo.y * k } : null;
  if (c1 && c2) return [c1, c2];
  if (c1) return [c1, { x: b.x + (c1.x - b.x) / 3, y: b.y + (c1.y - b.y) / 3 }];
  return [{ x: a.x + (c2!.x - a.x) / 3, y: a.y + (c2!.y - a.y) / 3 }, c2!];
}

/** Flip which way traffic runs (one-way), or which side has more lanes (two-way). Geometry stays put. */
export function reverseSeg(net: Network, id: number) {
  const s = net.segs.get(id); if (!s || s.lanesF === s.lanesB) return false;
  [s.lanesF, s.lanesB] = [s.lanesB, s.lanesF]; [s.useF, s.useB] = [s.useB, s.useF];
  for (const n of [s.a, s.b]) delete net.nodes.get(n)!.conn; // lane numbers changed
  net.touchSeg(id);
  return true;
}

/** Give an existing road a new type and lane layout in place (geometry, name, tolls kept). False when nothing changes. */
export function upgradeSeg(net: Network, id: number, props: SegProps): boolean {
  const s = net.segs.get(id); if (!s) return false;
  const d = segDefaults(props);
  let { lanesF, lanesB } = d;
  if (s.lanesF === 0) [lanesF, lanesB] = [lanesB, lanesF]; // a one-way drawn backwards keeps its direction
  if (s.type === d.type && s.lanesF === lanesF && s.lanesB === lanesB) return false;
  const lanesChanged = s.lanesF !== lanesF || s.lanesB !== lanesB;
  Object.assign(s, { type: d.type, speed: d.speed, median: d.median, shoulder: d.shoulder, lanesF, lanesB, useF: segDefaults({ type: d.type, lanesF }).useF, useB: segDefaults({ type: d.type, lanesB }).useB });
  if (lanesChanged) for (const n of [s.a, s.b]) delete net.nodes.get(n)!.conn; // custom lane connections no longer match
  net.touchSeg(id);
  return true;
}

/** Add a road between anchors; long roads are cut into ~300 m pieces so they stay editable. Returns new segment ids and end node. */
export function buildRoad(net: Network, a: Anchor, b: Anchor, props: SegProps, ctrl?: V2 | [V2, V2], autoJoin = true): { ids: number[]; end: number } {
  const na = anchorNode(net, a);
  // the start split may have replaced the segment the end anchor refers to
  if (b.seg && !net.segs.has(b.seg.id)) { const h = net.nearestSeg(b.x, b.y, 2); b = h ? { ...b, seg: { id: h.id, t: h.t } } : { x: b.x, y: b.y, z: b.z }; }
  const nb = anchorNode(net, b);
  if (na === nb) return { ids: [], end: nb };
  const A = net.nodes.get(na)!, B = net.nodes.get(nb)!;
  const [c1, c2] = controls(A, B, ctrl);
  let ids = [net.addSeg(na, nb, props, c1, c2)];
  const L = net.length(ids[0]), pieces = Math.min(8, Math.floor(L / 300));
  for (let k = pieces; k >= 1; k--) {
    const sid = ids[0], t = net.tAtS(sid, (L * k) / (pieces + 1));
    const r = net.splitSeg(sid, t); ids = [r.s1, r.s2, ...ids.slice(1)];
  }
  if (autoJoin) ids = joinCrossings(net, ids);
  return { ids, end: nb };
}

/** Proper intersection parameter on ab, half-open [0,1) on both pieces so a crossing exactly at a sample point counts once. */
function hit(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number) {
  const rX = bx - ax, rY = by - ay, sX = dx - cx, sY = dy - cy, den = rX * sY - rY * sX;
  if (Math.abs(den) < 1e-9) return -1;
  const t = ((cx - ax) * sY - (cy - ay) * sX) / den, u = ((cx - ax) * rY - (cy - ay) * rX) / den;
  return t >= 0 && t < 1 && u >= 0 && u < 1 ? t : -1;
}

/** Where segment `id` crosses other segments at a compatible height (within 2 m), away from their ends. */
function crossings(net: Network, id: number, zTol = 2) {
  const s = net.segs.get(id)!, g = net.geo(id), P = g.poly, out: { other: number; tSelf: number; tOther: number; dz: number }[] = [];
  for (const oid of net.segsNear((g.minX + g.maxX) / 2, (g.minY + g.maxY) / 2, Math.max(g.maxX - g.minX, g.maxY - g.minY) / 2 + 10)) {
    if (oid === id) continue;
    const o = net.segs.get(oid)!;
    if (o.a === s.a || o.a === s.b || o.b === s.a || o.b === s.b) continue;
    const og = net.geo(oid); if (og.maxX < g.minX || og.minX > g.maxX || og.maxY < g.minY || og.minY > g.maxY) continue;
    const Q = og.poly;
    for (let i = 0; i < P.xs.length - 1; i++) for (let j = 0; j < Q.xs.length - 1; j++) {
      const u = hit(P.xs[i], P.ys[i], P.xs[i + 1], P.ys[i + 1], Q.xs[j], Q.ys[j], Q.xs[j + 1], Q.ys[j + 1]);
      if (u < 0) continue;
      const sS = P.cum[i] + u * (P.cum[i + 1] - P.cum[i]);
      const x = P.xs[i] + (P.xs[i + 1] - P.xs[i]) * u, y = P.ys[i] + (P.ys[i + 1] - P.ys[i]) * u;
      const dx = Q.xs[j + 1] - Q.xs[j], dy = Q.ys[j + 1] - Q.ys[j], v = ((x - Q.xs[j]) * dx + (y - Q.ys[j]) * dy) / (dx * dx + dy * dy || 1);
      const sO = Q.cum[j] + v * (Q.cum[j + 1] - Q.cum[j]);
      const zS = P.zs[i] + (P.zs[i + 1] - P.zs[i]) * u, zO = Q.zs[j] + (Q.zs[j + 1] - Q.zs[j]) * v;
      const dz = Math.abs(zS - zO);
      if (dz > zTol) { out.push({ other: oid, tSelf: -1, tOther: -1, dz }); continue; }
      if (sS < 6 || sS > P.length - 6 || sO < 6 || sO > Q.length - 6) continue; // too close to an existing junction
      out.push({ other: oid, tSelf: net.tAtS(id, sS), tOther: net.tAtS(oid, sO), dz });
    }
  }
  return out;
}

/** Split new segments and the roads they cross at grade so they meet at junctions. Returns the final new ids. */
export function joinCrossings(net: Network, ids: number[]): number[] {
  const pending = [...ids], out: number[] = [];
  for (let guard = 0; pending.length && guard < 300; guard++) {
    const id = pending.pop()!;
    const hit = crossings(net, id).find((c) => c.tSelf >= 0);
    if (!hit) { out.push(id); continue; }
    const a = net.splitSeg(hit.other, hit.tOther), b = net.splitSeg(id, hit.tSelf);
    const A = net.nodes.get(a.node)!, B = net.nodes.get(b.node)!;
    A.z = (A.z + B.z) / 2;
    net.mergeNodes(a.node, b.node);
    pending.push(b.s1, b.s2);
  }
  return out.filter((id) => net.segs.has(id));
}

/** Design speed → comfortable minimum curve radius (m). */
export const minCurve = (kmh: number) => (kmh * kmh) / (127 * 0.27);

/** Advisory design warnings for segments. Never blocks anything. */
export function advisories(net: Network, ids: number[]): string[] {
  const w = new Set<string>();
  for (const id of ids) {
    const s = net.segs.get(id); if (!s) continue;
    const g = net.geo(id), L = g.poly.length;
    if (L < 1) continue;
    const A = net.nodes.get(s.a)!, B = net.nodes.get(s.b)!;
    const grade = Math.abs(B.z - A.z) / L, maxG = s.type === 'motorway' ? 0.05 : s.type === 'expressway' ? 0.06 : 0.08;
    if (grade > maxG) w.add(`Steep gradient: ${(grade * 100).toFixed(1)}% (guide ${maxG * 100}%)`);
    const r = minRadius(g.pts), need = minCurve(s.speed);
    if (r < need * 0.8) w.add(`Tight curve: ${Math.round(r)} m radius for ${s.speed} km/h (guide ${Math.round(need)} m)`);
    for (const c of crossings(net, id, 0)) {
      const clear = c.dz - (segWidth(s) > 0 ? 0.5 : 0);
      if (c.tSelf < 0 && c.dz < 5) w.add(`Low clearance: ${clear.toFixed(1)} m over/under a crossing road (guide 5 m)`);
      else if (c.tSelf >= 0 && c.dz < 0.01) w.add('Crosses a road at grade without a junction');
    }
    // merge / weave spacing on one-way ramps meeting a high-speed road
    if (s.lanesB === 0) for (const n of [s.a, s.b]) {
      const hw = (net.adj.get(n) ?? []).filter((x) => x !== id && ['motorway', 'expressway'].includes(net.segs.get(x)!.type) && net.segs.get(x)!.lanesF + net.segs.get(x)!.lanesB > s.lanesF);
      if (!hw.length) continue;
      const N = net.nodes.get(n)!;
      for (const h of hw) {
        const o = net.segs.get(h)!, far = o.a === n ? o.b : o.a, len = net.length(h);
        if (len < 200 && (net.adj.get(far)?.length ?? 0) >= 3) w.add(`Short weaving section: ${Math.round(len)} m between ramps (guide 200 m+)`);
      }
      void N;
    }
  }
  return [...w];
}
