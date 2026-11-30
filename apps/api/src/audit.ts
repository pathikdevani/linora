// Append-only audit log (ADR 0023 item 8): membership, role, token, deletion and login-failure events.
// Project events are readable by the project's owners (GET /v1/projects/:id/audit); user-level events
// (tokens, login failures) have project_id NULL.

import type { Logger, Queryable, Sql } from '@linorahq/server-common';

export type AuditAction =
  | 'project.create' | 'project.delete'
  | 'member.add' | 'member.role' | 'member.remove'
  | 'token.create' | 'token.revoke'
  | 'session.revoke' | 'session.revoke_others'
  | 'file.delete' | 'page.delete'
  | 'login.failed';

export interface AuditEntry {
  projectId: string | null;
  actorId: string | null;
  action: AuditAction;
  target: string | null;
  detail?: Record<string, unknown>;
  ip: string | null;
}

export async function writeAudit(tx: Queryable, e: AuditEntry): Promise<void> {
  await tx`insert into audit_log (project_id, actor_id, action, target, detail, ip)
    values (${e.projectId}, ${e.actorId}, ${e.action}, ${e.target}, ${tx.json((e.detail ?? {}) as Parameters<Queryable['json']>[0])}, ${e.ip})`;
}

interface FailWindow {
  userId: string | null;
  email: string;
  ip: string;
  /** Failures not yet written. */
  pending: number;
  windowStart: number;
}

/**
 * Rate-aggregated login failures: the first failure per (email, ip) in a window is written at once,
 * later ones in the same window are counted and written as one row (`count`) when the window closes.
 * A password-spraying burst therefore costs a handful of rows, not one per attempt. Bounded memory.
 */
export class LoginFailures {
  private readonly windows = new Map<string, FailWindow>();
  private readonly sql: Sql;
  private readonly log: Logger;
  private readonly windowMs: number;
  private readonly max: number;

  constructor(sql: Sql, log: Logger, windowMs = 60_000, max = 10_000) {
    this.sql = sql;
    this.log = log;
    this.windowMs = windowMs;
    this.max = max;
  }

  /** Records a failure; resolves once the first row of a window is written. */
  async record(email: string, userId: string | null, ip: string, now: number): Promise<void> {
    const key = `${email}|${ip}`;
    const w = this.windows.get(key);
    if (w && now - w.windowStart < this.windowMs) {
      w.pending++;
      return;
    }
    if (w) this.windows.delete(key);
    if (this.windows.size >= this.max) await this.flush(Infinity);
    this.windows.set(key, { userId, email, ip, pending: 0, windowStart: now });
    if (w && w.pending > 0) await this.write(w, w.pending);
    await this.write({ userId, email, ip, pending: 0, windowStart: now }, 1);
  }

  /** Writes aggregated rows for windows older than `windowMs` (all windows with `now = Infinity`). */
  async flush(now: number): Promise<void> {
    const due: FailWindow[] = [];
    for (const [k, w] of this.windows) {
      if (now - w.windowStart >= this.windowMs) {
        this.windows.delete(k);
        if (w.pending > 0) due.push(w);
      }
    }
    for (const w of due) await this.write(w, w.pending);
  }

  private async write(w: FailWindow, count: number): Promise<void> {
    try {
      await writeAudit(this.sql, { projectId: null, actorId: w.userId, action: 'login.failed', target: w.email, detail: { count }, ip: w.ip });
    } catch (err) {
      this.log.error('audit write failed', { err, action: 'login.failed' });
    }
  }
}
