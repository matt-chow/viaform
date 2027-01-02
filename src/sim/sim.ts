// Simulation orchestrator (runs inside the worker): demand, mode choice, development,
// transit, economy, incidents and laboratory stress tests on top of the traffic engine.
import { generate, CELL, isWater, heightAt, applyTerrainEdit, type TerrainEdit, type World } from '../game/world';
import { Network } from '../game/network';
import { Rng } from '../game/rng';
import { ROAD_SPECS } from '../game/roads';
import { segCost, MAINT_RATE } from '../game/costs';
import { edgeId, type GameMode, type NetData, type TransitData, type BusRoute, type Tracked } from '../game/types';
import { Traffic, DT } from './traffic';
import { VClass } from './pathfind';

export const HOUR = 240;           // sim seconds per game hour
export const DAY = HOUR * 24;
export const TAZ = 400;            // traffic analysis zone size, metres
export const PEOPLE_PER_TRIP = 4;  // one simulated trip unit stands for this many people
const RES_PER_LEVEL = 3;
const JOBS = [0, 0, 4, 3, 8, 2, 2]; // jobs per level by zone type
const MAX_LEVEL = [2, 4, 7];
// TRAFFIC multiplies trip units; each unit then carries fewer people, so fares, tolls and bus loads stay balanced
const TRAFFIC = 2.5, PER_UNIT = PEOPLE_PER_TRIP / TRAFFIC;
const BUS_CAP = { standard: 15 * TRAFFIC, articulated: 25 * TRAFFIC, coach: 12 * TRAFFIC }; // trip units
const START_MONEY = 30_000_000;
const CREDIT = 20_000_000;
const MILESTONES = [25_000, 50_000, 100_000, 200_000, 400_000];

// Hourly profiles (share of a day's trips in each hour).
const norm = (a: number[]) => { const s = a.reduce((x, y) => x + y, 0); return a.map((x) => x / s); };
const P_WORK = norm([0, 0, 0, 0, 0.2, 1, 4, 9, 8, 3, 1, 0.6, 0.6, 0.5, 0.4, 0.4, 0.4, 0.3, 0.2, 0.1, 0.1, 0, 0, 0]);
const P_HOME = norm([0, 0, 0, 0, 0, 0, 0, 0.1, 0.2, 0.3, 0.4, 0.6, 1, 0.8, 1, 2, 5, 8, 6, 2, 1, 0.5, 0.2, 0.1]);
const P_OTHER = norm([0, 0, 0, 0, 0, 0.1, 0.3, 0.6, 1, 1.4, 2, 2.4, 2.8, 2.6, 2.4, 2.4, 2.6, 2.8, 2.6, 2.2, 1.6, 0.9, 0.4, 0.1]);
const P_FREIGHT = norm([0.2, 0.2, 0.2, 0.3, 0.5, 1, 1.4, 1.6, 1.7, 1.7, 1.7, 1.6, 1.5, 1.5, 1.5, 1.5, 1.4, 1.2, 0.9, 0.6, 0.4, 0.3, 0.2, 0.2]);
// daily trip units per resident / job
// tuned so the starting region flows with rush-hour queues: a game hour is only 240 s of road capacity
const RATE_WORK = 0.025 * TRAFFIC, RATE_OTHER = 0.032 * TRAFFIC, RATE_FREIGHT = 0.012 * TRAFFIC;

export interface SimSettings { accidents: boolean; roadworks: boolean; events: boolean; autoZone: boolean }
export interface HistEntry { t: number; pop: number; jobs: number; trips: number; speed: number; delay: number; transit: number; money: number; carShare: number; vehicles: number }
export interface LabResult { label: string; level: number; throughput: number; demand: number; delay: number; backlog: number; stages: number[] }
export interface MuniStat { pop: number; jobs: number; /** buildings that have grown a level since the region opened */ growth: number }

export interface SimSave {
  version: 1; seed: number; mode: GameMode; time: number; money: number;
  net: NetData; transit: TransitData; zoneType: Uint8Array; zoneDensity: Uint8Array; level: Uint8Array;
  gateways: number[]; history: HistEntry[]; settings: SimSettings; milestones: number; labResults: LabResult[];
  terrain?: TerrainEdit[]; // optional: older saves have none
  tracked?: Tracked[]; // the UI's Plan tab; the sim only carries it
}

interface RouteRun { route: BusRoute; dir: 0 | 1; stops: number[]; path: number[]; stopPi: number[]; stopFrac: number[]; ivt: number[]; waiting: Float32Array }
interface Incident { edge: number; idx: number; s: number; until: number; kind: 'accident' | 'works' }
interface TransitOpt { run: number; i: number; access: number }

const weighted = (cum: Float64Array, n: number, r: number) => {
  const x = r * cum[n - 1]; let lo = 0, hi = n - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < x) lo = m + 1; else hi = m; }
  return lo;
};

export class Simulation {
  world!: World; net!: Network; traffic: Traffic; rng = new Rng(1);
  mode: GameMode = 'organic'; time = 0; money = START_MONEY; milestones = 0;
  zoneType!: Uint8Array; zoneDensity!: Uint8Array; level!: Uint8Array;
  access!: Uint8Array; blocked!: Uint8Array; tod!: Uint8Array;
  gateways: number[] = [];
  transit: TransitData = { stops: [], routes: [], nextId: 1 };
  settings: SimSettings = { accidents: true, roadworks: true, events: true, autoZone: true };
  // TAZ state
  tw = 0; nz = 0;
  res!: Float32Array; jobs!: Float32Array; jobsCom!: Float32Array; jobsInd!: Float32Array; civic!: Float32Array;
  accRes!: Float32Array; accJob!: Float32Array;
  zoneEdges: number[][] = [];   // access edges per TAZ
  active: number[] = [];        // TAZ with access and activity
  skim!: Float32Array;          // nz*nz car travel time (s)
  skimNext = 0; private dj = new Float32Array(0);
  // demand
  private acc = [0, 0, 0, 0, 0];
  private cum: Float64Array[] = []; private cumIdx: number[][] = [];
  demand = { res: 0, com: 0, ind: 0, off: 0 };
  pop = 0; jobTotal = 0;
  munis: MuniStat[] = [];
  private devCursor = 0;
  // transit
  runs: RouteRun[] = [];
  private busRun = new Map<number, { run: number; next: number; load: Float32Array }>();
  private routeTimer = new Map<number, number>();
  private tazTransit: TransitOpt[][] = [];
  riders = new Map<number, number>(); ridersHour = new Map<number, number>(); stopBoard = new Map<number, number>();
  lastRiders: [number, number][] = [];
  transitTrips = 0; carTrips = 0; failedTrips = 0;
  // economy
  income = { tax: 0, tolls: 0, fares: 0, grants: 0, maint: 0, ops: 0 }; // accumulating this hour
  lastIncome = { ...this.income };      // last full hour
  netValue = 0;
  // events
  incidents: Incident[] = [];
  toasts: string[] = [];
  history: HistEntry[] = [];
  private hourTrips = 0; private lastHour = -1;
  // lab
  lab: { label: string; level: number; t0: number; done: number; demand: number; backlog: number; stages: number[]; rng: Rng; queue: [number, number][] } | null = null;
  labResults: LabResult[] = [];
  private backlog: { o: number; d: number; kind: VClass; tag: number; tries: number }[] = [];

  constructor() {
    this.traffic = new Traffic({ arrive: (id, ok) => this.onArrive(id, ok), busStop: (id) => this.onBusStop(id) });
  }

  // ---------------------------------------------------------------- setup
  terrain: TerrainEdit[] = [];
  editTerrain(edits: TerrainEdit[]) { for (const e of edits) applyTerrainEdit(this.world, e); this.terrain.push(...edits); }

  init(seed: number, mode: GameMode, save?: SimSave) {
    this.terrain = [];
    const { world, start } = generate(seed, mode);
    this.world = world; this.mode = mode;
    this.rng = new Rng(seed * 7 + 3);
    if (save) {
      this.net = Network.from(save.net); this.zoneType = save.zoneType; this.zoneDensity = save.zoneDensity; this.level = save.level;
      this.gateways = save.gateways; this.time = save.time; this.money = save.money; this.history = save.history;
      this.settings = save.settings; this.milestones = save.milestones; this.transit = save.transit; this.labResults = save.labResults ?? [];
      this.terrain = save.terrain ?? []; for (const e of this.terrain) applyTerrainEdit(world, e);
    } else {
      this.net = start.net; this.zoneType = start.zoneType; this.zoneDensity = start.zoneDensity; this.level = start.level;
      this.gateways = start.gateways; this.time = 7 * HOUR; this.money = START_MONEY;
      if (mode === 'sandbox') this.settings.accidents = false;
      if (mode === 'zen') { this.settings.accidents = false; this.settings.roadworks = false; this.settings.events = false; }
      if (mode === 'lab') this.settings = { accidents: false, roadworks: false, events: false, autoZone: false };
    }
    const n = world.cw * world.cw;
    this.access = new Uint8Array(n); this.blocked = new Uint8Array(n); this.tod = new Uint8Array(n);
    this.tw = Math.ceil(world.size / TAZ); this.nz = this.tw * this.tw;
    const f = () => new Float32Array(this.nz);
    this.res = f(); this.jobs = f(); this.jobsCom = f(); this.jobsInd = f(); this.civic = f(); this.accRes = f(); this.accJob = f();
    this.skim = new Float32Array(this.nz * this.nz).fill(3600);
    this.munis = world.munis.map(() => ({ pop: 0, jobs: 0, growth: 0 }));
    this.traffic.time = this.time;
    this.setNetwork(this.net.toData());
    this.rebuildDemand();
    if (!save) { const MS = MILESTONES; while (this.milestones < MS.length && this.pop >= MS[this.milestones]) this.milestones++; }
  }

  get unlimited() { return this.mode !== 'organic'; }

  setNetwork(d: NetData) {
    this.net = Network.from(d);
    this.traffic.setNetwork(this.net);
    this.dj = new Float32Array(this.traffic.pf.maxEdge + 2);
    this.computeCells();
    this.computeAccess();
    this.setTransit(this.transit);
    // reapply incidents to the rebuilt lanes
    this.incidents = this.incidents.filter((x) => this.traffic.g.edges.has(x.edge));
    for (const x of this.incidents) this.applyIncident(x);
    this.netValue = 0;
    for (const s of this.net.segs.values()) this.netValue += segCost(this.net, s, (x, y) => isWater(this.world, x, y));
  }

  /** Cells next to roads can develop; cells under roads are cleared. */
  private computeCells() {
    const w = this.world, cw = w.cw;
    this.access.fill(0); this.blocked.fill(0);
    for (const s of this.net.segs.values()) {
      const half = (s.lanesF + s.lanesB) * 1.75 + s.median / 2 + 3;
      const fast = s.type === 'motorway' || s.type === 'expressway' || s.type === 'busway';
      const pts = this.net.geo(s.id).pts;
      for (let k = 0; k < pts.length; k += 2) {
        const p = pts[k];
        if (p.z > 3 || p.z < -3) continue; // bridges and tunnels neither block nor give access
        const cx = Math.floor(p.x / CELL), cy = Math.floor(p.y / CELL);
        for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
          const x = cx + dx, y = cy + dy; if (x < 0 || y < 0 || x >= cw || y >= cw) continue;
          const i = y * cw + x, ex = (x + 0.5) * CELL - p.x, ey = (y + 0.5) * CELL - p.y, d = Math.hypot(ex, ey);
          if (d < half + CELL * 0.35) this.blocked[i] = 1;
          else if (!fast && d < half + 50) this.access[i] = 1;
        }
      }
    }
    for (let i = 0; i < cw * cw; i++) if (this.blocked[i]) { this.access[i] = 0; this.level[i] = 0; }
  }

  /** Access edges per TAZ: nearest street edges to the zone's centre of activity. */
  private computeAccess() {
    const tw = this.tw, edges = this.traffic.g.edges;
    this.zoneEdges = Array.from({ length: this.nz }, () => []);
    for (let z = 0; z < this.nz; z++) {
      const cx = ((z % tw) + 0.5) * TAZ, cy = (Math.floor(z / tw) + 0.5) * TAZ;
      const cand = this.net.segsNear(cx, cy, TAZ * 0.6)
        .map((id) => this.net.segs.get(id)!)
        .filter((s) => s.type !== 'motorway' && s.type !== 'expressway' && s.type !== 'busway')
        .map((s) => {
          const m = this.net.pointAt(s.id, 0.5);
          return { s, d: Math.max(Math.abs(m.x - cx), Math.abs(m.y - cy)) };
        })
        .filter((c) => c.d < TAZ * 0.5)
        .sort((a, b) => a.d - b.d).slice(0, 6);
      for (const { s } of cand) for (const dir of [0, 1] as const) { const e = edgeId(s.id, dir); if (edges.has(e)) this.zoneEdges[z].push(e); }
    }
    // gateways are pseudo-zones appended after the grid
    for (const gw of this.gateways) {
      const out: number[] = [];
      for (const sid of this.net.adj.get(gw) ?? []) for (const dir of [0, 1] as const) { const e = edgeId(sid, dir); if (edges.has(e)) out.push(e); }
      this.zoneEdges.push(out);
    }
    this.skimNext = 0;
  }

  /** Edges a trip can start on from zone z (leaving) and end on (arriving). */
  private startEdges(z: number): number[] {
    const es = this.zoneEdges[z];
    if (z < this.nz) return es;
    const gw = this.gateways[z - this.nz];
    return es.filter((e) => { const ed = this.traffic.g.edges.get(e)!; return ed.from === gw; });
  }
  private goalEdges(z: number): number[] {
    const es = this.zoneEdges[z];
    if (z < this.nz) return es;
    const gw = this.gateways[z - this.nz];
    return es.filter((e) => this.traffic.g.edges.get(e)!.to === gw);
  }

  // ---------------------------------------------------------------- zoning & development
  paint(cells: number[], type: number, density: number) {
    for (const i of cells) {
      if (i < 0 || i >= this.zoneType.length || this.world.water[i]) continue;
      if (this.zoneType[i] !== type) this.level[i] = 0;
      this.zoneType[i] = type; this.zoneDensity[i] = density;
    }
  }

  private recountAll() {
    const w = this.world, cw = w.cw, tw = this.tw;
    this.res.fill(0); this.jobs.fill(0); this.jobsCom.fill(0); this.jobsInd.fill(0); this.civic.fill(0);
    for (const m of this.munis) { m.pop = 0; m.jobs = 0; }
    let pop = 0, jobs = 0;
    for (let i = 0; i < cw * cw; i++) {
      const L = this.level[i]; if (!L) continue;
      const t = this.zoneType[i], z = Math.floor(((i / cw) | 0) * CELL / TAZ) * tw + Math.floor((i % cw) * CELL / TAZ);
      const r = t === 1 ? L * RES_PER_LEVEL : t === 5 ? L * 3 : 0, j = L * JOBS[t];
      this.res[z] += r; this.jobs[z] += j; pop += r; jobs += j;
      if (t === 2 || t === 5) this.jobsCom[z] += j;
      if (t === 3) this.jobsInd[z] += j;
      if (t === 6) this.civic[z] += L;
      const m = this.munis[w.cellMuni[i]]; if (m) { m.pop += r; m.jobs += j; }
    }
    this.pop = pop * PEOPLE_PER_TRIP; this.jobTotal = jobs * PEOPLE_PER_TRIP;
    // RCI(O) demand, -1..1
    const P = pop, J = jobs, com = this.jobsCom.reduce((a, b) => a + b, 0), ind = this.jobsInd.reduce((a, b) => a + b, 0), off = J - com - ind;
    const ext = this.gateways.length * 40;
    const c = (x: number) => Math.max(-1, Math.min(1, x));
    this.demand = {
      res: c((J / 0.62 - P + ext + 200) / (P * 0.3 + 300)),
      com: c((P * 0.3 + 40 - com) / (P * 0.15 + 100)),
      ind: c((P * 0.14 + ext + 40 - ind) / (P * 0.07 + 100)),
      off: c((P * 0.26 + 20 - off) / (P * 0.13 + 100)),
    };
  }

  /** Staggered development pass: the whole map is visited once per game hour. */
  private develop() {
    const w = this.world, cw = w.cw, n = cw * cw, tw = this.tw;
    const per = Math.ceil(n / (HOUR / DT));
    const dem = [0, this.demand.res, this.demand.com, this.demand.ind, this.demand.off, (this.demand.res + this.demand.com) / 2, 0.3];
    let maxAcc = 1e-6; for (let z = 0; z < this.nz; z++) maxAcc = Math.max(maxAcc, this.accRes[z], this.accJob[z]);
    for (let k = 0; k < per; k++) {
      const i = this.devCursor; this.devCursor = (this.devCursor + 1) % n;
      const t = this.zoneType[i]; if (!t) { if (this.level[i]) this.level[i] = 0; continue; }
      if (this.blocked[i]) continue;
      const z = Math.floor(((i / cw) | 0) * CELL / TAZ) * tw + Math.floor((i % cw) * CELL / TAZ);
      const acc = (t === 1 ? this.accJob[z] : this.accRes[z]) / maxAcc; // homes want jobs, jobs want workers/customers
      const maxL = MAX_LEVEL[this.zoneDensity[i]] + (this.tod[i] && this.zoneDensity[i] > 0 ? 1 : 0);
      const L = this.level[i], r = this.rng.next();
      if (!this.access[i]) { if (L && r < 0.05) this.level[i]--; continue; }
      const d = dem[t];
      const need = t === 4 ? 0.35 : 0.1; // offices only grow where accessibility is high
      const grow = d > 0 && acc > need ? 0.06 * d * (0.25 + acc) * (this.tod[i] ? 1.4 : 1) * (w.forest[i] ? 0.6 : 1) : 0;
      if (L < maxL && r < grow) { this.level[i]++; this.munis[w.cellMuni[i]].growth++; if (w.forest[i] && L === 0) w.forest[i] = 0; }
      else if (L > 0 && ((d < -0.3 && r < 0.02 * -d) || (acc < 0.03 && r < 0.01) || L > maxL)) this.level[i]--;
    }
  }

  /** Municipalities zone new land at their edges when there is demand (Organic/Zen). */
  private autoZone() {
    const w = this.world, cw = w.cw;
    const types: [number, number][] = [[1, this.demand.res], [2, this.demand.com], [3, this.demand.ind], [4, this.demand.off]];
    for (const m of w.munis) {
      const st = this.munis[m.id];
      const R = 250 + Math.sqrt(st.pop * PEOPLE_PER_TRIP) * 6;
      for (let tries = 0, made = 0; tries < 220 && made < 30; tries++) {
        const a = this.rng.range(0, Math.PI * 2), rr = R * Math.sqrt(this.rng.next()) * 1.15;
        const x = m.x + Math.cos(a) * rr, y = m.y + Math.sin(a) * rr;
        const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
        if (cx < 1 || cy < 1 || cx >= cw - 1 || cy >= cw - 1) continue;
        const i = cy * cw + cx;
        if (this.zoneType[i] || !this.access[i] || w.water[i] || w.cellMuni[i] !== m.id) continue;
        const slope = Math.abs(heightAt(w, x + CELL, y) - heightAt(w, x - CELL, y)) + Math.abs(heightAt(w, x, y + CELL) - heightAt(w, x, y - CELL));
        if (slope > 9) continue;
        // copy the neighbourhood's type when there is one, so districts stay coherent
        let nb = 0; for (const o of [-1, 1, -cw, cw]) if (this.zoneType[i + o]) nb = this.zoneType[i + o];
        let best = nb, bd = -1;
        if (!best) for (const [t, d] of types) { const dd = d + this.rng.next() * 0.3 - (t === 4 && rr > R * 0.4 ? 1 : 0) - (t === 3 && rr < R * 0.5 ? 0.6 : 0); if (dd > bd) { bd = dd; best = t; } }
        const dv = types.find(([t]) => t === best)?.[1] ?? 0;
        if (dv < 0.15) continue;
        this.zoneType[i] = best; this.zoneDensity[i] = rr < R * 0.35 && st.pop > 600 ? (st.pop > 3000 ? 2 : 1) : 0; made++;
      }
    }
  }

  /** Transit-oriented development: land near frequent stops can build denser. */
  private computeTod() {
    const cw = this.world.cw; this.tod.fill(0);
    const frequent = new Set<number>();
    for (const r of this.transit.routes) if (r.headway <= 15) for (const s of r.stops) frequent.add(s);
    for (const st of this.transit.stops) {
      if (!frequent.has(st.id) || !this.net.segs.has(st.seg)) continue;
      const p = this.net.pointAt(st.seg, st.t), cx = Math.floor(p.x / CELL), cy = Math.floor(p.y / CELL), R = 400 / CELL;
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const x = cx + dx, y = cy + dy; if (x < 0 || y < 0 || x >= cw || y >= cw || dx * dx + dy * dy > R * R) continue;
        this.tod[y * cw + x] = 1;
      }
    }
  }

  // ---------------------------------------------------------------- skims & accessibility
  private skimStep() {
    const zs = this.zoneEdges, nz = this.nz;
    for (let tries = 0; tries < 8; tries++) {
      const o = this.skimNext; this.skimNext = (this.skimNext + 1) % nz;
      if (!zs[o].length || (!this.res[o] && !this.jobs[o] && !this.civic[o])) continue;
      this.traffic.pf.dijkstra(zs[o].map((e) => [e, 0]), VClass.Car, this.dj);
      const row = o * nz;
      let aR = 0, aJ = 0;
      for (const d of this.active) {
        let best = 3600;
        for (const e of zs[d]) if (this.dj[e] < best) best = this.dj[e];
        const t = d === o ? 60 : best + 60;
        this.skim[row + d] = t;
        const f = Math.exp(-t / 600);
        aR += this.res[d] * f; aJ += this.jobs[d] * f;
      }
      this.accRes[o] = aR; this.accJob[o] = aJ;
      return;
    }
  }

  private rebuildDemand() {
    this.recountAll();
    this.active = [];
    for (let z = 0; z < this.nz; z++) if (this.zoneEdges[z].length && (this.res[z] || this.jobs[z] || this.civic[z])) this.active.push(z);
    const build = (w: (z: number) => number) => {
      const idx: number[] = [], c: number[] = []; let s = 0;
      for (const z of this.active) { const x = w(z); if (x > 0) { s += x; idx.push(z); c.push(s); } }
      return { idx, cum: Float64Array.from(c) };
    };
    const prods = [build((z) => this.res[z]), build((z) => this.res[z]), build((z) => this.jobs[z]), build((z) => this.jobsInd[z]), build((z) => this.jobsCom[z] + this.civic[z] * 3)];
    this.cum = prods.map((p) => p.cum); this.cumIdx = prods.map((p) => p.idx);
  }

  private pickDest(o: number, attr: (z: number) => number, beta: number): number {
    let s = 0; const ws: number[] = [], zs: number[] = [];
    const row = o * this.nz;
    for (const d of this.active) {
      const a = attr(d); if (a <= 0) continue;
      s += a * Math.exp(-this.skim[row + d] * beta); ws.push(s); zs.push(d);
    }
    if (!s) return -1;
    return zs[weighted(Float64Array.from(ws), ws.length, this.rng.next())];
  }

  // ---------------------------------------------------------------- trips
  private hourOf(t = this.time) { return Math.floor(t / HOUR) % 24; }

  private generateTrips() {
    if (this.mode === 'lab') return this.labTrips();
    const h = this.hourOf(), k = DT / HOUR;
    const totRes = this.cum[0].length ? this.cum[0][this.cum[0].length - 1] : 0;
    const totJob = this.cum[2].length ? this.cum[2][this.cum[2].length - 1] : 0;
    const totInd = this.cum[3].length ? this.cum[3][this.cum[3].length - 1] : 0;
    this.acc[0] += totRes * RATE_WORK * P_WORK[h] * k;           // home → work
    this.acc[1] += totRes * RATE_OTHER * P_OTHER[h] * k;         // home → shops/civic and back
    this.acc[2] += totJob * RATE_WORK * P_HOME[h] * k * 0.9;     // work → home
    this.acc[3] += totInd * RATE_FREIGHT * P_FREIGHT[h] * k;     // freight
    this.acc[4] += this.gateways.length * (8 + this.pop / PEOPLE_PER_TRIP * 0.0025) * TRAFFIC * P_OTHER[h] * 24 * k; // external
    const pick = (p: number) => this.cumIdx[p][weighted(this.cum[p], this.cum[p].length, this.rng.next())];
    let guard = 0;
    // distance decay (per skim second): most commutes stay within or next to their municipality
    while (this.acc[0] >= 1 && guard++ < 50 * TRAFFIC) { this.acc[0]--; if (this.cum[0].length) { const o = pick(0); this.trip(o, this.pickDest(o, (z) => this.jobs[z], 1 / 220), VClass.Car); } }
    while (this.acc[1] >= 1 && guard++ < 100 * TRAFFIC) {
      this.acc[1]--; if (!this.cum[1].length) continue;
      const o = pick(1), d = this.pickDest(o, (z) => this.jobsCom[z] + this.civic[z] * 3, 1 / 150);
      if (this.rng.next() < 0.5) this.trip(o, d, VClass.Car); else this.trip(d, o, VClass.Car);
    }
    while (this.acc[2] >= 1 && guard++ < 150 * TRAFFIC) { this.acc[2]--; if (this.cum[2].length) { const o = pick(2); this.trip(o, this.pickDest(o, (z) => this.res[z], 1 / 220), VClass.Car); } }
    while (this.acc[3] >= 1 && guard++ < 200 * TRAFFIC) { this.acc[3]--; if (this.cum[3].length) { const o = pick(3); this.trip(o, this.pickDest(o, (z) => this.jobsInd[z] + this.jobsCom[z] * 0.5, 1 / 500), VClass.Truck); } }
    while (this.acc[4] >= 1 && guard++ < 250 * TRAFFIC) {
      this.acc[4]--; if (!this.gateways.length) continue;
      const g = this.nz + this.rng.int(0, this.gateways.length - 1);
      const truck = this.rng.next() < 0.18 ? VClass.Truck : VClass.Car;
      if (this.rng.next() < 0.2 && this.gateways.length > 1) {
        let g2 = g; while (g2 === g) g2 = this.nz + this.rng.int(0, this.gateways.length - 1);
        this.trip(g, g2, truck); continue;
      }
      if (!this.active.length) continue;
      const z = this.pickDest(this.active[0], (z) => this.jobs[z] + this.res[z], 0);
      if (z < 0) continue;
      if (this.rng.next() < 0.5) this.trip(g, z, truck); else this.trip(z, g, truck);
    }
    if (this.settings.events && h === 18 && this.rng.next() < DT / HOUR / 6) this.specialEvent();
  }

  /** One trip unit from zone o to zone d: choose a mode, then spawn or queue it. */
  private trip(o: number, d: number, kind: VClass, tag = -1) {
    if (o < 0 || d < 0 || o === d) return;
    this.hourTrips++;
    if (kind === VClass.Car && o < this.nz && d < this.nz && this.runs.length) {
      const t = this.bestTransit(o, d);
      if (t) {
        const car = this.skim[o * this.nz + d] + 90 + (this.jobs[d] > 120 ? 150 : 0); // skim already prices tolls
        const pT = 1 / (1 + Math.exp((t.cost - car) / 300));
        if (this.rng.next() < pT) { this.runs[t.run].waiting[t.i * this.runs[t.run].stops.length + t.j]++; this.transitTrips++; return; }
      }
    }
    this.spawnTrip(o, d, kind, tag);
  }

  private spawnTrip(o: number, d: number, kind: VClass, tag = -1, tries = 0): boolean {
    const se = this.startEdges(o).filter((e) => this.traffic.allowedEdge(e, kind)), ge = this.goalEdges(d);
    if (!se.length || !ge.length) { this.failedTrips++; return false; }
    const e0 = se[this.rng.int(0, se.length - 1)];
    const goals = new Map<number, number>(); for (const e of ge) goals.set(e, 0);
    const r = this.traffic.route([[e0, 0]], goals, kind, this.rng.int(0, 3));
    if (!r) { this.failedTrips++; return false; }
    const g = this.traffic.g.edges;
    let freeT = 0; for (const e of r.path) { const ed = g.get(e)!; freeT += ed.length / ed.speed; }
    const sf = o >= this.nz ? 0.02 : this.rng.range(0.25, 0.75), df = d >= this.nz ? 0.97 : this.rng.range(0.25, 0.75);
    const id = this.traffic.spawn(kind, r.path, sf, df, kind === VClass.Car && this.rng.next() < 0.15, tag, freeT * (1 - sf * 0.1));
    if (id < 0) {
      // shortcut: blocked spawns retry from a capped backlog, an origin-queue model would be more exact
      if (tries < 6 && this.backlog.length < 4000 * TRAFFIC) this.backlog.push({ o, d, kind, tag, tries: tries + 1 });
      else if (this.lab) this.lab.backlog++;
      return false;
    }
    this.carTrips++;
    return true;
  }

  private retryBacklog() {
    const n = Math.min(40 * TRAFFIC, this.backlog.length);
    const items = this.backlog.splice(0, n);
    for (const b of items) this.spawnTrip(b.o, b.d, b.kind, b.tag, b.tries);
  }

  private onArrive(id: number, ok: boolean) {
    const bus = this.busRun.get(id);
    if (bus) { this.busRun.delete(id); return; }
    if (this.lab && ok && this.traffic.tag[id] >= 0) { this.lab.done++; this.lab.stages[this.traffic.tag[id]]++; }
  }

  private specialEvent() {
    let best = -1, bv = 0;
    for (const z of this.active) if (this.civic[z] > bv) { bv = this.civic[z]; best = z; }
    if (best < 0 || bv < 4) return;
    this.toasts.push('Special event: crowds heading downtown');
    for (let k = 0; k < 40; k++) { const o = this.cumIdx[0].length ? this.cumIdx[0][weighted(this.cum[0], this.cum[0].length, this.rng.next())] : -1; this.trip(o, best, VClass.Car); }
  }

  // ---------------------------------------------------------------- transit
  setTransit(t: TransitData) {
    this.transit = t;
    const g = this.traffic.g, stops = new Map(t.stops.map((s) => [s.id, s]));
    const old = this.runs;
    this.runs = [];
    for (const route of t.routes) {
      const st = route.stops.map((id) => stops.get(id)).filter((s) => s && this.net.segs.has(s.seg)) as typeof t.stops;
      if (st.length < 2) continue;
      for (const dir of [0, 1] as const) {
        const seq = dir ? [...st].reverse() : st;
        const path: number[] = [], stopPi: number[] = [], stopFrac: number[] = [], ivt: number[] = [0];
        let ok = true, prev: number[] = [edgeId(seq[0].seg, 0), edgeId(seq[0].seg, 1)].filter((e) => g.edges.has(e));
        for (let i = 1; i < seq.length && ok; i++) {
          const goals = new Map<number, number>(); for (const e of [edgeId(seq[i].seg, 0), edgeId(seq[i].seg, 1)]) if (g.edges.has(e)) goals.set(e, 0);
          const r = this.traffic.pf.find(prev.map((e) => [e, 0]), goals, VClass.Bus);
          if (!r) { ok = false; break; }
          if (!path.length) { path.push(r.path[0]); stopPi.push(0); }
          for (let k = 1; k < r.path.length; k++) path.push(r.path[k]);
          stopPi.push(path.length - 1);
          let tt = 0; for (const e of r.path.slice(1)) { const ed = g.edges.get(e)!; tt += ed.length / (ed.busOnly ? ed.speed : Math.min(ed.speed, this.traffic.edgeSpeed[e] || ed.speed)) * 1.1; }
          ivt.push(ivt[i - 1] + tt + 15);
          prev = [r.path[r.path.length - 1]];
        }
        if (!ok) continue;
        for (let i = 0; i < seq.length; i++) {
          const e = path[stopPi[i]], ed = g.edges.get(e)!, f = this.net.sAtT(ed.seg, seq[i].t) / this.net.length(ed.seg);
          stopFrac.push(Math.max(0.05, Math.min(0.95, ed.dir === 0 ? f : 1 - f)));
        }
        const prevRun = old.find((r) => r.route.id === route.id && r.dir === dir && r.stops.length === seq.length);
        this.runs.push({ route, dir, stops: seq.map((s) => s.id), path, stopPi, stopFrac, ivt, waiting: prevRun?.waiting ?? new Float32Array(seq.length * seq.length) });
      }
    }
    // the buses on a changed route keep their run index only if it still means the same thing
    for (const [id, b] of this.busRun) {
      const was = old[b.run], now = was && this.runs.findIndex((r) => r.route.id === was.route.id && r.dir === was.dir);
      if (now === undefined || now < 0) this.busRun.delete(id); else b.run = now;
    }
    // stop catchments per TAZ
    this.tazTransit = Array.from({ length: this.nz }, () => []);
    this.runs.forEach((run, ri) => run.stops.forEach((sid, i) => {
      const s = stops.get(sid)!, p = this.net.pointAt(s.seg, s.t);
      const R = s.parkRide ? 2500 : 600;
      for (let z = 0; z < this.nz; z++) {
        const cx = ((z % this.tw) + 0.5) * TAZ, cy = (Math.floor(z / this.tw) + 0.5) * TAZ, d = Math.hypot(cx - p.x, cy - p.y);
        if (d > R) continue;
        const access = d > 600 ? d / 9 + 180 : d / 1.3; // drive + park for park-and-ride, else walk
        this.tazTransit[z].push({ run: ri, i, access });
      }
    }));
    this.computeTod();
  }

  private bestTransit(o: number, d: number): { run: number; i: number; j: number; cost: number } | null {
    let best: { run: number; i: number; j: number; cost: number } | null = null;
    for (const a of this.tazTransit[o]) for (const b of this.tazTransit[d]) {
      if (a.run !== b.run || b.i <= a.i) continue;
      const run = this.runs[a.run], hw = run.route.headway * HOUR / 60;
      const cost = a.access * 1.5 + b.access * 1.5 + hw * 0.5 * 1.5 + (run.ivt[b.i] - run.ivt[a.i]) + 60 /* fare */;
      if (!best || cost < best.cost) best = { run: a.run, i: a.i, j: b.i, cost };
    }
    return best;
  }

  private dispatchBuses() {
    for (let ri = 0; ri < this.runs.length; ri++) {
      const run = this.runs[ri], key = run.route.id * 2 + run.dir;
      const hw = Math.max(2, run.route.headway) * HOUR / 60;
      const t = this.routeTimer.get(key) ?? this.time + (run.dir ? hw / 2 : 0);
      if (this.time < t) { this.routeTimer.set(key, t); continue; }
      this.routeTimer.set(key, t + hw);
      const id = this.traffic.spawn(VClass.Bus, run.path, run.stopFrac[0] * 0.9, 0.98, false, run.route.id);
      if (id < 0) continue;
      this.traffic.stopPi[id] = run.stopPi[0]; this.traffic.stopFrac[id] = run.stopFrac[0];
      this.traffic.color[id] = 0;
      this.busRun.set(id, { run: ri, next: 0, load: new Float32Array(run.stops.length) });
      this.income.ops += 600 * (run.route.fleet === 'articulated' ? 1.4 : run.route.fleet === 'coach' ? 1.2 : 1);
    }
  }

  private onBusStop(id: number): number {
    const b = this.busRun.get(id); if (!b) { this.traffic.stopPi[id] = -1; return 5; }
    const run = this.runs[b.run], n = run.stops.length, i = b.next;
    const alight = b.load[i]; b.load[i] = 0;
    let onboard = 0; for (let j = 0; j < n; j++) onboard += b.load[j];
    const cap = BUS_CAP[run.route.fleet];
    let boarded = 0;
    for (let j = i + 1; j < n && onboard < cap; j++) {
      const w = run.waiting[i * n + j], take = Math.min(w, cap - onboard);
      if (take > 0) { run.waiting[i * n + j] -= take; b.load[j] += take; onboard += take; boarded += take; }
    }
    const rid = run.route.id;
    this.riders.set(rid, (this.riders.get(rid) ?? 0) + boarded);
    this.ridersHour.set(rid, (this.ridersHour.get(rid) ?? 0) + boarded);
    this.stopBoard.set(run.stops[i], (this.stopBoard.get(run.stops[i]) ?? 0) + boarded);
    this.income.fares += boarded * PER_UNIT * 2;
    b.next++;
    if (b.next < n) { this.traffic.stopPi[id] = run.stopPi[b.next]; this.traffic.stopFrac[id] = run.stopFrac[b.next]; }
    else this.traffic.stopPi[id] = -1;
    return Math.min(45, 6 + (boarded + alight) * PER_UNIT * 0.4);
  }

  // ---------------------------------------------------------------- incidents
  private applyIncident(x: Incident) {
    const lid = this.traffic.g.laneOf(x.edge, x.idx); if (lid < 0) return;
    const L = this.traffic.g.lanes[lid]; L.blockS = Math.min(L.length - 5, x.s); L.blockUntil = x.until;
  }

  private incidentsStep() {
    const T = this.traffic;
    this.incidents = this.incidents.filter((x) => x.until > T.time);
    if (this.settings.accidents && T.count > 50 && this.rng.next() < T.count * 0.000004) {
      const id = this.rng.int(0, T.n - 1);
      if (T.alive[id] && T.v[id] > 12) {
        const L = T.g.lanes[T.lane[id]];
        if (L.edge >= 0) { const x: Incident = { edge: L.edge, idx: L.idx, s: T.s[id] + 15, until: T.time + this.rng.range(8, 20) * HOUR / 60, kind: 'accident' }; this.incidents.push(x); this.applyIncident(x); this.toasts.push(`Accident on ${this.roadName(L.edge)}`); }
      }
    }
    if (this.settings.roadworks && this.rng.next() < DT / DAY * 2) {
      const es = [...T.g.edges.values()].filter((e) => e.lanes.length >= 2);
      if (es.length) {
        const e = es[this.rng.int(0, es.length - 1)], L = T.g.lanes[e.lanes[e.lanes.length - 1]];
        const x: Incident = { edge: e.id, idx: L.idx, s: L.length * 0.5, until: T.time + HOUR * this.rng.range(1, 3), kind: 'works' };
        this.incidents.push(x); this.applyIncident(x); this.toasts.push(`Roadworks on ${this.roadName(e.id)}`);
      }
    }
  }

  roadName(e: number) { const s = this.net.segs.get(e >> 1); return s?.name || (s ? ROAD_SPECS[s.type].label.toLowerCase() + ' road' : 'road'); }

  // ---------------------------------------------------------------- economy & stats
  private hourly() {
    const T = this.traffic, h = this.hourOf();
    // tolls from this hour's counts, before rollHour resets them
    let tolls = 0;
    for (const ed of T.g.edges.values()) if (ed.toll) tolls += T.edgeFlow[ed.id] * ed.toll * PER_UNIT;
    T.rollHour();
    const tax = (this.pop * 25 + this.jobTotal * 15) / 24;
    const maint = this.netValue * MAINT_RATE / 24;
    let grants = this.mode === 'organic' ? 8000 : 0;
    if (this.money < 0) grants += 15000; // recovery grant: debt never becomes permanent failure
    const MS = MILESTONES;
    while (this.milestones < MS.length && this.pop >= MS[this.milestones]) {
      const g = 5_000_000 * 2 ** this.milestones; grants += g;
      this.toasts.push(`Region reached ${MS[this.milestones].toLocaleString()} people: $${(g / 1e6).toFixed(0)}M grant`);
      this.milestones++;
    }
    Object.assign(this.income, { tax, tolls, grants, maint });
    if (!this.unlimited) this.money += tax + tolls + grants - maint - this.income.ops + this.income.fares;
    this.lastIncome = this.income; this.income = { tax: 0, tolls: 0, fares: 0, grants: 0, maint: 0, ops: 0 };
    // stats
    let sw = 0, sv = 0;
    for (const ed of T.g.edges.values()) { const f = T.edgeFlowRate[ed.id]; sw += f; sv += f * Math.min(1, T.edgeSpeed[ed.id] / ed.speed); }
    const delay = T.delayN ? T.delaySum / T.delayN : 0; T.delaySum = 0; T.delayN = 0;
    let transit = 0; for (const v of this.ridersHour.values()) transit += v; this.lastRiders = [...this.ridersHour].map(([r, v]) => [r, v * PER_UNIT]); this.ridersHour.clear();
    const trips = this.carTrips + this.transitTrips;
    this.history.push({ t: this.time, pop: this.pop, jobs: this.jobTotal, trips: this.hourTrips, speed: sw ? sv / sw : 1, delay, transit: transit * PER_UNIT, money: this.money, carShare: trips ? this.carTrips / trips : 1, vehicles: T.count });
    if (this.history.length > 24 * 60) this.history.splice(0, this.history.length - 24 * 60);
    this.hourTrips = 0; this.carTrips = 0; this.transitTrips = 0;
    // abandon passengers who waited too long (an hour of game time)
    for (const r of this.runs) for (let k = 0; k < r.waiting.length; k++) r.waiting[k] *= 0.5;
    if (this.settings.autoZone && this.mode !== 'lab' && this.mode !== 'sandbox' && h % 2 === 0) this.autoZone();
    this.rebuildDemand();
  }

  /** Money check for construction. Returns false (and spends nothing) beyond the credit line. */
  spend(amount: number): boolean {
    if (this.unlimited || amount <= 0) { if (!this.unlimited) this.money -= amount; return true; }
    if (this.money - amount < -CREDIT) return false;
    this.money -= amount; return true;
  }

  // ---------------------------------------------------------------- laboratory
  startLab(label: string, level: number) {
    const T = this.traffic;
    for (let id = 0; id < T.n; id++) if (T.alive[id]) T.remove(id, false);
    this.backlog.length = 0;
    this.lab = { label, level, t0: this.time, done: 0, demand: 0, backlog: 0, stages: [0, 0, 0, 0, 0, 0], rng: new Rng(4242), queue: [] };
    T.delaySum = 0; T.delayN = 0;
  }

  /** Fixed, seeded OD demand between the four gateways, ramped in six stages of one game hour. */
  private labTrips() {
    const L = this.lab; if (!L || this.gateways.length < 4) return;
    const el = this.time - L.t0, stage = Math.floor(el / HOUR);
    if (stage >= 6) { this.finishLab(); return; }
    const mult = [0.4, 0.6, 0.8, 1.0, 1.2, 1.4][stage] * L.level;
    // veh per game hour between gateways W,E,N,S (0..3). A game hour is only 240 sim s, so 1x ramps from ~1800 to
    // ~6300 real veh/h: through the range where a stack still copes and a roundabout has long saturated.
    const OD = [[0, 60, 15, 15], [60, 0, 15, 15], [15, 15, 0, 30], [15, 15, 30, 0]];
    for (let o = 0; o < 4; o++) for (let d = 0; d < 4; d++) {
      const rate = OD[o][d] * mult * DT / HOUR;
      if (L.rng.next() < rate) {
        L.demand++;
        const saved = this.rng; this.rng = L.rng; // identical routing choices between tests
        this.spawnTrip(this.nz + o, this.nz + d, L.rng.next() < 0.12 ? VClass.Truck : VClass.Car, stage);
        this.rng = saved;
      }
    }
  }

  private finishLab() {
    const L = this.lab!, T = this.traffic;
    const delay = T.delayN ? T.delaySum / T.delayN : 0;
    this.labResults.push({ label: L.label, level: L.level, throughput: L.done, demand: L.demand, delay, backlog: L.backlog + this.backlog.length + T.count, stages: L.stages });
    this.toasts.push(`Test "${L.label}" finished: ${L.done}/${L.demand} trips, ${delay.toFixed(0)} s mean delay`);
    this.lab = null;
  }

  // ---------------------------------------------------------------- main step
  step() {
    const T = this.traffic;
    this.generateTrips();
    if (T.tick % 4 === 0) this.retryBacklog();
    this.dispatchBuses();
    if (this.mode !== 'lab') { this.develop(); this.skimStep(); }
    if (T.tick % 4 === 0) this.incidentsStep();
    T.step(DT);
    this.time += DT;
    const hr = Math.floor(this.time / HOUR);
    if (hr !== this.lastHour) { if (this.lastHour >= 0) this.hourly(); this.lastHour = hr; }
  }

  /** Per-edge overlay data, stride 6: speed ratio, volume (veh/h), v/c, truck share, delay (s), bus count. */
  edgeStats(): Float32Array {
    const T = this.traffic, m = T.pf.maxEdge, out = new Float32Array(m * 6);
    const toH = 3600 / HOUR;
    for (const ed of T.g.edges.values()) {
      const o = ed.id * 6, s = this.net.segs.get(ed.seg)!, f = T.edgeFlowRate[ed.id] * toH;
      out[o] = Math.min(1, T.edgeSpeed[ed.id] / ed.speed);
      out[o + 1] = f;
      out[o + 2] = f / (ed.lanes.length * ROAD_SPECS[s.type].capPerLane);
      out[o + 3] = T.edgeFlowRate[ed.id] ? T.edgeTruckRate[ed.id] / T.edgeFlowRate[ed.id] : 0;
      out[o + 4] = T.nodeDelay[ed.id];
      out[o + 5] = T.edgeBus[ed.id];
    }
    return out;
  }

  /** Worst junction approaches by queued delay × volume. */
  bottlenecks(n = 5) {
    const T = this.traffic, out: { edge: number; node: number; delay: number; flow: number; name: string }[] = [];
    for (const ed of T.g.edges.values()) {
      const d = T.nodeDelay[ed.id], f = T.edgeFlowRate[ed.id];
      if (d > 8 && f > 2) out.push({ edge: ed.id, node: ed.to, delay: d, flow: f * 3600 / HOUR, name: this.roadName(ed.id) });
    }
    return out.sort((a, b) => b.delay * b.flow - a.delay * a.flow).slice(0, n);
  }

  /** Per-TAZ overlay values: demand (trips/h produced), accessibility (0..1). */
  tazStats() {
    let m = 1e-6; for (let z = 0; z < this.nz; z++) m = Math.max(m, this.accJob[z]);
    const out = new Float32Array(this.nz * 2);
    for (let z = 0; z < this.nz; z++) { out[z * 2] = this.res[z] + this.jobs[z]; out[z * 2 + 1] = this.accJob[z] / m; }
    return out;
  }

  save(): SimSave {
    return {
      version: 1, seed: this.world.seed, mode: this.mode, time: this.time, money: this.money, net: this.net.toData(), transit: this.transit,
      zoneType: this.zoneType, zoneDensity: this.zoneDensity, level: this.level, gateways: this.gateways, history: this.history,
      settings: this.settings, milestones: this.milestones, labResults: this.labResults, terrain: this.terrain,
    };
  }
}
