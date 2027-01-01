import type { RoadType, SegData, LaneUse } from './types';

export interface RoadSpec {
  label: string; lanesF: number; lanesB: number; speed: number; median: number; shoulder: boolean;
  color: number; rank: number; costPerLaneM: number; capPerLane: number; // veh/h
}

export const LANE_W = 3.5;
export const SHOULDER_W = 2.5;

export const ROAD_SPECS: Record<RoadType, RoadSpec> = {
  local:      { label: 'Local',      lanesF: 1, lanesB: 1, speed: 40,  median: 0, shoulder: false, color: 0x6a7382, rank: 1, costPerLaneM: 220, capPerLane: 800 },
  collector:  { label: 'Collector',  lanesF: 1, lanesB: 1, speed: 60,  median: 0, shoulder: false, color: 0xb3a36a, rank: 2, costPerLaneM: 300, capPerLane: 1100 },
  arterial:   { label: 'Arterial',   lanesF: 2, lanesB: 2, speed: 60,  median: 2, shoulder: false, color: 0xd99a4e, rank: 3, costPerLaneM: 380, capPerLane: 1400 },
  expressway: { label: 'Expressway', lanesF: 2, lanesB: 2, speed: 90,  median: 3, shoulder: true,  color: 0xd9734e, rank: 4, costPerLaneM: 520, capPerLane: 1800 },
  motorway:   { label: 'Motorway',   lanesF: 3, lanesB: 3, speed: 110, median: 4, shoulder: true,  color: 0xe0566e, rank: 5, costPerLaneM: 650, capPerLane: 2000 },
  busway:     { label: 'Busway',     lanesF: 1, lanesB: 1, speed: 60,  median: 0, shoulder: false, color: 0x3fb39a, rank: 2, costPerLaneM: 300, capPerLane: 900 },
};

export const ROAD_TYPES = Object.keys(ROAD_SPECS) as RoadType[];

export function segWidth(s: Pick<SegData, 'lanesF' | 'lanesB' | 'median' | 'shoulder'>) {
  const n = s.lanesF + s.lanesB;
  return n * LANE_W + (s.lanesF && s.lanesB ? s.median : 0) + (s.shoulder ? 2 * SHOULDER_W : 0.8);
}

/** Lateral offset (right of the edge's travel direction) of lane i (0 = innermost). */
export function laneOffset(s: Pick<SegData, 'lanesF' | 'lanesB' | 'median'>, dir: 0 | 1, i: number) {
  const n = dir === 0 ? s.lanesF : s.lanesB, other = dir === 0 ? s.lanesB : s.lanesF;
  if (other === 0) return (i + 0.5) * LANE_W - (n * LANE_W) / 2;
  return s.median / 2 + (i + 0.5) * LANE_W;
}

export function defaultUse(n: number, type: RoadType): LaneUse[] {
  return Array.from({ length: n }, () => (type === 'busway' ? 'bus' : 'all') as LaneUse);
}

export function kmh(ms: number) { return ms * 3.6; }
export function ms(kmh: number) { return kmh / 3.6; }
