// Microscopic traffic: IDM car-following on ordered lanes, MOBIL-style lane changes,
// gap acceptance at junctions, actuated/coordinated signals and ramp metering.
import { LaneGraph, SHALLOW, type Lane, type NodeInfo } from '../game/lanegraph';
import type { Network } from '../game/network';
import { LANE_W } from '../game/roads';
import { polyAt } from '../game/geom';
import { PathFinder, VClass, allowed, type CostModel } from './pathfind';

export const DT = 0.25;

interface VehParams { a: number; b: number; T: number; s0: number; len: number; vmax: number }
export const PARAMS: VehParams[] = [
  { a: 1.5, b: 2.2, T: 1.3, s0: 2, len: 4.6, vmax: 40 },   // car
  { a: 1.0, b: 1.8, T: 1.6, s0: 2.5, len: 12, vmax: 24 },  // bus
  { a: 0.7, b: 1.6, T: 1.8, s0: 3, len: 14, vmax: 25 },    // truck
];

interface SigState { node: number; phase: number; state: 0 | 1 | 2; t: number }
interface MeterState { next: number }

export interface TrafficHooks {
  arrive(id: number, completed: boolean): void;
  /** Bus reached its next stop: returns dwell seconds and advances the bus's stop pointer. */
  busStop?(id: number): number;
}


export class Traffic {
  g!: LaneGraph; net!: Network; pf = new PathFinder();
  hooks: TrafficHooks;
  cap = 0; n = 0; count = 0;
  alive = new Uint8Array(0); kind = new Uint8Array(0); hov = new Uint8Array(0); color = new Uint8Array(0);
  lane = new Int32Array(0); pi = new Int32Array(0); nextConn = new Int32Array(0); connLane = new Int32Array(0); permit = new Int32Array(0);
  s = new Float32Array(0); v = new Float32Array(0); acc = new Float32Array(0); v0f = new Float32Array(0); lat = new Float32Array(0);
  wait = new Float32Array(0); stuck = new Float32Array(0); destFrac = new Float32Array(0); spawnT = new Float32Array(0);
  freeT = new Float32Array(0); enterT = new Float32Array(0); dwell = new Float32Array(0);
  stopPi = new Int32Array(0); stopFrac = new Float32Array(0); // next bus stop (path index, fraction along edge)
  paths: (number[] | null)[] = [];
  tag = new Int32Array(0); // owner-defined (trip/route index)
  free: number[] = [];
  time = 0; tick = 0;
  // per-edge statistics, indexed by edge id
  edgeSpeed = new Float32Array(0); edgeSpeedAcc = new Float32Array(0); edgeSpeedN = new Uint16Array(0);
  edgeFlow = new Float32Array(0); edgeTruck = new Float32Array(0); edgeBus = new Float32Array(0); nodeDelay = new Float32Array(0);
  edgeFlowRate = new Float32Array(0); edgeTruckRate = new Float32Array(0); edgeDelay = new Float32Array(0);
  approach = new Uint32Array(0); busApproach = new Uint32Array(0);
  sig = new Map<number, SigState>(); meters = new Map<number, MeterState>();
  cost: CostModel = { speed: new Float32Array(0), nodeDelay: new Float32Array(0), tollWeight: 150 };
  // counters
  arrived = 0; gaveUp = 0; rerouted = 0; delaySum = 0; delayN = 0;
  private tmp = { x: 0, y: 0, a: 0, z: 0 };

  constructor(hooks: TrafficHooks) { this.hooks = hooks; this.grow(1024); }

  private grow(n: number) {
    const ext = <T extends Float32Array | Int32Array | Uint8Array | Uint32Array>(a: T, C: new (n: number) => T, fill?: number): T => {
      const b = new C(n); b.set(a); if (fill !== undefined) b.fill(fill, a.length); return b;
    };
    this.alive = ext(this.alive, Uint8Array); this.kind = ext(this.kind, Uint8Array); this.hov = ext(this.hov, Uint8Array); this.color = ext(this.color, Uint8Array);
    this.lane = ext(this.lane, Int32Array); this.pi = ext(this.pi, Int32Array); this.nextConn = ext(this.nextConn, Int32Array); this.connLane = ext(this.connLane, Int32Array, -1); this.permit = ext(this.permit, Int32Array, -1);
    this.s = ext(this.s, Float32Array); this.v = ext(this.v, Float32Array); this.acc = ext(this.acc, Float32Array); this.v0f = ext(this.v0f, Float32Array); this.lat = ext(this.lat, Float32Array);
    this.wait = ext(this.wait, Float32Array); this.stuck = ext(this.stuck, Float32Array); this.destFrac = ext(this.destFrac, Float32Array); this.spawnT = ext(this.spawnT, Float32Array);
    this.freeT = ext(this.freeT, Float32Array); this.enterT = ext(this.enterT, Float32Array); this.dwell = ext(this.dwell, Float32Array);
    this.stopPi = ext(this.stopPi, Int32Array, -1); this.stopFrac = ext(this.stopFrac, Float32Array); this.tag = ext(this.tag, Int32Array, -1);
    for (let i = this.cap; i < n; i++) this.paths.push(null);
    this.cap = n;
  }

  private edgeArrays(m: number) {
    const ext = <T extends Float32Array | Uint16Array | Uint32Array>(a: T, C: new (n: number) => T): T => { const b = new C(m); b.set(a.subarray(0, Math.min(a.length, m))); return b; };
    this.edgeSpeed = ext(this.edgeSpeed, Float32Array); this.edgeSpeedAcc = ext(this.edgeSpeedAcc, Float32Array); this.edgeSpeedN = ext(this.edgeSpeedN, Uint16Array);
    this.edgeFlow = ext(this.edgeFlow, Float32Array); this.edgeTruck = ext(this.edgeTruck, Float32Array); this.edgeBus = ext(this.edgeBus, Float32Array); this.nodeDelay = ext(this.nodeDelay, Float32Array);
    this.edgeFlowRate = ext(this.edgeFlowRate, Float32Array); this.edgeTruckRate = ext(this.edgeTruckRate, Float32Array); this.edgeDelay = ext(this.edgeDelay, Float32Array);
    this.approach = ext(this.approach, Uint32Array); this.busApproach = ext(this.busApproach, Uint32Array);
    for (const ed of this.g.edges.values()) if (!this.edgeSpeed[ed.id]) this.edgeSpeed[ed.id] = ed.speed;
    this.cost.speed = this.edgeSpeed; this.cost.nodeDelay = this.nodeDelay;
  }

  /** Install a (new) network, keeping vehicles whose lanes survive. */
  setNetwork(net: Network) {
    const oldG = this.g, oldNet = this.net;
    const g = LaneGraph.build(net);
    this.g = g; this.net = net;
    this.pf.setGraph(g, net, this.cost);
    this.edgeArrays(this.pf.maxEdge + 2);
    this.pf.cost = this.cost;
    // signals
    const sig = new Map<number, SigState>();
    for (const nd of g.nodes.values()) if (nd.control === 'signal' && nd.phases.length) sig.set(nd.id, this.sig.get(nd.id) ?? { node: nd.id, phase: 0, state: 0, t: 0 });
    for (const st of sig.values()) if (st.phase >= g.nodes.get(st.node)!.phases.length) { st.phase = 0; st.t = 0; }
    this.sig = sig;
    if (!oldG) return;
    // map surviving lanes
    const map = new Int32Array(oldG.lanes.length).fill(-1);
    const sameSeg = (segId: number) => { const a = oldNet.segs.get(segId), b = net.segs.get(segId); return !!a && !!b && a.ver === b.ver && a.lanesF === b.lanesF && a.lanesB === b.lanesB; };
    for (const L of oldG.lanes) if (L.edge >= 0 && sameSeg(L.edge >> 1)) map[L.id] = g.laneOf(L.edge, L.idx);
    const connKey = new Map<string, number>();
    for (const L of g.lanes) if (L.edge < 0) connKey.set(L.from + ':' + L.to, L.id);
    for (const L of oldG.lanes) if (L.edge < 0 && map[L.from] >= 0 && map[L.to] >= 0) map[L.id] = connKey.get(map[L.from] + ':' + map[L.to]) ?? -1;
    for (let id = 0; id < this.n; id++) {
      if (!this.alive[id]) continue;
      const ol = oldG.lanes[this.lane[id]], nl = map[ol.id];
      const path = this.paths[id]!;
      let ok = nl >= 0 && path.every((e) => g.edges.has(e));
      for (let i = this.pi[id]; ok && i < path.length - 1; i++) if (!g.edges.get(path[i])!.outEdges.includes(path[i + 1])) ok = false;
      if (!ok && nl >= 0 && g.lanes[nl].edge >= 0 && this.kind[id] !== VClass.Bus) {
        // reroute from the current edge to the same destination
        const r = this.pf.find([[g.lanes[nl].edge, 0]], new Map([[path[path.length - 1], 0]]), this.kind[id] as VClass);
        if (r) { this.paths[id] = r.path; this.pi[id] = 0; ok = true; }
      }
      if (!ok) { this.remove(id, false); continue; }
      const L = g.lanes[nl];
      this.s[id] = Math.min(L.length, (this.s[id] / (ol.length || 1)) * L.length);
      this.lane[id] = nl; this.connLane[id] = -1; this.permit[id] = -1;
    }
    for (const L of g.lanes) L.vehs.length = 0;
    for (let id = 0; id < this.n; id++) if (this.alive[id]) this.insertSorted(g.lanes[this.lane[id]], id);
  }

  private alloc(): number {
    if (this.free.length) return this.free.pop()!;
    if (this.n >= this.cap) this.grow(this.cap * 2);
    return this.n++;
  }

  private insertSorted(L: Lane, id: number) {
    const vs = L.vehs, s = this.s[id];
    let j = vs.length;
    while (j > 0 && this.s[vs[j - 1]] < s) j--;
    vs.splice(j, 0, id);
  }

  private laneOk(L: Lane, id: number) {
    const u = L.use;
    return u === 'all' || (u === 'bus' && this.kind[id] === VClass.Bus) || (u === 'hov' && (this.hov[id] === 1 || this.kind[id] === VClass.Bus));
  }

  /** Spawn on an edge at a fraction of its length. Returns vehicle id, or -1 if blocked. */
  spawn(kind: VClass, path: number[], startFrac: number, destFrac: number, hov = false, tag = -1, freeT = 0): number {
    const ed = this.g.edges.get(path[0]); if (!ed) return -1;
    const p = PARAMS[kind];
    // outermost permitted lane
    let L: Lane | null = null;
    for (let i = ed.lanes.length - 1; i >= 0; i--) {
      const c = this.g.lanes[ed.lanes[i]];
      if (c.use === 'closed') continue;
      if (c.use === 'all' || (c.use === 'bus' && kind === VClass.Bus) || (c.use === 'hov' && (hov || kind === VClass.Bus))) { L = c; break; }
    }
    if (!L) return -1;
    const s = Math.max(0, Math.min(L.length - 1, startFrac * L.length));
    for (const o of L.vehs) if (this.s[o] > s - p.len - 4 && this.s[o] - PARAMS[this.kind[o]].len < s + 6) return -1;
    const id = this.alloc();
    this.alive[id] = 1; this.kind[id] = kind; this.hov[id] = hov ? 1 : 0; this.color[id] = (id * 7) & 3;
    this.lane[id] = L.id; this.pi[id] = 0; this.s[id] = s; this.v[id] = Math.min(8, L.speed * 0.5); this.acc[id] = 0;
    this.v0f[id] = kind === VClass.Car ? 0.88 + ((id * 2654435761) >>> 0) % 1000 / 1000 * 0.24 : 1;
    this.lat[id] = 0; this.wait[id] = 0; this.stuck[id] = 0; this.destFrac[id] = destFrac; this.spawnT[id] = this.time;
    this.freeT[id] = freeT; this.enterT[id] = this.time; this.dwell[id] = 0; this.connLane[id] = -1; this.permit[id] = -1;
    this.stopPi[id] = -1; this.tag[id] = tag;
    this.paths[id] = path;
    this.insertSorted(L, id);
    this.count++;
    return id;
  }

  remove(id: number, completed: boolean) {
    if (!this.alive[id]) return;
    const L = this.g.lanes[this.lane[id]];
    const k = L?.vehs.indexOf(id) ?? -1; if (k >= 0) L.vehs.splice(k, 1);
    this.alive[id] = 0; this.count--;
    if (completed) this.arrived++;
    if (completed && this.freeT[id] > 0) { this.delaySum += Math.max(0, this.time - this.spawnT[id] - this.freeT[id]); this.delayN++; }
    this.hooks.arrive(id, completed);
    this.paths[id] = null;
    this.free.push(id);
  }

  /** Replan from the current edge on live costs; kept only if the current lane can take the new next turn. */
  private reroute(id: number, L: Lane) {
    const path = this.paths[id]!, pi = this.pi[id];
    if (pi >= path.length - 1) return;
    const r = this.pf.find([[L.edge, 0]], new Map([[path[path.length - 1], 0]]), this.kind[id] as VClass, 1 + (id & 3));
    if (!r || r.path.length < 2) return;
    const old = path.slice(pi);
    this.paths[id] = r.path; this.pi[id] = 0; this.connLane[id] = -1;
    if (this.connFor(id, L) < 0) { this.paths[id] = old; this.connLane[id] = -1; }
    else this.rerouted++;
  }

  private connFor(id: number, L: Lane): number {
    if (this.connLane[id] === L.id) return this.nextConn[id];
    const path = this.paths[id]!, pi = this.pi[id];
    let res = -1, best = -1;
    if (pi < path.length - 1) {
      const ne = path[pi + 1], nn = path[pi + 2];
      const lanes = this.g.lanes, next = nn === undefined ? undefined : this.g.edges.get(ne)!.turnLanes.get(nn);
      // a lane that serves the next movement, then one it may use; of those, the nearest (shortest connector),
      // so a ramp or turn ends up in the adjacent lane rather than sweeping across to the inner one
      for (const c of L.next) {
        const to = lanes[lanes[c].to];
        if (to.edge !== ne) continue;
        const ok = this.laneOk(to, id), score = (ok && (!next || next.includes(to.id)) ? 2 : ok ? 1 : 0) - lanes[c].length * 1e-4;
        if (score > best) { best = score; res = c; }
      }
    }
    this.connLane[id] = L.id; this.nextConn[id] = res;
    return res;
  }

  private idm(id: number, v: number, v0: number, gap: number, vl: number) {
    const p = PARAMS[this.kind[id]];
    const free = 1 - Math.pow(v / Math.max(v0, 0.1), 4);
    if (gap === Infinity) return Math.max(-9, p.a * free);
    const sStar = p.s0 + Math.max(0, v * p.T + (v * (v - vl)) / (2 * Math.sqrt(p.a * p.b)));
    const g = Math.max(gap, 0.1);
    return Math.max(-9, Math.min(p.a, p.a * (free - (sStar / g) * (sStar / g))));
  }

  private v0(id: number, L: Lane) {
    return Math.min(L.speed * this.v0f[id], PARAMS[this.kind[id]].vmax);
  }

  /** Whether the connector's target lane has space for this vehicle behind the ones already queued into it. */
  private hasRoom(id: number, C: Lane): boolean {
    const T = this.g.lanes[C.to];
    if (!T.vehs.length) return true;
    const last = T.vehs[T.vehs.length - 1];
    if (this.v[last] >= 3) return true;
    let free = this.s[last] - PARAMS[this.kind[last]].len;
    // vehicles already inside the junction heading for the same lane, from any approach
    for (const k of this.g.nodes.get(C.node)!.connectors) {
      const K = this.g.lanes[k];
      if (K.to === C.to) for (const o of K.vehs) if (o !== id) free -= PARAMS[this.kind[o]].len + 2;
    }
    return free >= PARAMS[this.kind[id]].len + 2;
  }

  private canEnter(id: number, L: Lane, C: Lane, d: number): boolean {
    if (this.permit[id] === C.id) return true;
    const nd = this.g.nodes.get(C.node)!;
    const v = this.v[id];
    const lanes = this.g.lanes;
    let rtor = false;
    if (nd.control === 'signal') {
      const st = this.sig.get(nd.id);
      if (st) {
        const inPhase = nd.phases[st.phase]?.includes(L.edge);
        if (!(inPhase && st.state === 0)) {
          // cannot stop for the yellow at the ITE 3.05 m/s² the yellow interval is timed for
          if (inPhase && st.state === 1 && (v * v) / 6.1 > d - 1) return true;
          // right turn on red (UVC 11-202; MUTCD 2B.54 signs would prohibit it): after a full stop, yielding to all traffic
          rtor = C.turn > SHALLOW && !(inPhase && st.state === 1) && v < 0.6 && d < 5 && this.wait[id] >= 1;
          if (!rtor) return this.wait[id] > 180;
        }
      }
    } else if (nd.control === 'stop') {
      if (!(v < 0.6 && d < 5 && this.wait[id] >= 1)) return false;
    }
    if (nd.meter && d < 6) {
      const maxRank = Math.max(...nd.inEdges.map((e) => this.g.edges.get(e)?.rank ?? 0));
      if (this.g.edges.get(L.edge)!.rank < maxRank) {
        const m = this.meters.get(nd.id) ?? { next: 0 };
        this.meters.set(nd.id, m);
        if (this.time < m.next) return false;
        const outE = lanes[C.to].edge, ratio = this.edgeSpeed[outE] / (this.g.edges.get(outE)?.speed || 1);
        m.next = this.time + (ratio > 0.75 ? 2 : ratio > 0.5 ? 4 : 7);
        this.permit[id] = C.id;
      }
    }
    // do not block the box: never forced, since entering a full lane only spreads the jam
    if (!this.hasRoom(id, C)) return false;
    const forced = this.wait[id] > 45 && !rtor; // a turn on red never forces its way
    if (!this.yields(id, C, nd, d / Math.max(v, 1), forced, false, false, rtor)) return true;
    // MUTCD 4D.04 permissive left: on a green ball the first turner may pull in to its hold point,
    // unless traffic from another phase is still clearing the box
    return C.hold >= 0 && d < 5 && !C.vehs.length && this.greenFor(nd, L.edge)
      && C.conflicts.every((k) => !lanes[k].vehs.length || this.greenFor(nd, lanes[lanes[k].from].edge));
  }

  private greenFor(nd: NodeInfo, e: number) {
    const st = this.sig.get(nd.id);
    return !!st && st.state === 0 && !!nd.phases[st.phase]?.includes(e);
  }

  /** Vehicle o is stopped (or stopping) at connector K's hold point, not yet cleared to turn. */
  private holding(o: number, K: Lane) { return K.hold >= 0 && this.permit[o] !== K.id && this.s[o] <= K.hold + 0.5; }

  /** Whether a vehicle about to take connector C must give way: occupied conflicts, then arrival claims (skipped with occOnly). */
  private yields(id: number, C: Lane, nd: NodeInfo, myEta: number, forced: boolean, occOnly: boolean, meHeld: boolean, minor = false): boolean {
    const lanes = this.g.lanes, v = this.v[id];
    for (const k of C.conflicts) {
      const K = lanes[k];
      if (K.vehs.length && !forced) {
        // a left-turner waiting at its hold point is short of this path (of two waiting, the lower id goes first)
        const o = K.vehs[0];
        const waiting = this.holding(o, K) && this.greenFor(nd, lanes[K.from].edge) && !(meHeld && o < id);
        // a merging occupant far down the connector no longer blocks
        if (!waiting && (C.to !== K.to || this.s[K.vehs[K.vehs.length - 1]] < K.length * 0.7)) return true;
      }
      if (K.etaStamp + 1 < this.tick || K.etaVeh === id || !this.alive[K.etaVeh] || forced || occOnly) continue;
      const merge = C.to === K.to;
      const gapT = merge ? 1.8 : 2.6;
      if (K.eta > myEta + gapT) continue;
      // green traffic never gives way to a claim from a red approach (a right turn on red yields to it, not the reverse)
      if (nd.control === 'signal' && !this.greenFor(nd, lanes[K.from].edge) && this.greenFor(nd, lanes[C.from].edge)) continue;
      let yieldTo = minor || K.rank > C.rank;
      if (minor) { /* yields to everyone */ }
      else if (nd.control === 'stop') {
        // all-way stop (UVC 11-401): first to stop goes first whatever the road class; at a tie the driver on the left yields
        const wk = this.wait[K.etaVeh], wi = this.wait[id];
        yieldTo = K.eta < 2 && (wk > wi + 0.3 || (Math.abs(wk - wi) <= 0.3 && this.fromRight(C, K, K.etaVeh < id)));
      } else if (K.rank === C.rank) {
        if (merge) {
          // zipper: waiting time earns priority, so a stopped stream is not starved by a moving one
          const sk = this.wait[K.etaVeh] * 0.5 - K.eta, si = this.wait[id] * 0.5 - myEta;
          yieldTo = sk > si || (sk === si && K.etaVeh < id);
        }
        else if (v < 1 && this.v[K.etaVeh] < 1) {
          // both waiting at the line: first come, first served (ties by id)
          const wk = this.wait[K.etaVeh], wi = this.wait[id];
          yieldTo = wk > wi + 0.3 || (Math.abs(wk - wi) <= 0.3 && K.etaVeh < id);
        } else if (this.wait[id] < 6) yieldTo = this.fromRight(C, K, K.etaVeh < id);
      }
      if (yieldTo) return true;
    }
    return false;
  }

  /** Whether K's approach comes from the right of C's; `headOn` decides opposing approaches. */
  private fromRight(C: Lane, K: Lane, headOn: boolean) {
    const a = this.g.lanes[C.from].poly, b = this.g.lanes[K.from].poly;
    const ka = a.xs.length - 1, kb = b.xs.length - 1;
    const hx = a.xs[ka] - a.xs[ka - 1], hy = a.ys[ka] - a.ys[ka - 1];
    const kx = b.xs[kb] - b.xs[kb - 1], ky = b.ys[kb] - b.ys[kb - 1];
    const sin = (hx * ky - hy * kx) / (Math.hypot(hx, hy) * Math.hypot(kx, ky) || 1);
    return Math.abs(sin) < 0.2 ? headOn : sin < 0;
  }

  /** A left-turner at its hold point turns on an oncoming gap; on red it clears the box, giving way only to vehicles already in it. */
  private mayLeaveHold(id: number, C: Lane): boolean {
    const v = this.v[id], dh = C.hold - this.s[id];
    if ((v * v) / 6 > dh) return true; // too close to stop comfortably: committed
    const nd = this.g.nodes.get(C.node)!, st = this.sig.get(nd.id);
    if (!st) return true;
    const e = this.g.lanes[C.from].edge;
    const red = st.state === 2 || !nd.phases[st.phase]?.includes(e);
    // myEta 1.5 + the 2.6 s crossing margin in yields = the HCM 4.1 s critical gap for a left across oncoming traffic
    // never forced: the signal always turns red, when it clears the box
    return !this.yields(id, C, nd, 1.5, false, red, true);
  }

  /** Gap and leader speed ahead of the front vehicle of a lane. */
  private lookahead(id: number, L: Lane): [number, number, number] {
    const lanes = this.g.lanes;
    let d = L.length - this.s[id];
    let v0cap = Infinity;
    let next: Lane | null = null;
    if (L.edge >= 0) {
      const path = this.paths[id]!, pi = this.pi[id];
      if (pi >= path.length - 1) return [Infinity, 0, v0cap];
      const c = this.connFor(id, L);
      if (c < 0) return [d - 1, 0, v0cap];
      const C = lanes[c];
      const v = this.v[id];
      const go = d >= 150 || this.canEnter(id, L, C, d);
      if (d < 150) {
        const ed = this.g.edges.get(L.edge)!;
        if (d < 60) { this.approach[ed.id] = this.tick; if (this.kind[id] === VClass.Bus) this.busApproach[ed.id] = this.tick; }
        const eta = d / Math.max(v, 1);
        // only a vehicle cleared to enter claims the junction: one held at a red, a stop line or a full target lane must not make crossing traffic yield to it
        if (go && (C.etaStamp !== this.tick || eta < C.eta)) { C.eta = eta; C.etaVeh = id; C.etaStamp = this.tick; }
        v0cap = Math.sqrt(C.speed * C.speed + 2 * 1.5 * Math.max(0, d - 2));
      }
      if (!go && d < Math.max(30, (v * v) / 5 + 18)) return [d - 1, 0, v0cap];
      next = C;
    } else {
      if (this.holding(id, L)) {
        if (this.mayLeaveHold(id, L)) this.permit[id] = L.id;
        else return [Math.max(0.05, L.hold - this.s[id]), 0, v0cap];
      }
      next = lanes[L.to];
    }
    for (let hop = 0; next && hop < 3 && d < 250; hop++) {
      if (next.vehs.length) { const l = next.vehs[next.vehs.length - 1]; return [d + this.s[l] - PARAMS[this.kind[l]].len, this.v[l], v0cap]; }
      if (next.blockS >= 0 && this.time < next.blockUntil) return [d + next.blockS - 1, 0, v0cap];
      d += next.length;
      if (next.edge >= 0) break;
      next = lanes[next.to];
    }
    return [Infinity, 0, v0cap];
  }

  private computeAcc(id: number, L: Lane, k: number) {
    const v = this.v[id];
    let v0 = this.v0(id, L);
    let gap = Infinity, vl = 0;
    if (k > 0) {
      const l = L.vehs[k - 1];
      gap = this.s[l] - PARAMS[this.kind[l]].len - this.s[id]; vl = this.v[l];
    } else {
      const r = this.lookahead(id, L);
      gap = r[0]; vl = r[1]; v0 = Math.min(v0, r[2]);
    }
    if (L.blockS >= 0 && this.time < L.blockUntil && L.blockS > this.s[id]) {
      const g2 = L.blockS - this.s[id] - 1; if (g2 < gap) { gap = g2; vl = 0; }
    }
    // bus stop
    if (this.kind[id] === VClass.Bus && this.stopPi[id] === this.pi[id] && L.edge >= 0) {
      const g2 = this.stopFrac[id] * L.length - this.s[id];
      if (g2 > -2 && g2 < gap) { gap = Math.max(0.05, g2); vl = 0; }
    }
    if (this.dwell[id] > 0) return -9;
    return this.idm(id, v, v0, gap, vl);
  }

  private updateSignals(dt: number) {
    for (const st of this.sig.values()) {
      const nd = this.g.nodes.get(st.node)!;
      const np = nd.phases.length;
      if (nd.sync) {
        const cyc = nd.greens.reduce((a, b) => a + b + nd.yellow + nd.allRed, 0);
        let t = (((this.time + nd.offset) % cyc) + cyc) % cyc;
        for (let p = 0; p < np; p++) {
          const len = nd.greens[p] + nd.yellow + nd.allRed;
          if (t < len) { st.phase = p; st.state = t < nd.greens[p] ? 0 : t < nd.greens[p] + nd.yellow ? 1 : 2; break; }
          t -= len;
        }
        continue;
      }
      st.t += dt;
      const demand = (p: number) => nd.phases[p].some((e) => this.approach[e] + 8 >= this.tick);
      if (st.state === 0) {
        const minG = 6, maxG = nd.greens[st.phase] * 1.5;
        let other = false; for (let p = 0; p < np; p++) if (p !== st.phase && demand(p)) other = true;
        const here = demand(st.phase);
        const busHold = nd.busPriority && nd.phases[st.phase].some((e) => this.busApproach[e] + 8 >= this.tick) && st.t < maxG + 12;
        if (st.t > minG && other && !busHold && (!here || st.t > maxG)) { st.state = 1; st.t = 0; }
      } else if (st.state === 1 && st.t > nd.yellow) { st.state = 2; st.t = 0; }
      else if (st.state === 2 && st.t > nd.allRed) {
        let p = (st.phase + 1) % np;
        for (let k = 0; k < np && !demand(p); k++) p = (p + 1) % np;
        // bus priority: jump to a phase serving an approaching bus
        if (nd.busPriority) for (let q = 0; q < np; q++) if (nd.phases[q].some((e) => this.busApproach[e] + 8 >= this.tick)) { p = q; break; }
        st.phase = p; st.state = 0; st.t = 0;
      }
    }
  }

  /** Signal state per approach edge for rendering: [edge, state] pairs (0 green, 1 amber, 2 red). */
  signalStates(): number[] {
    const out: number[] = [];
    for (const st of this.sig.values()) {
      const nd = this.g.nodes.get(st.node)!;
      for (const e of nd.inEdges) out.push(e, nd.phases[st.phase]?.includes(e) ? st.state : 2);
    }
    return out;
  }

  private tryLaneChange(id: number, L: Lane) {
    const s = this.s[id];
    if (L.edge < 0 || this.dwell[id] > 0) return;
    const lanes = this.g.lanes, ed = this.g.edges.get(L.edge)!;
    if (ed.lanes.length < 2) return;
    const path = this.paths[id]!, pi = this.pi[id];
    let target = pi < path.length - 1 ? ed.turnLanes.get(path[pi + 1]) : undefined;
    // a short next edge leaves no room to pick a lane on it: aim now for lanes that feed its exit lanes too
    if (target && pi < path.length - 2) {
      const ne = this.g.edges.get(path[pi + 1])!, t2 = ne.turnLanes.get(path[pi + 2]);
      if (t2 && ne.length < 250) { const ok = target.filter((lid) => lanes[lid].next.some((c) => t2.includes(lanes[c].to))); if (ok.length) target = ok; }
    }
    const inT = (x: Lane) => !target || target.includes(x.id);
    const blocked = L.blockS > s && this.time < L.blockUntil && L.blockS - s < 200;
    const remain = L.length - s;
    let cand = -1, mandatory = false, urgency = 0;
    if (!inT(L) || blocked || !this.laneOk(L, id)) {
      mandatory = true;
      urgency = 1 - Math.min(1, remain / 250);
      let best = -1, bd = 99;
      for (const lid of ed.lanes) { const x = lanes[lid]; if (lid !== L.id && inT(x) && this.laneOk(x, id) && !(x.blockS >= 0 && this.time < x.blockUntil)) { const dd = Math.abs(x.idx - L.idx); if (dd < bd) { bd = dd; best = x.idx; } } }
      if (best < 0) {
        if (!blocked) return;
        best = L.left >= 0 ? L.idx - 1 : L.idx + 1;
      }
      cand = best < L.idx ? L.left : L.right;
    } else {
      if (remain < 40 || s < 5) return;
      // buses head for bus lanes; others look for a faster lane, preferring to keep right
      let bestGain = 0.25;
      for (const c of [L.right, L.left]) {
        if (c < 0) continue;
        const X = lanes[c];
        if (!inT(X) || !this.laneOk(X, id) || (X.blockS >= 0 && this.time < X.blockUntil)) continue;
        let gain = this.accIn(id, X) - this.acc[id] + (c === L.right ? 0.2 : -0.2);
        if (this.kind[id] === VClass.Bus && X.use === 'bus') gain += 1;
        if (gain > bestGain) { bestGain = gain; cand = c; }
      }
    }
    if (cand < 0) return;
    const T = lanes[cand];
    if (!this.laneOk(T, id) && !mandatory) return;
    const ns = (s / (L.length || 1)) * T.length;
    let lead = -1, fol = -1;
    for (const o of T.vehs) { if (this.s[o] >= ns) lead = o; else { fol = o; break; } }
    const len = PARAMS[this.kind[id]].len;
    const gL = lead >= 0 ? this.s[lead] - PARAMS[this.kind[lead]].len - ns : Infinity;
    const gF = fol >= 0 ? ns - len - this.s[fol] : Infinity;
    const desperate = mandatory && this.wait[id] > 15;
    if (gL < (desperate ? 0.5 : 2) || gF < (desperate ? 0.5 : 2)) return;
    if (fol >= 0 && !desperate) {
      const af = this.idm(fol, this.v[fol], this.v0(fol, T), gF, this.v[id]);
      if (af < -(2 + urgency * 2.5)) return;
    }
    if (lead >= 0 && !mandatory && this.idm(id, this.v[id], this.v0(id, T), gL, this.v[lead]) < -1) return;
    L.vehs.splice(L.vehs.indexOf(id), 1);
    this.s[id] = ns; this.lane[id] = cand;
    this.insertSorted(T, id);
    this.lat[id] += T.idx < L.idx ? LANE_W : -LANE_W;
    this.connLane[id] = -1;
  }

  private accIn(id: number, X: Lane) {
    const ns = this.s[id];
    let lead = -1;
    for (const o of X.vehs) { if (this.s[o] >= ns) lead = o; else break; }
    if (lead < 0) return this.idm(id, this.v[id], this.v0(id, X), Infinity, 0);
    return this.idm(id, this.v[id], this.v0(id, X), this.s[lead] - PARAMS[this.kind[lead]].len - ns, this.v[lead]);
  }

  step(dt = DT) {
    this.tick++; this.time += dt;
    this.updateSignals(dt);
    const lanes = this.g.lanes;
    // 1. accelerations
    for (const L of lanes) {
      const vs = L.vehs;
      for (let k = 0; k < vs.length; k++) this.acc[vs[k]] = this.computeAcc(vs[k], L, k);
    }
    // 2. integrate
    for (let id = 0; id < this.n; id++) {
      if (!this.alive[id]) continue;
      if (this.dwell[id] > 0) { this.dwell[id] -= dt; this.v[id] = 0; if (this.dwell[id] <= 0) this.dwell[id] = 0; continue; }
      const v = this.v[id], a = this.acc[id];
      let nv = v + a * dt;
      let ds;
      if (nv < 0) { ds = a < 0 ? (v * v) / (-2 * a) : 0; nv = 0; } else ds = (v + nv) * 0.5 * dt;
      this.v[id] = nv; this.s[id] += ds;
      const lat = this.lat[id];
      if (lat) this.lat[id] = Math.abs(lat) < 1.6 * dt ? 0 : lat - Math.sign(lat) * 1.6 * dt;
      if (nv < 0.8) { this.wait[id] += dt; this.stuck[id] += dt; } else { this.stuck[id] = 0; if (nv > 3) this.wait[id] = 0; }
    }
    // 3. lane transitions, arrivals, bus stops
    for (const L of lanes) {
      const vs = L.vehs;
      if (!vs.length) continue;
      // destination / bus stop handling on edge lanes
      if (L.edge >= 0) {
        for (let k = 0; k < vs.length; k++) {
          const id = vs[k], path = this.paths[id]!;
          if (this.kind[id] === VClass.Bus && this.stopPi[id] === this.pi[id] && this.dwell[id] === 0 && this.v[id] < 0.5 && Math.abs(this.stopFrac[id] * L.length - this.s[id]) < 4) {
            this.dwell[id] = this.hooks.busStop ? this.hooks.busStop(id) : 15;
            continue;
          }
          if (this.pi[id] === path.length - 1 && this.s[id] >= this.destFrac[id] * L.length - 1 && this.stopPi[id] < 0) {
            this.remove(id, true); k--;
          }
        }
      }
      while (vs.length && this.s[vs[0]] >= L.length) {
        const id = vs[0];
        let next: Lane;
        if (L.edge >= 0) {
          const c = this.connFor(id, L);
          if (c < 0) { this.s[id] = L.length; this.v[id] = 0; break; }
          next = lanes[c];
          const e = L.edge;
          this.edgeFlow[e]++;
          if (this.kind[id] === VClass.Truck) this.edgeTruck[e]++;
          if (this.kind[id] === VClass.Bus) this.edgeBus[e]++;
          const tt = this.time - this.enterT[id];
          const ed = this.g.edges.get(e)!;
          if (tt > 0) { const sp = Math.min(ed.speed, ed.length / tt); this.edgeSpeed[e] = this.edgeSpeed[e] * 0.85 + sp * 0.15; }
          this.nodeDelay[e] = this.nodeDelay[e] * 0.9 + Math.min(120, this.wait[id]) * 0.1;
        } else {
          next = lanes[L.to];
          this.pi[id]++;
          this.enterT[id] = this.time;
        }
        vs.shift();
        this.s[id] -= L.length; this.lane[id] = next.id; this.permit[id] = -1;
        if (next.edge >= 0) this.wait[id] = 0;
        this.insertSorted(next, id);
      }
    }
    // 4. lane changes (staggered)
    const par = this.tick & 1;
    for (let id = par; id < this.n; id += 2) {
      if (!this.alive[id]) continue;
      this.tryLaneChange(id, lanes[this.lane[id]]);
    }
    // 5. housekeeping
    if (this.tick % 8 === 0) {
      for (let id = 0; id < this.n; id++) {
        if (!this.alive[id]) continue;
        const L = lanes[this.lane[id]];
        if (L.edge >= 0) { this.edgeSpeedAcc[L.edge] += this.v[id]; this.edgeSpeedN[L.edge]++; }
        if (this.stuck[id] > 240 || this.wait[id] > 600) { this.gaveUp++; this.remove(id, false); continue; }
        // held for a minute (and every two minutes after): look for a way around the jam
        const w = this.wait[id];
        if (w >= 60 && (w - 60) % 120 < 8 * DT && L.edge >= 0 && this.kind[id] !== VClass.Bus) this.reroute(id, L);
      }
      for (const ed of this.g.edges.values()) {
        const e = ed.id, n = this.edgeSpeedN[e];
        const target = n ? Math.min(ed.speed, this.edgeSpeedAcc[e] / n) : ed.speed;
        this.edgeSpeed[e] = this.edgeSpeed[e] * 0.8 + target * 0.2;
        this.edgeSpeedAcc[e] = 0; this.edgeSpeedN[e] = 0;
        if (!n) this.nodeDelay[e] *= 0.95;
        this.edgeDelay[e] = this.edgeDelay[e] * 0.95 + n * Math.max(0, 1 - this.edgeSpeed[e] / ed.speed) * 0.05;
      }
    }
  }

  /** Called once per game hour: convert counters to hourly rates. */
  rollHour() {
    for (let e = 0; e < this.edgeFlow.length; e++) {
      this.edgeFlowRate[e] = this.edgeFlowRate[e] * 0.5 + this.edgeFlow[e] * 0.5;
      this.edgeTruckRate[e] = this.edgeTruckRate[e] * 0.5 + this.edgeTruck[e] * 0.5;
      this.edgeFlow[e] = 0; this.edgeTruck[e] = 0; this.edgeBus[e] = 0;
    }
  }

  /** Pack vehicle positions: x, y, heading, z, info (kind | colour<<2 | braking<<4); info -1 = empty slot. */
  frame(out?: Float32Array): Float32Array {
    const buf = out && out.length >= this.n * 5 ? out : new Float32Array(Math.max(16, this.n) * 5);
    const lanes = this.g.lanes, t = this.tmp;
    for (let o = this.n * 5 + 4; o < buf.length; o += 5) buf[o] = -1; // padding slots are empty
    for (let id = 0; id < this.n; id++) {
      const o = id * 5;
      if (!this.alive[id]) { buf[o + 4] = -1; continue; }
      const L = lanes[this.lane[id]];
      polyAt(L.poly, this.s[id] - PARAMS[this.kind[id]].len * 0.5, t);
      const lat = this.lat[id];
      buf[o] = t.x - Math.sin(t.a) * lat; buf[o + 1] = t.y + Math.cos(t.a) * lat;
      buf[o + 2] = t.a; buf[o + 3] = t.z;
      buf[o + 4] = this.kind[id] | (this.color[id] << 2) | (this.acc[id] < -1.5 ? 16 : 0);
    }
    return buf;
  }

  /** Route between two points on edges. */
  route(fromEdges: [number, number][], toEdges: Map<number, number>, cls: VClass, variant = 0) {
    return this.pf.find(fromEdges, toEdges, cls, variant);
  }

  allowedEdge(e: number, cls: VClass) { return this.g.edges.has(e) && allowed(this.g, e, cls); }
  nodeInfo(id: number): NodeInfo | undefined { return this.g.nodes.get(id); }
}
