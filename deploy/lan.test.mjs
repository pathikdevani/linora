// LAN mode of the prod-like stack (ADR 0905): LINORA_PROD_LAN_HOSTS parsing and the compose variables derived from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foreignIps, lanComposeEnv, parseLanHosts, unresolvedNames } from './lan.mjs';

test('unset or empty LINORA_PROD_LAN_HOSTS keeps the 127.0.0.1-only defaults', () => {
  for (const raw of [undefined, '', ' , ']) {
    assert.deepEqual(lanComposeEnv(raw, '8080'), {
      hosts: [],
      urls: [],
      env: { LINORA_PROD_BIND: '127.0.0.1', LINORA_PROD_LAN_ORIGINS: '', LINORA_PROD_LAN_COOKIE_ORIGINS: '', LINORA_PROD_LAN_CONNECT_SRC: '' },
    });
  }
});

test('LAN hosts become origins, cookie origins, CSP sources and a 0.0.0.0 bind', () => {
  const lan = lanComposeEnv(' 192.0.2.10, Studio-Mac.local ,192.0.2.10', '8080');
  assert.deepEqual(lan.hosts, ['192.0.2.10', 'studio-mac.local'], 'lower-case, deduplicated');
  assert.deepEqual(lan.urls, ['http://192.0.2.10:8080', 'http://studio-mac.local:8080']);
  assert.deepEqual(lan.env, {
    LINORA_PROD_BIND: '0.0.0.0',
    LINORA_PROD_LAN_ORIGINS: ',http://192.0.2.10:8080,http://studio-mac.local:8080',
    LINORA_PROD_LAN_COOKIE_ORIGINS: 'http://192.0.2.10:8080,http://studio-mac.local:8080',
    LINORA_PROD_LAN_CONNECT_SRC: ' ws://192.0.2.10:8080 ws://studio-mac.local:8080',
  });
  // port 80: browsers omit the default port from Origin and Host
  assert.deepEqual(lanComposeEnv('10.0.0.5', '80').urls, ['http://10.0.0.5']);
  assert.equal(lanComposeEnv('10.0.0.5', '80').env.LINORA_PROD_LAN_CONNECT_SRC, ' ws://10.0.0.5');
});

test('bad, loopback and unspecified hosts are refused', () => {
  for (const bad of ['http://192.0.2.2', '192.0.2.2:8080', 'host/path', '192.0.2.256', '1.2.3', 'a_b.local', '-x.local', 'fe80::1', '[::1]', 'x y']) {
    assert.throws(() => parseLanHosts(bad), /must be an IPv4 address or a host name/, bad);
  }
  for (const loop of ['localhost', 'app.localhost', '127.0.0.1', '127.1.2.3', '0.0.0.0']) {
    assert.throws(() => parseLanHosts(loop), /loopback or unspecified/, loop);
  }
  assert.throws(() => lanComposeEnv('10.0.0.5', '0'), /LINORA_PROD_PORT/);
  assert.throws(() => lanComposeEnv('10.0.0.5', '8080x'), /LINORA_PROD_PORT/);
});

test('a configured IP that is not on this machine is reported (stale DHCP lease)', () => {
  const ifs = { en0: [{ family: 'IPv4', address: '192.0.2.77', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }], lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] };
  assert.deepEqual(foreignIps(['192.0.2.10', '192.0.2.77', 'my-mac.local'], ifs), ['192.0.2.10']);
});

test('names that do not resolve to this machine are reported (Bonjour off, another device)', async () => {
  const interfaces = { en0: [{ family: 'IPv4', address: '192.0.2.77', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }] };
  const table = { 'me.local': [{ address: 'fe80::1', family: 6 }], 'other.local': [{ address: '192.0.2.9', family: 4 }] };
  const lookup = async (h) => {
    if (h === 'slow.local') return new Promise(() => {});
    if (!table[h]) throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' });
    return table[h];
  };
  const out = await unresolvedNames(['192.0.2.10', 'me.local', 'other.local', 'gone.local', 'slow.local'], { lookup, interfaces, timeoutMs: 50 });
  assert.deepEqual(out, [
    { host: 'other.local', why: 'resolves to 192.0.2.9, not this machine' },
    { host: 'gone.local', why: 'does not resolve' },
    { host: 'slow.local', why: 'no answer in 50 ms' },
  ]);
});
