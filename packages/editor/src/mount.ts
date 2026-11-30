// mountEditor: the editor's entry point for apps/web (contract: MountEditor in shared/src/session.ts).
// The editor renders and edits the session's page; setSession switches pages (the shell opens the next
// session, calls setSession, then closes the old one). The handle also exposes the Editor (store API
// for the panels, window.editor for tools/bench).

import type { DocSession, EditorHandle, EditorViewport, HTMLElementLike, MountEditor } from '@linorahq/shared';
import { Editor } from './editor.ts';
import { BUNDLED_FONT_URLS } from './fonts.ts';

export interface MountedEditor extends EditorHandle {
  readonly editor: Editor;
}

export interface MountEditorOptions {
  stage: HTMLElementLike;
  session: DocSession;
}

/**
 * Uses `canvas#gl` and `canvas#overlay` inside `stage` when present, otherwise creates them (removed
 * again by destroy()). Throws when WebGL2 is unavailable.
 */
export function mountEditor(opts: MountEditorOptions): MountedEditor {
  const stage = opts.stage as unknown as HTMLElement;
  const created: HTMLCanvasElement[] = [];
  const canvas = (id: string) => {
    const found = stage.querySelector<HTMLCanvasElement>(`canvas#${id}`);
    if (found) return found;
    const c = document.createElement('canvas');
    c.id = id;
    stage.appendChild(c);
    created.push(c);
    return c;
  };
  const gl = canvas('gl');
  const overlay = canvas('overlay');
  const editor = new Editor(stage, gl, overlay, opts.session, { fontUrls: BUNDLED_FONT_URLS });
  // tools/bench drives the mounted editor through window.editor
  const w = globalThis as unknown as { editor?: Editor };
  w.editor = editor;
  return {
    editor,
    setSession(session: DocSession) {
      editor.setSession(session);
    },
    getViewport(): EditorViewport {
      return editor.getViewport();
    },
    setViewport(v: EditorViewport) {
      editor.setViewport(v);
    },
    destroy() {
      editor.destroy();
      if (w.editor === editor) delete w.editor;
      for (const c of created) c.remove();
    },
  };
}

mountEditor satisfies MountEditor;
