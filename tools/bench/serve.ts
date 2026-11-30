// Static server for built apps, one mount per build (/before/, /after/, /app/), with the headers that
// make the page cross-origin isolated (COOP same-origin + COEP require-corp), which
// `performance.measureUserAgentSpecificMemory()` requires (ADR 0024).

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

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
  const server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    const [, mount, ...rest] = path.split('/');
    const root = mounts[mount];
    const headers = {
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': 'no-store',
    };
    if (!root) {
      res.writeHead(404, headers).end('not found');
      return;
    }
    if (rest.length === 0) {
      res.writeHead(301, { ...headers, location: `/${mount}/` }).end();
      return;
    }
    let file = normalize(join(root, rest.join('/') || 'index.html'));
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403, headers).end('forbidden');
      return;
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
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
