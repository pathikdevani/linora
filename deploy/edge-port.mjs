// deploy/edge-port.mjs: checks the edge port before deploy/prod-up.mjs spends minutes building images. Without it, a
// port that another program already uses (8080 is a common default) fails only at the very end, with Docker's "port
// is already allocated". The port is fine when nothing answers on it, or when this project's own edge holds it (an
// update). When Docker can't be asked, the check stays out of the way and Compose reports what it finds.
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';

/** Whether something accepts TCP connections on `host:port` within `timeoutMs`. */
export function portAnswers(port, { host = '127.0.0.1', timeoutMs = 1000 } = {}) {
  return new Promise((resolve) => {
    const socket = connect({ host, port: Number(port) });
    const done = (answered) => {
      socket.destroy();
      resolve(answered);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Host ports published by the running `service` containers of compose `project`, or null when Docker can't be asked. */
export function publishedPorts(project, service = 'edge') {
  const r = spawnSync('docker', ['ps', '--filter', `label=com.docker.compose.project=${project}`, '--filter', `label=com.docker.compose.service=${service}`, '--format', '{{.Ports}}'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return [...r.stdout.matchAll(/:(\d+)->/g)].map((m) => m[1]);
}

/** Why prod-up should stop before building because the edge port is taken, or null. */
export async function edgePortBlocker({ port, project, envFile, answers = portAnswers, published = publishedPorts }) {
  if (!(await answers(port))) return null;
  const own = published(project);
  if (own === null || own.includes(String(port))) return null;
  const next = Number(port) === 65535 ? 8081 : Number(port) + 1;
  return [
    `port ${port} is already in use by another program (not the edge of project ${project}).`,
    `Pick a free port: set LINORA_PROD_PORT=${next} (for example) in ${envFile}, run npm run prod:up again, then open http://127.0.0.1:${next}.`,
    `To see what holds port ${port}: lsof -nP -iTCP:${port} -sTCP:LISTEN`,
  ].join('\n');
}
