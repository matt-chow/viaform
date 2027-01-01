// Static terrain image: dark hillshade, contours, sea, rivers and forest.
import { CELL, heightAt, type World } from '../game/world';

const mix = (a: number[], b: number[], t: number) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const DARK = { LOW: [22, 27, 31], HIGH: [40, 44, 46], FOREST: [22, 36, 30], SEA: [12, 24, 36], DEEP: [8, 16, 26] };
const NATURAL = { LOW: [92, 118, 70], HIGH: [132, 130, 104], FOREST: [52, 82, 48], SEA: [48, 96, 128], DEEP: [26, 60, 92] };

/** `natural`: grass-and-water palette for the realistic view, without contour lines. */
export function terrainCanvas(w: World, natural = false): { canvas: HTMLCanvasElement; res: number } {
  const { LOW, HIGH, FOREST, SEA, DEEP } = natural ? NATURAL : DARK;
  const N = w.mode === 'lab' ? 800 : 1600, res = w.size / N;
  const cv = document.createElement('canvas'); cv.width = cv.height = N;
  const ctx = cv.getContext('2d')!, img = ctx.createImageData(N, N), d = img.data;
  const H = new Float32Array((N + 1) * (N + 1));
  for (let y = 0; y <= N; y++) for (let x = 0; x <= N; x++) H[y * (N + 1) + x] = heightAt(w, x * res, y * res);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const h = H[y * (N + 1) + x], hx = H[y * (N + 1) + x + 1] - h, hy = H[(y + 1) * (N + 1) + x] - h;
    let c: number[];
    if (h < 0) c = mix(SEA, DEEP, Math.min(1, -h / 25));
    else {
      c = mix(LOW, HIGH, Math.min(1, h / 90));
      const cell = Math.floor((y * res) / CELL) * w.cw + Math.floor((x * res) / CELL);
      if (w.forest[cell]) c = mix(c, FOREST, 0.75);
      const shade = Math.max(-0.5, Math.min(0.5, -(hx + hy) * (3 / res))); // light from the north-west
      c = c.map((v) => v * (1 + shade * 0.5));
      if (!natural && Math.floor(h / 10) !== Math.floor((h + Math.max(Math.abs(hx), Math.abs(hy))) / 10)) c = c.map((v) => v + 7); // 10 m contours
    }
    const o = (y * N + x) * 4; d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  // rivers as smooth strokes widening downstream (the water cells below them drive the simulation)
  ctx.strokeStyle = `rgb(${SEA.join(',')})`; ctx.lineCap = ctx.lineJoin = 'round';
  for (const r of w.rivers) for (let i = 1; i < r.length; i++) {
    ctx.lineWidth = (2 * (8 + (i / r.length) * 22)) / res;
    ctx.beginPath(); ctx.moveTo(r[i - 1].x / res, r[i - 1].y / res); ctx.lineTo(r[i].x / res, r[i].y / res); ctx.stroke();
  }
  return { canvas: cv, res };
}
