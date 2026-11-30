// Query routes (tier 'docworker' in shared/src/api.ts): summary, outline, getNodes, searchNodes, changes,
// render. The router has authenticated, authorized (files:read, viewer, tenant) and schema-validated the
// request; here we check the page belongs to the file and hand the request to the doc-worker tier.
// Until that tier is deployed (wave 2, LINORA_DOCWORKER_URLS empty) these routes answer 503 `unavailable`.

import { STREAMED, principalOf, type Ctx, type Handlers } from '../context.ts';
import { fail } from '../http.ts';
import { estimatePageBytes } from '@linorahq/server-common';

type QueryRoute = 'summary' | 'outline' | 'getNodes' | 'searchNodes' | 'changes' | 'render';

async function proxy(ctx: Ctx<QueryRoute>): Promise<typeof STREAMED> {
  const { app, params } = ctx;
  const workers = app.docworkers;
  if (!workers) throw fail.unavailable('the query tier (doc workers) is not deployed yet; set LINORA_DOCWORKER_URLS', 30);
  let release: (() => void) | null = null;
  if (ctx.route === 'searchNodes') {
    // SR-01: nodes/search can cost a doc worker up to its find budget per call, and workers are shared across
    // tenants. Each user gets a rate (global buckets) and one search in flight; each IP a few.
    const userId = principalOf(ctx).user.id;
    const wait = app.limits.search.take(userId, ctx.now);
    if (wait > 0) throw fail.rateLimited(wait);
    const caps = app.cfg.searchInflight;
    release = app.searchGate.enter([[`u|${userId}`, caps.user], [`i|${ctx.ipKey}`, caps.ip]]);
    if (!release) throw fail.rateLimited(1);
  }
  try {
    let estimateBytes: number | undefined;
    if (workers.wantsEstimate) {
      // same round trip as the membership check: the page's size inputs for pool routing (ADR 0706)
      const rows = await app.sql<{ raw: number | null; nodes: number; tail: number }[]>`
        select s.raw_bytes::float8 as raw, p.node_count as nodes, p.tail_bytes::float8 as tail
          from pages p
          left join lateral (select raw_bytes from page_snapshots where page_id = p.id order by seq desc limit 1) s on true
         where p.id = ${params.pageId} and p.file_id = ${params.fileId} and p.deleted_at is null`;
      if (!rows.length) throw fail.notFound();
      estimateBytes = estimatePageBytes({ rawBytes: rows[0].raw ?? 0, nodeCount: rows[0].nodes, tailBytes: rows[0].tail });
    } else {
      const live = await app.sql`select 1 from pages where id = ${params.pageId} and file_id = ${params.fileId} and deleted_at is null`;
      if (!live.length) throw fail.notFound();
    }
    await workers.forward(
      { method: ctx.req.method === 'POST' ? 'POST' : 'GET', pathAndQuery: ctx.req.url ?? '/', fileId: params.fileId, pageId: params.pageId, body: ctx.raw, estimateBytes },
      ctx.res,
      { ...ctx.headers, 'cache-control': 'no-store' } as Record<string, string>,
    );
    return STREAMED;
  } finally {
    release?.();
  }
}

export const queryHandlers: Handlers<QueryRoute> = {
  summary: proxy,
  outline: proxy,
  getNodes: proxy,
  searchNodes: proxy,
  changes: proxy,
  render: proxy,
};
