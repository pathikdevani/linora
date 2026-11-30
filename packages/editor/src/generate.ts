// Generators (perf panel, tools/bench): @linorahq/doc/gen blocks committed as CREATE_BULK, appended on top of
// the page with contiguous ids and sequential keys. Not undoable: a 5M-node inverse would stay in the
// undo stack. Clear canvas deletes every root child (also not undoable).

import { OpKind, clientOf, counterOf, type NodeId } from '@linorahq/shared';
import { generateShapes, generateSite, type ShapeMix } from '@linorahq/doc';
import type { Editor } from './editor.ts';
import * as G from './geometry.ts';

export type Mix = ShapeMix;

/** Ids and sibling keys for `n` generated nodes appended on top of the page (contiguous counters). */
function genStart(ed: Editor): { client: number; firstCounter: number; firstKey: number } {
  const doc = ed.doc;
  const first = ed.session.newId();
  const last = doc.lastChild(0);
  return { client: clientOf(first), firstCounter: counterOf(first), firstKey: G.seqKeyIndexAfter(last >= 0 ? doc.keyOf(doc.idOf(last)) : null) };
}

function commitGenerated(ed: Editor, blocks: Uint8Array[]): boolean {
  const res = ed.session.commit(
    blocks.map((block) => ({ k: OpKind.CREATE_BULK, block })),
    { undoable: false, label: 'Generate' },
  );
  if (res.rejected.length) {
    ed.toast(`Generation failed (${res.rejected.length} blocks rejected)`);
    return false;
  }
  // move the session's id counter past the generated range now rather than on the next newId()
  ed.session.newId();
  return true;
}

export function addStress(ed: Editor, n: number, mix: Mix): number {
  const t0 = performance.now();
  ed.engine.update(ed.doc);
  const content = ed.engine.contentBounds();
  const s = genStart(ed);
  const g = generateShapes(n, { ...s, mix, ox: content ? Math.ceil(content.maxX / 100) * 100 + 400 : 0, oy: content ? Math.floor(content.minY / 100) * 100 : 0 });
  if (!commitGenerated(ed, g.blocks)) return -1;
  ed.setSelection([]);
  ed.fitAll();
  return performance.now() - t0;
}

/** Generates `n` website pages and zooms to the top of the first new one. */
export function addSite(ed: Editor, n: number): { nodes: number; prims: number; ms: number } | null {
  const t0 = performance.now();
  ed.engine.update(ed.doc);
  const content = ed.engine.contentBounds();
  const s = genStart(ed);
  // seed = live nodes + 1 (the root counts as one): an empty page gives the reference scene
  const g = generateSite(n, { ...s, seed: ed.doc.nodeCount, ox: content ? Math.ceil(content.maxX + 2000) : 0, oy: content ? Math.floor(content.minY) : 0 });
  if (!commitGenerated(ed, g.blocks)) return null;
  for (const p of g.pages) ed.pages.push({ minX: p.x, minY: p.y, maxX: p.x + p.w, maxY: p.y + p.h });
  ed.setSelection([]);
  const p = g.pages[0];
  const z = Math.min(1, (ed.cam.vw - 96) / p.w);
  ed.cam.centerOn(p.x + p.w / 2, p.y - 80 + ed.cam.vh / (2 * z), z);
  ed.cameraChanged();
  const ms = performance.now() - t0;
  ed.engine.update(ed.doc);
  return { nodes: g.nodes, prims: ed.engine.scene.primCount, ms };
}

/** Deletes every layer of the page (not undoable). */
export function clearAll(ed: Editor) {
  ed.cancelInteraction();
  ed.pages = [];
  ed.hover = -1;
  ed.commands.clearClipboard();
  const doc = ed.doc;
  const ids: NodeId[] = [];
  for (let h = doc.firstChild(0); h >= 0; h = doc.cols.nextSibling[h]) ids.push(doc.idOf(h));
  ed.setSelection([]);
  if (ids.length) ed.session.commit([{ k: OpKind.DELETE, ids }], { undoable: false, label: 'Clear' });
  ed.requestRender();
}
