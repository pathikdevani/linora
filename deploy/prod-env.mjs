#!/usr/bin/env node
// deploy/prod-env.mjs [--force] [--project <name>]: writes .env.prod (gitignored) for docker-compose.prod.yml with
// fresh random secrets: a token master key, the per-purpose keyrings each tier gets instead of the master (SR-07,
// derived by packages/server-common/src/token-keys.ts), per-tier Postgres passwords and the S3 secret.
// `npm run prod:env`. Local prod-like use only: a real deployment keeps these in its secret store
// (docs/ops/deploy.md#secrets).
// --force replaces an existing .env.prod (backed up first), but only while the compose project has no volumes:
// new passwords would lock the stack out of its own database, and the only way back would be deleting its data
// (ADR 0906).
// The project is --project, else LINORA_PROD_PROJECT (shell, then the existing .env.prod), else linora-prod. The
// new file records it as LINORA_PROD_PROJECT, which prod-up, prod:ps/logs/down and the compose file all read.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';

/** Compose project of the prod-like stack when neither --project nor LINORA_PROD_PROJECT names one. */
export const DEFAULT_PROD_PROJECT = 'linora-prod';

/**
 * The compose project: `flag` (--project), else `setting('LINORA_PROD_PROJECT')`, else the default. Throws on a
 * name Compose would reject (lowercase letters, digits, '-' and '_', starting with a letter or digit).
 */
export function prodProject(flag, setting) {
  const name = flag || setting('LINORA_PROD_PROJECT') || DEFAULT_PROD_PROJECT;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error(`invalid compose project name ${JSON.stringify(name)}`);
  return name;
}

/**
 * Why `--force` must not replace the secrets of `project`, or null when it may. `listVolumes(project)` returns the
 * project's volume names, or null when Docker can't be asked (then nobody can tell, so refuse).
 */
export function forceBlocker(project, listVolumes) {
  const vols = listVolumes(project);
  if (vols === null) {
    return `cannot ask Docker whether project ${project} has volumes. If it has none (or Docker is not installed), delete .env.prod by hand and run npm run prod:env again.`;
  }
  if (vols.length === 0) return null;
  return [
    `project ${project} has volumes (${vols.join(', ')}). Its database and S3 store keep the passwords in the current .env.prod, so`,
    'new secrets would lock every tier out of its data. Keep .env.prod. To start over and DELETE ALL DATA on purpose:',
    `docker compose -p ${project} -f docker-compose.prod.yml --env-file .env.prod down -v, then npm run prod:env -- --force.`,
  ].join('\n');
}

/** Volume names of a compose project, or null when Docker is unavailable. */
export function dockerVolumes(project) {
  const r = spawnSync('docker', ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

/** The file's text, or null when it does not exist (one read, no separate existence check). */
export function readIfExists(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Writes `text` to `path` with mode 0600, with no window between a check and the write. A new file is created
 * exclusively (flag 'wx': EEXIST if one appeared meanwhile, never overwritten). With `replace`, the text goes to a
 * fresh exclusive temp file beside it and is renamed over `path` (atomic on one filesystem): readers see the old or
 * the new file, never a partial one, and the new file never inherits the old one's mode.
 */
export function writeSecretFile(path, text, replace = false) {
  if (!replace) {
    writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
    return;
  }
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

if (import.meta.main) main();

function main() {
  const { values: args } = parseArgs({ options: { force: { type: 'boolean', default: false }, project: { type: 'string' } } });
  const root = resolve(import.meta.dirname, '..');
  const out = join(root, '.env.prod');
  const existing = readIfExists(out);
  const fileEnv = existing === null ? {} : parseEnv(existing);
  let project;
  try {
    project = prodProject(args.project, (name) => process.env[name] ?? fileEnv[name]);
  } catch (err) {
    process.stderr.write(`prod-env: ${err.message}\n`);
    process.exit(1);
  }
  if (existing !== null) {
    if (!args.force) {
      process.stderr.write('.env.prod exists; keep it (the stack\'s data depends on it). --force replaces it only while the project has no volumes.\n');
      process.exit(1);
    }
    const why = forceBlocker(project, dockerVolumes);
    if (why) {
      process.stderr.write(`prod-env: refusing --force: ${why}\n`);
      process.exit(1);
    }
    const backup = `${out}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    writeSecretFile(backup, existing);
    process.stdout.write(`backed up the old .env.prod to ${backup}\n`);
  }

  const secret = (n = 24) => randomBytes(n).toString('base64url');
  const master = `prod1:${randomBytes(32).toString('base64')}`;
  const derive = spawnSync(process.execPath, [join(root, 'packages/server-common/src/token-keys.ts'), 'derive'], {
    env: { ...process.env, LINORA_TOKEN_KEYS: master },
    encoding: 'utf8',
  });
  if (derive.status !== 0) {
    process.stderr.write(`token key derivation failed:\n${derive.stderr}`);
    process.exit(1);
  }

  const lines = [
    '# Generated by deploy/prod-env.mjs for docker-compose.prod.yml. Local prod-like stack only; never commit.',
    '# Compose project: its volumes hold the data that the secrets below unlock. Keep it unchanged.',
    `LINORA_PROD_PROJECT=${project}`,
    '# Token master key: only for re-deriving the keyrings below. No container receives it.',
    `LINORA_TOKEN_MASTER=${master}`,
    '# Per-purpose keyrings (SR-07): each tier gets only the ones it needs.',
    ...derive.stdout.trim().split('\n'),
    '# Postgres: owner (migrations, roles) and one login per tier (deploy/postgres/roles.sql).',
    `LINORA_PROD_DB_PASSWORD=${secret()}`,
    `LINORA_PROD_DB_API_PASSWORD=${secret()}`,
    `LINORA_PROD_DB_REALTIME_PASSWORD=${secret()}`,
    `LINORA_PROD_DB_DOCWORKER_PASSWORD=${secret()}`,
    `LINORA_PROD_DB_COMPACTOR_PASSWORD=${secret()}`,
    '# S3-compatible store root secret (access key id: linora).',
    `LINORA_PROD_S3_SECRET=${secret()}`,
    '# Published edge port (127.0.0.1 only, unless LINORA_PROD_LAN_HOSTS is set).',
    'LINORA_PROD_PORT=8080',
    '# LAN mode (ADR 0905), off when empty: comma-separated IPv4 addresses / names other devices on this network use',
    '# to reach this machine, e.g. 192.168.1.20,my-mac.local (`scutil --get LocalHostName` + .local survives IP changes).',
    '# The edge then listens on 0.0.0.0 over plain HTTP: anyone on the network can read passwords and session cookies.',
    '# Run `npm run prod:up` after changing it.',
    'LINORA_PROD_LAN_HOSTS=',
  ];
  try {
    writeSecretFile(out, `${lines.join('\n')}\n`, existing !== null);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    process.stderr.write('prod-env: .env.prod appeared while this run was generating secrets; kept it, wrote nothing.\n');
    process.exit(1);
  }
  process.stdout.write(`wrote ${out}\n`);
}
