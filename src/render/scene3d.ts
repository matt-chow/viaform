// "Realistic" graphics mode: a three.js scene drawn under the (transparent) Pixi canvas. The camera looks
// straight down so ground level lines up exactly with Pixi's overlays, tools and labels.
// Everything lives in `root`, which is mirrored in y so it uses the game's coordinates (x right, y down, z up).
import * as THREE from 'three';
import type { Game } from '../game/client';
import { CELL } from '../game/world';
import { hash2 } from '../game/rng';
import { segWidth } from '../game/roads';
import type { SegData } from '../game/types';
import { terrainCanvas } from './terrain';
import * as A from './assets3d';

const CH = 800, FOV = 30, TUNNEL = -3;
type P = { x: number; y: number; z: number };
const WALLS = [0xf2efe8, 0xe8dccb, 0xd9d4cc, 0xcfc6b8, 0xe6d2c0, 0xdfe3e6];

/** Walk a polyline every `step` metres, calling f with the point and unit tangent. */
function walk(pts: P[], step: number, start: number, f: (x: number, y: number, z: number, tx: number, ty: number) => void) {
  let next = start, acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], l = Math.hypot(b.x - a.x, b.y - a.y);
    if (!l) continue;
    while (next <= acc + l) { const k = (next - acc) / l; f(a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k, a.z + (b.z - a.z) * k, (b.x - a.x) / l, (b.y - a.y) / l); next += step; }
    acc += l;
  }
}

/** Per-point unit right normals (right of travel in game coordinates), averaged at joints. */
function normals(pts: P[]) {
  return pts.map((_, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { x: -(b.y - a.y) / l, y: (b.x - a.x) / l };
  });
}

/** Grows flat vertex arrays; turned into one BufferGeometry per chunk and material. */
class Buf {
  pos: number[] = []; uv: number[] = []; col: number[] = []; nrm: number[] = [];
  quad(a: number[], b: number[], c: number[], d: number[], n: number[], color?: THREE.Color, uv?: number[][]) {
    for (const [p, k] of [[a, 0], [b, 1], [c, 2], [a, 0], [c, 2], [d, 3]] as [number[], number][]) {
      this.pos.push(p[0], p[1], p[2]); this.nrm.push(n[0], n[1], n[2]);
      if (uv) this.uv.push(uv[k][0], uv[k][1]);
      if (color) this.col.push(color.r, color.g, color.b);
    }
  }
  geo() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    if (this.uv.length) g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.col.length) g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    return g;
  }
}

export class Scene3D {
  canvas: HTMLCanvasElement;
  private gl: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private cam = new THREE.PerspectiveCamera(FOV, 1, 1, 1e5);
  private root = new THREE.Group();
  private sun = new THREE.DirectionalLight(0xfff1dc, 2.4);
  private mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.02 });
  private concrete = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide });
  private disc = new THREE.CircleGeometry(1, 28);
  private paint =new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.4, metalness: 0.25 });
  private roadMats = new Map<string, THREE.MeshStandardMaterial>();
  /** Photography: keep every chunk loaded and show full detail at any zoom. Otherwise chunks load lazily near the view. */
  photo = false;
  // CH-sized chunks, built lazily: g holds roads (sig = their segment versions), b/t buildings and trees (stamp = cells:net)
  private chunks = new Map<number, { sig: string; stamp: string; g: THREE.Group; b: THREE.Group; t: THREE.Group }>();
  private segsBy = new Map<number, number[]>(); private sigs = new Map<number, string>();
  private junctions: THREE.Object3D | null = null;
  private blds = new THREE.Group(); private trees = new THREE.Group(); private lamps = new THREE.Group();
  private veh: Record<'car' | 'bus' | 'truck', THREE.InstancedMesh | null> = { car: null, bus: null, truck: null };
  private seen = { net: -1 };
  private roadMask: Uint8Array;
  private tmp = new THREE.Object3D(); private c = new THREE.Color();

  constructor(private game: Game) {
    this.gl = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
    this.gl.setPixelRatio(Math.min(2, devicePixelRatio));
    this.gl.shadowMap.enabled = true; this.gl.shadowMap.type = THREE.PCFShadowMap;
    this.gl.toneMapping = THREE.ACESFilmicToneMapping;
    this.canvas = this.gl.domElement;
    Object.assign(this.canvas.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
    this.scene.background = new THREE.Color(0x101418); // beyond the region edge: the same dark as the fast map
    const hemi = new THREE.HemisphereLight(0xdce8f5, 0x55603f, 1.1); hemi.position.set(0, 0, 1); // z is up
    this.scene.add(hemi, this.sun, this.sun.target, this.root);
    this.sun.castShadow = true; this.sun.shadow.mapSize.set(2048, 2048); this.sun.shadow.bias = -0.0004; this.sun.shadow.normalBias = 0.3;
    this.root.scale.y = -1;
    const W = game.world;
    this.roadMask = new Uint8Array(W.cw * W.cw);
    const { canvas } = terrainCanvas(W, true), tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8; tex.flipY = false; // the canvas is in game (y-down) orientation, like the root
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(W.size, W.size), new THREE.MeshStandardMaterial({ map: tex, roughness: 1 }));
    ground.position.set(W.size / 2, W.size / 2, 0); ground.receiveShadow = true;
    this.root.add(ground, this.blds, this.trees, this.lamps);
  }

  dispose() { this.gl.dispose(); this.canvas.remove(); }

  frame(view: { x: number; y: number; scale: number }, w: number, h: number) {
    const G = this.game;
    if (this.canvas.width !== Math.round(w * this.gl.getPixelRatio()) || this.canvas.height !== Math.round(h * this.gl.getPixelRatio())) this.gl.setSize(w, h);
    // distance at which the ground plane shows `scale` pixels per metre
    const D = h / (2 * view.scale * Math.tan((FOV * Math.PI) / 360));
    this.cam.aspect = w / h; this.cam.near = Math.max(0.5, D * 0.05); this.cam.far = D * 1.5 + 200; this.cam.updateProjectionMatrix();
    this.cam.position.set(view.x, -view.y, D); this.cam.up.set(0, 1, 0); this.cam.lookAt(view.x, -view.y, 0);
    if (this.seen.net !== G.net.version) { this.seen.net = G.net.version; this.indexRoads(); }
    const hw = w / 2 / view.scale, hh = h / 2 / view.scale;
    this.sync(view, hw, hh);
    const P = this.photo;
    this.trees.visible = P || view.scale > 0.15; this.lamps.visible = P || view.scale > 0.4; this.blds.visible = P || view.scale > 0.08;
    // shadows only while the view is small enough for a sharp map
    const r = (Math.max(w, h) / 2 / view.scale) * 1.15;
    this.sun.castShadow = r < 1600;
    this.sun.position.set(view.x - r * 0.5, -view.y + r * 0.7, r * 2.2); this.sun.target.position.set(view.x, -view.y, 0);
    const sc = this.sun.shadow.camera; sc.left = sc.bottom = -r; sc.right = sc.top = r; sc.near = 1; sc.far = r * 4; sc.updateProjectionMatrix();
    this.drawVehicles(view.scale, (x, y) => P || (Math.abs(x - view.x) < hw + 60 && Math.abs(y - view.y) < hh + 60));
    this.gl.render(this.scene, this.cam);
  }

  // ------------------------------------------------------------------ roads
  private roadMat(s: SegData) {
    const key = A.roadSectionKey(s);
    let m = this.roadMats.get(key);
    if (!m) {
      const map = A.roadTexture(s); map.wrapS = THREE.ClampToEdgeWrapping; map.wrapT = THREE.RepeatWrapping;
      this.roadMats.set(key, (m = new THREE.MeshStandardMaterial({ map, roughness: 0.92, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 })));
    }
    return { key, m };
  }

  /** On network change: which segments fall in which chunk (by centre), and each chunk's road signature. */
  private indexRoads() {
    const net = this.game.net, by = this.segsBy;
    by.clear(); this.sigs.clear();
    for (const s of net.segs.values()) {
      const gm = net.geo(s.id), k = Math.floor((gm.minX + gm.maxX) / 2 / CH) * 1000 + Math.floor((gm.minY + gm.maxY) / 2 / CH);
      let l = by.get(k); if (!l) by.set(k, (l = [])); l.push(s.id);
    }
    for (const [k, ids] of by) this.sigs.set(k, ids.map((id) => net.geoSig(id)).join(','));
    this.buildJunctions();
    this.buildMask();
  }

  /** Lazy loading: build stale chunks near the view, nearest first and two a frame; free chunks well outside it.
   *  Photography builds and keeps everything. */
  private sync(view: { x: number; y: number }, hw: number, hh: number) {
    const G = this.game, n = Math.ceil(G.world.size / CH), stamp = `${G.cellsVer}:${G.net.version}`;
    const near = (k: number, m: number) => {
      const x = Math.floor(k / 1000) * CH, y = (k % 1000) * CH;
      return this.photo || (x + CH > view.x - hw - m && x < view.x + hw + m && y + CH > view.y - hh - m && y < view.y + hh + m);
    };
    for (const k of [...this.chunks.keys()]) if (!near(k, CH * 2)) this.drop(k); // wider than the load margin, so edges don't thrash
    const todo: number[] = [];
    for (let cx = 0; cx < n; cx++) for (let cy = 0; cy < n; cy++) {
      const k = cx * 1000 + cy, ch = this.chunks.get(k);
      if (near(k, CH) && (!ch || ch.stamp !== stamp || ch.sig !== (this.sigs.get(k) ?? ''))) todo.push(k);
    }
    const d = (k: number) => Math.hypot((Math.floor(k / 1000) + 0.5) * CH - view.x, ((k % 1000) + 0.5) * CH - view.y);
    todo.sort((a, b) => d(a) - d(b));
    for (const k of this.photo ? todo : todo.slice(0, 2)) this.buildChunk(k, stamp);
  }

  private buildChunk(k: number, stamp: string) {
    let ch = this.chunks.get(k);
    if (!ch) {
      ch = { sig: '', stamp: '', g: new THREE.Group(), b: new THREE.Group(), t: new THREE.Group() };
      this.chunks.set(k, ch); this.root.add(ch.g); this.blds.add(ch.b); this.trees.add(ch.t);
    }
    const sig = this.sigs.get(k) ?? '';
    if (ch.sig !== sig) { this.free(ch.g, false); this.buildRoadChunk(this.segsBy.get(k) ?? [], ch.g); ch.sig = sig; }
    if (ch.stamp !== stamp) { this.free(ch.b, false); this.free(ch.t, false); this.buildBuildings(k, ch.b); this.buildTrees(k, ch.t); ch.stamp = stamp; }
  }

  private drop(k: number) {
    const ch = this.chunks.get(k)!;
    this.free(ch.g); this.free(ch.b, false); this.free(ch.t, false);
    this.blds.remove(ch.b); this.trees.remove(ch.t); this.chunks.delete(k);
  }

  private buildRoadChunk(ids: number[], g: THREE.Group) {
    const net = this.game.net, ribbons = new Map<string, { m: THREE.Material; b: Buf }>(), concrete = new Buf();
    const lamps: THREE.Matrix4[] = [], piers: THREE.Matrix4[] = [];
    for (const id of ids) this.seg(net.segs.get(id)!, net.geo(id).pts, ribbons, concrete, lamps, piers);
    for (const { m, b } of ribbons.values()) { const mesh = new THREE.Mesh(b.geo(), m); mesh.receiveShadow = true; g.add(mesh); }
    if (concrete.pos.length) { const mesh = new THREE.Mesh(concrete.geo(), this.concrete); mesh.castShadow = mesh.receiveShadow = true; g.add(mesh); }
    if (piers.length) g.add(this.instanced(A.PIER_GEO, piers));
    if (lamps.length) { const lm = this.instanced(A.LAMP_GEO, lamps); g.userData.lamps = lm; this.lamps.add(lm); }
  }

  private seg(s: SegData, all: P[], ribbons: Map<string, { m: THREE.Material; b: Buf }>, concrete: Buf, lamps: THREE.Matrix4[], piers: THREE.Matrix4[]) {
    const w = segWidth(s), hw = w / 2, { key, m } = this.roadMat(s);
    let rb = ribbons.get(key); if (!rb) ribbons.set(key, (rb = { m, b: new Buf() }));
    const walkway = s.type === 'local' || s.type === 'collector' || s.type === 'arterial';
    const kerb = new THREE.Color(0xa9a9a4), deck = new THREE.Color(0x8d8c88), up = [0, 0, 1];
    // split into runs above tunnel depth (tunnels stay as Pixi's dashed outline)
    const runs: P[][] = []; let cur: P[] | null = null;
    for (const p of all) { if (p.z >= TUNNEL) { if (!cur) runs.push((cur = [])); cur.push(p); } else cur = null; }
    let arc = 0;
    for (const pts of runs) {
      if (pts.length < 2) continue;
      const N = normals(pts), Z = (p: P) => Math.max(0, p.z) + 0.12;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i], na = N[i - 1], nb = N[i], za = Z(a), zb = Z(b);
        const l = Math.hypot(b.x - a.x, b.y - a.y), v0 = arc / A.ROAD_PERIOD, v1 = (arc + l) / A.ROAD_PERIOD; arc += l;
        const L = (p: P, n: { x: number; y: number }, o: number, z: number) => [p.x + n.x * o, p.y + n.y * o, z];
        rb.b.quad(L(a, na, -hw, za), L(b, nb, -hw, zb), L(b, nb, hw, zb), L(a, na, hw, za), up, undefined, [[0, v0], [0, v1], [1, v1], [1, v0]]);
        const bridge = a.z > 2 || b.z > 2;
        if (bridge) for (const sd of [-1, 1]) { // deck fascia and parapet
          const o = sd * hw, t = [na.x * sd, na.y * sd, 0];
          concrete.quad(L(a, na, o, za - 1.4), L(b, nb, o, zb - 1.4), L(b, nb, o, zb + 0.9), L(a, na, o, za + 0.9), t, deck);
          concrete.quad(L(a, na, o - sd * 1.2, za - 1.4), L(b, nb, o - sd * 1.2, zb - 1.4), L(b, nb, o, zb - 1.4), L(a, na, o, za - 1.4), [0, 0, -1], deck);
        } else if (walkway) for (const sd of [-1, 1]) { // sidewalks with a kerb face
          const o = sd * hw, lo = sd < 0 ? -(hw + 2.2) : hw, hi = sd < 0 ? -hw : hw + 2.2; // left-to-right keeps the top face up
          concrete.quad(L(a, na, lo, za + 0.15), L(b, nb, lo, zb + 0.15), L(b, nb, hi, zb + 0.15), L(a, na, hi, za + 0.15), up, kerb);
          concrete.quad(L(a, na, o, za), L(b, nb, o, zb), L(b, nb, o, zb + 0.15), L(a, na, o, za + 0.15), [na.x * -sd, na.y * -sd, 0], kerb);
        }
      }
      if (s.type !== 'busway') walk(pts, s.type === 'local' ? 45 : 35, 10, (x, y, z, tx, ty) => {
        const n = { x: -ty, y: tx }, sd = lamps.length % 2 ? 1 : -1, o = hw + (walkway && z <= 2 ? 1.2 : 0.5);
        // arm (+y in the model) reaches back over the road
        this.tmp.position.set(x + n.x * o * sd, y + n.y * o * sd, Math.max(0, z) + 0.1); this.tmp.rotation.set(0, 0, Math.atan2(n.x * sd, -n.y * sd)); this.tmp.scale.set(1, 1, 1);
        this.tmp.updateMatrix(); lamps.push(this.tmp.matrix.clone());
      });
      walk(pts, 32, 16, (x, y, z, tx, ty) => {
        if (z <= 2.5) return;
        this.tmp.position.set(x, y, 0); this.tmp.rotation.set(0, 0, Math.atan2(ty, tx)); this.tmp.scale.set(1.6, Math.min(w * 0.55, 7), z - 1.3);
        this.tmp.updateMatrix(); piers.push(this.tmp.matrix.clone());
      });
    }
  }

  private buildJunctions() {
    const net = this.game.net, mats: THREE.Matrix4[] = [];
    for (const [id, segs] of net.adj) {
      const n = net.nodes.get(id);
      if (!n || segs.length < 3 || n.z < TUNNEL) continue;
      const r = Math.max(...segs.map((s) => segWidth(net.segs.get(s)!))) / 2 + 0.5;
      this.tmp.position.set(n.x, n.y, Math.max(0, n.z) + 0.2); this.tmp.rotation.set(0, 0, 0); this.tmp.scale.set(r, r, 1);
      this.tmp.updateMatrix(); mats.push(this.tmp.matrix.clone());
    }
    if (this.junctions) { this.root.remove(this.junctions); (this.junctions as THREE.InstancedMesh).dispose(); }
    this.junctions = null;
    if (!mats.length) return;
    const m = new THREE.InstancedMesh(this.disc, new THREE.MeshStandardMaterial({ color: A.JUNCTION_COLOR, roughness: 0.95, side: THREE.DoubleSide }), mats.length);
    mats.forEach((x, i) => m.setMatrixAt(i, x)); m.receiveShadow = true; m.computeBoundingSphere();
    this.root.add((this.junctions = m));
  }

  /** Cells covered by roads, so trees stay off the carriageway. */
  private buildMask() {
    const net = this.game.net, cw = this.game.world.cw, M = this.roadMask; M.fill(0);
    for (const s of net.segs.values()) {
      const r = segWidth(s) / 2 + 6;
      walk(net.geo(s.id).pts, CELL / 2, 0, (x, y) => {
        for (let dy = -r; dy <= r; dy += CELL / 2) for (let dx = -r; dx <= r; dx += CELL / 2) {
          const cx = Math.floor((x + dx) / CELL), cy = Math.floor((y + dy) / CELL);
          if (cx >= 0 && cy >= 0 && cx < cw && cy < cw) M[cy * cw + cx] = 1;
        }
      });
    }
  }

  // ------------------------------------------------------------------ buildings & trees
  /** Cell indices inside chunk k. */
  private *cellsOf(k: number) {
    const cw = this.game.world.cw, r = (v: number) => Math.min(cw, Math.floor((v * CH) / CELL));
    const x0 = r(Math.floor(k / 1000)), x1 = r(Math.floor(k / 1000) + 1), y0 = r(k % 1000), y1 = r((k % 1000) + 1);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) yield y * cw + x;
  }

  private buildBuildings(k: number, out: THREE.Group) {
    const G = this.game, W = G.world, cw = W.cw, zt = G.zoneType, lvl = G.level;
    const by = new Map<THREE.BufferGeometry, { m: THREE.Matrix4; c: number }[]>();
    const put = (geo: THREE.BufferGeometry, x: number, y: number, sx: number, sy: number, h: number, c: number) => {
      this.tmp.position.set(x, y, 0); this.tmp.rotation.set(0, 0, 0); this.tmp.scale.set(sx, sy, h); this.tmp.updateMatrix();
      let l = by.get(geo); if (!l) by.set(geo, (l = [])); l.push({ m: this.tmp.matrix.clone(), c });
    };
    for (const i of this.cellsOf(k)) {
      const z = zt[i], L = Math.min(4, lvl[i]);
      if (!z || !L) continue;
      const x = i % cw, y = Math.floor(i / cw), h = hash2(x, y, W.seed), h2 = hash2(y, x, W.seed + 1);
      const kind = buildingKind(z, L, h), vars = A.BUILDING_GEOS[kind], geo = vars[Math.floor(h2 * vars.length) % vars.length];
      const wall = WALLS[Math.floor(h * 97) % WALLS.length];
      if (L === 1 && z === 1 && h > 0.45) { // two houses, as in the fast view
        put(geo, x * CELL + 5.5, y * CELL + 5.5, 7, 7, 6 + h2 * 2, wall);
        put(geo, x * CELL + 14.5, y * CELL + 13.5, 7, 7, 6 + h * 2, WALLS[Math.floor(h2 * 97) % WALLS.length]);
        continue;
      }
      const size = Math.min(CELL - 3, [0, 8, 12, 16, 18][L] + h * 3), d = size * (0.75 + h2 * 0.25);
      const ox = x * CELL + 1.5 + (CELL - 3 - size) * h2, oy = y * CELL + 1.5 + (CELL - 3 - size) * h;
      put(geo, ox + size / 2, oy + d / 2, size, d, buildingHeight(kind, L, h), wall);
    }
    for (const [geo, l] of by) out.add(this.instanced(geo, l.map((x) => x.m), l.map((x) => x.c)));
  }

  private buildTrees(k: number, out: THREE.Group) {
    const G = this.game, W = G.world, cw = W.cw, zt = G.zoneType, M = this.roadMask;
    const by: THREE.Matrix4[][] = A.TREE_GEOS.map(() => []);
    for (const i of this.cellsOf(k)) {
      if (!W.forest[i] || zt[i] || M[i] || W.water[i]) continue;
      const x = i % cw, y = Math.floor(i / cw), h = hash2(x, y, W.seed + 5), h2 = hash2(y, x, W.seed + 9);
      if (h > 0.7) continue; // keep the canopy a little open (and the triangle count sane)
      const k = 0.75 + h2 * 0.6;
      this.tmp.position.set(x * CELL + 3 + h2 * 14, y * CELL + 3 + h * 20 % 14, 0); this.tmp.rotation.set(0, 0, h * 6.28); this.tmp.scale.set(k, k, k);
      this.tmp.updateMatrix(); by[Math.floor(h2 * 7) % by.length].push(this.tmp.matrix.clone());
    }
    by.forEach((l, i) => { if (l.length) out.add(this.instanced(A.TREE_GEOS[i], l)); });
  }

  // ------------------------------------------------------------------ vehicles
  private drawVehicles(scale: number, inView: (x: number, y: number) => boolean) {
    const F = this.game.frames, cur = F.cur;
    if (!cur) return;
    const prev = F.prev, span = Math.max(1, F.tCur - F.tPrev), t = Math.min(1, (performance.now() - F.tCur) / span);
    const n = cur.length / 5, boost = Math.max(1, 6 / (4.4 * scale)); // same minimum on-screen size as the fast view
    const kinds = ['car', 'bus', 'truck'] as const, count = [0, 0, 0];
    for (const k of kinds) {
      const m = this.veh[k];
      if (!m || m.instanceMatrix.count < n) {
        if (m) { this.root.remove(m); m.dispose(); }
        const nm = new THREE.InstancedMesh(A.VEHICLE_GEOS[k], this.paint, Math.max(256, n * 2));
        nm.frustumCulled = false; nm.castShadow = true; nm.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        nm.setColorAt(0, this.c.set(0xffffff));
        this.root.add((this.veh[k] = nm));
      }
    }
    for (let i = 0; i < n; i++) {
      const o = i * 5, info = cur[o + 4];
      if (info < 0) continue;
      let x = cur[o], y = cur[o + 1], a = cur[o + 2];
      const z = cur[o + 3];
      if (z < TUNNEL || !inView(x, y)) continue;
      if (prev && prev.length > o + 4 && prev[o + 4] >= 0 && Math.abs(prev[o] - x) + Math.abs(prev[o + 1] - y) < 40) {
        x = prev[o] + (x - prev[o]) * t; y = prev[o + 1] + (y - prev[o + 1]) * t;
        let d = a - prev[o + 2]; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; a = prev[o + 2] + d * t;
      }
      const ki = Math.min(2, info & 3), m = this.veh[kinds[ki]]!, j = count[ki]++;
      this.tmp.position.set(x, y, Math.max(0, z) + 0.12); this.tmp.rotation.set(0, 0, a); this.tmp.scale.setScalar(boost); this.tmp.updateMatrix();
      m.setMatrixAt(j, this.tmp.matrix);
      m.setColorAt(j, this.c.set(ki === 1 ? A.BUS_PAINT : ki === 2 ? A.TRUCK_PAINT[i % A.TRUCK_PAINT.length] : A.CAR_PAINT[(i * 7 + ((info >> 2) & 3)) % A.CAR_PAINT.length]));
    }
    kinds.forEach((k, i) => { const m = this.veh[k]!; m.count = count[i]; m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true; });
  }

  // ------------------------------------------------------------------ helpers
  private instanced(geo: THREE.BufferGeometry, mats: THREE.Matrix4[], colors?: number[]) {
    const m = new THREE.InstancedMesh(geo, this.mat, mats.length);
    mats.forEach((x, i) => m.setMatrixAt(i, x));
    if (colors) colors.forEach((c, i) => m.setColorAt(i, this.c.set(c)));
    m.castShadow = m.receiveShadow = true; m.computeBoundingSphere();
    return m;
  }

  /** Remove a group's children, disposing per-chunk geometry (shared asset geometry is kept). */
  private free(g: THREE.Group, detach = true) {
    const lm = g.userData.lamps as THREE.InstancedMesh | undefined;
    if (lm) { this.lamps.remove(lm); lm.dispose(); g.userData.lamps = undefined; }
    for (const c of [...g.children]) {
      g.remove(c);
      if (c instanceof THREE.InstancedMesh) c.dispose();
      else if (c instanceof THREE.Mesh) c.geometry.dispose();
    }
    if (detach) this.root.remove(g);
  }
}

function buildingKind(z: number, L: number, h: number): A.BuildingKind {
  switch (z) {
    case 1: return L === 1 ? 'house' : L === 2 ? (h > 0.5 ? 'house' : 'apartment') : L === 3 ? 'apartment' : 'tower';
    case 2: return L <= 2 ? 'shop' : L === 3 ? 'office' : 'tower';
    case 3: return 'industrial';
    case 4: return L <= 2 ? 'office' : 'tower';
    case 5: return L === 1 ? 'shop' : L <= 3 ? 'apartment' : 'tower';
    default: return 'civic';
  }
}

function buildingHeight(k: A.BuildingKind, L: number, h: number) {
  switch (k) {
    case 'house': return 6 + h * 2.5;
    case 'shop': return 4.5 + h * 1.5;
    case 'apartment': return 8 + L * 5 + h * 6;
    case 'office': return 10 + L * 7 + h * 8;
    case 'tower': return 30 + L * 10 + h * 35;
    case 'industrial': return 7 + h * 4;
    default: return 11 + h * 4;
  }
}
