// Projects list: create, rename, delete (owners).

import { useState } from 'react';
import { canManageProject, type ProjectDto } from '@linorahq/shared';
import { api } from './appState.ts';
import { timeAgo } from './format.ts';
import { go, href } from './router.ts';
import { ErrorLine, PromptRow, Topbar, useLoad } from './ui.tsx';

export function ProjectsView() {
  const { data: projects, error, reload, setError } = useLoad(() => api.call('listProjects'), []);
  const [creating, setCreating] = useState(false);

  return (
    <>
      <Topbar crumbs={['Projects']} />
      <main className="sh-main">
        <div className="sh-head">
          <h2>Projects</h2>
          <div className="sh-actions">
            {creating ? (
              <PromptRow
                label="Create"
                initial="Untitled project"
                onSubmit={async (name) => {
                  const p = await api.call('createProject', {}, { name });
                  go({ name: 'files', projectId: p.id });
                }}
                onCancel={() => setCreating(false)}
              />
            ) : (
              <button className="sh-btn primary" onClick={() => setCreating(true)}>
                New project
              </button>
            )}
          </div>
        </div>
        <ErrorLine error={error} />
        <div className="sh-grid">
          {projects?.length === 0 && (
            <div className="sh-empty">
              <b>No projects yet</b>
              <span>Create a project to start a file.</span>
            </div>
          )}
          {projects?.map((p) => <ProjectCard key={p.id} project={p} reload={reload} onError={setError} />)}
        </div>
      </main>
    </>
  );
}

function ProjectCard({ project: p, reload, onError }: { project: ProjectDto; reload: () => Promise<void>; onError: (e: unknown) => void }) {
  const [renaming, setRenaming] = useState(false);
  if (renaming) {
    return (
      <div className="sh-card">
        <PromptRow
          label="Rename"
          initial={p.name}
          onSubmit={async (name) => {
            await api.call('updateProject', { projectId: p.id }, { name });
            setRenaming(false);
            await reload();
          }}
          onCancel={() => setRenaming(false)}
        />
      </div>
    );
  }
  const remove = async () => {
    if (!confirm(`Delete project "${p.name}" and its files?`)) return;
    try {
      await api.call('deleteProject', { projectId: p.id });
      await reload();
    } catch (x) {
      onError(x);
    }
  };
  return (
    <div className="sh-card">
      <a className="sh-card-main" href={href({ name: 'files', projectId: p.id })}>
        <div className="sh-card-title">{p.name}</div>
        <div className="sh-muted">
          {p.role} · updated {timeAgo(p.updatedAt)}
        </div>
      </a>
      {canManageProject(p.role) && (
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
