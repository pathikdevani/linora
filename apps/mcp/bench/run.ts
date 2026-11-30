// MCP bench against a real local stack (realtime + API + doc worker on a per-run database):
//   1. seeds the 682K-node "4,000 pages" scene (WP-A's generateSite) through the realtime pipeline,
//   2. measures open_page / get_outline output size in tokens (estimateTokens, stated in format.ts) and chars,
//   3. times create_nodes for a 1,000-node and a 10,000-node nested tree (median of runs), end to end.
// Usage: npm run bench -w @linorahq/mcp [-- --pages 4000 --runs 5]. Prints one JSON object.

import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { generateSite } from '@linorahq/doc/gen';
import { startHttpHost } from '../src/http.ts';
import { AgentSession } from '../src/session.ts';
import { callTool } from '../src/server.ts';
import { estimateTokens } from '../src/format.ts';
import { RealtimeConnection } from '@linorahq/sync-client/connection';
import { makePat, projectWithFile, signup, startStack } from '../test/support/stack.ts';
import { cardTree } from '../test/support/trees.ts';

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const PAGES = arg('pages', 4000);
const RUNS = arg('runs', 5);

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const text = (r: Awaited<ReturnType<typeof callTool>>) => (r.content[0] as { text: string }).text;

const st = await startStack();
const out: Record<string, unknown> = { pages: PAGES, docworker: st.docworker !== null };
try {
  if (!st.docworker) throw new Error(`doc worker did not start: ${st.docworkerWhy}`);
  const ada = await signup(st.api, 'Ada');
  const pat = await makePat(st.api, ada);
  const big = await projectWithFile(st.api, ada, 'Bench');

  // ---- seed the scene over realtime (one client, blocks packed up to ~3 MiB per OPS message)
  const seeder = new RealtimeConnection({
    fileId: big.fileId,
    client: { name: 'bench-seeder', kind: 'agent', version: '1' },
    getRealtimeToken: async () => {
      const r = await fetch(`${st.api}/v1/realtime/token`, { method: 'POST', headers: { authorization: `Bearer ${pat}`, 'content-type': 'application/json' }, body: JSON.stringify({ fileId: big.fileId }) });
      return (await r.json()) as { token: string; url: string; expiresAt: string };
    },
  });
  const w = await seeder.connect();
  const room = await seeder.openRoom(big.pageId, { sinceSeq: 0 });
  let t0 = performance.now();
  const site = generateSite(PAGES, { client: w.clientId, firstCounter: 1 });
  const genMs = performance.now() - t0;
  t0 = performance.now();
  const sends: Promise<unknown>[] = [];
  let batch: Uint8Array[] = [];
  let bytes = 0;
  const flush = () => {
    if (!batch.length) return;
    sends.push(room.send(batch.map((block) => ({ k: 4 as const, block }))));
    batch = [];
    bytes = 0;
  };
  for (const b of site.blocks) {
    if (bytes + b.length > 3_000_000) flush();
    batch.push(b);
    bytes += b.length;
  }
  flush();
  const acks = (await Promise.all(sends)) as { seq: number; rejected: unknown[] }[];
  const rejected = acks.reduce((a, r) => a + r.rejected.length, 0);
  out.seed = { nodes: site.nodes, blocks: site.blocks.length, messages: sends.length, genMs: Math.round(genMs), sendMs: Math.round(performance.now() - t0), rejected };
  seeder.close();

  // ---- the agent opens the big page and reads it
  const s = new AgentSession({ apiUrl: st.api, token: pat });
  t0 = performance.now();
  const open = await callTool(s, 'open_page', { fileId: big.fileId });
  const openMs = performance.now() - t0;
  const openText = text(open);
  out.openPage = { ms: Math.round(openMs), chars: openText.length, tokens: estimateTokens(openText), error: open.isError ? openText : undefined };
  const outlines: number[] = [];
  let outlineText = '';
  for (let i = 0; i < RUNS; i++) {
    t0 = performance.now();
    const r = await callTool(s, 'get_outline', {});
    outlines.push(performance.now() - t0);
    outlineText = text(r);
  }
  out.outline = { msMedian: Math.round(median(outlines) * 10) / 10, chars: outlineText.length, lines: outlineText.split('\n').length, tokens: estimateTokens(outlineText), charsPerToken: Math.round((outlineText.length / estimateTokens(outlineText)) * 100) / 100 };
  if (process.argv.includes('--print')) process.stderr.write(`${openText}\n\n${outlineText}\n`);
  const find = await callTool(s, 'find_nodes', { types: ['text'], text: 'pricing', limit: 20 });
  out.findNodes = { tokens: estimateTokens(text(find)) };

  // ---- create_nodes speed: 1,000 and 10,000 nodes in one call, on the big page
  for (const total of [1000, 10_000]) {
    const { nodes, count } = cardTree(total);
    const times: number[] = [];
    let last = '';
    for (let i = 0; i < RUNS; i++) {
      t0 = performance.now();
      const r = await callTool(s, 'create_nodes', { nodes });
      times.push(performance.now() - t0);
      last = text(r);
      if (r.isError) throw new Error(last);
    }
    out[`create${total}`] = { nodes: count, msMedian: Math.round(median(times)), msMin: Math.round(Math.min(...times)), msMax: Math.round(Math.max(...times)), resultTokens: estimateTokens(last) };
  }
  s.close();

  // ---- the same 1,000-node call through real MCP transports (JSON-RPC framing, process boundary)
  const { nodes } = cardTree(1000, { y: -8000 });
  const viaClient = async (client: Client) => {
    await client.callTool({ name: 'open_page', arguments: { fileId: big.fileId } });
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      t0 = performance.now();
      const r = await client.callTool({ name: 'create_nodes', arguments: { nodes } });
      times.push(performance.now() - t0);
      if (r.isError) throw new Error(text(r as never));
    }
    await client.close();
    return { msMedian: Math.round(median(times)), msMax: Math.round(Math.max(...times)) };
  };
  const stdio = new Client({ name: 'bench', version: '1' });
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [resolve(import.meta.dirname, '../src/main.ts')], env: { ...process.env, LINORA_URL: st.api, LINORA_TOKEN: pat, LINORA_MCP_TRANSPORT: 'stdio' } as Record<string, string>, stderr: 'ignore' }));
  out.create1000Stdio = await viaClient(stdio);
  const host = await startHttpHost({ apiUrl: st.api, host: '127.0.0.1', port: 0, structured: false });
  const http = new Client({ name: 'bench', version: '1' });
  await http.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${host.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pat}` } } }));
  out.create1000Http = await viaClient(http);
  await host.close();
} finally {
  await st.stop();
}
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
