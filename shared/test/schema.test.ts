// The API route table is the single source for validation, OpenAPI and TS types.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { API, ApplyOpsReq, S, SignupReq, validate, apiPath, MCP_TOOLS, type ApiBody, type Static } from '../src/index.ts';

test('schemas validate and carry static types', () => {
  const body: ApiBody<'signup'> = { email: 'a@b.co', password: 'correct horse', name: 'Ann' };
  assert.equal(validate(SignupReq, body), null);
  assert.match(validate(SignupReq, { email: 'a@b.co', password: 'short', name: 'Ann' }) ?? '', /password: shorter/);
  assert.match(validate(SignupReq, { email: 'a@b.co', password: 'longenough', name: 'Ann', admin: true }) ?? '', /unknown field/);
  const Opt = S.object({ a: S.string(), b: S.optional(S.integer()) });
  const v: Static<typeof Opt> = { a: 'x' };
  assert.equal(validate(Opt, v), null);
  assert.deepEqual((Opt as { required: string[] }).required, ['a']);
  assert.equal(JSON.stringify(S.optional(S.string())), '{"type":"string"}');
});

test('keys named after Object.prototype members are unknown fields, never a lookup on the prototype', () => {
  const Obj = S.object({ a: S.integer() });
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    // JSON.parse makes every key an own data property, __proto__ included: what a request body can carry
    const v = JSON.parse(`{"a":1,${JSON.stringify(name)}:{"x":1}}`) as Record<string, unknown>;
    assert.ok(Object.hasOwn(v, name));
    assert.equal(validate(Obj, v), `$.${name}: unknown field`);
  }
  assert.equal(validate(SignupReq, JSON.parse('{"email":"a@b.co","password":"longenough","name":"Ann","__proto__":{"admin":true}}')), '$.__proto__: unknown field');
  // records check such keys against their value schema, not against Object.prototype's member
  const Rec = S.record(S.integer());
  assert.equal(validate(Rec, JSON.parse('{"constructor":1}')), null);
  assert.match(validate(Rec, JSON.parse('{"constructor":"x"}')) ?? '', /\$\.constructor: must be a finite number/);
});

test('JSON op batches validate', () => {
  const ok = { ops: [{ op: 'create', id: '3:1', type: 'rect', parent: '0:0', key: 'a0', props: { x: 1, fill: '#FF0000' } }, { op: 'delete', ids: ['3:1'] }] };
  assert.equal(validate(ApplyOpsReq, ok), null);
  assert.notEqual(validate(ApplyOpsReq, { ops: [{ op: 'create', id: 'x', type: 'rect', parent: '0:0', key: 'a0' }] }), null);
  assert.notEqual(validate(ApplyOpsReq, { ops: [{ op: 'explode', id: '1:1' }] }), null);
});

test('route table is well formed', () => {
  const seen = new Set<string>();
  for (const [name, r] of Object.entries(API)) {
    const key = `${r.method} ${r.path}`;
    assert.ok(!seen.has(key), `duplicate route ${key}`);
    seen.add(key);
    assert.ok(r.path.startsWith('/v1/'), `${name} not versioned`);
    if (r.tier !== 'api' || r.path.includes(':fileId') || r.path.includes(':projectId')) {
      if (r.auth === 'user' && (r.path.includes(':fileId') || r.path.includes(':projectId'))) assert.ok('role' in r, `${name} lacks a role check`);
    }
  }
  assert.equal(apiPath('outline', { fileId: 'f', pageId: 'p' }), '/v1/files/f/pages/p/outline');
  assert.ok(MCP_TOOLS.length >= 20);
});
