// Geometry helpers: vectors, cubic beziers, polylines with cumulative length.
export interface V2 { x: number; y: number }

export const v = (x: number, y: number): V2 => ({ x, y });
export const add = (a: V2, b: V2): V2 => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: V2, b: V2): V2 => ({ x: a.x - b.x, y: a.y - b.y });
export const mul = (a: V2, s: number): V2 => ({ x: a.x * s, y: a.y * s });
export const dot = (a: V2, b: V2) => a.x * b.x + a.y * b.y;
export const cross = (a: V2, b: V2) => a.x * b.y - a.y * b.x;
export const len = (a: V2) => Math.hypot(a.x, a.y);
export const dist = (a: V2, b: V2) => Math.hypot(a.x - b.x, a.y - b.y);
export const norm = (a: V2): V2 => { const l = Math.hypot(a.x, a.y) || 1; return { x: a.x / l, y: a.y / l }; };
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
/** Right-hand normal for screen coords (y down). */
export const rightN = (t: V2): V2 => ({ x: -t.y, y: t.x });
export const rot = (p: V2, a: number): V2 => { const c = Math.cos(a), s = Math.sin(a); return { x: p.x * c - p.y * s, y: p.x * s + p.y * c }; };
/** Signed turn angle from heading a to heading b; positive = right turn on screen. */
export const turnAngle = (a: V2, b: V2) => Math.atan2(cross(a, b), dot(a, b));

export function bez(p0: V2, p1: V2, p2: V2, p3: V2, t: number): V2 {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

/** Polyline with cumulative arc length. Coordinates stored flat for speed. */
export interface Poly {
  xs: Float64Array; ys: Float64Array; zs: Float64Array; cum: Float64Array; length: number;
}

export function makePoly(pts: { x: number; y: number; z?: number }[]): Poly {
  const n = pts.length;
  const xs = new Float64Array(n), ys = new Float64Array(n), zs = new Float64Array(n), cum = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = pts[i].x; ys[i] = pts[i].y; zs[i] = pts[i].z ?? 0;
    if (i) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
  }
  return { xs, ys, zs, cum, length: n ? cum[n - 1] : 0 };
}

/** Sample a cubic bezier into points spaced ~step metres apart. */
export function sampleBezier(p0: V2, p1: V2, p2: V2, p3: V2, step = 4): V2[] {
  const approx = dist(p0, p1) + dist(p1, p2) + dist(p2, p3);
  const n = Math.max(2, Math.min(200, Math.ceil(approx / step)));
  const out: V2[] = [];
  for (let i = 0; i <= n; i++) out.push(bez(p0, p1, p2, p3, i / n));
  return out;
}

/** Index i such that cum[i] <= s < cum[i+1]. */
export function polyIndex(p: Poly, s: number): number {
  let lo = 0, hi = p.cum.length - 1;
  if (s <= 0) return 0;
  if (s >= p.length) return Math.max(0, hi - 1);
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (p.cum[m] <= s) lo = m; else hi = m; }
  return lo;
}

/** Position, heading (radians) and z at arc length s. Writes into out to avoid allocation. */
export function polyAt(p: Poly, s: number, out: { x: number; y: number; a: number; z: number }) {
  const n = p.cum.length;
  if (n < 2) { out.x = p.xs[0] ?? 0; out.y = p.ys[0] ?? 0; out.a = 0; out.z = p.zs[0] ?? 0; return out; }
  const i = polyIndex(p, s);
  const seg = p.cum[i + 1] - p.cum[i] || 1;
  const t = clamp((s - p.cum[i]) / seg, 0, 1);
  const dx = p.xs[i + 1] - p.xs[i], dy = p.ys[i + 1] - p.ys[i];
  out.x = p.xs[i] + dx * t; out.y = p.ys[i] + dy * t; out.z = p.zs[i] + (p.zs[i + 1] - p.zs[i]) * t;
  out.a = Math.atan2(dy, dx);
  return out;
}

/** Offset a polyline sideways (positive = right of travel direction). */
export function offsetPts(pts: { x: number; y: number; z?: number }[], off: number) {
  const n = pts.length, out: { x: number; y: number; z: number }[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    const t = norm({ x: b.x - a.x, y: b.y - a.y });
    out.push({ x: pts[i].x - t.y * off, y: pts[i].y + t.x * off, z: pts[i].z ?? 0 });
  }
  return out;
}

/** Nearest point on a polyline: returns arc length s and distance. */
export function nearestOnPoly(p: Poly, x: number, y: number) {
  let best = Infinity, bestS = 0;
  for (let i = 0; i < p.xs.length - 1; i++) {
    const ax = p.xs[i], ay = p.ys[i], dx = p.xs[i + 1] - ax, dy = p.ys[i + 1] - ay;
    const l2 = dx * dx + dy * dy || 1;
    const t = clamp(((x - ax) * dx + (y - ay) * dy) / l2, 0, 1);
    const d = Math.hypot(ax + dx * t - x, ay + dy * t - y);
    if (d < best) { best = d; bestS = p.cum[i] + t * Math.sqrt(l2); }
  }
  return { s: bestS, d: best };
}

/** Segment-segment intersection (proper, excluding shared endpoints within eps). */
export function segIntersect(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  const rX = bx - ax, rY = by - ay, sX = dx - cx, sY = dy - cy;
  const den = rX * sY - rY * sX;
  if (Math.abs(den) < 1e-9) return -1;
  const t = ((cx - ax) * sY - (cy - ay) * sX) / den;
  const u = ((cx - ax) * rY - (cy - ay) * rX) / den;
  return t > 1e-3 && t < 1 - 1e-3 && u > 1e-3 && u < 1 - 1e-3 ? t : -1;
}

export function polysCross(a: Poly, b: Poly): boolean { return crossAt(a, b) >= 0; }

/** Distance along a to its first crossing with b, or -1. */
export function crossAt(a: Poly, b: Poly): number {
  for (let i = 0; i < a.xs.length - 1; i++) {
    let t = Infinity;
    for (let j = 0; j < b.xs.length - 1; j++) {
      const u = segIntersect(a.xs[i], a.ys[i], a.xs[i + 1], a.ys[i + 1], b.xs[j], b.ys[j], b.xs[j + 1], b.ys[j + 1]);
      if (u >= 0 && u < t) t = u;
    }
    if (t < Infinity) return a.cum[i] + t * (a.cum[i + 1] - a.cum[i]);
  }
  return -1;
}

/** Minimum radius of curvature along a sampled polyline (metres). */
export function minRadius(pts: V2[]): number {
  let r = Infinity;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const ab = dist(a, b), bc = dist(b, c), ca = dist(c, a);
    const area2 = Math.abs(cross(sub(b, a), sub(c, a)));
    if (area2 < 1e-6) continue;
    r = Math.min(r, (ab * bc * ca) / (2 * area2));
  }
  return r;
}
