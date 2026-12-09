import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import type { UserDto } from '@collab/shared';
import { ApiError, client, tryRefresh } from './api.ts';
import { ErrorState, Status } from './components/Status.tsx';

interface AuthState {
  user: UserDto | null;
  loading: boolean;
  /** Set when the session check failed for a reason other than "not signed in" (rate limit, outage). */
  error: unknown;
  retry: () => void;
  login: (email: string, password: string) => Promise<void>;
  signup: (email: string, password: string, displayName: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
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

  const login = useCallback(async (email: string, password: string) => setUser((await client.login(email, password)).user), []);
  const signup = useCallback(
    async (email: string, password: string, displayName: string) => setUser((await client.signup(email, password, displayName)).user),
    [],
  );
  const logout = useCallback(async () => {
    await client.logout().catch(() => undefined);
    setUser(null);
  }, []);

  const value = useMemo(
    () => ({ user, loading, error, retry, login, signup, logout }),
    [user, loading, error, retry, login, signup, logout],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

/** Hides pages from signed-out users. This is convenience only: the backend enforces access. */
export function Protected({ children }: { children: ReactNode }) {
  const { user, loading, error, retry } = useAuth();
  const location = useLocation();
  if (loading) return <Status kind="loading">Checking your session…</Status>;
  if (error !== null && !user) return <ErrorState error={error} onRetry={retry} />;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname + location.search + location.hash }} />;
  return <>{children}</>;
}
