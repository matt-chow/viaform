import { describe, expect, it } from 'vitest';
import { Network } from '../game/network';
import { LaneGraph, autoConnections } from '../game/lanegraph';
import { Traffic } from '../sim/traffic';
import { VClass } from '../sim/pathfind';
import { edgeId } from '../game/types';

function cross(type: 'arterial' | 'local' = 'arterial') {
  const net = new Network();
  const c = net.addNode(500, 500);
  const ends = [[0, 500], [1000, 500], [500, 0], [500, 1000]].map(([x, y]) => net.addNode(x, y));
  const segs = ends.map((e) => net.addSeg(e, c, { type }));
  return { net, c, ends, segs };
}

describe('lane graph', () => {
  it('connects a 4-way crossing with turn lanes and signals', () => {
    const { net, c, segs } = cross();
    const g = LaneGraph.build(net);
    const nd = g.nodes.get(c)!;
    expect(nd.control).toBe('signal');
    expect(nd.phases.length).toBe(2);
    // from west (seg0 forward into c): can reach all three other arms
    const ein = edgeId(segs[0], 0);
    expect(g.edges.get(ein)!.outEdges.length).toBe(3);
    // left turns only from the inner lane
    const conns = autoConnections(net, c).filter(([ie]) => ie === ein);
    const left = conns.filter(([, , oe]) => oe === edgeId(segs[2], 1));
    expect(left.every(([, il]) => il === 0)).toBe(true);
  });

  it('gives a diverge an option lane', () => {
    const net = new Network();
    const a = net.addNode(0, 0), d = net.addNode(500, 0), b = net.addNode(1000, 0), r = net.addNode(900, 120);
    const s1 = net.addSeg(a, d, { type: 'motorway', lanesB: 0 });
    const s2 = net.addSeg(d, b, { type: 'motorway', lanesB: 0 });
    const s3 = net.addSeg(d, r, { type: 'motorway', lanesF: 1, lanesB: 0 }, { x: 650, y: 0 }, { x: 800, y: 60 });
    const conns = autoConnections(net, d);
    const ramp = conns.filter(([ie, , oe]) => ie === edgeId(s1, 0) && oe === edgeId(s3, 0));
    const main = conns.filter(([ie, , oe]) => ie === edgeId(s1, 0) && oe === edgeId(s2, 0));
    expect(ramp.map((c) => c[1])).toEqual([2]);
    expect(main.length).toBe(3);
  });
});

describe('traffic', () => {
  it('moves vehicles through a signalised crossing without overlap', () => {
    const { net, segs } = cross();
    let arrived = 0;
    const t = new Traffic({ arrive: (_, ok) => { if (ok) arrived++; } });
    t.setNetwork(net);
    const pairs = [[0, 1], [1, 0], [2, 3], [3, 2], [0, 3], [2, 0]];
    for (let step = 0; step < 4 * 600; step++) {
      if (step % 8 === 0) {
        const [i, j] = pairs[(step / 8) % pairs.length];
        const r = t.route([[edgeId(segs[i], 0), 0]], new Map([[edgeId(segs[j], 1), 0]]), VClass.Car);
        expect(r).not.toBeNull();
        t.spawn(VClass.Car, r!.path, 0.05, 0.95);
      }
      t.step();
      for (const L of t.g.lanes) for (let k = 1; k < L.vehs.length; k++) {
        expect(t.s[L.vehs[k - 1]]).toBeGreaterThanOrEqual(t.s[L.vehs[k]] - 0.01);
      }
    }
    expect(arrived).toBeGreaterThan(150);
  });

  it('gives way at an unsignalised junction and keeps flowing', () => {
    const { net, segs } = cross('local');
    let arrived = 0;
    const t = new Traffic({ arrive: (_, ok) => { if (ok) arrived++; } });
    t.setNetwork(net);
    for (let step = 0; step < 4 * 600; step++) {
      for (const [i, j, every] of [[0, 1, 24], [2, 3, 48]]) if (step % every === 0) {
        const r = t.route([[edgeId(segs[i], 0), 0]], new Map([[edgeId(segs[j], 1), 0]]), VClass.Car)!;
        t.spawn(VClass.Car, r.path, 0.05, 0.95);
      }
      t.step();
    }
    expect(arrived).toBeGreaterThan(120);
    expect(t.gaveUp).toBe(0);
  });
});
