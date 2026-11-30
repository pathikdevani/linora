// The demo's file (ADR 0404): pages kept in memory, one offline session per page (createLocalSession over a
// fresh doc: every commit is accepted at once, there is no server, socket or storage). Framework-free like the
// FileController it stands in for; the shell's PagesPanel reads `meta` and calls the page actions, and
// EditorFrame calls start/dispose. Pages stay open while hidden, so a page switch keeps their content and the
// camera position. Closing the tab discards everything.

import { createDoc } from '@linorahq/doc';
import type { MountedEditor } from '@linorahq/editor';
import type { EditorViewport, Role } from '@linorahq/shared';
import { createLocalSession, type ReplicaSession } from '@linorahq/sync-client';
import type { PagesHost } from '../shell/EditorChrome.tsx';
import type { EditorHost } from '../shell/EditorFrame.tsx';
import { ValueStore } from '../shell/store.ts';
import { WELCOME_BOX, addSampleScene } from './scene.ts';

export interface DemoPage {
  id: string;
  name: string;
}

export interface DemoMeta {
  pages: DemoPage[];
  pageId: string | null;
  role: Role;
}

/** Mounts the editor on a session (mountEditor in the browser, a stub in tests). */
export type MountFn = (stage: HTMLElement, session: ReplicaSession) => MountedEditor;

/** The banner's one-click loads. */
export const LOADS = {
  shapes: { page: '1M shapes', count: 1_000_000 },
  site: { page: '100-page website', count: 100 },
} as const;
export type LoadKind = keyof typeof LOADS;

/** Waits for the frame after the next one (it carries the GPU upload of what was just generated). */
const afterUpload = (fn: () => void) => requestAnimationFrame(() => requestAnimationFrame(fn));

export class DemoFile implements EditorHost, PagesHost {
  readonly meta = new ValueStore<DemoMeta>({ pages: [], pageId: null, role: 'owner' });
  /** The load in progress, if any (the banner disables its buttons meanwhile). */
  readonly busy = new ValueStore<LoadKind | null>(null);
  private readonly mount: MountFn;
  private readonly sessions = new Map<string, ReplicaSession>();
  private readonly viewports = new Map<string, EditorViewport>();
  private mounted: MountedEditor | null = null;
  private counter = 0;
  private disposed = false;

  constructor(mount: MountFn) {
    this.mount = mount;
  }

  /** The current page's session (tests, tools). */
  get session(): ReplicaSession | null {
    const id = this.meta.getSnapshot().pageId;
    return id ? (this.sessions.get(id) ?? null) : null;
  }

  start(stage: HTMLElement): MountedEditor {
    const id = this.createPage('Welcome');
    const session = this.sessions.get(id)!;
    addSampleScene(session);
    this.mounted = this.mount(stage, session);
    this.setMeta({ pageId: id });
    // open on the Welcome frame (the other frames are to its right; Shift+1 fits everything)
    const ed = this.mounted.editor;
    ed.cam.fit(WELCOME_BOX, 48);
    ed.cameraChanged();
    return this.mounted;
  }

  dispose(): void {
    this.disposed = true;
    this.mounted?.destroy();
    this.mounted = null;
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }

  toast(msg: string): void {
    this.mounted?.editor.toast(msg);
  }

  // ---------------------------------------------------------------- pages (PagesPanel)

  async openPage(id: string): Promise<void> {
    const next = this.sessions.get(id);
    const cur = this.meta.getSnapshot().pageId;
    if (!next || !this.mounted || this.disposed || cur === id) return;
    if (cur) this.viewports.set(cur, this.mounted.getViewport());
    this.mounted.setSession(next);
    const saved = this.viewports.get(id);
    if (saved) this.mounted.setViewport(saved);
    this.setMeta({ pageId: id });
  }

  async addPage(): Promise<string> {
    const id = this.createPage(`Page ${this.meta.getSnapshot().pages.length + 1}`);
    await this.openPage(id);
    return id;
  }

  async renamePage(id: string, name: string): Promise<void> {
    this.setMeta({ pages: this.meta.getSnapshot().pages.map((p) => (p.id === id ? { ...p, name } : p)) });
  }

  async movePage(id: string, to: number): Promise<void> {
    const pages = this.meta.getSnapshot().pages;
    const page = pages.find((p) => p.id === id);
    if (!page) return;
    const rest = pages.filter((p) => p !== page);
    rest.splice(Math.max(0, Math.min(to, rest.length)), 0, page);
    this.setMeta({ pages: rest });
  }

  async deletePage(id: string): Promise<void> {
    const { pages, pageId } = this.meta.getSnapshot();
    const rest = pages.filter((p) => p.id !== id);
    if (rest.length === pages.length || !rest.length) return;
    if (pageId === id) await this.openPage(rest[0].id);
    this.setMeta({ pages: rest });
    this.sessions.get(id)?.close();
    this.sessions.delete(id);
    this.viewports.delete(id);
  }

  // ---------------------------------------------------------------- one-click loads (banner)

  /**
   * Opens a new page and generates 1M shapes or a 100-page website on it, with the perf panel's generators.
   * The toast reports the time until the frame that carries the GPU upload.
   */
  load(kind: LoadKind): void {
    const ed = this.mounted?.editor;
    if (!ed || this.busy.getSnapshot()) return;
    const spec = LOADS[kind];
    this.busy.set(kind);
    ed.toast(kind === 'shapes' ? `Generating ${spec.count.toLocaleString()} shapes…` : `Generating a ${spec.count}-page website…`);
    // let the toast paint before the main thread is busy
    setTimeout(() => {
      if (this.disposed) return;
      const t0 = performance.now();
      try {
        void this.openPage(this.createPage(this.uniqueName(spec.page)));
        let what: string;
        if (kind === 'shapes') {
          if (ed.addStress(spec.count, 'mixed') < 0) return this.busy.set(null);
          what = `${spec.count.toLocaleString()} shapes`;
        } else {
          const r = ed.addSite(spec.count);
          if (!r) return this.busy.set(null);
          what = `${spec.count} pages (${r.nodes.toLocaleString()} layers)`;
        }
        afterUpload(() => {
          if (this.disposed) return;
          this.busy.set(null);
          ed.toast(`${what} generated and drawn in ${((performance.now() - t0) / 1000).toFixed(2)} s`);
        });
      } catch (err) {
        this.busy.set(null);
        ed.toast(`Could not generate: ${(err as Error)?.message ?? String(err)}`);
      }
    }, 30);
  }

  // ---------------------------------------------------------------- internals

  private createPage(name: string): string {
    const id = `page-${++this.counter}`;
    this.sessions.set(id, createLocalSession(createDoc(id), { fileId: 'demo' }));
    this.setMeta({ pages: [...this.meta.getSnapshot().pages, { id, name }] });
    return id;
  }

  private uniqueName(base: string): string {
    const names = new Set(this.meta.getSnapshot().pages.map((p) => p.name));
    if (!names.has(base)) return base;
    let n = 2;
    while (names.has(`${base} ${n}`)) n++;
    return `${base} ${n}`;
  }

  private setMeta(patch: Partial<DemoMeta>): void {
    this.meta.set({ ...this.meta.getSnapshot(), ...patch });
  }
}
