// MCP tool surface (apps/mcp). See docs/architecture/mcp.md and docs/decisions/0012-mcp-design.md.
// The MCP server is a thin adapter over the public API (api.ts + realtime protocol): every tool
// maps to API calls with the agent's personal access token; there is no private access path.
//
// Conventions every tool follows (state them in descriptions, agents rely on them):
// - Node ids are strings "client:counter" (e.g. "3:1042"). Page/file/project ids are UUIDs.
// - Coordinates: create/update use x/y relative to the parent (top-level nodes: page space).
//   Query results report `bounds` = [x, y, w, h] in PAGE space unless stated otherwise.
// - Rotation in degrees, counter-clockwise positive (same as the properties panel).
// - Colors: "#RRGGBB" or "#RRGGBBAA"; "none" = transparent.
// - Outputs are compact by default (ids + bounds); ask for more with `fields`. Lists are paged
//   with `limit` + opaque `cursor`; responses say `truncated` and give `nextCursor`.
// - Every edit is a live multiplayer op through the same validated pipeline as the browser: humans
//   see it immediately; `undo` reverts only the agent's own edits. Edit tools return after the
//   server ACK (durable) and report server rejections with fix hints.
//
// Input schemas are plain JSON Schema objects (no zod in shared/), handed to the MCP SDK's
// low-level server as-is.

import { CREATABLE_TYPES, type NodeKindName } from './node-kinds.ts';
import { NODE_FIELDS, type NodeField } from './api.ts';

export type JsonSchema = { readonly [k: string]: unknown };

const d = (description: string) => (description ? { description } : {});
const str = (description = '', extra: object = {}): JsonSchema => ({ type: 'string', ...d(description), ...extra });
const num = (description = '', extra: object = {}): JsonSchema => ({ type: 'number', ...d(description), ...extra });
const int = (description = '', extra: object = {}): JsonSchema => ({ type: 'integer', ...d(description), ...extra });
const bool = (description = ''): JsonSchema => ({ type: 'boolean', ...d(description) });
const arr = (items: JsonSchema, description = '', extra: object = {}): JsonSchema => ({ type: 'array', items, ...d(description), ...extra });
const oneOf = (values: readonly string[], description = ''): JsonSchema => ({ type: 'string', enum: values, ...d(description) });
const obj = (properties: Record<string, JsonSchema>, required: string[] = [], description?: string): JsonSchema => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
  ...(description ? { description } : {}),
});

// Descriptions cost the agent context on every turn: shared conventions (ids, coordinates, colors, paging,
// seq) are stated once in the server instructions (apps/mcp INSTRUCTIONS); property descriptions only
// where the meaning is not obvious from the name.
const idStr = str();
const ids = arr(idStr, '', { minItems: 1, maxItems: 10_000 });
const color = str();
const fields = arr(oneOf(NODE_FIELDS), 'Default id,type,name,bounds.');
const limit = (dflt: number, max: number) => int(`Default ${dflt}.`, { minimum: 1, maximum: max });
const cursor = str('nextCursor of a previous result.');
const rect = obj({ x: num(), y: num(), w: num(), h: num() }, ['x', 'y', 'w', 'h']);

/** Writable props shared by create_nodes specs and update_nodes entries. */
const nodeProps: Record<string, JsonSchema> = {
  name: str(),
  x: num(),
  y: num(),
  width: num(),
  height: num(),
  rotation: num('Degrees CCW.'),
  x1: num('Lines: endpoints x1,y1,x2,y2 instead of x/y/width/rotation.'),
  y1: num(),
  x2: num(),
  y2: num(),
  fill: color,
  stroke: color,
  strokeWidth: num(),
  cornerRadius: num(),
  opacity: num('0..1.'),
  visible: bool(),
  locked: bool(),
  clipContent: bool(),
  points: arr(arr(num(), '', { minItems: 2, maxItems: 2 }), 'Paths: [[x,y],...] relative to the node.'),
  text: str(),
  fontSize: num(),
  fontWeight: int('400 or 700.'),
  textAlign: oneOf(['left', 'center', 'right']),
  lineHeight: num('px, 0 = auto.'),
  textSizing: oneOf(['auto-width', 'auto-height', 'fixed']),
};

const nodeSpec = obj(
  {
    type: oneOf(CREATABLE_TYPES),
    ref: str('Your label: the result maps refs to ids; later calls accept it as an id.'),
    ...nodeProps,
    children: arr({ type: 'object' }, 'Child specs (frame/group only), bottom to top.'),
  },
  ['type'],
);

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Changes the document (needs editor role). */
  mutates: boolean;
}

export const MCP_TOOLS = [
  // ---------------------------------------------------------------- navigation
  { name: 'list_projects', mutates: false, description: 'Projects you can access, with your role.', inputSchema: obj({}) },
  { name: 'list_files', mutates: false, description: 'Files in a project.', inputSchema: obj({ projectId: str() }, ['projectId']) },
  { name: 'list_pages', mutates: false, description: 'Pages of a file in order, with node counts.', inputSchema: obj({ fileId: str() }, ['fileId']) },
  {
    name: 'open_page',
    mutates: false,
    description: 'Join a page live (others see your cursor); later calls use it. Returns counts by type, bounds, top-level frames, peers.',
    inputSchema: obj({ fileId: str(), pageId: str('Default: first page.'), topLevelLimit: limit(25, 500) }, ['fileId']),
  },
  // ---------------------------------------------------------------- reading
  {
    name: 'get_outline',
    mutates: false,
    description: 'Indented layer tree (id type "name" x,y wxh), depth/size-limited; hidden children counted by type. Cheapest way to see structure.',
    inputSchema: obj({ rootId: str('Default: page root.'), depth: int('Default 2.', { minimum: 0, maximum: 32 }), maxNodes: limit(100, 2000), cursor }),
  },
  {
    name: 'find_nodes',
    mutates: false,
    description: 'Search the page by name, type, text, region and/or ancestor; rows of the chosen fields.',
    inputSchema: obj({
      name: str('Substring, any case.'),
      nameRegex: str('JS regex, case-sensitive.'),
      types: arr(oneOf(CREATABLE_TYPES)),
      text: str('Substring of text content, any case.'),
      region: obj({ ...(rect.properties as Record<string, JsonSchema>), mode: oneOf(['intersects', 'contains'], 'Default intersects.') }, ['x', 'y', 'w', 'h']),
      within: str('Ancestor id.'),
      maxDepth: int('Levels below within.', { minimum: 1 }),
      fields,
      limit: limit(100, 1000),
      cursor,
    }),
  },
  {
    name: 'get_nodes',
    mutates: false,
    description: 'Properties of nodes; fields ["all"] = every property.',
    inputSchema: obj({ ids, fields: arr(str(), 'Default id,type,name,bounds; "all".'), childDepth: int('Descendant levels to include (default 0).', { minimum: 0, maximum: 8 }) }, ['ids']),
  },
  {
    name: 'get_changes',
    mutates: false,
    description: 'Ids others created, changed or deleted since a seq (every result has seq). Stay in sync without re-reading.',
    inputSchema: obj({ sinceSeq: int('', { minimum: 0 }), limit: limit(500, 5000) }, ['sinceSeq']),
  },
  {
    name: 'get_peers',
    mutates: false,
    description: 'Collaborators here: name, human/agent, cursor, viewport, selected ids.',
    inputSchema: obj({ maxSelection: limit(50, 1000) }),
  },
  {
    name: 'render',
    mutates: false,
    description: 'PNG (or SVG) of nodes or a region, for visual checks. Small maxSize saves context.',
    inputSchema: obj({ ids: arr(idStr, 'Default: whole page.'), region: rect, maxSize: int('Longest side px (default 768).', { minimum: 64, maximum: 2048 }), format: oneOf(['png', 'svg']) }),
  },
  // ---------------------------------------------------------------- editing
  {
    name: 'create_nodes',
    mutates: true,
    description: 'Create nodes or whole nested trees in one batch (<= 10,000). Text without width is auto-sized. Returns ref->id map and top-level ids with bounds.',
    inputSchema: obj(
      {
        parentId: str('Default: page root.'),
        afterId: str('Insert above this sibling (default: on top).'),
        nodes: arr(nodeSpec, '', { minItems: 1 }),
        returnIds: oneOf(['refs', 'all', 'none'], 'Default refs.'),
      },
      ['nodes'],
    ),
  },
  {
    name: 'update_nodes',
    mutates: true,
    description: 'Set properties on many nodes in one batch: [{id, ...props}].',
    inputSchema: obj({ updates: arr(obj({ id: idStr, ...nodeProps }, ['id']), '', { minItems: 1, maxItems: 10_000 }) }, ['updates']),
  },
  { name: 'delete_nodes', mutates: true, description: 'Delete nodes and their subtrees.', inputSchema: obj({ ids }, ['ids']) },
  {
    name: 'transform_nodes',
    mutates: true,
    description: 'Move, scale or rotate nodes as a group, like dragging or resizing a selection.',
    inputSchema: obj(
      {
        ids,
        translate: obj({ dx: num(), dy: num() }, ['dx', 'dy']),
        moveTo: obj({ x: num(), y: num() }, ['x', 'y'], 'Group top-left, page space.'),
        scale: obj({ sx: num(), sy: num(), anchor: oneOf(['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'], 'Default top-left.') }, ['sx', 'sy']),
        rotate: num('Degrees CCW, each node about its center.'),
      },
      ['ids'],
    ),
  },
  {
    name: 'arrange_nodes',
    mutates: true,
    description: 'Reorder among siblings and/or move into another parent (keeps page position).',
    inputSchema: obj({ ids, order: oneOf(['front', 'back', 'forward', 'backward']), parentId: str(), afterId: str('With parentId: above this sibling.') }, ['ids']),
  },
  {
    name: 'duplicate_nodes',
    mutates: true,
    description: 'Copy nodes with their subtrees. Returns the new ids.',
    inputSchema: obj({ ids, dx: num('Default 10.'), dy: num('Default 10.'), parentId: str('Default: same parent.') }, ['ids']),
  },
  { name: 'set_selection', mutates: false, description: 'Show others which nodes you are working on ([] clears).', inputSchema: obj({ ids: arr(idStr) }, ['ids']) },
  { name: 'undo', mutates: true, description: "Undo your own last edits (never others').", inputSchema: obj({ steps: int('Default 1.', { minimum: 1, maximum: 100 }) }) },
  { name: 'redo', mutates: true, description: 'Redo undone edits.', inputSchema: obj({ steps: int('Default 1.', { minimum: 1, maximum: 100 }) }) },
  // ---------------------------------------------------------------- files / pages
  { name: 'create_file', mutates: true, description: 'Create a file (one empty page) in a project.', inputSchema: obj({ projectId: str(), name: str() }, ['projectId', 'name']) },
  { name: 'create_page', mutates: true, description: 'Add a page to a file.', inputSchema: obj({ fileId: str(), name: str(), afterPageId: str('Insert after this page.') }, ['fileId', 'name']) },
  { name: 'update_page', mutates: true, description: 'Rename or reorder a page.', inputSchema: obj({ pageId: str(), name: str(), afterPageId: str('Move after this page ("" = first).') }, ['pageId']) },
  { name: 'delete_page', mutates: true, description: 'Delete a page (a file keeps at least one).', inputSchema: obj({ pageId: str() }, ['pageId']) },
] as const satisfies readonly McpToolDef[];

export type McpToolName = (typeof MCP_TOOLS)[number]['name'];

// ---------------------------------------------------------------- outputs (structuredContent)

/** Every tool result on a page includes the page seq after the call (feed it to get_changes). */
export interface PageScoped {
  pageId: string;
  seq: number;
}

/** Compact table: one row per node, values in `columns` order. bounds = [x, y, w, h]. */
export interface NodeTable extends PageScoped {
  columns: NodeField[];
  rows: unknown[][];
  total: number;
  truncated: boolean;
  nextCursor: string | null;
}

export interface OutlineResult extends PageScoped {
  /** One line per node: `${indent}${id} ${type} "${name}" ${x},${y} ${w}x${h}` (+ ` [+N: 3 rect, 2 text]` when collapsed). */
  outline: string;
  truncated: boolean;
  nextCursor: string | null;
}

export interface OpenPageResult extends PageScoped {
  fileId: string;
  name: string;
  nodeCount: number;
  bounds: [number, number, number, number] | null;
  countsByType: Partial<Record<NodeKindName, number>>;
  topLevel: NodeTable;
  peers: { name: string; kind: 'human' | 'agent'; selectionCount: number }[];
}

export interface EditResult extends PageScoped {
  /** create/duplicate: ref -> id. */
  refs?: Record<string, string>;
  ids?: string[];
  applied: number;
  /** Ops the server refused, with a fix hint. */
  rejected: { index: number; id?: string; reason: string; hint: string }[];
}

export interface ChangesResult extends PageScoped {
  created: string[];
  changed: string[];
  deleted: string[];
  truncated: boolean;
}
