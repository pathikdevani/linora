// The edge port check that deploy/prod-up.mjs runs before it builds anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { edgePortBlocker, portAnswers } from './edge-port.mjs';

const check = (answered, own) => edgePortBlocker({ port: '8080', project: 'p', envFile: '/x/.env.prod', answers: async () => answered, published: () => own });

test('a free port, or one held by this project\'s own edge, lets the deploy go on', async () => {
  assert.equal(await check(false, []), null, 'nothing answers');
  assert.equal(await check(true, ['8080', '8080']), null, 'this project\'s edge (an update), published on IPv4 and IPv6');
});

test('when Docker cannot be asked, Compose reports the problem instead', async () => {
  assert.equal(await check(true, null), null);
});

test('a port held by another program stops the deploy before the build, with the fix', async () => {
  for (const own of [[], ['9090']]) {
    const why = await check(true, own);
    assert.match(why, /port 8080 is already in use by another program \(not the edge of project p\)/);
    assert.match(why, /set LINORA_PROD_PORT=8081 \(for example\) in \/x\/\.env\.prod/);
    assert.match(why, /lsof -nP -iTCP:8080/);
  }
});

test('portAnswers tells a listening port from a closed one', async () => {
  const server = createServer((s) => s.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    assert.equal(await portAnswers(port), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(await portAnswers(port), false);
});
