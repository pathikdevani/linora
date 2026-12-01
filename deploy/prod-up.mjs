#!/usr/bin/env node
// deploy/prod-up.mjs: builds and (re)starts docker-compose.prod.yml from a COMMITTED revision, never from the
// working tree, which may hold other people's unfinished work. `npm run prod:up [-- options]`.
//
//   --ref <git-ref>      revision to deploy (default HEAD)
//   --project <name>     compose project (default: LINORA_PROD_PROJECT from the shell or the env file, else
//                        linora-prod)
//   --env-file <path>    secrets for compose interpolation (default .env.prod from `npm run prod:env`)
//   --keep               keep the exported tree (printed) instead of deleting it
//
// Steps: resolve the ref to a commit, `git archive` it into a fresh temp dir, then from that dir run
// `docker compose -p <project> --env-file <env> up -d --build --wait --remove-orphans`. Images get the label
// org.opencontainers.image.revision=<sha>. Volumes belong to the project, so data survives; migrations run as
// the `migrate` one-shot of `up` (additive only, CONTRIBUTING). Only containers whose image or config changed
// are recreated. Behind a TLS-intercepting proxy the image builds need its root CA: LINORA_BUILD_CA, else
// NODE_EXTRA_CA_CERTS, is passed as the BuildKit secret `extra_ca` (never stored in an image).
// LAN mode (ADR 0905): LINORA_PROD_LAN_HOSTS (shell, else the env file) lists the IPs/names other devices use to reach
// this machine. It is turned into the compose variables of deploy/lan.mjs (0.0.0.0 bind, origins, cookies, CSP);
// unset, the edge stays on 127.0.0.1 only. Deploy again after changing it.
// Before building, it stops when the edge port (LINORA_PROD_PORT) is held by another program (deploy/edge-port.mjs).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { edgePortBlocker } from './edge-port.mjs';
import { foreignIps, lanComposeEnv, ownLanIps, unresolvedNames } from './lan.mjs';
import { prodProject } from './prod-env.mjs';

// package.json "engines": older Node versions lack APIs these scripts use (on some, `npm run prod:env` exits without
// writing .env.prod), and `npm ci` only warns about the engine.
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 26 || (nodeMajor === 26 && nodeMinor < 4)) {
  process.stderr.write(`prod-up: Node ${process.version} is too old; Linora needs Node 26.4 or newer (README, Quickstart). Then run npm ci and npm run prod:env again.\n`);
  process.exit(1);
}

const root = resolve(import.meta.dirname, '..');
const { values: args } = parseArgs({
  options: {
    ref: { type: 'string', default: 'HEAD' },
    project: { type: 'string' },
    'env-file': { type: 'string', default: join(root, '.env.prod') },
    keep: { type: 'boolean', default: false },
  },
});

const fail = (msg) => {
  process.stderr.write(`prod-up: ${msg}\n`);
  process.exit(1);
};
const run = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { stdio: 'inherit', ...opts });
  if (r.error?.code === 'ENOENT') fail(`${cmd} is not installed or not on PATH (README, Quickstart)`);
  const hint = cmd === 'docker' ? '\nprod-up: common causes and fixes: docs/ops/deploy.md#troubleshooting' : '';
  if (r.status !== 0) fail(`${cmd} ${argv.slice(0, 3).join(' ')} ... exited with ${r.status ?? r.signal ?? r.error?.message}${hint}`);
};
const git = (...argv) => {
  const r = spawnSync('git', argv, { cwd: root, encoding: 'utf8' });
  if (r.error) fail(`git: ${r.error.code === 'ENOENT' ? 'not installed or not on PATH' : r.error.message}`);
  if (r.status !== 0) fail(`git ${argv.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

const envFile = resolve(args['env-file']);
if (!existsSync(envFile)) fail(`${envFile} is missing; run \`npm run prod:env\` first`);
const sha = git('rev-parse', '--verify', `${args.ref}^{commit}`);
const subject = git('log', '-1', '--format=%h %s', sha);
const dirty = git('status', '--porcelain').split('\n').filter(Boolean).length;
const ca = [process.env.LINORA_BUILD_CA, process.env.NODE_EXTRA_CA_CERTS].find((p) => p && existsSync(p));
// Compose gives the shell precedence over --env-file; so does this.
const fileEnv = parseEnv(readFileSync(envFile, 'utf8'));
const setting = (name) => process.env[name] ?? fileEnv[name];
const port = setting('LINORA_PROD_PORT') || '8080';
let lan;
let project;
try {
  project = prodProject(args.project, setting);
  lan = lanComposeEnv(setting('LINORA_PROD_LAN_HOSTS'), port);
} catch (err) {
  fail(err.message);
}

process.stdout.write(`prod-up: deploying ${subject} to project ${project}\n`);
const named = setting('LINORA_PROD_PROJECT');
if (named && named !== project) process.stdout.write(`prod-up: WARNING --project ${project} differs from LINORA_PROD_PROJECT=${named}; compose commands with ${envFile} (prod:ps, prod:logs, prod:down) reach ${named}, not this project\n`);
if (dirty) process.stdout.write(`prod-up: ${dirty} uncommitted change(s) in the working tree are NOT included\n`);
if (lan.hosts.length) {
  process.stdout.write(`prod-up: LAN mode (LINORA_PROD_LAN_HOSTS): the edge listens on 0.0.0.0, plain HTTP, non-Secure cookies on ${lan.hosts.join(', ')}\n`);
  const stale = foreignIps(lan.hosts);
  if (stale.length) process.stdout.write(`prod-up: WARNING ${stale.join(', ')} is not an address of this machine (now: ${ownLanIps().join(', ') || 'none'}); update LINORA_PROD_LAN_HOSTS in ${envFile}\n`);
  for (const { host, why } of await unresolvedNames(lan.hosts)) {
    process.stdout.write(`prod-up: WARNING ${host} ${why}; other devices cannot use it (a .local name needs Bonjour advertising on this Mac). Use the IP\n`);
  }
}
const blocked = await edgePortBlocker({ port, project, envFile });
if (blocked) fail(blocked);

const dir = mkdtempSync(join(tmpdir(), `linora-${sha.slice(0, 12)}-`));
// fail() exits from inside the try below, which skips its finally: remove the export on exit too.
if (!args.keep) process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
try {
  const tar = `${dir}.tar`;
  git('archive', '--format=tar', '-o', tar, sha);
  run('tar', ['-xf', tar, '-C', dir]);
  rmSync(tar, { force: true });
  // The build secret file must sit inside the compose working directory: Compose's bake builder asks for an
  // fs.read entitlement for a secret outside it (even /dev/null) and fails when nobody can grant it (CI).
  // deploy/* is outside the image build context (Dockerfile.dockerignore), so the CA never lands in a layer.
  const caFile = join(dir, 'deploy', '.build-ca.pem');
  writeFileSync(caFile, ca ? readFileSync(ca) : '', { mode: 0o600 });
  const env = { ...process.env, ...lan.env, LINORA_BUILD_REVISION: sha, LINORA_BUILD_CA: caFile };
  const started = Date.now();
  run('docker', ['compose', '-p', project, '-f', join(dir, 'docker-compose.prod.yml'), '--env-file', envFile, 'up', '-d', '--build', '--wait', '--remove-orphans'], { cwd: dir, env });
  process.stdout.write(`prod-up: ${project} is up at ${sha.slice(0, 12)} (${Math.round((Date.now() - started) / 1000)} s); open http://127.0.0.1:${port}\n`);
  if (lan.urls.length) process.stdout.write(`prod-up: other devices on this network can open ${lan.urls.join(' or ')}\n`);
} finally {
  if (args.keep) process.stdout.write(`prod-up: export kept at ${dir}\n`);
  else rmSync(dir, { recursive: true, force: true });
}
