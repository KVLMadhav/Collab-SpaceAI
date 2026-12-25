import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth.jsx';
import { ErrorState, Status } from '../components/Status.jsx';

/** The signed-in person's own account. Deleting asks for the password again and cannot be undone. */
export function AccountPage() {
  const { user, deleteAccount } = useAuth();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const owned = error?.code === 'OWNS_SHARED_WORKSPACES' ? error.details.workspaces : null;

  async function submit(e) {
    e.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError(null);
    try {
      await deleteAccount(password); // signed out afterwards, so this page goes away
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <section className="page">
      <h1>Your account</h1>
      <p>
        {user.displayName} · {user.email}
      </p>
      <p>
        <Link to="/settings/notifications">Notification settings</Link>
      </p>
      <h2>Delete account</h2>
      <p>This cannot be undone.</p>
      <ul>
        <li>Your name, email, sessions, notifications and the text of all your comments are erased.</li>
        <li>Workspaces where you are the only member are deleted with everything in them.</li>
        <li>Sheets in shared workspaces stay, and show “Deleted user” where your name was. Text you typed in a sheet stays too.</li>
      </ul>
      <form className="inline-form" onSubmit={submit} noValidate>
        <label>
          Your password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button type="submit" disabled={busy || !password}>
          {busy ? 'Deleting…' : 'Delete my account'}
        </button>
      </form>
      {error?.code === 'WRONG_PASSWORD' && <Status kind="error">The password is not correct.</Status>}
      {owned && (
        <div className="status status-error" role="alert">
          Other people use these workspaces and you are their only owner. Transfer ownership first:
          <ul>
            {owned.map((w) => (
              <li key={w.id}>
                <Link to={`/w/${w.id}/members`}>{w.name}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error !== null && error.code !== 'WRONG_PASSWORD' && !owned && <ErrorState error={error} />}
    </section>
  );
}
