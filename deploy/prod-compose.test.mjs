// Least privilege in the prod-like stack (SR-07, SR-18, ADR 0906): each tier gets only the token keyrings, DB login,
// blob access and metrics exposure it needs, and `prod:env --force` never replaces the secrets of a stack with data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, fchmodSync, fstatSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PROD_PROJECT, forceBlocker, prodProject, readIfExists, writeSecretFile } from './prod-env.mjs';

const yml = readFileSync(join(import.meta.dirname, '..', 'docker-compose.prod.yml'), 'utf8');

/** `x-blobs: &blobs` style anchors: name -> env entries. */
function anchors(src) {
  const out = {};
  for (const m of src.matchAll(/^x-[a-z-]+: &([a-z-]+)\n((?: {2}.*\n)+)/gm)) {
    out[m[1]] = Object.fromEntries([...m[2].matchAll(/^ {2}([A-Z][A-Z0-9_]*): (.*)$/gm)].map((e) => [e[1], e[2]]));
  }
  return out;
}

/** Services with their environment (anchors merged), volumes and networks. */
function services(src) {
  const shared = anchors(src);
  const body = src.slice(src.indexOf('\nservices:\n') + 1, src.search(/\n(?:networks|volumes|secrets):\n/));
  const out = {};
  for (const block of body.split(/\n(?= {2}[a-z][a-z0-9-]*:\s*\n)/).slice(1)) {
    const name = /^ {2}([a-z0-9-]+):/.exec(block)[1];
    const env = {};
    const envBlock = /\n {4}environment:\n((?: {6}.*\n?)+)/.exec(block)?.[1] ?? '';
    for (const ref of envBlock.matchAll(/^ {6}<<: \*([a-z-]+)$/gm)) Object.assign(env, shared[ref[1]]);
    for (const e of envBlock.matchAll(/^ {6}([A-Z][A-Z0-9_]*): (.*)$/gm)) env[e[1]] = e[2];
    const volumes = [...(/\n {4}volumes:\n((?: {6}- .*\n?)+)/.exec(block)?.[1] ?? '').matchAll(/^ {6}- (\S+)$/gm)].map((v) => v[1]);
    const networks = (/\n {4}networks: \[([^\]]*)\]/.exec(block)?.[1] ?? '').split(',').map((n) => n.trim()).filter(Boolean);
    out[name] = { env, volumes, networks };
  }
  return out;
}

const svc = services(yml);
const TIERS = ['api', 'realtime', 'docworker', 'compactor', 'compactor-large', 'mcp'];
const keyrings = (env) => Object.keys(env).filter((k) => k.startsWith('LINORA_TOKEN_KEYS')).sort();

test('the parser sees every tier', () => {
  for (const t of [...TIERS, 'db', 'migrate', 'web', 'edge']) assert.ok(svc[t], `service ${t}`);
  assert.equal(svc.api.env.LINORA_BLOB_STORE, 'local', 'x-blobs anchor merged');
});

test('SR-07: each tier holds only its own token keyrings, never the master', () => {
  const want = {
    api: ['LINORA_TOKEN_KEYS_RT', 'LINORA_TOKEN_KEYS_SVC_API'],
    realtime: ['LINORA_TOKEN_KEYS_CG', 'LINORA_TOKEN_KEYS_RT', 'LINORA_TOKEN_KEYS_SVC_DOCWORKER'],
    docworker: ['LINORA_TOKEN_KEYS_SVC_API', 'LINORA_TOKEN_KEYS_SVC_DOCWORKER'],
    compactor: [],
    'compactor-large': [],
    mcp: [],
  };
  for (const [name, s] of Object.entries(svc)) {
    assert.ok(!('LINORA_TOKEN_KEYS' in s.env), `${name} must not get the master keyring LINORA_TOKEN_KEYS`);
    if (name in want) assert.deepEqual(keyrings(s.env), want[name], name);
    else assert.deepEqual(keyrings(s.env), [], `${name} needs no token keys`);
  }
  assert.doesNotMatch(yml, /LINORA_TOKEN_MASTER/, 'no container receives the master key');
});

test('SR-07: each tier connects with its own DB login; only the migrator and the roles job use the owner', () => {
  for (const t of ['api', 'realtime', 'docworker', 'compactor', 'compactor-large']) {
    const login = t.startsWith('compactor') ? 'compactor' : t;
    assert.match(svc[t].env.DATABASE_URL, new RegExp(`^postgres://linora_${login}_login:`), t);
  }
  for (const [name, s] of Object.entries(svc)) {
    if (/^postgres:\/\/linora:/.test(s.env.DATABASE_URL ?? '')) assert.equal(name, 'migrate', `${name} uses the owner login`);
  }
});

test('ADR 0906: only the compactors can write blobs, and no tier holds an S3 secret while the store is local', () => {
  for (const [name, s] of Object.entries(svc)) {
    for (const v of s.volumes.filter((x) => x.startsWith('blobs:'))) {
      if (name.startsWith('compactor')) assert.equal(v, 'blobs:/data/blobs', `${name} writes snapshots`);
      else assert.match(v, /:ro$/, `${name} mounts blobs read-only`);
    }
    if (s.env.LINORA_BLOB_STORE === 'local') assert.ok(!('LINORA_S3_SECRET_ACCESS_KEY' in s.env), `${name} gets no S3 secret`);
  }
});

test('SR-18: a tier on the client-facing edge network keeps its metrics on loopback', () => {
  for (const [name, s] of Object.entries(svc)) {
    if (!s.networks.includes('edge')) continue;
    for (const [k, v] of Object.entries(s.env)) {
      if (k.endsWith('_METRICS_HOST')) assert.match(v, /^"?127\.0\.0\.1"?$/, `${name}: ${k}`);
    }
  }
  assert.ok(svc.docworker.networks.every((n) => n === 'internal'), 'doc workers stay internal');
});

test('prod:env --force is refused while the project has volumes, or when Docker cannot tell (ADR 0906)', () => {
  assert.equal(forceBlocker('p', () => []), null);
  assert.match(forceBlocker('p', () => ['p_pgdata', 'p_blobs']), /project p has volumes \(p_pgdata, p_blobs\)[\s\S]*DELETE ALL DATA/);
  assert.match(forceBlocker('p', () => null), /cannot ask Docker/);
});

/** Runs `fn` on an open descriptor of `path` (mode checks through the descriptor, not a second lookup by path). */
function withFd(path, fn) {
  const fd = openSync(path, 'r');
  try {
    return fn(fd);
  } finally {
    closeSync(fd);
  }
}
const modeOf = (path) => withFd(path, (fd) => fstatSync(fd).mode & 0o777);

test('prod:env writes secrets without a check-then-write race: exclusive create, atomic replace, always 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'linora-prod-env-'));
  try {
    const f = join(dir, '.env.prod');
    assert.equal(readIfExists(f), null);
    writeSecretFile(f, 'A=1\n');
    assert.equal(readIfExists(f), 'A=1\n');
    assert.equal(modeOf(f), 0o600);
    // a file that appeared after the read is never overwritten by a create
    assert.throws(() => writeSecretFile(f, 'B=2\n'), { code: 'EEXIST' });
    assert.equal(readFileSync(f, 'utf8'), 'A=1\n');
    // --force: replaced through a temp file and a rename; the new file is 0600 whatever the old mode was
    withFd(f, (fd) => fchmodSync(fd, 0o644));
    writeSecretFile(f, 'C=3\n', true);
    assert.equal(readFileSync(f, 'utf8'), 'C=3\n');
    assert.equal(modeOf(f), 0o600);
    assert.deepEqual(readdirSync(dir), ['.env.prod'], 'no temp file left behind');
    chmodSync(dir, 0o500);
    if (process.getuid?.() !== 0) assert.throws(() => writeSecretFile(f, 'D=4\n', true), { code: 'EACCES' });
    chmodSync(dir, 0o700);
    assert.equal(readFileSync(f, 'utf8'), 'C=3\n', 'a failed replace keeps the old file');
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the compose project comes from --project, then LINORA_PROD_PROJECT, then the default', () => {
  const env = (vars) => (name) => vars[name];
  assert.equal(DEFAULT_PROD_PROJECT, 'linora-prod');
  assert.equal(prodProject(undefined, env({})), 'linora-prod');
  assert.equal(prodProject(undefined, env({ LINORA_PROD_PROJECT: 'my-stack' })), 'my-stack');
  assert.equal(prodProject('scratch_1', env({ LINORA_PROD_PROJECT: 'my-stack' })), 'scratch_1');
  assert.throws(() => prodProject('Bad Name', env({})), /invalid compose project name/);
  assert.throws(() => prodProject(undefined, env({ LINORA_PROD_PROJECT: '-x' })), /invalid compose project name/);
  // prod:ps, prod:logs and prod:down pass no -p: the file's name must follow the same setting and default.
  assert.match(yml, /^name: \$\{LINORA_PROD_PROJECT:-linora-prod\}$/m);
});

test('shell variables in commands are escaped ($$NAME), so Compose never interpolates them from the env file', () => {
  const unescaped = [...yml.matchAll(/(?<!\$)\$[A-Za-z_][A-Za-z0-9_]*/g)].map((m) => m[0]);
  assert.deepEqual(unescaped, [], 'write $$NAME for a variable the container shell reads; ${NAME} for one Compose fills in');
  assert.match(yml, /--user \\"linora:\$\$S3_SECRET\\"/, 's3-init signs with the secret from its own environment');
});
