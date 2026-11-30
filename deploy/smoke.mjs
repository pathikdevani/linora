#!/usr/bin/env node
// deploy/smoke.mjs [baseUrl] [--any-realtime-origin]: end-to-end check of a deployed stack through its edge
// (default http://localhost:8080, docker-compose.prod.yml). Any origin the stack serves works as the base, e.g. a
// LAN host in LAN mode (http://192.168.1.20:8080, ADR 0905). Exercises every tier and internal link once:
//   web (security headers SR-11, precompressed assets), API (signup, CSRF, projects, files), API -> realtime
//   (HTTP ops over writer connections), API -> doc workers -> realtime/journal (summary with minSeq, PNG render
//   via resvg), snapshot, realtime WebSocket via the edge, MCP over Streamable HTTP with a PAT (open_page joins
//   the page live from inside the stack, then create_nodes + get_nodes).
// Creates one throwaway account named "Smoke test account" (the API has no account deletion), and deletes its
// project, token and session at the end. Exit 1 on the first failure. Zero dependencies (Node 26 fetch/WebSocket).
// What a browser on the base origin needs is checked too: the session cookie must be one the browser keeps there
// (no Secure on a plain-HTTP, non-loopback origin), and the realtime token's socket must be on the base origin
// (pass --any-realtime-origin when realtime is deliberately served from another origin).

const argv = process.argv.slice(2);
const anyRealtimeOrigin = argv.includes('--any-realtime-origin');
const base = (argv.find((a) => !a.startsWith('--')) ?? 'http://localhost:8080').replace(/\/+$/, '');
const baseUrl = new URL(base);
// Secure contexts: https, and loopback even over plain HTTP. Browsers drop Secure cookies anywhere else.
const secureContext = baseUrl.protocol === 'https:' || /^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(baseUrl.hostname);
const cookies = new Map();
let lastSetCookies = [];
let csrf = '';
let step = '';

function fail(msg) {
  process.stderr.write(`smoke: FAIL ${step}: ${msg}\n`);
  process.exit(1);
}
const ok = (msg) => process.stdout.write(`smoke: ok   ${step}${msg ? `: ${msg}` : ''}\n`);
const expect = (cond, msg) => cond || fail(msg);

async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      origin: base,
      cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
      ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  lastSetCookies = res.headers.getSetCookie();
  for (const c of lastSetCookies) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    cookies.set(pair.slice(0, i), pair.slice(i + 1));
  }
  csrf = res.headers.get('x-csrf-token') ?? csrf;
  return res;
}
async function json(method, path, body, want = 200) {
  const res = await call(method, path, body);
  const text = await res.text();
  if (res.status !== want) fail(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

step = 'web headers';
{
  const res = await call('GET', '/');
  const html = await res.text();
  expect(res.status === 200 && html.includes('<div id="root">'), `GET / -> ${res.status}`);
  const h = (n) => res.headers.get(n) ?? '';
  expect(/frame-ancestors 'none'/.test(h('content-security-policy')) && /script-src 'self'/.test(h('content-security-policy')), `CSP: "${h('content-security-policy')}"`);
  expect(h('x-frame-options') === 'DENY', 'X-Frame-Options');
  expect(h('x-content-type-options') === 'nosniff', 'X-Content-Type-Options');
  expect(h('referrer-policy') === 'no-referrer', 'Referrer-Policy');
  expect(h('permissions-policy').includes('camera=()'), 'Permissions-Policy');
  ok();
  step = 'web assets';
  const js = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  expect(js, 'no /assets/*.js in index.html');
  const a = await fetch(base + js, { headers: { 'accept-encoding': 'gzip' } });
  await a.arrayBuffer();
  expect(a.status === 200 && a.headers.get('content-encoding') === 'gzip', `${js} -> ${a.status}, encoding ${a.headers.get('content-encoding')}`);
  expect(/max-age=\d{8,}/.test(a.headers.get('cache-control') ?? ''), `cache-control ${a.headers.get('cache-control')}`);
  ok(`${js} gzip, immutable cache`);
}

step = 'signup';
const email = `smoke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
const me = await json('POST', '/v1/auth/signup', { email, password: `pw-${crypto.randomUUID()}`, name: 'Smoke test account' });
expect(me.user?.id && csrf, 'no user or CSRF token');
{
  const session = lastSetCookies.find((c) => /^(__Host-)?linora_session=/.test(c)) ?? '';
  expect(session, `no session cookie in ${JSON.stringify(lastSetCookies)}`);
  const secure = /;\s*Secure/i.test(session);
  // A browser on a plain-HTTP LAN origin silently drops a Secure (or __Host-) cookie, so sign-in could never work there.
  if (!secureContext) expect(!secure && !session.startsWith('__Host-'), `${base} is not a secure context but the session cookie is Secure: browsers drop it (LINORA_COOKIE_INSECURE_ORIGINS, ADR 0905)`);
  ok(`${email}, cookie ${session.split('=')[0]}${secure ? ' Secure' : ' (not Secure)'}`);
}

step = 'project + file';
const project = await json('POST', '/v1/projects', { name: 'Smoke' });
const file = await json('POST', `/v1/projects/${project.id}/files`, { name: 'Smoke file' });
const fileId = file.file.id;
const pageId = file.pages[0].id;
const P = `/v1/files/${fileId}/pages/${pageId}`;
ok(`file ${fileId}`);

step = 'ops (API -> realtime)';
const { clientId, clientGrant } = await json('POST', `/v1/files/${fileId}/client-ids`);
const applied = await json('POST', `${P}/ops`, {
  clientGrant,
  clientSeq: 1,
  ops: [{ op: 'create', id: `${clientId}:1`, type: 'frame', parent: '0:0', key: 'a0', props: { name: 'Smoke', x: 0, y: 0, width: 200, height: 100, fill: '#3366FFFF' } }],
});
expect(applied.applied === 1 && applied.rejected.length === 0, JSON.stringify(applied));
ok(`seq ${applied.seq}`);

step = 'summary (API -> doc worker)';
const summary = await json('GET', `${P}/summary?minSeq=${applied.seq}`);
expect(summary.nodeCount >= 1 && summary.seq >= applied.seq, JSON.stringify(summary).slice(0, 200));
ok(`${summary.nodeCount} node(s) at seq ${summary.seq}`);

step = 'render (doc worker, resvg)';
{
  const res = await call('GET', `${P}/render?ids=${clientId}:1&format=png&minSeq=${applied.seq}`);
  const png = new Uint8Array(await res.arrayBuffer());
  expect(res.status === 200 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47, `-> ${res.status} ${res.headers.get('content-type')}`);
  ok(`${png.length} B PNG`);
}

step = 'snapshot';
{
  const res = await call('GET', `${P}/snapshot`);
  const body = await res.arrayBuffer();
  expect(res.status === 200 && body.byteLength > 0, `-> ${res.status}`);
  ok(`${body.byteLength} B, seq ${res.headers.get('x-linora-seq')}`);
}

step = 'realtime WebSocket (edge -> realtime)';
{
  const { token, url } = await json('POST', '/v1/realtime/token', { fileId });
  expect(/^wss?:\/\//.test(url), `url ${url}`);
  // A browser on `base` can only open the socket the token names; on another machine 127.0.0.1 is that machine.
  const want = `${baseUrl.protocol === 'https:' ? 'wss:' : 'ws:'}//${baseUrl.host}`;
  if (!anyRealtimeOrigin) expect(new URL(url).origin === want, `token url ${url} is not on ${want}: browsers on ${base} cannot use it (LINORA_REALTIME_SAME_ORIGIN, ADR 0905; --any-realtime-origin to allow)`);
  const protocol = await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, ['linora.v1', `linora-rt.${token}`]);
    const t = setTimeout(() => reject(new Error('no open within 5 s')), 5000);
    ws.onopen = () => (clearTimeout(t), resolve(ws.protocol), ws.close(1000));
    ws.onerror = (e) => (clearTimeout(t), reject(new Error(e.message ?? 'error')));
  }).catch((err) => fail(err.message));
  expect(protocol === 'linora.v1', `subprotocol "${protocol}"`);
  ok(url.replace(/\?.*/, ''));
}

step = 'MCP (Streamable HTTP, PAT)';
{
  const { secret, token: pat } = await json('POST', '/v1/tokens', { name: 'smoke', scopes: ['files:read', 'files:write'], expiresInDays: 1 });
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } }),
  });
  const text = await res.text();
  expect(res.status === 200 && text.includes('serverInfo'), `-> ${res.status} ${text.slice(0, 300)}`);
  const sessionId = res.headers.get('mcp-session-id');
  expect(sessionId, 'no mcp-session-id');
  ok();
  // A live page join through the adapter (realtime from inside the stack, ADR 0604), then a write and a read.
  const mcp = async (id, method, params) => {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) }),
      signal: AbortSignal.timeout(30_000),
    }).catch((err) => fail(`${method}: ${err.message}`));
    const body = await r.text();
    if (id === null) return expect(r.status === 202 || r.status === 200, `${method} -> ${r.status}`);
    const line = body.split('\n').find((l) => l.startsWith('data: ')) ?? body;
    const msg = JSON.parse(line.replace(/^data: /, ''));
    const out = msg.result?.content?.find((c) => c.type === 'text')?.text ?? JSON.stringify(msg.error ?? msg);
    expect(r.status === 200 && msg.result && !msg.result.isError, `${method} ${params?.name ?? ''} -> ${r.status} ${out.slice(0, 300)}`);
    return out;
  };
  await mcp(null, 'notifications/initialized');
  step = 'MCP open_page (adapter -> realtime)';
  const t0 = Date.now();
  const opened = await mcp(2, 'tools/call', { name: 'open_page', arguments: { fileId } });
  expect(/^page /.test(opened), opened.slice(0, 200));
  ok(`${Date.now() - t0} ms`);
  step = 'MCP create_nodes + get_nodes';
  const made = await mcp(3, 'tools/call', { name: 'create_nodes', arguments: { nodes: [{ type: 'rect', ref: 'smoke', x: 10, y: 20, width: 30, height: 40 }] } });
  const id = /smoke=(\d+:\d+)/.exec(made)?.[1];
  expect(id, `no ref in ${made.slice(0, 200)}`);
  const got = await mcp(4, 'tools/call', { name: 'get_nodes', arguments: { ids: [id], fields: ['id', 'bounds'] } });
  expect(got.includes(`${id} 10,20,30,40`), got.slice(0, 200));
  ok(id);
  await fetch(`${base}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${secret}`, 'mcp-session-id': sessionId } }).then((r) => r.arrayBuffer());
  step = 'cleanup';
  for (const [method, path] of [['DELETE', `/v1/tokens/${pat.id}`], ['DELETE', `/v1/projects/${project.id}`], ['POST', '/v1/auth/logout']]) {
    const r = await call(method, path);
    await r.arrayBuffer();
    expect(r.status === 204 || r.status === 200, `${method} ${path} -> ${r.status}`);
  }
  ok('token revoked, project deleted, logged out');
}

process.stdout.write('smoke: all checks passed\n');
