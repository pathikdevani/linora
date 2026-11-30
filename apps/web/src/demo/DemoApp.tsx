// The in-browser demo's screen (ADR 0404): a slim banner with the one-click loads above the full editor
// (toolbar, layers, pages, properties, performance), on the demo's local pages. No account, token or file
// screens: this entry never imports them, the API client or the sync client's network code.

import { memo, useCallback, useState } from 'react';
import { mountEditor } from '@linorahq/editor';
import { PagesPanel } from '../shell/EditorChrome.tsx';
import { EditorFrame } from '../shell/EditorFrame.tsx';
import type { ReadStore } from '../shell/store.ts';
import { useStore } from '../shell/useStore.ts';
import { DemoFile, type LoadKind, type MountFn } from './demoFile.ts';

const REPO_URL = 'https://github.com/pathikdevani/linora';
const DOCS_URL = 'https://pathikdevani.github.io/linora/';

const mount: MountFn = (stage, session) => mountEditor({ stage, session });

const Banner = memo(function Banner({ file }: { file: DemoFile | null }) {
  const busy = useStore(file?.busy ?? IDLE);
  const off = !file || busy !== null;
  return (
    <header className="demo-bar">
      <span className="logo" aria-hidden="true" />
      <p className="demo-note">
        <b>Alpha demo:</b> runs entirely in your browser; nothing is saved.
      </p>
      <nav className="demo-links" aria-label="Linora">
        <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
          GitHub
        </a>
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
          Docs
        </a>
      </nav>
      <div className="demo-actions">
        <button className="demo-btn" disabled={off} title="Opens a new page with 100 generated website pages (frames with text, buttons, cards, images)" onClick={() => file?.load('site')}>
          {busy === 'site' ? 'Loading…' : 'Load a 100-page website'}
        </button>
        <button className="demo-btn primary" disabled={off} title="Opens a new page with 1,000,000 random shapes" onClick={() => file?.load('shapes')}>
          {busy === 'shapes' ? 'Loading…' : 'Load 1M shapes'}
        </button>
      </div>
    </header>
  );
});

/** Store for the banner before the editor exists (never changes). */
const IDLE: ReadStore<LoadKind | null> = { subscribe: () => () => {}, getSnapshot: () => null };

function Head() {
  return (
    <>
      <div className="logo" aria-hidden="true" />
      <div>
        <div className="file-name">Linora demo</div>
        <div className="file-sub">Local only · nothing is saved</div>
      </div>
    </>
  );
}

export function DemoApp() {
  const [file, setFile] = useState<DemoFile | null>(null);
  const createHost = useCallback(() => new DemoFile(mount), []);
  return (
    <div id="demo">
      <Banner file={file} />
      <EditorFrame createHost={createHost} onHost={setFile} head={<Head />} pages={file && <PagesPanel ctl={file} />} />
    </div>
  );
}
