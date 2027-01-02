import { describe, expect, it } from 'vitest';
import { LaneGraph } from '../game/lanegraph';
import { Network } from '../game/network';
import { advisories, buildRoad, reverseSeg, segsInBox, smoothControls, splitCarriageways, upgradeSeg, type Anchor } from '../game/edit';

describe('road editing', () => {
  it('finds roads within a distance, not everything in the same grid cells', () => {
    const net = new Network();
    const near = net.addSeg(net.addNode(0, 0), net.addNode(10, 0), { type: 'local' });
    net.addSeg(net.addNode(0, 180), net.addNode(10, 180), { type: 'local' }); // same 200 m cell, 180 m away
    expect(net.segsNear(5, 0, 150).length).toBe(2);
    expect(net.segsWithin(5, 0, 150)).toEqual([near]);
  });

  it('box-selects roads whose centreline enters the box, not ones whose curve bounds merely overlap it', () => {
    const net = new Network();
    const a = net.addNode(0, 0), b = net.addNode(100, 0), c = net.addNode(0, 300), d = net.addNode(400, 300);
    const inside = net.addSeg(a, b, { type: 'local' });
    const arc = net.addSeg(c, d, { type: 'local' }, { x: 0, y: 700 }, { x: 400, y: 700 }); // bulges away from the box
    expect(segsInBox(net, { x: 80, y: 250 }, { x: -20, y: -20 })).toEqual([inside]); // corners in any order
    expect(segsInBox(net, { x: 150, y: 570 }, { x: 250, y: 620 })).toEqual([arc]); // the apex, y 600
    expect(segsInBox(net, { x: 180, y: 350 }, { x: 220, y: 450 })).toEqual([]); // inside the curve's bounds, off its centreline
  });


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

  it('splits a two-way road into one-way carriageways that rejoin at the ends', () => {
    const net = new Network();
    const a = net.addNode(0, 0), b = net.addNode(800, 0), x = net.addNode(-300, 0), y = net.addNode(1100, 0);
    net.addSeg(x, a, { type: 'arterial' }); net.addSeg(b, y, { type: 'arterial' });
    const id = net.addSeg(a, b, { type: 'arterial', lanesF: 2, lanesB: 2, name: 'Main' }, { x: 260, y: -120 }, { x: 540, y: -120 });
    const ids = splitCarriageways(net, id)!;
    expect(ids.length).toBe(6);
    expect(net.segs.has(id)).toBe(false);
    const g = LaneGraph.build(net), out = (n: number) => [...g.edges.values()].filter((e) => e.from === n).map((e) => e.to);
    const reach = (f: number, t: number) => { const seen = new Set([f]), st = [f]; while (st.length) { const n = st.pop()!; if (n === t) return true; for (const m of out(n)) if (!seen.has(m)) { seen.add(m); st.push(m); } } return false; };
    expect(reach(x, y) && reach(y, x)).toBe(true);
    for (const i of ids) { const s = net.segs.get(i)!; expect(s.lanesF === 0 || s.lanesB === 0).toBe(true); expect(s.name).toBe('Main'); }
    // the two middle pieces sit on opposite sides, about 14 m apart
    const mid = ids.filter((i) => ![a, b].includes(net.segs.get(i)!.a) && ![a, b].includes(net.segs.get(i)!.b)).map((i) => net.pointAt(i, 0.5));
    expect(Math.abs(mid[0].y - mid[1].y)).toBeGreaterThan(10);
    expect(splitCarriageways(net, ids[0])).toBeNull();
  });
});
