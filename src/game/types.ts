import type { V2 } from './geom';

export type RoadType = 'local' | 'collector' | 'arterial' | 'expressway' | 'motorway' | 'busway';
export type Control = 'auto' | 'none' | 'priority' | 'stop' | 'signal';
export type LaneUse = 'all' | 'bus' | 'hov' | 'closed';

export interface Phase { edges: number[]; green: number }
export interface SignalPlan {
  phases: Phase[] | null; // null = automatic, actuated phasing
  offset: number;         // seconds; used when sync is on
  sync: boolean;          // fixed-time coordinated cycle
  busPriority: boolean;
}

export interface NodeData {
  id: number; x: number; y: number; z: number;
  control: Control;
  signal?: SignalPlan;
  meter?: boolean; // ramp metering for lower-ranked approaches
  /** Custom lane connections [inEdge, inLane, outEdge, outLane]; replaces automatic ones when present. */
  conn?: [number, number, number, number][];
}

export interface SegData {
  id: number; a: number; b: number; c1: V2; c2: V2;
  type: RoadType;
  lanesF: number; lanesB: number;
  speed: number;     // km/h
  median: number;    // metres
  shoulder: boolean;
  toll: number;      // $ per vehicle
  useF: LaneUse[]; useB: LaneUse[]; // index 0 = innermost lane
  noTrucks: boolean;
  ring?: boolean;    // roundabout circulating carriageway (has priority)
  name?: string;
  ver: number;
}

export interface NetData { nodes: NodeData[]; segs: SegData[]; nextId: number; names: Record<string, string> }

/** Directed edge id: seg.id*2 + dir (0 = a→b, 1 = b→a). */
export const edgeId = (seg: number, dir: 0 | 1) => seg * 2 + dir;
export const edgeSeg = (e: number) => e >> 1;
export const edgeDir = (e: number) => (e & 1) as 0 | 1;

export type ZoneType = 0 | 1 | 2 | 3 | 4 | 5 | 6; // none, res, com, ind, office, mixed, civic
export const ZONE_NAMES = ['None', 'Residential', 'Commercial', 'Industrial', 'Office', 'Mixed-use', 'Civic'];
export const ZONE_COLORS = [0x000000, 0x4f8a5b, 0x4f7aa8, 0xa8874f, 0x7d6aa8, 0x3f9aa0, 0xa86a7d];

export type GameMode = 'organic' | 'sandbox' | 'zen' | 'lab';

export interface Municipality { id: number; name: string; x: number; y: number; size: number }

export interface Stop { id: number; seg: number; t: number; name: string; terminal: boolean; parkRide: boolean }
export type RouteKind = 'local' | 'express' | 'intercity' | 'brt';
export interface BusRoute {
  id: number; name: string; kind: RouteKind; stops: number[]; headway: number; // seconds
  fleet: 'standard' | 'articulated' | 'coach'; color: number; signalPriority: boolean;
}
/** Sums of readings taken in one hour of the day. */
export interface Reading { n: number; delay: number; flow: number }
/** A junction the player is watching in the Plan tab. Readings by hour of day (24 each): before the first edit to roads near it, and since the latest one. */
export interface Tracked {
  x: number; y: number; name: string;
  changedAt: number | null; // sim time of the latest edit near it
  before: Reading[]; after: Reading[];
}
export interface TransitData { stops: Stop[]; routes: BusRoute[]; nextId: number }
