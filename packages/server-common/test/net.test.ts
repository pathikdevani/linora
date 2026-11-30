// SR-06 / SR-05 / SR-10: client address behind trusted proxies, and rate-limit keys per address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forwardedChain, ipBucketKey, normalizeIp, parseTrustedProxies, resolveClientIp } from '../src/net.ts';

test('forwarded headers are ignored unless the immediate peer is a trusted proxy', () => {
  // no trusted proxies: the socket address, whatever the client claims
  assert.equal(resolveClientIp('203.0.113.9', ['1.2.3.4'], null), '203.0.113.9');
  const edge = parseTrustedProxies('10.0.0.0/8, 192.168.1.5, fd00::/8');
  // spoofed XFF from an untrusted peer: ignored
  assert.equal(resolveClientIp('203.0.113.9', ['1.2.3.4', '10.0.0.1'], edge), '203.0.113.9');
  // trusted edge: the right-most untrusted hop; spoofed entries to its left do not matter
  assert.equal(resolveClientIp('10.1.2.3', ['6.6.6.6', '198.51.100.7'], edge), '198.51.100.7');
  // chains of trusted proxies are skipped
  assert.equal(resolveClientIp('10.1.2.3', ['198.51.100.7', '192.168.1.5', '10.9.9.9'], edge), '198.51.100.7');
  // every hop trusted: the left-most
  assert.equal(resolveClientIp('10.1.2.3', ['10.0.0.7', '10.0.0.8'], edge), '10.0.0.7');
  // a trusted peer with no header: the peer itself
  assert.equal(resolveClientIp('10.1.2.3', [], edge), '10.1.2.3');
  // malformed entry stops the walk at the last valid (trusted) hop: a garbage value never becomes the key
  assert.equal(resolveClientIp('10.1.2.3', ['198.51.100.7', 'not-an-ip'], edge), '10.1.2.3');
  // v4-mapped v6 peers and IPv6 proxies
  assert.equal(resolveClientIp('::ffff:10.1.2.3', ['2001:db8::1'], edge), '2001:db8::1');
  assert.equal(resolveClientIp('fd12::1', ['[2001:db8::2]'], edge), '2001:db8::2');
  assert.deepEqual(forwardedChain(['1.1.1.1, 2.2.2.2', '3.3.3.3']), ['1.1.1.1', '2.2.2.2', '3.3.3.3']);
  assert.deepEqual(forwardedChain('x'.repeat(5000)), [], 'oversized headers are ignored');
  assert.throws(() => parseTrustedProxies('10.0.0.0/33'), /prefix length/);
  assert.throws(() => parseTrustedProxies('example.com'), /not an IP/);
  assert.equal(parseTrustedProxies(' '), null);
});

test('bucket keys: IPv6 by /64, IPv4 by address', () => {
  assert.equal(ipBucketKey('203.0.113.9'), '203.0.113.9');
  assert.equal(ipBucketKey('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.equal(ipBucketKey('2001:db8:1:2::ffff'), '2001:db8:1:2::/64');
  assert.equal(ipBucketKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(ipBucketKey('::1'), '0:0:0:0::/64');
  // every address of one /64 shares a key
  const keys = new Set(Array.from({ length: 100 }, (_, i) => ipBucketKey(`2001:db8:aa:bb:${i.toString(16)}::${(i * 7).toString(16)}`)));
  assert.equal(keys.size, 1);
  assert.equal(normalizeIp('::FFFF:1.2.3.4'), '1.2.3.4');
  assert.equal(normalizeIp('fe80::1%en0'), 'fe80::1');
  assert.equal(normalizeIp('nope'), null);
});
