// Shared pieces of the account screens: top bar, error line, inline prompt (create/rename without a modal).

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { errorText } from './api.ts';
import { api, userStore } from './appState.ts';
import { initials } from './format.ts';
import { go } from './router.ts';
import { useStore } from './useStore.ts';

export function Topbar({ crumbs }: { crumbs: ReactNode[] }) {
  const user = useStore(userStore);
  const logout = async () => {
    await api.call('logout').catch(() => {});
    userStore.set(null);
    go({ name: 'login' });
  };
  return (
    <header className="sh-top">
      <a className="sh-brand" href="#/">
        <span className="logo" />
        Linora
      </a>
      <nav className="sh-crumbs">
        {crumbs.map((c, i) => (
          <span key={i} className="sh-crumb">
            {i > 0 && <span className="sh-sep">/</span>}
            {c}
          </span>
        ))}
      </nav>
      <div className="sh-spacer" />
      {user && (
        <div className="sh-user">
          <a href="#/tokens" className="sh-link">
            Access tokens
          </a>
          <span className="sh-avatar" title={`${user.name} <${user.email}>`}>
            {initials(user.name)}
          </span>
          <button className="sh-btn ghost" onClick={() => void logout()}>
            Log out
          </button>
        </div>
      )}
    </header>
  );
}

export function ErrorLine({ error }: { error: unknown }) {
  return (
    <div className="sh-error" role="alert">
      {error ? errorText(error) : ''}
    </div>
  );
}

/** Inline create/rename form; `onSubmit` errors are shown under it. */
export function PromptRow({ label, initial, onSubmit, onCancel }: { label: string; initial: string; onSubmit: (value: string) => Promise<void>; onCancel: () => void }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const v = value.trim();
    if (!v || busy) return;
    setBusy(true);
    try {
      await onSubmit(v);
    } catch (x) {
      setError(x);
      setBusy(false);
    }
  };
  return (
    <form className="sh-prompt" onSubmit={(e) => void submit(e)}>
      <input ref={input} className="sh-input" value={value} aria-label={label} maxLength={200} onChange={(e) => setValue(e.target.value)} />
      <button className="sh-btn primary" type="submit" disabled={busy}>
        {label}
      </button>
      <button className="sh-btn ghost" type="button" onClick={onCancel}>
        Cancel
      </button>
      <ErrorLine error={error} />
    </form>
  );
}

/** Loads data on mount and on `reload()`; ignores results that arrive after unmount. */
export function useLoad<T>(load: () => Promise<T>, deps: readonly unknown[]): { data: T | null; error: unknown; reload: () => Promise<void>; setError: (e: unknown) => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const alive = useRef(true);
  const loadRef = useRef(load);
  loadRef.current = load;
  const reload = useRef(async () => {
    try {
      const d = await loadRef.current();
      if (!alive.current) return;
      setData(d);
      setError(null);
    } catch (x) {
      if (alive.current) setError(x);
    }
  }).current;
  useEffect(() => {
    alive.current = true;
    void reload();
    return () => {
      alive.current = false;
    };
  }, deps);
  return { data, error, reload, setError };
}
