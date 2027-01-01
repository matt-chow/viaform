// A* / Dijkstra over directed edges of the lane graph, with reusable typed-array state.
import type { LaneGraph } from '../game/lanegraph';
import type { Network } from '../game/network';

export const VClass = { Car: 0, Bus: 1, Truck: 2 } as const;
export type VClass = 0 | 1 | 2;

class Heap {
  k: number[] = []; p: number[] = [];
  get size() { return this.k.length; }
  clear() { this.k.length = 0; this.p.length = 0; }
  push(key: number, pri: number) {
    const k = this.k, p = this.p; let i = k.length; k.push(key); p.push(pri);
    while (i > 0) { const j = (i - 1) >> 1; if (p[j] <= pri) break; k[i] = k[j]; p[i] = p[j]; i = j; }
    k[i] = key; p[i] = pri;
  }
  pop(): number {
    const k = this.k, p = this.p, top = k[0], lk = k.pop()!, lp = p.pop()!;
    const n = k.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1; if (c >= n) break;
        if (c + 1 < n && p[c + 1] < p[c]) c++;
        if (p[c] >= lp) break;
        k[i] = k[c]; p[i] = p[c]; i = c;
      }
      k[i] = lk; p[i] = lp;
    }
    return top;
  }
}

export interface CostModel {
  speed: Float32Array;     // observed speed per edge (m/s)
  nodeDelay: Float32Array; // observed wait at the end of each edge (s)
  tollWeight: number;      // seconds per $
}

export function allowed(g: LaneGraph, e: number, cls: VClass) {
  const ed = g.edges.get(e)!;
  if (ed.busOnly && cls !== VClass.Bus) return false;
  if (ed.noTrucks && cls === VClass.Truck) return false;
  return true;
}

export class PathFinder {
  g!: LaneGraph; net!: Network; cost!: CostModel;
  private gs = new Float64Array(0); private prev = new Int32Array(0); private stamp = new Uint32Array(0);
  private closed = new Uint32Array(0); private cur = 1;
  private heap = new Heap();
  private nx = new Float64Array(0); private ny = new Float64Array(0);
  maxEdge = 0;
  visits = 0;

  setGraph(g: LaneGraph, net: Network, cost: CostModel) {
    this.g = g; this.net = net; this.cost = cost;
    let m = 0; for (const e of g.edges.keys()) m = Math.max(m, e);
    this.maxEdge = m + 1;
    if (this.gs.length < this.maxEdge) {
      const n = this.maxEdge * 2;
      this.gs = new Float64Array(n); this.prev = new Int32Array(n); this.stamp = new Uint32Array(n); this.closed = new Uint32Array(n);
    }
    this.nx = new Float64Array(this.maxEdge); this.ny = new Float64Array(this.maxEdge);
    for (const ed of g.edges.values()) { const n = net.nodes.get(ed.to)!; this.nx[ed.id] = n.x; this.ny[ed.id] = n.y; }
  }

  edgeCost(e: number, variant: number) {
    const ed = this.g.edges.get(e)!;
    const v = Math.max(1.5, Math.min(ed.speed, this.cost.speed[e] || ed.speed));
    let c = ed.length / v + this.cost.nodeDelay[e] + ed.toll * this.cost.tollWeight;
    if (variant) c *= 1 + 0.3 * ((((e * 2654435761 + variant * 40503) >>> 0) % 1000) / 1000 - 0.5);
    return c;
  }

  /**
   * Shortest path from any start edge to any goal edge. Start/goal costs are offsets
   * (e.g. the part of the edge not travelled). Returns null when unreachable.
   */
  find(starts: [number, number][], goals: Map<number, number>, cls: VClass, variant = 0): { path: number[]; cost: number } | null {
    const cur = ++this.cur, heap = this.heap; heap.clear();
    let tx = 0, ty = 0, gn = 0;
    for (const e of goals.keys()) { tx += this.nx[e]; ty += this.ny[e]; gn++; }
    if (!gn) return null;
    tx /= gn; ty /= gn;
    const h = (e: number) => Math.hypot(this.nx[e] - tx, this.ny[e] - ty) / 34;
    for (const [e, c0] of starts) {
      if (!this.g.edges.has(e) || !allowed(this.g, e, cls)) continue;
      this.gs[e] = c0; this.stamp[e] = cur; this.prev[e] = -1; heap.push(e, c0 + h(e));
    }
    let best = -1, bestCost = Infinity;
    while (heap.size) {
      const e = heap.pop();
      if (this.closed[e] === cur) continue;
      this.closed[e] = cur; this.visits++;
      const ge = this.gs[e];
      if (ge + h(e) * 0.999 >= bestCost) break;
      const gc = goals.get(e);
      if (gc !== undefined && ge + gc < bestCost) { bestCost = ge + gc; best = e; }
      const ed = this.g.edges.get(e)!;
      for (const o of ed.outEdges) {
        if (this.closed[o] === cur || !allowed(this.g, o, cls)) continue;
        const ng = ge + this.edgeCost(o, variant);
        if (this.stamp[o] !== cur || ng < this.gs[o]) { this.gs[o] = ng; this.stamp[o] = cur; this.prev[o] = e; heap.push(o, ng + h(o)); }
      }
    }
    if (best < 0) return null;
    const path: number[] = [];
    for (let e = best; e !== -1; e = this.stamp[e] === cur ? this.prev[e] : -1) { path.push(e); if (path.length > 5000) break; }
    path.reverse();
    return { path, cost: bestCost };
  }

  /** Single-source travel times to every reachable edge (cost of arriving at the edge's end). */
  dijkstra(starts: [number, number][], cls: VClass, out: Float32Array) {
    out.fill(Infinity);
    const cur = ++this.cur, heap = this.heap; heap.clear();
    for (const [e, c0] of starts) {
      if (!this.g.edges.has(e)) continue;
      this.gs[e] = c0; this.stamp[e] = cur; heap.push(e, c0);
    }
    while (heap.size) {
      const e = heap.pop();
      if (this.closed[e] === cur) continue;
      this.closed[e] = cur;
      const ge = this.gs[e]; out[e] = ge;
      for (const o of this.g.edges.get(e)!.outEdges) {
        if (this.closed[o] === cur || !allowed(this.g, o, cls)) continue;
        const ng = ge + this.edgeCost(o, 0);
        if (this.stamp[o] !== cur || ng < this.gs[o]) { this.gs[o] = ng; this.stamp[o] = cur; heap.push(o, ng); }
      }
    }
  }
}
