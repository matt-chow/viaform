// Local persistence in IndexedDB: save slots and the blueprint library.
import type { SimSave } from '../sim/sim';
import type { Blueprint } from './blueprint';
import type { GameMode } from './types';

export interface SaveMeta { slot: string; name: string; seed: number; mode: GameMode; time: number; pop: number; savedAt: number }
interface SaveRec extends SaveMeta { data: SimSave }

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('viaform', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('saves', { keyPath: 'slot' }); r.result.createObjectStore('blueprints', { keyPath: 'name' }); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(r.error); };
  });
  return dbp;
}

function tx<T>(store: string, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then((d) => new Promise<T>((res, rej) => {
    const t = d.transaction(store, mode), rq = f(t.objectStore(store));
    t.oncomplete = () => res(rq.result);
    t.onerror = t.onabort = () => rej(t.error ?? rq.error);
  }));
}

export const saveGame = (meta: SaveMeta, data: SimSave) => tx('saves', 'readwrite', (s) => s.put({ ...meta, data } satisfies SaveRec)).then(() => undefined);
export const loadGame = (slot: string) => tx<SaveRec | undefined>('saves', 'readonly', (s) => s.get(slot));
export const deleteGame = (slot: string) => tx('saves', 'readwrite', (s) => s.delete(slot)).then(() => undefined);
export async function listSaves(): Promise<SaveMeta[]> {
  const all = await tx<SaveRec[]>('saves', 'readonly', (s) => s.getAll());
  return all.map(({ data: _d, ...m }) => m).sort((a, b) => b.savedAt - a.savedAt);
}

export const saveBlueprint = (bp: Blueprint) => tx('blueprints', 'readwrite', (s) => s.put(bp)).then(() => undefined);
export const deleteBlueprint = (name: string) => tx('blueprints', 'readwrite', (s) => s.delete(name)).then(() => undefined);
export const listBlueprints = () => tx<Blueprint[]>('blueprints', 'readonly', (s) => s.getAll());
