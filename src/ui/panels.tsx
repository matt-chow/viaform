// Right-hand inspector (roads, junctions, stops, routes, towns) and the statistics drawer.
import { useState } from 'react';
import { ROAD_SPECS, ROAD_TYPES, defaultUse } from '../game/roads';
import { nodeConnections } from '../game/lanegraph';
import { reverseSeg, splitCarriageways, upgradeSeg, upgraded } from '../game/edit';
import { segCost } from '../game/costs';
import { isWater } from '../game/world';
import { Game, nameHighways, SETTLE as SETTLE_S } from '../game/client';
import type { BusRoute, Control, LaneUse, RouteKind, SegData } from '../game/types';
import { S, update } from './store';
import { commit, roadProps, type Ctx } from './tools';
import { money } from './GameView';

const hex = (c: number) => '#' + c.toString(16).padStart(6, '0');
const USES: LaneUse[] = ['all', 'bus', 'hov', 'closed'];
const USE_LABEL: Record<LaneUse, string> = { all: 'All', bus: 'Bus', hov: 'HOV', closed: 'Closed' };
const compass = (x: number, y: number) => ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'][((Math.round(Math.atan2(y, x) / (Math.PI / 4)) % 8) + 8) % 8];

/** Label an approach/exit edge at a node by the compass direction of its road. */
function edgeLabel(game: Game, node: number, e: number) {
  const s = game.net.segs.get(e >> 1); if (!s) return '?';
  const h = game.net.headingFrom(s.id, node);
  return `${compass(h.x, h.y)} ${s.name ?? ROAD_SPECS[s.type].label.toLowerCase()}`;
}

function Row({ k, children }: { k: string; children: React.ReactNode }) { return <div className="kv"><span>{k}</span><b>{children}</b></div>; }
function Stepper({ value, min, max, step = 1, unit = '', onChange, label }: { value: number; min: number; max: number; step?: number; unit?: string; label: string; onChange: (v: number) => void }) {
  return <span className="stepper"><button aria-label={`Decrease ${label}`} onClick={() => onChange(Math.max(min, +(value - step).toFixed(2)))}>−</button><b>{value}{unit}</b><button aria-label={`Increase ${label}`} onClick={() => onChange(Math.min(max, +(value + step).toFixed(2)))}>+</button></span>;
}

export function Inspector({ ctx }: { ctx: Ctx }) {
  const sel = S.sel, g = ctx.game;
  if (!sel) return null;
  let body: React.ReactNode = null;
  if (S.multi.length > 1) body = <MultiInspector ctx={ctx} />;
  else if (sel.kind === 'seg' && g.net.segs.has(sel.id)) body = <SegInspector ctx={ctx} id={sel.id} />;
  else if (sel.kind === 'node' && g.net.nodes.has(sel.id)) body = <NodeInspector ctx={ctx} id={sel.id} />;
  else if (sel.kind === 'stop') body = <StopInspector ctx={ctx} id={sel.id} />;
  else if (sel.kind === 'route') body = <RouteInspector ctx={ctx} id={sel.id} />;
  else if (sel.kind === 'muni') body = <MuniInspector ctx={ctx} id={sel.id} />;
  if (!body) return null;
  return <aside className="inspector panel"><button className="close ghost" aria-label="Close inspector" onClick={() => update(() => { S.sel = null; S.multi = []; })}>✕</button>{body}</aside>;
}

// ---------------------------------------------------------------- several roads (Shift+click / Shift+drag in Select)
function MultiInspector({ ctx }: { ctx: Ctx }) {
  const net = ctx.game.net, ids = S.multi.filter((id) => net.segs.has(id));
  const len = ids.reduce((a, id) => a + net.length(id), 0);
  const types = [...new Set(ids.map((id) => ROAD_SPECS[net.segs.get(id)!.type].label))];
  const one = ids.filter((id) => { const s = net.segs.get(id)!; return s.lanesF !== s.lanesB; });
  const R = S.road, water = (x: number, y: number) => isWater(ctx.game.world, x, y);
  // what "Rebuild" would do, shown on the button before it is pressed
  const ups = ids.map((id) => [net.segs.get(id)!, upgraded(net.segs.get(id)!, roadProps())] as const).filter(([, u]) => u);
  const upCost = ups.reduce((a, [s, u]) => a + segCost(net, u!, water) - segCost(net, s, water), 0);
  const run = (f: (id: number) => boolean) => { const ch = ids.filter(f); if (ch.length) commit(ctx, ch); else ctx.game.toast('Nothing to change', 'warn'); };
  return (
    <>
      <h3>{ids.length} roads</h3>
      <Row k="Length">{(len / 1000).toFixed(2)} km</Row>
      <Row k="Types">{types.join(', ')}</Row>
      <Row k="Value">{money(ids.reduce((a, id) => a + ctx.game.costOf(id), 0))}</Row>
      <h4>Change all</h4>
      <button className="chip" disabled={!ups.length} title="Uses the type and lanes set in the Roads tool" onClick={() => run((id) => upgradeSeg(net, id, roadProps()))}>⇪ Rebuild as {ROAD_SPECS[R.type].label} · {R.oneWay ? R.lanesF : R.lanesF + R.lanesB} lanes</button>
      <p className="small">{ups.length ? `Changes ${ups.length} of ${ids.length} · ${upCost >= 0 ? money(upCost) : `refund ${money(-upCost * 0.5)}`}` : 'All are already this type and lanes'}</p>
      {one.length > 0 && <button className="chip" onClick={() => run((id) => !!reverseSeg(net, id))}>⇄ Reverse {one.length} one-way / uneven</button>}
      <button className="chip danger" onClick={() => {
        const ends = new Set<number>();
        for (const id of ids) { const s = net.segs.get(id)!; ends.add(s.a); ends.add(s.b); net.removeSeg(id); }
        ends.forEach((n) => net.pruneNode(n)); update(() => { S.multi = []; S.sel = null; }); commit(ctx);
      }}>Demolish {ids.length} roads (Del)</button>
      <p className="small">Shift+click adds or removes a road; Shift+drag adds every road the box touches.</p>
    </>
  );
}

// ---------------------------------------------------------------- road segment
function SegInspector({ ctx, id }: { ctx: Ctx; id: number }) {
  const g = ctx.game, net = g.net, s = net.segs.get(id)!;
  const apply = (f: (s: SegData) => void) => { f(s); net.touchSeg(id); commit(ctx, [id]); };
  const setLanes = (dir: 'F' | 'B', n: number) => apply((s) => {
    if (dir === 'F') { s.lanesF = n; s.useF = [...s.useF.slice(0, n), ...defaultUse(n, s.type).slice(s.useF.length)]; }
    else { s.lanesB = n; s.useB = [...s.useB.slice(0, n), ...defaultUse(n, s.type).slice(s.useB.length)]; }
    for (const nd of [s.a, s.b]) delete net.nodes.get(nd)!.conn; // lane numbers changed
  });
  const e = g.edges, st = (dir: 0 | 1) => {
    if (!e) return null; const k = (id * 2 + dir) * 6; if (k + 5 >= e.stats.length) return null;
    return { speed: e.stats[k], vol: e.stats[k + 1], vc: e.stats[k + 2], trucks: e.stats[k + 3], delay: e.stats[k + 4] };
  };
  const hw = g.highways.find((h) => h.ids.includes(id));
  const [name, setName] = useState(hw?.label ?? '');
  const A = net.nodes.get(s.a)!, B = net.nodes.get(s.b)!;
  const tr = g.traceResult?.edge !== undefined && g.traceResult.edge >> 1 === id ? g.traceResult : null;
  return (
    <>
      <h3><i className="sw" style={{ background: hex(ROAD_SPECS[s.type].color) }} />{s.name ?? ROAD_SPECS[s.type].label}</h3>
      <Row k="Length">{Math.round(net.length(id))} m · {Math.round(A.z)}→{Math.round(B.z)} m high</Row>
      <Row k="Value">{money(g.costOf(id))}</Row>
      {[0, 1].map((d) => { const x = st(d as 0 | 1); if (!x || (d ? s.lanesB : s.lanesF) === 0) return null; return (
        <Row key={d} k={d ? 'Flow ←' : 'Flow →'}>{Math.round(x.vol)} veh/h · {Math.round(x.vc * 100)}% of capacity · {Math.round(x.speed * s.speed)} of {s.speed} km/h</Row>
      ); })}
      <label>Type <select value={s.type} onChange={(ev) => apply((s) => { const t = ev.target.value as SegData['type']; s.type = t; s.speed = ROAD_SPECS[t].speed; s.useF = defaultUse(s.lanesF, t); s.useB = defaultUse(s.lanesB, t); })}>
        {ROAD_TYPES.map((t) => <option key={t} value={t}>{ROAD_SPECS[t].label}</option>)}
      </select></label>
      <Row k="Lanes →"><Stepper label="lanes forward" value={s.lanesF} min={s.lanesB ? 0 : 1} max={6} onChange={(v) => setLanes('F', v)} /></Row>
      <Row k="Lanes ←"><Stepper label="lanes backward" value={s.lanesB} min={s.lanesF ? 0 : 1} max={6} onChange={(v) => setLanes('B', v)} /></Row>
      {s.lanesF > 0 && s.lanesB > 0 && <button className="chip" title="Replace with two one-way roads that rejoin at each end" onClick={() => { const ids = splitCarriageways(net, id); if (!ids) { ctx.game.toast('Too short to split', 'warn'); return; } update(() => { S.sel = null; }); commit(ctx, ids); }}>⇉ Split carriageways</button>}
      {s.lanesF !== s.lanesB && <button className="chip" onClick={() => { if (reverseSeg(net, id)) commit(ctx, [id]); }}>⇄ {s.lanesF && s.lanesB ? 'Swap sides' : 'Reverse direction'}</button>}
      <Row k="Speed limit"><Stepper label="speed limit" value={s.speed} min={20} max={130} step={10} unit=" km/h" onChange={(v) => apply((s) => { s.speed = v; })} /></Row>
      <Row k="Median"><Stepper label="median" value={s.median} min={0} max={20} unit=" m" onChange={(v) => apply((s) => { s.median = v; })} /></Row>
      <Row k="Toll"><Stepper label="toll" value={s.toll} min={0} max={20} step={0.5} onChange={(v) => apply((s) => { s.toll = v; })} /></Row>
      <label className="check"><input type="checkbox" checked={s.shoulder} onChange={(ev) => apply((s) => { s.shoulder = ev.target.checked; })} /> Shoulders</label>
      <label className="check"><input type="checkbox" checked={s.noTrucks} onChange={(ev) => apply((s) => { s.noTrucks = ev.target.checked; })} /> No trucks</label>
      <h4>Lanes <small>(innermost first, click to change use)</small></h4>
      {(['F', 'B'] as const).map((d) => {
        const uses = d === 'F' ? s.useF : s.useB; if (!uses.length) return null;
        return <div key={d} className="lanes"><span>{d === 'F' ? '→' : '←'}</span>{uses.map((u, i) => (
          <button key={i} className={'lane ' + u} title={`Lane ${i + 1}: ${USE_LABEL[u]}`} onClick={() => apply((s) => { const arr = d === 'F' ? s.useF : s.useB; arr[i] = USES[(USES.indexOf(arr[i]) + 1) % USES.length]; })}>{USE_LABEL[u]}</button>
        ))}</div>;
      })}
      {hw && <>
        <h4>Highway name</h4>
        <div className="row"><input value={name} onChange={(ev) => setName(ev.target.value)} aria-label="Highway name" />
          <button className="chip" onClick={() => { const k = 'c' + hw.key; if (name.trim()) net.names[k] = name.trim(); else delete net.names[k]; g.highways = nameHighways(net); net.touchSeg(id); commit(ctx); }}>Rename</button></div>
      </>}
      <h4>Who uses this road?</h4>
      <button className="chip" onClick={() => g.post({ type: 'trace', edge: id * 2 + (s.lanesF ? 0 : 1) })}>Trace routes</button>
      {tr && <p className="small">{tr.paths.length ? `${tr.paths.length} sampled trips shown in purple.` : 'No vehicles on this road right now.'}</p>}
    </>
  );
}

// ---------------------------------------------------------------- junction
function NodeInspector({ ctx, id }: { ctx: Ctx; id: number }) {
  const g = ctx.game, net = g.net, n = net.nodes.get(id)!;
  const info = g.laneGraph().nodes.get(id);
  const apply = (f: () => void) => { f(); net.touchNode(id); commit(ctx, net.adj.get(id) ?? []); };
  const sig = n.signal ?? { phases: null, offset: 0, sync: false, busPriority: false };
  const setSig = (f: (s: typeof sig) => void) => apply(() => { const s = structuredClone(sig); f(s); n.signal = s; });
  const inEdges = info?.inEdges ?? [];
  const [conn, setConn] = useState(false);
  const deg = net.adj.get(id)?.length ?? 0;
  return (
    <>
      <h3>Junction</h3>
      <Row k="Roads">{deg}</Row>
      <Row k="Height"><Stepper label="height" value={Math.round(n.z * 2) / 2} min={-40} max={50} step={1} unit=" m" onChange={(v) => apply(() => { n.z = v; })} /></Row>
      {deg >= 3 && <>
        <label>Control <select value={n.control} onChange={(ev) => apply(() => { n.control = ev.target.value as Control; })}>
          <option value="auto">Automatic{info ? ` (${info.control})` : ''}</option><option value="priority">Priority (yield)</option><option value="stop">All-way stop</option><option value="signal">Traffic signals</option><option value="none">Uncontrolled</option>
        </select></label>
        {info?.control === 'signal' && <>
          <label className="check"><input type="checkbox" checked={sig.sync} onChange={(ev) => setSig((s) => { s.sync = ev.target.checked; })} /> Coordinated fixed cycle</label>
          {sig.sync && <Row k="Offset"><Stepper label="offset" value={sig.offset} min={0} max={120} step={5} unit=" s" onChange={(v) => setSig((s) => { s.offset = v; })} /></Row>}
          <label className="check"><input type="checkbox" checked={sig.busPriority} onChange={(ev) => setSig((s) => { s.busPriority = ev.target.checked; })} /> Bus signal priority</label>
          <label className="check"><input type="checkbox" checked={!!sig.phases} onChange={(ev) => setSig((s) => {
            s.phases = ev.target.checked ? (info.phases.length ? info.phases : inEdges.map((e) => [e])).map((edges, i) => ({ edges: [...edges], green: Math.round(info.greens[i] ?? 20) })) : null;
          })} /> Manual phases</label>
          {sig.phases?.map((p, pi) => (
            <div key={pi} className="phase">
              <div className="row"><b>Phase {pi + 1}</b><Stepper label={`phase ${pi + 1} green`} value={p.green} min={5} max={90} step={5} unit=" s" onChange={(v) => setSig((s) => { s.phases![pi].green = v; })} />
                <button className="ghost" aria-label={`Remove phase ${pi + 1}`} disabled={sig.phases!.length < 2} onClick={() => setSig((s) => { s.phases!.splice(pi, 1); })}>✕</button></div>
              <div className="chips">{inEdges.map((e) => (
                <button key={e} className={p.edges.includes(e) ? 'chip on' : 'chip'} onClick={() => setSig((s) => { const E = s.phases![pi].edges; const k = E.indexOf(e); if (k >= 0) E.splice(k, 1); else E.push(e); })}>{edgeLabel(g, id, e)}</button>
              ))}</div>
            </div>
          ))}
          {sig.phases && <button className="chip" onClick={() => setSig((s) => { s.phases!.push({ edges: [], green: 20 }); })}>+ Add phase</button>}
        </>}
        <label className="check"><input type="checkbox" checked={!!n.meter} onChange={(ev) => apply(() => { n.meter = ev.target.checked; })} /> Ramp metering (minor approaches)</label>
        <button className="chip" onClick={() => setConn(!conn)}>{conn ? 'Hide' : 'Edit'} lane connections{n.conn ? ' (custom)' : ''}</button>
        {conn && <ConnEditor ctx={ctx} id={id} />}
      </>}
      <p className="small">Drag to move · drop onto another junction to join · Del removes</p>
    </>
  );
}

function ConnEditor({ ctx, id }: { ctx: Ctx; id: number }) {
  const g = ctx.game, net = g.net, n = net.nodes.get(id)!;
  const cur = nodeConnections(net, id);
  const lanesOf = (e: number) => { const s = net.segs.get(e >> 1)!; return e & 1 ? s.lanesB : s.lanesF; };
  const ins: number[] = [], outs: number[] = [];
  for (const sid of net.adj.get(id) ?? []) {
    const s = net.segs.get(sid)!;
    // edge a→b (dir 0) enters at b; b→a (dir 1) enters at a
    if (s.b === id && s.lanesF) ins.push(sid * 2); if (s.a === id && s.lanesB) ins.push(sid * 2 + 1);
    if (s.a === id && s.lanesF) outs.push(sid * 2); if (s.b === id && s.lanesB) outs.push(sid * 2 + 1);
  }
  const has = (ie: number, il: number, oe: number) => cur.some((c) => c[0] === ie && c[1] === il && c[2] === oe);
  const toggle = (ie: number, il: number, oe: number) => {
    let next = cur.map((c) => [...c] as [number, number, number, number]);
    if (has(ie, il, oe)) next = next.filter((c) => !(c[0] === ie && c[1] === il && c[2] === oe));
    else { const no = lanesOf(oe); next.push([ie, il, oe, Math.min(no - 1, Math.max(0, il))]); }
    n.conn = next; net.touchNode(id); commit(ctx);
  };
  return (
    <div className="conn">
      {ins.map((ie) => (
        <div key={ie}>
          <b>From {edgeLabel(g, id, ie)}</b>
          {Array.from({ length: lanesOf(ie) }, (_, il) => (
            <div key={il} className="row"><span className="small">lane {il + 1}</span>
              {outs.filter((oe) => oe >> 1 !== ie >> 1).map((oe) => <button key={oe} className={has(ie, il, oe) ? 'chip on' : 'chip'} onClick={() => toggle(ie, il, oe)}>→ {edgeLabel(g, id, oe)}</button>)}
            </div>
          ))}
        </div>
      ))}
      {n.conn && <button className="chip" onClick={() => { delete n.conn; net.touchNode(id); commit(ctx); }}>Reset to automatic</button>}
    </div>
  );
}

// ---------------------------------------------------------------- transit
function StopInspector({ ctx, id }: { ctx: Ctx; id: number }) {
  const g = ctx.game, stop = g.transit.stops.find((s) => s.id === id);
  if (!stop) return null;
  const set = (f: (t: typeof g.transit) => void, key = '') => { const t = structuredClone(g.transit); f(t); g.editTransit(t, key); };
  const routes = g.transit.routes.filter((r) => r.stops.includes(id));
  return (
    <>
      <h3>Stop</h3>
      <label>Name <input value={stop.name} onChange={(ev) => set((t) => { t.stops.find((s) => s.id === id)!.name = ev.target.value; }, `stop${id}`)} /></label>
      <label className="check"><input type="checkbox" checked={stop.terminal} onChange={(ev) => set((t) => { t.stops.find((s) => s.id === id)!.terminal = ev.target.checked; })} /> Terminal (faster boarding, transfers)</label>
      <label className="check"><input type="checkbox" checked={stop.parkRide} onChange={(ev) => set((t) => { t.stops.find((s) => s.id === id)!.parkRide = ev.target.checked; })} /> Park &amp; ride</label>
      <h4>Routes</h4>
      {routes.length ? <ul className="list">{routes.map((r) => <li key={r.id}><button className="linkish" onClick={() => update(() => { S.sel = { kind: 'route', id: r.id }; })}><i className="sw" style={{ background: hex(r.color) }} />{r.name}</button></li>)}</ul> : <p className="small">No routes yet. Use the transit tool's "Draw route".</p>}
      <button className="chip danger" onClick={() => { set((t) => { t.stops = t.stops.filter((s) => s.id !== id); t.routes.forEach((r) => { r.stops = r.stops.filter((x) => x !== id); }); }); update(() => { S.sel = null; }); }}>Remove stop</button>
    </>
  );
}

const KINDS: { id: RouteKind; label: string }[] = [{ id: 'local', label: 'Local' }, { id: 'express', label: 'Express' }, { id: 'intercity', label: 'Intercity' }, { id: 'brt', label: 'BRT' }];
function RouteInspector({ ctx, id }: { ctx: Ctx; id: number }) {
  const g = ctx.game, r = g.transit.routes.find((x) => x.id === id);
  if (!r) return null;
  const set = (f: (x: BusRoute) => void, key = '') => { const t = structuredClone(g.transit); f(t.routes.find((x) => x.id === id)!); g.editTransit(t, key); };
  const riders = g.status?.riders.find(([rid]) => rid === id)?.[1] ?? 0;
  const stops = new Map(g.transit.stops.map((s) => [s.id, s]));
  return (
    <>
      <h3><i className="sw" style={{ background: hex(r.color) }} />{r.name}</h3>
      <Row k="Riders (last hour)">{Math.round(riders)}</Row>
      <label>Name <input value={r.name} onChange={(ev) => set((x) => { x.name = ev.target.value; }, `route${id}`)} /></label>
      <label>Service <select value={r.kind} onChange={(ev) => set((x) => { x.kind = ev.target.value as RouteKind; })}>{KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</select></label>
      <label>Vehicles <select value={r.fleet} onChange={(ev) => set((x) => { x.fleet = ev.target.value as BusRoute['fleet']; })}><option value="standard">Standard bus</option><option value="articulated">Articulated</option><option value="coach">Coach</option></select></label>
      <Row k="Every"><Stepper label="headway" value={Math.round(r.headway / 60)} min={2} max={60} unit=" min" onChange={(v) => set((x) => { x.headway = v * 60; })} /></Row>
      <label className="check"><input type="checkbox" checked={r.signalPriority} onChange={(ev) => set((x) => { x.signalPriority = ev.target.checked; })} /> Signal priority</label>
      <h4>Stops</h4>
      <ol className="list">{r.stops.map((sid, i) => <li key={i}>{stops.get(sid)?.name ?? '—'}</li>)}</ol>
      <button className="chip danger" onClick={() => { const t = structuredClone(g.transit); t.routes = t.routes.filter((x) => x.id !== id); g.editTransit(t); update(() => { S.sel = null; }); }}>Delete route</button>
    </>
  );
}

function MuniInspector({ ctx, id }: { ctx: Ctx; id: number }) {
  const g = ctx.game, m = g.world.munis[id], st = g.status?.munis[id];
  if (!m) return null;
  return (
    <>
      <h3>{m.name}</h3>
      <Row k="Population">{(st?.pop ?? 0).toLocaleString()}</Row>
      <Row k="Jobs">{(st?.jobs ?? 0).toLocaleString()}</Row>
      <Row k="Buildings grown">{st ? st.growth.toLocaleString() : '—'}</Row>
    </>
  );
}

// ---------------------------------------------------------------- statistics
function Chart({ label, values, color, fmt = (v) => Math.round(v).toLocaleString() }: { label: string; values: number[]; color: string; fmt?: (v: number) => string }) {
  const W = 220, H = 44;
  if (values.length < 2) return <div className="chart"><span>{label}</span><em>collecting…</em></div>;
  const lo = Math.min(...values), hi = Math.max(...values), k = hi - lo || 1;
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${((i / (values.length - 1)) * W).toFixed(1)},${(H - ((v - lo) / k) * (H - 4) - 2).toFixed(1)}`).join('');
  return (
    <div className="chart"><span>{label} <b>{fmt(values[values.length - 1])}</b></span>
      <svg width={W} height={H} role="img" aria-label={`${label} history`}><path d={d} fill="none" stroke={color} strokeWidth="1.5" /></svg>
    </div>
  );
}

/** More than half as much again, or a third less: the delay change says as much about demand as about the roads. */
const unlike = (before: number, after: number) => after > before * 1.5 || after < before / 1.5;

function Opportunities({ g, go }: { g: Game; go: (x: number, y: number) => void }) {
  const st = g.status;
  return (
    <>
      <p className="small">Optional. Track a slow junction, rebuild the roads there, and compare average traffic before and after.</p>
      <h4>Slowest junctions</h4>
      <ol className="list">
        {(st?.bottlenecks ?? []).slice(0, 6).map((b) => (
          <li key={b.edge} className="row">
            <button className="linkish grow" onClick={() => { const n = g.net.nodes.get(b.node); if (n) go(n.x, n.y); if (g.net.segs.has(b.edge >> 1)) update(() => { S.sel = { kind: 'seg', id: b.edge >> 1 }; }); }}>{b.name} · {Math.round(b.delay)} s · {Math.round(b.flow)} veh/h</button>
            <button className="chip" onClick={() => { const n = g.net.nodes.get(b.node); if (n) g.track(n.x, n.y, b.name); }} title="Average the traffic here until your next road edit, then compare with the average after it">Track</button>
          </li>
        ))}
        {!st?.bottlenecks.length && <li className="small">Traffic is flowing freely.</li>}
      </ol>
      {g.tracked.length > 0 && <h4>Before → after (averages)</h4>}
      <ul className="list">
        {g.tracked.map((t, i) => {
          const c = Game.compare(t), b = c.before, settling = t.changedAt !== null && (st?.time ?? 0) - t.changedAt < SETTLE_S;
          return (
            <li key={i} className="row">
              <button className="linkish grow tracked" onClick={() => go(t.x, t.y)}>
                <b>{t.name}</b>
                {c.same ? <span>delay {Math.round(c.same.before.delay)} → <b className={c.same.after.delay < c.same.before.delay ? 'good' : 'bad'}>{Math.round(c.same.after.delay)} s</b> · {Math.round(c.same.before.flow)} → {Math.round(c.same.after.flow)} veh/h · same {c.hours} h of the day{unlike(c.same.before.flow, c.same.after.flow) ? ' · traffic volume changed a lot, so not like for like' : ''}{settling ? ' · settling after your edit' : ''}</span>
                  : !b ? <span>waiting for traffic…</span>
                  : <span>before: {Math.round(b.delay)} s · {Math.round(b.flow)} veh/h · {c.beforeN} readings · {t.changedAt === null ? 'change the roads here to compare' : settling ? 'traffic settling after your edit…' : 'after: waiting for an hour of the day "before" covers'}</span>}
              </button>
              <button className="ghost" aria-label={`Stop tracking ${t.name}`} onClick={() => g.untrack(i)}>✕</button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function StatsPanel({ ctx, onClose }: { ctx: Ctx; onClose: () => void }) {
  const g = ctx.game, st = g.status, H = g.history.slice(-96);
  const [tab, setTab] = useState<'trend' | 'plan' | 'towns' | 'lab' | 'options'>(g.mode === 'lab' ? 'lab' : 'trend');
  const [label, setLabel] = useState('Design A');
  const [level, setLevel] = useState(1);
  const go = (x: number, y: number) => ctx.r.lookAt(x, y, Math.max(ctx.r.cam.scale, 1.2));
  return (
    <aside className="stats panel">
      <div className="tabs" role="tablist">
        {(['trend', 'plan', 'towns', 'lab', 'options'] as const).map((t) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{{ trend: 'Trends', plan: 'Plan', towns: 'Towns', lab: 'Lab', options: 'Options' }[t]}</button>)}
        <span className="grow" /><button className="ghost" aria-label="Close statistics" onClick={onClose}>✕</button>
      </div>
      {tab === 'trend' && <>
        {st && <div className="kvs">
          <div className="kv"><span>Vehicles</span><b>{st.vehicles.toLocaleString()}</b></div>
          <div className="kv"><span>Transit share</span><b>{Math.round(st.transitShare * 100)}%</b></div>
          {!g.unlimited && <div className="kv"><span>Hourly net</span><b>{money(st.income.tax + st.income.tolls + st.income.fares + st.income.grants - st.income.maint - st.income.ops)}</b></div>}
          <div className="kv"><span>Sim step</span><b>{st.tickMs.toFixed(1)} ms</b></div>
        </div>}
        <Chart label="Population" values={H.map((h) => h.pop)} color="#4f8a5b" />
        <Chart label="Trips / hour" values={H.map((h) => h.trips)} color="#6a9cf0" />
        <Chart label="Speed vs limit" values={H.map((h) => h.speed * 100)} color="#3fd0b0" fmt={(v) => `${Math.round(v)}%`} />
        <Chart label="Avg delay" values={H.map((h) => h.delay)} color="#e0566e" fmt={(v) => `${Math.round(v)} s`} />
        <Chart label="Transit riders" values={H.map((h) => h.transit)} color="#e0a040" />
        {!g.unlimited && <Chart label="Funds" values={H.map((h) => h.money)} color="#b3a36a" fmt={money} />}
      </>}
      {tab === 'plan' && <Opportunities g={g} go={go} />}
      {tab === 'towns' && <ul className="list">
        {g.world.munis.map((m, i) => (
          <li key={m.id}><button className="linkish" onClick={() => { go(m.x, m.y); update(() => { S.sel = { kind: 'muni', id: i }; }); }}>
            <b>{m.name}</b> · {(st?.munis[i]?.pop ?? 0).toLocaleString()} people · {(st?.munis[i]?.jobs ?? 0).toLocaleString()} jobs
          </button></li>
        ))}
      </ul>}
      {tab === 'lab' && <>
        {g.mode !== 'lab' ? <p className="small">Stress tests run in Interchange Laboratory mode.</p> : <>
          <p className="small">Feeds identical seeded traffic through the four gateways for six game hours, ramping from 40% to 140% of the chosen level.</p>
          <div className="row"><input value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Test label" />
            <select value={level} onChange={(e) => setLevel(+e.target.value)} aria-label="Demand level">{[0.5, 1, 1.5, 2, 3].map((l) => <option key={l} value={l}>{l}× demand</option>)}</select>
            <button className="primary" disabled={!!st?.lab} onClick={() => { g.post({ type: 'lab', label: label.trim() || 'Test', level }); g.setSpeed(3); }}>Run</button></div>
          {st?.lab && <div className="progress"><i style={{ width: `${st.lab.progress * 100}%` }} /><span>{st.lab.label}: stage {st.lab.stage + 1}/6</span></div>}
          {g.labResults.length > 0 && <LabTable results={g.labResults} />}
        </>}
      </>}
      {tab === 'options' && st && <>
        {(['accidents', 'roadworks', 'events', 'autoZone'] as const).map((k) => (
          <label key={k} className="check"><input type="checkbox" checked={st.settings[k]} onChange={(e) => g.setSettings({ ...st.settings, [k]: e.target.checked })} /> {{ accidents: 'Accidents', roadworks: 'Roadworks', events: 'Special events', autoZone: 'Towns zone land by themselves' }[k]}</label>
        ))}
      </>}
    </aside>
  );
}

function LabTable({ results }: { results: { label: string; level: number; throughput: number; demand: number; delay: number; backlog: number }[] }) {
  const best = Math.max(...results.map((r) => r.throughput / (r.demand || 1)));
  return (
    <table className="lab">
      <thead><tr><th>Test</th><th>Level</th><th>Served</th><th>Delay</th><th>Left over</th></tr></thead>
      <tbody>{results.map((r, i) => {
        const share = r.throughput / (r.demand || 1);
        return <tr key={i}><td>{r.label}</td><td>{r.level}×</td><td><span className="bar"><i style={{ width: `${share * 100}%`, background: share === best ? '#3fd0b0' : '#6a7382' }} /></span>{Math.round(share * 100)}%</td><td>{Math.round(r.delay)} s</td><td>{r.backlog}</td></tr>;
      })}</tbody>
    </table>
  );
}
