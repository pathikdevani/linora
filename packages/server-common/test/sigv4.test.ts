// SigV4 against the worked examples in the AWS S3 documentation ("Authenticating Requests: Using the
// Authorization Header", examplebucket, 20130524). Independent of our own server and fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodePath, EMPTY_SHA256, signV4 } from '../src/blob/sigv4.ts';

const creds = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
const base = { region: 'us-east-1', creds, amzDate: '20130524T000000Z' };
const host = 'examplebucket.s3.amazonaws.com';

test('GET object with Range', () => {
  const s = signV4({ ...base, method: 'GET', path: '/test.txt', headers: { host, range: 'bytes=0-9' }, payloadHash: EMPTY_SHA256 });
  assert.equal(s.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.match(s.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20130524\/us-east-1\/s3\/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8/);
});

test('PUT object (path needs encoding, extra signed headers)', () => {
  const s = signV4({
    ...base,
    method: 'PUT',
    path: encodePath('/test$file.text'),
    headers: { host, date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
    payloadHash: '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072',
  });
  assert.equal(s.signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
});

test('GET bucket lifecycle (query parameter without a value)', () => {
  const s = signV4({ ...base, method: 'GET', path: '/', query: [['lifecycle', '']], headers: { host }, payloadHash: EMPTY_SHA256 });
  assert.equal(s.signature, 'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543');
});

test('GET bucket (list objects, sorted query)', () => {
  const s = signV4({ ...base, method: 'GET', path: '/', query: [['prefix', 'J'], ['max-keys', '2']], headers: { host }, payloadHash: EMPTY_SHA256 });
  assert.equal(s.signature, '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
});
