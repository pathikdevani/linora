// The prod-like stack's compactors must between them claim every page size up to MAX_NODES_PER_PAGE (ADR
// 0706). A gap leaves pages in it uncompacted for good: pages.node_count changes only on compaction, and every
// open replays the whole tail (2026-11-28: a 463K-node page on a 256 MiB-only stack replayed 10.6 MB per load).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_NODES_PER_PAGE } from '@linorahq/shared';
import { loadCompactorConfig } from '../src/config.ts';
import { compactorMaxNodes } from '../src/compactor/compactor.ts';

const COMPOSE = join(import.meta.dirname, '..', '..', '..', 'docker-compose.prod.yml');

interface Pool {
  service: string;
  minNodes: number;
  maxNodes: number;
  maxBytes: number;
  memLimit: number | null;
}

/** Compactor services of the compose file (`--mode=compactor`), with the env each one starts with. */
function compactorPools(yml: string): Pool[] {
  const services = yml.slice(yml.indexOf('\nservices:\n'));
  const blocks = services.split(/\n(?=  [a-z][a-z0-9-]*:\s*\n)/).slice(1);
  const pools: Pool[] = [];
  for (const block of blocks) {
    if (!block.includes('--mode=compactor')) continue;
    const end = block.search(/\n\S/);
    const body = end < 0 ? block : block.slice(0, end);
    const service = /^ {2}([a-z0-9-]+):/.exec(body)![1];
    const env: Record<string, string> = { DATABASE_URL: 'postgres://linora@db:5432/linora' };
    for (const m of body.matchAll(/^ {6}(LINORA_COMPACTOR_[A-Z_]+): "?([^"\n]*)"?$/gm)) env[m[1]] = m[2];
    const cfg = loadCompactorConfig(env);
    const mem = /^ {4}mem_limit: (\d+)([mg])$/m.exec(body);
    pools.push({
      service,
      minNodes: cfg.minNodes,
      maxNodes: compactorMaxNodes(cfg.maxBytes),
      maxBytes: cfg.maxBytes,
      memLimit: mem ? Number(mem[1]) * (mem[2] === 'g' ? 1024 : 1) * 1024 * 1024 : null,
    });
  }
  return pools;
}

test('docker-compose.prod.yml: the compactors claim every page size up to MAX_NODES_PER_PAGE, with no gap', () => {
  const pools = compactorPools(readFileSync(COMPOSE, 'utf8'));
  assert.ok(pools.length >= 1, 'no compactor service found');
  const ranges = pools.map((p) => `${p.service}: ${p.minNodes}..${p.maxNodes}`).join(', ');
  let covered = -1;
  for (const p of [...pools].sort((a, b) => a.minNodes - b.minNodes)) {
    assert.ok(p.minNodes <= covered + 1, `no compactor claims pages of ${covered + 1}..${p.minNodes - 1} nodes (${ranges})`);
    covered = Math.max(covered, p.maxNodes);
  }
  assert.ok(covered >= MAX_NODES_PER_PAGE, `pages above ${covered} nodes are never compacted (${ranges})`);
});

test('docker-compose.prod.yml: each compactor container may grow past its own cap (no OOM kill mid-job)', () => {
  for (const p of compactorPools(readFileSync(COMPOSE, 'utf8'))) {
    assert.ok(p.memLimit !== null, `${p.service} has no mem_limit`);
    assert.ok(p.memLimit > p.maxBytes, `${p.service}: mem_limit ${p.memLimit} <= LINORA_COMPACTOR_MAX_BYTES ${p.maxBytes}`);
  }
});

test('the gap check would catch a stack with only the regular 256 MiB compactor', () => {
  const only = `\nservices:\n  compactor:\n    command: ["apps/docworker/src/main.js", "--mode=compactor"]\n    environment:\n      LINORA_COMPACTOR_MAX_BYTES: "268435456"\n    mem_limit: 768m\n`;
  const pools = compactorPools(only);
  assert.deepEqual(pools.map((p) => [p.service, p.minNodes, p.maxNodes]), [['compactor', 0, 335_544]]);
  assert.ok(pools[0].maxNodes < 463_465, 'the 2026-11-28 page (463,465 nodes) is above it');
});
