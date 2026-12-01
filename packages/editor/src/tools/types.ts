// Tool and drag contracts (editor.md "Tool and command map"). A tool handles pointer-down for its toolbar
// id; whatever it starts is an in-progress `Drag`, routed by kind to that tool's handler until pointer-up
// or cancel. Tools change the document only through the session (commit / Gesture) and touch the engine
// only through the GPU preview (`Editor.setXf`) and queries.

import type { Gesture, NodeId } from '@linorahq/shared';
import type { Box, RectQuery } from '@linorahq/engine';
import type { Editor } from '../editor.ts';

export type Tool = 'move' | 'hand' | 'rect' | 'ellipse' | 'line' | 'arrow' | 'triangle' | 'star' | 'pencil' | 'text' | 'frame';
export type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'p0' | 'p1';

export type Drag =
  | { kind: 'pan'; sx: number; sy: number }
  | { kind: 'pending'; sx: number; sy: number; wx: number; wy: number; alt: boolean; hit: number }
  | { kind: 'move'; wx: number; wy: number; b0: Box; gesture: Gesture | null; target: number }
  | { kind: 'resize'; handle: HandleId; b0: Box }
  /**
   * Resize of one page-aligned frame (Figma: content is not scaled): a gesture on the frame's box; direct
   * children (when few) are shifted back so they keep their page position when the left/top edge moves.
   */
  | { kind: 'frameresize'; handle: HandleId; b0: Box; id: NodeId; ox: number; oy: number; kids: Float64Array | null; kidXY: Float32Array | null; gesture: Gesture }
  | { kind: 'endpoint'; h: number; fx: number; fy: number; which: 0 | 1; P: Float64Array; gesture: Gesture }
  /** Marquee selection; `query` keeps per-chunk results between moves (created on the first move). */
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number; base: Int32Array; query: RectQuery | null }
  | {
      kind: 'draw';
      id: NodeId;
      type: number;
      /** Start point in the parent's space (parent = the frame under the pointer, or the page). */
      x0: number;
      y0: number;
      sx: number;
      sy: number;
      moved: boolean;
      gesture: Gesture;
      /** Page matrix of the parent (identity for the page root). */
      M: Float64Array;
    }
  | { kind: 'pencil'; id: NodeId; pts: number[]; sw: number; gesture: Gesture; M: Float64Array }
  /** Text tool: click = auto-width text, drag = fixed-width box (page space). */
  | { kind: 'textbox'; x0: number; y0: number; x1: number; y1: number; sx: number; sy: number; moved: boolean }
  /** Mouse selection inside the text being edited (UTF-16 anchor index). */
  | { kind: 'textsel'; anchor: number };

export type DragKind = Drag['kind'];
export type DragOf<K extends DragKind> = Extract<Drag, { kind: K }>;

/** One pointer event in stage (screen) and page (world) coordinates. */
export interface PointerInput {
  e: PointerEvent;
  sx: number;
  sy: number;
  wx: number;
  wy: number;
  shift: boolean;
  alt: boolean;
}

export interface ToolHandler {
  /** Canvas cursor while the tool is active and idle. */
  cursor: string;
  /** Primary-button pointer-down on the canvas (pan buttons and benchmarks are handled before). */
  down(ed: Editor, p: PointerInput): void;
}

export interface DragHandler<D extends Drag> {
  move?(ed: Editor, d: D, p: PointerInput): void;
  /** Pointer-up: `ed.drag` is already null. */
  up?(ed: Editor, d: D, p: PointerInput): void;
  /**
   * Drops the drag without committing: `escape` is the user's Escape (may restore the selection);
   * otherwise the interaction is torn down (page switch, snapshot reload, destroy). `ed.drag` is null.
   */
  cancel?(ed: Editor, d: D, escape: boolean): void;
}

export type DragHandlers = { [K in DragKind]: DragHandler<DragOf<K>> };
