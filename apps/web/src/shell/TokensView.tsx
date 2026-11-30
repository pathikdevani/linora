// Personal access tokens: create (secret shown once), list, revoke.

import { useState, type FormEvent } from 'react';
import { api } from './appState.ts';
import { timeAgo } from './format.ts';
import { ErrorLine, Topbar, useLoad } from './ui.tsx';

const SCOPES = ['files:read', 'files:write', 'projects:admin'] as const;
type Scope = (typeof SCOPES)[number];

export function TokensView() {
  const tokens = useLoad(() => api.call('listTokens'), []);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ReadonlySet<Scope>>(() => new Set<Scope>(['files:read', 'files:write']));
  const [days, setDays] = useState('30');
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const chosen = SCOPES.filter((s) => scopes.has(s));
    if (!chosen.length) return setError(new Error('Pick at least one scope.'));
    try {
      const res = await api.call('createToken', {}, { name: name.trim(), scopes: chosen, expiresInDays: days ? Number(days) : undefined });
      setName('');
      setSecret(res.secret);
      await tokens.reload();
    } catch (x) {
      setError(x);
    }
  };
  const revoke = async (id: string, label: string) => {
    if (!confirm(`Revoke "${label}"? Agents using it stop working at once.`)) return;
    try {
      await api.call('revokeToken', { tokenId: id });
      await tokens.reload();
    } catch (x) {
      setError(x);
    }
  };
  const toggle = (s: Scope, on: boolean) =>
    setScopes((prev) => {
      const next = new Set(prev);
      if (on) next.add(s);
      else next.delete(s);
      return next;
    });

  return (
    <>
      <Topbar crumbs={['Access tokens']} />
      <main className="sh-main narrow">
        <h2>Personal access tokens</h2>
        <p className="sh-muted">Tokens let scripts and agents (MCP) use the API as you. Treat them like passwords.</p>
        <form className="sh-token-form" onSubmit={(e) => void create(e)}>
          <label className="sh-label">
            Name
            <input className="sh-input" placeholder="e.g. Claude agent" required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="sh-scopes">
            {SCOPES.map((s) => (
              <label key={s}>
                <input type="checkbox" checked={scopes.has(s)} onChange={(e) => toggle(s, e.target.checked)} /> {s}
              </label>
            ))}
          </div>
          <label className="sh-label">
            Expires
            <select className="sh-input" value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">1 year</option>
              <option value="">No expiry</option>
            </select>
          </label>
          <button className="sh-btn primary" type="submit">
            Create token
          </button>
        </form>
        {secret && (
          <div className="sh-secret">
            <b>Copy this token now. It is shown only once.</b>
            <code>{secret}</code>
          </div>
        )}
        <ErrorLine error={error ?? tokens.error} />
        <div className="sh-tokens">
          {tokens.data?.length === 0 && <div className="sh-muted">No tokens yet.</div>}
          {tokens.data?.map((t) => (
            <div key={t.id} className="sh-token">
              <div>
                <div>{t.name}</div>
                <div className="sh-muted">
                  {t.scopes.join(', ')} · created {timeAgo(t.createdAt)}
                  {t.lastUsedAt ? ` · used ${timeAgo(t.lastUsedAt)}` : ''}
                  {t.expiresAt ? ` · expires ${new Date(t.expiresAt).toLocaleDateString()}` : ''}
                </div>
              </div>
              <button className="sh-btn ghost small danger" onClick={() => void revoke(t.id, t.name)}>
                Revoke
              </button>
            </div>
          ))}
        </div>
      </main>
    </>
  );
}
