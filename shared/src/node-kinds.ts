// Node kinds. Values 0-5 equal the engine's primitive types (T_RECT..T_STAR in src/scene.ts) and
// 6/8/9 equal its object kinds (K_PATH, K_TEXT, K_FRAME), so the engine maps kinds without a table.
// 7 is the engine's glyph primitive and is never a node kind. Kind is fixed at creation.

export const NodeKind = {
  RECT: 0,
  ELLIPSE: 1,
  LINE: 2,
  ARROW: 3,
  /** Triangle today; side count becomes a property later without a new kind. */
  POLYGON: 4,
  STAR: 5,
  /** Pencil / vector path: polyline points in node-local coordinates. */
  PATH: 6,
  TEXT: 8,
  /** Container with its own box (Figma frame). Top-level frames are the "screens" of a page. */
  FRAME: 9,
  /** The root of a page document (exactly one, id ROOT_ID). */
  PAGE: 10,
  /** Container without its own paint; bounds = union of children. */
  GROUP: 11,
} as const;
export type NodeKind = (typeof NodeKind)[keyof typeof NodeKind];

export type NodeKindName =
  | 'rect'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'polygon'
  | 'star'
  | 'path'
  | 'text'
  | 'frame'
  | 'page'
  | 'group';

export const NODE_KIND_NAME: Readonly<Record<NodeKind, NodeKindName>> = {
  [NodeKind.RECT]: 'rect',
  [NodeKind.ELLIPSE]: 'ellipse',
  [NodeKind.LINE]: 'line',
  [NodeKind.ARROW]: 'arrow',
  [NodeKind.POLYGON]: 'polygon',
  [NodeKind.STAR]: 'star',
  [NodeKind.PATH]: 'path',
  [NodeKind.TEXT]: 'text',
  [NodeKind.FRAME]: 'frame',
  [NodeKind.PAGE]: 'page',
  [NodeKind.GROUP]: 'group',
};

/** Display names (layers panel, auto names "Rectangle 12"). */
export const NODE_KIND_LABEL: Readonly<Record<NodeKind, string>> = {
  [NodeKind.RECT]: 'Rectangle',
  [NodeKind.ELLIPSE]: 'Ellipse',
  [NodeKind.LINE]: 'Line',
  [NodeKind.ARROW]: 'Arrow',
  [NodeKind.POLYGON]: 'Polygon',
  [NodeKind.STAR]: 'Star',
  [NodeKind.PATH]: 'Vector',
  [NodeKind.TEXT]: 'Text',
  [NodeKind.FRAME]: 'Frame',
  [NodeKind.PAGE]: 'Page',
  [NodeKind.GROUP]: 'Group',
};

const BY_NAME = new Map<string, NodeKind>(
  (Object.entries(NODE_KIND_NAME) as [string, NodeKindName][]).map(([k, n]) => [n, Number(k) as NodeKind]),
);

export function kindFromName(name: string): NodeKind | undefined {
  return BY_NAME.get(name.toLowerCase());
}

export function isNodeKind(v: unknown): v is NodeKind {
  return typeof v === 'number' && v in NODE_KIND_NAME;
}

/** Kinds that may have children. */
export function isContainerKind(k: NodeKind): boolean {
  return k === NodeKind.PAGE || k === NodeKind.FRAME || k === NodeKind.GROUP;
}

export function isLineKind(k: NodeKind): boolean {
  return k === NodeKind.LINE || k === NodeKind.ARROW;
}

/** Kinds that can be created by ops (PAGE roots are created by the server only). */
export function isCreatableKind(k: NodeKind): boolean {
  return k !== NodeKind.PAGE;
}

/** Kind names accepted by create ops in the JSON API and MCP. */
export const CREATABLE_TYPES = ['frame', 'group', 'rect', 'ellipse', 'line', 'arrow', 'polygon', 'star', 'path', 'text'] as const satisfies readonly NodeKindName[];
