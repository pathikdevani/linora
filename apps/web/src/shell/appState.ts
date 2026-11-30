// App-wide shell state outside React: the API client, the signed-in user and whether a backend answered
// the boot probe (no backend = static build or perf bench: the offline canvas).

import type { UserDto } from '@linorahq/shared';
import { HttpApi } from './api.ts';
import { go } from './router.ts';
import { ValueStore } from './store.ts';

export const api = new HttpApi('');
export const userStore = new ValueStore<UserDto | null>(null);

/**
 * App-level notice (ShellNotice in App.tsx): survives route changes, so a message raised while leaving the
 * editor ("Your access to this file was removed.") is still on screen on the next route.
 */
export const notice = new ValueStore<{ text: string; id: number } | null>(null);
let noticeId = 0;
export const notify = (text: string): void => notice.set({ text, id: ++noticeId });

/** Hash of a protected route the user was sent away from to log in; restored after login/signup. */
let returnTo: string | null = null;
export const setReturnTo = (hash: string | null): void => {
  returnTo = hash;
};
export const takeReturnTo = (): string | null => {
  const h = returnTo;
  returnTo = null;
  return h;
};

api.onUnauthorized = () => {
  userStore.set(null);
  setReturnTo(location.hash);
  go({ name: 'login' });
};
