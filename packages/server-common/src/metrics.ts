// Minimal Prometheus metrics registry (text exposition format 0.0.4), zero dependencies.
// Hot-path updates are a field increment on a pre-created object: create every metric (and label set)
// at startup, keep the reference, and never look metrics up by name per event.

export type Labels = Readonly<Record<string, string>>;
type Kind = 'counter' | 'gauge' | 'histogram';

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function labelText(labels: Labels | undefined, extra?: string): string {
  const parts: string[] = [];
  if (labels) {
    for (const k of Object.keys(labels).sort()) {
      if (!LABEL_RE.test(k) || k.startsWith('__')) throw new Error(`invalid label name "${k}"`);
      parts.push(`${k}="${labels[k].replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')}"`);
    }
  }
  if (extra) parts.push(extra);
  return parts.length ? `{${parts.join(',')}}` : '';
}

function num(v: number): string {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return '+Inf';
  if (v === -Infinity) return '-Inf';
  return String(v);
}

export class Counter {
  value = 0;
  inc(n = 1): void {
    this.value += n;
  }
}

export class Gauge {
  value = 0;
  set(v: number): void {
    this.value = v;
  }
  inc(n = 1): void {
    this.value += n;
  }
  dec(n = 1): void {
    this.value -= n;
  }
}

export class Histogram {
  readonly buckets: Float64Array;
  /** Non-cumulative counts per bucket; the last slot is +Inf. */
  readonly counts: Float64Array;
  sum = 0;
  count = 0;
  constructor(buckets: readonly number[]) {
    const b = [...buckets].sort((x, y) => x - y);
    if (!b.length || b.some((v, i) => !Number.isFinite(v) || (i > 0 && v === b[i - 1]))) throw new Error('histogram buckets must be finite and distinct');
    this.buckets = Float64Array.from(b);
    this.counts = new Float64Array(b.length + 1);
  }
  observe(v: number): void {
    const b = this.buckets;
    let i = 0;
    while (i < b.length && v > b[i]) i++;
    this.counts[i]++;
    this.sum += v;
    this.count++;
  }
}

/** Default latency buckets in milliseconds. */
export const MS_BUCKETS: readonly number[] = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 5000];

interface Series {
  labels: string;
  metric: Counter | Gauge | Histogram | (() => number);
}

interface Family {
  kind: Kind;
  help: string;
  series: Series[];
}

export class MetricsRegistry {
  private readonly families = new Map<string, Family>();

  counter(name: string, help: string, labels?: Labels): Counter {
    return this.add(name, help, 'counter', labels, new Counter());
  }

  gauge(name: string, help: string, labels?: Labels): Gauge {
    return this.add(name, help, 'gauge', labels, new Gauge());
  }

  /** A gauge read at scrape time (memory, queue lengths): no per-event cost at all. */
  gaugeFn(name: string, help: string, read: () => number, labels?: Labels): void {
    this.add(name, help, 'gauge', labels, read);
  }

  histogram(name: string, help: string, buckets: readonly number[] = MS_BUCKETS, labels?: Labels): Histogram {
    return this.add(name, help, 'histogram', labels, new Histogram(buckets));
  }

  private add<M extends Series['metric']>(name: string, help: string, kind: Kind, labels: Labels | undefined, metric: M): M {
    if (!NAME_RE.test(name)) throw new Error(`invalid metric name "${name}"`);
    const lt = labelText(labels);
    let fam = this.families.get(name);
    if (!fam) this.families.set(name, (fam = { kind, help, series: [] }));
    else if (fam.kind !== kind) throw new Error(`metric "${name}" already registered as ${fam.kind}`);
    if (fam.series.some((s) => s.labels === lt)) throw new Error(`metric "${name}${lt}" already registered`);
    fam.series.push({ labels: lt, metric });
    return metric;
  }

  /** Text exposition for GET /metrics (Content-Type: text/plain; version=0.0.4). */
  render(): string {
    const out: string[] = [];
    for (const [name, fam] of this.families) {
      out.push(`# HELP ${name} ${fam.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}`, `# TYPE ${name} ${fam.kind}`);
      for (const s of fam.series) {
        const m = s.metric;
        if (m instanceof Histogram) {
          const inner = s.labels ? s.labels.slice(1, -1) : '';
          let cum = 0;
          for (let i = 0; i <= m.buckets.length; i++) {
            cum += m.counts[i];
            const le = `le="${i < m.buckets.length ? num(m.buckets[i]) : '+Inf'}"`;
            out.push(`${name}_bucket{${inner ? inner + ',' : ''}${le}} ${cum}`);
          }
          out.push(`${name}_sum${s.labels} ${num(m.sum)}`, `${name}_count${s.labels} ${m.count}`);
        } else {
          let v: number;
          try {
            v = typeof m === 'function' ? m() : m.value;
          } catch {
            v = NaN;
          }
          out.push(`${name}${s.labels} ${num(v)}`);
        }
      }
    }
    return out.join('\n') + '\n';
  }
}

/** Process-level gauges every tier exposes (RSS, heap, external/ArrayBuffer memory, uptime). */
export function registerProcessMetrics(reg: MetricsRegistry): void {
  reg.gaugeFn('process_resident_memory_bytes', 'Resident set size in bytes.', () => process.memoryUsage.rss());
  reg.gaugeFn('nodejs_heap_used_bytes', 'V8 heap used in bytes.', () => process.memoryUsage().heapUsed);
  reg.gaugeFn('nodejs_external_memory_bytes', 'Memory of C++ objects bound to JS (incl. ArrayBuffers) in bytes.', () => process.memoryUsage().external);
  reg.gaugeFn('nodejs_array_buffers_bytes', 'ArrayBuffer and SharedArrayBuffer memory in bytes.', () => process.memoryUsage().arrayBuffers);
  reg.gaugeFn('process_uptime_seconds', 'Process uptime in seconds.', () => process.uptime());
}
