// Navigation (list_projects, list_files, list_pages, open_page) and files/pages (create_file, create_page,
// update_page, delete_page). Projects/files/pages are shown with stable short handles (handles.ts).

import { DEFAULT_FIELDS, type ApiResponse, type FileDto, type PageDto } from '@linorahq/shared';
import { ToolError } from '../errors.ts';
import { fmtBounds, fmtTable } from '../format.ts';
import type { AgentSession } from '../session.ts';
import { str, num, type Args, type ToolOutput } from './common.ts';

const pageFile = new WeakMap<AgentSession, Map<string, string>>();
/** page -> file entries kept per session (oldest forgotten; list_pages re-learns them). */
const PAGE_FILES_MAX = 20_000;
function pageFiles(s: AgentSession): Map<string, string> {
  let m = pageFile.get(s);
  if (!m) pageFile.set(s, (m = new Map()));
  return m;
}

function rememberPages(s: AgentSession, fileId: string, pages: readonly PageDto[]) {
  const m = pageFiles(s);
  for (const p of pages) {
    s.handles.remember('page', p.id, p.name);
    m.delete(p.id);
    m.set(p.id, fileId);
  }
  while (m.size > PAGE_FILES_MAX) m.delete(m.keys().next().value!);
}

export async function resolveProject(s: AgentSession, input: unknown): Promise<string> {
  const v = str(input);
  if (!v) throw new ToolError('bad_args', 'projectId is required', 'list_projects shows project ids');
  const hit = s.handles.lookup('project', v);
  if (hit) return hit;
  const list = await s.api.call('listProjects');
  for (const p of list) s.handles.remember('project', p.id, p.name);
  const again = s.handles.lookup('project', v);
  if (!again) throw new ToolError('not_found', `no project "${v}"`, 'list_projects shows the projects this token can access');
  return again;
}

export async function resolveFile(s: AgentSession, input: unknown): Promise<string> {
  const v = str(input);
  if (!v) throw new ToolError('bad_args', 'fileId is required', 'list_files {projectId} shows file ids');
  const hit = s.handles.lookup('file', v);
  if (hit) return hit;
  // Unknown short id: search the projects this token can see (bounded).
  const projects = await s.api.call('listProjects');
  for (const p of projects.slice(0, 50)) {
    s.handles.remember('project', p.id, p.name);
    const files = await s.api.call('listFiles', { projectId: p.id });
    for (const f of files) s.handles.remember('file', f.id, f.name);
    const found = s.handles.lookup('file', v);
    if (found) return found;
  }
  throw new ToolError('not_found', `no file "${v}"`, 'list_files {projectId} shows file ids');
}

async function resolvePage(s: AgentSession, input: unknown): Promise<{ pageId: string; fileId: string }> {
  const v = str(input);
  if (!v) throw new ToolError('bad_args', 'pageId is required', 'list_pages {fileId} shows page ids');
  let id = s.handles.lookup('page', v);
  if (!id && s.page) {
    const f = await s.api.call('getFile', { fileId: s.page.fileId });
    rememberPages(s, f.file.id, f.pages);
    id = s.handles.lookup('page', v);
  }
  if (!id) throw new ToolError('not_found', `no page "${v}"`, 'call list_pages {fileId} first');
  const fileId = pageFiles(s).get(id) ?? (s.page?.pageId === id ? s.page.fileId : undefined);
  if (!fileId) throw new ToolError('not_found', `page "${v}" is not in a file listed in this session`, 'call list_pages {fileId} first');
  return { pageId: id, fileId };
}

// ---------------------------------------------------------------- navigation

export async function listProjects(s: AgentSession): Promise<ToolOutput> {
  const list = await s.api.call('listProjects');
  for (const p of list) s.handles.remember('project', p.id, p.name);
  const rows = list.map((p) => `${s.handles.short('project', p.id)} ${JSON.stringify(p.name)} ${p.role}`);
  return {
    text: `${list.length} projects${rows.length ? '\nid name role\n' + rows.join('\n') : ' (create one in the app or with a PAT that has projects:admin)'}`,
    structured: { projects: list.map((p) => ({ id: p.id, name: p.name, role: p.role })) },
  };
}

export async function listFiles(s: AgentSession, a: Args): Promise<ToolOutput> {
  const projectId = await resolveProject(s, a.projectId);
  const files = await s.api.call('listFiles', { projectId });
  for (const f of files) s.handles.remember('file', f.id, f.name);
  const rows = files.map((f: FileDto) => `${s.handles.short('file', f.id)} ${JSON.stringify(f.name)} ${f.updatedAt.slice(0, 10)}`);
  return {
    text: `${files.length} files${rows.length ? '\nid name updated\n' + rows.join('\n') : ' (create_file to add one)'}`,
    structured: { files: files.map((f) => ({ id: f.id, name: f.name, updatedAt: f.updatedAt })) },
  };
}

export async function listPages(s: AgentSession, a: Args): Promise<ToolOutput> {
  const fileId = await resolveFile(s, a.fileId);
  const f = await s.api.call('getFile', { fileId });
  s.handles.remember('file', f.file.id, f.file.name);
  rememberPages(s, fileId, f.pages);
  const cur = s.page?.pageId;
  const rows = f.pages.map((p) => `${s.handles.short('page', p.id)} ${JSON.stringify(p.name)} ${p.nodeCount} ${p.seq}${p.id === cur ? ' *open' : ''}`);
  return {
    text: `file ${s.handles.short('file', fileId)} ${JSON.stringify(f.file.name)} role ${f.role} · ${f.pages.length} pages\nid name nodes seq\n${rows.join('\n')}`,
    structured: { fileId, role: f.role, pages: f.pages.map((p) => ({ id: p.id, name: p.name, nodeCount: p.nodeCount, seq: p.seq })) },
  };
}

export async function openPage(s: AgentSession, a: Args): Promise<ToolOutput> {
  const fileId = await resolveFile(s, a.fileId);
  const f = await s.api.call('getFile', { fileId });
  s.handles.remember('file', f.file.id, f.file.name);
  rememberPages(s, fileId, f.pages);
  let page: PageDto | undefined;
  if (str(a.pageId)) {
    const id = s.handles.lookup('page', String(a.pageId));
    page = f.pages.find((p) => p.id === id);
    if (!page) throw new ToolError('not_found', `page "${a.pageId}" is not in file ${s.handles.short('file', fileId)}`, `pages: ${f.pages.slice(0, 50).map((p) => `${s.handles.short('page', p.id)} ${JSON.stringify(p.name)}`).join(', ')}${f.pages.length > 50 ? ` +${f.pages.length - 50} more (list_pages)` : ''}`);
  } else page = f.pages[0];
  if (!page) throw new ToolError('not_found', 'the file has no pages', 'create_page {fileId, name}');
  const t0 = Date.now();
  const op = await s.openPage(fileId, page.id, page.name, page.seq);
  op.name = page.name;
  const topLevelLimit = num(a.topLevelLimit) ?? 25;
  let summary: ApiResponse<'summary'> | null = null;
  let note = '';
  try {
    summary = await s.api.call('summary', { fileId, pageId: page.id }, { query: { topLevelLimit, minSeq: s.minSeq(op) } });
    if (summary.seq > op.seq) op.seq = summary.seq;
  } catch (err) {
    if (!(err instanceof ToolError) || err.code !== 'unavailable') throw err;
    note = '\nnote: page queries are unavailable right now (doc workers); edits work, reads may fail until they are back';
  }
  const peers = op.peers();
  const peersOut = peers.map((p) => ({ name: p.name, kind: p.kind, selectionCount: p.selection.mode === 'ids' ? p.selection.ids.length : p.selection.count }));
  const lines = [`page ${s.handles.short('page', page.id)} ${JSON.stringify(page.name)} seq ${op.seq} · file ${s.handles.short('file', fileId)} · role ${op.conn.role} · live in ${Date.now() - t0} ms`];
  if (summary) {
    const counts = Object.entries(summary.countsByType).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${v} ${k}`).join(', ');
    lines.push(`nodes ${summary.nodeCount}${counts ? ': ' + counts : ''}`);
    lines.push(`bounds ${fmtBounds(summary.bounds)}`);
    lines.push(fmtTable(summary.topLevel, 'top-level'));
  } else lines.push(`nodes ${page.nodeCount} (as of last snapshot)`);
  lines.push(`peers: ${peersOut.length ? peersOut.map((p) => `${JSON.stringify(p.name)} (${p.kind}${p.selectionCount ? `, ${p.selectionCount} selected` : ''})`).join(', ') : 'none'}${op.room.others ? ` +${op.room.others}` : ''}`);
  return {
    text: lines.join('\n') + note,
    structured: {
      pageId: page.id,
      seq: op.seq,
      fileId,
      name: page.name,
      nodeCount: summary?.nodeCount ?? page.nodeCount,
      bounds: summary?.bounds ?? null,
      countsByType: summary?.countsByType ?? {},
      topLevel: summary ? { ...summary.topLevel, pageId: page.id } : { pageId: page.id, seq: op.seq, columns: [...DEFAULT_FIELDS], rows: [], total: 0, truncated: false, nextCursor: null },
      peers: peersOut,
    },
  };
}

// ---------------------------------------------------------------- files / pages

export async function createFile(s: AgentSession, a: Args): Promise<ToolOutput> {
  const projectId = await resolveProject(s, a.projectId);
  const name = str(a.name);
  if (!name) throw new ToolError('bad_args', 'name is required', 'e.g. {"projectId": "...", "name": "Landing page"}');
  const f = await s.api.call('createFile', { projectId }, { body: { name } });
  s.handles.remember('file', f.file.id, f.file.name);
  rememberPages(s, f.file.id, f.pages);
  const pg = f.pages[0];
  return {
    text: `file ${s.handles.short('file', f.file.id)} ${JSON.stringify(f.file.name)} · page ${pg ? s.handles.short('page', pg.id) : '-'}${pg ? ' ' + JSON.stringify(pg.name) : ''}\nnext: open_page {fileId: "${s.handles.short('file', f.file.id)}"}`,
    structured: { fileId: f.file.id, name: f.file.name, pages: f.pages.map((p) => ({ id: p.id, name: p.name })) },
  };
}

export async function createPage(s: AgentSession, a: Args): Promise<ToolOutput> {
  const fileId = await resolveFile(s, a.fileId);
  const name = str(a.name);
  if (!name) throw new ToolError('bad_args', 'name is required', 'e.g. {"fileId": "...", "name": "Mobile"}');
  let afterPageId: string | undefined;
  if (str(a.afterPageId)) afterPageId = (await resolvePage(s, a.afterPageId)).pageId;
  const p = await s.api.call('createPage', { fileId }, { body: { name, ...(afterPageId ? { afterPageId } : {}) } });
  rememberPages(s, fileId, [p]);
  return { text: `page ${s.handles.short('page', p.id)} ${JSON.stringify(p.name)} in file ${s.handles.short('file', fileId)}`, structured: { pageId: p.id, fileId, name: p.name } };
}

export async function updatePage(s: AgentSession, a: Args): Promise<ToolOutput> {
  const { pageId, fileId } = await resolvePage(s, a.pageId);
  const body: { name?: string; afterPageId?: string | null } = {};
  if (str(a.name)) body.name = String(a.name);
  if (typeof a.afterPageId === 'string') body.afterPageId = a.afterPageId.trim() === '' ? null : (await resolvePage(s, a.afterPageId)).pageId;
  if (!Object.keys(body).length) throw new ToolError('bad_args', 'nothing to change', 'pass name and/or afterPageId ("" = move first)');
  const p = await s.api.call('updatePage', { fileId, pageId }, { body });
  rememberPages(s, fileId, [p]);
  if (s.page?.pageId === pageId) s.page.name = p.name;
  return { text: `page ${s.handles.short('page', p.id)} ${JSON.stringify(p.name)} updated`, structured: { pageId: p.id, name: p.name, sortKey: p.sortKey } };
}

export async function deletePage(s: AgentSession, a: Args): Promise<ToolOutput> {
  const { pageId, fileId } = await resolvePage(s, a.pageId);
  await s.api.call('deletePage', { fileId, pageId });
  pageFiles(s).delete(pageId);
  let closed = '';
  if (s.page?.pageId === pageId) {
    s.page.close();
    s.page = null;
    closed = ' (it was open: call open_page again)';
  }
  return { text: `page ${s.handles.short('page', pageId)} deleted${closed}`, structured: { pageId, deleted: true } };
}
