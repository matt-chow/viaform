// UI-thread game state: owns the editable network, talks to the simulation worker,
// prices edits, keeps undo history and automatic highway numbering.
import { applyTerrainEdit, generate, isWater, type TerrainEdit, type World } from './world';
import { Network } from './network';
import { segCost } from './costs';
import { LaneGraph } from './lanegraph';
import { PathFinder, VClass } from '../sim/pathfind';
import { edgeId } from './types';
import { saveGame, type SaveMeta } from './storage';
import type { GameMode, NetData, TransitData } from './types';
import type { FromWorker, Status, ToWorker } from '../sim/protocol';
import type { HistEntry, LabResult, SimSave, SimSettings } from '../sim/sim';

export interface EdgeData { stats: Float32Array; taz: Float32Array; tw: number; at: number }
export interface Frames { prev: Float32Array | null; cur: Float32Array | null; tPrev: number; tCur: number; signals: Int32Array; time: number }
export interface Toast { id: number; text: string; at: number; kind: 'info' | 'warn' }

const UNDO_MAX = 40;

/** Numbers continuous motorway/expressway corridors (M1, E2, …); custom names live in net.names by corridor key. */
export function nameHighways(net: Network) {
  const hw = (id: number) => { const s = net.segs.get(id)!; return (s.type === 'motorway' || s.type === 'expressway') && !(s.lanesB === 0 && s.lanesF <= 2) || (s.lanesF === 0 && s.lanesB > 2 && (s.type === 'motorway' || s.type === 'expressway')); };
  const parent = new Map<number, number>();
  const find = (x: number): number => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(x, r); return r; };
  for (const id of net.segs.keys()) if (hw(id)) parent.set(id, id);
  for (const [nid, ids] of net.adj) {
    const h = ids.filter((id) => parent.has(id));
    // join each highway segment with its straightest same-type continuation through the node
    for (const a of h) {
      let best = -1, bd = -0.7;
      for (const b of h) if (b !== a && net.segs.get(a)!.type === net.segs.get(b)!.type) {
        const ha = net.headingFrom(a, nid), hb = net.headingFrom(b, nid), d = ha.x * hb.x + ha.y * hb.y;
        if (d < bd) { bd = d; best = b; }
      }
      if (best >= 0) parent.set(find(a), find(best));
    }
  }
  const comps = new Map<number, number[]>();
  for (const id of parent.keys()) { const r = find(id); if (!comps.has(r)) comps.set(r, []); comps.get(r)!.push(id); }
  const list = [...comps.values()].map((ids) => ({ ids, key: Math.min(...ids), len: ids.reduce((t, i) => t + net.length(i), 0) }))
    .filter((c) => c.len > 300).sort((a, b) => a.key - b.key);
  const n = { motorway: 0, expressway: 0 } as Record<string, number>;
  const out: { key: number; label: string; ids: number[] }[] = [];
  for (const c of list) {
    const t = net.segs.get(c.ids[0])!.type;
    const label = net.names[`c${c.key}`] || `${t === 'motorway' ? 'M' : 'E'}${++n[t]}`;
    for (const id of c.ids) net.segs.get(id)!.name = label;
    out.push({ key: c.key, label, ids: c.ids });
  }
  return out;
}

export class Game {
  worker: Worker;
  seed: number; mode: GameMode; world: World;
  net = new Network(); committed!: NetData;
  transit: TransitData = { stops: [], routes: [], nextId: 1 };
  zoneType: Uint8Array = new Uint8Array(0); zoneDensity: Uint8Array = new Uint8Array(0); level: Uint8Array = new Uint8Array(0);
  gateways: number[] = []; history: HistEntry[] = []; labResults: LabResult[] = [];
  status: Status | null = null; edges: EdgeData | null = null;
  frames: Frames = { prev: null, cur: null, tPrev: 0, tCur: 0, signals: new Int32Array(0), time: 0 };
  toasts: Toast[] = []; ready = false; slot: string; name: string;
  highways: { key: number; label: string; ids: number[] }[] = [];
  graph: LaneGraph | null = null; private graphVer = -1;
  cellsVer = 0; netVer = 0; transitVer = 0;
  // each step keeps what the edit cost, so undo refunds it in full (not the 50% demolition rate) and redo charges it again
  private undo: { net: NetData; cost: number }[] = []; private redo: { net: NetData; cost: number }[] = [];
  private costs = new Map<string, number>();
  private stopPos = new Map<number, { x: number; y: number }>();
  private subs = new Set<() => void>();
  private pendingSave: ((s: SimSave) => void) | null = null;
  private toastId = 0;

  constructor(seed: number, mode: GameMode, slot: string, name: string, save?: SimSave) {
    this.seed = seed; this.mode = mode; this.slot = slot; this.name = name;
    this.world = generate(seed, mode).world; // terrain only; roads and zones come from the worker
    for (const e of save?.terrain ?? []) applyTerrainEdit(this.world, e);
    this.worker = new Worker(new URL('../sim/worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev: MessageEvent<FromWorker>) => this.onMsg(ev.data);
    this.worker.onerror = (e) => this.toast(`Simulation error: ${e.message}`, 'warn');
    this.post({ type: 'init', seed, mode, save });
  }

  post(m: ToWorker, t: Transferable[] = []) { this.worker.postMessage(m, t); }
  on(f: () => void) { this.subs.add(f); return () => { this.subs.delete(f); }; }
  emit() { for (const f of this.subs) f(); }
  dispose() { this.worker.terminate(); this.subs.clear(); }

  toast(text: string, kind: Toast['kind'] = 'info') {
    this.toasts = [...this.toasts.slice(-4), { id: ++this.toastId, text, at: performance.now(), kind }];
    this.emit();
  }

  private onMsg(m: FromWorker) {
    switch (m.type) {
      case 'ready':
        this.net = Network.from(m.net); this.transit = m.transit;
        this.zoneType = m.zoneType; this.zoneDensity = m.zoneDensity; this.level = m.level;
        this.gateways = m.gateways; this.history = m.history; this.labResults = m.labResults;
        this.highways = nameHighways(this.net);
        this.committed = this.net.toData();
        for (const s of this.net.segs.values()) this.costOf(s.id);
        this.cacheStops();
        this.ready = true; this.netVer++; this.cellsVer++; this.transitVer++;
        this.emit(); break;
      case 'frame': {
        const F = this.frames;
        F.prev = F.cur; F.tPrev = F.tCur; F.cur = m.buf; F.tCur = performance.now(); F.signals = m.signals; F.time = m.time;
        break; // frames are read by the renderer each animation frame, not pushed to React
      }
      case 'status': this.status = m.status; this.emit(); break;
      case 'edges': this.edges = { stats: m.stats, taz: m.taz, tw: m.tw, at: performance.now() }; break;
      case 'cells': this.zoneType = m.zoneType; this.level = m.level; this.cellsVer++; break;
      case 'history': this.history = m.history; this.labResults = m.labResults; this.emit(); break;
      case 'toast': this.toast(m.text); break;
      case 'saved': this.pendingSave?.(m.save); this.pendingSave = null; break;
      case 'refused':
        this.net = Network.from(m.net); this.committed = m.net; this.undo.pop();
        this.highways = nameHighways(this.net); this.netVer++;
        this.toast(m.reason, 'warn'); break;
      case 'trace': this.traceResult = m; this.emit(); break;
    }
  }
  traceResult: { edge: number; paths: number[][] } | null = null;

  /** Construction cost of a segment version (cached by id:ver). */
  costOf(id: number, net = this.net) {
    const s = net.segs.get(id)!, k = `${id}:${s.ver}`;
    let c = this.costs.get(k);
    if (c === undefined) { c = segCost(net, s, (x, y) => isWater(this.world, x, y)); this.costs.set(k, c); }
    return c;
  }

  /** Price of turning the committed network into `net`: new work is paid in full, demolition refunds half. */
  editCost(net = this.net) {
    const old = new Map(this.committed.segs.map((s) => [s.id, s.ver]));
    let add = 0, rem = 0;
    for (const s of net.segs.values()) if (old.get(s.id) !== s.ver) add += this.costOf(s.id, net);
    const now = new Set([...net.segs.values()].map((s) => `${s.id}:${s.ver}`));
    for (const s of this.committed.segs) if (!now.has(`${s.id}:${s.ver}`)) rem += this.costs.get(`${s.id}:${s.ver}`) ?? 0;
    const d = add - rem;
    return d > 0 ? d : d * 0.5;
  }

  get unlimited() { return this.mode !== 'organic'; }
  canAfford(cost: number) { return this.unlimited || !this.status || this.status.money - cost >= -20_000_000; }

  /** Send the working network to the simulation (one undo step). */
  commit() {
    if (!this.ready) return;
    this.highways = nameHighways(this.net);
    const cost = this.editCost();
    this.undo.push({ net: this.committed, cost }); if (this.undo.length > UNDO_MAX) this.undo.shift();
    this.redo = [];
    this.send(cost);
  }

  private send(cost: number) {
    this.committed = this.net.toData();
    for (const s of this.net.segs.values()) this.costOf(s.id);
    this.post({ type: 'net', net: this.committed, cost });
    if (this.fixStops()) this.setTransit(this.transit);
    this.netVer++; this.emit();
  }

  /** Discard uncommitted changes to the working network. */
  revert() { this.net = Network.from(this.committed); this.highways = nameHighways(this.net); this.netVer++; this.emit(); }

  undoEdit() {
    const d = this.undo.pop(); if (!d) return;
    this.redo.push({ net: this.committed, cost: d.cost });
    this.net = Network.from(d.net); this.highways = nameHighways(this.net);
    this.send(-d.cost);
  }
  redoEdit() {
    const d = this.redo.pop(); if (!d) return;
    this.undo.push({ net: this.committed, cost: d.cost });
    this.net = Network.from(d.net); this.highways = nameHighways(this.net);
    this.send(d.cost);
  }
  get canUndo() { return this.undo.length > 0; }
  get canRedo() { return this.redo.length > 0; }

  private cacheStops() { this.stopPos.clear(); for (const s of this.transit.stops) if (this.net.segs.has(s.seg)) this.stopPos.set(s.id, this.net.pointAt(s.seg, s.t)); }

  /** Re-attach stops whose road segment was split or rebuilt. Returns true if transit changed. */
  private fixStops() {
    let changed = false;
    const lost: number[] = [];
    for (const s of this.transit.stops) {
      if (this.net.segs.has(s.seg)) continue;
      const p = this.stopPos.get(s.id), hit = p && this.net.nearestSeg(p.x, p.y, 30, (g) => g.type !== 'motorway');
      if (hit) { s.seg = hit.id; s.t = hit.t; } else lost.push(s.id);
      changed = true;
    }
    if (lost.length) {
      this.transit.stops = this.transit.stops.filter((s) => !lost.includes(s.id));
      for (const r of this.transit.routes) r.stops = r.stops.filter((id) => !lost.includes(id));
      this.toast(`${lost.length} bus stop${lost.length > 1 ? 's' : ''} removed with their road`, 'warn');
    }
    this.cacheStops();
    return changed;
  }

  setTransit(t: TransitData) { this.transit = t; this.cacheStops(); this.transitVer++; this.post({ type: 'transit', transit: t }); this.emit(); }

  terrainVer = 0;
  /** Reshape the ground (applied here at once, in the sim in one message). Bumps terrainVer for the renderer. */
  editTerrain(edits: TerrainEdit[], appliedLocally = false) {
    if (!edits.length) return;
    if (!appliedLocally) for (const e of edits) applyTerrainEdit(this.world, e);
    this.post({ type: 'terrain', edits }); this.costs.clear(); this.terrainVer++; this.emit();
  }

  paint(cells: number[], zone: number, density: number) {
    for (const i of cells) if (!this.world.water[i]) { if (this.zoneType[i] !== zone) this.level[i] = 0; this.zoneType[i] = zone; this.zoneDensity[i] = density; }
    this.cellsVer++;
    this.post({ type: 'paint', cells, zone, density });
  }

  setSpeed(speed: number) { this.post({ type: 'speed', speed }); if (this.status) { this.status = { ...this.status, speed }; this.emit(); } }
  setSettings(settings: SimSettings) { this.post({ type: 'settings', settings }); }

  /** Lane graph of the working network, rebuilt on demand (signals, junction editor, markings). */
  laneGraph(): LaneGraph {
    if (!this.graph || this.graphVer !== this.net.version) { this.graph = LaneGraph.build(this.net); this.graphVer = this.net.version; }
    return this.graph;
  }

  private rp: { key: string; paths: Map<number, number[]> } = { key: '', paths: new Map() };
  /** Road paths of bus routes through the working network (display only; the simulation routes its own buses). */
  routePaths() {
    const key = this.net.version + ':' + this.transitVer;
    if (this.rp.key === key) return this.rp.paths;
    const g = this.laneGraph(), pf = new PathFinder();
    let m = 0; for (const e of g.edges.keys()) m = Math.max(m, e);
    pf.setGraph(g, this.net, { speed: new Float32Array(m + 1), nodeDelay: new Float32Array(m + 1), tollWeight: 0 });
    const stops = new Map(this.transit.stops.map((s) => [s.id, s])), out = new Map<number, number[]>();
    for (const r of this.transit.routes) {
      const seq = r.stops.map((id) => stops.get(id)).filter((s) => s && this.net.segs.has(s.seg));
      const path: number[] = [];
      for (let i = 1; i < seq.length; i++) {
        const a = seq[i - 1]!, b = seq[i]!;
        const starts = ([0, 1] as const).map((d) => edgeId(a.seg, d)).filter((e) => g.edges.has(e)).map((e) => [e, 0] as [number, number]);
        const goals = new Map(([0, 1] as const).map((d) => edgeId(b.seg, d)).filter((e) => g.edges.has(e)).map((e) => [e, 0]));
        const res = starts.length && goals.size ? pf.find(starts, goals, VClass.Bus) : null;
        if (res) path.push(...res.path);
      }
      out.set(r.id, path);
    }
    this.rp = { key, paths: out };
    return out;
  }

  async save(slot = this.slot, name = this.name): Promise<void> {
    const data = await new Promise<SimSave>((res) => { this.pendingSave = res; this.post({ type: 'save', slot }); });
    const meta: SaveMeta = { slot, name, seed: this.seed, mode: this.mode, time: data.time, pop: this.status?.pop ?? 0, savedAt: Date.now() };
    await saveGame(meta, data);
  }
}
