// The in-browser demo (ADR 0404): the starting scene and the local pages, without a browser (the editor is a
// stub). The build and its no-network rules are checked in demo-build.test.ts; the browser run is
// tools/demo/check.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDoc } from '@linorahq/doc';
import type { MountedEditor } from '@linorahq/editor';
import { NodeKind, Prop, ROOT_ID, type EditorViewport } from '@linorahq/shared';
import { createLocalSession, type ReplicaSession } from '@linorahq/sync-client';
import { DemoFile } from '../src/demo/demoFile.ts';
import { addSampleScene } from '../src/demo/scene.ts';

test('the sample scene commits cleanly: three frames of real layers, ASCII text, not undoable', () => {
  const session = createLocalSession(createDoc('p'));
  assert.equal(addSampleScene(session), 0);
  const doc = session.doc;
  const frames = doc.children(ROOT_ID);
  assert.deepEqual(
    frames.map((id) => doc.kindOf(id)),
    [NodeKind.FRAME, NodeKind.FRAME, NodeKind.FRAME],
  );
  assert.deepEqual(
    frames.map((id) => doc.get(id, Prop.NAME)),
    ['Welcome', 'Mobile app', 'Shapes'],
  );
  assert.ok(doc.nodeCount > 50, `${doc.nodeCount} nodes`);
  let texts = 0;
  doc.forEachPreorder(ROOT_ID, (h) => {
    const id = doc.idOf(h);
    if (doc.kindOf(id) !== NodeKind.TEXT) return;
    texts++;
    const text = String(doc.get(id, Prop.TEXT));
    assert.match(text, /^[\x20-\x7e]+$/, `text outside the bundled font's range: ${text}`);
  });
  assert.ok(texts >= 10, `${texts} text layers`);
  assert.equal(session.canUndo, false);
  session.close();
});

interface Stub {
  mounted: MountedEditor;
  shown: () => ReplicaSession;
  toasts: string[];
  destroyed: () => boolean;
}

function stubMount(): { mount: (stage: HTMLElement, session: ReplicaSession) => MountedEditor; stub: () => Stub } {
  let stub: Stub | null = null;
  return {
    mount: (_stage, first) => {
      let session = first;
      let view: EditorViewport = { cx: 0, cy: 0, zoom: 1 };
      let destroyed = false;
      const toasts: string[] = [];
      const editor = { cam: { fit: () => {} }, cameraChanged: () => {}, toast: (m: string) => toasts.push(m) };
      const mounted = {
        editor,
        setSession: (s: ReplicaSession) => (session = s),
        getViewport: () => view,
        setViewport: (v: EditorViewport) => (view = v),
        destroy: () => (destroyed = true),
      } as unknown as MountedEditor;
      stub = { mounted, shown: () => session, toasts, destroyed: () => destroyed };
      return mounted;
    },
    stub: () => stub!,
  };
}

test('demo pages: add, switch with the camera kept per page, rename, reorder, delete, dispose', async () => {
  const { mount, stub } = stubMount();
  const file = new DemoFile(mount);
  file.start({} as HTMLElement);
  const s = stub();
  const names = () => file.meta.getSnapshot().pages.map((p) => p.name);
  assert.deepEqual(names(), ['Welcome']);
  const welcome = file.meta.getSnapshot().pageId!;
  assert.equal(s.shown(), file.session);
  assert.ok(file.session!.doc.nodeCount > 50);

  s.mounted.setViewport({ cx: 10, cy: 20, zoom: 0.5 });
  const second = await file.addPage();
  assert.deepEqual(names(), ['Welcome', 'Page 2']);
  assert.equal(file.meta.getSnapshot().pageId, second);
  assert.equal(s.shown().pageId, second);
  assert.equal(file.session!.doc.nodeCount, 1, 'a new page is empty (root only)');

  s.mounted.setViewport({ cx: -5, cy: -5, zoom: 2 });
  await file.openPage(welcome);
  assert.deepEqual(s.mounted.getViewport(), { cx: 10, cy: 20, zoom: 0.5 });
  await file.openPage(second);
  assert.deepEqual(s.mounted.getViewport(), { cx: -5, cy: -5, zoom: 2 });

  await file.renamePage(second, 'Drafts');
  await file.movePage(second, 0);
  assert.deepEqual(names(), ['Drafts', 'Welcome']);

  await file.deletePage(second);
  assert.deepEqual(names(), ['Welcome']);
  assert.equal(file.meta.getSnapshot().pageId, welcome, 'deleting the open page opens the first one left');
  await file.deletePage(welcome);
  assert.deepEqual(names(), ['Welcome'], 'the last page stays');

  file.dispose();
  assert.equal(s.destroyed(), true);
  assert.equal(file.session, null);
});
