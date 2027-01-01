// Seeded procedural region: terrain, coast, rivers, forests, municipalities and their starting roads/zones.
import { Rng, fbm } from './rng';
import { Network } from './network';
import type { GameMode, Municipality, RoadType } from './types';
import type { V2 } from './geom';

export const CELL = 20; // zoning cell size, metres
const HRES = 32;        // heightmap resolution, metres

export interface World {
  seed: number; mode: GameMode; size: number; cw: number;
  hw: number; height: Float32Array;      // metres above sea level
  water: Uint8Array; forest: Uint8Array; // per zoning cell
  rivers: V2[][]; munis: Municipality[];
  cellMuni: Uint8Array;                  // nearest municipality per cell
}

export interface StartState { net: Network; zoneType: Uint8Array; zoneDensity: Uint8Array; level: Uint8Array; gateways: number[] }

export function heightAt(w: World, x: number, y: number): number {
  const fx = Math.max(0, Math.min(w.hw - 1.001, x / HRES)), fy = Math.max(0, Math.min(w.hw - 1.001, y / HRES));
  const ix = Math.floor(fx), iy = Math.floor(fy), tx = fx - ix, ty = fy - iy, H = w.height, n = w.hw;
  const a = H[iy * n + ix], b = H[iy * n + ix + 1], c = H[(iy + 1) * n + ix], d = H[(iy + 1) * n + ix + 1];
  return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
}

/** One terrain brush dab: raise/lower by dz, or (with flat) pull towards that height. Smooth falloff to radius r. */
export interface TerrainEdit { x: number; y: number; r: number; dz: number; flat?: number }

export function applyTerrainEdit(w: World, e: TerrainEdit) {
  const n = w.hw, i0 = Math.max(0, Math.floor((e.x - e.r) / HRES)), i1 = Math.min(n - 1, Math.ceil((e.x + e.r) / HRES));
  const j0 = Math.max(0, Math.floor((e.y - e.r) / HRES)), j1 = Math.min(n - 1, Math.ceil((e.y + e.r) / HRES));
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const d = Math.hypot(i * HRES - e.x, j * HRES - e.y) / e.r; if (d >= 1) continue;
    const k = 1 - d * d * (3 - 2 * d), h = w.height[j * n + i]; // smoothstep falloff
    w.height[j * n + i] = e.flat === undefined ? h + e.dz * k : h + (e.flat - h) * Math.min(1, k * 0.5);
  }
  // water follows the new heights under the brush
  const c0 = Math.max(0, Math.floor((e.x - e.r) / CELL)), c1 = Math.min(w.cw - 1, Math.floor((e.x + e.r) / CELL));
  const r0 = Math.max(0, Math.floor((e.y - e.r) / CELL)), r1 = Math.min(w.cw - 1, Math.floor((e.y + e.r) / CELL));
  for (let cy = r0; cy <= r1; cy++) for (let cx = c0; cx <= c1; cx++) w.water[cy * w.cw + cx] = heightAt(w, cx * CELL + CELL / 2, cy * CELL + CELL / 2) < 0 ? 1 : 0;
  // shortcut: rivers are generated paths, not re-derived from edited terrain; lowering a riverbank doesn't move the river
}

export function isWater(w: World, x: number, y: number) {
  const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
  if (cx < 0 || cy < 0 || cx >= w.cw || cy >= w.cw) return false;
  return w.water[cy * w.cw + cx] === 1;
}

const SYL_A = ['Ash', 'Bel', 'Cor', 'Dun', 'El', 'Fen', 'Gal', 'Har', 'Ir', 'Kel', 'Lin', 'Mar', 'Nor', 'Os', 'Pen', 'Quin', 'Ros', 'Sel', 'Tor', 'Ul', 'Ver', 'Wes', 'Yar'];
const SYL_B = ['brook', 'by', 'field', 'ford', 'gate', 'ham', 'haven', 'hurst', 'ley', 'mere', 'mouth', 'stead', 'ton', 'vale', 'wick', 'worth', 'moor', 'dale'];

function genTerrain(seed: number, size: number, flat: boolean) {
  const hw = Math.ceil(size / HRES) + 1, height = new Float32Array(hw * hw);
  const rng = new Rng(seed);
  const ang = rng.range(0, Math.PI * 2), cx = Math.cos(ang), cy = Math.sin(ang);
  for (let j = 0; j < hw; j++) for (let i = 0; i < hw; i++) {
    const x = i * HRES, y = j * HRES;
    if (flat) { height[j * hw + i] = 20; continue; }
    const base = fbm(x / 2600, y / 2600, seed, 5) * 0.8 + fbm(x / 700, y / 700, seed + 7, 3) * 0.2;
    const coast = ((x - size / 2) * cx + (y - size / 2) * cy) / size; // -0.7..0.7
    const hills = Math.pow(fbm(x / 1800, y / 1800, seed + 31, 4), 2.2) * 1.4;
    height[j * hw + i] = (base - 0.42 - coast * 0.9 + hills * 0.5) * 160;
  }
  return { hw, height };
}

/** Coarse A* over the terrain that prefers gentle slopes and avoids water. */
function terrainPath(w: World, a: V2, b: V2): V2[] {
  const G = 100, n = Math.ceil(w.size / G);
  const idx = (p: V2) => Math.max(0, Math.min(n - 1, Math.floor(p.y / G))) * n + Math.max(0, Math.min(n - 1, Math.floor(p.x / G)));
  const s = idx(a), t = idx(b);
  const gs = new Float64Array(n * n).fill(Infinity), prev = new Int32Array(n * n).fill(-1);
  const open: [number, number][] = [[0, s]]; gs[s] = 0;
  const tx = t % n, ty = Math.floor(t / n);
  const cost = (k: number) => {
    const x = (k % n) * G + G / 2, y = Math.floor(k / n) * G + G / 2;
    return (isWater(w, x, y) ? 9 : 1);
  };
  while (open.length) {
    let bi = 0; for (let i = 1; i < open.length; i++) if (open[i][0] < open[bi][0]) bi = i;
    const [, k] = open[bi]; open[bi] = open[open.length - 1]; open.pop();
    if (k === t) break;
    const kx = k % n, ky = Math.floor(k / n), hk = heightAt(w, kx * G, ky * G);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const x = kx + dx, y = ky + dy; if (x < 0 || y < 0 || x >= n || y >= n) continue;
      const m = y * n + x, step = Math.hypot(dx, dy);
      const slope = Math.abs(heightAt(w, x * G, y * G) - hk) / (step * G);
      const g = gs[k] + step * (cost(m) + slope * 40);
      if (g < gs[m]) { gs[m] = g; prev[m] = k; open.push([g + Math.hypot(x - tx, y - ty) * 0.9, m]); }
    }
  }
  const path: V2[] = [];
  for (let k = t; k !== -1; k = prev[k]) path.push({ x: (k % n) * G + G / 2, y: Math.floor(k / n) * G + G / 2 });
  path.reverse();
  path[0] = a; path[path.length - 1] = b;
  // thin to ~350 m spacing for smooth curves
  const out = [path[0]];
  for (let i = 1; i < path.length - 1; i++) if (Math.hypot(path[i].x - out[out.length - 1].x, path[i].y - out[out.length - 1].y) > 350) out.push(path[i]);
  out.push(path[path.length - 1]);
  if (out.length > 2 && Math.hypot(out[out.length - 1].x - out[out.length - 2].x, out[out.length - 1].y - out[out.length - 2].y) < 150) out.splice(out.length - 2, 1);
  return out;
}

/** Build a smooth road through points (Catmull-Rom → cubic bezier). Returns node ids. */
export function smoothRoad(net: Network, pts: V2[], type: RoadType, startNode?: number, endNode?: number, props: Partial<{ speed: number; lanesF: number; lanesB: number }> = {}) {
  const ids = pts.map((p, i) => (i === 0 && startNode != null ? startNode : i === pts.length - 1 && endNode != null ? endNode : net.addNode(p.x, p.y, 0)));
  const P = ids.map((id) => net.nodes.get(id)!);
  for (let i = 0; i < P.length - 1; i++) {
    const p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(P.length - 1, i + 2)];
    const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 };
    const c2 = { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 };
    net.addSeg(ids[i], ids[i + 1], { type, ...props }, c1, c2);
  }
  return ids;
}

export function generate(seed: number, mode: GameMode): { world: World; start: StartState } {
  const lab = mode === 'lab';
  const size = lab ? 3200 : 8000;
  const { hw, height } = genTerrain(seed, size, lab);
  const cw = size / CELL;
  const w: World = { seed, mode, size, cw, hw, height, water: new Uint8Array(cw * cw), forest: new Uint8Array(cw * cw), rivers: [], munis: [], cellMuni: new Uint8Array(cw * cw) };
  const rng = new Rng(seed ^ 0x9e3779b9);
  const net = new Network();
  const zoneType = new Uint8Array(cw * cw), zoneDensity = new Uint8Array(cw * cw), level = new Uint8Array(cw * cw);
  const gateways: number[] = [];

  if (lab) {
    // Interchange laboratory: four approaches meeting at an empty site.
    const c = size / 2, L = 60; // stubs end inside any preset's clearing circle, so placing one at the centre splices them
    const W = net.addNode(0, c), Wi = net.addNode(c - L, c), E = net.addNode(size, c), Ei = net.addNode(c + L, c);
    const N = net.addNode(c, 0), Ni = net.addNode(c, c - L), S = net.addNode(c, size), Si = net.addNode(c, c + L);
    net.addSeg(W, Wi, { type: 'motorway' }); net.addSeg(Ei, E, { type: 'motorway' });
    net.addSeg(N, Ni, { type: 'expressway' }); net.addSeg(Si, S, { type: 'expressway' });
    gateways.push(W, E, N, S);
    w.munis.push({ id: 0, name: 'Laboratory', x: c, y: c, size: 1 });
    return { world: w, start: { net, zoneType, zoneDensity, level, gateways } };
  }

  // water from height
  for (let cy = 0; cy < cw; cy++) for (let cx = 0; cx < cw; cx++) {
    const h = heightAt(w, cx * CELL + CELL / 2, cy * CELL + CELL / 2);
    if (h < 0) w.water[cy * cw + cx] = 1;
  }
  // rivers: descend from high ground to the sea
  const nRivers = rng.int(1, 3);
  for (let r = 0; r < nRivers; r++) {
    let best: V2 | null = null, bh = -Infinity;
    for (let k = 0; k < 60; k++) {
      const p = { x: rng.range(size * 0.1, size * 0.9), y: rng.range(size * 0.1, size * 0.9) };
      const h = heightAt(w, p.x, p.y); if (h > bh) { bh = h; best = p; }
    }
    if (!best) continue;
    const pts: V2[] = [best];
    let p = best, dir = { x: 0, y: 0 };
    for (let step = 0; step < 400; step++) {
      const e = 30, hx = heightAt(w, p.x + e, p.y) - heightAt(w, p.x - e, p.y), hy = heightAt(w, p.x, p.y + e) - heightAt(w, p.x, p.y - e);
      const gl = Math.hypot(hx, hy) || 1;
      dir = { x: dir.x * 0.75 - (hx / gl) * 0.25 + rng.range(-0.08, 0.08), y: dir.y * 0.75 - (hy / gl) * 0.25 + rng.range(-0.08, 0.08) };
      const dl = Math.hypot(dir.x, dir.y) || 1;
      p = { x: p.x + (dir.x / dl) * 40, y: p.y + (dir.y / dl) * 40 };
      pts.push(p);
      if (p.x < 0 || p.y < 0 || p.x > size || p.y > size || heightAt(w, p.x, p.y) < -1) break;
    }
    if (pts.length < 20) continue;
    w.rivers.push(pts);
    pts.forEach((q, i) => {
      const rad = 8 + (i / pts.length) * 22;
      for (let dy = -rad; dy <= rad; dy += CELL / 2) for (let dx = -rad; dx <= rad; dx += CELL / 2) {
        if (dx * dx + dy * dy > rad * rad) continue;
        const cx = Math.floor((q.x + dx) / CELL), cy = Math.floor((q.y + dy) / CELL);
        if (cx >= 0 && cy >= 0 && cx < cw && cy < cw) w.water[cy * cw + cx] = 1;
      }
    });
  }
  // forests
  for (let cy = 0; cy < cw; cy++) for (let cx = 0; cx < cw; cx++) {
    const i = cy * cw + cx; if (w.water[i]) continue;
    const f = fbm(cx / 40, cy / 40, seed + 77, 4);
    if (f > 0.56 && heightAt(w, cx * CELL, cy * CELL) > 4) w.forest[i] = 1;
  }
  // municipalities
  const nm = rng.int(6, 8);
  for (let tries = 0; tries < 4000 && w.munis.length < nm; tries++) {
    const p = { x: rng.range(size * 0.08, size * 0.92), y: rng.range(size * 0.08, size * 0.92) };
    if (heightAt(w, p.x, p.y) < 3 || isWater(w, p.x, p.y)) continue;
    if (w.munis.some((m) => Math.hypot(m.x - p.x, m.y - p.y) < 1700)) continue;
    const slope = Math.abs(heightAt(w, p.x + 200, p.y) - heightAt(w, p.x - 200, p.y)) + Math.abs(heightAt(w, p.x, p.y + 200) - heightAt(w, p.x, p.y - 200));
    if (slope > 30) continue;
    let name = '';
    do name = rng.pick(SYL_A) + rng.pick(SYL_B); while (w.munis.some((m) => m.name === name));
    w.munis.push({ id: w.munis.length, name, x: p.x, y: p.y, size: w.munis.length === 0 ? 3 : rng.int(1, 3) });
  }
  for (let cy = 0; cy < cw; cy++) for (let cx = 0; cx < cw; cx++) {
    let bd = Infinity, b = 0;
    for (const m of w.munis) { const d = Math.hypot(m.x - cx * CELL, m.y - cy * CELL) / (0.6 + m.size * 0.2); if (d < bd) { bd = d; b = m.id; } }
    w.cellMuni[cy * cw + cx] = b;
  }
  // town street grids
  const townNodes: number[][] = [];
  for (const m of w.munis) {
    const R = 220 + m.size * 160, B = 115, ang = rng.range(0, Math.PI / 2);
    const ca = Math.cos(ang), sa = Math.sin(ang), k = Math.ceil(R / B);
    const grid = new Map<string, number>();
    const pos = (i: number, j: number) => ({ x: m.x + (i * ca - j * sa) * B, y: m.y + (i * sa + j * ca) * B });
    for (let i = -k; i <= k; i++) for (let j = -k; j <= k; j++) {
      const p = pos(i, j), r = Math.hypot(i, j) * B * (0.85 + 0.3 * fbm(p.x / 300, p.y / 300, seed + 5, 2));
      if (r > R || isWater(w, p.x, p.y) || p.x < 50 || p.y < 50 || p.x > size - 50 || p.y > size - 50) continue;
      grid.set(`${i},${j}`, net.addNode(p.x, p.y, 0));
    }
    const ids: number[] = [];
    for (let i = -k; i <= k; i++) for (let j = -k; j <= k; j++) {
      const a = grid.get(`${i},${j}`); if (a == null) continue; ids.push(a);
      for (const [di, dj] of [[1, 0], [0, 1]]) {
        const b = grid.get(`${i + di},${j + dj}`); if (b == null) continue;
        const A = net.nodes.get(a)!, Bn = net.nodes.get(b)!;
        if (isWater(w, (A.x + Bn.x) / 2, (A.y + Bn.y) / 2)) continue;
        const main = (dj === 0 && j === 0) || (di === 0 && i === 0);
        net.addSeg(a, b, { type: main ? (m.size >= 2 ? 'arterial' : 'collector') : 'local', ...(main ? { speed: 50 } : {}) });
      }
    }
    // drop isolated grid nodes
    for (const id of ids) if (!net.adj.get(id)!.length) net.removeNode(id);
    townNodes.push(ids.filter((id) => net.nodes.has(id)));
  }
  // regional roads: MST between towns plus one extra link
  const nearestTownNode = (ti: number, toward: V2) => {
    let best = -1, bd = Infinity;
    for (const id of townNodes[ti]) {
      const n = net.nodes.get(id)!;
      if (net.adj.get(id)!.length >= 4) continue;
      // regional roads join the town's main street, so through traffic stays off the local grid
      const onMain = net.adj.get(id)!.some((s) => net.segs.get(s)!.type !== 'local');
      const d = Math.hypot(n.x - toward.x, n.y - toward.y) + (onMain ? 0 : 600); if (d < bd) { bd = d; best = id; }
    }
    return best;
  };
  const links: [number, number][] = [];
  const inTree = new Set([0]);
  while (inTree.size < w.munis.length) {
    let best: [number, number] | null = null, bd = Infinity;
    for (const a of inTree) for (const m of w.munis) {
      if (inTree.has(m.id)) continue;
      const d = Math.hypot(w.munis[a].x - m.x, w.munis[a].y - m.y); if (d < bd) { bd = d; best = [a, m.id]; }
    }
    if (!best) break; links.push(best); inTree.add(best[1]);
  }
  for (let e = 0, tries = 0; e < 2 && tries < 30; tries++) {
    const a = rng.int(0, w.munis.length - 1), b = rng.int(0, w.munis.length - 1);
    if (a === b || links.some(([x, y]) => (x === a && y === b) || (x === b && y === a))) continue;
    if (Math.hypot(w.munis[a].x - w.munis[b].x, w.munis[a].y - w.munis[b].y) > 4500) continue;
    links.push([a, b]); e++;
  }
  for (const [a, b] of links) {
    const na = nearestTownNode(a, w.munis[b]), nb = nearestTownNode(b, w.munis[a]);
    if (na < 0 || nb < 0) continue;
    const pts = terrainPath(w, net.nodes.get(na)!, net.nodes.get(nb)!);
    smoothRoad(net, pts, 'collector', na, nb, { speed: 70 });
  }
  // external gateways from three map edges
  const edges = [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0.5, y: 0 }, { x: 0.5, y: 1 }];
  for (const e of edges.slice(0, 3 + rng.int(0, 1))) {
    let p: V2 = { x: e.x * size + (e.x === 0.5 ? rng.range(-0.3, 0.3) * size : 0), y: e.y * size + (e.y === 0.5 ? rng.range(-0.3, 0.3) * size : 0) };
    p = { x: Math.max(1, Math.min(size - 1, p.x)), y: Math.max(1, Math.min(size - 1, p.y)) };
    if (isWater(w, p.x, p.y)) continue;
    let ti = 0, bd = Infinity;
    w.munis.forEach((m, i) => { const d = Math.hypot(m.x - p.x, m.y - p.y); if (d < bd) { bd = d; ti = i; } });
    const nb = nearestTownNode(ti, p); if (nb < 0) continue;
    const gw = net.addNode(p.x, p.y, 0);
    smoothRoad(net, terrainPath(w, p, net.nodes.get(nb)!), 'collector', gw, nb, { speed: 80 });
    gateways.push(gw);
  }
  // starting zones and development around town streets
  for (const m of w.munis) {
    const R = 220 + m.size * 160;
    const indAng = rng.range(0, Math.PI * 2);
    for (const sid of net.segsNear(m.x, m.y, R + 60)) {
      const s = net.segs.get(sid)!;
      if (s.speed > 60) continue;
      const g = net.geo(sid);
      for (const p of g.pts) for (let dy = -40; dy <= 40; dy += CELL) for (let dx = -40; dx <= 40; dx += CELL) {
        const x = p.x + dx, y = p.y + dy, cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
        if (cx < 0 || cy < 0 || cx >= cw || cy >= cw) continue;
        const i = cy * cw + cx;
        if (zoneType[i] || w.water[i]) continue;
        const d = Math.hypot(x - m.x, y - m.y); if (d > R + 40) continue;
        const f = d / R, ang = Math.atan2(y - m.y, x - m.x);
        const main = s.type !== 'local';
        let t = 1;
        if (f < 0.25 && m.size >= 2) t = main ? 4 : 2;
        else if (main && f < 0.6) t = 2;
        else if (f > 0.55 && Math.cos(ang - indAng) > 0.85) t = 3;
        else if (f < 0.4 && rng.next() < 0.15) t = 5;
        else if (f < 0.2 && rng.next() < 0.08) t = 6;
        zoneType[i] = t; zoneDensity[i] = f < 0.3 ? Math.min(2, m.size - 1) : f < 0.6 && m.size > 1 ? 1 : 0;
        w.forest[i] = 0;
        if (rng.next() < 0.85 - f * 0.4) level[i] = Math.max(1, Math.round((1 - f) * (1 + zoneDensity[i]) * 1.5));
      }
    }
  }
  return { world: w, start: { net, zoneType, zoneDensity, level, gateways } };
}
