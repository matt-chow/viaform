import { describe, expect, it, vi } from 'vitest';
import { Network } from '../game/network';
import type { TransitData } from '../game/types';

// the Game talks to a sim worker; here the worker is a silent stub and the 'ready' message is fed by hand
vi.stubGlobal('Worker', class { onmessage: unknown = null; onerror: unknown = null; postMessage() {} });
const { Game } = await import('../game/client');
const { HOUR, DAY: DAYS } = await import('../sim/sim');

function game(save?: object) {
  const net = new Network();
  const a = net.addNode(0, 0), b = net.addNode(300, 0), c = net.addNode(600, 0), d = net.addNode(2000, 2000), e = net.addNode(2300, 2000);
  const s1 = net.addSeg(a, b, { type: 'collector' }), s2 = net.addSeg(b, c, { type: 'collector' }), far = net.addSeg(d, e, { type: 'collector' });
  const stop = (id: number, seg: number) => ({ id, seg, t: 0.5, name: `S${id}`, terminal: false, parkRide: false });
  const transit: TransitData = { stops: [stop(1, s1), stop(2, s2), stop(3, far)], routes: [], nextId: 4 };
  const g = new Game(1, 'sandbox', 'test', 'test', save as never);
  (g as unknown as { onMsg(m: unknown): void }).onMsg({ type: 'ready', net: net.toData(), transit, zoneType: [], zoneDensity: [], level: [], gateways: [], history: [], labResults: [] });
  return { g, s1, s2 };
}

describe('game client', () => {
  it('finds bus legs along the roads, and an empty leg where there is no road between stops', () => {
    const { g } = game();
    const [ok, none] = g.stopLegs([1, 2, 3]);
    expect(ok.length).toBeGreaterThan(0);
    expect(none).toEqual([]);
  });

  it('undoes stop and route edits in order with road edits', () => {
    const { g, s2 } = game();
    const t = structuredClone(g.transit); t.routes.push({ id: 9, name: 'R', kind: 'local', stops: [1, 2], headway: 600, fleet: 'standard', color: 0, signalPriority: false });
    g.editTransit(t);
    g.net.removeSeg(s2); g.commit(); // also removes stop 2, which was on that road
    expect(g.transit.stops.map((s) => s.id)).toEqual([1, 3]);
    g.undoEdit();
    expect(g.net.segs.has(s2)).toBe(true);
    expect(g.transit.stops.map((s) => s.id)).toEqual([1, 2, 3]); // the demolished road's stop is back
    expect(g.transit.routes.length).toBe(1);
    g.undoEdit();
    expect(g.transit.routes.length).toBe(0);
    g.redoEdit(); g.redoEdit();
    expect(g.transit.routes.length).toBe(1);
    expect(g.net.segs.has(s2)).toBe(false);
  });

  it('keeps typing a name as one undo step', () => {
    const { g } = game();
    for (const name of ['A', 'Ab', 'Abc']) { const t = structuredClone(g.transit); t.stops[0].name = name; g.editTransit(t, 'stop1'); }
    g.undoEdit();
    expect(g.transit.stops[0].name).toBe('S1');
    expect(g.canUndo).toBe(false);
  });

  it('compares a tracked junction over the same hours, after traffic settles, and only for edits near it', () => {
    const { g, s1 } = game();
    const msg = (m: unknown) => (g as unknown as { onMsg(m: unknown): void }).onMsg(m);
    const at = (time: number, delay: number) => {
      msg({ type: 'status', status: { time } });
      const stats = new Float32Array(64 * 6); stats[(s1 * 2) * 6 + 1] = 100; stats[(s1 * 2) * 6 + 4] = delay;
      msg({ type: 'edges', stats, taz: new Float32Array(0), tw: 1 });
    };
    const H = HOUR;
    msg({ type: 'edges', stats: new Float32Array(64 * 6), taz: new Float32Array(0), tw: 1 }); // stats before the first status: must not start the warm-up at time 0
    at(5 * H, 50); g.track(150, 0, 'J'); // the game has just loaded: roads are still filling, so no reading
    expect(Game.compare(g.tracked[0]).beforeN).toBe(0);
    at(8 * H, 30); at(8 * H + 60, 10); at(14 * H, 2); // before: 8 h averages 20, 14 h reads 2
    const far = [...g.net.nodes.values()].find((n) => n.x === 2300)!;
    g.net.moveNode(far.id, 2300, 2010); g.commit(); // a road far away: nothing restarts
    expect(g.tracked[0].changedAt).toBe(null);
    g.net.moveNode([...g.net.nodes.keys()][0], 0, 5); g.commit(); // a road at the junction
    expect(g.tracked[0].changedAt).toBe(14 * H);
    at(14 * H + 60, 99); // still settling: ignored
    expect(Game.compare(g.tracked[0]).afterN).toBe(0);
    at(DAYS + 8 * H, 4); at(DAYS + 8 * H + 30, 6); // next morning
    const c = Game.compare(g.tracked[0]);
    expect(c.hours).toBe(1); // only 8 h is in both, so the quiet 14 h reading stays out of it
    expect(c.same!.before.delay).toBe(20);
    expect(c.same!.after.delay).toBe(5);
    const { g: g2 } = game({ tracked: [...g.tracked, { name: 'old shape', before: { n: 1 } }] });
    expect(g2.tracked.map((t) => t.name)).toEqual(['J']);
  });
});
