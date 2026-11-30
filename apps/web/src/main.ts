// Boot (web-app.md): probe the API, then render the React app (ADR 0025). With a server: login -> projects
// -> files -> editor on the live file. Without one (static build, perf bench): the offline canvas.

import './style/editor.css';
import './style/shell.css';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiError, ServerUnavailable } from './shell/api.ts';
import { App } from './shell/App.tsx';
import { api, userStore } from './shell/appState.ts';

async function boot(): Promise<void> {
  let serverAvailable = false;
  try {
    const me = await api.call('me');
    userStore.set(me.user);
    serverAvailable = true;
  } catch (err) {
    serverAvailable = err instanceof ApiError; // 401 = server up, not logged in
    if (!(err instanceof ApiError) && !(err instanceof ServerUnavailable)) throw err;
  }
  createRoot(document.getElementById('root') as HTMLElement).render(createElement(App, { serverAvailable }));
}

void boot();
