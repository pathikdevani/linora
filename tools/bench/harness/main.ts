// Bench harness: the editor alone (no shell, no panels) on a local session, so the perf and memory
// gates measure engine + editor and both trees of an interleaved run get the same page. The session
// comes from `virtual:linora-bench-session` (trees.ts): createLocalSession(createDoc()) where the tree's
// packages provide it, undefined on older trees (their mountEditor ignores the session).
import { mountEditor } from '@linorahq/editor';
import { makeSession } from 'virtual:linora-bench-session';

const stage = document.getElementById('stage')!;
const mount = mountEditor as unknown as (opts: { stage: HTMLElement; session: unknown }) => { editor: unknown };
const mounted = mount({ stage, session: makeSession() });
(globalThis as unknown as { editor: unknown }).editor = mounted.editor;
