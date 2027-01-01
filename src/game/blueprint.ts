// Blueprints: reusable pieces of ordinary road geometry (presets, saved designs) that are
// transformed and merged into the network as plain nodes and segments.
import { nearestOnPoly, sampleBezier, type V2 } from './geom';
import { Network, segDefaults, type SegProps } from './network';
import { LaneGraph } from './lanegraph';
import { segWidth } from './roads';
import type { NodeData } from './types';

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

type Attach = { node: number } | { seg: number; t: number };
export interface PlanPort { k: number; x: number; y: number; attach: Attach | null }
export interface Plan {
  bp: Blueprint;       // placed and fitted, in world coordinates: exactly what gets built
  ports: PlanPort[];
  errors: string[];    // any error: nothing is built
  warnings: string[];
  conflicts: number[]; // existing segments in the way
  added: number[];
}

const smooth = (t: number) => t * t * (3 - 2 * t);
const dot = (a: V2, b: V2) => a.x * b.x + a.y * b.y;
const unit = (v: V2): V2 => { const l = Math.hypot(v.x, v.y) || 1; return { x: v.x / l, y: v.y / l }; };
const halfW = (p: SegProps) => segWidth(segDefaults(p)) / 2;

/** Unit direction from a port into the blueprint, along its segments. */
function inward(bp: Blueprint, k: number): V2 {
  const n = bp.nodes.find((q) => q.k === k)!; let x = 0, y = 0;
  for (const s of bp.segs) { const c = s.a === k ? s.c1 : s.b === k ? s.c2 : null; if (c) { const u = unit({ x: c.x - n.x, y: c.y - n.y }); x += u.x; y += u.y; } }
  return unit({ x, y });
}

function tangent(net: Network, id: number, t: number): V2 {
  const a = net.pointAt(id, Math.max(0, t - 0.005)), b = net.pointAt(id, Math.min(1, t + 0.005));
  return unit({ x: b.x - a.x, y: b.y - a.y });
}

/**
 * Place the blueprint in world space and find the road each port joins: an aligned road through the port
 * at a matching height. Ports are snapped onto that road and turned to its tangent (no kink at the splice),
 * and the whole blueprint is lifted to the roads' height. Read-only on `net`.
 */
function fit(net: Network, bp0: Blueprint, pl: Placement) {
  const t0 = transform(bp0, pl), o = (q: V2) => ({ x: q.x + pl.x, y: q.y + pl.y });
  const bp: Blueprint = { ...t0, nodes: t0.nodes.map((n) => ({ ...n, ...o(n) })), segs: t0.segs.map((s) => ({ ...s, c1: o(s.c1), c2: o(s.c2) })) };
  const errors: string[] = [], ports: PlanPort[] = [];
  const found: { n: BpNode; attach: Attach; p: { x: number; y: number; z: number }; tan: V2 }[] = [];
  for (const n of bp.nodes) if (n.port) {
    const d = inward(bp, n.k), own = bp.segs.find((s) => s.a === n.k || s.b === n.k);
    const tol = Math.max(8, (own ? halfW(own.props) : 5) * 1.2);
    let best: { id: number; t: number; s: number; d: number; tan: V2 } | null = null;
    for (const id of net.segsNear(n.x, n.y, tol).sort((a, b) => a - b)) {
      const r = nearestOnPoly(net.geo(id).poly, n.x, n.y);
      if (r.d > tol || (best && r.d >= best.d)) continue;
      const t = net.tAtS(id, r.s), tan = tangent(net, id, t);
      if (Math.abs(dot(tan, d)) < 0.9) continue; // crossing roads are never joined
      best = { id, t, s: r.s, d: r.d, tan };
    }
    if (!best) { ports.push({ k: n.k, x: n.x, y: n.y, attach: null }); continue; }
    const L = net.geo(best.id).poly.length, sg = net.segs.get(best.id)!;
    const attach: Attach = best.s < 3 ? { node: sg.a } : best.s > L - 3 ? { node: sg.b } : { seg: best.id, t: best.t };
    const p = 'node' in attach ? net.nodes.get(attach.node)! : net.pointAt(best.id, best.t);
    found.push({ n, attach, p, tan: best.tan });
  }
  // lift the whole blueprint to the height of the roads it joins (median, so one odd port can't drag it)
  const dzs = found.map((f) => f.p.z - f.n.z).sort((a, b) => a - b), dz = dzs.length ? dzs[dzs.length >> 1] : 0;
  for (const n of bp.nodes) n.z += dz;
  const used = new Set<string>();
  for (const f of found) {
    const n = f.n, key = 'node' in f.attach ? `n${f.attach.node}` : `s${f.attach.seg}:${f.attach.t.toFixed(3)}`;
    if (Math.abs(f.p.z - n.z) > 2.5) { errors.push(`A port is ${Math.abs(f.p.z - n.z).toFixed(1)} m off the height of the road it meets`); ports.push({ k: n.k, x: n.x, y: n.y, attach: null }); continue; }
    if (used.has(key)) { errors.push('Two ports meet the same point'); ports.push({ k: n.k, x: n.x, y: n.y, attach: null }); continue; }
    used.add(key);
    const dx = f.p.x - n.x, dy = f.p.y - n.y, at = bp.segs.filter((s) => s.a === n.k || s.b === n.k), din = inward(bp, n.k);
    for (const s of at) {
      const c = s.a === n.k ? 'c1' : 'c2', h = s[c];
      if (at.length === 1) { // leave the splice along the road's tangent
        const len = Math.hypot(h.x - n.x, h.y - n.y), d = dot(f.tan, din) >= 0 ? f.tan : { x: -f.tan.x, y: -f.tan.y };
        s[c] = { x: f.p.x + d.x * len, y: f.p.y + d.y * len };
      } else s[c] = { x: h.x + dx, y: h.y + dy };
    }
    n.x = f.p.x; n.y = f.p.y; n.z = f.p.z;
    ports.push({ k: n.k, x: n.x, y: n.y, attach: f.attach });
  }
  return { bp, ports, errors };
}

/** Existing segments that overlap the blueprint's roads at the same level (their ends at a port excepted). */
function overlaps(net: Network, bp: Blueprint, portNodes: number[], cx: number, cy: number): number[] {
  const byK = new Map(bp.nodes.map((n) => [n.k, n]));
  const smp: { x: number; y: number; z: number; w: number }[] = [];
  for (const s of bp.segs) {
    const A = byK.get(s.a)!, B = byK.get(s.b)!, pts = sampleBezier(A, s.c1, s.c2, B, 6), w = halfW(s.props);
    pts.forEach((q, i) => smp.push({ x: q.x, y: q.y, z: A.z + (B.z - A.z) * smooth(i / (pts.length - 1)), w }));
  }
  const out: number[] = [];
  // shortcut: brute-force sample test (~1M distance checks for a big preset), add a grid if it shows in profiles
  for (const id of net.segsNear(cx, cy, bp.radius + 40).sort((a, b) => a - b)) {
    const s = net.segs.get(id)!, w = segWidth(s) / 2;
    const ends = portNodes.filter((n) => n === s.a || n === s.b).map((n) => net.nodes.get(n)!);
    const hit = net.geo(id).pts.some((q) => !ends.some((e) => Math.hypot(q.x - e.x, q.y - e.y) < 2 * w + 10) &&
      smp.some((b) => Math.abs(b.z - q.z) < 4 && Math.hypot(b.x - q.x, b.y - q.y) < b.w + w - 0.5));
    if (hit) out.push(id);
  }
  return out;
}

/** Cut a segment where it crosses the circle and delete the pieces inside. */
function cutInside(net: Network, sid: number, cx: number, cy: number, R: number, note: (n: number) => void) {
  const inC = (t: number) => { const q = net.pointAt(sid, t); return Math.hypot(q.x - cx, q.y - cy) < R; };
  const N = 48, cuts: number[] = [];
  for (let i = 1; i <= N; i++) if (inC((i - 1) / N) !== inC(i / N)) {
    let lo = (i - 1) / N, hi = i / N; const a = inC(lo);
    for (let k = 0; k < 20; k++) { const m = (lo + hi) / 2; if (inC(m) === a) lo = m; else hi = m; }
    cuts.push((lo + hi) / 2);
  }
  const s0 = net.segs.get(sid)!, first = inC(0); note(s0.a); note(s0.b);
  let cur = sid, span = 1, inside = inC(1); // from the far end so smaller t stay valid
  const pieces: { id: number; inside: boolean }[] = [];
  for (const t of cuts.reverse()) { const r = net.splitSeg(cur, t / span); note(r.node); pieces.push({ id: r.s2, inside }); inside = !inside; cur = r.s1; span = t; }
  pieces.push({ id: cur, inside: first });
  for (const p of pieces) if (p.inside) { const s = net.segs.get(p.id)!; note(s.a); note(s.b); net.removeSeg(p.id); }
}

/** Apply a fitted blueprint. Deterministic, so a dry run on a local copy predicts the result and ids exactly. */
function build(net: Network, bp: Blueprint, ports: PlanPort[], replace: boolean, cx: number, cy: number) {
  const portNode = new Map<number, number>(), deg0 = new Map<number, number>();
  const note = (n: number) => { if (!deg0.has(n)) deg0.set(n, net.adj.get(n)?.length ?? 0); };
  // 1. cut the host roads at the ports (largest t first so smaller t stay valid)
  const bySeg = new Map<number, { k: number; t: number }[]>();
  for (const p of ports) if (p.attach) {
    if ('node' in p.attach) portNode.set(p.k, p.attach.node);
    else { const l = bySeg.get(p.attach.seg) ?? []; l.push({ k: p.k, t: p.attach.t }); bySeg.set(p.attach.seg, l); }
  }
  for (const [sid, ps] of [...bySeg].sort((a, b) => a[0] - b[0])) {
    let cur = sid, span = 1;
    for (const p of ps.sort((a, b) => b.t - a.t)) {
      const s = net.segs.get(cur)!; note(s.a); note(s.b);
      const r = net.splitSeg(cur, p.t / span); portNode.set(p.k, r.node); cur = r.s1; span = p.t;
    }
  }
  // 2. remove each host road from its port inwards, through plain continuations inside the footprint
  const ours = new Set(portNode.values()), R = bp.radius;
  const drop = (id: number) => { const s = net.segs.get(id)!; note(s.a); note(s.b); net.removeSeg(id); };
  for (const p of ports) {
    const N = portNode.get(p.k); if (N === undefined) continue;
    const d = inward(bp, p.k);
    for (const id of [...net.adj.get(N)!].sort((a, b) => a - b)) {
      if (!net.segs.has(id) || dot(net.headingFrom(id, N), d) < 0.3) continue;
      let sid = id, at = N;
      for (;;) {
        const s = net.segs.get(sid)!, far = s.a === at ? s.b : s.a;
        drop(sid);
        if (ours.has(far) || net.adj.get(far)!.length !== 1) break;
        const next = net.adj.get(far)![0];
        if (!net.geo(next).pts.every((q) => Math.hypot(q.x - cx, q.y - cy) < R)) break;
        sid = next; at = far;
      }
    }
  }
  // 3. anything else on the footprint is in the way; replaced only when asked
  const conflicts = overlaps(net, bp, [...ours], cx, cy);
  if (replace) for (const id of conflicts) cutInside(net, id, cx, cy, R, note);
  // 4. the blueprint itself
  const map = new Map<number, number>();
  for (const n of bp.nodes) {
    let id = portNode.get(n.k);
    if (id === undefined) id = net.addNode(n.x, n.y, n.z);
    else { net.nodes.get(id)!.z = n.z; net.moveNode(id, n.x, n.y); }
    if (n.control) net.nodes.get(id)!.control = n.control;
    map.set(n.k, id);
  }
  const added = bp.segs.map((s) => net.addSeg(map.get(s.a)!, map.get(s.b)!, s.props, { ...s.c1 }, { ...s.c2 }));
  for (const n of deg0.keys()) net.pruneNode(n);
  const stranded = () => [...deg0].filter(([n, d]) => d >= 2 && net.adj.get(n)?.length === 1).map(([n]) => n);
  // 5. replacing: join each two-way road we cut to the nearest open arm, so it becomes a gateway instead of a dead end
  // shortcut: straight link, no curve fitting to the arm's heading; fine for the short gaps a footprint leaves
  if (replace) {
    const free = ports.filter((p) => !p.attach).map((p) => map.get(p.k)!);
    for (const n of stranded()) {
      const s = net.segs.get(net.adj.get(n)![0])!, N = net.nodes.get(n)!;
      if (!s.lanesF || !s.lanesB) continue;
      let best = -1, bd = R * 1.6;
      for (const f of free) { const F = net.nodes.get(f)!, d = Math.hypot(F.x - N.x, F.y - N.y); if (d < bd && Math.abs(F.z - N.z) < 4) { bd = d; best = f; } }
      if (best >= 0) net.addSeg(n, best, { type: s.type, lanesF: s.lanesF, lanesB: s.lanesB, speed: s.speed, name: s.name });
    }
  }
  const deadEnds = stranded();
  return { added, conflicts, deadEnds, map };
}

/** The segments near a point, plus every segment touching their nodes (so node degrees are exact). */
function localNet(net: Network, cx: number, cy: number, r: number): Network {
  const segs = new Set<number>();
  for (const id of net.segsNear(cx, cy, r)) { const s = net.segs.get(id)!; for (const n of [s.a, s.b]) for (const o of net.adj.get(n)!) segs.add(o); }
  const nodes = new Set<number>(); for (const id of segs) { const s = net.segs.get(id)!; nodes.add(s.a); nodes.add(s.b); }
  return Network.from({ nodes: [...nodes].map((n) => net.nodes.get(n)!), segs: [...segs].sort((a, b) => a - b).map((id) => net.segs.get(id)!), nextId: net.nextId, names: net.names });
}

function reach(g: LaneGraph, starts: number[], goals: Set<number>) {
  const seen = new Set(starts), st = [...starts];
  while (st.length) { const e = st.pop()!; if (goals.has(e)) return true; for (const o of g.edges.get(e)!.outEdges) if (!seen.has(o)) { seen.add(o); st.push(o); } }
  return false;
}

/** Port-to-port movements the blueprint supports on its own (cached per blueprint and handedness). */
const moveCache = new WeakMap<Blueprint, Map<boolean, [number, number][]>>();
function movements(bp0: Blueprint, mirror: boolean): [number, number][] {
  let m = moveCache.get(bp0); if (!m) moveCache.set(bp0, (m = new Map()));
  const hit = m.get(mirror); if (hit) return hit;
  const bp = transform(bp0, { rot: 0, mirror, scale: 1 }), net = new Network(), ids = new Map<number, number>();
  for (const n of bp.nodes) { const id = net.addNode(n.x, n.y, n.z); if (n.control) net.nodes.get(id)!.control = n.control; ids.set(n.k, id); }
  for (const s of bp.segs) net.addSeg(ids.get(s.a)!, ids.get(s.b)!, s.props, s.c1, s.c2);
  const g = LaneGraph.build(net), E = [...g.edges.values()], ports = bp.nodes.filter((n) => n.port).map((n) => n.k), out: [number, number][] = [];
  for (const p of ports) for (const q of ports) if (p !== q && reach(g, E.filter((e) => e.from === ids.get(p)).map((e) => e.id), new Set(E.filter((e) => e.to === ids.get(q)).map((e) => e.id)))) out.push([p, q]);
  m.set(mirror, out);
  return out;
}

/**
 * Dry-run a placement on a local copy of the network and validate it: every port's splice, the roads in
 * the way, road ends it would strand and every movement the blueprint supports. Never changes `net`.
 */
export function planBlueprint(net: Network, bp0: Blueprint, pl: Placement, replace = false): Plan {
  const { bp, ports, errors } = fit(net, bp0, pl), warnings: string[] = [];
  const sub = localNet(net, pl.x, pl.y, bp.radius + 150);
  const r = build(sub, bp, ports, replace, pl.x, pl.y);
  const pl2 = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (r.conflicts.length) (replace ? warnings : errors).push(replace ? `Replaces ${pl2(r.conflicts.length, 'road')}` : `${pl2(r.conflicts.length, 'road')} in the way (Shift+click to replace)`);
  if (r.deadEnds.length) (replace ? warnings : errors).push(`Leaves ${pl2(r.deadEnds.length, 'road end')} disconnected`);
  // lane-level check across the splices: each movement must run from the joined road to the joined road
  const g = LaneGraph.build(sub), E = [...g.edges.values()], added = new Set(r.added);
  const attached = new Set(ports.filter((p) => p.attach).map((p) => p.k));
  const ends = (k: number, into: boolean) => {
    const N = r.map.get(k)!, host = attached.has(k);
    return E.filter((e) => (host ? !added.has(e.seg) : added.has(e.seg)) && (into === host ? e.to === N : e.from === N)).map((e) => e.id);
  };
  const miss = movements(bp0, pl.mirror).filter(([p, q]) => !reach(g, ends(p, true), new Set(ends(q, false)))).length;
  if (miss) errors.push(`${pl2(miss, 'movement')} would not connect`);
  return { bp, ports, errors, warnings, conflicts: r.conflicts, added: r.added };
}

/** Place a blueprint atomically: validated first (see planBlueprint); on any error `net` is left untouched. */
export function placeBlueprint(net: Network, bp0: Blueprint, pl: Placement, replace = false): Plan {
  const plan = planBlueprint(net, bp0, pl, replace);
  if (plan.errors.length) return plan;
  const r = build(net, plan.bp, plan.ports, replace, pl.x, pl.y);
  return { ...plan, added: r.added };
}

/** Point at arc distance `ds` (signed) from (id, t), following the road through plain two-way continuations. */
function along(net: Network, id: number, t: number, ds: number): V2 | null {
  let cur = id, s = net.sAtT(id, t) + ds;
  for (let hop = 0; hop < 60; hop++) {
    const L = net.geo(cur).poly.length;
    if (s >= 0 && s <= L) return net.pointAt(cur, net.tAtS(cur, s));
    const sg = net.segs.get(cur)!, end = s > L ? sg.b : sg.a, over = s > L ? s - L : -s;
    const next = (net.adj.get(end) ?? []).filter((o) => o !== cur);
    if (next.length !== 1) return null; // shortcut: stops at junctions, pick the straightest branch if that matters
    cur = next[0]; s = net.segs.get(cur)!.a === end ? over : net.geo(cur).poly.length - over;
  }
  return null;
}

/**
 * Centre and rotation that put both main-axis ports (at ±half along x) on the road through (id, t):
 * on a curve the new main line is the chord between them. Null if the road ends or branches first.
 */
export function fitChord(net: Network, id: number, t: number, half: number): { x: number; y: number; rot: number } | null {
  const chord = (u: number) => { const A = along(net, id, t, -u), B = along(net, id, t, u); return A && B ? { A, B, l: Math.hypot(B.x - A.x, B.y - A.y) } : null; };
  let lo = half, hi = half * 2, best = chord(lo);
  if (!best) return null;
  for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2, r = chord(m); if (!r) { hi = m; continue; } best = r; if (r.l < 2 * half) lo = m; else hi = m; }
  if (Math.abs(best.l - 2 * half) > 2) return null;
  return { x: (best.A.x + best.B.x) / 2, y: (best.A.y + best.B.y) / 2, rot: Math.atan2(best.B.y - best.A.y, best.B.x - best.A.x) };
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
