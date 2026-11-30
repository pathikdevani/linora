// JSON-lines logger for server tiers: one object per line on stdout, cheap when a level is disabled.
// Values under sensitive keys (tokens, passwords, cookies, secrets) are redacted (ADR 0023).

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error', 'silent'];
const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export type LogFields = Record<string, unknown>;

export interface Logger {
  readonly level: LogLevel;
  enabled(level: Exclude<LogLevel, 'silent'>): boolean;
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** Same sink and level, with extra fields on every line. */
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  /** Tier or component name ("api", "realtime.owner"). */
  name: string;
  level?: LogLevel;
  /** Fields added to every line. */
  base?: LogFields;
  /** Line sink (without the trailing newline handled by the default). Defaults to process.stdout. */
  write?: (line: string) => void;
  now?: () => number;
}

const REDACT = new Set(['token', 'password', 'passwordhash', 'password_hash', 'authorization', 'cookie', 'secret', 'csrf', 'apikey', 'api_key', 'pat']);

function replacer(key: string, value: unknown): unknown {
  if (key && REDACT.has(key.toLowerCase())) return '[redacted]';
  if (value instanceof Error) {
    const e = value as Error & { code?: unknown };
    return { name: e.name, message: e.message, code: e.code, stack: e.stack };
  }
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/** Serializes fields as the inside of a JSON object ("a":1,"b":2), or '' when empty/unserializable. */
function fieldsJson(fields: LogFields | undefined): string {
  if (!fields) return '';
  let s: string;
  try {
    s = JSON.stringify(fields, replacer);
  } catch {
    s = JSON.stringify({ logError: 'unserializable fields' });
  }
  return s.length > 2 ? s.slice(1, -1) : '';
}

export function createLogger(opts: LoggerOptions): Logger {
  const write = opts.write ?? ((line: string) => void process.stdout.write(line + '\n'));
  return make(opts.name, opts.level ?? 'info', fieldsJson(opts.base), write, opts.now ?? Date.now);
}

function make(name: string, level: LogLevel, base: string, write: (line: string) => void, now: () => number): Logger {
  const min = RANK[level];
  const head = `"name":${JSON.stringify(name)}`;
  const emit = (lvl: Exclude<LogLevel, 'silent'>, msg: string, fields?: LogFields) => {
    if (RANK[lvl] < min) return;
    const f = fieldsJson(fields);
    write(`{"t":"${new Date(now()).toISOString()}","level":"${lvl}",${head},"msg":${JSON.stringify(msg)}${base ? ',' + base : ''}${f ? ',' + f : ''}}`);
  };
  return {
    level,
    enabled: (lvl) => RANK[lvl] >= min,
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (fields) => {
      const f = fieldsJson(fields);
      return make(name, level, base && f ? `${base},${f}` : base || f, write, now);
    },
  };
}
