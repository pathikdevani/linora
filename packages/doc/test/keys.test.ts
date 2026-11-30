import assert from 'node:assert/strict';
import test from 'node:test';
import { idDeltaZigzag, idFromZigzag } from '../src/bytes.ts';
import { DIGITS, comparePacked, isValidKey, keyBetween, nKeysBetween, packKey, unpackKeyPrefix, writeSequentialKey } from '../src/keys.ts';
import { rng } from './helpers.ts';

test('keyBetween produces strictly ordered valid keys', () => {
  const r = rng(1);
  let keys = [keyBetween(null, null)];
  for (let i = 0; i < 3000; i++) {
    const at = Math.floor(r() * (keys.length + 1));
    const a = at > 0 ? keys[at - 1] : null;
    const b = at < keys.length ? keys[at] : null;
    const k = keyBetween(a, b);
    assert.ok(isValidKey(k), k);
    if (a !== null) assert.ok(a < k, `${a} < ${k}`);
    if (b !== null) assert.ok(k < b, `${k} < ${b}`);
    keys = [...keys.slice(0, at), k, ...keys.slice(at)];
  }
});

test('nKeysBetween spreads keys and keeps them short', () => {
  const ks = nKeysBetween('a0', 'a1', 1000);
  for (let i = 1; i < ks.length; i++) assert.ok(ks[i - 1] < ks[i]);
  assert.ok(ks[0] > 'a0' && ks[ks.length - 1] < 'a1');
  assert.ok(Math.max(...ks.map((k) => k.length)) <= 5);
  const before = nKeysBetween(null, 'a0', 50);
  for (let i = 1; i < before.length; i++) assert.ok(before[i - 1] < before[i]);
  assert.ok(before[before.length - 1] < 'a0');
});

test('sequential keys equal repeated appends and stay <= 5 chars for 5M siblings', () => {
  const buf = new Uint8Array(32);
  let k = keyBetween(null, null);
  for (let i = 0; i < 5000; i++) {
    const n = writeSequentialKey(i, buf, 0);
    assert.equal(String.fromCharCode(...buf.subarray(0, n)), k, `i=${i}`);
    k = keyBetween(k, null);
  }
  const n = writeSequentialKey(5_000_000, buf, 0);
  assert.ok(n <= 5);
  // ordering across head changes
  const s = (i: number) => String.fromCharCode(...buf.subarray(0, writeSequentialKey(i, buf, 0)));
  for (const i of [60, 61, 62, 63, 3905, 3906, 3907, 242233, 242234, 242235]) assert.ok(s(i) < s(i + 1), `${s(i)} < ${s(i + 1)}`);
});

test('key validation rules', () => {
  for (const ok of ['a0', 'a1V', 'b10', 'Zz', 'a0001V', 'z' + '1'.repeat(26)]) assert.ok(isValidKey(ok), ok);
  for (const bad of ['', 'a', 'a00', 'b1', '0', 'a0!', 'a0é', '﻿a0', 'A' + '0'.repeat(26), 'a' + '1'.repeat(300)]) assert.ok(!isValidKey(bad), JSON.stringify(bad));
});

test('packed keys compare like strings (prefix + long flag)', () => {
  const r = rng(7);
  const rand = () => {
    const len = 2 + Math.floor(r() * 14);
    let s = 'a';
    for (let i = 1; i < len; i++) s += DIGITS[Math.floor(r() * 62)];
    return s;
  };
  const pa = new Uint32Array(2);
  const pb = new Uint32Array(2);
  for (let i = 0; i < 20000; i++) {
    const a = rand();
    const b = r() < 0.2 ? a.slice(0, 2 + Math.floor(r() * (a.length - 1))) : rand();
    packKey(a, pa, 0);
    packKey(b, pb, 0);
    const c = comparePacked(pa[0], pa[1], pb[0], pb[1]);
    const s = a < b ? -1 : a > b ? 1 : 0;
    if (c !== 0) assert.equal(c, s, `${a} vs ${b}`);
    else assert.ok(a === b || (a.length > 10 && b.length > 10 && a.slice(0, 10) === b.slice(0, 10)), `${a} vs ${b}`);
    assert.equal(unpackKeyPrefix(pa[0], pa[1]), a.slice(0, 10));
  }
});

test('id delta zigzag is exact across the 53-bit range', () => {
  const r = rng(3);
  const vals = [0, 1, 2 ** 29, 2 ** 52 - 1, 2 ** 52, 2 ** 53 - 1, 2 ** 53 - 2, 123456789];
  for (let i = 0; i < 2000; i++) vals.push(Math.floor(r() * 2 ** 53));
  for (const a of vals) {
    for (const b of vals.slice(0, 40)) {
      const z = idDeltaZigzag(a, b);
      assert.ok(Number.isSafeInteger(z) && z >= 0, `${a} -> ${b}: ${z}`);
      assert.equal(idFromZigzag(a, z), b, `${a} -> ${b}`);
    }
  }
});
