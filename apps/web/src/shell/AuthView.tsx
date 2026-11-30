// Login and signup (session cookie + CSRF handled by HttpApi).

import { useState, type FormEvent } from 'react';
import { api, takeReturnTo, userStore } from './appState.ts';
import { go } from './router.ts';
import { ErrorLine } from './ui.tsx';

export function AuthView({ mode, offlineAvailable }: { mode: 'login' | 'signup'; offlineAvailable: boolean }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const signup = mode === 'signup';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = signup ? await api.call('signup', {}, { email: email.trim(), password, name: name.trim() }) : await api.call('login', {}, { email: email.trim(), password });
      userStore.set(res.user);
      const back = takeReturnTo();
      if (back) location.hash = back;
      else go({ name: 'projects' });
    } catch (x) {
      setError(x);
      setBusy(false);
    }
  };

  return (
    <div className="sh-auth">
      <div className="sh-auth-card">
        <div className="sh-auth-head">
          <span className="logo" />
          <h1>{signup ? 'Create your account' : 'Log in to Linora'}</h1>
        </div>
        <form className="sh-auth-form" onSubmit={(e) => void submit(e)}>
          {signup && (
            <label className="sh-label">
              Name
              <input className="sh-input" name="name" autoComplete="name" required placeholder="Ada Lovelace" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
            </label>
          )}
          <label className="sh-label">
            Email
            <input className="sh-input" type="email" name="email" autoComplete="email" required placeholder="you@company.com" autoFocus={!signup} value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="sh-label">
            Password
            <input
              className="sh-input"
              type="password"
              name="password"
              autoComplete={signup ? 'new-password' : 'current-password'}
              required
              minLength={signup ? 8 : undefined}
              placeholder={signup ? 'At least 8 characters' : ''}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <ErrorLine error={error} />
          <button className="sh-btn primary wide" type="submit" disabled={busy}>
            {signup ? 'Create account' : 'Log in'}
          </button>
        </form>
        <p className="sh-muted">
          {signup ? (
            <span>
              Have an account? <a href="#/login">Log in</a>
            </span>
          ) : (
            <span>
              New here? <a href="#/signup">Create an account</a>
            </span>
          )}
        </p>
        {offlineAvailable && (
          <p className="sh-muted">
            <a href="#/demo">Try the offline canvas</a> (nothing is saved)
          </p>
        )}
      </div>
    </div>
  );
}
