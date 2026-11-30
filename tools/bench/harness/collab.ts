// Two editors on one in-process sequencer (LocalHub, 30 ms one-way latency): the multiplayer smoke
// test of tools/bench/collab.ts (ops, presence, remote cursors, selections and drag previews).
import { mountEditor } from '@linorahq/editor';
import { docFactory } from '@linorahq/doc';
import { LocalHub } from '@linorahq/sync-client';

const hub = new LocalHub({ docs: docFactory, pageId: 'collab', latencyMs: 30 });
const a = mountEditor({ stage: document.getElementById('a')!, session: hub.join({ name: 'Ada' }) });
const b = mountEditor({ stage: document.getElementById('b')!, session: hub.join({ name: 'Bo' }) });
(globalThis as unknown as { editors: unknown[]; hub: unknown }).editors = [a.editor, b.editor];
(globalThis as unknown as { hub: unknown }).hub = hub;
