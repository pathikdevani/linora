// Framework-free shell pieces: hash routes and the ValueStore the React hooks read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { href, parseRoute, type Route } from '../src/shell/router.ts';
import { ValueStore } from '../src/shell/store.ts';

test('routes round-trip through href and parseRoute', () => {
  const routes: Route[] = [
    { name: 'login' },
    { name: 'signup' },
    { name: 'projects' },
    { name: 'files', projectId: 'p 1/x' },
    { name: 'editor', fileId: 'f1', pageId: null },
    { name: 'editor', fileId: 'f1', pageId: 'pg/2' },
    { name: 'tokens' },
    { name: 'demo' },
  ];
  for (const r of routes) assert.deepEqual(parseRoute(href(r)), r);
});

test('unknown and partial hashes fall back to projects', () => {
  assert.deepEqual(parseRoute(''), { name: 'projects' });
  assert.deepEqual(parseRoute('#/nope'), { name: 'projects' });
  assert.deepEqual(parseRoute('#/p'), { name: 'projects' });
  assert.deepEqual(parseRoute('#/f'), { name: 'projects' });
});

test('ValueStore notifies only on change and keeps snapshot identity otherwise', () => {
  const s = new ValueStore({ n: 1 });
  let calls = 0;
  const off = s.subscribe(() => calls++);
  const first = s.getSnapshot();
  s.set({ n: 1 }, (a, b) => a.n === b.n);
  assert.equal(calls, 0);
  assert.equal(s.getSnapshot(), first);
  s.set({ n: 2 }, (a, b) => a.n === b.n);
  assert.equal(calls, 1);
  assert.equal(s.getSnapshot().n, 2);
  off();
  s.set({ n: 3 });
  assert.equal(calls, 1);
});

test('subscribe and getSnapshot work unbound (useSyncExternalStore passes them as plain functions)', () => {
  const s = new ValueStore(5);
  const { subscribe, getSnapshot } = s;
  let seen = 0;
  const off = subscribe(() => (seen = getSnapshot()));
  s.set(6);
  assert.equal(seen, 6);
  off();
});

test('CSRF cookie: production __Host- name first, development name as fallback (SR-23)', async () => {
  const { csrfFromCookies } = await import('../src/shell/api.ts');
  // NODE_ENV=production cookie names (apps/api server.ts: cookieSecure -> __Host-linora_session / __Host-linora_csrf)
  assert.equal(csrfFromCookies('__Host-linora_session=s1; __Host-linora_csrf=tok%2Fprod'), 'tok/prod');
  assert.equal(csrfFromCookies('linora_session=s1; linora_csrf=dev'), 'dev');
  assert.equal(csrfFromCookies('linora_csrf=dev; __Host-linora_csrf=prod'), 'prod');
  assert.equal(csrfFromCookies('x_linora_csrf=nope; other=1'), null);
  assert.equal(csrfFromCookies(''), null);
});
