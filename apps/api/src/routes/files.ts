// Files and pages. A new file gets its first page and every new page an empty canonical snapshot (seq 0)
// in the same transaction, so every live page has a snapshot to load (persistence.md). Page and file
// metadata changes NOTIFY linora_file so the realtime tier pushes `file_event` to open sockets.

import { DOC_RULES_VERSION, MAX_PAGES_PER_FILE, type Role } from '@linorahq/shared';
import type { AuthEvent, Queryable } from '@linorahq/server-common';
import { writeAudit } from '../audit.ts';
import { grantOf, principalOf, type App, type Handlers } from '../context.ts';
import { pageKeyBetween } from '../doc-interop.ts';
import { applyAuthEvent, notifyAuth, notifyFile } from '../events.ts';
import { fail } from '../http.ts';

export const MAX_LIST_FILES = 1000;
const SNAPSHOT_FORMAT = 1;
const CODEC_GZIP = 1;

type FileRow = { id: string; projectId: string; name: string; createdAt: Date; updatedAt: Date };
const fileDto = (r: FileRow) => ({ id: r.id, projectId: r.projectId, name: r.name, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), thumbnailUrl: null });

type PageRow = { id: string; fileId: string; name: string; sortKey: string; seq: string; nodeCount: number };
const pageDto = (r: PageRow) => ({ id: r.id, fileId: r.fileId, name: r.name, sortKey: r.sortKey, seq: Number(r.seq), nodeCount: r.nodeCount });

type Tx = Queryable;

async function insertPage(app: App, tx: Tx, fileId: string, name: string, sortKey: string): Promise<PageRow> {
  const [pg] = await tx<PageRow[]>`insert into pages (file_id, name, sort_key) values (${fileId}, ${name}, ${sortKey})
    returning id, file_id as "fileId", name, sort_key as "sortKey", head_seq as seq, node_count as "nodeCount"`;
  const s = app.emptySnapshot;
  await tx`insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
    values (${pg.id}, 0, ${SNAPSHOT_FORMAT}, ${CODEC_GZIP}, ${DOC_RULES_VERSION}, 1, ${s.raw.length}, ${s.gz.length}, ${s.structGz.length}, null, ${s.hash})`;
  await tx`insert into page_snapshot_chunks (page_id, seq, part, idx, data) values (${pg.id}, 0, 0, 0, ${s.gz}), (${pg.id}, 0, 1, 0, ${s.structGz})`;
  return pg;
}

/** Locks the file row: serializes page-count and sort-key decisions per file. */
async function lockFile(tx: Tx, fileId: string): Promise<void> {
  const r = await tx`select id from files where id = ${fileId} and deleted_at is null for update`;
  if (!r.length) throw fail.notFound();
}

async function pageKey(tx: Tx, fileId: string, pageId: string): Promise<string> {
  const [r] = await tx<{ k: string }[]>`select sort_key as k from pages where id = ${pageId} and file_id = ${fileId} and deleted_at is null`;
  if (!r) throw fail.badRequest('$.afterPageId: no such page in this file', { '$.afterPageId': 'no such page in this file' });
  return r.k;
}

/** Key right after `afterKey` (null = first position), skipping `exclude` (the page being moved). */
async function keyAfter(tx: Tx, fileId: string, afterKey: string | null, exclude: string | null): Promise<string> {
  const ex = exclude ? tx`and id <> ${exclude}` : tx``;
  const [next] = afterKey === null
    ? await tx<{ k: string }[]>`select min(sort_key) as k from pages where file_id = ${fileId} and deleted_at is null ${ex}`
    : await tx<{ k: string }[]>`select min(sort_key) as k from pages where file_id = ${fileId} and deleted_at is null and sort_key > ${afterKey} ${ex}`;
  return pageKeyBetween(afterKey, next?.k ?? null);
}

export const fileHandlers: Handlers<'listFiles' | 'createFile' | 'getFile' | 'updateFile' | 'deleteFile' | 'allocClientId' | 'createPage' | 'updatePage' | 'deletePage'> = {
  async listFiles(ctx) {
    const { projectId } = grantOf(ctx);
    const rows = await ctx.app.sql<FileRow[]>`
      select id, project_id as "projectId", name, created_at as "createdAt", updated_at as "updatedAt"
      from files where project_id = ${projectId} and deleted_at is null order by updated_at desc limit ${MAX_LIST_FILES}`;
    return rows.map(fileDto);
  },

  async createFile(ctx) {
    const p = principalOf(ctx);
    const { projectId, role } = grantOf(ctx);
    const { app } = ctx;
    const [file, page] = await app.sql.begin(async (tx): Promise<[FileRow, PageRow]> => {
      const [f] = await tx<FileRow[]>`insert into files (project_id, name, created_by) values (${projectId}, ${ctx.body.name}, ${p.user.id})
        returning id, project_id as "projectId", name, created_at as "createdAt", updated_at as "updatedAt"`;
      const pg = await insertPage(app, tx, f.id, 'Page 1', pageKeyBetween(null, null));
      return [f, pg];
    });
    return { file: fileDto(file), role, pages: [pageDto(page)] };
  },

  async getFile(ctx) {
    const { role } = grantOf(ctx);
    const sql = ctx.app.sql;
    const fileId = ctx.params.fileId;
    const [[file], pages] = await Promise.all([
      sql<FileRow[]>`select id, project_id as "projectId", name, created_at as "createdAt", updated_at as "updatedAt" from files where id = ${fileId} and deleted_at is null`,
      sql<PageRow[]>`select id, file_id as "fileId", name, sort_key as "sortKey", head_seq as seq, node_count as "nodeCount"
        from pages where file_id = ${fileId} and deleted_at is null order by sort_key, id`,
    ]);
    if (!file) throw fail.notFound();
    return { file: fileDto(file), role: role as Role, pages: pages.map(pageDto) };
  },

  async updateFile(ctx) {
    const fileId = ctx.params.fileId;
    const name = ctx.body.name ?? null;
    const file = await ctx.app.sql.begin(async (tx) => {
      const [f] = await tx<FileRow[]>`update files set name = coalesce(${name}, name), updated_at = now() where id = ${fileId} and deleted_at is null
        returning id, project_id as "projectId", name, created_at as "createdAt", updated_at as "updatedAt"`;
      if (!f) throw fail.notFound();
      if (name !== null) await notifyFile(tx, { fileId, event: 'file_renamed' });
      return f;
    });
    return fileDto(file);
  },

  async deleteFile(ctx) {
    const p = principalOf(ctx);
    const { projectId } = grantOf(ctx);
    const fileId = ctx.params.fileId;
    const e: AuthEvent = { kind: 'file_deleted', projectId, fileId };
    await ctx.app.sql.begin(async (tx) => {
      const r = await tx`update files set deleted_at = now() where id = ${fileId} and deleted_at is null returning id`;
      if (!r.length) throw fail.notFound();
      await writeAudit(tx, { projectId, actorId: p.user.id, action: 'file.delete', target: fileId, ip: ctx.ip });
      await notifyAuth(tx, e);
    });
    applyAuthEvent(e, ctx.app.creds, ctx.app.access);
  },

  async allocClientId(ctx) {
    const p = principalOf(ctx);
    const g = grantOf(ctx);
    return ctx.app.realtime.allocClientId(p, { ...g, fileId: ctx.params.fileId });
  },

  async createPage(ctx) {
    const { app, body } = ctx;
    const fileId = ctx.params.fileId;
    const page = await app.sql.begin(async (tx) => {
      await lockFile(tx, fileId);
      const [c] = await tx<{ n: number; last: string | null }[]>`select count(*)::int as n, max(sort_key) as last from pages where file_id = ${fileId} and deleted_at is null`;
      if (c.n >= MAX_PAGES_PER_FILE) throw fail.conflict(`a file has at most ${MAX_PAGES_PER_FILE} pages`);
      const key = body.afterPageId ? await keyAfter(tx, fileId, await pageKey(tx, fileId, body.afterPageId), null) : pageKeyBetween(c.last, null);
      const pg = await insertPage(app, tx, fileId, body.name, key);
      await notifyFile(tx, { fileId, event: 'pages_changed' });
      return pg;
    });
    return pageDto(page);
  },

  async updatePage(ctx) {
    const { app, body } = ctx;
    const { fileId, pageId } = ctx.params;
    const page = await app.sql.begin(async (tx) => {
      await lockFile(tx, fileId);
      const cur = await pageKey(tx, fileId, pageId).catch(() => {
        throw fail.notFound();
      });
      let key = cur;
      if (body.afterPageId !== undefined) {
        if (body.afterPageId === pageId) throw fail.badRequest('$.afterPageId: a page cannot follow itself', { '$.afterPageId': 'a page cannot follow itself' });
        const after = body.afterPageId === null ? null : await pageKey(tx, fileId, body.afterPageId);
        key = await keyAfter(tx, fileId, after, pageId);
      }
      const [pg] = await tx<PageRow[]>`update pages set name = coalesce(${body.name ?? null}, name), sort_key = ${key}, updated_at = now()
        where id = ${pageId} and file_id = ${fileId} and deleted_at is null
        returning id, file_id as "fileId", name, sort_key as "sortKey", head_seq as seq, node_count as "nodeCount"`;
      await notifyFile(tx, { fileId, event: 'pages_changed' });
      return pg;
    });
    return pageDto(page);
  },

  async deletePage(ctx) {
    const p = principalOf(ctx);
    const { projectId } = grantOf(ctx);
    const { fileId, pageId } = ctx.params;
    await ctx.app.sql.begin(async (tx) => {
      await lockFile(tx, fileId);
      const [c] = await tx<{ n: number }[]>`select count(*)::int as n from pages where file_id = ${fileId} and deleted_at is null`;
      const r = await tx`update pages set deleted_at = now() where id = ${pageId} and file_id = ${fileId} and deleted_at is null returning id`;
      if (!r.length) throw fail.notFound();
      if (c.n <= 1) throw fail.conflict('a file keeps at least one page');
      await writeAudit(tx, { projectId, actorId: p.user.id, action: 'page.delete', target: pageId, detail: { fileId }, ip: ctx.ip });
      await notifyFile(tx, { fileId, event: 'pages_changed' });
    });
    ctx.app.access.pageDeleted(pageId);
  },
};
