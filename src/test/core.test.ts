import { describe, expect, it } from 'vitest';
import { Network } from '../game/network';
import { LaneGraph, autoConnections } from '../game/lanegraph';
import { Traffic } from '../sim/traffic';
import { VClass } from '../sim/pathfind';
import { edgeId } from '../game/types';
import { polyAt } from '../game/geom';

/** Vehicle pairs on crossing junction paths closer than a car width this tick. */
function nearMisses(t: Traffic) {
  const P = { x: 0, y: 0, a: 0, z: 0 }, Q = { x: 0, y: 0, a: 0, z: 0 };
  let n = 0;
  for (const L of t.g.lanes) if (L.edge < 0) for (const o of L.vehs) {
    polyAt(L.poly, t.s[o] - 2.3, P);
    for (const k of L.conflicts) {
      const K = t.g.lanes[k];
      if (K.id < L.id || K.to === L.to) continue;
      for (const q of K.vehs) { polyAt(K.poly, t.s[q] - 2.3, Q); if (Math.hypot(P.x - Q.x, P.y - Q.y) < 2.5) n++; }
    }
  }
  return n;
}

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

  it('joins ramps to the edge of a two-way road, on the side of the traffic they serve', () => {
    const net = new Network();
    const a = net.addNode(0, 0), d = net.addNode(500, 0), b = net.addNode(1000, 0);
    const s1 = net.addSeg(a, d, { type: 'motorway' }), s2 = net.addSeg(d, b, { type: 'motorway' });
    const off = net.addSeg(d, net.addNode(800, 200), { type: 'expressway', lanesF: 1, lanesB: 0, median: 0 }); // ~34°: used to read as a crossing
    const on = net.addSeg(net.addNode(800, -200), d, { type: 'expressway', lanesF: 1, lanesB: 0, median: 0 });
    const P = (id: number, end: number) => { const p = net.geo(id).pts; return end ? p[p.length - 1] : p[0]; };
    expect(P(off, 0).y).toBeCloseTo(10.75); // eastbound outer lane: median/2 + 2.5 lanes
    expect(P(on, 1).y).toBeCloseTo(-10.75); // westbound outer lane
    const conns = autoConnections(net, d);
    expect(conns.filter(([, , oe]) => oe === edgeId(off, 0)).map(([ie, il]) => [ie, il])).toEqual([[edgeId(s1, 0), 2]]);
    expect(conns.filter(([ie]) => ie === edgeId(on, 0)).every(([, , oe]) => oe === edgeId(s1, 1))).toBe(true);
    const g = LaneGraph.build(net);
    expect(g.nodes.get(d)!.connectors.every((c) => Math.abs(g.lanes[c].turn) < 0.9)).toBe(true);
    expect(g.nodes.get(d)!.control).toBe('priority');
    void s2;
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

  it('turns on green without yielding to cars held at the red', () => {
    const { net, segs } = cross();
    let arrived = 0;
    const t = new Traffic({ arrive: (_, ok) => { if (ok) arrived++; } });
    t.setNetwork(net);
    const pairs: number[][] = []; for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if (i !== j) pairs.push([i, j]);
    let near = 0;
    for (let step = 0; step < 4 * 1800; step++) {
      if (step % 10 === 0) {
        const [i, j] = pairs[(step / 10 * 7) % pairs.length];
        const r = t.route([[edgeId(segs[i], 0), 0]], new Map([[edgeId(segs[j], 1), 0]]), VClass.Car)!;
        t.spawn(VClass.Car, r.path, 0.05, 0.95);
      }
      t.step();
      near += nearMisses(t);
    }
    // held cars used to claim the junction, so green traffic stalled until the 45 s force-through
    expect(t.gaveUp).toBe(0);
    expect(near).toBe(0);
    expect(arrived).toBeGreaterThan(600);
  });

  it('lets a permissive left-turner wait in the box and clear on red (MUTCD 4D.04)', () => {
    const { net, c, segs } = cross();
    let done = false, left = -1;
    const t = new Traffic({ arrive: (id, ok) => { if (id === left && ok) { done = true; left = -1; } } });
    t.setNetwork(net);
    const go = (i: number, j: number) => t.spawn(VClass.Car, t.route([[edgeId(segs[i], 0), 0]], new Map([[edgeId(segs[j], 1), 0]]), VClass.Car)!.path, 0.05, 0.95);
    const conns = t.g.nodes.get(c)!.connectors.map((k) => t.g.lanes[k]);
    expect(conns.filter((C) => C.hold >= 0).every((C) => C.turn < 0 && C.hold < C.length)).toBe(true);
    expect(conns.some((C) => C.hold >= 0)).toBe(true);
    let held = false, near = 0;
    for (let step = 0; step < 4 * 600; step++) {
      if (step % 12 === 0) go(1, 0); // steady oncoming stream
      if (step === 40) left = go(0, 2);
      t.step();
      const L = t.g.lanes[t.lane[left]];
      if (left >= 0 && L.hold >= 0 && t.v[left] < 0.3 && t.s[left] <= L.hold + 0.5) held = true;
      near += nearMisses(t);
    }
    expect(held).toBe(true);        // pulled past the stop line and waited short of the oncoming lanes
    expect(done).toBe(true);        // and completed the turn
    expect(near).toBe(0);
  });

  it('times yellow by MUTCD 4F.17 and turns right on red after yielding', () => {
    const { net, c, segs } = cross();
    const t = new Traffic({ arrive: () => {} });
    t.setNetwork(net);
    const nd = t.g.nodes.get(c)!;
    expect(nd.yellow).toBeGreaterThanOrEqual(3); expect(nd.yellow).toBeLessThanOrEqual(6);
    expect(nd.allRed).toBeGreaterThanOrEqual(1); expect(nd.allRed).toBeLessThanOrEqual(6);
    const go = (i: number, j: number) => t.spawn(VClass.Car, t.route([[edgeId(segs[i], 0), 0]], new Map([[edgeId(segs[j], 1), 0]]), VClass.Car)!.path, 0.05, 0.95);
    const from = edgeId(segs[0], 0), prev = new Map<number, number>();
    let onRed = 0, near = 0;
    for (let step = 0; step < 4 * 600; step++) {
      if (step % 40 === 0) go(0, 3);                       // westbound approach turning right
      if (step % 48 === 0) go(2, 3);                       // cross street into the same exit
      t.step();
      const st = t.sig.get(c)!, green = st.state === 0 && nd.phases[st.phase].includes(from);
      for (const L of t.g.lanes) if (L.edge < 0 && t.g.lanes[L.from].edge === from && L.turn > 0.9) for (const o of L.vehs) {
        if (prev.get(o) !== L.id && !green && st.state !== 1) onRed++;
        prev.set(o, L.id);
      }
      near += nearMisses(t);
    }
    expect(onRed).toBeGreaterThan(0);
    expect(near).toBe(0);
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
