// Files of one project (create, rename, delete for editors) and its members (invite, role, remove for owners).

import { useState, type FormEvent } from 'react';
import { canEdit, canManageProject, type ApiResponse, type FileDto, type Role } from '@linorahq/shared';
import { api, userStore } from './appState.ts';
import { initials, timeAgo } from './format.ts';
import { go, href } from './router.ts';
import { ErrorLine, PromptRow, Topbar, useLoad } from './ui.tsx';
import { useStore } from './useStore.ts';

type Member = ApiResponse<'listMembers'>[number];

export function FilesView({ projectId }: { projectId: string }) {
  // data null = loading; data.project null = not found or no access
  const project = useLoad(async () => ({ project: (await api.call('listProjects')).find((p) => p.id === projectId) ?? null }), [projectId]);
  const files = useLoad(() => api.call('listFiles', { projectId }), [projectId]);
  const [creating, setCreating] = useState(false);
  const p = project.data?.project ?? null;
  const missing = project.data !== null && !p;

  return (
    <>
      <Topbar crumbs={[<a href="#/">Projects</a>, <span>{p?.name ?? '…'}</span>]} />
      <main className="sh-main two">
        <section>
          <div className="sh-head">
            <h2>{p?.name ?? 'Files'}</h2>
            <div className="sh-actions">
              {p && canEdit(p.role) &&
                (creating ? (
                  <PromptRow
                    label="Create"
                    initial="Untitled"
                    onSubmit={async (name) => {
                      const f = await api.call('createFile', { projectId }, { name });
                      go({ name: 'editor', fileId: f.file.id, pageId: f.pages[0]?.id ?? null });
                    }}
                    onCancel={() => setCreating(false)}
                  />
                ) : (
                  <button className="sh-btn primary" onClick={() => setCreating(true)}>
                    New file
                  </button>
                ))}
            </div>
          </div>
          <ErrorLine error={project.error ?? (missing ? new Error('Project not found or no access.') : files.error)} />
          {p && (
            <div className="sh-grid">
              {files.data?.length === 0 && (
                <div className="sh-empty">
                  <b>No files yet</b>
                  <span>{canEdit(p.role) ? 'Create a file to open the canvas.' : 'Ask an editor to add one.'}</span>
                </div>
              )}
              {files.data?.map((f) => <FileCard key={f.id} file={f} role={p.role} reload={files.reload} onError={files.setError} />)}
            </div>
          )}
        </section>
        {p && <MembersPanel projectId={projectId} role={p.role} />}
      </main>
    </>
  );
}

function FileCard({ file: f, role, reload, onError }: { file: FileDto; role: Role; reload: () => Promise<void>; onError: (e: unknown) => void }) {
  const [renaming, setRenaming] = useState(false);
  if (renaming) {
    return (
      <div className="sh-card file">
        <PromptRow
          label="Rename"
          initial={f.name}
          onSubmit={async (name) => {
            await api.call('updateFile', { fileId: f.id }, { name });
            setRenaming(false);
            await reload();
          }}
          onCancel={() => setRenaming(false)}
        />
      </div>
    );
  }
  const remove = async () => {
    if (!confirm(`Delete file "${f.name}"?`)) return;
    try {
      await api.call('deleteFile', { fileId: f.id });
      await reload();
    } catch (x) {
      onError(x);
    }
  };
  return (
    <div className="sh-card file">
      <a className="sh-card-main" href={href({ name: 'editor', fileId: f.id, pageId: null })}>
        <div className="sh-thumb">{f.thumbnailUrl ? <img src={f.thumbnailUrl} alt="" /> : null}</div>
        <div className="sh-card-title">{f.name}</div>
        <div className="sh-muted">edited {timeAgo(f.updatedAt)}</div>
      </a>
      {canEdit(role) && (
        <div className="sh-card-tools">
          <button className="sh-btn ghost small" onClick={() => setRenaming(true)}>
            Rename
          </button>
          <button className="sh-btn ghost small danger" onClick={() => void remove()}>
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

function MembersPanel({ projectId, role }: { projectId: string; role: Role }) {
  const me = useStore(userStore);
  const members = useLoad(() => api.call('listMembers', { projectId }), [projectId]);
  const [email, setEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<Role>('editor');
  const owner = canManageProject(role);

  const run = async (fn: () => Promise<unknown>) => {
    members.setError(null);
    try {
      await fn();
      await members.reload();
    } catch (x) {
      members.setError(x);
    }
  };
  const invite = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.call('addMember', { projectId }, { email: email.trim(), role: inviteRole });
      setEmail('');
    });
  };

  return (
    <aside className="sh-side">
      <h3>Members</h3>
      {owner && (
        <form className="sh-invite" onSubmit={invite}>
          <input className="sh-input" type="email" placeholder="teammate@company.com" required aria-label="Email to invite" value={email} onChange={(e) => setEmail(e.target.value)} />
          <select className="sh-input" aria-label="Role" value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Role)}>
            <option value="editor">can edit</option>
            <option value="viewer">can view</option>
            <option value="owner">owner</option>
          </select>
          <button className="sh-btn primary" type="submit">
            Invite
          </button>
        </form>
      )}
      <ErrorLine error={members.error} />
      <div className="sh-members">
        {members.data?.map((m: Member) => {
          const self = m.user.id === me?.id;
          return (
            <div key={m.user.id} className="sh-member">
              <span className="sh-avatar">{initials(m.user.name)}</span>
              <div className="sh-member-name">
                <div>{m.user.name + (self ? ' (you)' : '')}</div>
                <div className="sh-muted">{m.user.email}</div>
              </div>
              <select
                className="sh-input small"
                disabled={!owner || self}
                aria-label={`Role of ${m.user.name}`}
                value={m.role}
                onChange={(e) => void run(() => api.call('updateMember', { projectId, userId: m.user.id }, { role: e.target.value as Role }))}
              >
                <option value="owner">owner</option>
                <option value="editor">editor</option>
                <option value="viewer">viewer</option>
              </select>
              {owner && !self && (
                <button
                  className="sh-btn ghost small danger"
                  title="Remove"
                  onClick={() => {
                    if (confirm(`Remove ${m.user.name} from the project?`)) void run(() => api.call('removeMember', { projectId, userId: m.user.id }));
                  }}
                >
                  Remove
                </button>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
