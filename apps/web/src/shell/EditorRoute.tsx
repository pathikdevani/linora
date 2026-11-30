// Editor route (lazy chunk: engine, editor, sync client, panels). Account screens never load it.
//   demo: the offline canvas on createLocalSession (static builds, tools/bench, #/demo)
//   file: a live file through the FileController (sync client, pages, presence)

import { useCallback, useEffect, useRef, useState } from 'react';
import { createDoc } from '@linorahq/doc';
import { mountEditor, type MountedEditor } from '@linorahq/editor';
import type { DocSession } from '@linorahq/shared';
import { createLocalSession } from '@linorahq/sync-client';
import { api } from './appState.ts';
import { Avatars, FileHead, PagesPanel } from './EditorChrome.tsx';
import { EditorFrame, type EditorHost } from './EditorFrame.tsx';
import { FileController } from './fileController.ts';
import { go } from './router.ts';

type Props = { mode: 'demo'; serverAvailable: boolean } | { mode: 'file'; fileId: string; pageId: string | null };

export default function EditorRoute(props: Props) {
  return props.mode === 'demo' ? <DemoEditor serverAvailable={props.serverAvailable} /> : <FileEditor fileId={props.fileId} pageId={props.pageId} />;
}

function demoHost(): EditorHost {
  let session: DocSession | null = null;
  let mounted: MountedEditor | null = null;
  return {
    start(stage) {
      session = createLocalSession(createDoc('demo'));
      mounted = mountEditor({ stage, session });
      return mounted;
    },
    dispose() {
      mounted?.destroy();
      session?.close();
      mounted = null;
      session = null;
    },
  };
}

function DemoEditor({ serverAvailable }: { serverAvailable: boolean }) {
  return (
    <EditorFrame
      createHost={demoHost}
      head={
        <>
          <div className="logo" aria-hidden="true" />
          <div>
            <div className="file-name">Canvas POC</div>
            <div className="file-sub">
              Offline demo · nothing is saved
              {serverAvailable && (
                <span>
                  {' · '}
                  <a href="#/">Your files</a>
                </span>
              )}
            </div>
          </div>
        </>
      }
    />
  );
}

function FileEditor({ fileId, pageId }: { fileId: string; pageId: string | null }) {
  // The frame creates the controller in its layout effect (start) and disposes it on unmount; the chrome
  // renders once it exists. The route is keyed by fileId, so fileId is fixed for this component.
  const [ctl, setCtl] = useState<FileController | null>(null);
  const page = useRef(pageId);
  page.current = pageId;
  const createHost = useCallback(() => new FileController({ api, fileId, pageId: page.current, leave: (to) => go(to) }), [fileId]);
  // back/forward between pages of this file
  useEffect(() => {
    if (ctl && pageId) void ctl.openPage(pageId);
  }, [ctl, pageId]);
  return <EditorFrame createHost={createHost} onHost={setCtl} head={ctl && <FileHead ctl={ctl} />} pages={ctl && <PagesPanel ctl={ctl} />} presence={ctl && <Avatars ctl={ctl} />} />;
}
