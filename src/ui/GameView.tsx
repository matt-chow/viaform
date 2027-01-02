import { useEffect, useReducer, useRef, useState } from 'react';
import { Game } from '../game/client';
import { Renderer, type Overlay } from '../render/renderer';
import { ROAD_SPECS, ROAD_TYPES } from '../game/roads';
import { ZONE_COLORS, ZONE_NAMES } from '../game/types';
import { PRESETS, PRESET_LABELS, DEFAULT_PRESET_OPTS, makePreset, type PresetName } from '../game/presets';
import { captureBlueprint, parseBlueprint, type Blueprint } from '../game/blueprint';
import { deleteBlueprint, listBlueprints, saveBlueprint } from '../game/storage';
import { DAY, HOUR } from '../sim/sim';
import { S, update, useStore, type ToolName } from './store';
import { makeTool, type Ctx } from './tools';
import { Inspector, StatsPanel } from './panels';
import { BlueprintDiagram, CrossSection, Icon } from './visuals';
import type { Session } from './App';

const hex = (c: number) => '#' + c.toString(16).padStart(6, '0');
export const money = (v: number) => (Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v / 1e3)}k`);
export const clock = (t: number) => {
  const d = Math.floor(t / DAY) + 1, h = Math.floor((t % DAY) / HOUR), m = Math.floor(((t % HOUR) / HOUR) * 60);
  return `Day ${d} · ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

/** Bottom toolbar, in shortcut-key order: each category is one tool; its sub-options sit in a strip above the bar. */
const CATS: { id: ToolName; label: string; key: string; icon: string; tip: string }[] = [
  { id: 'select', label: 'Select', key: '1', icon: 'select', tip: 'Inspect and edit: drag junctions and curve handles, Shift+click or Shift+drag to select several roads' },
  { id: 'road', label: 'Roads', key: '2', icon: 'road', tip: 'Draw roads, ramps, bridges and tunnels; upgrade roads in place' },
  { id: 'interchange', label: 'Interchanges', key: '3', icon: 'interchange', tip: 'Place interchange presets and your blueprints' },
  { id: 'bulldoze', label: 'Demolish', key: '4', icon: 'bulldoze', tip: 'Remove roads' },
  { id: 'zone', label: 'Zoning', key: '5', icon: 'zone', tip: 'Paint residential, commercial, industrial and office zones' },
  { id: 'transit', label: 'Transit', key: '6', icon: 'transit', tip: 'Bus stops and routes' },
  { id: 'traffic', label: 'Traffic', key: '8', icon: 'traffic', tip: 'Junction control, signal timing and lane connections' },
  { id: 'terrain', label: 'Terrain', key: '9', icon: 'terrain', tip: 'Raise, lower and flatten the ground' },
];
const TOOL_KEYS: Record<string, ToolName> = { ...Object.fromEntries(CATS.map((c) => [c.key, c.id])), '7': 'capture', u: 'upgrade' };
const OVERLAYS: { id: Overlay; label: string }[] = [
  { id: 'none', label: 'None' }, { id: 'congestion', label: 'Congestion' }, { id: 'speed', label: 'Speed' }, { id: 'capacity', label: 'Capacity use' },
  { id: 'volume', label: 'Traffic volume' }, { id: 'demand', label: 'Travel demand' }, { id: 'access', label: 'Accessibility' }, { id: 'ridership', label: 'Ridership' }, { id: 'freight', label: 'Freight' },
];
const LAYERS = ['Tunnels', 'Ground', 'Deck 1', 'Deck 2', 'Deck 3', 'Deck 4'];

export function GameView({ session, onExit }: { session: Session; onExit: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [, force] = useReducer((x: number) => x + 1, 0);
  const [stats, setStats] = useState(false);
  const [view, setView] = useState(false);
  useStore();

  useEffect(() => {
    const game = new Game(session.seed, session.mode, session.slot, session.name, session.save);
    const r = new Renderer();
    let alive = true;
    const off = game.on(force);
    r.init(host.current!, game).then(() => {
      if (!alive) return;
      const W = game.world; r.fitBox(0, 0, W.size, W.size, true); // whole region in the space between the bars
      const c = { game, r }; setCtx(c);
      if (import.meta.env.DEV) (window as unknown as { viaform: Ctx }).viaform = c; // console debugging
      update(() => { S.tool = 'select'; S.sel = null; S.capture = null; });
      r.tool = makeTool('select', c);
      const gfx = localStorage.getItem('viaform.gfx');
      if (gfx === 'realistic' || gfx === 'photo') r.setGraphics(gfx);
    });
    // autosave every 2 minutes; a failure is reported, never silent
    const auto = setInterval(() => { if (game.ready) game.save().catch((e) => game.toast(`Autosave failed: ${e?.message ?? e}`, 'warn')); }, 120_000);
    // a hot reload reruns this effect with the same session: reopen the latest save, not the one the session started from
    return () => { alive = false; clearInterval(auto); off(); r.destroy(); game.dispose(); if (game.latest) session.save = game.latest; };
  }, [session]);

  const setTool = (t: ToolName) => { if (!ctx) return; update(() => { S.tool = t; }); ctx.r.tool = makeTool(t, ctx); };

  // keyboard shortcuts that are not tool-specific
  useEffect(() => {
    if (!ctx) return;
    const kd = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.('input,textarea,select')) return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); update(() => { S.warnings = []; }); e.shiftKey ? ctx.game.redoEdit() : ctx.game.undoEdit(); return; }
      if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); update(() => { S.warnings = []; }); ctx.game.redoEdit(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Esc steps back: the tool cancels its current action first (and swallows the key); then leave the tool; then clear the selection
      if (e.key === 'Escape' && !e.defaultPrevented) { if (S.tool !== 'select') setTool('select'); else update(() => { S.sel = null; S.multi = []; }); return; }
      const t = TOOL_KEYS[e.key]; if (t) { setTool(t); return; }
      if (e.key === ' ') { e.preventDefault(); const sp = ctx.game.status?.speed ?? 1; ctx.game.setSpeed(sp ? 0 : 1); }
      if (e.key === 'Home') { const W = ctx.game.world; fitFree(ctx.r, 0, 0, W.size, W.size); return; }
      if (k === 'e') { ctx.r.view.exploded = !ctx.r.view.exploded; force(); }
    };
    addEventListener('keydown', kd);
    return () => removeEventListener('keydown', kd);
  }, [ctx]);

  // mirror the selection into the renderer's highlight
  useEffect(() => {
    if (!ctx) return;
    const sel = S.sel;
    ctx.r.view.selected = { segs: S.multi.length ? S.multi : sel?.kind === 'seg' ? [sel.id] : S.capture ?? [], nodes: sel?.kind === 'node' ? [sel.id] : [] };
  });

  const game = ctx?.game, st = game?.status;
  return (
    <div className="game">
      <div ref={host} className="map" style={{ cursor: ctx?.r.tool?.cursor ?? 'default' }} />
      {!game?.ready && <div className="loading">Generating region…</div>}
      {ctx && game?.ready && <>
        <header className="topbar">
          <button className="ghost" onClick={async () => { try { await game.save(); } catch { /* reported below */ } onExit(); }} title="Save and return to menu">☰</button>
          <span className="title">{session.name}</span>
          <span className="stat" title="Funds">{game.unlimited ? '∞' : money(st?.money ?? 0)}</span>
          <span className="stat">{clock(st?.time ?? 0)}</span>
          <span className="stat" title="Population / jobs">👥 {(st?.pop ?? 0).toLocaleString()} · ⚒ {(st?.jobs ?? 0).toLocaleString()}</span>
          {st && session.mode !== 'lab' && <Demand d={st.demand} />}
          <span className="grow" />
          <select className="goto" aria-label="Go to" value="" onChange={(e) => {
            const v = e.target.value, W = game.world; e.target.blur(); // keep keyboard shortcuts working
            if (v === 'all') fitFree(ctx.r, 0, 0, W.size, W.size);
            else { const m = W.munis[+v]; if (m) { update(() => { S.sel = { kind: 'muni', id: +v }; }); requestAnimationFrame(() => fitFree(ctx.r, m.x - 900, m.y - 900, m.x + 900, m.y + 900)); } } // after the town inspector has opened
          }}>
            <option value="" disabled>Go to…</option>
            <option value="all">Whole region (Home)</option>
            {game.world.munis.map((m, i) => <option key={m.id} value={i}>{m.name}</option>)}
          </select>
          <div className="speeds" role="group" aria-label="Simulation speed">
            {['❚❚', '▶', '▶▶', '▶▶▶'].map((l, i) => <button key={i} aria-pressed={st?.speed === i} className={st?.speed === i ? 'on' : ''} onClick={() => game.setSpeed(i)}>{l}</button>)}
          </div>
          <button className="ghost icon" disabled={!game.canUndo} onClick={() => { update(() => { S.warnings = []; }); game.undoEdit(); }} title="Undo (Ctrl+Z)" aria-label="Undo"><Icon name="undo" size={18} /></button>
          <button className="ghost icon" disabled={!game.canRedo} onClick={() => { update(() => { S.warnings = []; }); game.redoEdit(); }} title="Redo (Ctrl+Y)" aria-label="Redo"><Icon name="redo" size={18} /></button>
          <button className="ghost" onClick={() => game.save().then(() => game.toast('Saved')).catch((e) => game.toast(`Save failed: ${e?.message ?? e}`, 'warn'))}>Save</button>
          <button className={stats ? 'ghost on' : 'ghost'} aria-pressed={stats} onClick={() => setStats(!stats)}><Icon name="stats" size={16} /> Stats</button>
        </header>
        <div className="hud">
          <div className="hud-left"><ToolOptions ctx={ctx} /></div>
          <div className="hud-mid"><div className="toasts" aria-live="polite">{game.toasts.slice(-4).map((t) => <Toast key={t.id} text={t.text} kind={t.kind} at={t.at} onDone={force} />)}</div></div>
          <div className="hud-right"><Inspector ctx={ctx} />{stats && <StatsPanel ctx={ctx} onClose={() => setStats(false)} />}</div>
          <div className="dock">
            <Warnings />
            {S.hint && <div className="hint" aria-live="polite">{S.hint}</div>}
            <SubBar ctx={ctx} setTool={setTool} />
            <nav className="toolbar" aria-label="Tools">
              {CATS.map((t) => {
                const on = S.tool === t.id || (t.id === 'interchange' && S.tool === 'capture') || (t.id === 'road' && S.tool === 'upgrade');
                return <button key={t.id} className={on ? 'tool on' : 'tool'} aria-pressed={on} title={`${t.tip} (${t.key})`} onClick={() => setTool(t.id)}><Icon name={t.icon} />{t.label}<kbd>{t.key}</kbd></button>;
              })}
              <span className="sep" />
              <div className="viewwrap">
                <button className={view ? 'tool on' : 'tool'} aria-pressed={view} aria-expanded={view} title="Overlays, layers and graphics" onClick={() => setView(!view)}><Icon name="view" />View</button>
                {view && <ViewControls ctx={ctx} onChange={force} />}
              </div>
            </nav>
          </div>
        </div>
        <Readout host={host} />
      </>}
    </div>
  );
}

/** The active category's main choices, one click each. */
function SubBar({ ctx, setTool }: { ctx: Ctx; setTool: (t: ToolName) => void }) {
  const R = S.road, ic = S.ic;
  let items: { key: string; label: string; on: boolean; color?: string; pic?: React.ReactNode; tip?: string; pick: () => void }[] = [];
  switch (S.tool) {
    case 'road': case 'upgrade': items = [
      { key: 'draw', label: 'Draw', pic: <Icon name="draw" />, on: S.tool === 'road', pick: () => setTool('road'), tip: 'Draw new roads (2)' },
      { key: 'upg', label: 'Upgrade', pic: <Icon name="upgrade" />, on: S.tool === 'upgrade', pick: () => setTool('upgrade'), tip: 'Click or drag along roads to rebuild them as the selected type and lanes (U)' },
      { key: 'sep', label: '', on: false, pick: () => {} },
      ...ROAD_TYPES.map((t) => ({ key: t, label: ROAD_SPECS[t].label, on: R.type === t, pic: <CrossSection type={t} lanesF={ROAD_SPECS[t].lanesF} lanesB={ROAD_SPECS[t].lanesB} />, pick: () => update(() => { R.type = t; R.lanesF = ROAD_SPECS[t].lanesF; R.lanesB = ROAD_SPECS[t].lanesB; R.oneWay = false; }) }))]; break;
    case 'interchange': case 'capture':
      items = [...PRESETS.map((p) => ({ key: p, label: PRESET_LABELS[p], on: S.tool === 'interchange' && ic.preset === p, pic: <BlueprintDiagram bp={presetThumb(p)} size={46} />, pick: () => { update(() => { ic.preset = p; ic.bp = null; ic.opts = { ...DEFAULT_PRESET_OPTS[p] }; }); if (S.tool !== 'interchange') setTool('interchange'); } })),
        { key: 'sep', label: '', on: false, pick: () => {} },
        { key: 'cap', label: 'Capture', pic: <Icon name="capture" />, on: S.tool === 'capture', pick: () => setTool('capture'), tip: 'Drag a box around roads to save them as a blueprint (7)' }];
      break;
    case 'zone': items = ZONE_NAMES.map((n, i) => ({ key: n, label: n, on: S.zone.zone === i, color: i ? hex(ZONE_COLORS[i]) : '#888', pick: () => update(() => { S.zone.zone = i; }) })); break;
    case 'terrain': items = (['raise', 'lower', 'flatten'] as const).map((m) => ({ key: m, label: m[0].toUpperCase() + m.slice(1), on: S.terrain.mode === m, pick: () => update(() => { S.terrain.mode = m; }) })); break;
    case 'transit': items = [
      { key: 'stop', label: 'Place stops', on: S.transit.mode === 'stop', pick: () => update(() => { S.transit.mode = 'stop'; S.transit.draft = []; }) },
      { key: 'route', label: 'Draw route', on: S.transit.mode === 'route', pick: () => update(() => { S.transit.mode = 'route'; }) }]; break;
  }
  void ctx;
  if (!items.length) return null;
  return (
    <div className="subbar" role="toolbar">
      {items.map((i) => i.key === 'sep' ? <span key={i.key} className="sep" /> : i.pic
        ? <button key={i.key} className={i.on ? 'card on' : 'card'} aria-pressed={i.on} title={i.tip ?? i.label} onClick={i.pick}>{i.pic}<span>{i.label}</span></button>
        : <button key={i.key} className={i.on ? 'chip on' : 'chip'} aria-pressed={i.on} onClick={i.pick}>{i.color && <i className="sw" style={{ background: i.color }} />}{i.label}</button>)}
    </div>
  );
}

const thumbs = new Map<PresetName, Blueprint>();
/** Preset geometry at default options, for toolbar diagrams. */
const presetThumb = (p: PresetName) => { let b = thumbs.get(p); if (!b) thumbs.set(p, (b = makePreset(p, DEFAULT_PRESET_OPTS[p]))); return b; };

/** Building readout that follows the cursor (positioned directly, no re-render per mouse move). */
function Readout({ host }: { host: React.RefObject<HTMLDivElement | null> }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const h = host.current; if (!h) return;
    // only shown while the pointer is over the map, so it never sits at the corner before the first move
    const mv = (e: PointerEvent) => { if (el.current) { el.current.style.transform = `translate(${e.clientX + 18}px, ${e.clientY + 14}px)`; el.current.style.visibility = 'visible'; } };
    const out = () => { if (el.current) el.current.style.visibility = 'hidden'; };
    h.addEventListener('pointermove', mv); h.addEventListener('pointerleave', out);
    return () => { h.removeEventListener('pointermove', mv); h.removeEventListener('pointerleave', out); };
  }, [host]);
  const r = S.readout;
  return <div ref={el} className={'readout ' + (r?.state ?? '')} hidden={!r} style={{ visibility: 'hidden' }}>{r?.lines.map((l) => <div key={l}>{l}</div>)}</div>;
}

/** Compact warnings: the first one, expandable to all. */
function Warnings() {
  const [open, setOpen] = useState(false);
  const w = S.warnings;
  if (!w.length) return null;
  return (
    <div className="warnbox panel" role="status">
      <button className="linkish" aria-expanded={open} onClick={() => setOpen(!open)}>⚠ {w[0]}{w.length > 1 && <em> +{w.length - 1} {open ? '▾' : '▸'}</em>}</button>
      {open && <ul>{w.slice(1).map((x) => <li key={x}>{x}</li>)}</ul>}
    </div>
  );
}

function Toast({ text, kind, at, onDone }: { text: string; kind: string; at: number; onDone: () => void }) {
  const age = performance.now() - at;
  useEffect(() => { const t = setTimeout(onDone, Math.max(0, 6000 - age) + 50); return () => clearTimeout(t); }, []);
  if (age > 6000) return null;
  return <div className={'toast ' + kind}>{text}</div>;
}

function Demand({ d }: { d: { res: number; com: number; ind: number; off: number } }) {
  const bars: [string, number, number][] = [['R', d.res, ZONE_COLORS[1]], ['C', d.com, ZONE_COLORS[2]], ['I', d.ind, ZONE_COLORS[3]], ['O', d.off, ZONE_COLORS[4]]];
  return (
    <span className="demand" title="Zone demand (positive: wants more of this zone)">
      {bars.map(([k, v, c]) => (
        <span key={k} className="dbar"><i style={{ height: `${Math.min(1, Math.abs(v)) * 100}%`, background: v >= 0 ? hex(c) : '#555', opacity: v >= 0 ? 1 : 0.5 }} /><b>{k}</b></span>
      ))}
    </span>
  );
}

function ViewControls({ ctx, onChange }: { ctx: Ctx; onChange: () => void }) {
  const v = ctx.r.view;
  const set = (f: () => void) => { f(); onChange(); };
  return (
    <div className="viewctl panel">
      <label>Graphics <select value={ctx.r.gfx} onChange={(e) => { const m = e.target.value as typeof ctx.r.gfx; localStorage.setItem('viaform.gfx', m); ctx.r.setGraphics(m).then(onChange); onChange(); }}>
        <option value="fast">Fast</option><option value="realistic">Realistic (slower)</option><option value="photo">Photography (all loaded, slowest)</option>
      </select></label>
      <label>Overlay <select value={v.overlay} onChange={(e) => set(() => { v.overlay = e.target.value as Overlay; })}>{OVERLAYS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></label>
      <label>Layer <select value={v.layer ?? ''} onChange={(e) => set(() => { v.layer = e.target.value === '' ? null : +e.target.value; })}>
        <option value="">All</option>{LAYERS.map((l, i) => <option key={i} value={i}>{l}</option>)}
      </select></label>
      <label>Zoom speed <input type="range" min={0.3} max={2.5} step={0.1} defaultValue={ctx.r.zoomSens} onChange={(e) => { ctx.r.zoomSens = +e.target.value; localStorage.setItem('viaform.zoomSens', e.target.value); }} /></label>
      <label className="check"><input type="checkbox" checked={v.elevColor} onChange={(e) => set(() => { v.elevColor = e.target.checked; })} /> Height colours</label>
      <label className="check"><input type="checkbox" checked={v.exploded} onChange={(e) => set(() => { v.exploded = e.target.checked; })} /> Exploded (E)</label>
      {v.overlay !== 'none' && <div className="legend"><span>low</span><i /><span>high</span></div>}
    </div>
  );
}

function Num({ label, value, min, max, step = 1, onChange, unit }: { label: string; value: number; min: number; max: number; step?: number; unit?: string; onChange: (v: number) => void }) {
  return (
    <label className="num">{label}
      <span><button aria-label={`Decrease ${label}`} onClick={() => onChange(Math.max(min, +(value - step).toFixed(2)))}>−</button><b>{value}{unit}</b><button aria-label={`Increase ${label}`} onClick={() => onChange(Math.min(max, +(value + step).toFixed(2)))}>+</button></span>
    </label>
  );
}

/** Fit a box into the map area not covered by the side panels that are open now. */
function fitFree(r: Renderer, x0: number, y0: number, x1: number, y1: number) {
  // by which half a panel is in, not its column: narrow layouts move the tool options to the right
  const m = r.app.canvas.getBoundingClientRect(), mid = (m.left + m.right) / 2, I = r.inset;
  I.left = I.right = 0;
  for (const e of document.querySelectorAll('.hud-left > *, .hud-right > *')) {
    const b = e.getBoundingClientRect(); if (!b.width) continue;
    if (b.left + b.right < 2 * mid) I.left = Math.max(I.left, b.right - m.left); else I.right = Math.max(I.right, m.right - b.left);
  }
  r.fitBox(x0, y0, x1, y1);
}

function ToolOptions({ ctx }: { ctx: Ctx }) {
  const [bps, setBps] = useState<Blueprint[]>([]);
  const [bpName, setBpName] = useState('My interchange');
  const refresh = () => listBlueprints().then(setBps).catch(() => setBps([]));
  useEffect(() => { refresh(); }, []);
  const R = S.road;
  switch (S.tool) {
    case 'road': case 'upgrade': return (
      <div className="toolopts panel">
        <div className="ophead"><CrossSection type={R.type} lanesF={R.lanesF} lanesB={R.oneWay ? 0 : R.lanesB} w={240} h={30} /><h4>{ROAD_SPECS[R.type].label}{R.oneWay ? ' · one-way' : ''} · {R.oneWay ? R.lanesF : R.lanesF + R.lanesB} lanes</h4></div>
        <Num label="Lanes →" value={R.lanesF} min={1} max={6} onChange={(v) => update(() => { R.lanesF = v; })} />
        {!R.oneWay && <Num label="Lanes ←" value={R.lanesB} min={1} max={6} onChange={(v) => update(() => { R.lanesB = v; })} />}
        <Num label="Height (PgUp/PgDn)" value={R.elev} min={-30} max={40} unit=" m" onChange={(v) => update(() => { R.elev = v; })} />
        <div className="chips">
          {[['Tunnel', -12], ['Ground', 0], ['Bridge', 8], ['Deck 2', 15], ['Deck 3', 22]].map(([l, z]) => <button key={l} className={R.elev === z ? 'chip on' : 'chip'} onClick={() => update(() => { R.elev = z as number; })}>{l}</button>)}
        </div>
        <label className="check"><input type="checkbox" checked={R.oneWay} onChange={(e) => update(() => { R.oneWay = e.target.checked; })} /> One-way (ramps)</label>
        <label className="check"><input type="checkbox" checked={R.curve} onChange={(e) => update(() => { R.curve = e.target.checked; })} /> Curved</label>
        <label className="check"><input type="checkbox" checked={R.autoJoin} onChange={(e) => update(() => { R.autoJoin = e.target.checked; })} /> Join crossings at the same height</label>
        <p className="small">Click an open road end to extend it. Esc or right-click ends the chain; Ctrl snaps angles, Shift turns snapping off. Heights follow the road you start from.</p>
      </div>
    );
    case 'zone': return (
      <div className="toolopts panel">
        <div className="chips">{['Low', 'Medium', 'High'].map((n, i) => <button key={n} className={S.zone.density === i ? 'chip on' : 'chip'} onClick={() => update(() => { S.zone.density = i; })}>{n} density</button>)}</div>
        <Num label="Brush" value={S.zone.radius} min={0} max={12} onChange={(v) => update(() => { S.zone.radius = v; })} />
        <p className="small">Buildings grow only near roads and when there is demand.</p>
      </div>
    );
    case 'terrain': return (
      <div className="toolopts panel">
        <Num label="Brush radius" value={S.terrain.r} min={40} max={600} step={40} onChange={(v) => update(() => { S.terrain.r = v; })} />
        <p className="small">Flatten levels to the height where you start dragging. Ground below 0 m becomes water. Terrain edits are saved but can't be undone.</p>
      </div>
    );
    case 'transit': return (
      <div className="toolopts panel">
        <h4>Routes</h4>
        <ul className="list">{ctx.game.transit.routes.map((r) => <li key={r.id}><button className="linkish" onClick={() => update(() => { S.sel = { kind: 'route', id: r.id }; })}><i className="sw" style={{ background: hex(r.color) }} />{r.name} · {r.stops.length} stops</button></li>)}</ul>
      </div>
    );
    case 'interchange': {
      const ic = S.ic;
      return (
        <div className="toolopts panel">
          {(ic.preset || ic.bp) && <div className="ophead big"><BlueprintDiagram bp={ic.preset ? makePreset(ic.preset, ic.opts) : ic.bp!} size={200} rot={ic.rot} mirror={ic.mirror} /></div>}
          <h4>{ic.preset ? PRESET_LABELS[ic.preset] : ic.bp?.name ?? 'Blueprint'} <small>· white rings are connection ports</small></h4>
          {ic.preset && <>
            <label>Main road <select value={ic.opts.main} onChange={(e) => update(() => { ic.opts = { ...ic.opts, main: e.target.value as never }; })}>{ROAD_TYPES.filter((t) => t !== 'busway').map((t) => <option key={t} value={t}>{ROAD_SPECS[t].label}</option>)}</select></label>
            <label>Crossing road <select value={ic.opts.cross} onChange={(e) => update(() => { ic.opts = { ...ic.opts, cross: e.target.value as never }; })}>{ROAD_TYPES.filter((t) => t !== 'busway').map((t) => <option key={t} value={t}>{ROAD_SPECS[t].label}</option>)}</select></label>
            <Num label="Ramp lanes" value={ic.opts.rampLanes} min={1} max={3} onChange={(v) => update(() => { ic.opts = { ...ic.opts, rampLanes: v }; })} />
          </>}
          <Num label="Size" value={ic.scale} min={0.5} max={2} step={0.1} unit="×" onChange={(v) => update(() => { ic.scale = v; })} />
          <div className="chips">
            <button className="chip" title="Rotate 15° (R)" onClick={() => update(() => { ic.rot += Math.PI / 12; })}>⟳ Rotate</button>
            <button className={ic.mirror ? 'chip on' : 'chip'} onClick={() => update(() => { ic.mirror = !ic.mirror; })}>⇋ Mirror</button>
            <label className="check"><input type="checkbox" checked={ic.snap} onChange={(e) => update(() => { ic.snap = e.target.checked; })} /> Snap to highways</label>
          </div>
          <h4>My blueprints</h4>
          <ul className="list">
            {bps.map((b) => (
              <li key={b.name}>
                <button className={ic.bp?.name === b.name && !ic.preset ? 'linkish on' : 'linkish'} onClick={() => update(() => { ic.preset = null; ic.bp = b; })}>{b.name}</button>
                <button className="ghost" title="Duplicate" onClick={async () => { await saveBlueprint({ ...structuredClone(b), name: b.name + ' copy' }); refresh(); }}>⧉</button>
                <button className="ghost" title="Export" onClick={() => download(b.name + '.viaform.json', JSON.stringify(b))}>⤓</button>
                <button className="ghost" title="Delete" onClick={async () => { await deleteBlueprint(b.name); if (ic.bp?.name === b.name) update(() => { ic.bp = null; ic.preset = 'diamond'; }); refresh(); }}>✕</button>
              </li>
            ))}
          </ul>
          <label className="file">Import blueprint…<input type="file" accept=".json,application/json" onChange={async (e) => {
            const f = e.target.files?.[0]; e.target.value = ''; if (!f) return;
            try { const bp = parseBlueprint(await f.text()); await saveBlueprint(bp); refresh(); update(() => { ic.preset = null; ic.bp = bp; }); }
            catch (err) { ctx.game.toast(`Import failed: ${(err as Error).message}`, 'warn'); }
          }} /></label>
        </div>
      );
    }
    case 'capture': return (
      <div className="toolopts panel">
        {S.capture ? <>
          <p>{S.capture.length} road pieces selected.</p>
          <label>Name <input value={bpName} onChange={(e) => setBpName(e.target.value)} /></label>
          <button className="primary" disabled={!bpName.trim()} onClick={async () => {
            const bp = captureBlueprint(ctx.game.net, S.capture!, bpName.trim());
            try { await saveBlueprint(bp); ctx.game.toast(`Blueprint "${bp.name}" saved`); update(() => { S.capture = null; }); refresh(); }
            catch (e) { ctx.game.toast(`Could not save: ${(e as Error).message}`, 'warn'); }
          }}>Save blueprint</button>
        </> : <p className="small">Drag a box around an interchange. Roads wholly inside are captured; open road ends become connection ports.</p>}
      </div>
    );
    default: return null;
  }
}

function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
