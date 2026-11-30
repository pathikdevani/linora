#!/usr/bin/env node
// Dependency licence gate (ADR 0907): every package in package-lock.json, for every
// platform, must declare a licence from ALLOWED. Copyleft (GPL, LGPL, AGPL, SSPL, ...), proprietary, missing and
// unrecognised licences fail. Reads only the lockfile, so it needs no install and no dependency. `npm run
// check:licenses` (part of `npm run check`, so CI runs it). Prints a summary by licence; exits 1 with the offenders.
// A new licence is a reviewed change to ALLOWED; a single package that needs an exception goes in EXCEPTIONS with
// its exact version and the reason.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Permissive or file-level copyleft licences compatible with shipping Linora under Apache-2.0 (ADR 0027). */
export const ALLOWED = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Apache-2.0', 'MPL-2.0', 'Unlicense']);

/** `name@version` -> why it is acceptable despite its licence. Empty today. */
export const EXCEPTIONS = new Map();

const COPYLEFT = /\b(?:A?GPL|LGPL|SSPL|EUPL|OSL|CPAL|CC-BY-(?:NC|SA|ND))/i;

/**
 * Verdict for one SPDX expression: `ok`, or why not. `A OR B` passes when either side does, `A AND B` when both
 * do; `WITH` exceptions are judged by their base licence. The npm legacy object form ({ type }) is accepted.
 */
export function judge(license) {
  if (license && typeof license === 'object' && typeof license.type === 'string') license = license.type;
  if (typeof license !== 'string' || license.trim() === '') return 'no licence declared';
  const expr = license.trim();
  if (/^UNLICENSED$/i.test(expr)) return 'proprietary (UNLICENSED)';
  if (/^SEE LICEN[CS]E IN /i.test(expr)) return `custom licence file (${expr})`;
  const verdict = evaluate(expr);
  if (verdict === true) return 'ok';
  return COPYLEFT.test(expr) ? `copyleft licence ${expr}` : `licence not on the allow-list: ${expr}`;
}

function evaluate(expr) {
  const s = expr.trim();
  if (s.startsWith('(') && closingParen(s, 0) === s.length - 1) return evaluate(s.slice(1, -1));
  for (const op of [' OR ', ' AND ']) {
    const parts = splitTop(s, op);
    if (parts.length > 1) {
      const results = parts.map(evaluate);
      return op === ' OR ' ? results.some(Boolean) : results.every(Boolean);
    }
  }
  const base = s.split(/\s+WITH\s+/i)[0].replace(/\+$/, '').trim();
  return ALLOWED.has(base);
}

function closingParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

function splitTop(s, op) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    else if (depth === 0 && s.startsWith(op, i)) {
      parts.push(s.slice(start, i));
      start = i + op.length;
      i += op.length - 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** Every third-party package of a lockfile (v2/v3) with its verdict. Workspaces and links are ours: skipped. */
export function checkLockfile(lock) {
  const rows = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (path === '' || entry.link || !path.includes('node_modules/')) continue;
    const name = entry.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const id = `${name}@${entry.version}`;
    const license = typeof entry.license === 'object' && entry.license ? entry.license.type : entry.license;
    const exception = EXCEPTIONS.get(id);
    const verdict = exception ? 'ok' : judge(entry.license);
    rows.push({ path, id, license: license ?? '(none)', verdict, exception });
  }
  return rows;
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..');
  const file = process.argv[2] ?? join(root, 'package-lock.json');
  const rows = checkLockfile(JSON.parse(readFileSync(file, 'utf8')));
  if (rows.length === 0) {
    process.stderr.write(`check-licenses: no packages found in ${file}\n`);
    process.exit(1);
  }
  const counts = new Map();
  for (const r of rows) counts.set(r.license, (counts.get(r.license) ?? 0) + 1);
  const summary = [...counts].sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ');
  const bad = rows.filter((r) => r.verdict !== 'ok');
  if (bad.length) {
    process.stderr.write(`check-licenses: ${bad.length} of ${rows.length} packages fail (ADR 0907):\n`);
    for (const r of bad) process.stderr.write(`  ${r.id} (${r.path}): ${r.verdict}\n`);
    process.exit(1);
  }
  const exceptions = rows.filter((r) => r.exception).map((r) => `${r.id}: ${r.exception}`);
  process.stdout.write(`check-licenses: ${rows.length} packages ok (${summary})${exceptions.length ? `; exceptions: ${exceptions.join('; ')}` : ''}\n`);
}
