// Pixi scene: camera, terrain, zones/buildings, roads by elevation level, vehicles interpolated
// between simulation frames, signals, analytics overlays, transit, labels and tool previews.
import 'pixi.js/particle-container'; // registers the particle render pipe (not in the default bundle)
import { Application, Container, Graphics, Particle, ParticleContainer, Sprite, Text, Texture } from 'pixi.js';
import type { Game } from '../game/client';
import { CELL } from '../game/world';
import { hash2 } from '../game/rng';
import { LANE_W, ROAD_SPECS, laneOffset, segWidth } from '../game/roads';
import { offsetPts } from '../game/geom';
import { ZONE_COLORS, edgeDir, edgeSeg } from '../game/types';
import { TAZ } from '../sim/sim';
import { terrainCanvas } from './terrain';
import type { Scene3D } from './scene3d';
import { EXPLODE, LEVELS, drawSeg, levelOf, type LevelG, type RoadOpts } from './roads';

export type Overlay = 'none' | 'congestion' | 'speed' | 'capacity' | 'volume' | 'demand' | 'access' | 'ridership' | 'freight';
export interface View { overlay: Overlay; elevColor: boolean; layer: number | null; exploded: boolean; zoning: boolean; selected: { segs: number[]; nodes: number[] } }
export interface WPt { x: number; y: number }
export interface ToolHandler {
  down?(p: WPt, e: PointerEvent): boolean; // false: let the camera pan instead
  move?(p: WPt, e: PointerEvent): void;
  up?(p: WPt, e: PointerEvent): void;
  key?(e: KeyboardEvent): boolean;
  wheel?(e: WheelEvent, p: WPt): boolean;
  draw?(g: Graphics, scale: number): void;
  cancel?(): void; // right-click without dragging
  cursor?: string;
}

const CH = 800; // road/building chunk size, metres
const BG = 0x101418;
const CAR_COLORS = [0xd6dce4, 0xa7b6c6, 0xdcc696, 0xb89aa8];
const lerpAng = (a: number, b: number, t: number) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return a + d * t; };

export function ramp(t: number): number { // green → amber → red → deep red
  const stops = [[0x4c, 0xb0, 0x6c], [0xe0, 0xc0, 0x4c], [0xe0, 0x5a, 0x4c], [0x90, 0x2a, 0x3a]];
  const f = Math.max(0, Math.min(0.999, t)) * (stops.length - 1), i = Math.floor(f), k = f - i, a = stops[i], b = stops[i + 1];
  return (Math.round(a[0] + (b[0] - a[0]) * k) << 16) | (Math.round(a[1] + (b[1] - a[1]) * k) << 8) | Math.round(a[2] + (b[2] - a[2]) * k);
}

interface RoadChunk { sig: string; g: Map<number, LevelG> }
interface BldChunk { tint: Graphics; bld: Graphics; det: Graphics } // det: roof detail and trees, close zoom only

/** Blend a colour towards the map background (k = 1 keeps it). */
function shade(base: number, k: number) {
  k = Math.min(1, k);
  return (((((base >> 16) & 255) * k + 24 * (1 - k)) | 0) << 16) | (((((base >> 8) & 255) * k + 29 * (1 - k)) | 0) << 8) | (((base & 255) * k + 34 * (1 - k)) | 0);
}

/** A few tree crowns scattered in one cell. */
function trees(g: Graphics, X: number, Y: number, h: number, h2: number, count: number) {
  for (let t = 0; t < count; t++) {
    const u = (h * 7.3 + t * 0.618) % 1, v = (h2 * 5.1 + t * 0.382) % 1;
    g.circle(X + 3 + u * (CELL - 6), Y + 3 + v * (CELL - 6), 2 + ((u + v) % 1) * 1.6);
  }
  g.fill({ color: 0x2f5a3a, alpha: 0.9 });
}

export class Renderer {
  app = new Application();
  cam = { x: 0, y: 0, scale: 0.2 };
  view: View = { overlay: 'none', elevColor: false, layer: null, exploded: false, zoning: false, selected: { segs: [], nodes: [] } };
  tool: ToolHandler | null = null;
  mouse: WPt = { x: 0, y: 0 };
  onHover?: (p: WPt) => void;
  gfx: 'fast' | 'realistic' | 'photo' = 'fast';
  private s3d: Scene3D | null = null;
  private terrain!: Sprite;
  private game!: Game;
  private root = new Container();
  private zoneTint = new Container(); private buildings = new Container();
  private lv: Container[][] = [];   // per level: shadow, casing, fill, marks
  private veh: ParticleContainer[] = [];
  private parts: Particle[][] = [[], [], []];
  private signals = new Graphics(); private overlay = new Graphics(); private transit = new Graphics();
  private select = new Graphics(); private preview = new Graphics();
  private labels = new Container();
  private roadChunks = new Map<number, RoadChunk>();
  private bldChunks = new Map<number, BldChunk>();
  private prevCells: { z: Uint8Array; l: Uint8Array } | null = null;
  private seen = { net: -1, cells: -1, edges: -1, transit: '', opts: '', labels: -1, sel: '', terrain: 0 };
  private el!: HTMLElement;
  private pan: { x: number; y: number; cx: number; cy: number } | null = null;
  private keys = new Set<string>();
  /** Eased zoom target, anchored at a screen point; and an eased camera flight. */
  private zoomTo: { scale: number; sx: number; sy: number } | null = null;
  private fly: { x: number; y: number; scale: number } | null = null;
  /** Wheel zoom sensitivity multiplier (settings). */
  zoomSens = +(localStorage.getItem('viaform.zoomSens') ?? 1) || 1;
  private disposed = false;
  private cleanup: (() => void)[] = [];

  async init(el: HTMLElement, game: Game) {
    this.el = el; this.game = game;
    el.style.background = '#' + BG.toString(16).padStart(6, '0'); // Pixi stays transparent so the 3D view can show through
    await this.app.init({ resizeTo: el, backgroundAlpha: 0, antialias: true, resolution: Math.min(2, devicePixelRatio), autoDensity: true });
    if (this.disposed) { this.app.destroy(true); return; }
    el.appendChild(this.app.canvas);
    const W = game.world;
    const { canvas, res } = terrainCanvas(W);
    const terrain = new Sprite(Texture.from(canvas)); terrain.scale.set(res);
    this.terrain = terrain; this.app.canvas.style.position = 'relative'; // stays above the 3D canvas
    this.root.addChild(terrain, this.zoneTint, this.buildings);
    for (let l = 0; l < LEVELS; l++) {
      const set = [new Container(), new Container(), new Container(), new Container()];
      this.lv.push(set); this.root.addChild(...set);
      // vehicles sit under bridges: tunnel traffic after level 0, grade traffic after level 1, the rest on top
      if (l <= 1) this.root.addChild(this.makeVeh(l));
      if (l === 1) this.root.addChild(this.signals);
    }
    this.lv[0].forEach((c) => (c.alpha = 0.85));
    this.root.addChild(this.makeVeh(2), this.overlay, this.transit, this.select, this.labels, this.preview);
    this.app.stage.addChild(this.root);
    this.cam = { x: W.size / 2, y: W.size / 2, scale: Math.min(el.clientWidth, el.clientHeight) / (W.mode === 'lab' ? 2400 : 3500) };
    if (W.munis[0] && W.mode !== 'lab') { this.cam.x = W.munis[0].x; this.cam.y = W.munis[0].y; this.cam.scale = 0.35; }
    this.bindInput();
    this.app.ticker.add(() => this.frame());
  }

  private makeVeh(i: number) {
    const c = new ParticleContainer({ dynamicProperties: { position: true, rotation: true, vertex: true, color: true, uvs: false } });
    if (i === 0) c.alpha = 0.35;
    this.veh[i] = c; return c;
  }

  destroy() {
    this.disposed = true;
    for (const f of this.cleanup) f();
    this.s3d?.dispose();
    if (this.app.renderer) this.app.destroy(true, { children: true });
  }

  screenToWorld(sx: number, sy: number): WPt {
    const r = this.el.getBoundingClientRect();
    return { x: (sx - r.left - r.width / 2) / this.cam.scale + this.cam.x, y: (sy - r.top - r.height / 2) / this.cam.scale + this.cam.y };
  }
  worldToScreen(p: WPt): WPt {
    return { x: (p.x - this.cam.x) * this.cam.scale + this.el.clientWidth / 2, y: (p.y - this.cam.y) * this.cam.scale + this.el.clientHeight / 2 };
  }
  lookAt(x: number, y: number, scale?: number) { this.cam = this.clamped(x, y, scale ?? this.cam.scale); this.fly = this.zoomTo = null; }
  /** Screen space covered by the top bar and the tool dock: framing centres in what is left. */
  inset = { top: 48, bottom: 136, left: 0, right: 0 }; // top bar; toolbar + option strip (the hint may overlay the map); side panels, set by the UI before a fit
  /** Smallest zoom: the whole region just fits the free screen. */
  minScale() { const size = this.game.world.size; return Math.min(this.el.clientWidth / size, (this.el.clientHeight - this.inset.top - this.inset.bottom) / size) * 0.92; }
  /** Glide (or jump) the camera so the box fills the free screen. */
  fitBox(x0: number, y0: number, x1: number, y1: number, instant = false) {
    const I = this.inset, s = Math.min((this.el.clientWidth - I.left - I.right) / Math.max(50, x1 - x0), (this.el.clientHeight - I.top - I.bottom) / Math.max(50, y1 - y0)) * 0.92;
    const dx = (I.left - I.right) / 2 / s, dy = (I.top - I.bottom) / 2 / s; // box centre goes to the middle of the free screen
    const f = this.clamped((x0 + x1) / 2 - dx, (y0 + y1) / 2 - dy, s);
    if (instant) { this.cam = f; this.fly = this.zoomTo = null; } else { this.fly = f; this.zoomTo = null; }
  }
  /** A camera that keeps the world on screen: wholly inside the screen when smaller than it, otherwise no blank gutter past the edges. */
  clamped(x: number, y: number, scale: number) {
    const size = this.game.world.size, W = this.el.clientWidth, Hu = this.el.clientHeight - this.inset.top - this.inset.bottom;
    const s = Math.max(this.minScale(), Math.min(12, scale)), dy = (this.inset.top - this.inset.bottom) / 2 / s;
    const h = (span: number) => span / 2 / s, fit = (v: number, span: number) => (size * s <= span ? Math.max(size - h(span), Math.min(h(span), v)) : Math.max(h(span), Math.min(size - h(span), v)));
    return { x: fit(x, W), y: fit(y + dy, Hu) - dy, scale: s };
  }
  invalidate() { this.seen.opts = ''; this.seen.net = -1; this.seen.edges = -1; this.seen.transit = ''; this.seen.sel = ''; }

  private bindInput() {
    const cv = this.app.canvas;
    const down = (e: PointerEvent) => {
      cv.setPointerCapture(e.pointerId);
      const p = this.screenToWorld(e.clientX, e.clientY);
      if (e.button === 0 && this.tool?.down?.(p, e)) return;
      this.pan = { x: e.clientX, y: e.clientY, cx: this.cam.x, cy: this.cam.y };
    };
    const move = (e: PointerEvent) => {
      const p = this.screenToWorld(e.clientX, e.clientY); this.mouse = p;
      if (this.pan) {
        this.fly = null;
        this.cam = this.clamped(this.pan.cx - (e.clientX - this.pan.x) / this.cam.scale, this.pan.cy - (e.clientY - this.pan.y) / this.cam.scale, this.cam.scale);
        return;
      }
      this.tool?.move?.(p, e); this.onHover?.(p);
    };
    const up = (e: PointerEvent) => {
      if (this.pan) { const still = Math.hypot(e.clientX - this.pan.x, e.clientY - this.pan.y) < 4; this.pan = null; if (e.button === 2 && still) this.tool?.cancel?.(); return; }
      if (e.button === 0) this.tool?.up?.(this.screenToWorld(e.clientX, e.clientY), e);
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = this.screenToWorld(e.clientX, e.clientY);
      if (this.tool?.wheel?.(e, p)) return;
      void p;
      // pixel deltas vary by device; clamp a single notch so trackpads and wheels feel alike
      const dy = Math.max(-120, Math.min(120, e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY));
      const r = this.el.getBoundingClientRect(), from = this.zoomTo?.scale ?? this.cam.scale;
      this.zoomTo = { scale: Math.max(this.minScale(), Math.min(12,from * Math.exp(-dy * 0.0022 * this.zoomSens))), sx: e.clientX - r.left, sy: e.clientY - r.top };
      this.fly = null;
    };
    const kd = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.('input,textarea,select')) return;
      if (this.tool?.key?.(e)) { e.preventDefault(); return; }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) this.keys.add(e.key.toLowerCase()); // shortcuts can swallow their keyup
    };
    const ku = (e: KeyboardEvent) => this.keys.delete(e.key.toLowerCase());
    const ctx = (e: Event) => e.preventDefault();
    cv.addEventListener('pointerdown', down); cv.addEventListener('pointermove', move); cv.addEventListener('pointerup', up);
    cv.addEventListener('wheel', wheel, { passive: false }); cv.addEventListener('contextmenu', ctx);
    window.addEventListener('keydown', kd); window.addEventListener('keyup', ku);
    const blur = () => this.keys.clear(); window.addEventListener('blur', blur);
    this.cleanup.push(() => { window.removeEventListener('keydown', kd); window.removeEventListener('keyup', ku); window.removeEventListener('blur', blur); });
  }

  // ------------------------------------------------------------------ frame
  private frame() {
    const g = this.game, dt = this.app.ticker.deltaMS / 1000, c = this.cam;
    const ease = 1 - Math.exp(-dt * 16);
    if (this.zoomTo) { // the world point under the cursor stays put while the scale eases in log space
      const z = this.zoomTo, W = this.el.clientWidth / 2, H = this.el.clientHeight / 2;
      const wx = (z.sx - W) / c.scale + c.x, wy = (z.sy - H) / c.scale + c.y;
      const ns = Math.abs(Math.log(z.scale / c.scale)) < 0.003 ? z.scale : c.scale * Math.pow(z.scale / c.scale, ease);
      c.x = wx - (z.sx - W) / ns; c.y = wy - (z.sy - H) / ns; c.scale = ns;
      if (ns === z.scale) this.zoomTo = null;
    }
    if (this.fly) {
      const f = this.fly, e2 = 1 - Math.exp(-dt * 5);
      c.x += (f.x - c.x) * e2; c.y += (f.y - c.y) * e2; c.scale *= Math.pow(f.scale / c.scale, e2);
      if (Math.hypot(f.x - c.x, f.y - c.y) * c.scale < 0.5 && Math.abs(Math.log(f.scale / c.scale)) < 0.003) { c.x = f.x; c.y = f.y; c.scale = f.scale; this.fly = null; }
    }
    const sp = 700 * dt / Math.sqrt(c.scale), k = this.keys;
    if (k.has('w') || k.has('arrowup')) c.y -= sp; if (k.has('s') || k.has('arrowdown')) c.y += sp;
    if (k.has('a') || k.has('arrowleft')) c.x -= sp; if (k.has('d') || k.has('arrowright')) c.x += sp;
    Object.assign(c, this.clamped(c.x, c.y, c.scale));
    this.root.scale.set(c.scale);
    this.root.position.set(this.el.clientWidth / 2 - c.x * c.scale, this.el.clientHeight / 2 - c.y * c.scale);
    if (!g.ready) return;
    const opts: RoadOpts = { scale: Math.pow(2, Math.round(Math.log2(c.scale) * 2) / 2), elevColor: this.view.elevColor, exploded: this.view.exploded, markings: c.scale >= 2.2 };
    const ok = `${opts.scale}|${opts.elevColor}|${opts.exploded}|${opts.markings}`;
    if (ok !== this.seen.opts) { this.seen.opts = ok; for (const ch of this.roadChunks.values()) ch.sig = ''; this.seen.net = -1; this.seen.labels = -1; }
    if (this.seen.net !== g.net.version) { this.seen.net = g.net.version; this.buildRoads(opts); this.seen.edges = -1; this.seen.transit = ''; this.seen.sel = ''; }
    if (this.seen.terrain !== g.terrainVer) { // the ground was reshaped: redraw the relief
      this.seen.terrain = g.terrainVer;
      const old = this.terrain.texture; this.terrain.texture = Texture.from(terrainCanvas(g.world).canvas); old.destroy(true);
      // shortcut: the 3D scene keeps the terrain it was built with until the region is reopened
    }
    if (this.seen.cells !== g.cellsVer) { this.seen.cells = g.cellsVer; this.buildCells(); }
    const ea = g.edges?.at ?? 0;
    if (this.seen.edges !== ea) { this.seen.edges = ea; this.drawOverlay(); }
    const tk = `${g.transitVer}|${g.net.version}|${Math.round(Math.log2(c.scale) * 2)}`; // line and stop sizes follow the zoom, paths follow the roads
    if (this.seen.transit !== tk) { this.seen.transit = tk; this.drawTransit(); }
    const selKey = JSON.stringify(this.view.selected);
    if (this.seen.sel !== selKey) { this.seen.sel = selKey; this.drawSelection(); }
    if (this.seen.labels !== g.netVer) { this.seen.labels = g.netVer; this.buildLabels(); }
    this.cull();
    this.layerAlpha();
    this.drawVehicles();
    this.drawSignals();
    for (const t of this.labels.children) t.scale.set(1 / c.scale);
    const lw = (this.el.clientWidth / 2 + 300) / c.scale, lh = (this.el.clientHeight / 2 + 300) / c.scale; // 300 px: room for a label's text
    this.labels.children.forEach((t) => {
      const lab = t as Text & { minScale?: number };
      t.visible = c.scale >= (lab.minScale ?? 0) && Math.abs(t.x - c.x) < lw && Math.abs(t.y - c.y) < lh;
    });
    this.preview.clear();
    this.tool?.draw?.(this.preview, c.scale);
    this.zoneTint.alpha = this.view.zoning ? 0.55 : 0.13;
    this.zoneTint.visible = this.gfx === 'fast' || this.view.zoning;
    if (this.gfx !== 'fast') this.s3d?.frame(c, this.el.clientWidth, this.el.clientHeight);
  }

  /** Fast: the flat Pixi map. Realistic: a three.js scene under a transparent Pixi layer of overlays, tools and labels,
   *  built lazily around the view. Photo: the same scene with everything kept loaded at full detail. */
  async setGraphics(mode: 'fast' | 'realistic' | 'photo') {
    this.gfx = mode;
    const real = mode !== 'fast';
    if (real && !this.s3d) {
      const { Scene3D } = await import('./scene3d'); // three.js loads only when first asked for
      if (this.disposed || this.gfx === 'fast') return;
      this.s3d = new Scene3D(this.game); this.el.prepend(this.s3d.canvas);
    }
    if (this.s3d) { this.s3d.photo = this.gfx === 'photo'; this.s3d.canvas.style.display = real ? 'block' : 'none'; }
    this.terrain.visible = this.buildings.visible = !real;
    this.lv.forEach((set, l) => { if (l > 0) for (const c of set) c.visible = !real; }); // tunnels keep their dashed outline
    this.veh.forEach((c, i) => { c.visible = !real || i === 0; });
  }

  private layerAlpha() {
    const L = this.view.layer;
    for (let l = 0; l < LEVELS; l++) for (const c of this.lv[l]) c.alpha = L === null ? (l === 0 ? 0.85 : 1) : l === L ? 1 : 0.16;
    this.veh[0].alpha = L === null ? 0.35 : L === 0 ? 1 : 0.1;
    this.veh[1].alpha = L === null || L === 1 ? 1 : 0.15;
    this.veh[2].alpha = L === null || L >= 2 ? 1 : 0.15;
  }

  private cull() {
    const c = this.cam, hw = this.el.clientWidth / 2 / c.scale + 400, hh = this.el.clientHeight / 2 / c.scale + 400;
    const vis = (key: number) => { const cx = Math.floor(key / 1000) * CH, cy = (key % 1000) * CH; return cx + CH > c.x - hw && cx < c.x + hw && cy + CH > c.y - hh && cy < c.y + hh; };
    for (const [key, ch] of this.roadChunks) { const v = vis(key); for (const lg of ch.g.values()) for (const gr of lg) gr.visible = v; }
    for (const [key, ch] of this.bldChunks) { const v = vis(key); ch.tint.visible = v; ch.bld.visible = v && c.scale > 0.08; ch.det.visible = v && c.scale > 0.5; }
  }

  // ------------------------------------------------------------------ roads
  private buildRoads(o: RoadOpts) {
    const net = this.game.net, by = new Map<number, number[]>();
    for (const s of net.segs.values()) {
      const gm = net.geo(s.id), k = Math.floor((gm.minX + gm.maxX) / 2 / CH) * 1000 + Math.floor((gm.minY + gm.maxY) / 2 / CH);
      let l = by.get(k); if (!l) by.set(k, (l = [])); l.push(s.id);
    }
    for (const [k, ch] of this.roadChunks) if (!by.has(k)) { this.freeChunk(ch); this.roadChunks.delete(k); }
    for (const [k, ids] of by) {
      const sig = ids.map((id) => net.geoSig(id)).join(',');
      const old = this.roadChunks.get(k);
      if (old && old.sig === sig) continue;
      if (old) this.freeChunk(old);
      const ch: RoadChunk = { sig, g: new Map() };
      const L = (lv: number) => {
        let lg = ch.g.get(lv);
        if (!lg) { lg = [new Graphics(), new Graphics(), new Graphics(), new Graphics()]; lg.forEach((gr, i) => this.lv[lv][i].addChild(gr)); ch.g.set(lv, lg); }
        return lg;
      };
      // higher-ranked roads last so their fills win at junctions
      ids.sort((a, b) => ROAD_SPECS[net.segs.get(a)!.type].rank - ROAD_SPECS[net.segs.get(b)!.type].rank);
      for (const id of ids) drawSeg(net, net.segs.get(id)!, L, o);
      this.roadChunks.set(k, ch);
    }
  }
  private freeChunk(ch: RoadChunk) { for (const lg of ch.g.values()) for (const gr of lg) gr.destroy(); }

  // ------------------------------------------------------------------ zones & buildings
  private buildCells() {
    const g = this.game, W = g.world, cw = W.cw, n = CH / CELL, zt = g.zoneType, lvl = g.level;
    const prev = this.prevCells;
    for (let by = 0; by * n < cw; by++) for (let bx = 0; bx * n < cw; bx++) {
      const key = bx * 1000 + by;
      let dirty = !prev || !this.bldChunks.has(key);
      if (!dirty) for (let y = by * n; y < Math.min(cw, by * n + n) && !dirty; y++) for (let x = bx * n; x < Math.min(cw, bx * n + n); x++) {
        const i = y * cw + x; if (zt[i] !== prev!.z[i] || lvl[i] !== prev!.l[i]) { dirty = true; break; }
      }
      if (!dirty) continue;
      let ch = this.bldChunks.get(key);
      if (!ch) { ch = { tint: new Graphics(), bld: new Graphics(), det: new Graphics() }; this.zoneTint.addChild(ch.tint); this.buildings.addChild(ch.bld, ch.det); this.bldChunks.set(key, ch); }
      ch.tint.clear(); ch.bld.clear(); ch.det.clear();
      for (let y = by * n; y < Math.min(cw, by * n + n); y++) for (let x = bx * n; x < Math.min(cw, bx * n + n); x++) {
        const i = y * cw + x, z = zt[i], X = x * CELL, Y = y * CELL;
        const h = hash2(x, y, W.seed), h2 = hash2(y, x, W.seed + 1);
        if (!z) { if (W.forest[i] && !W.water[i]) trees(ch.det, X, Y, h, h2, 2 + ((h * 3) | 0)); continue; }
        ch.tint.rect(X, Y, CELL, CELL).fill(ZONE_COLORS[z]);
        const L = lvl[i];
        if (!L) { ch.tint.rect(X + 4, Y + 4, CELL - 8, CELL - 8).fill({ color: 0x101418, alpha: 0.7 }); continue; } // zoned but not built yet: hollow square
        const base = ZONE_COLORS[z], k = 0.35 + Math.min(4, L) * 0.08;
        const col = shade(base, k), roof = shade(base, k + 0.18), dark = 0x181c21;
        const size = Math.min(CELL - 3, [0, 8, 12, 16, 18][Math.min(4, L)] + h * 3);
        const ox = X + 1.5 + (CELL - 3 - size) * h2, oy = Y + 1.5 + (CELL - 3 - size) * h;
        switch (z) {
          case 1: // residential: houses, then terraces, then courtyard blocks
            if (L === 1 && h > 0.45) { ch.bld.rect(X + 2, Y + 2, 7, 7).rect(X + 11, Y + 10, 7, 7).fill(col); ch.det.moveTo(X + 2, Y + 5.5).lineTo(X + 9, Y + 5.5).moveTo(X + 11, Y + 13.5).lineTo(X + 18, Y + 13.5).stroke({ width: 0.6, color: roof }); }
            else if (L >= 3) { ch.bld.rect(X + 1.5, Y + 1.5, CELL - 3, CELL - 3).fill(col); ch.bld.rect(X + 6, Y + 6, CELL - 12, CELL - 12).fill(dark); }
            else { ch.bld.rect(ox, oy, size, size * 0.8).fill(col); ch.det.moveTo(ox, oy + size * 0.4).lineTo(ox + size, oy + size * 0.4).stroke({ width: 0.6, color: roof }); }
            break;
          case 2: // commercial: broad shopfronts
            ch.bld.rect(X + 1.5, Y + 1.5 + h * 4, CELL - 3, Math.max(8, size * 0.7)).fill(col);
            ch.det.rect(X + 3, Y + 3 + h * 4, CELL - 6, 1.2).fill(roof);
            break;
          case 3: // industrial: long sheds with roof ribs, the odd tank
            ch.bld.rect(X + 1, Y + 2 + h2 * 3, CELL - 2, CELL * 0.55).fill(col);
            for (let r = 1; r < 4; r++) ch.det.moveTo(X + (CELL * r) / 4, Y + 3 + h2 * 3).lineTo(X + (CELL * r) / 4, Y + 1 + h2 * 3 + CELL * 0.55).stroke({ width: 0.5, color: roof });
            if (h > 0.6) ch.bld.circle(X + CELL * 0.75, Y + CELL * 0.82, 2.6).fill(roof);
            break;
          case 4: // office: towers with rooftop plant
            ch.bld.rect(ox, oy, size, size).fill(col);
            if (L >= 2) ch.det.rect(ox + size * 0.3, oy + size * 0.3, size * 0.4, size * 0.4).fill(roof);
            break;
          case 6: // civic: parks with trees, or a building round a courtyard
            if (h < 0.5) { ch.bld.rect(X + 1, Y + 1, CELL - 2, CELL - 2).fill(0x2c4a33); trees(ch.det, X, Y, h, h2, 3); }
            else { ch.bld.rect(X + 2, Y + 2, CELL - 4, CELL - 4).fill(col); ch.bld.rect(X + 7, Y + 7, CELL - 14, CELL - 14).fill(roof); }
            break;
          default: ch.bld.rect(ox, oy, size, size * (0.75 + h2 * 0.25)).fill(col);
        }
      }
    }
    this.prevCells = { z: zt.slice(), l: lvl.slice() };
  }

  // ------------------------------------------------------------------ vehicles
  private drawVehicles() {
    const F = this.game.frames, cur = F.cur;
    if (!cur) return;
    const prev = F.prev, span = Math.max(1, F.tCur - F.tPrev), t = Math.min(1, (performance.now() - F.tCur) / span);
    const n = cur.length / 5, c = this.cam, boost = Math.max(1, 6 / (4.4 * c.scale)) /* cars stay >= 6 px long */, ex = this.view.exploded;
    for (let li = 0; li < 3; li++) {
      const P = this.parts[li], pc = this.veh[li];
      while (P.length < n) { const p = new Particle({ texture: Texture.WHITE, anchorX: 0.5, anchorY: 0.5, alpha: 0 }); P.push(p); pc.addParticle(p); }
    }
    for (let i = 0; i < this.parts[0].length; i++) {
      const o = i * 5, info = i < n ? cur[o + 4] : -1;
      let li = -1, x = 0, y = 0, a = 0;
      if (info >= 0) {
        x = cur[o]; y = cur[o + 1]; a = cur[o + 2];
        const z = cur[o + 3];
        if (prev && prev.length > o + 4 && prev[o + 4] >= 0 && Math.abs(prev[o] - x) + Math.abs(prev[o + 1] - y) < 40) {
          x = prev[o] + (x - prev[o]) * t; y = prev[o + 1] + (y - prev[o + 1]) * t; a = lerpAng(prev[o + 2], a, t);
        }
        if (ex) y -= z * EXPLODE;
        const lv = levelOf(z); li = lv === 0 ? 0 : lv === 1 ? 1 : 2;
      }
      for (let k = 0; k < 3; k++) {
        const p = this.parts[k][i];
        if (k !== li) { p.alpha = 0; continue; }
        const kind = info & 3, col = (info >> 2) & 3, brake = info & 16;
        p.x = x; p.y = y; p.rotation = a; p.alpha = 1;
        const len = kind === 0 ? 4.4 : kind === 1 ? 12 : 9.5, wid = kind === 0 ? 1.9 : 2.5;
        p.scaleX = len * boost; p.scaleY = wid * boost;
        p.tint = brake && c.scale > 1 ? 0xff7a6a : kind === 1 ? 0x3fd0b0 : kind === 2 ? 0x9aa6b2 : CAR_COLORS[col];
      }
    }
  }

  // ------------------------------------------------------------------ signals
  private drawSignals() {
    const g = this.signals, G = this.game; g.clear();
    if (this.cam.scale < 0.5) return;
    const graph = G.laneGraph(), S = G.frames.signals, c = this.cam;
    const hw = this.el.clientWidth / 2 / c.scale + 60, hh = this.el.clientHeight / 2 / c.scale + 60;
    // MUTCD 3B.16: a solid white stop line across the approach lanes at signals and stop signs
    if (c.scale >= 2.2) for (const info of graph.nodes.values()) {
      if (info.control === 'priority') continue;
      const n = G.net.nodes.get(info.id); if (!n || Math.abs(n.x - c.x) > hw || Math.abs(n.y - c.y) > hh) continue;
      for (const e of info.inEdges) for (const lid of graph.edges.get(e)?.lanes ?? []) {
        const P = graph.lanes[lid].poly, k = P.xs.length - 1;
        const hx = P.xs[k] - P.xs[k - 1], hy = P.ys[k] - P.ys[k - 1], l = Math.hypot(hx, hy) || 1;
        const nx = (-hy / l) * LANE_W / 2, ny = (hx / l) * LANE_W / 2, x = P.xs[k] - (hx / l) * 0.6, y = P.ys[k] - (hy / l) * 0.6 - (this.view.exploded ? P.zs[k] * EXPLODE : 0);
        g.moveTo(x - nx, y - ny).lineTo(x + nx, y + ny).stroke({ width: 0.45, color: 0xe8ecf0, alpha: 0.8 });
      }
    }
    for (let i = 0; i + 2 < S.length; i += 3) {
      const info = graph.nodes.get(S[i]); if (!info) continue;
      const n = G.net.nodes.get(S[i]); if (n && (Math.abs(n.x - c.x) > hw || Math.abs(n.y - c.y) > hh)) continue; // off-screen junction
      const phase = info.phases[S[i + 1]] ?? [], st = S[i + 2];
      for (const e of info.inEdges) {
        const ed = graph.edges.get(e); if (!ed) continue;
        const green = phase.includes(e);
        const col = green ? (st === 0 ? 0x5ad07a : st === 1 ? 0xe8c04c : 0xe0564c) : 0xe0564c;
        for (const lid of ed.lanes) {
          const P = graph.lanes[lid].poly, k = P.xs.length - 1;
          g.circle(P.xs[k], P.ys[k] - (this.view.exploded ? P.zs[k] * EXPLODE : 0), 0.9).fill(col);
        }
      }
    }
  }

  // ------------------------------------------------------------------ overlays
  private drawOverlay() {
    const g = this.overlay, G = this.game, E = G.edges, ov = this.view.overlay;
    g.clear();
    if (ov === 'none' || !E) return;
    if (ov === 'demand' || ov === 'access') {
      let m = 1e-6; for (let z = 0; z * 2 < E.taz.length; z++) m = Math.max(m, E.taz[z * 2]);
      for (let z = 0; z * 2 < E.taz.length; z++) {
        const v = ov === 'demand' ? E.taz[z * 2] / m : E.taz[z * 2 + 1];
        if (v < 0.02) continue;
        g.rect((z % E.tw) * TAZ + 2, Math.floor(z / E.tw) * TAZ + 2, TAZ - 4, TAZ - 4).fill({ color: ov === 'demand' ? ramp(1 - Math.sqrt(v)) : ramp(1 - v), alpha: 0.18 + 0.3 * v });
      }
      return;
    }
    const graph = G.laneGraph(), net = G.net, st = E.stats;
    let maxF = 1; if (ov === 'volume' || ov === 'freight') for (let i = 1; i < st.length; i += 6) maxF = Math.max(maxF, ov === 'freight' ? st[i] * st[i + 2] : st[i]);
    for (const ed of graph.edges.values()) {
      const o = ed.id * 6; if (o + 5 >= st.length) continue;
      const s = net.segs.get(ed.seg); if (!s) continue;
      const n = edgeDir(ed.id) ? s.lanesB : s.lanesF; if (!n) continue;
      let col: number, w = n * 3.5, a = 0.85;
      const vc = st[o + 2], flow = st[o + 1];
      switch (ov) {
        case 'congestion': col = ramp(vc / 1.2); break;
        case 'speed': col = ramp((1 - st[o]) * 1.4); break;
        case 'capacity': { const cap = n * ROAD_SPECS[s.type].capPerLane; col = ramp(1 - Math.min(1, cap / 6000)); w = Math.max(2, cap / 600); break; }
        case 'volume': col = ramp(flow / maxF); w = Math.max(1.5, (flow / maxF) * 24); a = flow > 1 ? 0.85 : 0.15; break;
        case 'freight': { const tr = flow * st[o + 3]; col = ramp(tr / maxF * 3); w = Math.max(1, tr / maxF * 60); a = tr > 0.5 ? 0.85 : 0.1; break; }
        case 'ridership': col = 0x3fd0b0; w = Math.min(20, st[o + 5] * 3); a = st[o + 5] > 0 ? 0.9 : 0; break;
        default: continue;
      }
      if (a <= 0) continue;
      const mid = (laneOffset(s, edgeDir(ed.id), 0) + laneOffset(s, edgeDir(ed.id), n - 1)) / 2;
      const pts = net.geo(s.id).pts, base = edgeDir(ed.id) ? [...pts].reverse() : pts;
      const off = s.lanesF && s.lanesB ? offsetPts(base, mid) : base;
      g.moveTo(off[0].x, off[0].y); for (let i = 1; i < off.length; i++) g.lineTo(off[i].x, off[i].y);
      g.stroke({ width: Math.max(w, 1.5 / this.cam.scale), color: col, alpha: a, cap: 'butt' });
    }
  }

  private drawTransit() {
    const g = this.transit, G = this.game, net = G.net; g.clear();
    const stops = new Map(G.transit.stops.map((s) => [s.id, s]));
    const paths = G.routePaths();
    for (const r of G.transit.routes) {
      const path = paths.get(r.id);
      if (path) for (const e of path) {
        const s = net.segs.get(edgeSeg(e)); if (!s) continue;
        const pts = net.geo(s.id).pts;
        g.moveTo(pts[0].x, pts[0].y); for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
      }
      g.stroke({ width: Math.max(3 / this.cam.scale, segWidth({ lanesF: 1, lanesB: 1, median: 0, shoulder: false }) * 0.5), color: r.color, alpha: 0.75, cap: 'round', join: 'round' });
    }
    for (const s of stops.values()) {
      if (!net.segs.has(s.seg)) continue;
      const p = net.pointAt(s.seg, s.t), k = Math.max(1, 1.2 / this.cam.scale), r = (s.terminal ? 9 : 6) * k; // >= ~7 px on screen
      g.circle(p.x, p.y, r).fill(0x0b0e12).stroke({ width: 2.2 * k, color: s.parkRide ? 0x6a9cf0 : 0x3fd0b0 });
    }
  }

  private drawSelection() {
    const g = this.select, net = this.game.net; g.clear();
    for (const id of this.view.selected.segs) {
      const s = net.segs.get(id); if (!s) continue;
      const pts = net.geo(id).pts, ex = this.view.exploded;
      g.moveTo(pts[0].x, pts[0].y - (ex ? pts[0].z * EXPLODE : 0));
      for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y - (ex ? pts[i].z * EXPLODE : 0));
      g.stroke({ width: segWidth(s) + 4, color: 0x7fd0ff, alpha: 0.35, cap: 'round', join: 'round' });
    }
    for (const id of this.view.selected.nodes) { const n = net.nodes.get(id); if (n) g.circle(n.x, n.y - (this.view.exploded ? n.z * EXPLODE : 0), 7).stroke({ width: 2, color: 0x7fd0ff }); }
  }

  // ------------------------------------------------------------------ labels
  private buildLabels() {
    const G = this.game;
    for (const c of this.labels.removeChildren()) c.destroy();
    const add = (text: string, x: number, y: number, size: number, fill: number, minScale: number, bg?: number) => {
      const t = new Text({ text, style: { fontFamily: 'Inter, system-ui, sans-serif', fontSize: size, fill, fontWeight: '600', letterSpacing: size > 12 ? 2 : 0.5 }, resolution: 2 }) as Text & { minScale?: number };
      t.anchor.set(0.5); t.position.set(x, y); t.minScale = minScale;
      if (bg !== undefined) {
        const box = new Graphics().roundRect(-t.width / 2 - 4, -t.height / 2 - 1, t.width + 8, t.height + 2, 3).fill(bg);
        const c = new Container() as Container & { minScale?: number }; c.addChild(box, t); t.position.set(0, 0); c.position.set(x, y); c.minScale = minScale;
        this.labels.addChild(c); return;
      }
      this.labels.addChild(t);
    };
    if (G.world.mode !== 'lab') for (const m of G.world.munis) add(m.name.toUpperCase(), m.x, m.y - 60, 11 + m.size * 2, 0xc8d0d8, 0.06);
    // shortcut: one Text per elevated segment, built eagerly; pool or cull if big interchange networks get slow
    for (const s of G.net.segs.values()) {
      const p = G.net.pointAt(s.id, 0.5), z = Math.round(p.z);
      if (z > 2 || z < -3) add(`${z > 0 ? '+' : '−'}${Math.abs(z)} m`, p.x, p.y - (this.view.exploded ? z * EXPLODE : 0), 9, z > 0 ? 0xffe0a0 : 0xa8b4ff, 1.1, 0x0b0e12);
    }
    for (const h of G.highways) {
      const ids = [...h.ids].sort((a, b) => G.net.length(b) - G.net.length(a)).slice(0, Math.max(1, Math.floor(h.ids.length / 8)));
      for (const id of ids) { if (!G.net.segs.has(id)) continue; const p = G.net.pointAt(id, 0.5); add(h.label, p.x, p.y, 10, 0xffffff, 0.12, G.net.segs.get(id)!.type === 'motorway' ? 0xb0384e : 0xb05a38); }
    }
  }
}
