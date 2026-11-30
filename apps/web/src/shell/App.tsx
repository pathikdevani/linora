// Route switch (web-app.md). Account screens render inside #shell; the editor route is a lazy chunk
// (engine, editor, sync client, panels) that renders #app. Without a backend every route opens the
// offline canvas, which is what tools/bench loads.

import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { notice, setReturnTo, userStore } from './appState.ts';
import { AuthView } from './AuthView.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { FilesView } from './FilesView.tsx';
import { ProjectsView } from './ProjectsView.tsx';
import { currentHash, go, parseRoute, subscribeHash, type Route } from './router.ts';
import { TokensView } from './TokensView.tsx';
import { useStore } from './useStore.ts';

const EditorRoute = lazy(() => import('./EditorRoute.tsx'));

function Redirect({ to, from }: { to: Route; from?: string }) {
  useLayoutEffect(() => {
    if (from !== undefined) setReturnTo(from);
    go(to, true);
  }, [to, from]);
  return null;
}

function Loading() {
  return <div className="sh-loading" aria-busy="true" />;
}

const NOTICE_MS = 5000;

/** App-level toast (appState.notify): shown above every route for a few seconds, also across navigation. */
function ShellNotice() {
  const n = useStore(notice);
  const [shown, setShown] = useState<number>(-1);
  useEffect(() => {
    if (!n) return;
    setShown(n.id);
    const t = window.setTimeout(() => setShown((s) => (s === n.id ? -1 : s)), NOTICE_MS);
    return () => clearTimeout(t);
  }, [n]);
  return (
    <div className={`ln-notice${n && shown === n.id ? ' show' : ''}`} role="status" aria-live="polite">
      {n?.text}
    </div>
  );
}

export function App({ serverAvailable }: { serverAvailable: boolean }) {
  return (
    <>
      <Routes serverAvailable={serverAvailable} />
      <ShellNotice />
    </>
  );
}

function Routes({ serverAvailable }: { serverAvailable: boolean }) {
  const hash = useSyncExternalStore(subscribeHash, currentHash);
  const route = useMemo(() => parseRoute(hash), [hash]);
  const user = useStore(userStore);
  const inEditor = route.name === 'demo' || route.name === 'editor' || !serverAvailable;
  useLayoutEffect(() => {
    if (!inEditor) document.title = 'Linora';
  }, [inEditor]);

  if (route.name === 'demo' || !serverAvailable) {
    return (
      <ErrorBoundary label="Editor">
        <Suspense fallback={<Loading />}>
          <EditorRoute mode="demo" serverAvailable={serverAvailable} />
        </Suspense>
      </ErrorBoundary>
    );
  }
  if (route.name === 'editor') {
    if (!user) return <Redirect to={{ name: 'login' }} from={hash} />;
    return (
      <ErrorBoundary key={route.fileId} label="Editor">
        <Suspense fallback={<Loading />}>
          {/* keyed by file: a page switch inside the file keeps the editor (and its WebGL context) mounted */}
          <EditorRoute key={route.fileId} mode="file" fileId={route.fileId} pageId={route.pageId} />
        </Suspense>
      </ErrorBoundary>
    );
  }
  let view;
  if (route.name === 'login' || route.name === 'signup') {
    if (user) return <Redirect to={{ name: 'projects' }} />;
    view = <AuthView key={route.name} mode={route.name} offlineAvailable />;
  } else if (!user) {
    return <Redirect to={{ name: 'login' }} from={hash} />;
  } else if (route.name === 'files') {
    view = <FilesView key={route.projectId} projectId={route.projectId} />;
  } else if (route.name === 'tokens') {
    view = <TokensView />;
  } else {
    view = <ProjectsView />;
  }
  return (
    <div id="shell">
      <ErrorBoundary key={hash} label="This screen">
        {view}
      </ErrorBoundary>
    </div>
  );
}
