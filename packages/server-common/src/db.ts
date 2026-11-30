// Postgres pool factory (postgres.js; ADR 0009 kept part, ADR 0010 pool budgets).
// Pools are small and per purpose, never one connection per user:
//   realtime: max 1 per owner thread (+1 LISTEN), API: 10-20, doc workers: 2-4, compactor: 1.
// Parameterized SQL only: use the tagged template (sql`... ${value}`); `unsafe` is for migrations.

import postgres from 'postgres';
import type { Logger } from './log.ts';

export type Sql = postgres.Sql;
export type TransactionSql = postgres.TransactionSql;
/** Anything that runs tagged-template queries: a pool or a transaction (helpers used in and out of transactions). */
export type Queryable = postgres.ISql;

export interface PoolOptions {
  /** DATABASE_URL. sslmode in the URL is honoured (production: private network or TLS). */
  url: string;
  /** Shown as application_name in pg_stat_activity ("api", "realtime.owner0", ...). */
  name: string;
  /** Max connections (default 10). */
  max?: number;
  /** Seconds before an idle connection closes (default 30). */
  idleTimeoutS?: number;
  /** Seconds to establish a connection (default 10). */
  connectTimeoutS?: number;
  /** Server-side statement_timeout in ms (default: server default). */
  statementTimeoutMs?: number;
  /** Server notices go to debug logs; dropped when absent. */
  log?: Logger;
}

export function createPool(opts: PoolOptions): Sql {
  const log = opts.log;
  const connection: Record<string, string | number> = { application_name: opts.name };
  if (opts.statementTimeoutMs !== undefined) connection.statement_timeout = opts.statementTimeoutMs;
  return postgres(opts.url, {
    max: opts.max ?? 10,
    idle_timeout: opts.idleTimeoutS ?? 30,
    connect_timeout: opts.connectTimeoutS ?? 10,
    connection,
    onnotice: log ? (n) => log.debug('pg notice', { severity: n.severity, code: n.code, message: n.message }) : false,
  });
}
