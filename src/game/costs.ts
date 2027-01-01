import type { Network } from './network';
import { ROAD_SPECS } from './roads';
import type { SegData } from './types';

/** Structure factor along a segment: 1 at grade, 3 on bridges/viaducts, 5 in tunnels. */
export function structureFactor(net: Network, s: SegData, waterAt?: (x: number, y: number) => boolean) {
  const pts = net.geo(s.id).pts;
  let f = 0;
  for (const p of pts) f += p.z < -3 ? 5 : p.z > 2 || waterAt?.(p.x, p.y) ? 3 : 1;
  return f / pts.length;
}

export function segCost(net: Network, s: SegData, waterAt?: (x: number, y: number) => boolean) {
  const lanes = s.lanesF + s.lanesB;
  const base = net.length(s.id) * lanes * ROAD_SPECS[s.type].costPerLaneM * (s.shoulder ? 1.15 : 1) * (1 + s.median * 0.03);
  return base * structureFactor(net, s, waterAt);
}

/** Maintenance per game day as a fraction of construction cost. */
export const MAINT_RATE = 0.0004;
