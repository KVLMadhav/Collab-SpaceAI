import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import type { UserDto } from '@collab/shared';
import { ApiError, client } from './api.ts';
import { Status } from './components/Status.tsx';

interface AuthState {
  user: UserDto | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  signup: (email: string, password: string, displayName: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDto | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Ask the server who we are; a refresh is attempted automatically if the access cookie expired.
    client
      .me()
      .catch(async (e) => {
        if (e instanceof ApiError && e.status === 401) {
          const r = await fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'same-origin' });
          if (r.ok) return client.me();
        }
        return null;
      })
      .then((r) => setUser(r?.user ?? null))
      .finally(() => setLoading(false));
  }, []);

  const login = useCallback(async (email: string, password: string) => setUser((await client.login(email, password)).user), []);
  const signup = useCallback(
    async (email: string, password: string, displayName: string) =>
      setUser((await client.signup(email, password, displayName)).user),
    [],
  );
  const logout = useCallback(async () => {
    await client.logout().catch(() => undefined);
    setUser(null);
  }, []);

  const value = useMemo(() => ({ user, loading, login, signup, logout }), [user, loading, login, signup, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

/** Hides pages from signed-out users. This is convenience only: the backend enforces access. */
export function Protected({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <Status kind="loading">Checking your session…</Status>;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname + location.search + location.hash }} />;
  return <>{children}</>;
}
