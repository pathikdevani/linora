// Hash router (web-app.md): #/login, #/signup, #/ (projects), #/p/:projectId (files), #/f/:fileId/:pageId?
// (editor), #/tokens, #/demo (offline editor).

export type Route =
  | { name: 'login' }
  | { name: 'signup' }
  | { name: 'projects' }
  | { name: 'files'; projectId: string }
  | { name: 'editor'; fileId: string; pageId: string | null }
  | { name: 'tokens' }
  | { name: 'demo' };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  switch (parts[0]) {
    case 'login':
      return { name: 'login' };
    case 'signup':
      return { name: 'signup' };
    case 'p':
      return parts[1] ? { name: 'files', projectId: parts[1] } : { name: 'projects' };
    case 'f':
      return parts[1] ? { name: 'editor', fileId: parts[1], pageId: parts[2] ?? null } : { name: 'projects' };
    case 'tokens':
      return { name: 'tokens' };
    case 'demo':
      return { name: 'demo' };
    default:
      return { name: 'projects' };
  }
}

export function href(r: Route): string {
  switch (r.name) {
    case 'files':
      return `#/p/${encodeURIComponent(r.projectId)}`;
    case 'editor':
      return `#/f/${encodeURIComponent(r.fileId)}${r.pageId ? `/${encodeURIComponent(r.pageId)}` : ''}`;
    case 'projects':
      return '#/';
    default:
      return `#/${r.name}`;
  }
}

export function go(r: Route, replace = false): void {
  const target = href(r);
  if (location.hash === target) return;
  if (replace) history.replaceState(null, '', target);
  else location.hash = target;
  if (replace) window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** Hash changes (also fired by go(..., true)); the React app reads location.hash through useSyncExternalStore. */
export function subscribeHash(cb: () => void): () => void {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

export const currentHash = (): string => location.hash;
