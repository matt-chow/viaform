import { bez, dist, lerp, makePoly, nearestOnPoly, sampleBezier, type Poly, type V2 } from './geom';
import { LANE_W, ROAD_SPECS, defaultUse, segWidth } from './roads';
import type { NetData, NodeData, RoadType, SegData } from './types';

export interface SegGeo { pts: { x: number; y: number; z: number }[]; poly: Poly; heads: [V2, V2]; minX: number; minY: number; maxX: number; maxY: number }

const smooth = (t: number) => t * t * (3 - 2 * t);
const GRID = 200;

export type SegProps = Partial<Omit<SegData, 'id' | 'a' | 'b' | 'c1' | 'c2' | 'ver'>> & { type: RoadType };

export function segDefaults(p: SegProps): Omit<SegData, 'id' | 'a' | 'b' | 'c1' | 'c2' | 'ver'> {
  const sp = ROAD_SPECS[p.type];
  const lanesF = p.lanesF ?? sp.lanesF, lanesB = p.lanesB ?? sp.lanesB;
  return {
    type: p.type, lanesF, lanesB, speed: p.speed ?? sp.speed, median: p.median ?? sp.median, shoulder: p.shoulder ?? sp.shoulder,
    toll: p.toll ?? 0, useF: p.useF ?? defaultUse(lanesF, p.type), useB: p.useB ?? defaultUse(lanesB, p.type),
    noTrucks: p.noTrucks ?? false, ring: p.ring, name: p.name,
  };
}

export class Network {
  nodes = new Map<number, NodeData>();
  segs = new Map<number, SegData>();
  adj = new Map<number, number[]>();
  names: Record<string, string> = {};
  nextId = 1;
  version = 0;
  private geoCache = new Map<number, SegGeo>();
  private grid = new Map<number, number[]>();
  private gridDirty = true;

  static from(d: NetData): Network {
    const n = new Network();
    n.nextId = d.nextId; n.names = { ...d.names };
    for (const nd of d.nodes) { n.nodes.set(nd.id, structuredClone(nd)); n.adj.set(nd.id, []); }
    for (const s of d.segs) { n.segs.set(s.id, structuredClone(s)); n.adj.get(s.a)!.push(s.id); n.adj.get(s.b)!.push(s.id); }
    return n;
  }

  toData(): NetData {
    return { nodes: [...this.nodes.values()].map((x) => structuredClone(x)), segs: [...this.segs.values()].map((x) => structuredClone(x)), nextId: this.nextId, names: { ...this.names } };
  }

  private changed() { this.version++; this.gridDirty = true; }

  addNode(x: number, y: number, z = 0): number {
    const id = this.nextId++;
    this.nodes.set(id, { id, x, y, z, control: 'auto' });
    this.adj.set(id, []);
    this.changed();
    return id;
  }

  /** Add a segment; controls default to a straight line. */
  addSeg(a: number, b: number, props: SegProps, c1?: V2, c2?: V2): number {
    const A = this.nodes.get(a)!, B = this.nodes.get(b)!;
    const id = this.nextId++;
    const seg: SegData = {
      id, a, b, ...segDefaults(props),
      c1: c1 ?? { x: lerp(A.x, B.x, 1 / 3), y: lerp(A.y, B.y, 1 / 3) },
      c2: c2 ?? { x: lerp(A.x, B.x, 2 / 3), y: lerp(A.y, B.y, 2 / 3) }, ver: 1,
    };
    this.segs.set(id, seg);
    this.adj.get(a)!.push(id); this.adj.get(b)!.push(id);
    this.clearConn(a); this.clearConn(b); this.dropGeoAt(a); this.dropGeoAt(b);
    this.changed();
    return id;
  }

  /** Custom lane connections refer to edges; drop them when a node's topology changes. */
  private clearConn(n: number) { const nd = this.nodes.get(n); if (nd) { delete nd.conn; if (nd.signal?.phases) nd.signal.phases = null; } }

  removeSeg(id: number) {
    const s = this.segs.get(id); if (!s) return;
    this.segs.delete(id); this.geoCache.delete(id);
    for (const n of [s.a, s.b]) { const l = this.adj.get(n); if (l) l.splice(l.indexOf(id), 1); this.clearConn(n); this.dropGeoAt(n); }
    this.changed();
  }

  removeNode(id: number) {
    for (const s of [...(this.adj.get(id) ?? [])]) this.removeSeg(s);
    this.nodes.delete(id); this.adj.delete(id);
    this.changed();
  }

  /** Join node `drop` into `keep` (segments are reattached; drop is deleted). */
  mergeNodes(keep: number, drop: number) {
    if (keep === drop) return;
    const K = this.nodes.get(keep)!, D = this.nodes.get(drop)!;
    for (const sid of [...(this.adj.get(drop) ?? [])]) {
      const sg = this.segs.get(sid)!;
      if (sg.a === drop) { sg.a = keep; sg.c1 = { x: sg.c1.x + K.x - D.x, y: sg.c1.y + K.y - D.y }; }
      if (sg.b === drop) { sg.b = keep; sg.c2 = { x: sg.c2.x + K.x - D.x, y: sg.c2.y + K.y - D.y }; }
      if (sg.a === sg.b) { const l = this.adj.get(keep)!, i = l.indexOf(sid); if (i >= 0) l.splice(i, 1); this.segs.delete(sid); this.geoCache.delete(sid); continue; } // the joined segment collapses
      this.adj.get(keep)!.push(sid); this.touchSeg(sid);
    }
    this.nodes.delete(drop); this.adj.delete(drop); this.clearConn(keep); this.dropGeoAt(keep); this.changed();
  }

  /** Remove nodes with no segments. */
  pruneNode(id: number) { if ((this.adj.get(id)?.length ?? 1) === 0) { this.nodes.delete(id); this.adj.delete(id); this.changed(); } }

  touchSeg(id: number) { const s = this.segs.get(id); if (s) { s.ver++; this.geoCache.delete(id); this.dropGeoAt(s.a); this.dropGeoAt(s.b); this.changed(); } }
  /** A ramp's shape depends on the roads at its ends (rampShift). */
  private dropGeoAt(n: number) { for (const sid of this.adj.get(n) ?? []) this.geoCache.delete(sid); }
  /** Redraw key: the version plus the ends, which move when a neighbouring road changes (rampShift). */
  geoSig(id: number) { const p = this.geo(id).pts, q = p[p.length - 1]; return `${id}:${this.segs.get(id)!.ver}:${Math.round(p[0].x * 10)},${Math.round(p[0].y * 10)},${Math.round(q.x * 10)},${Math.round(q.y * 10)}`; }
  touchNode(id: number) { for (const s of this.adj.get(id) ?? []) this.touchSeg(s); this.changed(); }

  moveNode(id: number, x: number, y: number) {
    const n = this.nodes.get(id)!; const dx = x - n.x, dy = y - n.y;
    n.x = x; n.y = y;
    for (const sid of this.adj.get(id)!) {
      const s = this.segs.get(sid)!;
      const c = s.a === id ? s.c1 : s.c2; c.x += dx; c.y += dy;
      if (s.a === id && s.b === id) { s.c2.x += dx; s.c2.y += dy; }
    }
    this.touchNode(id);
  }

  /** Split a segment at bezier parameter t. Returns the new node and the two new segment ids. */
  splitSeg(id: number, t: number): { node: number; s1: number; s2: number } {
    const s = this.segs.get(id)!;
    const A = this.nodes.get(s.a)!, B = this.nodes.get(s.b)!;
    const p0 = A, p1 = s.c1, p2 = s.c2, p3 = B;
    const L = (a: V2, b: V2) => ({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) });
    const q0 = L(p0, p1), q1 = L(p1, p2), q2 = L(p2, p3), r0 = L(q0, q1), r1 = L(q1, q2), m = L(r0, r1);
    const z = this.zAt(s, t);
    const props = { ...s } as SegProps;
    this.removeSeg(id);
    const node = this.addNode(m.x, m.y, z);
    const s1 = this.addSeg(s.a, node, props, q0, r0);
    const s2 = this.addSeg(node, s.b, props, r1, q2);
    return { node, s1, s2 };
  }

  zAt(s: SegData, t: number) {
    const za = this.nodes.get(s.a)!.z, zb = this.nodes.get(s.b)!.z;
    return lerp(za, zb, smooth(t));
  }

  geo(id: number): SegGeo {
    let g = this.geoCache.get(id);
    if (g) return g;
    const s = this.segs.get(id)!;
    const A = this.nodes.get(s.a)!, B = this.nodes.get(s.b)!;
    const raw = sampleBezier(A, s.c1, s.c2, B, 4);
    const n = raw.length - 1;
    const pts = raw.map((p, i) => ({ x: p.x, y: p.y, z: this.zAt(s, i / n) }));
    // junction headings come from the drawn curve: the ramp shift below bends the first metres towards the centreline
    const dir = (p: V2, q: V2): V2 => { const l = Math.hypot(q.x - p.x, q.y - p.y) || 1; return { x: (q.x - p.x) / l, y: (q.y - p.y) / l }; };
    const heads: [V2, V2] = [dir(pts[0], pts[Math.min(2, n)]), dir(pts[n], pts[Math.max(0, n - 2)])];
    // ramps leave or join the edge of the road, not its centreline: ease each shifted end back onto the drawn curve
    const base = makePoly(pts), L = base.length, T = Math.min(60, L * 0.45);
    for (const [end, nd] of [[0, s.a], [1, s.b]] as const) {
      const D = this.rampShift(id, nd); if (!D) continue;
      pts.forEach((p, i) => { const k = smooth(Math.max(0, 1 - (end ? L - base.cum[i] : base.cum[i]) / T)); p.x += D.x * k; p.y += D.y * k; });
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
    g = { pts, poly: makePoly(pts), heads, minX, minY, maxX, maxY };
    this.geoCache.set(id, g);
    return g;
  }

  /** Bezier parameter t for an arc length (uses uniform-t sampling). */
  tAtS(id: number, sArc: number) {
    const g = this.geo(id), c = g.poly.cum, n = c.length - 1;
    for (let i = 0; i < n; i++) if (c[i + 1] >= sArc) return (i + (sArc - c[i]) / ((c[i + 1] - c[i]) || 1)) / n;
    return 1;
  }
  sAtT(id: number, t: number) {
    const c = this.geo(id).poly.cum, n = c.length - 1, f = t * n, i = Math.min(n - 1, Math.floor(f));
    return c[i] + (c[i + 1] - c[i]) * (f - i);
  }
  pointAt(id: number, t: number) {
    const s = this.segs.get(id)!;
    const p = bez(this.nodes.get(s.a)!, s.c1, s.c2, this.nodes.get(s.b)!, t);
    return { ...p, z: this.zAt(s, t) };
  }

  private rebuildGrid() {
    this.grid.clear();
    for (const id of this.segs.keys()) {
      const g = this.geo(id);
      for (let gx = Math.floor(g.minX / GRID); gx <= Math.floor(g.maxX / GRID); gx++)
        for (let gy = Math.floor(g.minY / GRID); gy <= Math.floor(g.maxY / GRID); gy++) {
          const k = gx * 65536 + gy; let l = this.grid.get(k); if (!l) this.grid.set(k, (l = [])); l.push(id);
        }
    }
    this.gridDirty = false;
  }

  /** Roads whose centreline passes within r of the point (segsNear is only the grid cells around it). */
  segsWithin(x: number, y: number, r: number): number[] {
    return this.segsNear(x, y, r).filter((id) => nearestOnPoly(this.geo(id).poly, x, y).d <= r);
  }
  segsNear(x: number, y: number, r: number): number[] {
    if (this.gridDirty) this.rebuildGrid();
    const out = new Set<number>();
    for (let gx = Math.floor((x - r) / GRID); gx <= Math.floor((x + r) / GRID); gx++)
      for (let gy = Math.floor((y - r) / GRID); gy <= Math.floor((y + r) / GRID); gy++)
        for (const id of this.grid.get(gx * 65536 + gy) ?? []) out.add(id);
    return [...out];
  }

  segsInRect(x0: number, y0: number, x1: number, y1: number): number[] {
    return this.segsNear((x0 + x1) / 2, (y0 + y1) / 2, Math.max(x1 - x0, y1 - y0) / 2 + GRID).filter((id) => {
      const g = this.geo(id); return g.maxX >= x0 && g.minX <= x1 && g.maxY >= y0 && g.minY <= y1;
    });
  }

  nearestSeg(x: number, y: number, maxD: number, filter?: (s: SegData) => boolean) {
    let best: { id: number; s: number; t: number; d: number } | null = null;
    for (const id of this.segsNear(x, y, maxD)) {
      const sd = this.segs.get(id)!;
      if (filter && !filter(sd)) continue;
      const r = nearestOnPoly(this.geo(id).poly, x, y);
      if (r.d <= maxD && (!best || r.d < best.d)) best = { id, s: r.s, t: this.tAtS(id, r.s), d: r.d };
    }
    return best;
  }

  nearestNode(x: number, y: number, maxD: number, filter?: (n: NodeData) => boolean) {
    let best: NodeData | null = null, bd = maxD;
    const cand = new Set<number>();
    for (const sid of this.segsNear(x, y, maxD)) { const s = this.segs.get(sid)!; cand.add(s.a); cand.add(s.b); }
    for (const id of cand) {
      const n = this.nodes.get(id)!; const d = dist(n, { x, y });
      if (d <= bd && (!filter || filter(n))) { bd = d; best = n; }
    }
    // isolated nodes are rare; fall back to a scan when nothing was found nearby
    if (!best) for (const n of this.nodes.values()) { const d = dist(n, { x, y }); if (d <= bd && (!filter || filter(n))) { bd = d; best = n; } }
    return best;
  }

  /** Heading of the drawn curve leaving node n (ignores rampShift, which depends on it). */
  private rawHeading(s: SegData, n: number): V2 {
    const N = this.nodes.get(n)!;
    let q: V2 = s.a === n ? s.c1 : s.c2;
    if (Math.hypot(q.x - N.x, q.y - N.y) < 0.5) q = this.nodes.get(s.a === n ? s.b : s.a)!;
    const l = Math.hypot(q.x - N.x, q.y - N.y) || 1;
    return { x: (q.x - N.x) / l, y: (q.y - N.y) / l };
  }

  /** World offset that moves a one-way ramp's end at node n from the centreline of the wider road it merges
   *  into or leaves to that road's edge, so its lanes line up with the outer lanes; null if it is not a ramp there.
   *  Two-way road: the side of the carriageway the ramp's traffic flows with (right-hand traffic).
   *  One-way road: the side the ramp is drawn on, so left exits stay possible. */
  rampShift(segId: number, n: number): V2 | null {
    const s = this.segs.get(segId)!, ids = this.adj.get(n) ?? [];
    if (ids.length < 3 || (s.lanesF && s.lanesB) || s.a === s.b) return null;
    const m = s.lanesF || s.lanesB, w = segWidth(s), h = this.rawHeading(s, n), N = this.nodes.get(n)!;
    let t: SegData | undefined, u: V2 = h;
    for (const id of ids) {
      const o = this.segs.get(id)!;
      if (id === segId || o.a === o.b || segWidth(o) <= w) continue;
      const ho = this.rawHeading(o, n);
      if (Math.abs(ho.x * h.x + ho.y * h.y) < Math.cos(0.9)) continue; // not a merge/diverge (0.9 = SHALLOW in lanegraph)
      if (!t || segWidth(o) > segWidth(t)) { t = o; u = ho; }
    }
    if (!t) return null;
    let nx: number, ny: number, d: number;
    if (t.lanesF && t.lanesB) {
      const leaves = s.a === n ? s.lanesF > 0 : s.lanesB > 0;
      const sg = Math.sign(u.x * h.x + u.y * h.y) * (leaves ? 1 : -1); // the ramp's carriageway flows along sg * u
      nx = -u.y * sg; ny = u.x * sg;
      const lanes = (sg > 0) === (t.a === n) ? t.lanesF : t.lanesB;
      d = t.median / 2 + (lanes - 0.5) * LANE_W - ((m - 1) * LANE_W) / 2;
    } else {
      const p = bez(this.nodes.get(s.a)!, s.c1, s.c2, this.nodes.get(s.b)!, 0.5);
      const side = -u.y * (p.x - N.x) + u.x * (p.y - N.y);
      if (Math.abs(side) < 1) return null; // straight on: a lane drop, not a ramp
      nx = -u.y * Math.sign(side); ny = u.x * Math.sign(side);
      d = (((t.lanesF || t.lanesB) - m) * LANE_W) / 2;
    }
    return d < 0.5 ? null : { x: nx * d, y: ny * d };
  }

  /** Heading (unit vector) of a segment leaving node n. */
  headingFrom(segId: number, n: number): V2 {
    return this.geo(segId).heads[this.segs.get(segId)!.a === n ? 0 : 1];
  }

  length(segId: number) { return this.geo(segId).poly.length; }
}
