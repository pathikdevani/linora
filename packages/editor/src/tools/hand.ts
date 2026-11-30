// Hand tool and pan drags (H, Space + drag, middle button): local camera only; the viewport goes to
// peers through presence (Editor.cameraChanged).

import type { Editor } from '../editor.ts';
import type { DragHandler, DragOf, PointerInput, ToolHandler } from './types.ts';

export function beginPan(ed: Editor, p: PointerInput) {
  ed.drag = { kind: 'pan', sx: p.sx, sy: p.sy };
  ed.updateCursor();
}

export const handTool: ToolHandler = {
  cursor: 'grab',
  down: beginPan,
};

export const panDrag: DragHandler<DragOf<'pan'>> = {
  move(ed, d, p) {
    ed.cam.x -= (p.sx - d.sx) / ed.cam.zoom;
    ed.cam.y -= (p.sy - d.sy) / ed.cam.zoom;
    d.sx = p.sx;
    d.sy = p.sy;
    ed.cameraChanged();
    ed.emit('usercamera');
  },
};
