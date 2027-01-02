import { describe, expect, it } from 'vitest';
import { Network } from '../game/network';
import { Traffic } from '../sim/traffic';
import { VClass } from '../sim/pathfind';
import { edgeId } from '../game/types';

/** Lane index a lone car takes on `to` after driving off a one-lane ramp ending at a T with a 2+2 arterial. */
function landing(to: 'north' | 'south') {
  const net = new Network();
  const r = net.addNode(0, 500), j = net.addNode(300, 500), n = net.addNode(300, 0), s = net.addNode(300, 1000);
  const ramp = net.addSeg(r, j, { type: 'expressway', lanesF: 1, lanesB: 0, median: 0 });
  const sn = net.addSeg(j, n, { type: 'arterial' }), ss = net.addSeg(j, s, { type: 'arterial' });
  const out = edgeId(to === 'north' ? sn : ss, 0);
  const t = new Traffic({ arrive: () => {} });
  t.setNetwork(net);
  const p = t.route([[edgeId(ramp, 0), 0]], new Map([[out, 0]]), VClass.Car)!;
  const id = t.spawn(VClass.Car, p.path, 0.1, 0.9);
  for (let k = 0; k < 4000; k++) {
    t.step();
    const L = t.g.lanes[t.lane[id]];
    if (L && L.edge === out) return L.idx;
  }
  return -1;
}

/** Lanes a lone car uses on each motorway edge after an on-ramp merges at x = 500 from the given side (y down: +1 = right of eastbound). */
function merge(side: 1 | -1, twoWay: boolean) {
  const net = new Network();
  const a = net.addNode(0, 0), m = net.addNode(500, 0), b = net.addNode(1500, 0), c = net.addNode(2500, 0), r = net.addNode(200, 150 * side);
  const P = { type: 'motorway' as const, ...(twoWay ? {} : { lanesB: 0 }) };
  net.addSeg(a, m, P); const s2 = net.addSeg(m, b, P), s3 = net.addSeg(b, c, P);
  const ramp = net.addSeg(r, m, { type: 'expressway', lanesF: 1, lanesB: 0, median: 0 }, { x: 300, y: 60 * side }, { x: 400, y: 0 }); // tangent, like the presets
  const t = new Traffic({ arrive: () => {} });
  t.setNetwork(net);
  const id = t.spawn(VClass.Car, t.route([[edgeId(ramp, 0), 0]], new Map([[edgeId(s3, 0), 0.9]]), VClass.Car)!.path, 0.1, 0.9);
  const used = new Map<number, Set<number>>();
  for (let k = 0; k < 6000; k++) {
    t.step();
    const L = t.g.lanes[t.lane[id]];
    if (!L) break;
    if (L.edge >= 0) { if (!used.has(L.edge)) used.set(L.edge, new Set()); used.get(L.edge)!.add(L.idx); }
  }
  return [used.get(edgeId(s2, 0)), used.get(edgeId(s3, 0))].map((u) => [...(u ?? [])]);
}

describe('ramp merges', () => {
  it('puts a right-hand on-ramp in the outer lane and keeps it there on an empty road', () => {
    expect(merge(1, false)).toEqual([[2], [2]]);
    expect(merge(1, true)).toEqual([[2], [2]]);
  });
  it('puts a left-hand on-ramp of a one-way carriageway in the inner lane', () => {
    expect(merge(-1, false)[0]).toEqual([0]);
  });
});

describe('ramp terminals', () => {
  // y points down, right-hand traffic: from an eastbound ramp, south is a right turn and north a left turn
  it('turns right into the outer lane and left into the inner lane', () => {
    expect(landing('south')).toBe(1);
    expect(landing('north')).toBe(0);
  });
});
