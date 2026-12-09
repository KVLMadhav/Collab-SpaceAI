import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { loginBody, signupBody } from '@collab/shared';
import { useAuth } from '../auth.tsx';
import { ErrorState, Status } from '../components/Status.tsx';

export function AuthPage({ mode }: { mode: 'login' | 'signup' }) {
  const { user, login, signup } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [validation, setValidation] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  if (user) return <Navigate to="/" replace />;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    // Same Zod schema as the server, for instant feedback. The server still validates.
    const parsed =
      mode === 'signup'
        ? signupBody.safeParse({ email, password, displayName })
        : loginBody.safeParse({ email, password });
    if (!parsed.success) {
      setValidation(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
      return;
    }
    setValidation([]);
    setBusy(true);
    try {
      if (mode === 'signup') await signup(email, password, displayName);
      else await login(email, password);
      navigate((location.state as { from?: string } | null)?.from ?? '/', { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth">
      <p className="brand">Collab Space AI</p>
      <h1>{mode === 'login' ? 'Sign in' : 'Create an account'}</h1>
      <form onSubmit={onSubmit} noValidate>
        {mode === 'signup' && (
          <label>
            Display name
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} autoComplete="name" />
          </label>
        )}
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
          />
        </label>
        {validation.length > 0 && (
          <Status kind="error">
            <ul>
              {validation.map((v) => (
                <li key={v}>{v}</li>
              ))}
            </ul>
          </Status>
        )}
        {error !== null && <ErrorState error={error} />}
        <button type="submit" disabled={busy}>
          {busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}
        </button>
      </form>
      <p>
        {mode === 'login' ? (
          <Link to="/signup">Need an account? Sign up</Link>
        ) : (
          <Link to="/login">Already have an account? Sign in</Link>
        )}
      </p>
    </main>
  );
}
