// Static server for built apps, one mount per build (/before/, /after/, /app/), with the headers that
// make the page cross-origin isolated (COOP same-origin + COEP require-corp), which
// `performance.measureUserAgentSpecificMemory()` requires (ADR 0024).

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

export interface StaticServer {
  /** URL of a mount, with a trailing slash. */
  url(mount: string): string;
  close(): Promise<void>;
}

export async function serveBuilds(mounts: Record<string, string>, port: number, host = '127.0.0.1'): Promise<StaticServer> {
  // Mount name -> absolute root and the redirect target for "/<name>", both fixed here: request paths only select
  // an entry (own keys of `mounts`, so "constructor" is no mount), never build a redirect location or a root.
  const known = new Map(Object.entries(mounts).map(([name, dir]) => [name, { root: resolve(dir), home: `/${name}/` }]));
  const headers = {
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'no-store',
  };
  const server = createServer((req, res) => {
    let path: string;
    try {
      path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    } catch {
      res.writeHead(400, headers).end('bad path');
      return;
    }
    const [, name, ...rest] = path.split('/');
    const mount = known.get(name);
    if (!mount) {
      res.writeHead(404, headers).end('not found');
      return;
    }
    if (rest.length === 0) {
      res.writeHead(301, { ...headers, location: mount.home }).end();
      return;
    }
    const { root } = mount;
    // resolve() gives an absolute, normalized path; it must stay inside the mount's root. Checked again after a
    // directory gets its index.html, so every path that reaches the file system has passed the check.
    let file = resolve(root, rest.join('/') || 'index.html');
    if (!file.startsWith(root + sep)) {
      res.writeHead(403, headers).end('forbidden');
      return;
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = resolve(file, 'index.html');
    if (!file.startsWith(root + sep)) {
      res.writeHead(403, headers).end('forbidden');
      return;
    }
    if (!existsSync(file)) {
      res.writeHead(404, headers).end('not found');
      return;
    }
    res.writeHead(200, { ...headers, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => ok());
  });
  return {
    url: (mount) => `http://${host}:${port}/${mount}/`,
    close: () => new Promise((ok) => server.close(() => ok())),
  };
}
