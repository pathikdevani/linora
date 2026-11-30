// Projects (tenants), members (roles) and the project audit log. Membership changes NOTIFY linora_auth so the
// realtime tier closes or downgrades sockets and other API replicas drop cached roles (ADR 0011).

import type { AuthEvent, Queryable } from '@linorahq/server-common';
import type { Role } from '@linorahq/shared';
import { writeAudit } from '../audit.ts';
import { grantOf, principalOf, type App, type Handlers } from '../context.ts';
import { applyAuthEvent, notifyAuth } from '../events.ts';
import { fail } from '../http.ts';

/** Response caps for list routes that the contract does not page (documented in api.md). */
export const MAX_LIST_PROJECTS = 1000;
export const MAX_LIST_MEMBERS = 5000;
const AUDIT_PAGE = 100;

type ProjectRow = { id: string; name: string; role: Role; createdAt: Date; updatedAt: Date };
const projectDto = (r: ProjectRow) => ({ id: r.id, name: r.name, role: r.role, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() });

type MemberRow = { id: string; email: string; name: string; role: Role; addedAt: Date };
const memberDto = (r: MemberRow) => ({ user: { id: r.id, email: r.email, name: r.name }, role: r.role, addedAt: r.addedAt.toISOString() });

function emit(app: App, events: AuthEvent[]): void {
  for (const e of events) applyAuthEvent(e, app.creds, app.access);
}

/** Locks the project row and returns the number of owners (serializes last-owner checks). */
async function lockOwners(tx: Queryable, projectId: string): Promise<number> {
  const locked = await tx`select id from projects where id = ${projectId} and deleted_at is null for update`;
  if (!locked.length) throw fail.notFound();
  const [o] = await tx<{ n: number }[]>`select count(*)::int as n from project_members where project_id = ${projectId} and role = 'owner'`;
  return o.n;
}

function encodeCursor(id: number): string {
  return Buffer.from(String(id)).toString('base64url');
}

function decodeCursor(c: string | undefined): number | null {
  if (c === undefined) return null;
  const n = Number(Buffer.from(c, 'base64url').toString('utf8'));
  if (!Number.isSafeInteger(n) || n <= 0) throw fail.badRequest('$.cursor: invalid cursor', { '$.cursor': 'invalid cursor' });
  return n;
}

export const projectHandlers: Handlers<'listProjects' | 'createProject' | 'updateProject' | 'deleteProject' | 'listMembers' | 'addMember' | 'updateMember' | 'removeMember' | 'listAudit'> = {
  async listProjects(ctx) {
    const p = principalOf(ctx);
    const sql = ctx.app.sql;
    const allow = p.projectIds.length ? sql`and pr.id = any(${p.projectIds as string[]}::uuid[])` : sql``;
    const rows = await sql<ProjectRow[]>`
      select pr.id, pr.name, m.role, pr.created_at as "createdAt", pr.updated_at as "updatedAt"
      from project_members m join projects pr on pr.id = m.project_id
      where m.user_id = ${p.user.id} and pr.deleted_at is null ${allow}
      order by pr.updated_at desc limit ${MAX_LIST_PROJECTS}`;
    return rows.map(projectDto);
  },

  async createProject(ctx) {
    const p = principalOf(ctx);
    if (p.projectIds.length) throw fail.forbidden('a project-restricted token cannot create projects');
    const row = await ctx.app.sql.begin(async (tx) => {
      const [r] = await tx<ProjectRow[]>`insert into projects (name, created_by) values (${ctx.body.name}, ${p.user.id})
        returning id, name, 'owner'::project_role as role, created_at as "createdAt", updated_at as "updatedAt"`;
      await tx`insert into project_members (project_id, user_id, role, added_by) values (${r.id}, ${p.user.id}, 'owner', ${p.user.id})`;
      await writeAudit(tx, { projectId: r.id, actorId: p.user.id, action: 'project.create', target: r.id, detail: { name: r.name }, ip: ctx.ip });
      return r;
    });
    return projectDto(row);
  },

  async updateProject(ctx) {
    const { projectId, role } = grantOf(ctx);
    const name = ctx.body.name ?? null;
    const [r] = await ctx.app.sql<ProjectRow[]>`
      update projects set name = coalesce(${name}, name), updated_at = now() where id = ${projectId} and deleted_at is null
      returning id, name, ${role}::project_role as role, created_at as "createdAt", updated_at as "updatedAt"`;
    if (!r) throw fail.notFound();
    return projectDto(r);
  },

  async deleteProject(ctx) {
    const p = principalOf(ctx);
    const { projectId } = grantOf(ctx);
    const e: AuthEvent = { kind: 'project_deleted', projectId };
    await ctx.app.sql.begin(async (tx) => {
      const r = await tx`update projects set deleted_at = now() where id = ${projectId} and deleted_at is null returning id`;
      if (!r.length) throw fail.notFound();
      await writeAudit(tx, { projectId, actorId: p.user.id, action: 'project.delete', target: projectId, ip: ctx.ip });
      await notifyAuth(tx, e);
    });
    emit(ctx.app, [e]);
  },

  async listMembers(ctx) {
    const { projectId } = grantOf(ctx);
    const rows = await ctx.app.sql<MemberRow[]>`
      select u.id, u.email, u.name, m.role, m.added_at as "addedAt"
      from project_members m join users u on u.id = m.user_id
      where m.project_id = ${projectId} order by m.added_at, u.id limit ${MAX_LIST_MEMBERS}`;
    return rows.map(memberDto);
  },

  async addMember(ctx) {
    const p = principalOf(ctx);
    const { projectId } = grantOf(ctx);
    const { email, role } = ctx.body;
    // SR-19: adding by email reveals whether an account exists; cap the lookups per user (global buckets)
    const wait = ctx.app.limits.memberLookup.take(p.user.id, ctx.now);
    if (wait > 0) throw fail.rateLimited(wait);
    const [row, e] = await ctx.app.sql.begin(async (tx): Promise<[MemberRow, AuthEvent]> => {
      const [u] = await tx<{ id: string }[]>`select id from users where email = ${email.trim()}::citext and disabled_at is null`;
      if (!u) throw fail.notFound('no account with that email');
      const [m] = await tx<MemberRow[]>`
        with ins as (
          insert into project_members (project_id, user_id, role, added_by) values (${projectId}, ${u.id}, ${role}, ${p.user.id})
          on conflict do nothing returning user_id, role, added_at)
        select users.id, users.email, users.name, ins.role, ins.added_at as "addedAt" from ins join users on users.id = ins.user_id`;
      if (!m) throw fail.conflict('already a member');
      await writeAudit(tx, { projectId, actorId: p.user.id, action: 'member.add', target: u.id, detail: { role }, ip: ctx.ip });
      const ev: AuthEvent = { kind: 'member_added', userId: u.id, projectId, role };
      await notifyAuth(tx, ev);
      return [m, ev];
    });
    emit(ctx.app, [e]);
    return memberDto(row);
  },

  async updateMember(ctx) {
    const p = principalOf(ctx);
    const { projectId } = grantOf(ctx);
    const userId = ctx.params.userId;
    const { role } = ctx.body;
    const [row, e] = await ctx.app.sql.begin(async (tx): Promise<[MemberRow, AuthEvent | null]> => {
      const owners = await lockOwners(tx, projectId);
      const [cur] = await tx<{ role: Role }[]>`select role from project_members where project_id = ${projectId} and user_id = ${userId}`;
      if (!cur) throw fail.notFound();
      if (cur.role === 'owner' && role !== 'owner' && owners <= 1) throw fail.conflict('a project needs at least one owner');
      const [m] = await tx<MemberRow[]>`
        with up as (update project_members set role = ${role} where project_id = ${projectId} and user_id = ${userId} returning user_id, role, added_at)
        select users.id, users.email, users.name, up.role, up.added_at as "addedAt" from up join users on users.id = up.user_id`;
      if (cur.role === role) return [m, null];
      await writeAudit(tx, { projectId, actorId: p.user.id, action: 'member.role', target: userId, detail: { from: cur.role, to: role }, ip: ctx.ip });
      const ev: AuthEvent = { kind: 'role_changed', userId, projectId, role };
      await notifyAuth(tx, ev);
      return [m, ev];
    });
    if (e) emit(ctx.app, [e]);
    return memberDto(row);
  },

  async removeMember(ctx) {
    const p = principalOf(ctx);
    const { projectId } = grantOf(ctx);
    const userId = ctx.params.userId;
    const e: AuthEvent = { kind: 'member_removed', userId, projectId };
    await ctx.app.sql.begin(async (tx) => {
      const owners = await lockOwners(tx, projectId);
      const [cur] = await tx<{ role: Role }[]>`delete from project_members where project_id = ${projectId} and user_id = ${userId} returning role`;
      if (!cur) throw fail.notFound();
      if (cur.role === 'owner' && owners <= 1) throw fail.conflict('a project needs at least one owner');
      await writeAudit(tx, { projectId, actorId: p.user.id, action: 'member.remove', target: userId, detail: { role: cur.role }, ip: ctx.ip });
      await notifyAuth(tx, e);
    });
    emit(ctx.app, [e]);
  },

  async listAudit(ctx) {
    const { projectId } = grantOf(ctx);
    const sql = ctx.app.sql;
    const before = decodeCursor(ctx.query.cursor);
    const rows = await sql<{ id: string; at: Date; actor: string | null; action: string; target: string | null; detail: Record<string, unknown> }[]>`
      select id, at, actor_id as actor, action, target, detail from audit_log
      where project_id = ${projectId} ${before !== null ? sql`and id < ${before}` : sql``}
      order by id desc limit ${AUDIT_PAGE + 1}`;
    const more = rows.length > AUDIT_PAGE;
    const page = more ? rows.slice(0, AUDIT_PAGE) : rows;
    const entries = page.map((r) => ({ id: Number(r.id), at: r.at.toISOString(), actor: r.actor, action: r.action, target: r.target, detail: r.detail }));
    return { entries, nextCursor: more ? encodeCursor(entries[entries.length - 1].id) : null };
  },
};
