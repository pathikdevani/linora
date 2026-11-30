// Tool registry (editor.md tool map): one handler per toolbar tool, one handler per drag kind.

import { beginPan, handTool, panDrag } from './hand.ts';
import { endpointDrag, frameResizeDrag, marqueeDrag, moveDrag, moveTool, pendingDrag, resizeDrag } from './move.ts';
import { pencilDrag, pencilTool } from './pencil.ts';
import { drawDrag, shapeTool } from './shape.ts';
import { textTool, textboxDrag, textselDrag } from './text.ts';
import type { DragHandlers, Tool, ToolHandler } from './types.ts';

export const TOOLS: Readonly<Record<Tool, ToolHandler>> = {
  move: moveTool,
  hand: handTool,
  rect: shapeTool('rect'),
  ellipse: shapeTool('ellipse'),
  line: shapeTool('line'),
  arrow: shapeTool('arrow'),
  triangle: shapeTool('triangle'),
  star: shapeTool('star'),
  pencil: pencilTool,
  text: textTool,
  frame: shapeTool('frame'),
};

export const DRAGS: DragHandlers = {
  pan: panDrag,
  pending: pendingDrag,
  move: moveDrag,
  resize: resizeDrag,
  frameresize: frameResizeDrag,
  endpoint: endpointDrag,
  marquee: marqueeDrag,
  draw: drawDrag,
  pencil: pencilDrag,
  textbox: textboxDrag,
  textsel: textselDrag,
};

export { beginPan };
export { HANDLE_CURSOR, MAX_TRANSFORM_ROOTS, appendId, handleAt, updateHover } from './move.ts';
export { SHAPE_KIND } from './shape.ts';
export type { Drag, DragHandler, DragKind, DragOf, HandleId, PointerInput, Tool, ToolHandler } from './types.ts';
