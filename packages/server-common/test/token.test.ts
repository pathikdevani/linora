import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REALTIME_TOKEN_TTL_S, type ClientGrantClaims, type FileId, type ProjectId, type UserId } from '@linorahq/shared';
import { deriveTokenKeys, generateTokenKey, missingPurposes, parseTokenKeys, signToken, tokenKeysFromEnv, verifyToken, MAX_TOKEN_CHARS, TOKEN_PURPOSE_ENV } from '../src/token.ts';
import { loadServerConfig } from '../src/config.ts';

const NOW = 1_800_000_000;
const ringA = parseTokenKeys(generateTokenKey('a'));

function rt(exp = NOW + REALTIME_TOKEN_TTL_S) {
  return {
    typ: 'rt' as const,
    v: 1 as const,
    uid: '7f0c3c1e-1111-4a4a-9a9a-000000000001' as UserId,
    fid: '7f0c3c1e-2222-4a4a-9a9a-000000000002' as FileId,
    pid: '7f0c3c1e-3333-4a4a-9a9a-000000000003' as ProjectId,
    role: 'editor' as const,
    sid: 'sess:abcd',
    name: 'Ada',
    kind: 'human' as const,
    iat: NOW,
    exp,
  };
}

test('realtime token round-trips and carries the signing kid', () => {
  const tok = signToken(ringA, rt());
  const r = verifyToken(ringA, tok, 'rt', NOW);
  assert.ok(r.ok);
  assert.equal(r.claims.kid, 'a');
  assert.equal(r.claims.role, 'editor');
  assert.equal(r.claims.fid, rt().fid);
});

test('client grant round-trips; type is enforced', () => {
  const grant: Omit<ClientGrantClaims, 'kid'> = { typ: 'cg', v: 1, fid: rt().fid, uid: rt().uid, cid: 42, exp: NOW + 86400 };
  const tok = signToken(ringA, grant);
  const r = verifyToken(ringA, tok, 'cg', NOW);
  assert.ok(r.ok);
  assert.equal(r.claims.cid, 42);
  assert.deepEqual(verifyToken(ringA, tok, 'rt', NOW), { ok: false, reason: 'wrong_type' });
});

test('expired tokens are rejected (exp is exclusive)', () => {
  const tok = signToken(ringA, rt(NOW + 10));
  assert.ok(verifyToken(ringA, tok, 'rt', NOW + 9).ok);
  assert.deepEqual(verifyToken(ringA, tok, 'rt', NOW + 10), { ok: false, reason: 'expired' });
});

test('tampered body or signature fails', () => {
  const tok = signToken(ringA, rt());
  const [body, mac] = tok.split('.');
  const forged = Buffer.from(JSON.stringify({ ...rt(), role: 'owner', kid: 'a' })).toString('base64url');
  assert.deepEqual(verifyToken(ringA, `${forged}.${mac}`, 'rt', NOW), { ok: false, reason: 'bad_signature' });
  const flipped = mac.slice(0, -2) + (mac.at(-2) === 'A' ? 'B' : 'A') + mac.at(-1);
  assert.deepEqual(verifyToken(ringA, `${body}.${flipped}`, 'rt', NOW), { ok: false, reason: 'bad_signature' });
  const other = parseTokenKeys(generateTokenKey('a'));
  assert.deepEqual(verifyToken(other, tok, 'rt', NOW), { ok: false, reason: 'bad_signature' });
});

test('unknown kid fails; rotation: old kid still verifies, new tokens use the first key', () => {
  const tok = signToken(ringA, rt());
  const ringB = parseTokenKeys(generateTokenKey('b'));
  assert.deepEqual(verifyToken(ringB, tok, 'rt', NOW), { ok: false, reason: 'unknown_kid' });
  const aEntry = generateTokenKey('a');
  const before = parseTokenKeys(aEntry);
  const rotated = parseTokenKeys(`${generateTokenKey('b')},${aEntry}`);
  const old = signToken(before, rt());
  assert.ok(verifyToken(rotated, old, 'rt', NOW).ok);
  const fresh = signToken(rotated, rt());
  const r = verifyToken(rotated, fresh, 'rt', NOW);
  assert.ok(r.ok && r.claims.kid === 'b');
});

test('malformed input never throws', () => {
  const tok = signToken(ringA, rt());
  const bad = ['', '.', 'abc', tok + '.x', tok.replace('.', '..'), '!!!.' + tok.split('.')[1], 'x'.repeat(MAX_TOKEN_CHARS + 1), Buffer.from('[1,2]').toString('base64url') + '.' + tok.split('.')[1], Buffer.from('not json').toString('base64url') + '.' + tok.split('.')[1]];
  for (const b of bad) {
    const r = verifyToken(ringA, b, 'rt', NOW);
    assert.equal(r.ok, false, b.slice(0, 40));
  }
  assert.equal(verifyToken(ringA, null as unknown as string, 'rt', NOW).ok, false);
});

test('key parsing validates entries', () => {
  assert.throws(() => parseTokenKeys(''), /no keys/);
  assert.throws(() => parseTokenKeys('a'), /kid:base64/);
  assert.throws(() => parseTokenKeys(`a:${Buffer.alloc(16).toString('base64')}`), />= 32 bytes/);
  assert.throws(() => parseTokenKeys(`bad kid:${Buffer.alloc(32).toString('base64')}`), /kid/);
  const k = generateTokenKey('a');
  assert.throws(() => parseTokenKeys(`${k},${k}`), /duplicate/);
});

test('verify cost stays in the low microseconds', () => {
  const tok = signToken(ringA, rt());
  for (let i = 0; i < 2000; i++) verifyToken(ringA, tok, 'rt', NOW);
  const n = 20_000;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) verifyToken(ringA, tok, 'rt', NOW);
  const us = ((performance.now() - t0) * 1000) / n;
  console.log(`verifyToken: ${us.toFixed(2)} us/op`);
  assert.ok(us < 50, `verify took ${us} us/op`);
});

// ---------------------------------------------------------------- SR-07: one key per purpose

const svc = (who: 'api' | 'docworker') => ({ typ: 'svc' as const, v: 1 as const, svc: who, fid: rt().fid, iat: NOW, exp: NOW + 60 });

test('purposes use separate keys: a token of one purpose never verifies under another purpose key', () => {
  const master = generateTokenKey('m1');
  const ring = parseTokenKeys(master);
  const d = deriveTokenKeys(master);
  // derived keys differ per purpose and from the master secret
  const secrets = Object.values(d).map((v) => v.split(':')[1]);
  assert.equal(new Set([...secrets, master.split(':')[1]]).size, 5);
  // a realtime tier configured with ONLY the derived rt keyring accepts tokens the master-configured API signs
  const realtimeOnly = parseTokenKeys(tokenKeysFromEnv({ LINORA_TOKEN_KEYS_RT: d.rt, LINORA_TOKEN_KEYS_CG: d.cg }));
  assert.ok(verifyToken(realtimeOnly, signToken(ring, rt()), 'rt', NOW).ok);
  // re-signing an rt body with the svc:api key (what a doc worker holds) is a bad signature for rt
  const docworker = parseTokenKeys(tokenKeysFromEnv({ LINORA_TOKEN_KEYS_SVC_API: d['svc:api'], LINORA_TOKEN_KEYS_SVC_DOCWORKER: d['svc:docworker'] }));
  assert.throws(() => signToken(docworker, rt()), /no token key for purpose rt/);
  assert.throws(() => signToken(docworker, { typ: 'cg', v: 1, fid: rt().fid, uid: rt().uid, cid: 1, exp: NOW + 60 }), /purpose cg/);
  assert.deepEqual(verifyToken(docworker, signToken(ring, rt()), 'rt', NOW), { ok: false, reason: 'unknown_kid' });
  const tok = signToken(ring, rt());
  const fake = `${tok.split('.')[0]}.${signToken(docworker, svc('docworker')).split('.')[1]}`;
  assert.deepEqual(verifyToken(ring, fake, 'rt', NOW), { ok: false, reason: 'bad_signature' });
  // svc tokens: each service has its own key; the doc worker verifies svc:api and signs svc:docworker
  assert.ok(verifyToken(docworker, signToken(ring, svc('api')), 'svc', NOW).ok);
  assert.ok(verifyToken(ring, signToken(docworker, svc('docworker')), 'svc', NOW).ok);
  assert.deepEqual(verifyToken(realtimeOnly, signToken(ring, svc('api')), 'svc', NOW), { ok: false, reason: 'unknown_kid' });
  // a token of another type still reports wrong_type (the MAC is checked with the token's own purpose key)
  assert.deepEqual(verifyToken(ring, signToken(ring, svc('api')), 'rt', NOW), { ok: false, reason: 'wrong_type' });
  assert.deepEqual(missingPurposes(docworker, ['rt', 'svc:api']), ['rt']);
});

test('rotation works per purpose and through the master; explicit purpose keys win over derived ones', () => {
  const oldM = generateTokenKey('old');
  const newM = generateTokenKey('new');
  const before = parseTokenKeys(oldM);
  const rotated = parseTokenKeys(`${newM},${oldM}`);
  const t0 = signToken(before, rt());
  assert.ok(verifyToken(rotated, t0, 'rt', NOW).ok, 'old kid still verifies after the master rotation');
  assert.equal(verifyToken(rotated, signToken(rotated, rt()), 'rt', NOW).ok && JSON.parse(Buffer.from(signToken(rotated, rt()).split('.')[0], 'base64url').toString()).kid, 'new');
  // one purpose rotated alone: svc:api gets its own new key, rt still derives from the master
  const own = generateTokenKey('svc2');
  const mixed = parseTokenKeys(tokenKeysFromEnv({ LINORA_TOKEN_KEYS: oldM, LINORA_TOKEN_KEYS_SVC_API: `${own},${deriveTokenKeys(oldM)['svc:api']}` }));
  assert.ok(verifyToken(mixed, t0, 'rt', NOW).ok);
  const s1 = signToken(mixed, svc('api'));
  assert.equal(JSON.parse(Buffer.from(s1.split('.')[0], 'base64url').toString()).kid, 'svc2');
  assert.ok(verifyToken(mixed, signToken(before, svc('api')), 'svc', NOW).ok, 'previous svc:api key still verifies');
  assert.equal(tokenKeysFromEnv({}), '');
  assert.throws(() => parseTokenKeys('bogus=k:x'), /unknown token key segment|kid|entry/);
});

test('tiers refuse to start without the purpose keys they need', () => {
  const d = deriveTokenKeys(generateTokenKey('m'));
  const base = { NODE_ENV: 'test', DATABASE_URL: 'postgres://x@db/linora' };
  assert.throws(() => loadServerConfig({ ...base, [TOKEN_PURPOSE_ENV['svc:api']]: d['svc:api'] }, { tokenPurposes: ['rt', 'svc:api'] }), /token keys missing for rt/);
  const ok = loadServerConfig({ ...base, LINORA_TOKEN_KEYS_RT: d.rt, LINORA_TOKEN_KEYS_SVC_API: d['svc:api'] }, { tokenPurposes: ['rt', 'svc:api'] });
  assert.deepEqual(Object.keys(ok.tokenKeys!.purposes).sort(), ['rt', 'svc:api']);
  assert.throws(() => loadServerConfig(base), /LINORA_TOKEN_KEYS \(or the per-purpose/);
});
