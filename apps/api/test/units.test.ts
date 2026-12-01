// Pure units: page keys and JSON op conversion through @linorahq/doc, empty snapshot, route matching, format
// checks, cookies, token buckets, TTL cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { API, ByteReader, CreateTokenReq, readOps, validate, type ApiRoute } from '@linorahq/shared';
import { emptyPageSnapshot, emptyPageStructure, jsonOpsToBinary, pageKeyBetween } from '../src/doc-interop.ts';
import { checkFormats, compileRoutes, matchRoute } from '../src/router.ts';
import { getCookie, serializeCookie, coerceQuery } from '../src/http.ts';
import { RateLimiter, TtlCache } from '../src/ratelimit.ts';

test('page keys: strictly ordered, valid, and short under repeated inserts', () => {
  assert.equal(pageKeyBetween(null, null), 'a0');
  let keys = ['a0'];
  for (let i = 0; i < 300; i++) keys.push(pageKeyBetween(keys[keys.length - 1], null));
  for (let i = 0; i < 300; i++) keys.unshift(pageKeyBetween(null, keys[0]));
  for (let i = 1; i < keys.length; i++) assert.ok(keys[i - 1] < keys[i], `${keys[i - 1]} < ${keys[i]}`);
  // Repeatedly inserting between the same two neighbours grows keys slowly.
  let lo = 'a0';
  const hi = 'a1';
  for (let i = 0; i < 100; i++) {
    const k = pageKeyBetween(lo, hi);
    assert.ok(lo < k && k < hi);
    lo = k;
  }
  assert.ok(lo.length < 30, lo);
  // Random inserts keep order
  keys = ['a0'];
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < 500; i++) {
    const j = Math.floor(rnd() * (keys.length + 1));
    keys.splice(j, 0, pageKeyBetween(keys[j - 1] ?? null, keys[j] ?? null));
  }
  for (let i = 1; i < keys.length; i++) assert.ok(keys[i - 1] < keys[i]);
  assert.throws(() => pageKeyBetween('a1', 'a0'));
  assert.throws(() => pageKeyBetween('!', null));
});

test('JSON ops encode through the shared codec and decode back; shape errors are 400s naming the op', () => {
  const { bytes: bin } = jsonOpsToBinary([
    { op: 'create', id: '2:5', type: 'text', parent: '0:0', key: 'a0', props: { text: 'héllo', fontSize: 24, textAlign: 1, visible: false } },
    { op: 'set', id: '2:5', props: { stroke: '#00ff00', opacity: 0.5 } },
  ]);
  const ops = readOps(new ByteReader(bin));
  assert.equal(ops.length, 2);
  assert.equal((ops[0] as { kind: number }).kind, 8);
  const bad = (props: Record<string, unknown>, re: RegExp) =>
    assert.throws(() => jsonOpsToBinary([{ op: 'set', id: '2:5', props: { x: 1 } }, { op: 'set', id: '2:5', props }]), (e: { status: number; message: string; fields: Record<string, string> }) => e.status === 400 && re.test(e.message) && '$.ops[1]' in e.fields);
  bad({ points: 'nope' }, /flat array/);
  bad({ parent: { parent: 'x', key: 'a0' } }, /parent/);
  bad({ fontWeight: 1.5 }, /integer/);
  bad({ x: Number.NaN }, /finite/);
  bad({ wingspan: 3 }, /unknown property/);
});

test('empty page snapshot and structure come from @linorahq/doc/empty (canonical, deterministic)', () => {
  const snap = emptyPageSnapshot();
  assert.equal(new TextDecoder().decode(snap.subarray(0, 4)), 'CFPS');
  assert.equal(snap[4] | (snap[5] << 8), 1);
  const st = emptyPageStructure();
  assert.equal(new TextDecoder().decode(st.subarray(0, 4)), 'CFST');
  assert.deepEqual(emptyPageSnapshot(), snap);
});

test('route matching covers the whole table and rejects non-UUID params', () => {
  const table = compileRoutes();
  const id = '7f0c3c1e-1111-4a4a-9a9a-000000000001';
  for (const [name, def] of Object.entries(API) as [ApiRoute, { method: string; path: string }][]) {
    const m = matchRoute(table, def.method, def.path.replace(/:\w+/g, id));
    assert.equal(m?.route.name, name, def.path);
  }
  assert.equal(matchRoute(table, 'GET', '/v1/files/x')?.params.__invalid, 'x');
  assert.equal(matchRoute(table, 'GET', '/v1/files/')?.params.__invalid, '');
  assert.equal(matchRoute(table, 'GET', '/v2/me'), null);
  assert.equal(matchRoute(table, 'PUT', '/v1/me'), null);
});

test('format checks reach nested uuid/email fields', () => {
  assert.equal(checkFormats(CreateTokenReq, { name: 'x', scopes: ['files:read'], projectIds: ['7f0c3c1e-1111-4a4a-9a9a-000000000001'] }), null);
  assert.match(checkFormats(CreateTokenReq, { name: 'x', scopes: ['files:read'], projectIds: ['nope'] }) ?? '', /\$\.projectIds\[0\]: must be a UUID/);
});

test('cookies and query coercion', () => {
  assert.equal(getCookie('a=1; linora_session=abc; b=2', 'linora_session'), 'abc');
  assert.equal(getCookie('xlinora_session=1', 'linora_session'), undefined);
  assert.equal(getCookie('linora_session="q"', 'linora_session'), 'q');
  assert.equal(getCookie(undefined, 'a'), undefined);
  assert.equal(serializeCookie('n', 'v', { maxAgeS: 5, httpOnly: true, secure: true }), 'n=v; Path=/; Max-Age=5; SameSite=Lax; HttpOnly; Secure');
  const q = coerceQuery(API.outline.query, 'depth=3&root=1%3A2&maxNodes=x');
  assert.deepEqual(q, { depth: 3, root: '1:2', maxNodes: 'x' });
});

test('query keys from the client are own data properties: __proto__ never reaches the prototype, validation rejects it', () => {
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const q = coerceQuery(API.outline.query, `depth=3&${encodeURIComponent(name)}=x`);
    assert.equal(Object.getPrototypeOf(q), Object.prototype, `${name}: prototype unchanged`);
    assert.ok(Object.hasOwn(q, name), `${name} is an own key`);
    assert.equal(q.depth, 3);
    assert.equal(validate(API.outline.query, q), `$.${name}: unknown field`);
  }
  assert.equal(({} as Record<string, unknown>).x, undefined, 'Object.prototype untouched');
  // the last duplicate wins, as before
  assert.deepEqual(coerceQuery(API.outline.query, 'depth=1&depth=4'), { depth: 4 });
});

test('token buckets refill over time and memory stays bounded', () => {
  const l = new RateLimiter({ perSec: 10, burst: 2 }, 100);
  assert.equal(l.take('a', 0), 0);
  assert.equal(l.take('a', 0), 0);
  assert.ok(l.take('a', 0) > 0);
  assert.equal(l.take('a', 150), 0);
  for (let i = 0; i < 1000; i++) l.take(`k${i}`, 1000 + i);
  assert.ok(l.size <= 100, String(l.size));
  const c = new TtlCache<number>(100, 3);
  c.set('a', 1, 0);
  c.set('b', 2, 0);
  c.set('c', 3, 0);
  c.set('d', 4, 0);
  assert.equal(c.get('a', 1), undefined);
  assert.equal(c.get('d', 1), 4);
  assert.equal(c.get('d', 200), undefined);
});

test('SR-14: large rejected binary batches are not decoded for hints (bounded memory)', async () => {
  const { decodeForHints, HINT_DECODE_MAX_BYTES } = await import('../src/content/ops.ts');
  const { ByteWriter, OpKind, writeOps, makeNodeId } = await import('@linorahq/shared');
  const enc = (n: number) => {
    const w = new ByteWriter();
    writeOps(w, [{ k: OpKind.DELETE, ids: Array.from({ length: n }, (_, i) => makeNodeId(1, i + 1)) }]);
    return w.finish();
  };
  const small = enc(100);
  assert.equal(decodeForHints(small)?.length, 1, 'small batches still get op-aware hints');
  const big = enc(1_000_000);
  assert.ok(big.length > HINT_DECODE_MAX_BYTES);
  assert.equal(decodeForHints(big), null, 'never expanded into JS arrays');
});
