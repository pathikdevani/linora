// SVG -> PNG in a child process with hard caps (SR-08, ADR 0704). Why a process and not a worker thread:
// resvg is native code that neither AbortSignal nor Worker.terminate() can stop mid-render, its memory is
// outside V8's heap limits, and creating a Worker after the linear-regex V8 flag is set crashes V8 (regex.ts).
// A child process can be SIGKILLed at the deadline, watches its own RSS, and runs with an empty environment
// (no DATABASE_URL, no token keys). One child per doc worker, one job at a time (render.ts holds the slot),
// spawned on first use and stopped after `idleMs` without renders (~45 MB while alive).

import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export class RasterError extends Error {
  readonly kind: 'timeout' | 'memory' | 'crash' | 'render';
  constructor(kind: RasterError['kind'], message: string) {
    super(message);
    this.name = 'RasterError';
    this.kind = kind;
  }
}

export interface RasterOptions {
  /** The child exits when its RSS passes this (LINORA_DOCWORKER_RASTER_RSS_LIMIT). */
  rssLimitBytes: number;
  /** V8 old-space cap of the child, MiB (the SVG string and PNG buffer live there). */
  heapMb: number;
  /** Stop the idle child after this long. */
  idleMs: number;
}

export interface RasterOut {
  png: Buffer;
  width: number;
  height: number;
}

interface Pending {
  id: number;
  /** The child running this job (a killed child's late 'exit' must not settle the next child's job). */
  child: ChildProcess;
  resolve: (o: RasterOut) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const CHILD = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './raster-child.ts' : './raster-child.js', import.meta.url));

/** The child's whole environment: nothing inherited, so no secret can leak into the renderer. */
export function rasterChildEnv(rssLimitBytes: number): Record<string, string> {
  return { LINORA_RASTER_RSS_LIMIT: String(rssLimitBytes), NODE_ENV: 'production' };
}

export class Rasterizer {
  readonly opts: RasterOptions;
  private child: ChildProcess | null = null;
  private pending: Pending | null = null;
  private idle: NodeJS.Timeout | null = null;
  private seq = 0;
  /** Children killed or lost (timeouts, memory cap, crashes): metric + tests. */
  kills = 0;
  spawns = 0;

  constructor(opts: RasterOptions) {
    this.opts = opts;
  }

  get running(): boolean {
    return this.child !== null;
  }

  private spawn(): ChildProcess {
    const c = fork(CHILD, [], {
      env: rasterChildEnv(this.opts.rssLimitBytes),
      execArgv: [`--max-old-space-size=${this.opts.heapMb}`],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    this.spawns++;
    c.on('message', (m: { id: number; ok: boolean; png?: Uint8Array; width?: number; height?: number; error?: string }) => {
      const p = this.pending;
      if (!p || p.child !== c || p.id !== m.id) return;
      this.settle();
      if (m.ok) p.resolve({ png: Buffer.from(m.png!.buffer, m.png!.byteOffset, m.png!.byteLength), width: m.width!, height: m.height! });
      else p.reject(new RasterError('render', m.error ?? 'render failed'));
    });
    c.on('exit', (code, signal) => {
      if (this.child === c) this.child = null;
      const p = this.pending;
      if (!p || p.child !== c) return;
      this.settle();
      this.kills++;
      // a SIGKILL the parent did not send (timeouts clear `pending` first): the child's RSS watchdog or the OOM killer
      p.reject(signal === 'SIGKILL' ? new RasterError('memory', 'render exceeded its memory cap') : new RasterError('crash', `renderer exited (${signal ?? code})`));
    });
    c.on('error', () => {
      // spawn/IPC failure: 'exit' follows and rejects the pending job
    });
    return c;
  }

  private settle(): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
    this.armIdle();
  }

  private armIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), this.opts.idleMs);
    this.idle.unref();
  }

  /** Renders one SVG; the caller serializes calls (one at a time). */
  render(svg: string, width: number, fonts: readonly string[], timeoutMs: number): Promise<RasterOut> {
    if (this.pending) return Promise.reject(new Error('Rasterizer.render is one job at a time'));
    if (this.idle) clearTimeout(this.idle);
    const child = (this.child ??= this.spawn());
    const id = ++this.seq;
    return new Promise<RasterOut>((resolve, reject) => {
      const timer = setTimeout(() => {
        // hard cap: the native render cannot be interrupted, so the whole process goes
        this.pending = null;
        this.kills++;
        if (this.child === child) this.child = null;
        child.kill('SIGKILL');
        this.armIdle();
        reject(new RasterError('timeout', 'render took too long'));
      }, timeoutMs);
      this.pending = { id, child, resolve, reject, timer };
      child.send({ id, svg, width, fonts });
    });
  }

  /** Stops the child (idle timeout, shutdown). */
  stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null) c.kill('SIGKILL');
  }
}
