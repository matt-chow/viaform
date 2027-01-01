// Headless lab run: place a preset at the lab site and report throughput per stage and where vehicles are stuck.
import { Simulation, HOUR } from '../src/sim/sim';
import { DT } from '../src/sim/traffic';
import { placeBlueprint } from '../src/game/blueprint';
import { makePreset, DEFAULT_PRESET_OPTS, type PresetName } from '../src/game/presets';

const name = (process.argv[2] ?? 'cloverleaf') as PresetName, level = Number(process.argv[3] ?? 1);
const sim = new Simulation();
sim.init(1, 'lab');
const net = sim.net;
placeBlueprint(net, makePreset(name, DEFAULT_PRESET_OPTS[name]), { x: 1600, y: 1600, rot: 0, mirror: false, scale: 1 });
sim.setNetwork(net.toData());
sim.startLab(name, level);
const T = sim.traffic, ticks = (HOUR / DT) | 0;
let tripT = 0, tripN = 0; const arrive = T.hooks.arrive;
T.hooks.arrive = (id, ok) => { if (ok) { tripT += T.time - T.spawnT[id]; tripN++; } arrive(id, ok); };
for (let h = 0; h < 6; h++) {
  for (let k = 0; k < ticks; k++) sim.step();
  let stopped = 0; for (let id = 0; id < T.n; id++) if (T.alive[id] && T.v[id] < 0.5) stopped++;
  console.log(`stage ${h + 1}: demand ${sim.lab?.demand} arrived ${tripN} trip ${(tripT / Math.max(1, tripN)).toFixed(0)}s veh ${T.count} stopped ${stopped} done ${sim.lab?.stages[h]} gaveUp ${T.gaveUp}`); tripT = 0; tripN = 0;
}
sim.step();
console.log(JSON.stringify(sim.labResults.at(-1)));
