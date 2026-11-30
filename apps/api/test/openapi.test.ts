// docs/api/openapi.json is generated from shared/src/api.ts and must be current (ADR 0022).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { API, type RouteDef } from '@linorahq/shared';

const ROOT = resolve(import.meta.dirname, '../../..');

test('openapi.json is current (node tools/gen-openapi.mjs --check)', () => {
  const out = execFileSync(process.execPath, [resolve(ROOT, 'tools/gen-openapi.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /current/);
});

test('every route is documented with its auth, scope, role and error responses', () => {
  const doc = JSON.parse(readFileSync(resolve(ROOT, 'docs/api/openapi.json'), 'utf8'));
  assert.equal(doc.openapi, '3.1.0');
  for (const [name, def] of Object.entries(API) as [string, RouteDef][]) {
    const op = doc.paths[def.path.replace(/:(\w+)/g, '{$1}')]?.[def.method.toLowerCase()];
    assert.ok(op, `${name} missing`);
    assert.equal(op.operationId, name);
    assert.equal(op['x-linora-tier'], def.tier);
    assert.equal(op['x-linora-scope'], def.scope);
    assert.equal(op['x-linora-role'], def.role);
    if (def.auth === 'user') {
      assert.deepEqual(op.security[0], { session: [] });
      assert.ok(op.responses['401'] && op.responses['403'], `${name} lacks 401/403`);
    } else assert.deepEqual(op.security, []);
    if (def.role) assert.ok(op.responses['404'], `${name} lacks 404`);
  }
});
