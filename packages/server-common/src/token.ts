// HMAC-SHA256 stateless tokens per shared/src/auth-token.ts (ADR 0011):
//   base64url(JSON claims) + "." + base64url(HMAC-SHA256(key[purpose][kid], first part))
//
// One key per PURPOSE (SR-07, ADR 0310): user realtime tokens ("rt"), client grants ("cg"), and service tokens
// per calling tier ("svc:api", "svc:docworker"). A tier holds only the purposes it needs, so a compromised doc
// worker cannot mint a user's realtime token. Two ways to configure them (both "kid:base64,..." lists, where the
// FIRST listed key signs and every listed key verifies, so rotation = prepend a new key, deploy, drop the old one
// after the longest TTL):
//   - LINORA_TOKEN_KEYS: master keys (dev, single-secret setups). Every purpose key is HKDF-SHA256(master,
//     salt "linora-token-v1", info purpose) with the master's kid.
//   - LINORA_TOKEN_KEYS_RT / _CG / _SVC_API / _SVC_DOCWORKER: already-derived purpose keys (least privilege; print
//     them with `node packages/server-common/src/token-keys.ts derive`). They win over the master.
// `tokenKeysFromEnv` folds both into one string ("master=...;rt=...") that `parseTokenKeys` reads, so a tier
// can hand its keys to worker threads as a single string. Verify cost is ~1-2 us (one HMAC + one JSON.parse).

import { createHmac, createSecretKey, hkdfSync, randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto';
import type { ClientGrantClaims, RealtimeTokenClaims, ServiceTokenClaims } from '@linorahq/shared';

export interface TokenKey {
  kid: string;
  key: KeyObject;
}

/** Keys of one purpose. */
export interface PurposeRing {
  /** Signs (first listed key). */
  signer: TokenKey;
  byKid: ReadonlyMap<string, TokenKey>;
}

export type TokenPurpose = 'rt' | 'cg' | 'svc:api' | 'svc:docworker';
export const TOKEN_PURPOSES: readonly TokenPurpose[] = ['rt', 'cg', 'svc:api', 'svc:docworker'];
/** Env var of each purpose's derived keyring. */
export const TOKEN_PURPOSE_ENV: Readonly<Record<TokenPurpose, string>> = {
  rt: 'LINORA_TOKEN_KEYS_RT',
  cg: 'LINORA_TOKEN_KEYS_CG',
  'svc:api': 'LINORA_TOKEN_KEYS_SVC_API',
  'svc:docworker': 'LINORA_TOKEN_KEYS_SVC_DOCWORKER',
};

export interface TokenKeyring {
  /** Purposes this process holds keys for; a missing purpose can neither sign nor verify. */
  purposes: Readonly<Partial<Record<TokenPurpose, PurposeRing>>>;
}

/** Minimum secret length: 32 bytes (HMAC-SHA256 block security). */
export const MIN_TOKEN_KEY_BYTES = 32;
/** Longest token accepted before any parsing (realtime tokens are ~400 chars). */
export const MAX_TOKEN_CHARS = 4096;
const KID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAC_CHARS = 43; // base64url of 32 bytes, unpadded
const HKDF_SALT = 'linora-token-v1';
const SEGMENT_RE = /^(master|rt|cg|svc:api|svc:docworker)=(.*)$/s;

function parseEntries(raw: string, what: string): { kid: string; secret: Buffer }[] {
  const out: { kid: string; secret: Buffer }[] = [];
  const seen = new Set<string>();
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = entry.indexOf(':');
    if (i < 0) throw new Error(`${what}: each entry must be "kid:base64secret"`);
    const kid = entry.slice(0, i);
    if (!KID_RE.test(kid)) throw new Error(`${what}: kid "${kid}" must match ${KID_RE}`);
    if (seen.has(kid)) throw new Error(`${what}: duplicate kid "${kid}"`);
    seen.add(kid);
    const secret = Buffer.from(entry.slice(i + 1), 'base64');
    if (secret.length < MIN_TOKEN_KEY_BYTES) throw new Error(`${what}: key "${kid}" must decode to >= ${MIN_TOKEN_KEY_BYTES} bytes`);
    out.push({ kid, secret });
  }
  if (!out.length) throw new Error(`${what}: no keys`);
  return out;
}

/** The purpose subkey of a master secret. */
export function derivePurposeKey(master: Uint8Array, purpose: TokenPurpose): Buffer {
  return Buffer.from(hkdfSync('sha256', master, HKDF_SALT, purpose, 32));
}

function ringOf(entries: readonly { kid: string; secret: Uint8Array }[]): PurposeRing {
  const keys = entries.map((e) => ({ kid: e.kid, key: createSecretKey(e.secret) }));
  return { signer: keys[0], byKid: new Map(keys.map((k) => [k.kid, k])) };
}

/**
 * Parses a keyring: either master keys ("kid:base64,...", the LINORA_TOKEN_KEYS format; every purpose is derived)
 * or the tagged form of `tokenKeysFromEnv` ("master=kid:b64,...;rt=kid:b64;svc:api=..."), where explicitly
 * given purposes win over derived ones.
 */
export function parseTokenKeys(raw: string): TokenKeyring {
  const segments = raw.split(';').map((s) => s.trim()).filter(Boolean);
  const tagged = segments.length > 1 || (segments.length === 1 && SEGMENT_RE.test(segments[0]));
  const purposes: Partial<Record<TokenPurpose, PurposeRing>> = {};
  let master: { kid: string; secret: Buffer }[] | null = null;
  if (!tagged) master = parseEntries(raw, 'LINORA_TOKEN_KEYS');
  else {
    for (const seg of segments) {
      const m = SEGMENT_RE.exec(seg);
      if (!m) throw new Error(`unknown token key segment "${seg.slice(0, 24)}"`);
      const name = m[1] as TokenPurpose | 'master';
      if (name === 'master') master = parseEntries(m[2], 'LINORA_TOKEN_KEYS');
      else purposes[name] = ringOf(parseEntries(m[2], TOKEN_PURPOSE_ENV[name]));
    }
  }
  if (master) {
    for (const p of TOKEN_PURPOSES) purposes[p] ??= ringOf(master.map((e) => ({ kid: e.kid, secret: derivePurposeKey(e.secret, p) })));
  }
  if (!Object.keys(purposes).length) throw new Error('no keys');
  return { purposes };
}

/** One string with every token key the environment configures ('' when none): input for parseTokenKeys. */
export function tokenKeysFromEnv(env: Readonly<Record<string, string | undefined>>): string {
  const parts: string[] = [];
  const master = env.LINORA_TOKEN_KEYS?.trim();
  if (master) parts.push(`master=${master}`);
  for (const p of TOKEN_PURPOSES) {
    const v = env[TOKEN_PURPOSE_ENV[p]]?.trim();
    if (v) parts.push(`${p}=${v}`);
  }
  return parts.join(';');
}

/** Derived purpose keyrings of master keys, as env values ("kid:base64,..." per purpose). */
export function deriveTokenKeys(masterRaw: string): Record<TokenPurpose, string> {
  const master = parseEntries(masterRaw, 'LINORA_TOKEN_KEYS');
  const out = {} as Record<TokenPurpose, string>;
  for (const p of TOKEN_PURPOSES) out[p] = master.map((e) => `${e.kid}:${derivePurposeKey(e.secret, p).toString('base64')}`).join(',');
  return out;
}

/** Purposes of `need` the keyring lacks. */
export function missingPurposes(ring: TokenKeyring, need: readonly TokenPurpose[]): TokenPurpose[] {
  return need.filter((p) => !ring.purposes[p]);
}

/** A fresh `kid:base64` entry for LINORA_TOKEN_KEYS (dev setup, tests, rotation). */
export function generateTokenKey(kid = `k${Date.now().toString(36)}`): string {
  return `${kid}:${randomBytes(32).toString('base64')}`;
}

export type TokenClaims = RealtimeTokenClaims | ClientGrantClaims | ServiceTokenClaims;
type ClaimsOf<T extends TokenClaims['typ']> = Extract<TokenClaims, { typ: T }>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Purpose of a claims object (null for an unknown type or service). */
function purposeOf(typ: unknown, svc: unknown): TokenPurpose | null {
  if (typ === 'rt' || typ === 'cg') return typ;
  if (typ === 'svc' && (svc === 'api' || svc === 'docworker')) return `svc:${svc}`;
  return null;
}

/** Signs claims with the signing key of their purpose; `kid` is set from that key. Throws when this process holds no such key. */
export function signToken(ring: TokenKeyring, claims: DistributiveOmit<TokenClaims, 'kid'>): string {
  const purpose = purposeOf(claims.typ, (claims as { svc?: unknown }).svc);
  const pr = purpose ? ring.purposes[purpose] : undefined;
  if (!pr) throw new Error(`no token key for purpose ${purpose ?? claims.typ} in this process (SR-07: configure ${purpose ? TOKEN_PURPOSE_ENV[purpose] : 'a known purpose'})`);
  const body = Buffer.from(JSON.stringify({ ...claims, kid: pr.signer.kid }), 'utf8').toString('base64url');
  return `${body}.${createHmac('sha256', pr.signer.key).update(body).digest('base64url')}`;
}

export type VerifyFailure = 'malformed' | 'unknown_kid' | 'bad_signature' | 'wrong_type' | 'expired';
export type VerifyResult<T> = { ok: true; claims: T } | { ok: false; reason: VerifyFailure };

/**
 * Verifies signature, version, type and expiry. Claims are trusted only after the MAC matches (the JSON
 * body is parsed first only to find `kid`, bounded by MAX_TOKEN_CHARS). Never throws.
 */
export function verifyToken<T extends TokenClaims['typ']>(
  ring: TokenKeyring,
  token: string,
  typ: T,
  nowS: number = Math.floor(Date.now() / 1000),
): VerifyResult<ClaimsOf<T>> {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS) return { ok: false, reason: 'malformed' };
  const dot = token.indexOf('.');
  if (dot <= 0 || token.length - dot - 1 !== MAC_CHARS) return { ok: false, reason: 'malformed' };
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  if (!B64URL_RE.test(body) || !B64URL_RE.test(mac)) return { ok: false, reason: 'malformed' };
  let claims: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, reason: 'malformed' };
    claims = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  // The key is chosen by the token's own (still unverified) purpose: a token of another purpose then fails as
  // wrong_type after the MAC, and a purpose this process holds no key for fails as unknown_kid.
  const purpose = purposeOf(claims.typ, claims.svc);
  const pr = purpose ? ring.purposes[purpose] : undefined;
  const key = pr && typeof claims.kid === 'string' ? pr.byKid.get(claims.kid) : undefined;
  if (!key) return { ok: false, reason: 'unknown_kid' };
  const expected = createHmac('sha256', key.key).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' };
  if (claims.v !== 1 || claims.typ !== typ) return { ok: false, reason: 'wrong_type' };
  if (typeof claims.exp !== 'number' || !(claims.exp > nowS)) return { ok: false, reason: 'expired' };
  return { ok: true, claims: claims as unknown as ClaimsOf<T> };
}
