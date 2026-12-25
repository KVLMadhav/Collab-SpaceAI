import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ApiError, client, tryRefresh } from './api.js';
import { ErrorState, Status } from './components/Status.jsx';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // Ask the server who we are (one silent refresh is tried on 401). Only a 401 means
    // "signed out": a rate limit, outage or network error must not send a signed-in person to the
    // sign-in page, so those keep the page and offer a retry instead.
    setLoading(true);
    setError(null);
    client
      .me()
      .catch(async (e) => {
        // /auth/* calls are not refreshed automatically: try once, here, if the access cookie expired.
        if (e instanceof ApiError && e.status === 401 && (await tryRefresh())) return client.me();
        throw e;
      })
      .then((r) => setUser(r.user))
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) setUser(null);
        else setError(e);
      })
      .finally(() => setLoading(false));
  }, [attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const login = useCallback(async (email, password) => setUser((await client.login(email, password)).user), []);
  const signup = useCallback(async (email, password, displayName) => setUser((await client.signup(email, password, displayName)).user), []);
  const logout = useCallback(async () => {
    await client.logout().catch(() => undefined);
    setUser(null);
  }, []);

  /** Unlike logout, an error is passed on: the account still exists then. */
  const deleteAccount = useCallback(async (password) => {
    await client.deleteAccount(password);
    setUser(null);
  }, []);

  const value = useMemo(
    () => ({ user, loading, error, retry, login, signup, logout, deleteAccount }),
    [user, loading, error, retry, login, signup, logout, deleteAccount],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

/** Hides pages from signed-out users. This is convenience only: the backend enforces access. */
export function Protected({ children }) {
  const { user, loading, error, retry } = useAuth();
  const location = useLocation();
  if (loading) return <Status kind="loading">Checking your session…</Status>;
  if (error !== null && !user) return <ErrorState error={error} onRetry={retry} />;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname + location.search + location.hash }} />;
  return <>{children}</>;
}
