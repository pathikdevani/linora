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
