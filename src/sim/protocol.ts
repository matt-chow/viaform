// Messages between the UI thread and the simulation worker.
import type { GameMode, NetData, TransitData } from '../game/types';
import type { TerrainEdit } from '../game/world';
import type { HistEntry, LabResult, MuniStat, SimSave, SimSettings } from './sim';

export type ToWorker =
  | { type: 'init'; seed: number; mode: GameMode; save?: SimSave }
  | { type: 'net'; net: NetData; cost: number }
  | { type: 'paint'; cells: number[]; zone: number; density: number }
  | { type: 'terrain'; edits: TerrainEdit[] }
  | { type: 'transit'; transit: TransitData }
  | { type: 'speed'; speed: number }
  | { type: 'settings'; settings: SimSettings }
  | { type: 'lab'; label: string; level: number }
  | { type: 'save'; slot: string }
  | { type: 'trace'; edge: number }; // sample routes passing an edge (route inspector)

export interface Status {
  time: number; money: number; pop: number; jobs: number; mode: GameMode; speed: number;
  demand: { res: number; com: number; ind: number; off: number };
  income: { tax: number; tolls: number; fares: number; grants: number; maint: number; ops: number };
  munis: MuniStat[]; vehicles: number; arrived: number; gaveUp: number; transitShare: number;
  settings: SimSettings; tickMs: number; lab: { label: string; stage: number; progress: number } | null;
  riders: [number, number][]; // route id, riders last hour
  bottlenecks: { edge: number; node: number; delay: number; flow: number; name: string }[];
}

export type FromWorker =
  | { type: 'ready'; net: NetData; transit: TransitData; zoneType: Uint8Array; zoneDensity: Uint8Array; level: Uint8Array; gateways: number[]; history: HistEntry[]; labResults: LabResult[] }
  | { type: 'frame'; buf: Float32Array; n: number; time: number; signals: Int32Array } // signals: node, phase, state triplets
  | { type: 'status'; status: Status }
  | { type: 'edges'; stats: Float32Array; taz: Float32Array; tw: number }
  | { type: 'cells'; zoneType: Uint8Array; level: Uint8Array }
  | { type: 'history'; history: HistEntry[]; labResults: LabResult[] }
  | { type: 'toast'; text: string }
  | { type: 'saved'; slot: string; save: SimSave }
  | { type: 'refused'; reason: string; net: NetData }
  | { type: 'trace'; edge: number; paths: number[][] };
