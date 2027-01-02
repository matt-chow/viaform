// Directed lane graph: edge lanes + junction connector lanes, conflicts and junction control.
import { bez, crossAt, makePoly, minRadius, offsetPts, polysCross, turnAngle, type Poly, type V2 } from './geom';
import type { Network } from './network';
import { LANE_W, ROAD_SPECS, laneOffset, ms, segWidth } from './roads';
import { edgeId, type LaneUse, type SegData } from './types';

export interface Lane {
  id: number;
  edge: number; idx: number; // edge = -1 for connectors
  node: number;              // connector's node (or -1)
  poly: Poly; length: number; speed: number; use: LaneUse;
  from: number; to: number;  // connector endpoints (lane ids)
  conflicts: number[]; rank: number; turn: number;
  hold: number;              // permissive left turn: where it waits short of the oncoming lanes (-1 none)
  next: number[];           // edge lane → connector ids
  left: number; right: number;
  // dynamic state (owned by the simulation)
  vehs: number[]; eta: number; etaStamp: number; etaVeh: number; blockS: number; blockUntil: number;
}

export interface EdgeInfo {
  id: number; seg: number; dir: 0 | 1; from: number; to: number;
  lanes: number[]; length: number; speed: number; rank: number; toll: number;
  busOnly: boolean; noTrucks: boolean; type: string;
  outEdges: number[]; turnLanes: Map<number, number[]>;
}

export type ResolvedControl = 'priority' | 'stop' | 'signal';
export interface NodeInfo {
  id: number; control: ResolvedControl; inEdges: number[]; outEdges: number[]; connectors: number[];
  phases: number[][]; greens: number[]; yellow: number; allRed: number; meter: boolean; offset: number; sync: boolean; busPriority: boolean;
}

export const SHALLOW = 0.9; // rad (~50°): movements below this are merges/diverges, not crossings

function segRank(s: SegData) { return ROAD_SPECS[s.type].rank * 10 + Math.min(4, s.lanesF + s.lanesB > 0 ? Math.max(s.lanesF, s.lanesB) : 0) + (s.ring ? 100 : 0); }

/** Map in-lanes to a run of out-lanes. */
function mapLanes(inLanes: number[], p: number, align: 'left' | 'right', base = 0): [number, number][] {
  const m = inLanes.length, out: [number, number][] = [];
  if (!m || !p) return out;
  for (let k = 0; k < m; k++) {
    if (align === 'left') {
      out.push([inLanes[k], base + Math.min(k, p - 1)]);
      if (k === m - 1) for (let j = m; j < p; j++) out.push([inLanes[k], base + j]);
    } else {
      out.push([inLanes[k], base + Math.max(0, p - m + k)]);
      if (k === 0) for (let j = 0; j < p - m; j++) out.push([inLanes[k], base + j]);
    }
  }
  return out;
}

interface Arm { seg: SegData; inEdge: number; outEdge: number; nIn: number; nOut: number; hIn: V2; hOut: V2; useIn: LaneUse[]; useOut: LaneUse[]; ramp: V2 | null }

function arms(net: Network, nodeId: number): Arm[] {
  return (net.adj.get(nodeId) ?? []).map((sid) => {
    const s = net.segs.get(sid)!;
    const atB = s.b === nodeId && s.a !== nodeId;
    const h = net.headingFrom(sid, nodeId);
    // in-edge travels towards the node; out-edge away from it
    return {
      seg: s, inEdge: edgeId(sid, atB ? 0 : 1), outEdge: edgeId(sid, atB ? 1 : 0),
      nIn: atB ? s.lanesF : s.lanesB, nOut: atB ? s.lanesB : s.lanesF,
      hIn: { x: -h.x, y: -h.y }, hOut: h, useIn: atB ? s.useF : s.useB, useOut: atB ? s.useB : s.useF,
      ramp: net.rampShift(sid, nodeId),
    };
  });
}

/** Automatic lane connections for a node: [inEdge, inLane, outEdge, outLane]. */
export function autoConnections(net: Network, nodeId: number): [number, number, number, number][] {
  const A = arms(net, nodeId), res: [number, number, number, number][] = [];
  const open = (u: LaneUse[], i: number) => u[i] !== 'closed';
  // movement table
  type Mv = { i: Arm; o: Arm; ang: number };
  const mvs: Mv[] = [];
  for (const i of A) for (const o of A) {
    if (!i.nIn || !o.nOut) continue;
    if (i === o && A.length > 1) continue; // no U-turns except at dead ends
    const ang = i === o ? -Math.PI : turnAngle(i.hIn, o.hOut);
    // hairpins (e.g. onto a ramp of the other carriageway); a ramp at the road's edge never serves the far carriageway
    if (i !== o && Math.abs(ang) > (i.ramp || o.ramp ? Math.PI - SHALLOW : 2.6)) continue;
    if (i.ramp && o.ramp && i.ramp.x * o.ramp.x + i.ramp.y * o.ramp.y < 0) continue; // ramp to ramp across the road
    mvs.push({ i, o, ang });
  }
  // in-lane ranges per movement (out-edges sorted left→right)
  const inRange = new Map<Mv, number[]>();
  for (const i of A) {
    const outs = mvs.filter((m) => m.i === i).sort((a, b) => a.ang - b.ang);
    if (!outs.length) continue;
    const lanes = [...Array(i.nIn).keys()].filter((k) => open(i.useIn, k));
    const m = lanes.length; if (!m) continue;
    const P = outs.reduce((t, mv) => t + mv.o.nOut, 0);
    let C = 0;
    for (const mv of outs) {
      let a = Math.floor((C * m) / P), b = Math.max(a, Math.ceil(((C + mv.o.nOut) * m) / P) - 1);
      a = Math.min(a, m - 1); b = Math.min(b, m - 1);
      if (outs.length > 1 && m > 1 && Math.abs(mv.ang) > SHALLOW) {
        // crossing junction: turns use edge lanes only, straight uses all lanes in its range
        if (mv.ang < 0) b = a; else a = b;
      }
      inRange.set(mv, lanes.slice(a, b + 1));
      C += mv.o.nOut;
    }
  }
  // out-lane allocation; merges share the out lanes between feeders
  for (const o of A) {
    const feeders = mvs.filter((m) => m.o === o && inRange.has(m));
    if (!feeders.length) continue;
    const outLanes = [...Array(o.nOut).keys()].filter((k) => open(o.useOut, k));
    if (!outLanes.length) continue;
    const merge = feeders.length > 1 && feeders.every((f) => Math.abs(f.ang) < SHALLOW);
    if (merge) {
      // left feeder gets inner lanes: with y down a positive angle is a right turn, so the feeder from the left has the smallest
      feeders.sort((a, b) => a.ang - b.ang);
      const P = feeders.reduce((t, f) => t + inRange.get(f)!.length, 0), p = outLanes.length;
      let C = 0;
      for (const f of feeders) {
        const n = inRange.get(f)!.length;
        let a = Math.floor((C * p) / P), b = Math.max(a, Math.ceil(((C + n) * p) / P) - 1);
        a = Math.min(a, p - 1); b = Math.min(b, p - 1);
        for (const [il, ol] of mapLanes(inRange.get(f)!, b - a + 1, 'left')) res.push([f.i.inEdge, il, o.outEdge, outLanes[a + ol]]);
        C += n;
      }
    } else {
      for (const f of feeders) {
        const align = f.ang > SHALLOW ? 'right' : 'left';
        for (const [il, ol] of mapLanes(inRange.get(f)!, outLanes.length, align)) res.push([f.i.inEdge, il, o.outEdge, outLanes[ol]]);
      }
    }
  }
  return res;
}

export function nodeConnections(net: Network, nodeId: number) {
  const nd = net.nodes.get(nodeId)!;
  if (nd.conn) {
    const valid = nd.conn.filter(([ie, il, oe, ol]) => {
      const si = net.segs.get(ie >> 1), so = net.segs.get(oe >> 1);
      if (!si || !so) return false;
      const ni = (ie & 1) ? si.lanesB : si.lanesF, no = (oe & 1) ? so.lanesB : so.lanesF;
      const endI = (ie & 1) ? si.a : si.b, startO = (oe & 1) ? so.b : so.a;
      return il < ni && ol < no && endI === nodeId && startO === nodeId;
    });
    if (valid.length) return valid;
  }
  return autoConnections(net, nodeId);
}

/** How far lanes stop short of a node centre to leave room for the junction. */
export function trimAt(net: Network, nodeId: number, segId: number): number {
  const ids = net.adj.get(nodeId) ?? [];
  const s = net.segs.get(segId)!, L = net.length(segId);
  if (ids.length <= 1) return 0;
  if (ids.length === 2) {
    const o = net.segs.get(ids[0] === segId ? ids[1] : ids[0])!;
    const h1 = net.headingFrom(segId, nodeId), h2 = net.headingFrom(o.id, nodeId);
    const straight = h1.x * h2.x + h1.y * h2.y < -0.97;
    const sameShape = o.lanesF + o.lanesB === s.lanesF + s.lanesB && o.median === s.median && Math.abs(o.lanesF - o.lanesB) === Math.abs(s.lanesF - s.lanesB);
    return Math.min(L * 0.3, straight && sameShape ? 0 : 12);
  }
  // shallow merge/diverge: short taper; crossing: clear the widest road
  const hs = ids.map((id) => net.headingFrom(id, nodeId)), ramp = ids.map((id) => !!net.rampShift(id, nodeId));
  let crossing = false;
  for (let i = 0; i < hs.length; i++) for (let j = i + 1; j < hs.length; j++) {
    if (ramp[i] || ramp[j]) continue; // a ramp meets the road at its edge: a taper, not a crossing
    const c = Math.abs(hs[i].x * hs[j].y - hs[i].y * hs[j].x);
    if (c > 0.5) crossing = true;
  }
  if (!crossing) return Math.min(L * 0.3, 6);
  const w = Math.max(...ids.map((id) => segWidth(net.segs.get(id)!)));
  return Math.min(L * 0.4, w / 2 + 3);
}

function slice(pts: { x: number; y: number; z: number }[], cum: Float64Array, s0: number, s1: number) {
  const out: { x: number; y: number; z: number }[] = [];
  const at = (s: number) => {
    let i = 0; while (i < cum.length - 2 && cum[i + 1] < s) i++;
    const t = Math.max(0, Math.min(1, (s - cum[i]) / ((cum[i + 1] - cum[i]) || 1)));
    const a = pts[i], b = pts[i + 1];
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
  };
  out.push(at(s0));
  for (let i = 0; i < pts.length; i++) if (cum[i] > s0 + 0.5 && cum[i] < s1 - 0.5) out.push(pts[i]);
  out.push(at(s1));
  return out;
}

export class LaneGraph {
  lanes: Lane[] = [];
  edges = new Map<number, EdgeInfo>();
  nodes = new Map<number, NodeInfo>();
  /** (edge, laneIdx) → lane id */
  laneOf(edge: number, idx: number) { return this.edges.get(edge)?.lanes[idx] ?? -1; }

  private newLane(p: Partial<Lane> & { poly: Poly }): Lane {
    const l: Lane = {
      id: this.lanes.length, edge: -1, idx: 0, node: -1, length: p.poly.length, speed: 13, use: 'all',
      from: -1, to: -1, conflicts: [], rank: 0, turn: 0, hold: -1, next: [], left: -1, right: -1,
      vehs: [], eta: Infinity, etaStamp: -1, etaVeh: -1, blockS: -1, blockUntil: 0, ...p,
    };
    this.lanes.push(l);
    return l;
  }

  static build(net: Network): LaneGraph {
    const g = new LaneGraph();
    // edge lanes
    for (const s of net.segs.values()) {
      const geo = net.geo(s.id), L = geo.poly.length;
      let ta = trimAt(net, s.a, s.id), tb = trimAt(net, s.b, s.id);
      if (ta + tb > L - 1) { const k = (L - 1) / (ta + tb); ta *= k; tb *= k; }
      const centre = slice(geo.pts, geo.poly.cum, ta, L - tb);
      const vCurve = Math.sqrt(3.5 * Math.max(15, minRadius(centre)));
      const vmax = Math.max(8, Math.min(ms(s.speed), vCurve));
      for (const dir of [0, 1] as const) {
        const n = dir === 0 ? s.lanesF : s.lanesB;
        if (!n) continue;
        const e = edgeId(s.id, dir);
        const base = dir === 0 ? centre : [...centre].reverse();
        const info: EdgeInfo = {
          id: e, seg: s.id, dir, from: dir === 0 ? s.a : s.b, to: dir === 0 ? s.b : s.a, lanes: [],
          length: 0, speed: vmax, rank: segRank(s), toll: s.toll, type: s.type,
          busOnly: (dir === 0 ? s.useF : s.useB).every((u) => u === 'bus' || u === 'closed'), noTrucks: s.noTrucks,
          outEdges: [], turnLanes: new Map(),
        };
        for (let i = 0; i < n; i++) {
          const poly = makePoly(offsetPts(base, laneOffset(s, dir, i)));
          const lane = g.newLane({ poly, edge: e, idx: i, speed: vmax, use: (dir === 0 ? s.useF : s.useB)[i] ?? 'all' });
          info.lanes.push(lane.id);
        }
        info.length = g.lanes[info.lanes[0]].length;
        info.lanes.forEach((id, i) => { g.lanes[id].left = info.lanes[i - 1] ?? -1; g.lanes[id].right = info.lanes[i + 1] ?? -1; });
        g.edges.set(e, info);
      }
    }
    // connectors + node control
    for (const nd of net.nodes.values()) {
      const conns = nodeConnections(net, nd.id);
      const inEdges = new Set<number>(), outEdges = new Set<number>();
      for (const sid of net.adj.get(nd.id) ?? []) {
        const s = net.segs.get(sid)!;
        if (s.b === nd.id && s.lanesF) inEdges.add(edgeId(sid, 0));
        if (s.a === nd.id && s.lanesB) inEdges.add(edgeId(sid, 1));
        if (s.a === nd.id && s.lanesF) outEdges.add(edgeId(sid, 0));
        if (s.b === nd.id && s.lanesB) outEdges.add(edgeId(sid, 1));
      }
      const ids: number[] = [];
      // the two highest-ranked roughly opposite approaches form the major road
      const ins = [...inEdges].filter((e) => g.edges.has(e)).sort((a, b) => g.edges.get(b)!.rank - g.edges.get(a)!.rank);
      const major = new Set<number>();
      if (ins.length) major.add(ins[0]);
      const hOf = (e: number) => { const l = g.lanes[g.edges.get(e)!.lanes[0]]; const k = l.poly.xs.length - 1; return { x: l.poly.xs[k] - l.poly.xs[k - 1], y: l.poly.ys[k] - l.poly.ys[k - 1] }; };
      // the straight continuation of the top approach stays major even if it is a lower class
      let opp = -1, oa = Math.PI - 0.6;
      for (const e of ins.slice(1)) { const a = Math.abs(turnAngle(hOf(ins[0]), hOf(e))); if (a > oa) { oa = a; opp = e; } }
      if (opp >= 0) major.add(opp);
      let crossing = false;
      for (const [ie, il, oe, ol] of conns) {
        const ei = g.edges.get(ie), eo = g.edges.get(oe);
        if (!ei || !eo) continue;
        const a = g.lanes[ei.lanes[il]], b = g.lanes[eo.lanes[ol]];
        if (!a || !b) continue;
        const ka = a.poly.xs.length - 1;
        const p0 = { x: a.poly.xs[ka], y: a.poly.ys[ka] }, p3 = { x: b.poly.xs[0], y: b.poly.ys[0] };
        const h0 = { x: a.poly.xs[ka] - a.poly.xs[ka - 1], y: a.poly.ys[ka] - a.poly.ys[ka - 1] };
        const h1 = { x: b.poly.xs[1] - b.poly.xs[0], y: b.poly.ys[1] - b.poly.ys[0] };
        const l0 = Math.hypot(h0.x, h0.y) || 1, l1 = Math.hypot(h1.x, h1.y) || 1;
        const d = Math.hypot(p3.x - p0.x, p3.y - p0.y), k = d * 0.45;
        const c1 = { x: p0.x + (h0.x / l0) * k, y: p0.y + (h0.y / l0) * k }, c2 = { x: p3.x - (h1.x / l1) * k, y: p3.y - (h1.y / l1) * k };
        const n = Math.max(2, Math.min(12, Math.ceil(d / 3)));
        const za = a.poly.zs[ka], zb = b.poly.zs[0];
        const pts = []; for (let i = 0; i <= n; i++) { const p = bez(p0, c1, c2, p3, i / n); pts.push({ x: p.x, y: p.y, z: za + (zb - za) * (i / n) }); }
        const turn = ie === (oe ^ 1) ? -Math.PI : turnAngle(h0, h1);
        if (Math.abs(turn) > SHALLOW) crossing = true;
        const poly = makePoly(pts);
        // a straight-through joint (often zero length) has no curve to slow for
        const vCurve = Math.abs(turn) < 0.02 ? Infinity : Math.sqrt(3 * poly.length / Math.abs(turn));
        const speed = Math.max(4, Math.min(ei.speed, eo.speed, vCurve));
        const rank = ei.rank + (major.has(ie) ? 5 : 0) - (turn < -SHALLOW ? 2 : 0);
        const c = g.newLane({ poly, node: nd.id, from: a.id, to: b.id, speed, rank, turn, use: b.use });
        a.next.push(c.id); ids.push(c.id);
        if (!ei.turnLanes.has(oe)) { ei.turnLanes.set(oe, []); ei.outEdges.push(oe); }
        if (!ei.turnLanes.get(oe)!.includes(a.id)) ei.turnLanes.get(oe)!.push(a.id);
      }
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const A = g.lanes[ids[i]], B = g.lanes[ids[j]];
        if (A.from === B.from) continue;
        if (A.to === B.to || polysCross(A.poly, B.poly)) { A.conflicts.push(B.id); B.conflicts.push(A.id); }
      }
      // control
      const ranks = ins.map((e) => Math.floor(g.edges.get(e)!.rank / 10));
      const ring = (net.adj.get(nd.id) ?? []).some((s) => net.segs.get(s)!.ring);
      let control: ResolvedControl = 'priority';
      if (nd.control === 'stop') control = 'stop';
      else if (nd.control === 'signal') control = 'signal';
      else if (nd.control === 'auto' && crossing && !ring && ins.length >= 3 && ranks.filter((r) => r >= 3).length >= 2 && ranks.every((r) => r <= 4)) control = 'signal';
      const phases: number[][] = [], greens: number[] = [];
      if (control === 'signal') {
        const manual = nd.signal?.phases?.filter((p) => p.edges.some((e) => inEdges.has(e)));
        if (manual && manual.length) for (const p of manual) { phases.push(p.edges.filter((e) => inEdges.has(e))); greens.push(p.green); }
        else {
          const left = new Set(ins);
          for (const e of ins) {
            if (!left.has(e)) continue;
            left.delete(e);
            const ph = [e];
            // pair with the opposite approach unless their straight movements cross (e.g. a DDI crossover)
            const straightCross = (f: number) => ids.some((i) => { const A = g.lanes[i]; return g.lanes[A.from].edge === e && Math.abs(A.turn) < SHALLOW && A.conflicts.some((j) => g.lanes[g.lanes[j].from].edge === f && Math.abs(g.lanes[j].turn) < SHALLOW); });
            for (const f of left) if (Math.abs(turnAngle(hOf(e), hOf(f))) > Math.PI - 0.6 && !straightCross(f)) { ph.push(f); left.delete(f); break; }
            phases.push(ph); greens.push(20);
          }
        }
        // MUTCD 4D.04 permissive left (green ball, yield to oncoming): the turner may pull forward to just short of
        // the first oncoming path it crosses. Protected lefts (no oncoming movement in the same phase) get no hold.
        for (const i of ids) {
          const C = g.lanes[i];
          if (C.turn >= -SHALLOW) continue;
          const fe = g.lanes[C.from].edge, ph = phases.find((p) => p.includes(fe));
          if (!ph) continue;
          let first = Infinity;
          for (const k of C.conflicts) {
            const K = g.lanes[k], ke = g.lanes[K.from].edge;
            if (K.to === C.to || ke === fe || !ph.includes(ke)) continue;
            const at = crossAt(C.poly, K.poly);
            if (at >= 0) first = Math.min(first, at);
          }
          const hold = first - LANE_W / 2 - 1;
          if (first < Infinity && hold >= 3) C.hold = hold;
        }
      }
      // MUTCD 4F.17 change and clearance intervals, by the ITE formulas: yellow = 1 s reaction + v / (2 x 3.05 m/s²),
      // 3 to 6 s; red clearance = (crossing width + 6 m car) / v, at most 6 s
      const vApp = Math.max(8, ...ins.map((e) => g.edges.get(e)!.speed));
      const width = Math.max(0, ...ids.map((i) => g.lanes[i]).filter((C) => Math.abs(C.turn) < SHALLOW).map((C) => C.length));
      const yellow = Math.min(6, Math.max(3, 1 + vApp / 6.1)), allRed = Math.min(6, Math.max(1, (width + 6) / vApp));
      g.nodes.set(nd.id, {
        id: nd.id, control, inEdges: [...inEdges], outEdges: [...outEdges], connectors: ids, phases, greens, yellow, allRed,
        meter: !!nd.meter, offset: nd.signal?.offset ?? 0, sync: !!nd.signal?.sync, busPriority: !!nd.signal?.busPriority,
      });
    }
    return g;
  }
}
