// Simulation worker: owns the Simulation, runs fixed DT ticks at the requested speed,
// and streams vehicle frames and statistics to the UI thread.
import { Simulation, HOUR, PEOPLE_PER_TRIP } from './sim';
import { DT } from './traffic';
import type { FromWorker, ToWorker, Status } from './protocol';

const sim = new Simulation();
let ready = false, speed = 1, acc = 0, last = performance.now(), tickMs = 0;
let lastStatus = 0, lastEdges = 0, lastHour = -1, lastCells = 0;
let lastLabs = 0;
const post = (m: FromWorker, t: Transferable[] = []) => (self as unknown as Worker).postMessage(m, t);

// sim seconds per real second for each speed setting (0 = paused)
const SPEEDS = [0, 1, 4, 12];
const BUDGET = 24; // ms of simulation per loop iteration

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  switch (m.type) {
    case 'init': {
      sim.init(m.seed, m.mode, m.save);
      ready = true; lastHour = Math.floor(sim.time / HOUR);
      post({ type: 'ready', net: sim.net.toData(), transit: sim.transit, zoneType: sim.zoneType.slice(), zoneDensity: sim.zoneDensity.slice(), level: sim.level.slice(), gateways: sim.gateways, history: sim.history, labResults: sim.labResults });
      sendEdges(); sendStatus();
      break;
    }
    case 'net':
      if (!sim.spend(m.cost)) { post({ type: 'refused', reason: 'Not enough funds (credit limit reached)', net: sim.net.toData() }); break; }
      sim.setNetwork(m.net);
      sendEdges();
      break;
    case 'paint': sim.paint(m.cells, m.zone, m.density); break;
    case 'terrain': sim.editTerrain(m.edits); break;
    case 'transit': sim.setTransit(m.transit); break;
    case 'speed': speed = m.speed; break;
    case 'settings': sim.settings = m.settings; break;
    case 'lab': sim.startLab(m.label, m.level); break;
    case 'save': post({ type: 'saved', slot: m.slot, save: sim.save() }); break;
    case 'trace': {
      const T = sim.traffic, paths: number[][] = [];
      for (let id = 0; id < T.n && paths.length < 40; id++) {
        if (!T.alive[id]) continue;
        const p = T.paths[id]!;
        if (p.includes(m.edge)) paths.push(p.slice());
      }
      post({ type: 'trace', edge: m.edge, paths });
      break;
    }
  }
};

function sendStatus() {
  const T = sim.traffic, H = sim.history[sim.history.length - 1];
  const L = sim.lab;
  const status: Status = {
    time: sim.time, money: sim.money, pop: sim.pop, jobs: sim.jobTotal, mode: sim.mode, speed,
    demand: sim.demand, income: sim.lastIncome, munis: sim.munis.map((m) => ({ pop: m.pop * PEOPLE_PER_TRIP, jobs: m.jobs * PEOPLE_PER_TRIP, growth: m.growth })), // same units as the regional pop/jobs
    vehicles: T.count, arrived: T.arrived, gaveUp: T.gaveUp,
    transitShare: H ? 1 - H.carShare : 0, settings: sim.settings, tickMs,
    lab: L ? { label: L.label, stage: Math.min(5, Math.floor((sim.time - L.t0) / HOUR)), progress: Math.min(1, (sim.time - L.t0) / (6 * HOUR)) } : null,
    riders: sim.lastRiders, bottlenecks: sim.bottlenecks(6),
  };
  post({ type: 'status', status });
  const toasts = sim.toasts.splice(0);
  for (const t of toasts) post({ type: 'toast', text: t });
}

function sendEdges() {
  const stats = sim.edgeStats(), taz = sim.tazStats();
  post({ type: 'edges', stats, taz, tw: sim.tw }, [stats.buffer, taz.buffer]);
}

function loop() {
  const now = performance.now();
  const dt = Math.min(0.25, (now - last) / 1000); last = now;
  if (ready) {
    acc += dt * SPEEDS[speed];
    const t0 = performance.now();
    let ticks = 0;
    while (acc >= DT && performance.now() - t0 < BUDGET) { sim.step(); acc -= DT; ticks++; }
    // cannot keep up: drop the backlog (time runs slower; results are unchanged, only pacing)
    if (acc > 1) acc = 0;
    if (ticks) {
      tickMs = tickMs * 0.9 + ((performance.now() - t0) / ticks) * 0.1;
      const T = sim.traffic;
      const buf = T.frame(), sig: number[] = [];
      for (const st of T.sig.values()) sig.push(st.node, st.phase, st.state);
      const signals = Int32Array.from(sig);
      post({ type: 'frame', buf, n: T.n, time: sim.time, signals }, [buf.buffer, signals.buffer]);
    }
    if (now - lastStatus > 250) { lastStatus = now; sendStatus(); }
    if (now - lastEdges > 1500) { lastEdges = now; sendEdges(); }
    const hr = Math.floor(sim.time / HOUR);
    // also on a finished lab test, so its result shows at once rather than at the next hour
    if (hr !== lastHour || sim.labResults.length !== lastLabs) { lastHour = hr; lastLabs = sim.labResults.length; post({ type: 'history', history: sim.history.slice(-240), labResults: sim.labResults }); }
    if (now - lastCells > 4000) { lastCells = now; post({ type: 'cells', zoneType: sim.zoneType.slice(), level: sim.level.slice() }); }
  }
  setTimeout(loop, 16);
}
loop();

// shortcut: frame buffers are not returned for reuse (one allocation per post), pool them if GC shows in profiles
export {};
