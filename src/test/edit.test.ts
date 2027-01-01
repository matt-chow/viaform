import { describe, expect, it } from 'vitest';
import { LaneGraph } from '../game/lanegraph';
import { Network } from '../game/network';
import { advisories, buildRoad, reverseSeg, smoothControls, upgradeSeg, type Anchor } from '../game/edit';

describe('road editing', () => {
  it('joins an at-grade crossing but not a bridge', () => {
    const net = new Network();
    const a = net.addNode(0, 0), b = net.addNode(200, 0);
    net.addSeg(a, b, { type: 'collector' });
    const r = buildRoad(net, { x: 100, y: -100, z: 0 }, { x: 100, y: 100, z: 0 }, { type: 'local' });
    expect(r.ids.length).toBe(2);
    const junction = [...net.nodes.values()].find((n) => net.adj.get(n.id)!.length === 4);
    expect(junction).toBeTruthy();

    const net2 = new Network();
    const c = net2.addNode(0, 0), d = net2.addNode(400, 0);
    net2.addSeg(c, d, { type: 'collector' });
    const r2 = buildRoad(net2, { x: 200, y: -140, z: 8 }, { x: 200, y: 140, z: 8 }, { type: 'local' });
    expect(r2.ids.length).toBe(1);
    expect(net2.segs.size).toBe(2);
    expect(advisories(net2, r2.ids)).toEqual([]);
  });

  it('warns about low clearance, steep grades and tight curves without blocking', () => {
    const net = new Network();
    const c = net.addNode(0, 0), d = net.addNode(400, 0);
    net.addSeg(c, d, { type: 'collector' });
    const r = buildRoad(net, { x: 200, y: -60, z: 3 }, { x: 200, y: 60, z: 3 }, { type: 'motorway' });
    const w = advisories(net, r.ids).join('\n');
    expect(w).toMatch(/Low clearance/);
    const r2 = buildRoad(net, { x: 1000, y: 0, z: 0 }, { x: 1100, y: 0, z: 20 }, { type: 'local' }, { x: 1000, y: 100 });
    expect(advisories(net, r2.ids).join('\n')).toMatch(/Steep gradient/);
  });

  it('cuts long roads into editable pieces', () => {
    const net = new Network();
    const r = buildRoad(net, { x: 0, y: 0, z: 0 }, { x: 1000, y: 0, z: 0 }, { type: 'arterial' });
    expect(r.ids.length).toBe(4);
  });

  it('continues a curved road out of a dead end and into another without kinks', () => {
    const net = new Network();
    const a = net.addNode(0, 0), b = net.addNode(200, 0), c = net.addNode(600, 300), d = net.addNode(600, 500);
    net.addSeg(a, b, { type: 'collector' }); net.addSeg(c, d, { type: 'collector' });
    const A: Anchor = { x: 200, y: 0, z: 0, node: b }, B: Anchor = { x: 600, y: 300, z: 0, node: c };
    const r = buildRoad(net, A, B, { type: 'collector' }, smoothControls(net, A, B)!, false);
    for (const n of [b, c]) {
      const [h1, h2] = net.adj.get(n)!.map((s) => net.headingFrom(s, n));
      expect(h1.x * h2.x + h1.y * h2.y).toBeLessThan(-0.99);
    }
    expect(r.end).toBe(c);
    expect(smoothControls(net, { x: 0, y: 0, z: 0, node: a }, { x: 300, y: 0, z: 0 })).toBeNull(); // behind the dead end: manual curve
  });

  it('upgrades roads in place and keeps one-way direction', () => {
    const net = new Network();
    const a = net.addNode(0, 0), b = net.addNode(300, 0), c = net.addNode(300, 300);
    const two = net.addSeg(a, b, { type: 'local', name: 'Elm St' });
    const one = net.addSeg(b, c, { type: 'local', lanesF: 0, lanesB: 1 }); // one-way drawn backwards
    net.nodes.get(b)!.conn = [[0, 0, 0, 0]];
    const geo = JSON.stringify(net.segs.get(two)!.c1);
    expect(upgradeSeg(net, two, { type: 'arterial', lanesF: 2, lanesB: 2 })).toBe(true);
    const s = net.segs.get(two)!;
    expect([s.type, s.lanesF, s.lanesB, s.name, JSON.stringify(s.c1)]).toEqual(['arterial', 2, 2, 'Elm St', geo]);
    expect(net.nodes.get(b)!.conn).toBeUndefined();
    expect(upgradeSeg(net, two, { type: 'arterial', lanesF: 2, lanesB: 2 })).toBe(false);
    upgradeSeg(net, one, { type: 'collector', lanesF: 2, lanesB: 0, median: 0 });
    expect([net.segs.get(one)!.lanesF, net.segs.get(one)!.lanesB]).toEqual([0, 2]);
  });

  it('reverses one-way flow and swaps asymmetric two-way lanes', () => {
    const net = new Network();
    const a = net.addNode(0, 0), b = net.addNode(300, 0), c = net.addNode(600, 0);
    const one = net.addSeg(a, b, { type: 'local', lanesF: 1, lanesB: 0 });
    const two = net.addSeg(b, c, { type: 'arterial', lanesF: 3, lanesB: 1 });
    const flow = () => [...LaneGraph.build(net).edges.values()].filter((e) => e.seg === one).map((e) => `${e.from}>${e.to}`);
    expect(flow()).toEqual([`${a}>${b}`]);
    expect(reverseSeg(net, one)).toBe(true);
    expect(flow()).toEqual([`${b}>${a}`]);
    reverseSeg(net, two);
    expect([net.segs.get(two)!.lanesF, net.segs.get(two)!.lanesB]).toEqual([1, 3]);
    expect(reverseSeg(net, net.addSeg(a, c, { type: 'local' }))).toBe(false);
  });
});
