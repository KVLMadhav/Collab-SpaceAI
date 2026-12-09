import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { createWorkspaceBody } from '@collab/shared';
import { client } from '../api.ts';
import { ErrorState, Status } from '../components/Status.tsx';
import { useLoad } from '../useLoad.ts';

export function WorkspacesPage() {
  const navigate = useNavigate();
  const { data, error, loading, reload } = useLoad(() => client.workspaces(), []);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [formError, setFormError] = useState<unknown>(null);
  const [validation, setValidation] = useState<string | null>(null);

  async function create(e: FormEvent) {
    e.preventDefault();
    const parsed = createWorkspaceBody.safeParse({ name });
    if (!parsed.success) return setValidation('Workspace name must be 1 to 120 characters.');
    setValidation(null);
    // One request at a time: a double click must not create two workspaces.
    if (busy) return;
    setBusy(true);
    setFormError(null);
    try {
      const ws = await client.createWorkspace(parsed.data.name);
      navigate(`/w/${ws.id}`);
    } catch (err) {
      setFormError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="page">
      <h1>Your workspaces</h1>
      {loading && <Status kind="loading">Loading workspaces…</Status>}
      {error !== null && <ErrorState error={error} onRetry={() => void reload()} />}
      {data && data.items.length === 0 && <Status kind="empty">You are not in any workspace yet. Create one below.</Status>}
      {data && data.items.length > 0 && (
        <ul className="workspace-list">
          {data.items.map((w) => (
            <li key={w.id}>
              <Link to={`/w/${w.id}`}>{w.name}</Link>
              <span className="meta">
                {w.role} · {w.memberCount} {w.memberCount === 1 ? 'member' : 'members'}
              </span>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={create} className="inline-form" noValidate>
        <label>
          New workspace name
          <input value={name} maxLength={120} aria-invalid={!!validation} onChange={(e) => setName(e.target.value)} />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? 'Creating…' : 'Create workspace'}
        </button>
      </form>
      {validation && <Status kind="error">{validation}</Status>}
      {formError !== null && <ErrorState error={formError} />}
    </section>
  );
}
