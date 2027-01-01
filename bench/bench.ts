// Headless benchmark: generate a region, run the full simulation, report tick cost and outcomes.
import { Simulation, HOUR } from '../src/sim/sim';
import { DT } from '../src/sim/traffic';

const seed = Number(process.argv[2] ?? 12345), hours = Number(process.argv[3] ?? 6);
let t0 = performance.now();
const sim = new Simulation();
sim.init(seed, 'organic');
console.log(`init ${(performance.now() - t0).toFixed(0)} ms: ${sim.net.segs.size} segs, ${sim.traffic.g.lanes.length} lanes, pop ${sim.pop}, jobs ${sim.jobTotal}, active TAZ ${sim.active.length}`);
const ticks = (HOUR / DT) | 0;
const f2 = (x: number) => x.toFixed(2);
for (let h = 0; h < hours; h++) {
  t0 = performance.now(); let worst = 0;
  for (let k = 0; k < ticks; k++) { const a = performance.now(); sim.step(); worst = Math.max(worst, performance.now() - a); }
  const ms = (performance.now() - t0) / ticks, H = sim.history[sim.history.length - 1];
  const d = sim.demand;
  console.log(`h${Math.floor(sim.time / HOUR) % 24} ${f2(ms)}ms/tick worst ${worst.toFixed(1)} | veh ${sim.traffic.count} trips/h ${H?.trips} speed ${f2(H?.speed ?? 0)} delay ${(H?.delay ?? 0).toFixed(0)}s | arrived ${sim.traffic.arrived} gaveUp ${sim.traffic.gaveUp} failed ${sim.failedTrips} | pop ${sim.pop} jobs ${sim.jobTotal} RCIO ${f2(d.res)} ${f2(d.com)} ${f2(d.ind)} ${f2(d.off)} | $${(sim.money / 1e6).toFixed(1)}M`);
}
