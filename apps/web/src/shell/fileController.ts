// Live file controller (framework-free): one sync client per file, the open page session, file metadata,
// the status pill and the presence avatars. React components read its stores; nothing here runs inside the
// render loop (status polls at 2 Hz, avatars recompute at most once per frame and only on peer changes).
// The constructor does no I/O (the socket opens with the first page), so a discarded React render leaks nothing.

import { docFactory } from '@linorahq/doc';
import { mountEditor, type MountedEditor } from '@linorahq/editor';
import type { EditorViewport, FileDto, PageDto, PeerState, Role, SessionState } from '@linorahq/shared';
import { createSyncClient, type RemoteSyncClient, type ReplicaSession } from '@linorahq/sync-client';
import { errorText, type HttpApi } from './api.ts';
import { notify } from './appState.ts';
import { href, type Route } from './router.ts';
import { ValueStore } from './store.ts';

const CLIENT = { name: 'linora-web', kind: 'human' as const, version: '0.1.0' };
const MAX_AVATARS = 5;

export interface FileMeta {
  file: FileDto | null;
  /** Sorted by sortKey. */
  pages: PageDto[];
  role: Role;
  pageId: string | null;
}

export interface StatusView {
  cls: 'ok' | 'busy' | 'bad';
  text: string;
  /** Show a "Reload" action (new app version). */
  reload: boolean;
  viewOnly: boolean;
}

export interface PeerView {
  clientId: number;
  name: string;
  color: string;
  agent: boolean;
  canFollow: boolean;
  /** This client's camera follows the peer. */
  following: boolean;
}

export interface PeersView {
  shown: PeerView[];
  /** Peers beyond the shown avatars (incl. the session's "+N" others). */
  more: number;
}

const STATE_TEXT: Record<SessionState, string> = {
  connecting: 'Connecting…',
  loading: 'Loading…',
  syncing: 'Syncing…',
  live: 'Live',
  offline: 'Offline · reconnecting',
  closed: 'Disconnected',
};

const sameStatus = (a: StatusView, b: StatusView) => a.cls === b.cls && a.text === b.text && a.reload === b.reload && a.viewOnly === b.viewOnly;
const peersKey = (v: PeersView) => `${v.more}|${v.shown.map((p) => `${p.clientId}:${p.name}:${p.color}:${p.agent ? 1 : 0}:${p.canFollow ? 1 : 0}:${p.following ? 1 : 0}`).join(',')}`;

const byKey = (a: PageDto, b: PageDto) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0);

export interface FileControllerOptions {
  api: HttpApi;
  fileId: string;
  pageId: string | null;
  /** Leave the editor (file deleted, access revoked, signed out). */
  leave: (to: Route) => void;
}

export class FileController {
  readonly meta = new ValueStore<FileMeta>({ file: null, pages: [], role: 'viewer', pageId: null });
  readonly status = new ValueStore<StatusView>({ cls: 'busy', text: STATE_TEXT.connecting, reload: false, viewOnly: false });
  readonly peers = new ValueStore<PeersView>({ shown: [], more: 0 });

  private readonly api: HttpApi;
  private readonly fileId: string;
  private readonly leave: (to: Route) => void;
  private readonly client: RemoteSyncClient;
  private readonly offs: (() => void)[] = [];
  private session: ReplicaSession | null = null;
  private offSession: (() => void)[] = [];
  private mounted: MountedEditor | null = null;
  private stage: HTMLElement | null = null;
  private readonly viewports = new Map<string, EditorViewport>();
  private wantedPage: string | null;
  private ticket = 0;
  private fatalMsg: StatusView | null = null;
  private disposed = false;
  private exited = false;
  /** clientId whose viewport the camera follows (continuous), or null. */
  private following: number | null = null;
  private followedView = '';
  private offEditor: (() => void)[] = [];
  private peersRaf = 0;
  private timer = 0;

  constructor(opts: FileControllerOptions) {
    this.api = opts.api;
    this.fileId = opts.fileId;
    this.wantedPage = opts.pageId;
    this.leave = opts.leave;
    this.client = createSyncClient({ baseUrl: location.origin, fileId: opts.fileId, getRealtimeToken: () => opts.api.realtimeToken(opts.fileId), client: CLIENT, docs: docFactory });
    this.offs.push(
      this.client.onConnectionState(() => this.drawStatus()),
      this.client.onFileEvent((e) => {
        if (e === 'pages_changed' || e === 'file_renamed' || e === 'role_changed') {
          void this.loadFile().then(() => {
            const { pages } = this.meta.getSnapshot();
            if (this.session && !pages.some((p) => p.id === this.session!.pageId) && pages[0]) void this.openPage(pages[0].id);
          });
        } else if (e === 'file_deleted' || e === 'access_revoked') {
          this.exit(e === 'file_deleted' ? 'This file was deleted.' : 'Your access to this file was removed.', e === 'file_deleted');
        }
      }),
      this.client.onFatal((code) => {
        if (code === 'version_mismatch') this.fatal('A new version is available. Reload the page.', true);
        else if (code === 'unauthorized') this.leave({ name: 'login' });
        else if (code === 'access_revoked') this.exit('Your access to this file was removed.', false);
        else this.fatal('You no longer have access to this file.', false);
      }),
    );
  }

  /** Loads the file, opens the first page and mounts the editor on `stage` (called once by the frame). */
  async start(stage: HTMLElement): Promise<MountedEditor | null> {
    this.stage = stage;
    // pending-edit count has no event: poll the pill at 2 Hz (it only re-renders when the text changes)
    this.timer = window.setInterval(() => this.drawStatus(), 500);
    // a background tab's reconnect timer is throttled by the browser (~25 s seen): retry at once when the
    // tab comes back or the network returns
    window.addEventListener('online', this.retry);
    document.addEventListener('visibilitychange', this.onVisibility);
    try {
      await this.loadFile();
    } catch (x) {
      if (!this.disposed) this.fatal(errorText(x), false);
      return null;
    }
    const { pages } = this.meta.getSnapshot();
    const first = this.wantedPage && pages.some((p) => p.id === this.wantedPage) ? this.wantedPage : pages[0]?.id;
    if (!first || this.disposed) return null;
    const session = await this.open(first);
    if (!session || this.disposed) return null;
    this.mounted = mountEditor({ stage, session });
    // following stops when the user moves the camera or presses Escape
    const ed = this.mounted.editor;
    this.offEditor.push(
      ed.on('usercamera', () => this.unfollow()),
      ed.on('escape', () => this.unfollow()),
    );
    this.useSession(session);
    return this.mounted;
  }

  /** Page switch: opens the next session, swaps it into the editor, then closes the previous one. */
  async openPage(id: string): Promise<void> {
    this.wantedPage = id;
    if (this.disposed || !this.mounted || this.session?.pageId === id) return;
    const prev = this.session;
    const next = await this.open(id);
    if (!next || this.disposed) return;
    if (prev) this.viewports.set(prev.pageId, this.mounted.getViewport());
    this.mounted.setSession(next);
    const saved = this.viewports.get(id);
    if (saved) this.mounted.setViewport(saved);
    this.useSession(next);
    prev?.close();
  }

  /**
   * Follows a peer (avatar click): the camera keeps showing the peer's viewport until the user pans,
   * zooms or presses Escape, the peer leaves, or the page changes; clicking the same avatar again stops.
   * The server relays the followee's cursor and viewport every tick to followers (presence `follow`).
   */
  follow(clientId: number): void {
    if (this.following === clientId) return this.unfollow();
    const p = this.session?.peers().get(clientId);
    if (!p || !this.mounted) return;
    this.following = clientId;
    this.followedView = '';
    this.session?.setPresence({ follow: clientId });
    this.applyFollow();
    this.schedulePeers();
  }

  unfollow(): void {
    if (this.following === null) return;
    this.following = null;
    this.followedView = '';
    this.session?.setPresence({ follow: null });
    this.schedulePeers();
  }

  /** Moves the camera to the followee's latest viewport (at most once per frame, from schedulePeers). */
  private applyFollow(): void {
    if (this.following === null || !this.mounted || !this.stage) return;
    const p = this.session?.peers().get(this.following);
    if (!p) return this.unfollow();
    const v = p.viewport;
    if (!v) return;
    const key = `${v.x}|${v.y}|${v.w}|${v.h}`;
    if (key === this.followedView) return;
    this.followedView = key;
    const w = Math.max(1, this.stage.clientWidth);
    const h = Math.max(1, this.stage.clientHeight);
    this.mounted.setViewport({ cx: v.x + v.w / 2, cy: v.y + v.h / 2, zoom: Math.min(w / Math.max(1e-6, v.w), h / Math.max(1e-6, v.h)) });
  }

  /** Reconnect at once (skips the throttled backoff timer; a no-op unless offline and waiting). */
  private readonly retry = (): void => {
    if (!this.disposed) this.client.retryNow();
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'visible') this.retry();
  };

  toast(msg: string): void {
    this.mounted?.editor.toast(msg);
  }

  /**
   * Leaves the editor with an app-level notice, which stays visible on the next screen (the editor and
   * its toast unmount with the route). A deleted file returns to its project; revoked access returns to
   * the projects list, since the project may be gone for this user too.
   */
  private exit(message: string, toProject: boolean): void {
    if (this.exited || this.disposed) return;
    this.exited = true;
    notify(message);
    const f = this.meta.getSnapshot().file;
    this.leave(toProject && f ? { name: 'files', projectId: f.projectId } : { name: 'projects' });
  }

  // ---------------------------------------------------------------- file and pages (API)

  async renameFile(name: string): Promise<void> {
    const file = await this.api.call('updateFile', { fileId: this.fileId }, { name });
    this.setMeta({ file });
  }

  async addPage(): Promise<string> {
    const { pages } = this.meta.getSnapshot();
    const page = await this.api.call('createPage', { fileId: this.fileId }, { name: `Page ${pages.length + 1}`, afterPageId: pages[pages.length - 1]?.id });
    this.setMeta({ pages: [...pages, page].sort(byKey) });
    void this.openPage(page.id);
    return page.id;
  }

  async renamePage(id: string, name: string): Promise<void> {
    const updated = await this.api.call('updatePage', { fileId: this.fileId, pageId: id }, { name });
    this.replacePage(updated);
  }

  async movePage(id: string, to: number): Promise<void> {
    const others = this.meta.getSnapshot().pages.filter((x) => x.id !== id);
    const after = to === 0 ? null : others[to - 1]?.id ?? null;
    const updated = await this.api.call('updatePage', { fileId: this.fileId, pageId: id }, { afterPageId: after });
    this.replacePage(updated);
  }

  async deletePage(id: string): Promise<void> {
    await this.api.call('deletePage', { fileId: this.fileId, pageId: id });
    const rest = this.meta.getSnapshot().pages.filter((x) => x.id !== id);
    this.setMeta({ pages: rest });
    if (this.session?.pageId === id && rest[0]) await this.openPage(rest[0].id);
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.offs) off();
    for (const off of this.offSession) off();
    clearInterval(this.timer);
    cancelAnimationFrame(this.peersRaf);
    window.removeEventListener('online', this.retry);
    document.removeEventListener('visibilitychange', this.onVisibility);
    for (const off of this.offEditor) off();
    this.offEditor = [];
    this.mounted?.destroy();
    this.mounted = null;
    this.session?.close();
    this.session = null;
    this.client.close();
  }

  // ---------------------------------------------------------------- internals

  private async loadFile(): Promise<void> {
    const res = await this.api.call('getFile', { fileId: this.fileId });
    if (this.disposed) return;
    this.setMeta({ file: res.file, pages: [...res.pages].sort(byKey), role: res.role });
    document.title = `${res.file.name} · Linora`;
  }

  private async open(id: string): Promise<ReplicaSession | null> {
    const ticket = ++this.ticket;
    this.status.set({ cls: 'busy', text: STATE_TEXT.loading, reload: false, viewOnly: false }, sameStatus);
    try {
      const next = await this.client.openPage(id);
      if (this.disposed || ticket !== this.ticket) {
        next.close();
        return null;
      }
      return next;
    } catch (x) {
      if (!this.disposed) {
        if (this.mounted) this.toast(`Could not open the page: ${errorText(x)}`);
        else this.fatal(`Could not open the page: ${errorText(x)}`, false);
      }
      return null;
    }
  }

  private useSession(s: ReplicaSession): void {
    for (const off of this.offSession) off();
    // following is per page: a page switch ends it (the new session never sent `follow`)
    this.following = null;
    this.followedView = '';
    this.session = s;
    this.offSession = [s.onState(() => this.drawStatus()), s.onPeers(() => this.schedulePeers())];
    this.setMeta({ pageId: s.pageId });
    this.drawStatus();
    this.schedulePeers();
    const target = href({ name: 'editor', fileId: this.fileId, pageId: s.pageId });
    if (location.hash !== target) history.replaceState(null, '', target);
  }

  private setMeta(patch: Partial<FileMeta>): void {
    this.meta.set({ ...this.meta.getSnapshot(), ...patch });
  }

  private replacePage(updated: PageDto): void {
    this.setMeta({ pages: this.meta.getSnapshot().pages.map((x) => (x.id === updated.id ? updated : x)).sort(byKey) });
  }

  private fatal(text: string, reload: boolean): void {
    this.fatalMsg = { cls: 'bad', text, reload, viewOnly: false };
    this.status.set(this.fatalMsg, sameStatus);
  }

  private drawStatus(): void {
    if (this.fatalMsg || this.disposed) return;
    const s = this.session;
    let state: SessionState = s ? s.state : this.client.state === 'offline' ? 'offline' : 'connecting';
    if (s && s.state === 'closed' && s.closeReason) state = 'closed';
    const pending = s?.pendingCount ?? 0;
    const cls = state === 'live' ? (pending ? 'busy' : 'ok') : state === 'offline' || state === 'closed' ? 'bad' : 'busy';
    const text = state === 'live' && pending ? 'Saving…' : state === 'offline' && pending ? `Offline · ${pending} unsaved change${pending > 1 ? 's' : ''}` : STATE_TEXT[state];
    this.status.set({ cls, text, reload: false, viewOnly: s?.role === 'viewer' }, sameStatus);
  }

  private schedulePeers(): void {
    if (this.peersRaf) return;
    this.peersRaf = requestAnimationFrame(() => {
      this.peersRaf = 0;
      const s = this.session;
      const all: PeerState[] = s ? [...s.peers().values()] : [];
      if (this.following !== null) this.applyFollow();
      const shown = all.slice(0, MAX_AVATARS).map((p): PeerView => ({ clientId: p.clientId, name: p.name, color: p.color, agent: p.kind === 'agent', canFollow: !!p.viewport, following: p.clientId === this.following }));
      const next: PeersView = { shown, more: all.length - shown.length + (s?.otherPeers ?? 0) };
      this.peers.set(next, (a, b) => peersKey(a) === peersKey(b));
    });
  }
}
