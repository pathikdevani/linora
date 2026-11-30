import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REALTIME_TOKEN_TTL_S, type FileId } from '@linorahq/shared';
import {
  AUTH_CHANNEL, FILE_CHANNEL, encodeAuthEvent, encodeFileEvent, hashSecret, parseAuthEvent, parseFileEvent, patCredentialId, sessionCredentialId, type AuthEvent,
} from '../src/auth-events.ts';
import { generateTokenKey, parseTokenKeys, signToken, verifyToken } from '../src/token.ts';

const U = '7f0c3c1e-1111-4a4a-9a9a-000000000001';
const P = '7f0c3c1e-3333-4a4a-9a9a-000000000003';
const F = '7f0c3c1e-2222-4a4a-9a9a-000000000002';

test('auth events round-trip through encode/parse', () => {
  assert.equal(AUTH_CHANNEL, 'linora_auth');
  assert.equal(FILE_CHANNEL, 'linora_file');
  const events: AuthEvent[] = [
    { kind: 'cred_revoked', userId: U, sid: patCredentialId(P) },
    { kind: 'cred_revoked', userId: U, sid: sessionCredentialId(hashSecret('cookie-token')) },
    { kind: 'member_removed', userId: U, projectId: P },
    { kind: 'role_changed', userId: U, projectId: P, role: 'viewer' },
    { kind: 'member_added', userId: U, projectId: P, role: 'editor' },
    { kind: 'project_deleted', projectId: P },
    { kind: 'file_deleted', projectId: P, fileId: F },
  ];
  for (const e of events) assert.deepEqual(parseAuthEvent(encodeAuthEvent(e)), e);
  assert.deepEqual(parseFileEvent(encodeFileEvent({ fileId: F, event: 'pages_changed' })), { fileId: F, event: 'pages_changed' });
});

test('malformed payloads parse to null and extra fields are dropped', () => {
  const bad = ['', 'null', '[]', '{', '{"kind":"nope"}', `{"kind":"member_removed","userId":"x","projectId":"${P}"}`, `{"kind":"role_changed","userId":"${U}","projectId":"${P}","role":"admin"}`, `{"kind":"cred_revoked","userId":"${U}","sid":"bad sid"}`, 'x'.repeat(9000)];
  for (const b of bad) assert.equal(parseAuthEvent(b), null, b.slice(0, 60));
  assert.equal(parseFileEvent(`{"fileId":"${F}","event":"exploded"}`), null);
  assert.deepEqual(parseAuthEvent(`{"kind":"project_deleted","projectId":"${P}","evil":1}`), { kind: 'project_deleted', projectId: P });
});

test('credential ids are stable, short and distinct per credential', () => {
  const h = hashSecret('abc');
  assert.equal(h.length, 32);
  const sid = sessionCredentialId(h);
  assert.match(sid, /^s\.[A-Za-z0-9_-]{16}$/);
  assert.equal(sessionCredentialId(hashSecret('abc')), sid);
  assert.notEqual(sessionCredentialId(hashSecret('abd')), sid);
  assert.equal(patCredentialId(P), `p.${P}`);
});

test('service tokens sign and verify with their own type', () => {
  const ring = parseTokenKeys(generateTokenKey('k'));
  const now = 1_800_000_000;
  const tok = signToken(ring, { typ: 'svc', v: 1, svc: 'docworker', fid: F as FileId, iat: now, exp: now + REALTIME_TOKEN_TTL_S });
  const r = verifyToken(ring, tok, 'svc', now);
  assert.ok(r.ok && r.claims.svc === 'docworker' && r.claims.fid === F);
  assert.deepEqual(verifyToken(ring, tok, 'rt', now), { ok: false, reason: 'wrong_type' });
});
