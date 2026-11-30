// Editor chrome around the canvas for a live file: file header (rename, status pill), pages panel
// (add, rename, reorder, delete) and presence avatars (+N, click = jump to that peer's view). All of it reads
// the FileController's stores; none of it touches the document. The pages panel also serves the in-browser
// demo's local pages (src/demo/demoFile.ts) through PagesHost.

import { memo, useLayoutEffect, useRef, useState } from 'react';
import { canEdit, type Role } from '@linorahq/shared';
import { errorText } from './api.ts';
import type { FileController, FileMeta, PeersView, StatusView } from './fileController.ts';
import { initials } from './format.ts';
import type { ReadStore } from './store.ts';
import { useStore } from './useStore.ts';

/** What the pages panel reads and calls: a live file's FileController, or the demo's DemoFile. */
export interface PagesHost {
  readonly meta: ReadStore<{ readonly pages: readonly { readonly id: string; readonly name: string }[]; readonly pageId: string | null; readonly role: Role }>;
  /** Adds a page after the last one, opens it and returns its id (the panel starts renaming it). */
  addPage(): Promise<string>;
  openPage(id: string): Promise<void>;
  renamePage(id: string, name: string): Promise<void>;
  movePage(id: string, to: number): Promise<void>;
  deletePage(id: string): Promise<void>;
  toast(msg: string): void;
}

const selectFile = (m: FileMeta) => m.file;
const selectRole = (m: FileMeta) => m.role;

function InlineInput({ initial, label, onDone }: { initial: string; label: string; onDone: (v: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(v);
  };
  return (
    <input
      ref={ref}
      className="ln-inline-input"
      defaultValue={initial}
      maxLength={200}
      aria-label={label}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(e.currentTarget.value.trim());
        if (e.key === 'Escape') finish(null);
      }}
      onBlur={(e) => finish(e.currentTarget.value.trim())}
    />
  );
}

export const StatusPill = memo(function StatusPill({ ctl }: { ctl: FileController }) {
  const s: StatusView = useStore(ctl.status);
  return (
    <div className="ln-status" role="status" title={s.viewOnly ? 'View only' : ''}>
      <span className={`ln-dot ${s.cls}`} />
      {s.text}
      {s.viewOnly && s.cls === 'ok' ? ' · view only' : ''}
      {s.reload && (
        <button className="ln-link" onClick={() => location.reload()}>
          Reload
        </button>
      )}
    </div>
  );
});

export const FileHead = memo(function FileHead({ ctl }: { ctl: FileController }) {
  const file = useStore(ctl.meta, selectFile);
  const role = useStore(ctl.meta, selectRole);
  const [editing, setEditing] = useState(false);
  const done = async (v: string | null) => {
    setEditing(false);
    if (!v || !file || v === file.name) return;
    try {
      await ctl.renameFile(v);
    } catch (x) {
      ctl.toast(errorText(x));
    }
  };
  return (
    <>
      <a className="ln-back" href={file ? `#/p/${encodeURIComponent(file.projectId)}` : '#/'} title="Back to files" aria-label="Back to files">
        <span className="logo" aria-hidden="true" />
      </a>
      <div className="ln-file-meta">
        <div className="file-name" title={canEdit(role) ? 'Double-click to rename' : undefined} onDoubleClick={() => file && canEdit(role) && setEditing(true)}>
          {editing && file ? <InlineInput initial={file.name} label="File name" onDone={(v) => void done(v)} /> : (file?.name ?? '')}
        </div>
        <StatusPill ctl={ctl} />
      </div>
    </>
  );
});

export const PagesPanel = memo(function PagesPanel({ ctl }: { ctl: PagesHost }) {
  const { pages, pageId, role } = useStore(ctl.meta);
  const [editing, setEditing] = useState<string | null>(null);
  const editable = canEdit(role);
  const run = (fn: () => Promise<unknown>) =>
    void fn().catch((x) => {
      ctl.toast(errorText(x));
    });

  return (
    <div id="pages" className="ln-pages-panel">
      <div className="panel-title">
        Pages
        {editable && (
          <button className="ln-icon-btn" title="Add page" aria-label="Add page" onClick={() => run(async () => setEditing(await ctl.addPage()))}>
            +
          </button>
        )}
      </div>
      <ul className="ln-pages" role="listbox" aria-label="Pages">
        {pages.map((p, i) => {
          const active = p.id === pageId;
          return (
            <li key={p.id} className={`ln-page${active ? ' active' : ''}`} role="option" aria-selected={active} onClick={() => void ctl.openPage(p.id)}>
              <span className="ln-page-check" aria-hidden="true">
                {active ? '✓' : ''}
              </span>
              {editing === p.id ? (
                <InlineInput
                  initial={p.name}
                  label="Page name"
                  onDone={(v) => {
                    setEditing(null);
                    if (v && v !== p.name) run(() => ctl.renamePage(p.id, v));
                  }}
                />
              ) : (
                <span className="ln-page-name" onDoubleClick={() => editable && setEditing(p.id)}>
                  {p.name}
                </span>
              )}
              {editable && (
                <span className="ln-page-tools" onClick={(e) => e.stopPropagation()}>
                  {i > 0 && (
                    <button className="ln-icon-btn" title="Move up" aria-label={`Move ${p.name} up`} onClick={() => run(() => ctl.movePage(p.id, i - 1))}>
                      ↑
                    </button>
                  )}
                  {i < pages.length - 1 && (
                    <button className="ln-icon-btn" title="Move down" aria-label={`Move ${p.name} down`} onClick={() => run(() => ctl.movePage(p.id, i + 1))}>
                      ↓
                    </button>
                  )}
                  {pages.length > 1 && (
                    <button
                      className="ln-icon-btn"
                      title="Delete page"
                      aria-label={`Delete ${p.name}`}
                      onClick={() => {
                        if (confirm(`Delete page "${p.name}"? Everything on it is removed.`)) run(() => ctl.deletePage(p.id));
                      }}
                    >
                      ×
                    </button>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
});

export const Avatars = memo(function Avatars({ ctl }: { ctl: FileController }) {
  const { shown, more }: PeersView = useStore(ctl.peers);
  return (
    <div id="presence" className="ln-presence" aria-label="People in this file">
      {shown.map((p) => (
        <button
          key={p.clientId}
          className={`ln-avatar${p.agent ? ' agent' : ''}${p.following ? ' following' : ''}`}
          style={{ ['--peer' as string]: p.color }}
          title={`${p.name}${p.agent ? ' (agent)' : ''}${p.following ? ' · following (click, pan or Esc to stop)' : p.canFollow ? ' · click to follow their view' : ''}`}
          aria-label={p.following ? `${p.name}, following` : p.name}
          aria-pressed={p.following}
          onClick={() => ctl.follow(p.clientId)}
        >
          {p.agent ? '✦' : initials(p.name)}
        </button>
      ))}
      {more > 0 && (
        <span className="ln-avatar more" title={`${more} more`}>
          +{more}
        </span>
      )}
    </div>
  );
});
