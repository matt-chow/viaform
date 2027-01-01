import { useEffect, useState } from 'react';
import type { GameMode } from '../game/types';
import { deleteGame, listSaves, loadGame, type SaveMeta } from '../game/storage';
import type { SimSave } from '../sim/sim';
import { GameView } from './GameView';

export interface Session { seed: number; mode: GameMode; slot: string; name: string; save?: SimSave }

const MODES: { id: GameMode; name: string; desc: string }[] = [
  { id: 'organic', name: 'Organic Region', desc: 'Grow a region on a budget. Towns develop on their own as your roads and buses open land up.' },
  { id: 'sandbox', name: 'Sandbox', desc: 'Unlimited funds. You zone everything; towns never grow by themselves.' },
  { id: 'zen', name: 'Zen', desc: 'Unlimited funds and gentle, organic growth. No incidents, nothing to lose.' },
  { id: 'lab', name: 'Interchange Laboratory', desc: 'An empty crossroads of two highways. Build a junction, then run identical demand stress tests and compare.' },
];

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  if (session) return <GameView key={session.slot + session.seed} session={session} onExit={() => setSession(null)} />;
  return <Menu onStart={setSession} />;
}

function Menu({ onStart }: { onStart: (s: Session) => void }) {
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 1e6));
  const [mode, setMode] = useState<GameMode>('organic');
  const [saves, setSaves] = useState<SaveMeta[] | null>(null);
  const [err, setErr] = useState('');
  const refresh = () => listSaves().then(setSaves).catch((e) => { setSaves([]); setErr(`Saves unavailable: ${e?.message ?? e}`); });
  useEffect(() => { refresh(); }, []);
  const load = async (m: SaveMeta) => {
    try {
      const save = (await loadGame(m.slot))?.data;
      if (!save) { setErr('That save could not be read.'); return; }
      onStart({ seed: m.seed, mode: m.mode, slot: m.slot, name: m.name, save });
    } catch (e) { setErr(`Could not load: ${(e as Error).message}`); }
  };
  const start = () => {
    const name = `${MODES.find((x) => x.id === mode)!.name} ${seed}`;
    onStart({ seed, mode, slot: `${mode}-${seed}-${Date.now().toString(36)}`, name });
  };
  return (
    <div className="menu">
      <div className="menu-card">
        <h1>Viaform</h1>
        <p className="sub">A regional road and transit sandbox</p>
        <h2>New region</h2>
        <div className="modes" role="radiogroup" aria-label="Game mode">
          {MODES.map((m) => (
            <button key={m.id} role="radio" aria-checked={mode === m.id} className={mode === m.id ? 'mode on' : 'mode'} onClick={() => setMode(m.id)}>
              <b>{m.name}</b><span>{m.desc}</span>
            </button>
          ))}
        </div>
        <div className="row">
          <label>Seed <input type="number" value={seed} onChange={(e) => setSeed(Math.max(0, Math.floor(+e.target.value || 0)))} /></label>
          <button className="ghost" onClick={() => setSeed(Math.floor(Math.random() * 1e6))}>Random</button>
          <span className="grow" />
          <button className="primary" onClick={start}>Start</button>
        </div>
        {saves && saves.length > 0 && <>
          <h2>Continue</h2>
          <ul className="saves">
            {saves.map((s) => (
              <li key={s.slot}>
                <button className="save" onClick={() => load(s)}>
                  <b>{s.name}</b><span>Day {Math.floor(s.time / (240 * 24)) + 1} · {s.pop.toLocaleString()} people · {new Date(s.savedAt).toLocaleString()}</span>
                </button>
                <button className="ghost" aria-label={`Delete ${s.name}`} onClick={async () => { if (confirm(`Delete "${s.name}"?`)) { await deleteGame(s.slot); refresh(); } }}>✕</button>
              </li>
            ))}
          </ul>
        </>}
        {err && <p className="err">{err}</p>}
      </div>
    </div>
  );
}
