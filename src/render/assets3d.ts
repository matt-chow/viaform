import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LANE_W, laneOffset, segWidth } from '../game/roads';

const white = 0xffffff, glass = 0x1d2630, rubber = 0x151515, metal = 0x92999e;
const concrete = 0xbab8af, trim = 0x555b61, warm = 0xffefb2;

// Keep hard edges by computing face normals after expanding each primitive.
class Model {
  private parts: THREE.BufferGeometry[] = [];

  add(shape: THREE.BufferGeometry, hex: number, x: number, y: number, z: number) {
    const g = shape.index ? shape.toNonIndexed() : shape;
    g.deleteAttribute('uv');
    g.translate(x, y, z);
    g.computeVertexNormals();
    const rgb = new THREE.Color(hex);
    const colors = new Float32Array(g.getAttribute('position').count * 3);
    for (let i = 0; i < colors.length; i += 3) rgb.toArray(colors, i);
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.parts.push(g);
  }

  // Boxes use base elevation, with x and y at the centre.
  box(c: number, x: number, y: number, base: number, w: number, d: number, h: number) {
    this.add(new THREE.BoxGeometry(w, d, h), c, x, y, base + h / 2);
  }

  pole(c: number, x: number, y: number, base: number, r: number, h: number, top = r) {
    this.add(new THREE.CylinderGeometry(top, r, h, 7).rotateX(Math.PI / 2),
      c, x, y, base + h / 2);
  }

  profile(c: number, depth: number, points: [number, number][]) {
    const path = new THREE.Shape(points.map(([x, z]) => new THREE.Vector2(x, z)));
    const prism = new THREE.ExtrudeGeometry(path, { depth, bevelEnabled: false });
    this.add(prism.rotateX(Math.PI / 2), c, 0, depth / 2, 0);
  }

  finish() {
    return mergeGeometries(this.parts);
  }
}

export const CAR_PAINT: number[] = [
  0xf7f6f1, 0xc0c5ca, 0x232426, 0x243b59, 0x9e2424, 0x64696d,
  0xd6c5aa, 0x35594f, 0x497ba4, 0x642938, 0xe4ae40,
];
export const BUS_PAINT = 0xe8b438;
export const TRUCK_PAINT: number[] = [white, 0xd8d9d7, 0x355988, 0xb83d31, 0x458276];

function vehicle(kind: 'car' | 'bus' | 'truck') {
  const m = new Model();
  const car = kind === 'car', bus = kind === 'bus';
  const end = car ? 2.2 : bus ? 6 : 4.75;
  const side = car ? .95 : 1.25;
  const r = car ? .33 : .51;
  const axles = car ? [-1.4, 1.4] : bus ? [-3.6, 3.8] : [-3.5, -2.2, 3.5];

  if (car) {
    m.profile(white, 1.84, [
      [-2.2, .26], [2.2, .26], [2.2, .68], [1.87, .81], [-2.2, .88],
    ]);
    m.profile(glass, 1.68, [[-1.72, .79], [1.45, .79], [.57, 1.4], [-.92, 1.4]]);
    m.box(trim, -.175, 0, 1.39, 1.53, 1.7, .06);
    m.box(white, -.18, 0, .84, .09, 1.7, .56);
  } else if (bus) {
    m.box(white, 0, 0, .32, 12, 2.42, 2.75);
    m.box(glass, 0, 0, 1.42, 11.8, 2.45, 1.32);
    m.box(glass, 5.99, 0, 1.2, .04, 2.26, 1.56);
    for (const x of [-4, -2, 1, 3]) m.box(trim, x, 0, 1.41, .08, 2.46, 1.34);
    for (const x of [-.5, 4.9]) {
      m.box(glass, x, -1.22, .38, 1.28, .05, 2.42);
      m.box(metal, x, -1.246, .38, .045, .008, 2.42);
    }
    m.box(0xd8d8d2, 0, 0, 3.07, 12, 2.44, .13);
  } else {
    m.box(trim, 0, 0, .48, 9.5, 2.25, .52);
    m.box(0xbfc3c5, -1.3, 0, 1, 6.9, 2.5, 2.6);
    m.box(white, 3.53, 0, .55, 2.44, 2.4, 2.45);
    m.box(glass, 3.85, 0, 1.75, 1.82, 2.42, .98);
    m.box(metal, 3.53, 0, 3, 2.44, 2.42, .14);
  }
  for (const sign of [-1, 1]) {
    for (const x of axles) {
      const tyre = new THREE.CylinderGeometry(r, r, .26, 8);
      m.add(tyre, rubber, x, sign * (side - .13), r);
      m.add(new THREE.CircleGeometry(r * .53, 8).rotateX(-sign * Math.PI / 2),
        metal, x, sign * (side + .002), r);
    }
    const y = sign * (side - .28), z = car ? .5 : .83;
    m.box(warm, end, y, z, .025, .36, .16);
    m.box(0xc32b22, -end, y, z, .025, .33, .18);
  }
  m.box(glass, end, 0, car ? .34 : .65, .03, side * .85, car ? .18 : .45);
  return m.finish();
}

export const VEHICLE_GEOS = { car: vehicle('car'), bus: vehicle('bus'), truck: vehicle('truck') };

function lamp() {
  const m = new Model();
  m.pole(trim, 0, 0, 0, .16, .55);
  m.pole(metal, 0, 0, .55, .105, 7.45, .055);
  m.box(metal, 0, .9, 7.89, .11, 1.8, .11);
  m.box(trim, 0, 1.8, 7.82, .42, .78, .16);
  m.box(warm, 0, 1.8, 7.75, .39, .74, .07);
  return m.finish();
}
export const LAMP_GEO = lamp();

function tree(i: number) {
  const m = new Model();
  m.pole(0x745138, 0, 0, 0, i === 2 ? .14 : .27, [4, 5, 2][i], .11);
  if (!i) {
    m.pole(0x285539, 0, 0, 2, 2.35, 6, 0);
    m.pole(0x346747, 0, 0, 4.6, 1.95, 5.4, 0);
    m.pole(0x40734c, 0, 0, 7, 1.48, 4.6, 0);
  } else {
    const s = i === 1 ? 1 : .5;
    for (const sign of [-1, 1]) {
      const crown = new THREE.IcosahedronGeometry(1).scale(2.55 * s, 2.9 * s, 3.2 * s);
      m.add(crown, sign < 0 ? 0x527838 : 0x668d42, sign * s, 0, (i === 1 ? 6 : 2.6) + sign * .5 * s);
    }
  }
  return m.finish();
}
export const TREE_GEOS = [tree(0), tree(1), tree(2)];

function pier() {
  const m = new Model();
  m.box(concrete, 0, 0, 0, 1, 1, .9);
  m.box(0xaaa9a4, 0, 0, .9, 1.6, 1.35, .1);
  return m.finish();
}
export const PIER_GEO = pier();

export type BuildingKind = 'house' | 'apartment' | 'shop' | 'office' | 'tower' | 'industrial' | 'civic';

function building(kind: BuildingKind, variant: number) {
  const m = new Model();
  const wall = 0xf5f2ea, windows = variant ? 0x435766 : 0x354958;
  const block = (c: number, z: number, w: number, d: number, h: number) =>
    m.box(c, 0, 0, z, w, d, h);
  function floors(z: number, h: number, w: number, d: number, rows: number, residential = false) {
    block(residential ? wall : metal, z, w, d, h);
    const step = h / rows;
    for (let i = 0; i < rows; i++) {
      const base = z + (i + .25) * step;
      if (residential) {
        for (const x of [-.31, 0, .31]) m.box(windows, x, 0, base, .22, d + .012, step * .48);
      } else block(windows, base, w + .012, d + .012, step * .68);
    }
  }

  switch (kind) {
    case 'house':
    case 'industrial': {
      const shed = kind === 'industrial';
      const eave = shed ? .84 + variant * .05 : .63 + variant * .05;
      const roof = shed ? (variant ? metal : 0x737c83) : [0x994735, 0x684c40, 0x505761][variant];
      block(shed ? 0xc4c6c4 : wall, 0, .94, .94, eave);
      m.profile(roof, 1, [[-.5, eave], [.5, eave], [0, 1]]);
      if (shed) {
        for (const x of [-.23, .23]) m.box(trim, x, -.473, 0, .34, .012, .54);
        block(windows, .64, .95, .95, .11);
      } else {
        for (const x of [-.29, .29]) m.box(windows, x, 0, .24, .21, .95, .23);
        m.box(0x705442, 0, -.473, 0, .16, .012, .45);
      }
      break;
    }
    case 'apartment':
      floors(0, .88, .96, variant ? .78 : .96, variant ? 6 : 4, true);
      block(trim, .88, 1, variant ? .82 : 1, .04);
      m.box(concrete, -.18, .12, .92, .32, .25, .08);
      break;
    case 'shop':
      block(concrete, 0, .98, .88, .94);
      m.box(windows, 0, -.446, .07, .9, .015, .55);
      m.box(variant ? 0x36756c : 0xb45139, 0, -.42, .62, 1, .16, .19);
      block(trim, .94, 1, .91, .06);
      break;
    case 'office':
      floors(0, .96, .98, .98, variant ? 8 : 5);
      block(trim, .96, 1, 1, .04);
      break;
    case 'tower':
      floors(0, .2, .98, .98, 3);
      floors(.2, .58, variant ? .68 : .8, .75, variant ? 11 : 8);
      floors(.78, .19, .56, .58, 3);
      block(trim, .97, .58, .6, .03);
      break;
    case 'civic':
      m.box(wall, 0, .09, 0, .96, .78, .86);
      m.box(windows, 0, -.305, .06, .56, .012, .58);
      block(concrete, 0, 1, 1, .06);
      for (let i = 0; i < (variant ? 6 : 4); i++) {
        m.pole(wall, -.4 + i * .8 / (variant ? 5 : 3), -.406, .06, .047, .8);
      }
      block(concrete, .86, 1, 1, .1);
      block(trim, .96, .97, .97, .04);
  }
  return m.finish();
}

const variants = (kind: BuildingKind) => [building(kind, 0), building(kind, 1)];
export const BUILDING_GEOS: Record<BuildingKind, THREE.BufferGeometry[]> = {
  house: [...variants('house'), building('house', 2)], apartment: variants('apartment'),
  shop: variants('shop'), office: variants('office'), tower: variants('tower'),
  industrial: variants('industrial'), civic: variants('civic'),
};

export interface RoadSection {
  type: 'local' | 'collector' | 'arterial' | 'expressway' | 'motorway' | 'busway';
  lanesF: number;
  lanesB: number;
  median: number;
  shoulder: boolean;
  useF: ('all' | 'bus' | 'hov' | 'closed')[];
  useB: ('all' | 'bus' | 'hov' | 'closed')[];
}

export const ROAD_PERIOD = 12;
export const JUNCTION_COLOR = 0x515459;
export const SIDEWALK_COLOR = 0xbab9b3;
const textures = new Map<string, THREE.CanvasTexture>();

export function roadSectionKey(s: RoadSection): string {
  return JSON.stringify([s.type, s.lanesF, s.lanesB, s.median, s.shoulder, s.useF, s.useB]);
}

export function roadTexture(s: RoadSection): THREE.CanvasTexture {
  const key = roadSectionKey(s);
  const cached = textures.get(key);
  if (cached) return cached;

  const width = segWidth(s), centre = width / 2;
  const both = s.lanesF > 0 && s.lanesB > 0;
  const fast = s.type === 'motorway' || s.type === 'expressway';
  const local = s.type === 'local';
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * 24);
  canvas.height = ROAD_PERIOD * 12;
  const ctx = canvas.getContext('2d')!;
  const asphalt = fast ? 0x43474c : local ? 0x626366 : JUNCTION_COLOR;
  const pixels = ctx.createImageData(canvas.width, canvas.height);
  let seed = 12345;
  for (let p = 0; p < pixels.data.length; p += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const grain = (seed / 4294967296 - .5) * (fast ? 12 : local ? 32 : 22);
    pixels.data[p] = (asphalt >> 16) + grain;
    pixels.data[p + 1] = ((asphalt >> 8) & 255) + grain;
    pixels.data[p + 2] = (asphalt & 255) + grain;
    pixels.data[p + 3] = 255;
  }
  ctx.putImageData(pixels, 0, 0);
  ctx.scale(canvas.width / width, canvas.height / ROAD_PERIOD);
  const paint = '#eeeae0', yellow = '#efbf4e';
  function strip(x: number, w: number, color: string, length = ROAD_PERIOD) {
    ctx.fillStyle = color;
    ctx.fillRect(x - w / 2, 0, w, length);
  }
  function hatch(x: number, w: number, color: string, alternate = color) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x - w / 2, 0, w, ROAD_PERIOD);
    ctx.clip();
    ctx.lineWidth = .18;
    for (let i = -4; i <= ROAD_PERIOD; i++) {
      ctx.strokeStyle = i % 2 ? color : alternate;
      ctx.beginPath();
      ctx.moveTo(x - w / 2, i + w);
      ctx.lineTo(x + w / 2, i);
      ctx.stroke();
    }
    ctx.restore();
  }

  for (const dir of [0, 1] as const) {
    const sign = dir === 0 ? 1 : -1;
    const count = dir === 0 ? s.lanesF : s.lanesB;
    const uses = dir === 0 ? s.useF : s.useB;
    for (let i = 0; i < count; i++) {
      const x = centre + sign * laneOffset(s, dir, i);
      const use = uses[i];
      const bus = s.type === 'busway' || use === 'bus';
      if (bus) strip(x, LANE_W, 'rgba(157,53,39,.65)');
      if (use === 'closed') {
        hatch(x, LANE_W - .32, '#f28e37', paint);
      } else if (bus || use === 'hov') {
        // CanvasTexture flips Y on upload, so canvas top points along +V.
        ctx.save();
        ctx.translate(x, ROAD_PERIOD / 2);
        if (dir === 1) ctx.rotate(Math.PI);
        if (bus) {
          ctx.scale(.01, .02);
          ctx.fillStyle = paint;
          ctx.font = 'bold 120px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('BUS', 0, 0, 270);
          ctx.scale(100, 50);
        }
        if (use === 'hov') {
          if (bus) ctx.translate(0, 3.2);
          ctx.strokeStyle = paint;
          ctx.lineWidth = .16;
          ctx.beginPath();
          ctx.moveTo(0, -1.55);
          ctx.lineTo(.65, 0);
          ctx.lineTo(0, 1.55);
          ctx.lineTo(-.65, 0);
          ctx.closePath();
          ctx.stroke();
        }
        ctx.restore();
      }
    }
    for (let i = 1; i < count; i++) {
      strip(centre + sign * (laneOffset(s, dir, i) - LANE_W / 2), .14, paint, 3);
    }
  }

  for (const sign of [-1, 1]) {
    const count = both ? (sign > 0 ? s.lanesF : s.lanesB) : s.lanesF + s.lanesB;
    const edge = centre + sign * (both ? count * LANE_W + s.median / 2 : count * LANE_W / 2);
    const margin = sign > 0 ? width - edge : edge;
    if (margin > 0) {
      strip(edge + sign * margin / 2, margin, s.shoulder ? 'rgba(240,240,240,.09)' : '#898984');
      if (!s.shoulder) strip(edge + sign * (margin - .06), .12, '#b7b6ae');
    }
    if (s.shoulder || fast || s.type === 'arterial') strip(edge, .16, paint);
  }
  if (both) {
    const w = s.median;
    if (w >= 2) {
      strip(centre, w, '#bbb9ae');
      strip(centre, w - .38, w >= 3 ? '#717d5e' : '#999990');
    } else if (w > 0) hatch(centre, w, yellow);
    for (const sign of [-1, 1]) strip(centre + sign * (w / 2 + .115), .14, yellow);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.generateMipmaps = true;
  textures.set(key, texture);
  return texture;
}

