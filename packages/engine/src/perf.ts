/** Rolling frame statistics for rendered frames (the editor only renders when something changed). */
export class Perf {
  private stamps: number[] = [];
  cpuMs = 0;
  lastCpu = 0;
  lastFrame = -1e9;

  frame(t: number, cpu: number) {
    this.stamps.push(t);
    while (this.stamps.length && t - this.stamps[0] > 1000) this.stamps.shift();
    this.cpuMs = this.cpuMs ? this.cpuMs * 0.85 + cpu * 0.15 : cpu;
    this.lastCpu = cpu;
    this.lastFrame = t;
  }

  /** Frames rendered in the last second, or 0 when idle. */
  fps(now: number): number {
    if (now - this.lastFrame > 400) return 0;
    let n = 0;
    for (const s of this.stamps) if (now - s <= 1000) n++;
    return n;
  }
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

export function mean(values: number[]): number {
  if (!values.length) return 0;
  let t = 0;
  for (const v of values) t += v;
  return t / values.length;
}
