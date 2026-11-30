// Editor layout: left panel (file head, pages, layers), the stage, right panel (avatars, zoom, properties,
// perf). ADR 0025 rule 1: React renders the stage element once; the host mounts the engine into it in a
// layout effect, mountEditor creates (and on destroy removes) its own canvases, and the engine keeps its own
// rAF loop. React never owns engine DOM, so a re-run effect (Fast Refresh, StrictMode) builds a fresh host
// on fresh canvases instead of reusing a released GL context. The panels mount once the editor exists and
// read its store; the Editor reference is a handle, not scene data.

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Editor, MountedEditor } from '@linorahq/editor';
import { EmptyHint, Hud, LayersPanel, LayersTitle, PerfPanel, PropertiesPanel, Toast, Toolbar, ZoomControls } from '../panels/index.ts';
import { ErrorBoundary } from './ErrorBoundary.tsx';

/** Mounts the editor on the stage (once) and tears everything down (sessions, sockets, GL) on dispose. */
export interface EditorHost {
  start(stage: HTMLElement): Promise<MountedEditor | null> | MountedEditor | null;
  dispose(): void;
}

export function EditorFrame<H extends EditorHost>({ createHost, onHost, head, pages, presence }: { createHost: () => H; onHost?: (host: H | null) => void; head: ReactNode; pages?: ReactNode; presence?: ReactNode }) {
  const stage = useRef<HTMLElement>(null);
  const [ed, setEd] = useState<Editor | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  useLayoutEffect(() => {
    let alive = true;
    const el = stage.current!;
    const host = createHost();
    onHost?.(host);
    (async () => host.start(el))().then(
      (m) => {
        if (alive && m) setEd(m.editor);
      },
      (err: unknown) => {
        if (alive) setFatal((err as Error)?.message ?? String(err));
      },
    );
    return () => {
      alive = false;
      setEd(null);
      setFatal(null);
      onHost?.(null);
      host.dispose();
    };
  }, [createHost, onHost]);

  return (
    <div id="app">
      <aside id="left">
        <div className="file-head" id="file-head">
          {head}
        </div>
        {pages}
        {ed ? (
          <ErrorBoundary label="Layers">
            <LayersTitle ed={ed} />
            <LayersPanel ed={ed} />
          </ErrorBoundary>
        ) : (
          <>
            <div className="panel-title">Layers</div>
            <div id="layers" className="layers" />
          </>
        )}
      </aside>
      <main id="stage" ref={stage}>
        {ed && (
          <ErrorBoundary label="Toolbar">
            <Hud ed={ed} />
            <EmptyHint ed={ed} />
            <Toolbar ed={ed} />
            <Toast ed={ed} />
          </ErrorBoundary>
        )}
        {fatal && <div className="fatal">{fatal}</div>}
      </main>
      <aside id="right">
        <div className="right-head">
          {presence}
          <span className="right-title">Design</span>
          {ed && (
            <ErrorBoundary label="Zoom">
              <ZoomControls ed={ed} />
            </ErrorBoundary>
          )}
        </div>
        <div id="props">
          {ed && (
            <ErrorBoundary label="Properties">
              <PropertiesPanel ed={ed} />
            </ErrorBoundary>
          )}
        </div>
        <div id="perf" className="section">
          {ed && (
            <ErrorBoundary label="Performance">
              <PerfPanel ed={ed} />
            </ErrorBoundary>
          )}
        </div>
      </aside>
    </div>
  );
}
