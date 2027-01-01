import { describe, expect, it } from 'vitest';
import { Network } from '../game/network';
import { LaneGraph } from '../game/lanegraph';
import { placeBlueprint, captureBlueprint, parseBlueprint } from '../game/blueprint';
import { PRESETS, DEFAULT_PRESET_OPTS, makePreset } from '../game/presets';
import { generate } from '../game/world';

/** Every approach must reach every other exit (no U-turns) through the preset's lane graph. */
function routable(net: Network) {
  const g = LaneGraph.build(net);
  const ports = [...net.nodes.values()].filter((n) => net.adj.get(n.id)!.length === 1).map((n) => n.id);
  const missing: string[] = [];
  for (const p of ports) for (const q of ports) {
    if (p === q) continue;
    const starts = [...g.edges.values()].filter((e) => e.from === p).map((e) => e.id);
    const goals = new Set([...g.edges.values()].filter((e) => e.to === q).map((e) => e.id));
    const seen = new Set(starts), st = [...starts];
    let ok = false;
    while (st.length && !ok) { const e = st.pop()!; if (goals.has(e)) ok = true; for (const o of g.edges.get(e)!.outEdges) if (!seen.has(o)) { seen.add(o); st.push(o); } }
    if (!ok) missing.push(`${p}->${q}`);
  }
  return { ports: ports.length, missing };
}

describe('interchange presets', () => {
  for (const name of PRESETS) it(`${name} connects every movement`, () => {
    const net = new Network();
    placeBlueprint(net, makePreset(name, DEFAULT_PRESET_OPTS[name]), { x: 1000, y: 1000, rot: 0.3, mirror: false, scale: 1 });
    const r = routable(net);
    expect(r.ports).toBe(name === 'trumpet' ? 3 : 4);
    expect(r.missing).toEqual([]);
  });

  for (const name of PRESETS) for (const scale of [0.5, 2]) if (name !== 'trumpet') it(`${name} at ${scale}x splices into the lab approaches`, () => {
    const { start: { net } } = generate(1, 'lab');
    placeBlueprint(net, makePreset(name, DEFAULT_PRESET_OPTS[name]), { x: 1600, y: 1600, rot: 0, mirror: false, scale });
    const r = routable(net);
    expect(r.ports).toBe(4); // only the four gateways stay open
    expect(r.missing).toEqual([]);
  });

  it('mirrored presets keep right-hand traffic routable', () => {
    const net = new Network();
    placeBlueprint(net, makePreset('cloverleaf', DEFAULT_PRESET_OPTS.cloverleaf), { x: 0, y: 0, rot: 0, mirror: true, scale: 1.2 });
    expect(routable(net).missing).toEqual([]);
  });

  it('joins an existing road and round-trips through capture/export', () => {
    const net = new Network();
    const a = net.addNode(-1000, 0), b = net.addNode(1000, 0);
    net.addSeg(a, b, { type: 'motorway' });
    const { added } = placeBlueprint(net, makePreset('diamond', DEFAULT_PRESET_OPTS.diamond), { x: 0, y: 0, rot: 0, mirror: false, scale: 1 });
    // the motorway was cut at the footprint and its ends reused as ports
    expect(net.adj.get(a)!.length).toBe(1);
    expect(routable(net).missing).toEqual([]);
    const bp = parseBlueprint(JSON.stringify(captureBlueprint(net, added, 'mine')));
    const net2 = new Network();
    placeBlueprint(net2, bp, { x: 0, y: 0, rot: 1, mirror: false, scale: 1 });
    expect(net2.segs.size).toBe(added.length);
    expect(() => parseBlueprint('{"name":"x","nodes":[],"segs":[{"a":1}]}')).toThrow();
  });
});
