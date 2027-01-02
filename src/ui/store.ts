// Tiny shared UI state: active tool, tool settings, selection, hints. React subscribes via useStore().
import { useSyncExternalStore } from 'react';
import type { RoadType } from '../game/types';
import type { Blueprint } from '../game/blueprint';
import { DEFAULT_PRESET_OPTS, type PresetName, type PresetOpts } from '../game/presets';

export type ToolName = 'select' | 'road' | 'bulldoze' | 'zone' | 'transit' | 'interchange' | 'capture' | 'traffic' | 'upgrade' | 'terrain';
export type Sel = { kind: 'seg'; id: number } | { kind: 'node'; id: number } | { kind: 'stop'; id: number } | { kind: 'route'; id: number } | { kind: 'muni'; id: number } | null;

export const S = {
  tool: 'select' as ToolName,
  road: { type: 'collector' as RoadType, lanesF: 1, lanesB: 1, oneWay: false, elev: 0, curve: false, autoJoin: true },
  zone: { zone: 1, density: 0, radius: 2 },
  transit: { mode: 'stop' as 'stop' | 'route', draft: [] as number[] },
  terrain: { mode: 'raise' as 'raise' | 'lower' | 'flatten', r: 160 },
  ic: { preset: 'diamond' as PresetName | null, bp: null as Blueprint | null, opts: { ...DEFAULT_PRESET_OPTS.diamond } as PresetOpts, rot: 0, mirror: false, scale: 1, snap: true },
  capture: null as number[] | null,
  sel: null as Sel,
  /** Extra segments picked with Shift in the select tool, for bulk edits. */
  multi: [] as number[],
  hint: '',
  warnings: [] as string[],
  /** Readout beside the cursor while building; state colours it. */
  readout: null as { lines: string[]; state: 'ok' | 'snap' | 'warn' | 'bad' } | null,
  ver: 0,
};

// tool settings survive reloads
const KEY = 'viaform.ui', store = typeof localStorage !== 'undefined' ? localStorage : null;
try {
  const saved = JSON.parse(store?.getItem(KEY) ?? 'null');
  if (saved) { Object.assign(S.road, saved.road); Object.assign(S.zone, saved.zone); Object.assign(S.ic, saved.ic, { bp: null }); Object.assign(S.terrain, saved.terrain); if (!S.ic.preset) S.ic.preset = 'diamond'; }
} catch { /* bad saved settings: keep defaults */ }
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const subs = new Set<() => void>();
/** Mutate S inside f, then re-render subscribers. */
export function update(f?: () => void) {
  f?.(); S.ver++; for (const s of subs) s();
  if (store) { clearTimeout(saveTimer); saveTimer = setTimeout(() => store.setItem(KEY, JSON.stringify({ road: S.road, zone: S.zone, terrain: S.terrain, ic: { ...S.ic, bp: null } })), 500); }
}
export function useStore() {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => S.ver);
}
