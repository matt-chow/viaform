// Tiny shared UI state: active tool, tool settings, selection, hints. React subscribes via useStore().
import { useSyncExternalStore } from 'react';
import type { RoadType } from '../game/types';
import type { Blueprint } from '../game/blueprint';
import { DEFAULT_PRESET_OPTS, type PresetName, type PresetOpts } from '../game/presets';

export type ToolName = 'select' | 'road' | 'bulldoze' | 'zone' | 'transit' | 'interchange' | 'capture';
export type Sel = { kind: 'seg'; id: number } | { kind: 'node'; id: number } | { kind: 'stop'; id: number } | { kind: 'route'; id: number } | { kind: 'muni'; id: number } | null;

export const S = {
  tool: 'select' as ToolName,
  road: { type: 'collector' as RoadType, lanesF: 1, lanesB: 1, oneWay: false, elev: 0, curve: false, autoJoin: true },
  zone: { zone: 1, density: 0, radius: 2 },
  transit: { mode: 'stop' as 'stop' | 'route', draft: [] as number[] },
  ic: { preset: 'diamond' as PresetName | null, bp: null as Blueprint | null, opts: { ...DEFAULT_PRESET_OPTS.diamond } as PresetOpts, rot: 0, mirror: false, scale: 1, snap: true },
  capture: null as number[] | null,
  sel: null as Sel,
  hint: '',
  warnings: [] as string[],
  ver: 0,
};

const subs = new Set<() => void>();
/** Mutate S inside f, then re-render subscribers. */
export function update(f?: () => void) { f?.(); S.ver++; for (const s of subs) s(); }
export function useStore() {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => S.ver);
}
