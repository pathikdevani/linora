// SyncClient over the real tiers: one RealtimeConnection per file, a ReplicaSession per open page.
// openPage = GET .../snapshot (gzip, inflated by fetch) -> DocCore -> subscribe{sinceSeq: snapshot seq} ->
// tail -> synced -> live (sync.md "Connection lifecycle").

import {
  SNAPSHOT_SEQ_HEADER,
  apiPath,
  type DocCore,
  type DocFactory,
  type FileId,
  type PageId,
  type Role,
  type SyncClient,
  type SyncClientOptions,
} from '@linorahq/shared';
import { RealtimeConnection, type ConnectionState, type FileEventName } from './connection.ts';
import { defaultFetch, realTimers, type FetchLike, type SocketFactory, type Timers } from './env.ts';
import { ReplicaSession } from './session.ts';

export interface RemoteSyncClientOptions extends SyncClientOptions {
  /** Doc implementation (packages/doc `docFactory`); injected so the client stays testable. */
  docs: DocFactory;
  fetch?: FetchLike;
  /** Extra headers for snapshot downloads (e.g. a PAT). Browsers use the session cookie. */
  headers?: () => Record<string, string>;
  socketFactory?: SocketFactory;
  timers?: Timers;
  random?: () => number;
}

export class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class RemoteSyncClient implements SyncClient {
  readonly fileId: FileId;
  readonly connection: RealtimeConnection;
  private readonly opts: RemoteSyncClientOptions;
  private readonly fetchFn: FetchLike;
  private readonly timers: Timers;
  private readonly sessions = new Set<ReplicaSession>();

  constructor(opts: RemoteSyncClientOptions) {
    this.opts = opts;
    this.fileId = opts.fileId;
    this.fetchFn = opts.fetch ?? defaultFetch();
    this.timers = opts.timers ?? realTimers;
    this.connection = new RealtimeConnection({
      fileId: opts.fileId,
      getRealtimeToken: opts.getRealtimeToken,
      client: opts.client,
      socketFactory: opts.socketFactory,
      timers: this.timers,
      random: opts.random,
    });
  }

  get clientId(): number {
    return this.connection.clientId;
  }

  get role(): Role {
    return this.connection.role;
  }

  get state(): ConnectionState {
    return this.connection.state;
  }

  /** Reconnects at once if offline and waiting out the backoff (RealtimeConnection.retryNow). */
  retryNow(): void {
    this.connection.retryNow();
  }

  async openPage(pageId: PageId): Promise<ReplicaSession> {
    await this.connection.connect();
    const doc = await this.loadSnapshot(pageId);
    const session = new ReplicaSession({
      fileId: this.fileId,
      pageId,
      doc,
      timers: this.timers,
      reload: () => this.loadSnapshot(pageId),
      link: (sink) => this.connection.attach(pageId, sink),
    });
    this.sessions.add(session);
    session.onState((s) => {
      if (s === 'closed') this.sessions.delete(session);
    });
    return session;
  }

  /**
   * Snapshot download + decode. Throws HttpStatusError on HTTP errors. `cache: 'no-cache'`: the URL serves the
   * newest snapshot, so a cached copy is used only after the server confirms it (ETag pageId:seq, 304). Older
   * servers sent `immutable`, and browsers that kept such a copy would otherwise load that old seq on every
   * open and replay the whole journal since it, or loop on SNAPSHOT_STALE once it is pruned (ADR 0311).
   */
  async loadSnapshot(pageId: PageId): Promise<DocCore> {
    const url = this.opts.baseUrl.replace(/\/$/, '') + apiPath('snapshot', { fileId: this.fileId, pageId });
    const res = await this.fetchFn(url, { credentials: 'include', cache: 'no-cache', headers: this.opts.headers?.() });
    if (!res.ok) throw new HttpStatusError(res.status, `snapshot ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const doc = this.opts.docs.decodeSnapshot(pageId, bytes);
    const seq = Number(res.headers.get(SNAPSHOT_SEQ_HEADER));
    if (Number.isSafeInteger(seq) && seq > 0) doc.seq = seq;
    return doc;
  }

  onFileEvent(cb: (event: FileEventName) => void): () => void {
    return this.connection.onFileEvent(cb);
  }

  onConnectionState(cb: (s: ConnectionState) => void): () => void {
    return this.connection.onState(cb);
  }

  onFatal(cb: (code: string, message: string) => void): () => void {
    return this.connection.onFatal(cb);
  }

  close(): void {
    for (const s of [...this.sessions]) s.close();
    this.connection.close();
  }
}

export function createSyncClient(opts: RemoteSyncClientOptions): RemoteSyncClient {
  return new RemoteSyncClient(opts);
}
