// argon2id password hashing with Node's built-in crypto.argon2 (ADR 0023: m=64 MiB, t=3, p=1, 16-byte
// salt, PHC string). Each hash holds 64 MiB for ~70 ms on the libuv pool, so concurrency is capped and
// the wait queue is bounded: a login storm costs at most concurrency x 64 MiB and then gets 503s.

import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { fail } from '../http.ts';

export interface Argon2Params {
  /** KiB. */
  memory: number;
  passes: number;
  parallelism: number;
  tagLength: number;
}

export const ARGON2_PARAMS: Argon2Params = { memory: 64 * 1024, passes: 3, parallelism: 1, tagLength: 32 };

const PHC_RE = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,3}),p=(\d{1,3})\$([A-Za-z0-9+/]{16,88})\$([A-Za-z0-9+/]{16,88})$/;
const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');

function compute(password: string, salt: Buffer, p: Argon2Params): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: password, nonce: salt, memory: p.memory, passes: p.passes, parallelism: p.parallelism, tagLength: p.tagLength }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

export class PasswordHasher {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly params: Argon2Params;
  private readonly concurrency: number;
  private readonly maxQueue: number;
  /** Hash of a random password, verified against when the account does not exist (equal timing). */
  private dummy: Promise<string> | null = null;

  constructor(opts: { concurrency: number; maxQueue: number; params?: Argon2Params }) {
    this.params = opts.params ?? ARGON2_PARAMS;
    this.concurrency = opts.concurrency;
    this.maxQueue = opts.maxQueue;
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      if (this.waiting.length >= this.maxQueue) throw fail.unavailable('too many sign-ins in progress, retry shortly', 2);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  hash(password: string): Promise<string> {
    return this.run(async () => {
      const salt = randomBytes(16);
      const p = this.params;
      const tag = await compute(password, salt, p);
      return `$argon2id$v=19$m=${p.memory},t=${p.passes},p=${p.parallelism}$${b64(salt)}$${b64(tag)}`;
    });
  }

  /** Constant-time verify against a PHC string; parameters come from the string (old hashes keep working). */
  verify(phc: string, password: string): Promise<boolean> {
    const m = PHC_RE.exec(phc);
    if (!m) return Promise.resolve(false);
    const p: Argon2Params = { memory: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]), tagLength: 0 };
    const salt = Buffer.from(m[4], 'base64');
    const expected = Buffer.from(m[5], 'base64');
    p.tagLength = expected.length;
    if (p.memory > 1024 * 1024 || p.passes < 1 || p.parallelism < 1 || expected.length < 16) return Promise.resolve(false);
    return this.run(async () => {
      const got = await compute(password, salt, p);
      return got.length === expected.length && timingSafeEqual(got, expected);
    });
  }

  /** Spends the same work as a real verify, for unknown accounts (no user-enumeration by timing). */
  async verifyDummy(password: string): Promise<false> {
    this.dummy ??= this.hash(randomBytes(16).toString('base64url'));
    await this.verify(await this.dummy, password);
    return false;
  }

  /** True when a hash was made with weaker parameters than the current ones (rehash on next login). */
  needsRehash(phc: string): boolean {
    const m = PHC_RE.exec(phc);
    return !m || Number(m[1]) < this.params.memory || Number(m[2]) < this.params.passes;
  }
}
