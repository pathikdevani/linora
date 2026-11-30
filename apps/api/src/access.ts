// Tenant isolation (ADR 0011): the caller's role comes only from project membership, resolved from the
// path's projectId or fileId (-> project). Ids in paths never grant access by themselves.
// Cached per replica for cacheTtlMs; linora_auth events (member_*, role_changed, *_deleted) drop entries
// early on every replica, and a LISTEN reconnect clears everything.

import type { Role } from '@linorahq/shared';
import type { Sql } from '@linorahq/server-common';
import { TtlCache } from './ratelimit.ts';

export class Access {
  private readonly sql: Sql;
  /** `${userId}|${projectId}` -> role, or null for "not a member / project gone". */
  private readonly roles: TtlCache<Role | null>;
  /** fileId -> projectId, or null for "no such live file". */
  private readonly files: TtlCache<string | null>;
  /** pageId -> fileId (live pages only; pages never move between files). */
  private readonly pages: TtlCache<string>;

  constructor(sql: Sql, ttlMs: number, max: number) {
    this.sql = sql;
    this.roles = new TtlCache(ttlMs, max);
    this.files = new TtlCache(ttlMs, max);
    this.pages = new TtlCache(ttlMs, max);
  }

  async projectRole(userId: string, projectId: string, now: number): Promise<Role | null> {
    const key = `${userId}|${projectId}`;
    const hit = this.roles.get(key, now);
    if (hit !== undefined) return hit;
    const [row] = await this.sql<{ role: Role }[]>`
      select m.role from project_members m join projects p on p.id = m.project_id
      where m.project_id = ${projectId} and m.user_id = ${userId} and p.deleted_at is null`;
    const role = row?.role ?? null;
    this.roles.set(key, role, now);
    return role;
  }

  async fileProject(fileId: string, now: number): Promise<string | null> {
    const hit = this.files.get(fileId, now);
    if (hit !== undefined) return hit;
    const [row] = await this.sql<{ projectId: string }[]>`select project_id as "projectId" from files where id = ${fileId} and deleted_at is null`;
    const pid = row?.projectId ?? null;
    this.files.set(fileId, pid, now);
    return pid;
  }

  /** True when the page is live and belongs to the file (ops forwarding hot path: cached). */
  async pageInFile(pageId: string, fileId: string, now: number): Promise<boolean> {
    const hit = this.pages.get(pageId, now);
    if (hit !== undefined) return hit === fileId;
    const [row] = await this.sql<{ fileId: string }[]>`select file_id as "fileId" from pages where id = ${pageId} and deleted_at is null`;
    if (!row) return false;
    this.pages.set(pageId, row.fileId, now);
    return row.fileId === fileId;
  }

  // ------------------------------------------------------------ invalidation

  pageDeleted(pageId: string): void {
    this.pages.delete(pageId);
  }

  memberChanged(userId: string, projectId: string): void {
    this.roles.delete(`${userId}|${projectId}`);
  }

  projectDeleted(projectId: string): void {
    const suffix = `|${projectId}`;
    this.roles.deleteWhere((k) => k.endsWith(suffix));
    this.files.deleteWhere((_, pid) => pid === projectId);
  }

  fileDeleted(fileId: string): void {
    this.files.delete(fileId);
  }

  clear(): void {
    this.roles.clear();
    this.files.clear();
    this.pages.clear();
  }
}
