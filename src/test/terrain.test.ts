import { describe, expect, it } from 'vitest';
import { applyTerrainEdit, generate, heightAt, isWater } from '../game/world';

describe('terrain brush', () => {
  it('raises, lowers into water, and flattens within the radius only', () => {
    const w = generate(1, 'lab').world, h0 = heightAt(w, 1000, 1000), far = heightAt(w, 1400, 1000);
    applyTerrainEdit(w, { x: 1000, y: 1000, r: 200, dz: 10 });
    expect(heightAt(w, 1000, 1000)).toBeCloseTo(h0 + 10, 0);
    expect(heightAt(w, 1400, 1000)).toBe(far);
    for (let i = 0; i < 10; i++) applyTerrainEdit(w, { x: 1000, y: 1000, r: 200, dz: -10 });
    expect(isWater(w, 1000, 1000)).toBe(true);
    for (let i = 0; i < 30; i++) applyTerrainEdit(w, { x: 1000, y: 1000, r: 200, dz: 0, flat: 12 });
    expect(heightAt(w, 1000, 1000)).toBeCloseTo(12, 0);
    expect(isWater(w, 1000, 1000)).toBe(false);
  });
});
