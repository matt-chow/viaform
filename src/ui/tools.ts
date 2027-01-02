// Map tools: road drawing, selection/editing, bulldozer, zoning brush, transit, interchange placement, capture.
import type { Graphics } from 'pixi.js';
import type { Game } from '../game/client';
import { Network, segDefaults, type SegProps } from '../game/network';
import { advisories, buildRoad, controls, smoothControls, upgradeSeg, upgraded, segsInBox, type Anchor } from '../game/edit';
import { bez, nearestOnPoly, sampleBezier, type V2 } from '../game/geom';
import { ROAD_SPECS, segWidth } from '../game/roads';
import { segCost } from '../game/costs';
import { CELL, applyTerrainEdit, heightAt, isWater, type TerrainEdit } from '../game/world';
import { fitChord, placeBlueprint, planBlueprint, type Blueprint, type Placement, type Plan } from '../game/blueprint';
import { makePreset } from '../game/presets';
import { ZONE_COLORS, edgeSeg } from '../game/types';
import { EXPLODE, levelOf } from '../render/roads';
import type { Renderer, ToolHandler, WPt } from '../render/renderer';
import { S, update, type ToolName } from './store';

export interface Ctx { game: Game; r: Renderer }

const ROUTE_COLORS = [0x3fd0b0, 0xe0a040, 0x6a9cf0, 0xd070c0, 0x90c050, 0xe06a6a, 0x50b8e0];
const money = (v: number) => (Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${Math.round(v / 1e3)}k`);

const snapR = (c: Ctx) => Math.max(4, 12 / c.r.cam.scale);
const Y = (c: Ctx, y: number, z: number) => (c.r.view.exploded ? y - z * EXPLODE : y);
const inLayer = (c: Ctx, z: number) => c.r.view.layer === null || levelOf(z) === c.r.view.layer;

/** Commit the working network if affordable, otherwise roll it back. */
export function commit(c: Ctx, changed: number[] = []) {
  const cost = c.game.editCost();
  if (!c.game.canAfford(cost)) { c.game.revert(); c.game.toast('Not enough funds for this construction', 'warn'); return; }
  const warn = changed.length ? advisories(c.game.net, changed) : [];
  c.game.commit();
  update(() => { S.warnings = warn; });
}

function nearNode(c: Ctx, p: WPt, zPref: number, exclude?: number) {
  const net = c.game.net, r = snapR(c);
  let best: number | undefined, bs = Infinity;
  for (const sid of net.segsNear(p.x, p.y, r)) {
    const s = net.segs.get(sid)!;
    for (const id of [s.a, s.b]) {
      if (id === exclude) continue;
      const n = net.nodes.get(id)!, d = Math.hypot(n.x - p.x, Y(c, n.y, n.z) - p.y);
      if (d > r || !inLayer(c, n.z)) continue;
      const score = d + Math.abs(n.z - zPref) * 0.5; // stacked nodes: prefer the one nearest the working height
      if (score < bs) { bs = score; best = id; }
    }
  }
  return best;
}

/** Every road under the pointer, best first (stacked decks: nearest the working height first). */
function nearSegs(c: Ctx, p: WPt, zPref: number, filter?: (id: number) => boolean) {
  const net = c.game.net, r = snapR(c), out: { id: number; t: number; d: number; z: number; on: boolean; score: number }[] = [];
  for (const id of net.segsNear(p.x, p.y, r + 20)) {
    if (filter && !filter(id)) continue;
    const s = net.segs.get(id)!, w = segWidth(s) / 2;
    const h = nearestOnPoly(net.geo(id).poly, p.x, p.y);
    if (h.d > r + w) continue;
    const t = net.tAtS(id, h.s), z = net.zAt(s, t);
    if (!inLayer(c, z)) continue;
    out.push({ id, t, d: h.d, z, on: h.d <= w, score: Math.max(0, h.d - w) + Math.abs(z - zPref) * 0.5 });
  }
  return out.sort((a, b) => a.score - b.score);
}
const nearSeg = (c: Ctx, p: WPt, zPref: number, filter?: (id: number) => boolean) => nearSegs(c, p, zPref, filter)[0] ?? null;
/** Roads under the pointer as they are drawn: of those the pointer is on, the top deck first. */
const seenSegs = (c: Ctx, p: WPt) => nearSegs(c, p, 0).sort((a, b) => (a.on && b.on ? b.z - a.z : +b.on - +a.on));

function resolve(c: Ctx, p: WPt, e: { shiftKey: boolean; ctrlKey: boolean }, z: number, from?: Anchor): Anchor {
  const net = c.game.net;
  if (!e.shiftKey) {
    const n = nearNode(c, p, z);
    if (n !== undefined) { const N = net.nodes.get(n)!; return { x: N.x, y: N.y, z: N.z, node: n }; }
    const h = nearSeg(c, p, z);
    if (h) { const q = net.pointAt(h.id, h.t); return { x: q.x, y: q.y, z: q.z, seg: { id: h.id, t: h.t } }; }
  }
  let { x, y } = p;
  if (e.ctrlKey && from) { // 15° angle and 5 m length steps
    const a = Math.round(Math.atan2(y - from.y, x - from.x) / (Math.PI / 12)) * (Math.PI / 12), l = Math.round(Math.hypot(x - from.x, y - from.y) / 5) * 5;
    x = from.x + Math.cos(a) * l; y = from.y + Math.sin(a) * l;
  } else if (e.ctrlKey) { x = Math.round(x / 5) * 5; y = Math.round(y / 5) * 5; }
  return { x, y, z };
}

function strokeBez(g: Graphics, c: Ctx, A: { x: number; y: number; z: number }, c1: V2, c2: V2, B: { x: number; y: number; z: number }) {
  const pts = sampleBezier(A, c1, c2, B, 4);
  pts.forEach((q, i) => { const z = A.z + (B.z - A.z) * (i / (pts.length - 1)); if (i) g.lineTo(q.x, Y(c, q.y, z)); else g.moveTo(q.x, Y(c, q.y, z)); });
}

function anchorMark(g: Graphics, c: Ctx, a: Anchor, scale: number) {
  const r = 5 / scale;
  g.circle(a.x, Y(c, a.y, a.z), r).stroke({ width: 1.5 / scale, color: a.node !== undefined ? 0x7fd0ff : a.seg ? 0xf0d060 : 0xffffff, alpha: 0.9 });
}

// ---------------------------------------------------------------- road
/** Dashed rings on dead-end road ends in view: where a new road can continue. */
function openEnds(g: Graphics, c: Ctx, scale: number) {
  const net = c.game.net, a = c.r.screenToWorld(0, 0), b = c.r.screenToWorld(innerWidth, innerHeight), seen = new Set<number>();
  for (const id of net.segsInRect(a.x, a.y, b.x, b.y)) {
    const sg = net.segs.get(id)!;
    for (const n of [sg.a, sg.b]) {
      if (seen.has(n) || net.adj.get(n)?.length !== 1) continue; seen.add(n);
      const N = net.nodes.get(n)!; if (!inLayer(c, N.z)) continue;
      g.circle(N.x, Y(c, N.y, N.z), 7 / scale).stroke({ width: 1.5 / scale, color: 0x7fd0ff, alpha: 0.6 });
    }
  }
}

/** A scratch copy of the roads around some points (same ids), for previewing a new road against its neighbours. */
function previewNet(net: Network, pts: V2[], keep: (number | undefined)[]) {
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y), pad = 40;
  const segs = net.segsInRect(Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad).map((id) => net.segs.get(id)!);
  const ids = new Set([...segs.flatMap((s) => [s.a, s.b]), ...keep.filter((n): n is number => n !== undefined)]);
  return Network.from({ nodes: [...ids].map((id) => net.nodes.get(id)!), segs, nextId: net.nextId, names: {} });
}

/** The road tool's current settings as segment properties. */
export const roadProps = (): SegProps => {
  const R = S.road, one = R.oneWay;
  return { type: R.type, lanesF: R.lanesF, lanesB: one ? 0 : R.lanesB, ...(one ? { median: 0 } : {}) };
};

/** Raise, lower or flatten the ground with a round brush. Dabs go to the sim on release. */
function terrainTool(c: Ctx): ToolHandler {
  let at: WPt | null = null, last: WPt | null = null, flat: number | undefined, dabs: TerrainEdit[] = [];
  update(() => { S.hint = 'Drag to reshape the ground · [ ] brush size · terrain edits are not undoable'; S.readout = null; });
  const dab = (p: WPt) => {
    const T = S.terrain, e: TerrainEdit = { x: Math.round(p.x), y: Math.round(p.y), r: T.r, dz: T.mode === 'lower' ? -3 : T.mode === 'raise' ? 3 : 0, ...(T.mode === 'flatten' ? { flat } : {}) };
    applyTerrainEdit(c.game.world, e); dabs.push(e); last = p;
  };
  return {
    cursor: 'crosshair',
    down(p) { dabs = []; flat = heightAt(c.game.world, p.x, p.y); dab(p); return true; },
    move(p) {
      at = p;
      if (last && Math.hypot(p.x - last.x, p.y - last.y) > S.terrain.r * 0.3) dab(p);
      S.readout = { lines: [`ground ${heightAt(c.game.world, p.x, p.y).toFixed(1)} m`, `${S.terrain.mode} · r ${S.terrain.r} m`], state: 'ok' };
    },
    up() {
      if (!last) return; last = null;
      // the local heightmap already has the dabs; send them to the sim and redraw the relief
      const edits = dabs; dabs = [];
      c.game.editTerrain(edits, true);
    },
    key(e) {
      if (e.key === '[' || e.key === ']') { update(() => { S.terrain.r = Math.max(40, Math.min(600, S.terrain.r + (e.key === ']' ? 40 : -40))); }); return true; }
      return false;
    },
    draw(g, scale) { if (at) g.circle(at.x, at.y, S.terrain.r).stroke({ width: 1.5 / scale, color: S.terrain.mode === 'lower' ? 0x7fb0ff : S.terrain.mode === 'raise' ? 0xffd080 : 0xffffff, alpha: 0.8 }); },
  };
}

/** Drag over roads to give them the current type and lanes, in place. */
function upgradeTool(c: Ctx): ToolHandler {
  let down = false, hover: number | null = null, changed: number[] = [];
  update(() => { S.hint = 'Click or drag along roads to give them the selected type and lanes'; });
  const hit = (p: WPt) => nearSeg(c, p, 0)?.id ?? null;
  const apply = (id: number | null) => { if (id !== null && !changed.includes(id) && upgradeSeg(c.game.net, id, roadProps())) changed.push(id); };
  return {
    cursor: 'cell',
    down(p) { down = true; changed = []; apply(hit(p)); return true; },
    move(p) {
      hover = hit(p); if (down) apply(hover);
      const net = c.game.net, s = hover !== null ? net.segs.get(hover) : undefined;
      const name = (x: { type: keyof typeof ROAD_SPECS; lanesF: number; lanesB: number }) => `${ROAD_SPECS[x.type].label} ${x.lanesF}/${x.lanesB}`;
      if (!s) { S.readout = null; return; }
      const u = upgraded(s, roadProps()), water = (x: number, y: number) => isWater(c.game.world, x, y);
      const d = u ? segCost(net, u, water) - segCost(net, s, water) : 0;
      S.readout = u
        ? { lines: [`${name(s)} → ${name(u)}`, d >= 0 ? money(d) : `refund ${money(-d * 0.5)}`], state: d > 0 && !c.game.canAfford(d) ? 'bad' : 'ok' }
        : { lines: [name(s), 'already this type and lanes'], state: 'warn' };
    },
    up() { if (!down) return; down = false; if (changed.length) commit(c, changed); },
    draw(g) {
      const net = c.game.net, s = hover !== null ? net.segs.get(hover) : undefined; if (!s) return;
      const same = !upgraded(s, roadProps()); // nothing would change: a thin outline, not the new width
      net.geo(s.id).pts.forEach((q, i) => (i ? g.lineTo(q.x, Y(c, q.y, q.z)) : g.moveTo(q.x, Y(c, q.y, q.z))));
      g.stroke(same ? { width: segWidth(s) + 2, color: 0xffffff, alpha: 0.25, cap: 'round' } : { width: segWidth(segDefaults(roadProps())) + 3, color: ROAD_SPECS[S.road.type].color, alpha: 0.6, cap: 'round' });
    },
  };
}

function roadTool(c: Ctx): ToolHandler {
  let start: Anchor | null = null, ctrl: V2 | null = null, hover: Anchor | null = null, dragCtrl = false;
  const props = roadProps;
  const reset = () => { start = null; ctrl = null; dragCtrl = false; update(() => { S.readout = null; S.hint = 'Click to start a road · Shift: no snapping · Ctrl: angle/grid snap'; }); };
  reset();
  // curved mode continues smoothly out of (and into) road ends, with no control click
  const shape = (b: Anchor) => ctrl ?? (S.road.curve && start ? smoothControls(c.game.net, start, b) ?? undefined : undefined);
  const snapLabel = (b: Anchor) => (b.node !== undefined ? 'joins junction' : b.seg ? 'joins road' : null);
  const preview = (b: Anchor) => {
    if (!start) { update(() => { S.readout = { lines: [snapLabel(b) ?? 'free', `height ${b.z.toFixed(0)} m`], state: snapLabel(b) ? 'snap' : 'ok' }; }); return; }
    const [c1, c2] = controls(start, b, shape(b));
    const tmp = previewNet(c.game.net, [start, b, c1, c2], [start.node, b.node]);
    const a = start.node ?? tmp.addNode(start.x, start.y, start.z), e = b.node ?? tmp.addNode(b.x, b.y, b.z);
    const id = tmp.addSeg(a, e, props(), c1, c2), L = tmp.length(id);
    const cost = segCost(tmp, tmp.segs.get(id)!, (x, y) => isWater(c.game.world, x, y));
    // at-grade crossings become junctions on commit when auto-join is on
    const warn = advisories(tmp, [id]).filter((w) => !(S.road.autoJoin && w.startsWith('Crosses a road at grade')));
    const grade = L > 1 ? ((b.z - start.z) / L) * 100 : 0;
    const bearing = ((Math.atan2(b.x - start.x, -(b.y - start.y)) * 180) / Math.PI + 360) % 360, snap = snapLabel(b);
    const broke = !c.game.canAfford(cost);
    S.readout = {
      lines: [`${Math.round(L)} m · ${Math.round(bearing)}°`, `grade ${grade.toFixed(1)}% · height ${b.z.toFixed(0)} m`, money(cost) + (broke ? ' · not enough funds' : ''), ...(snap ? [snap] : []), ...(L < 1 ? ['too short'] : [])],
      state: broke || L < 1 ? 'bad' : warn.length ? 'warn' : snap ? 'snap' : 'ok',
    };
    update(() => { S.hint = `${Math.round(L)} m · grade ${grade.toFixed(1)}% · ${money(cost)}${shape(b) || !S.road.curve ? '' : ' · click to set the curve'}`; S.warnings = warn; });
  };
  return {
    cursor: 'crosshair',
    down(p, e) {
      const a = resolve(c, p, e, S.road.elev, start ?? undefined);
      if (!start) { start = a; update(() => { S.hint = S.road.curve ? 'Click to place the curve control point' : 'Click to end the road (it continues from there)'; }); return true; }
      if (ctrl && Math.hypot(p.x - ctrl.x, p.y - ctrl.y) < snapR(c)) { dragCtrl = true; return true; } // reshape before committing
      const sh = shape(a);
      if (S.road.curve && !sh) { ctrl = { x: p.x, y: p.y }; update(() => { S.hint = 'Click to end the road · drag the white dot to reshape the curve'; }); return true; }
      const { ids, end } = buildRoad(c.game.net, start, a, props(), sh, S.road.autoJoin);
      const N = c.game.net.nodes.get(end)!;
      commit(c, ids);
      start = { x: N.x, y: N.y, z: N.z, node: end }; ctrl = null;
      return true;
    },
    move(p, e) {
      if (dragCtrl) { ctrl = { x: p.x, y: p.y }; if (hover) preview(hover); return; } // the end stays where it was
      hover = resolve(c, p, e, S.road.elev, start ?? undefined); preview(hover);
    },
    up() { dragCtrl = false; },
    key(e) {
      if (e.key === 'Escape') { if (!start) return false; reset(); return true; } // nothing to cancel: Esc leaves the tool
      if (e.key === 'PageUp' || e.key === 'PageDown') {
        // the deck heights of the height chips, so one press goes ground → bridge → next deck
        const steps = [-12, 0, 8, 15, 22], z = S.road.elev, up = e.key === 'PageUp';
        const next = up ? steps.find((v) => v > z) ?? Math.min(40, z + 7) : [...steps].reverse().find((v) => v < z) ?? Math.max(-30, z - 7);
        update(() => { S.road.elev = next; });
        if (hover) { hover = { ...hover, z: hover.node === undefined && !hover.seg ? next : hover.z }; preview(hover); }
        return true;
      }
      return false;
    },
    cancel: reset,
    draw(g, scale) {
      openEnds(g, c, scale);
      if (hover) anchorMark(g, c, hover, scale);
      if (!start || !hover) return;
      anchorMark(g, c, start, scale);
      const [c1, c2] = controls(start, hover, shape(hover));
      const w = segWidth({ lanesF: S.road.lanesF, lanesB: S.road.oneWay ? 0 : S.road.lanesB, median: S.road.oneWay ? 0 : ROAD_SPECS[S.road.type].median, shoulder: ROAD_SPECS[S.road.type].shoulder });
      strokeBez(g, c, start, c1, c2, hover); g.stroke({ width: Math.max(w, 2 / scale), color: ROAD_SPECS[S.road.type].color, alpha: 0.55, cap: 'round' });
      if (ctrl) { g.moveTo(start.x, start.y).lineTo(ctrl.x, ctrl.y).lineTo(hover.x, hover.y).stroke({ width: 1 / scale, color: 0xffffff, alpha: 0.35 }); g.circle(ctrl.x, ctrl.y, 4 / scale).fill(0xffffff); }
      if (S.road.oneWay) { // direction chevron at the midpoint
        const m = bez(start, c1, c2, hover, 0.5), m2 = bez(start, c1, c2, hover, 0.52), a = Math.atan2(m2.y - m.y, m2.x - m.x), k = Math.max(4, 8 / scale);
        g.moveTo(m.x - Math.cos(a - 0.5) * k, m.y - Math.sin(a - 0.5) * k).lineTo(m.x, m.y).lineTo(m.x - Math.cos(a + 0.5) * k, m.y - Math.sin(a + 0.5) * k).stroke({ width: 2 / scale, color: 0xffffff });
      }
    },
  };
}

// ---------------------------------------------------------------- select / edit
function selectTool(c: Ctx): ToolHandler {
  let drag: { kind: 'node'; id: number; moved: boolean } | { kind: 'c1' | 'c2'; id: number; moved: boolean } | null = null;
  let hover: { kind: 'node' | 'seg' | 'stop'; id: number } | null = null;
  let box: { a: WPt; b: WPt } | null = null;
  const HINT = 'Click a road, junction or stop to inspect · drag junctions and curve handles · Shift+click or Shift+drag selects several roads · Del removes';
  update(() => { S.hint = HINT; });
  const handleHit = (p: WPt) => {
    const sel = S.sel; if (sel?.kind !== 'seg') return null;
    const s = c.game.net.segs.get(sel.id); if (!s) return null;
    for (const k of ['c1', 'c2'] as const) if (Math.hypot(s[k].x - p.x, s[k].y - p.y) < snapR(c)) return k;
    return null;
  };
  const stopAt = (p: WPt) => {
    const net = c.game.net;
    return c.game.transit.stops.find((s) => net.segs.has(s.seg) && (() => { const q = net.pointAt(s.seg, s.t); return Math.hypot(q.x - p.x, q.y - p.y) < snapR(c); })());
  };
  const select = (sel: typeof S.sel) => update(() => { S.sel = sel; });
  return {
    down(p, e) {
      if (S.warnings.length) update(() => { S.warnings = []; }); // advisories belong to the last edit, not the next click
      if (e.shiftKey) { // multi-select: toggle one road, or box-select from empty ground
        const h = seenSegs(c, p)[0];
        if (!h) { box = { a: p, b: p }; return true; }
        update(() => {
          const set = new Set(S.multi); if (S.sel?.kind === 'seg') set.add(S.sel.id);
          set.has(h.id) ? set.delete(h.id) : set.add(h.id);
          S.multi = [...set]; S.sel = S.multi.length ? { kind: 'seg', id: S.multi[S.multi.length - 1] } : null;
        });
        return true;
      }
      if (S.multi.length) update(() => { S.multi = []; });
      const net = c.game.net, hk = handleHit(p);
      if (hk && S.sel?.kind === 'seg') { drag = { kind: hk, id: S.sel.id, moved: false }; return true; }
      const n = nearNode(c, p, 0);
      if (n !== undefined) { select({ kind: 'node', id: n }); drag = { kind: 'node', id: n, moved: false }; return true; }
      const st = stopAt(p);
      if (st) { select({ kind: 'stop', id: st.id }); return true; }
      // clicking the selected road again picks the next road under the pointer: how to reach a deck hidden under another
      const hs = seenSegs(c, p).map((h) => h.id), i = S.sel?.kind === 'seg' ? hs.indexOf(S.sel.id) : -1;
      if (hs.length) { select({ kind: 'seg', id: hs[(i + 1) % hs.length] }); update(() => { S.hint = hs.length > 1 ? `${hs.length} roads overlap here · click again for the next one` : HINT; }); return true; }
      void net; select(null);
      return false;
    },
    move(p, e) {
      const net = c.game.net;
      if (box) { box.b = p; return; }
      if (drag) {
        let { x, y } = p; if (e.ctrlKey) { x = Math.round(x / 5) * 5; y = Math.round(y / 5) * 5; }
        if (drag.kind === 'node') { if (net.nodes.has(drag.id)) net.moveNode(drag.id, x, y); }
        else { const s = net.segs.get(drag.id); if (s) { s[drag.kind] = { x, y }; net.touchSeg(drag.id); } }
        drag.moved = true;
        const ids = drag.kind === 'node' ? net.adj.get(drag.id) ?? [] : [drag.id];
        update(() => { S.warnings = advisories(net, ids); });
        return;
      }
      const n = nearNode(c, p, 0);
      if (n !== undefined) { hover = { kind: 'node', id: n }; return; }
      const h = seenSegs(c, p)[0]; hover = h ? { kind: 'seg', id: h.id } : null;
    },
    up(p) {
      if (box) {
        const ids = segsInBox(c.game.net, box.a, box.b); box = null;
        update(() => { S.multi = [...new Set([...S.multi, ...ids])]; S.sel = S.multi.length ? { kind: 'seg', id: S.multi[S.multi.length - 1] } : null; });
        return;
      }
      if (!drag) return;
      const net = c.game.net, d = drag; drag = null;
      if (!d.moved) return;
      let changed = d.kind === 'node' ? [...(net.adj.get(d.id) ?? [])] : [d.id];
      if (d.kind === 'node') {
        const N = net.nodes.get(d.id)!, target = nearNode(c, p, N.z, d.id);
        if (target !== undefined && Math.abs(net.nodes.get(target)!.z - N.z) < 2.5) { // dropping a junction on another joins them
          net.mergeNodes(target, d.id); changed = [...(net.adj.get(target) ?? [])];
          update(() => { S.sel = { kind: 'node', id: target }; });
        }
      }
      commit(c, changed);
    },
    key(e) {
      if ((e.key === 'Delete' || e.key === 'Backspace') && S.multi.length > 1) {
        const net = c.game.net, ends = new Set<number>();
        for (const id of S.multi) { const s = net.segs.get(id); if (s) { ends.add(s.a); ends.add(s.b); net.removeSeg(id); } }
        ends.forEach((n) => net.pruneNode(n));
        update(() => { S.multi = []; S.sel = null; }); commit(c); return true;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && S.sel) {
        const net = c.game.net, sel = S.sel;
        if (sel.kind === 'seg' && net.segs.has(sel.id)) { const s = net.segs.get(sel.id)!; net.removeSeg(sel.id); net.pruneNode(s.a); net.pruneNode(s.b); }
        else if (sel.kind === 'node' && net.nodes.has(sel.id)) { const nb = (net.adj.get(sel.id) ?? []).map((id) => net.segs.get(id)!).flatMap((s) => [s.a, s.b]); net.removeNode(sel.id); nb.forEach((n) => net.pruneNode(n)); }
        else if (sel.kind === 'stop') { const t = c.game.transit; c.game.editTransit({ ...t, stops: t.stops.filter((s) => s.id !== sel.id), routes: t.routes.map((r) => ({ ...r, stops: r.stops.filter((x) => x !== sel.id) })) }); select(null); return true; }
        else return false;
        select(null); commit(c); return true;
      }
      if (e.key === 'Escape') { if (!S.sel && !S.multi.length) return false; update(() => { S.sel = null; S.multi = []; }); return true; }
      return false;
    },
    draw(g, scale) {
      const net = c.game.net;
      if (box) g.rect(Math.min(box.a.x, box.b.x), Math.min(box.a.y, box.b.y), Math.abs(box.b.x - box.a.x), Math.abs(box.b.y - box.a.y)).fill({ color: 0x7fd0ff, alpha: 0.08 }).stroke({ width: 1 / scale, color: 0x7fd0ff });
      if (hover?.kind === 'node' && net.nodes.has(hover.id)) { const n = net.nodes.get(hover.id)!; g.circle(n.x, Y(c, n.y, n.z), 6 / scale).stroke({ width: 1.5 / scale, color: 0xffffff, alpha: 0.8 }); }
      else if (hover?.kind === 'seg' && net.segs.has(hover.id)) {
        const s = net.segs.get(hover.id)!, pts = net.geo(s.id).pts;
        pts.forEach((q, i) => (i ? g.lineTo(q.x, Y(c, q.y, q.z)) : g.moveTo(q.x, Y(c, q.y, q.z))));
        g.stroke({ width: segWidth(s) + 2, color: 0xffffff, alpha: 0.18, cap: 'round' });
      }
      if (S.sel?.kind === 'seg' && net.segs.has(S.sel.id)) {
        const s = net.segs.get(S.sel.id)!, A = net.nodes.get(s.a)!, B = net.nodes.get(s.b)!;
        g.moveTo(A.x, A.y).lineTo(s.c1.x, s.c1.y).moveTo(B.x, B.y).lineTo(s.c2.x, s.c2.y).stroke({ width: 1 / scale, color: 0x7fd0ff, alpha: 0.6 });
        for (const q of [s.c1, s.c2]) g.circle(q.x, q.y, 5 / scale).fill(0x7fd0ff);
      }
      const tr = c.game.traceResult;
      if (tr && S.sel?.kind === 'seg' && tr.edge >> 1 === S.sel.id) for (const path of tr.paths) {
        for (const e of path) { const s = net.segs.get(e >> 1); if (!s) continue; const pts = net.geo(s.id).pts; pts.forEach((q, i) => (i ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y))); }
        g.stroke({ width: Math.max(2, 3 / scale), color: 0xd070ff, alpha: 0.12 });
      }
    },
  };
}

// ---------------------------------------------------------------- bulldoze
function bulldozeTool(c: Ctx): ToolHandler {
  let down = false, hover: number | null = null;
  update(() => { S.hint = 'Click or drag over roads to remove them (half the cost is refunded)'; });
  const hit = (p: WPt) => nearSeg(c, p, 0)?.id ?? null;
  const remove = (id: number | null) => {
    const net = c.game.net; if (id === null || !net.segs.has(id)) return;
    const s = net.segs.get(id)!; net.removeSeg(id); net.pruneNode(s.a); net.pruneNode(s.b);
  };
  return {
    cursor: 'not-allowed',
    down(p) { down = true; remove(hit(p)); return true; },
    move(p) { hover = hit(p); if (down) remove(hover); },
    up() { if (down) { down = false; commit(c); } },
    draw(g) {
      const net = c.game.net; if (hover === null || !net.segs.has(hover)) return;
      const s = net.segs.get(hover)!, pts = net.geo(hover).pts;
      pts.forEach((q, i) => (i ? g.lineTo(q.x, Y(c, q.y, q.z)) : g.moveTo(q.x, Y(c, q.y, q.z))));
      g.stroke({ width: segWidth(s) + 3, color: 0xe0564c, alpha: 0.6, cap: 'round' });
    },
  };
}

// ---------------------------------------------------------------- zoning
function zoneTool(c: Ctx): ToolHandler {
  let down = false, at: WPt = { x: 0, y: 0 };
  update(() => { S.hint = 'Paint zones next to roads · [ ] brush size · zone "None" erases'; });
  const paint = (p: WPt) => {
    const W = c.game.world, r = S.zone.radius, cx = Math.floor(p.x / CELL), cy = Math.floor(p.y / CELL), cells: number[] = [];
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
      if (x < 0 || y < 0 || x >= W.cw || y >= W.cw || (x - cx) ** 2 + (y - cy) ** 2 > r * r + r) continue;
      const i = y * W.cw + x; if (!W.water[i] && (c.game.zoneType[i] !== S.zone.zone || c.game.zoneDensity[i] !== S.zone.density)) cells.push(i);
    }
    if (cells.length) c.game.paint(cells, S.zone.zone, S.zone.density);
  };
  return {
    cursor: 'crosshair',
    down(p) { down = true; at = p; paint(p); return true; },
    move(p) {
      // fill the gap since the last pointer event so fast strokes stay continuous
      if (down) { const step = Math.max(1, S.zone.radius) * CELL, n = Math.ceil(Math.hypot(p.x - at.x, p.y - at.y) / step); for (let k = 1; k <= n; k++) paint({ x: at.x + (p.x - at.x) * k / n, y: at.y + (p.y - at.y) * k / n }); }
      at = p;
    },
    up() { down = false; },
    key(e) {
      if (e.key === '[' || e.key === ']') { update(() => { S.zone.radius = Math.max(0, Math.min(12, S.zone.radius + (e.key === ']' ? 1 : -1))); }); return true; }
      return false;
    },
    draw(g, scale) { g.circle(at.x, at.y, (S.zone.radius + 0.5) * CELL).stroke({ width: 1.5 / scale, color: S.zone.zone ? ZONE_COLORS[S.zone.zone] : 0xffffff, alpha: 0.9 }); },
  };
}

// ---------------------------------------------------------------- transit
function transitTool(c: Ctx): ToolHandler {
  let hoverStop: number | null = null, hoverRoad: { id: number; t: number } | null = null;
  const hint = () => update(() => { S.hint = S.transit.mode === 'stop' ? 'Click a street to add a stop · click a stop to edit it' : `Click stops in order (${S.transit.draft.length} so far) · Enter finishes · Esc clears`; });
  hint();
  const stopNear = (p: WPt) => {
    const net = c.game.net;
    let best: number | null = null, bd = snapR(c) + 4;
    for (const s of c.game.transit.stops) { if (!net.segs.has(s.seg)) continue; const q = net.pointAt(s.seg, s.t), d = Math.hypot(q.x - p.x, q.y - p.y); if (d < bd) { bd = d; best = s.id; } }
    return best;
  };
  const addStop = (h: { id: number; t: number }) => {
    const G = c.game, t = structuredClone(G.transit), q = G.net.pointAt(h.id, h.t);
    let muni = G.world.munis[0]?.name ?? 'Stop', bd = Infinity;
    for (const m of G.world.munis) { const d = Math.hypot(m.x - q.x, m.y - q.y); if (d < bd) { bd = d; muni = m.name; } }
    const id = t.nextId++;
    const n = t.stops.filter((s) => s.name.startsWith(muni)).length + 1;
    t.stops.push({ id, seg: h.id, t: h.t, name: `${muni} ${n}`, terminal: false, parkRide: false });
    G.editTransit(t);
    return id;
  };
  let legs: number[][] = [], legsKey = '';
  /** Draft legs along the roads buses would take, recomputed only when the draft or the network changes. */
  const draftLegs = () => {
    const key = S.transit.draft.join(',') + ':' + c.game.net.version;
    if (key !== legsKey) { legs = c.game.stopLegs(S.transit.draft); legsKey = key; }
    return legs;
  };
  const draftInfo = () => {
    const L = draftLegs(), net = c.game.net, broken = L.filter((l) => !l.length).length;
    let m = 0;
    for (const e of L.flat()) { const p = net.segs.has(edgeSeg(e)) ? net.geo(edgeSeg(e)).pts : []; for (let i = 1; i < p.length; i++) m += Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y); }
    update(() => { S.readout = S.transit.draft.length < 2 ? null : { lines: [`${S.transit.draft.length} stops · ${(m / 1000).toFixed(1)} km by road`, ...(broken ? [`${broken} leg(s) have no road path (red)`] : ['Enter to create the route'])], state: broken ? 'bad' : 'ok' }; });
  };
  const finish = () => {
    const d = S.transit.draft;
    if (d.length >= 2) {
      const G = c.game, t = structuredClone(G.transit), id = t.nextId++;
      t.routes.push({ id, name: `Route ${t.routes.length + 1}`, kind: 'local', stops: [...d], headway: 600, fleet: 'standard', color: ROUTE_COLORS[t.routes.length % ROUTE_COLORS.length], signalPriority: false });
      G.editTransit(t);
      update(() => { S.sel = { kind: 'route', id }; });
      G.toast(`Route ${t.routes.length} created · ${d.length} stops`);
    }
    update(() => { S.transit.draft = []; S.readout = null; }); hint();
  };
  return {
    cursor: 'crosshair',
    down(p) {
      const st = stopNear(p);
      if (S.transit.mode === 'stop') {
        if (st !== null) update(() => { S.sel = { kind: 'stop', id: st }; });
        else if (hoverRoad) { const id = addStop(hoverRoad); update(() => { S.sel = { kind: 'stop', id }; }); }
        return true;
      }
      const id = st ?? (hoverRoad ? addStop(hoverRoad) : null);
      if (id !== null && S.transit.draft[S.transit.draft.length - 1] !== id) update(() => { S.transit.draft = [...S.transit.draft, id]; });
      hint(); draftInfo();
      return true;
    },
    move(p) {
      hoverStop = stopNear(p);
      const h = nearSeg(c, p, 0, (id) => c.game.net.segs.get(id)!.type !== 'motorway');
      hoverRoad = h ? { id: h.id, t: h.t } : null;
    },
    key(e) {
      if (e.key === 'Enter' && S.transit.mode === 'route') { finish(); return true; }
      if (e.key === 'Escape') { if (!S.transit.draft.length) return false; update(() => { S.transit.draft = []; S.readout = null; }); hint(); return true; }
      return false;
    },
    draw(g, scale) {
      const net = c.game.net, stops = new Map(c.game.transit.stops.map((s) => [s.id, s]));
      const pts = S.transit.draft.map((id) => stops.get(id)).filter((s) => s && net.segs.has(s.seg)).map((s) => net.pointAt(s!.seg, s!.t));
      const L = draftLegs();
      for (const e of L.flat()) { const s = edgeSeg(e); if (!net.segs.has(s)) continue; const p = net.geo(s).pts; g.moveTo(p[0].x, p[0].y); for (let i = 1; i < p.length; i++) g.lineTo(p[i].x, p[i].y); }
      g.stroke({ width: 5 / scale, color: 0x3fd0b0, alpha: 0.85, cap: 'round', join: 'round' });
      L.forEach((l, i) => { if (!l.length && pts[i + 1]) g.moveTo(pts[i].x, pts[i].y).lineTo(pts[i + 1].x, pts[i + 1].y); }); // no road path: straight red line
      g.stroke({ width: 3 / scale, color: 0xff5050, alpha: 0.9 });
      for (const q of pts) g.circle(q.x, q.y, 7 / scale).fill(0x3fd0b0);
      if (hoverStop !== null) { const s = stops.get(hoverStop)!; const q = net.pointAt(s.seg, s.t); g.circle(q.x, q.y, 10).stroke({ width: 2 / scale, color: 0xffffff }); }
      else if (hoverRoad) { const q = net.pointAt(hoverRoad.id, hoverRoad.t); g.circle(q.x, q.y, 6).fill({ color: 0x3fd0b0, alpha: 0.6 }); }
    },
  };
}

// ---------------------------------------------------------------- interchange / blueprint placement
let bpCache: { key: string; bp: Blueprint } | null = null;
export function currentBlueprint(): Blueprint | null {
  const ic = S.ic;
  if (!ic.preset) return ic.bp;
  const key = `${ic.preset}|${ic.opts.main}|${ic.opts.cross}|${ic.opts.rampLanes}`;
  if (bpCache?.key !== key) bpCache = { key, bp: makePreset(ic.preset, ic.opts) };
  return bpCache.bp;
}

function interchangeTool(c: Ctx): ToolHandler {
  let at: WPt = { x: 0, y: 0 }, snapped = false, replace = false, seen = false; // seen: no ghost or build until the pointer is on the map
  let plan: Plan | null = null, planKey = '', planBp: Blueprint | null = null;
  update(() => { S.hint = 'Click to build · Shift+click replaces roads in the way · R / Shift+R rotate · M mirror · +/− resize'; });
  const placement = (): Placement => ({ x: at.x, y: at.y, rot: S.ic.rot, mirror: S.ic.mirror, scale: S.ic.scale });
  const currentPlan = () => {
    const bp = currentBlueprint(); if (!bp) return null;
    const key = `${at.x},${at.y},${S.ic.rot},${S.ic.mirror},${S.ic.scale},${replace},${c.game.net.version}`;
    if (key !== planKey || bp !== planBp) {
      plan = planBlueprint(c.game.net, bp, placement(), replace); planKey = key; planBp = bp;
      const p = plan;
      const joined = p.ports.filter((q) => q.attach).length;
      update(() => {
        S.warnings = [...p.errors, ...p.warnings];
        S.readout = { lines: [p.errors[0] ?? `${joined} of ${p.ports.length} ports join roads`, ...(p.conflicts.length && replace ? [`replaces ${p.conflicts.length} road(s)`] : [])], state: p.errors.length ? 'bad' : p.warnings.length ? 'warn' : joined ? 'snap' : 'ok' };
      });
    }
    return plan;
  };
  let roadA: number | null = null; // road angle at the last snap: the player's quarter-turn choice is measured from it
  return {
    cursor: 'copy',
    move(p, e) {
      at = p; snapped = false; replace = e.shiftKey; seen = true;
      if (!S.ic.snap) return;
      const net = c.game.net, R = Math.max(40, 30 / c.r.cam.scale), hwy = (s: { type: string }) => s.type === 'motorway' || s.type === 'expressway';
      const tangent = (id: number, t: number) => { const q1 = net.pointAt(id, Math.max(0, t - 0.01)), q2 = net.pointAt(id, Math.min(1, t + 0.01)); return Math.atan2(q2.y - q1.y, q2.x - q1.x); };
      const h = net.nearestSeg(p.x, p.y, R, hwy);
      if (!h) return;
      const q = net.pointAt(h.id, h.t);
      let a = tangent(h.id, h.t);
      const raw = a;
      at = { x: q.x, y: q.y };
      // a second highway at a clearly different angle: snap to where the two centrelines meet
      const h2 = net.nearestSeg(p.x, p.y, R * 3, (s) => hwy(s) && s.id !== h.id && Math.abs(Math.sin(tangent(s.id, 0.5) - a)) > 0.5);
      let crossing = false;
      if (h2) {
        const o = net.pointAt(h2.id, h2.t), b2 = tangent(h2.id, h2.t), d = Math.sin(b2 - a);
        const u = ((o.x - q.x) * Math.sin(b2) - (o.y - q.y) * Math.cos(b2)) / d; // distance along the first road
        const x = { x: q.x + Math.cos(a) * u, y: q.y + Math.sin(a) * u };
        if (Math.hypot(x.x - p.x, x.y - p.y) < R * 3) { at = x; crossing = true; }
      }
      // keep the player's quarter-turn relative to the road (main road along it by default), not the last snap's absolute angle
      const k = roadA === null ? 0 : Math.round((S.ic.rot - roadA) / (Math.PI / 2));
      const bp = currentBlueprint();
      if (!crossing && bp && k % 2 === 0) {
        // main road on a curve: put both main ports on the road, so the chord between them is the new main line
        const f = fitChord(net, h.id, h.t, bp.radius * S.ic.scale);
        if (f) { at = { x: f.x, y: f.y }; a = f.rot; }
      }
      a += k * (Math.PI / 2);
      S.ic.rot = a; snapped = true; roadA = raw;
    },
    down(_p, e) {
      const bp = currentBlueprint(); if (!bp || !seen) return true;
      const r = placeBlueprint(c.game.net, bp, placement(), e.shiftKey);
      if (r.errors.length) { c.game.toast(`Can't build here: ${r.errors[0]}`, 'warn'); return true; }
      commit(c, r.added);
      update(() => { S.warnings = [...S.warnings, ...r.warnings]; });
      return true;
    },
    key(e) {
      const k = e.key.toLowerCase();
      if (k === 'r') { update(() => { S.ic.rot += (e.shiftKey ? -1 : 1) * (Math.PI / 12); }); return true; }
      if (k === 'm') { update(() => { S.ic.mirror = !S.ic.mirror; }); return true; }
      if (k === '+' || k === '=' || k === '-') { update(() => { S.ic.scale = Math.max(0.5, Math.min(2, Math.round((S.ic.scale + (k === '-' ? -0.1 : 0.1)) * 10) / 10)); }); return true; }
      return false;
    },
    wheel(e) { if (!e.shiftKey && !e.altKey) return false; update(() => { S.ic.rot += Math.sign(e.deltaY) * (Math.PI / 24); }); return true; },
    draw(g, scale) {
      const pl = seen ? currentPlan() : null; if (!pl) return;
      const bp = pl.bp, bad = pl.errors.length > 0, net = c.game.net, byK = new Map(bp.nodes.map((n) => [n.k, n]));
      g.circle(at.x, at.y, bp.radius).stroke({ width: 1 / scale, color: bad ? 0xff6060 : snapped ? 0x7fd0ff : 0xffffff, alpha: 0.35 });
      for (const id of pl.conflicts) if (net.segs.has(id)) { // roads in the way
        const s = net.segs.get(id)!, A = net.nodes.get(s.a)!, B = net.nodes.get(s.b)!;
        strokeBez(g, c, A, s.c1, s.c2, B); g.stroke({ width: segWidth(s) + 4, color: replace ? 0xffa040 : 0xff4040, alpha: 0.7 });
      }
      const byZ = [...bp.segs].sort((a, b) => (byK.get(a.a)!.z + byK.get(a.b)!.z) - (byK.get(b.a)!.z + byK.get(b.b)!.z));
      for (const s of byZ) {
        const A = byK.get(s.a)!, B = byK.get(s.b)!, d = segDefaults(s.props);
        strokeBez(g, c, A, s.c1, s.c2, B); g.stroke({ width: segWidth(d) + 2, color: 0x05070a, alpha: 0.6 });
        strokeBez(g, c, A, s.c1, s.c2, B); g.stroke({ width: segWidth(d), color: bad ? 0xc05050 : ROAD_SPECS[s.props.type].color, alpha: 0.6 });
      }
      // ports: green = joins a road, white = open end
      for (const p of pl.ports) g.circle(p.x, Y(c, p.y, byK.get(p.k)!.z), 7 / scale).fill({ color: p.attach ? 0x60e090 : 0xffffff, alpha: 0.95 }).stroke({ width: 1.5 / scale, color: 0x05070a });
    },
  };
}

// ---------------------------------------------------------------- capture
function captureTool(c: Ctx): ToolHandler {
  let a: WPt | null = null, b: WPt | null = null;
  update(() => { S.hint = 'Drag a box around roads to save them as a blueprint'; });
  return {
    cursor: 'crosshair',
    down(p) { a = p; b = p; return true; },
    move(p) { if (a) b = p; },
    up() {
      if (!a || !b) return;
      const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
      const net = c.game.net;
      const ids = net.segsInRect(x0, y0, x1, y1).filter((id) => { const g = net.geo(id); return g.minX >= x0 && g.maxX <= x1 && g.minY >= y0 && g.maxY <= y1; });
      a = b = null;
      update(() => { S.capture = ids.length ? ids : null; if (!ids.length) S.hint = 'No roads fully inside the box'; });
    },
    draw(g, scale) { if (a && b) g.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y)).fill({ color: 0x7fd0ff, alpha: 0.08 }).stroke({ width: 1 / scale, color: 0x7fd0ff }); },
  };
}

// ---------------------------------------------------------------- traffic management
function trafficTool(c: Ctx): ToolHandler {
  const base = selectTool(c);
  update(() => { S.hint = 'Click a junction to set its control, signal timing and lane connections'; });
  return {
    ...base, key: undefined,
    down(p) { const n = nearNode(c, p, 0); update(() => { S.sel = n !== undefined ? { kind: 'node', id: n } : null; }); return n !== undefined; },
  };
}

export function makeTool(name: ToolName, c: Ctx): ToolHandler {
  c.r.view.zoning = name === 'zone';
  update(() => { S.warnings = []; S.readout = null; if (name !== 'transit') S.transit.draft = []; if (name !== 'select') S.multi = []; });
  switch (name) {
    case 'road': return roadTool(c);
    case 'bulldoze': return bulldozeTool(c);
    case 'zone': return zoneTool(c);
    case 'transit': return transitTool(c);
    case 'interchange': return interchangeTool(c);
    case 'capture': return captureTool(c);
    case 'traffic': return trafficTool(c);
    case 'upgrade': return upgradeTool(c);
    case 'terrain': return terrainTool(c);
    default: return selectTool(c);
  }
}
