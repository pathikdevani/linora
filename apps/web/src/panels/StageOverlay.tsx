// Overlays on the stage that are not the canvas: perf HUD (4 Hz), empty-page hint, toast.

import { memo, useEffect, useRef, useState } from 'react';
import type { Editor, PerfSnapshot, UiSnapshot } from '@linorahq/editor';
import { useStore } from '../shell/useStore.ts';

const selectEmpty = (u: UiSnapshot) => u.empty;

export function hudText(p: PerfSnapshot): string {
  return `${p.fps ? `${p.fps} fps` : 'idle'} · ${p.cpuMs.toFixed(1)} ms CPU${p.gpuMs >= 0 ? ` · ${p.gpuMs.toFixed(1)} ms GPU` : ''} · ${p.layers.toLocaleString()} objects · ${p.drawn.toLocaleString()} drawn`;
}

export const Hud = memo(function Hud({ ed }: { ed: Editor }) {
  const text = useStore(ed.store.perf, hudText);
  return <div id="hud">{text}</div>;
});

export const EmptyHint = memo(function EmptyHint({ ed }: { ed: Editor }) {
  const empty = useStore(ed.store.ui, selectEmpty);
  if (!empty) return null;
  return (
    <div id="empty-hint">
      <b>Draw something</b>
      <span>Pick a tool below (R, O, L, P), or generate a website or 1M shapes from the panel →</span>
    </div>
  );
});

/** Owns editor.toast for this editor (the shell's controller toasts through it too). */
export const Toast = memo(function Toast({ ed }: { ed: Editor }) {
  const [msg, setMsg] = useState<{ text: string; n: number } | null>(null);
  const timer = useRef(0);
  useEffect(() => {
    let n = 0;
    ed.toast = (text: string) => {
      setMsg({ text, n: ++n });
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setMsg((m) => (m ? { ...m, text: m.text, n: -1 } : m)), 2600);
    };
    return () => {
      ed.toast = () => {};
      clearTimeout(timer.current);
    };
  }, [ed]);
  return (
    <div id="toast" role="status" className={msg && msg.n >= 0 ? 'show' : ''}>
      {msg?.text}
    </div>
  );
});
