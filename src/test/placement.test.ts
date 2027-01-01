import { describe, expect, it } from 'vitest';
import { Network } from '../game/network';
import { LaneGraph } from '../game/lanegraph';
import { fitChord, planBlueprint, placeBlueprint } from '../game/blueprint';
import { DEFAULT_PRESET_OPTS, PRESETS, makePreset } from '../game/presets';

/** A curved motorway (one long bezier) with a collector running beside it. */
function curvedSite() {
  const net = new Network();
  const a = net.addNode(-1500, 200), b = net.addNode(1500, 200);
  const mw = net.addSeg(a, b, { type: 'motorway' }, { x: -500, y: -130 }, { x: 500, y: -130 });
  const c0 = net.addNode(120, 40), c1 = net.addNode(700, 320); // inside the footprint circle, clear of the ramps
  const col = net.addSeg(c0, c1, { type: 'collector' });
  return { net, a, b, mw, c0, c1, col };
}

/** Nodes with a single segment that are not the given allowed ends. */
const deadEnds = (net: Network, allowed: number[]) => [...net.nodes.values()].filter((n) => (net.adj.get(n.id)?.length ?? 0) === 1 && !allowed.includes(n.id)).map((n) => n.id);

function reach(net: Network, from: number, to: number) {
  const g = LaneGraph.build(net);
  const starts = [...g.edges.values()].filter((e) => e.from === from).map((e) => e.id);
  const goals = new Set([...g.edges.values()].filter((e) => e.to === to).map((e) => e.id));
  const seen = new Set(starts), st = [...starts];
  while (st.length) { const e = st.pop()!; if (goals.has(e)) return true; for (const o of g.edges.get(e)!.outEdges) if (!seen.has(o)) { seen.add(o); st.push(o); } }
  return false;
}

/** A motorway arc of radius 1500 m built from 10° pieces (as the road tool would), apex at the origin. */
function arc(z = 0) {
  const net = new Network(), r = 1500, d = Math.PI / 18, k = (4 / 3) * Math.tan(d / 4) * r;
  const P = (a: number) => ({ x: r * Math.sin(a), y: r - r * Math.cos(a) }), T = (a: number) => ({ x: Math.cos(a), y: Math.sin(a) });
  const ids: number[] = [];
  for (let i = -6; i <= 6; i++) { const q = P(i * d); ids.push(net.addNode(q.x, q.y, z)); }
  for (let i = 0; i < 12; i++) {
    const a0 = (i - 6) * d, a1 = a0 + d, p0 = P(a0), p1 = P(a1), t0 = T(a0), t1 = T(a1);
    net.addSeg(ids[i], ids[i + 1], { type: 'motorway' }, { x: p0.x + t0.x * k, y: p0.y + t0.y * k }, { x: p1.x - t1.x * k, y: p1.y - t1.y * k });
  }
  return { net, a: ids[0], b: ids[12] };
}

describe('interchange placement', () => {
  it('fits a 1.5x trumpet to a tight multi-piece curve (the reported bug) and keeps the collector', () => {
    const { net, a, b } = arc();
    const c0 = net.addNode(250, 400), c1 = net.addNode(450, 420), col = net.addSeg(c0, c1, { type: 'collector' });
    const bp = makePreset('trumpet', DEFAULT_PRESET_OPTS.trumpet);
    const h = net.nearestSeg(0, 0, 20)!;
    const f = fitChord(net, h.id, h.t, bp.radius * 1.5)!;
    expect(f.rot).toBeCloseTo(0, 2);
    expect(f.y).toBeCloseTo(1500 - Math.sqrt(1500 ** 2 - 540 ** 2), 0);
    const r = placeBlueprint(net, bp, { x: f.x, y: f.y, rot: f.rot, mirror: false, scale: 1.5 });
    expect(r.errors).toEqual([]);
    expect(r.ports.filter((p) => p.attach).length).toBe(2);
    expect(net.segs.has(col)).toBe(true);
    expect(deadEnds(net, [a, b, c0, c1]).length).toBe(1);
    expect(reach(net, a, b) && reach(net, b, a)).toBe(true);
  });

  it('lifts the interchange onto an elevated motorway', () => {
    const { net, a, b } = arc(12);
    const h = net.nearestSeg(0, 0, 20)!, bp = makePreset('diamond', DEFAULT_PRESET_OPTS.diamond);
    const f = fitChord(net, h.id, h.t, bp.radius)!;
    const r = placeBlueprint(net, bp, { ...f, mirror: false, scale: 1 });
    expect(r.errors).toEqual([]);
    expect(Math.min(...r.bp.nodes.map((n) => n.z))).toBeGreaterThanOrEqual(12);
    expect(reach(net, a, b) && reach(net, b, a)).toBe(true);
  });


  it('a scaled trumpet on a curved motorway splices in without demolishing a nearby collector', () => {
    const { net, a, b, col, c0, c1 } = curvedSite();
    const before = net.toData();
    const bp = makePreset('trumpet', DEFAULT_PRESET_OPTS.trumpet);
    // on the motorway crest, rotated to its tangent; the collector sits outside the ramps
    const plan = planBlueprint(net, bp, { x: 0, y: -47, rot: 0, mirror: false, scale: 0.6 });
    expect(plan.errors).toEqual([]);
    expect(net.toData()).toEqual(before); // planning never touches the network
    placeBlueprint(net, bp, { x: 0, y: -47, rot: 0, mirror: false, scale: 0.6 });
    expect(net.segs.has(col)).toBe(true);             // unrelated collector untouched
    expect(net.adj.get(c0)!.length).toBe(1);
    expect(deadEnds(net, [a, b, c0, c1]).length).toBe(1); // only the trumpet's open cross-road port
    expect(reach(net, a, b)).toBe(true);
    expect(reach(net, b, a)).toBe(true);
    const open = deadEnds(net, [a, b, c0, c1])[0];
    expect(reach(net, a, open)).toBe(true);
    expect(reach(net, open, b)).toBe(true);
  });

  it('refuses a placement that overlaps an unrelated road and leaves the network unchanged', () => {
    const { net, col } = curvedSite();
    const before = net.toData();
    const bp = makePreset('cloverleaf', DEFAULT_PRESET_OPTS.cloverleaf);
    const r = placeBlueprint(net, bp, { x: 0, y: -47, rot: 0, mirror: false, scale: 1 });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.conflicts).toContain(col);
    expect(net.toData()).toEqual(before);
  });

  it('replaces overlapping roads only when asked', () => {
    const { net, col } = curvedSite();
    const bp = makePreset('cloverleaf', DEFAULT_PRESET_OPTS.cloverleaf);
    const r = placeBlueprint(net, bp, { x: 0, y: -47, rot: 0, mirror: false, scale: 1 }, true);
    expect(r.errors).toEqual([]);
    expect(net.segs.has(col)).toBe(false);
  });

  it('reconnects a road it replaces to an open arm instead of stranding it', () => {
    const net = new Network();
    net.addSeg(net.addNode(-1500, 0), net.addNode(1500, 0), { type: 'motorway' });
    const w = net.addNode(-1200, -250), e = net.addNode(1200, -250); // a collector alongside, through the footprint at ground level
    net.addSeg(w, e, { type: 'collector' });
    const r = placeBlueprint(net, makePreset('diamond', DEFAULT_PRESET_OPTS.diamond), { x: 0, y: 0, rot: 0, mirror: false, scale: 1 }, true);
    expect(r.errors).toEqual([]);
    expect(reach(net, w, e)).toBe(true);
    expect(reach(net, e, w)).toBe(true);
  });

  it('joins ports with smooth tangents (no kink at the splice)', () => {
    const { net, a, b } = curvedSite();
    placeBlueprint(net, makePreset('diamond', DEFAULT_PRESET_OPTS.diamond), { x: 0, y: -47, rot: 0, mirror: false, scale: 1 });
    for (const n of net.nodes.values()) {
      const ids = net.adj.get(n.id)!;
      if (ids.length !== 2 || n.id === a || n.id === b) continue;
      const [h1, h2] = ids.map((s) => net.headingFrom(s, n.id));
      const s1 = net.segs.get(ids[0])!, s2 = net.segs.get(ids[1])!;
      if (s1.type !== 'motorway' || s2.type !== 'motorway') continue;
      expect(h1.x * h2.x + h1.y * h2.y).toBeLessThan(-0.995); // straight through
    }
  });

  it('does not join a different-height crossing', () => {
    const net = new Network();
    const a = net.addNode(-1500, 0), b = net.addNode(1500, 0);
    net.addSeg(a, b, { type: 'motorway' });
    // an elevated arterial crossing where the diamond ramps are
    const u = net.addNode(-250, -400, 14), v = net.addNode(-250, 400, 14);
    const br = net.addSeg(u, v, { type: 'arterial' });
    const r = placeBlueprint(net, makePreset('diamond', DEFAULT_PRESET_OPTS.diamond), { x: 0, y: 0, rot: 0, mirror: false, scale: 1 });
    expect(r.errors).toEqual([]);
    expect(net.segs.has(br)).toBe(true);
    expect(net.adj.get(u)!.length).toBe(1);
  });

  for (const name of PRESETS) it(`${name} places atomically in open land`, () => {
    const net = new Network();
    const r = placeBlueprint(net, makePreset(name, DEFAULT_PRESET_OPTS[name]), { x: 0, y: 0, rot: 0.4, mirror: true, scale: 1.3 });
    expect(r.errors).toEqual([]);
    expect(net.segs.size).toBe(r.added.length);
  });
});
