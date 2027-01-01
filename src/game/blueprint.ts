// Blueprints: reusable pieces of ordinary road geometry (presets, saved designs) that are
// transformed and merged into the network as plain nodes and segments.
import type { V2 } from './geom';
import type { Network, SegProps } from './network';
import type { NodeData, SegData } from './types';

export interface BpNode { k: number; x: number; y: number; z: number; port?: boolean; control?: NodeData['control'] }
export interface BpSeg { a: number; b: number; c1: V2; c2: V2; props: SegProps }
export interface Blueprint { name: string; nodes: BpNode[]; segs: BpSeg[]; radius: number }
export interface Placement { x: number; y: number; rot: number; mirror: boolean; scale: number }

/** Builder used by presets: nodes, straight/bezier segments and smooth multi-point chains. */
export class BpBuilder {
  nodes: BpNode[] = []; segs: BpSeg[] = [];
  node(x: number, y: number, z = 0, port = false): number {
    const hit = this.nodes.find((n) => Math.hypot(n.x - x, n.y - y) < 0.5 && Math.abs(n.z - z) < 0.5);
    if (hit) { if (port) hit.port = true; return hit.k; }
    const k = this.nodes.length; this.nodes.push({ k, x, y, z, port }); return k;
  }
  seg(a: number, b: number, props: SegProps, c1?: V2, c2?: V2) {
    const A = this.nodes[a], B = this.nodes[b];
    this.segs.push({ a, b, props, c1: c1 ?? { x: A.x + (B.x - A.x) / 3, y: A.y + (B.y - A.y) / 3 }, c2: c2 ?? { x: A.x + ((B.x - A.x) * 2) / 3, y: A.y + ((B.y - A.y) * 2) / 3 } });
  }
  /** Smooth path through points (Catmull-Rom tangents); h0/h1 fix the end headings. Returns node keys. */
  chain(pts: { x: number; y: number; z: number }[], props: SegProps, h0?: V2, h1?: V2, ends?: [number?, number?]): number[] {
    const ks = pts.map((p, i) => (i === 0 && ends?.[0] !== undefined ? ends[0]! : i === pts.length - 1 && ends?.[1] !== undefined ? ends[1]! : this.node(p.x, p.y, p.z)));
    const tan = (i: number): V2 => {
      const n = pts.length;
      let t: V2;
      if (i === 0 && h0) t = h0; else if (i === n - 1 && h1) t = h1;
      else { const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)]; t = { x: b.x - a.x, y: b.y - a.y }; }
      const l = Math.hypot(t.x, t.y) || 1; return { x: t.x / l, y: t.y / l };
    };
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1], d = Math.hypot(b.x - a.x, b.y - a.y) / 3, ta = tan(i), tb = tan(i + 1);
      this.seg(ks[i], ks[i + 1], props, { x: a.x + ta.x * d, y: a.y + ta.y * d }, { x: b.x - tb.x * d, y: b.y - tb.y * d });
    }
    return ks;
  }
  build(name: string): Blueprint {
    let r = 0; for (const n of this.nodes) r = Math.max(r, Math.hypot(n.x, n.y));
    return { name, nodes: this.nodes, segs: this.segs, radius: r };
  }
}

/** Rotate / mirror / scale about the origin. Mirroring swaps travel direction so right-hand traffic stays valid. */
export function transform(bp: Blueprint, p: Omit<Placement, 'x' | 'y'>): Blueprint {
  const c = Math.cos(p.rot), s = Math.sin(p.rot);
  const f = (q: V2): V2 => { const y = p.mirror ? -q.y : q.y; return { x: (q.x * c - y * s) * p.scale, y: (q.x * s + y * c) * p.scale }; };
  const nodes = bp.nodes.map((n) => ({ ...n, ...f(n) }));
  const segs = bp.segs.map((sg) => {
    const out = { ...sg, c1: f(sg.c1), c2: f(sg.c2), props: { ...sg.props } };
    if (p.mirror) {
      // reversing every segment turns the mirrored left-hand layout back into right-hand traffic
      out.a = sg.b; out.b = sg.a; out.c1 = f(sg.c2); out.c2 = f(sg.c1);
    }
    return out;
  });
  return { name: bp.name, nodes, segs, radius: bp.radius * p.scale };
}

const sampleT = (net: Network, sid: number, n = 48) => [...Array(n + 1).keys()].map((i) => { const t = i / n; return { t, p: net.pointAt(sid, t) }; });

/**
 * Merge a blueprint into the network at a placement. Existing roads inside the footprint are removed
 * (cut at the footprint edge), and blueprint ports join the cut ends or nearby nodes.
 * Returns the ids of added and removed segments.
 */
export function placeBlueprint(net: Network, bp0: Blueprint, pl: Placement, clear = true): { added: number[]; removed: SegData[] } {
  const bp = transform(bp0, pl);
  const R = bp.radius * 0.92, cx = pl.x, cy = pl.y;
  const removed: SegData[] = [];
  const edgeNodes: number[] = [];
  if (clear) {
    for (const sid of net.segsNear(cx, cy, R + 50)) {
      const s = net.segs.get(sid); if (!s) continue;
      const smp = sampleT(net, sid);
      const inside = smp.map(({ p }) => Math.hypot(p.x - cx, p.y - cy) < R);
      if (!inside.some(Boolean)) continue;
      // boundary crossings in t
      const cuts: number[] = [];
      for (let i = 1; i < smp.length; i++) if (inside[i] !== inside[i - 1]) {
        let lo = smp[i - 1].t, hi = smp[i].t;
        for (let k = 0; k < 20; k++) { const m = (lo + hi) / 2; const q = net.pointAt(sid, m); if ((Math.hypot(q.x - cx, q.y - cy) < R) === inside[i - 1]) lo = m; else hi = m; }
        cuts.push((lo + hi) / 2);
      }
      removed.push(structuredClone(s));
      // split from the far end first so earlier t values stay valid
      let cur = sid; const pieces: { id: number; inside: boolean }[] = [];
      let startInside = inside[0];
      const ts = [...cuts];
      let offset = 0, scale = 1;
      for (const t of ts) {
        const lt = (t - offset) / scale;
        const r = net.splitSeg(cur, lt);
        pieces.push({ id: r.s1, inside: startInside }); edgeNodes.push(r.node);
        offset = t; scale = 1 - t; cur = r.s2; startInside = !startInside;
      }
      pieces.push({ id: cur, inside: startInside });
      for (const pc of pieces) if (pc.inside) net.removeSeg(pc.id);
    }
    for (const n of [...net.nodes.keys()]) net.pruneNode(n);
  }
  // nodes
  const map = new Map<number, number>(), mine = new Set<number>();
  for (const n of bp.nodes) {
    const x = n.x + cx, y = n.y + cy;
    let id = -1;
    if (n.port) {
      let bd = Math.max(25, bp.radius * 0.2);
      for (const e of edgeNodes) { const q = net.nodes.get(e); if (!q) continue; const d = Math.hypot(q.x - x, q.y - y); if (d < bd) { bd = d; id = e; } }
      if (id < 0) { const nn = net.nearestNode(x, y, 12, (q) => !mine.has(q.id)); if (nn) id = nn.id; }
    }
    if (id < 0) { id = net.addNode(x, y, n.z); mine.add(id); }
    else { net.moveNode(id, x, y); net.nodes.get(id)!.z = n.z; net.touchNode(id); }
    if (n.control) net.nodes.get(id)!.control = n.control;
    map.set(n.k, id);
  }
  const added: number[] = [];
  for (const s of bp.segs) {
    added.push(net.addSeg(map.get(s.a)!, map.get(s.b)!, s.props, { x: s.c1.x + cx, y: s.c1.y + cy }, { x: s.c2.x + cx, y: s.c2.y + cy }));
  }
  return { added, removed };
}

/** Capture the given segments as a blueprint centred on their bounding box; open ends become ports. */
export function captureBlueprint(net: Network, segIds: number[], name: string): Blueprint {
  const ids = segIds.filter((s) => net.segs.has(s));
  const nodeIds = new Set<number>();
  for (const s of ids) { const g = net.segs.get(s)!; nodeIds.add(g.a); nodeIds.add(g.b); }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodeIds) { const q = net.nodes.get(n)!; x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, set = new Set(ids);
  const keys = new Map<number, number>(); const nodes: BpNode[] = [];
  for (const n of nodeIds) {
    const q = net.nodes.get(n)!;
    const port = (net.adj.get(n) ?? []).some((s) => !set.has(s)) || (net.adj.get(n) ?? []).length === 1;
    keys.set(n, nodes.length);
    nodes.push({ k: nodes.length, x: q.x - cx, y: q.y - cy, z: q.z, port, control: q.control === 'auto' ? undefined : q.control });
  }
  const segs: BpSeg[] = ids.map((sid) => {
    const s = net.segs.get(sid)!;
    const { id: _i, a: _a, b: _b, c1: _c1, c2: _c2, ver: _v, ...props } = s;
    return { a: keys.get(s.a)!, b: keys.get(s.b)!, c1: { x: s.c1.x - cx, y: s.c1.y - cy }, c2: { x: s.c2.x - cx, y: s.c2.y - cy }, props: structuredClone(props) };
  });
  let r = 0; for (const n of nodes) r = Math.max(r, Math.hypot(n.x, n.y));
  return { name, nodes, segs, radius: r || 50 };
}

/** Parse and validate an imported blueprint (from a file or the clipboard). Throws on malformed input. */
export function parseBlueprint(text: string): Blueprint {
  const b = JSON.parse(text);
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  if (!b || typeof b.name !== 'string' || !Array.isArray(b.nodes) || !Array.isArray(b.segs)) throw new Error('Not a Viaform blueprint');
  if (b.nodes.length > 5000 || b.segs.length > 5000) throw new Error('Blueprint too large');
  const keys = new Set<number>();
  for (const n of b.nodes) { if (!num(n.k) || !num(n.x) || !num(n.y) || !num(n.z)) throw new Error('Bad node'); keys.add(n.k); }
  const types = ['local', 'collector', 'arterial', 'expressway', 'motorway', 'busway'];
  for (const s of b.segs) {
    if (!keys.has(s.a) || !keys.has(s.b) || !num(s.c1?.x) || !num(s.c1?.y) || !num(s.c2?.x) || !num(s.c2?.y)) throw new Error('Bad segment');
    if (!s.props || !types.includes(s.props.type)) throw new Error('Bad road type');
    for (const k of ['lanesF', 'lanesB']) if (s.props[k] !== undefined && (!num(s.props[k]) || s.props[k] < 0 || s.props[k] > 8)) throw new Error('Bad lane count');
  }
  let r = 0; for (const n of b.nodes) r = Math.max(r, Math.hypot(n.x, n.y));
  return { name: b.name.slice(0, 60), nodes: b.nodes, segs: b.segs, radius: num(b.radius) ? b.radius : r };
}
