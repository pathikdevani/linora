// Environment configuration for server tiers. Secrets come only from the environment (ADR 0023): a tier
// refuses to start when one is missing, and reports every problem at once.
// Dev: `node --env-file-if-exists=.env ...` (root npm scripts do this); see .env.example.

import { LOG_LEVELS, type LogLevel } from './log.ts';
import type { BlobConfig } from './blob/index.ts';
import { missingPurposes, parseTokenKeys, tokenKeysFromEnv, TOKEN_PURPOSE_ENV, type TokenKeyring, type TokenPurpose } from './token.ts';

export type Env = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** Typed env access that collects problems; call `done()` to throw them all as one ConfigError. */
export interface EnvReader {
  str(name: string, fallback: string): string;
  required(name: string): string;
  int(name: string, fallback: number, range?: { min?: number; max?: number }): number;
  bool(name: string, fallback: boolean): boolean;
  oneOf<T extends string>(name: string, values: readonly T[], fallback: T): T;
  /** Records a problem found by caller-side validation. */
  problem(msg: string): void;
  done(): void;
}

export function envReader(env: Env = process.env): EnvReader {
  const problems: string[] = [];
  const get = (name: string) => {
    const v = env[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  };
  return {
    str: (name, fallback) => get(name) ?? fallback,
    required(name) {
      const v = get(name);
      if (v === undefined) problems.push(`${name} is required`);
      return v ?? '';
    },
    int(name, fallback, range = {}) {
      const raw = get(name);
      if (raw === undefined) return fallback;
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || (range.min !== undefined && n < range.min) || (range.max !== undefined && n > range.max)) {
        problems.push(`${name} must be an integer${range.min !== undefined ? ` >= ${range.min}` : ''}${range.max !== undefined ? ` <= ${range.max}` : ''} (got "${raw}")`);
        return fallback;
      }
      return n;
    },
    bool(name, fallback) {
      const raw = get(name)?.toLowerCase();
      if (raw === undefined) return fallback;
      if (raw === 'true' || raw === '1') return true;
      if (raw === 'false' || raw === '0') return false;
      problems.push(`${name} must be true/false/1/0 (got "${raw}")`);
      return fallback;
    },
    oneOf(name, values, fallback) {
      const raw = get(name);
      if (raw === undefined) return fallback;
      if ((values as readonly string[]).includes(raw)) return raw as (typeof values)[number];
      problems.push(`${name} must be one of ${values.join(', ')} (got "${raw}")`);
      return fallback;
    },
    problem: (msg) => void problems.push(msg),
    done() {
      if (problems.length) throw new ConfigError(problems);
    },
  };
}

export type NodeEnv = 'development' | 'test' | 'production';

/** Settings every server tier shares. Tier-specific settings are read by the tier with `envReader`. */
export interface ServerConfig {
  nodeEnv: NodeEnv;
  logLevel: LogLevel;
  /** DATABASE_URL, e.g. postgres://linora:linora@localhost:5432/linora in dev (docker-compose.yml). */
  databaseUrl: string;
  /**
   * Token keys per purpose (SR-07): LINORA_TOKEN_KEYS master keys (every purpose derived) and/or LINORA_TOKEN_KEYS_RT,
   * _CG, _SVC_API, _SVC_DOCWORKER derived keyrings. "kid:base64,...": the first listed key signs, all verify.
   */
  tokenKeys: TokenKeyring | null;
  /** LINORA_BLOB_DIR: local blob store directory (LINORA_BLOB_STORE=local, the default). */
  blobDir: string;
  /** Where snapshot blobs live (ADR 0308): LINORA_BLOB_STORE=local (LINORA_BLOB_DIR) or s3 (LINORA_S3_*). */
  blob: BlobConfig;
}

export interface LoadOptions {
  /** Require token keys (realtime, API, doc workers). Default true. */
  tokenKeys?: boolean;
  /**
   * Purposes this tier signs or verifies (SR-07): startup fails when one is missing. Default: any key is enough.
   * API: rt + svc:api. Realtime: rt + cg + svc:docworker. Doc worker: svc:api + svc:docworker.
   */
  tokenPurposes?: readonly TokenPurpose[];
}

export function loadServerConfig(env: Env = process.env, opts: LoadOptions = {}): ServerConfig {
  const r = envReader(env);
  // SR-17: an unset NODE_ENV means production (Secure cookies, HSTS, no default origins, info logs). Dev and tests
  // opt out explicitly (.env.example sets NODE_ENV=development).
  const nodeEnv = r.oneOf<NodeEnv>('NODE_ENV', ['development', 'test', 'production'], 'production');
  const logLevel = r.oneOf<LogLevel>('LINORA_LOG_LEVEL', LOG_LEVELS, nodeEnv === 'production' ? 'info' : 'debug');
  const databaseUrl = r.required('DATABASE_URL');
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) r.problem('DATABASE_URL must start with postgres:// or postgresql://');
  let tokenKeys: TokenKeyring | null = null;
  if (opts.tokenKeys !== false) {
    const raw = tokenKeysFromEnv(env);
    if (!raw) r.problem(`LINORA_TOKEN_KEYS (or the per-purpose ${Object.values(TOKEN_PURPOSE_ENV).join(', ')}) is required`);
    else {
      try {
        tokenKeys = parseTokenKeys(raw);
        const missing = missingPurposes(tokenKeys, opts.tokenPurposes ?? []);
        if (missing.length) r.problem(`token keys missing for ${missing.join(', ')}: set ${missing.map((m) => TOKEN_PURPOSE_ENV[m]).join(', ')} (or LINORA_TOKEN_KEYS)`);
      } catch (err) {
        r.problem(`LINORA_TOKEN_KEYS: ${(err as Error).message}`);
      }
    }
  }
  const blobDir = r.str('LINORA_BLOB_DIR', '.data/blobs');
  const blob = loadBlobConfig(r, blobDir);
  if (nodeEnv === 'production' && !r.bool('LINORA_ALLOW_DEV_SECRETS', false)) for (const p of devSecretProblems(env)) r.problem(p);
  r.done();
  return { nodeEnv, logLevel, databaseUrl, tokenKeys, blobDir, blob };
}

/**
 * Development credentials published in this repo (.env.example, docker-compose.yml, CI). Anyone can read them,
 * so a production tier refuses to start with one (ADR 0906). packages/server-common/test/common.test.ts keeps these in
 * step with .env.example, docker-compose.yml and CI.
 */
export const DEV_DB_PASSWORDS: readonly string[] = ['linora'];
export const DEV_S3_SECRETS: readonly string[] = ['linoradevsecret'];

/**
 * Problems for every published development secret found in `env`: the DATABASE_URL password and the S3 secret.
 * loadServerConfig reports them when NODE_ENV is production (or unset), unless LINORA_ALLOW_DEV_SECRETS=1, which is
 * for tests and benchmarks that run production mode against the dev database, never for a deployment.
 */
export function devSecretProblems(env: Env): string[] {
  const problems: string[] = [];
  const fix = 'generate one (npm run prod:env, or see docs/ops/deploy.md#secrets)';
  const db = env.DATABASE_URL?.trim();
  if (db) {
    let password = '';
    try {
      password = decodeURIComponent(new URL(db).password);
    } catch {
      // malformed URLs are reported by the DATABASE_URL check; nothing to compare
    }
    if (password && DEV_DB_PASSWORDS.includes(password)) problems.push(`DATABASE_URL uses the published development password; ${fix}`);
  }
  const s3 = env.LINORA_S3_SECRET_ACCESS_KEY?.trim();
  if (s3 && DEV_S3_SECRETS.includes(s3)) problems.push(`LINORA_S3_SECRET_ACCESS_KEY is the published development secret; ${fix}`);
  return problems;
}

/** LINORA_BLOB_STORE=local|s3 and the LINORA_S3_* settings (ADR 0308). Credentials are secrets: env only. */
function loadBlobConfig(r: EnvReader, dir: string): BlobConfig {
  const kind = r.oneOf<'local' | 's3'>('LINORA_BLOB_STORE', ['local', 's3'], 'local');
  if (kind === 'local') return { kind, dir };
  const region = r.str('LINORA_S3_REGION', 'us-east-1');
  const endpointRaw = r.str('LINORA_S3_ENDPOINT', '');
  const endpoint = endpointRaw || `https://s3.${region}.amazonaws.com`;
  if (!/^https?:\/\/[^/\s]+/.test(endpoint)) r.problem(`LINORA_S3_ENDPOINT must be an http(s) URL (got "${endpoint}")`);
  const bucket = r.required('LINORA_S3_BUCKET');
  const accessKeyId = r.required('LINORA_S3_ACCESS_KEY_ID');
  const secretAccessKey = r.required('LINORA_S3_SECRET_ACCESS_KEY');
  const sessionToken = r.str('LINORA_S3_SESSION_TOKEN', '') || undefined;
  // MinIO/Versity and most self-hosted stores need path-style; AWS defaults to virtual-hosted
  const forcePathStyle = r.bool('LINORA_S3_FORCE_PATH_STYLE', endpointRaw !== '');
  const prefix = r.str('LINORA_S3_PREFIX', '');
  const partSize = r.int('LINORA_S3_PART_SIZE', 8 * 1024 * 1024, { min: 5 * 1024 * 1024, max: 512 * 1024 * 1024 });
  const multipartThreshold = r.int('LINORA_S3_MULTIPART_THRESHOLD', 16 * 1024 * 1024, { min: 5 * 1024 * 1024 });
  return { kind, s3: { endpoint, region, bucket, credentials: { accessKeyId, secretAccessKey, sessionToken }, forcePathStyle, prefix, partSize, multipartThreshold } };
}
