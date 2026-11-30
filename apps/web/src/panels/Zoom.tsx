// Zoom controls in the right panel header. Re-renders only when the zoom changes (wheel zoom: once per frame
// at most, a text node).

import { memo } from 'react';
import type { Editor, ViewSnapshot } from '@linorahq/editor';
import { useStore } from '../shell/useStore.ts';

const selectZoom = (v: ViewSnapshot) => v.zoom;

function zoomText(zoom: number): string {
  const z = zoom * 100;
  return `${z >= 10 ? Math.round(z) : z.toFixed(z >= 1 ? 1 : 2)}%`;
}

export const ZoomControls = memo(function ZoomControls({ ed }: { ed: Editor }) {
  const zoom = useStore(ed.store.view, selectZoom);
  return (
    <div className="zoom">
      <button id="zoom-out" title="Zoom out (⌘-)" onClick={() => ed.zoomBy(0.5)}>
        −
      </button>
      <button id="zoom-label" title="Zoom to fit (⇧1)" onClick={() => ed.fitAll()}>
        {zoomText(zoom)}
      </button>
      <button id="zoom-in" title="Zoom in (⌘+)" onClick={() => ed.zoomBy(2)}>
        +
      </button>
    </div>
  );
});
