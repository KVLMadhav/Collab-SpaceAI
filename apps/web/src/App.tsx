import { useEffect, useRef, useState } from 'react';
import { Link, Route, Routes, useLocation, useMatch, useNavigate, useParams } from 'react-router-dom';
import { Protected, useAuth } from './auth.tsx';
import { client } from './api.ts';
import { AuthPage } from './pages/AuthPage.tsx';
import { WorkspacesPage } from './pages/WorkspacesPage.tsx';
import { WorkspaceOverview, WorkspacePage } from './pages/WorkspacePage.tsx';
import { SheetPage } from './pages/SheetPage.tsx';
import { AssistantPage } from './pages/AssistantPage.tsx';
import { SearchPage } from './pages/SearchPage.tsx';
import { InvitePage, MembersPage, NotificationSettingsPage } from './pages/MembersPage.tsx';
import { NotificationBell } from './components/NotificationBell.tsx';
import { useOnline } from './components/useOnline.ts';

/** Remount per sheet so no editor state leaks from one sheet into another. */
function SheetRoute() {
  const { sheetId } = useParams();
  return <SheetPage key={sheetId} />;
}

/**
 * Workspace switcher in the top bar. The URL is the source of truth (/w/:workspaceId/...), so
 * switching is a navigation and refresh or a shared link opens the same workspace.
 */
function WorkspaceSwitcher() {
  const match = useMatch('/w/:workspaceId/*');
  const current = match?.params.workspaceId ?? '';
  const navigate = useNavigate();
  const [items, setItems] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    let stop = false;
    client
      .workspaces()
      .then((r) => !stop && setItems(r.items.map((w) => ({ id: w.id, name: w.name }))))
      .catch(() => {});
    return () => {
      stop = true;
    };
    // Reload when the person enters a workspace that is not listed yet (just created or joined).
  }, [current && !items.some((w) => w.id === current) ? current : '']); // eslint-disable-line react-hooks/exhaustive-deps
  if (items.length === 0) return null;
  return (
    <label className="inline switcher">
      <span className="sr-only">Workspace</span>
      <select aria-label="Switch workspace" value={current} onChange={(e) => navigate(e.target.value ? `/w/${e.target.value}` : '/')}>
        <option value="">All workspaces</option>
        {items.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * After an in-app navigation, move keyboard focus to the new page's main heading and update the
 * document title, so screen-reader users hear where they are (single-page apps do not announce this).
 */
function useRouteFocus() {
  const { pathname } = useLocation();
  // The path we last handled: the first page load is left alone (the browser starts at the top), and
  // StrictMode's double effect run in development does not count as a navigation.
  const last = useRef(pathname);
  useEffect(() => {
    if (last.current === pathname) return;
    last.current = pathname;
    let tries = 0;
    const t = setInterval(() => {
      const h1 = document.querySelector<HTMLElement>('main h1');
      if (h1 || ++tries > 30) clearInterval(t);
      if (!h1) return;
      if (!h1.hasAttribute('tabindex')) h1.setAttribute('tabindex', '-1');
      // Do not steal focus from a control inside the page that already took it (e.g. a dialog).
      if (document.activeElement === document.body || document.activeElement?.closest('header.topbar, .sidebar'))
        h1.focus({ preventScroll: true });
    }, 50);
    return () => clearInterval(t);
  }, [pathname]);
  // Keep the document title in step with the page's main heading (it can load after the route changes).
  useEffect(() => {
    const update = () => {
      const h1 = document.querySelector('main h1')?.textContent?.trim();
      const next = h1 ? `${h1} · Collab Space AI` : 'Collab Space AI';
      if (document.title !== next) document.title = next;
    };
    update();
    const main = document.getElementById('main');
    if (!main) return;
    const obs = new MutationObserver(update);
    obs.observe(main, { childList: true, subtree: true, characterData: true });
    return () => obs.disconnect();
  }, []);
}

function Shell({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const online = useOnline();
  useRouteFocus();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <header className="topbar">
        <nav aria-label="Primary" className="topbar-left">
          <Link to="/">Collab Space AI</Link>
          {user && <WorkspaceSwitcher />}
        </nav>
        {user && (
          <span className="topbar-right">
            <NotificationBell /> <span>{user.displayName}</span> <button onClick={() => void logout()}>Sign out</button>
          </span>
        )}
      </header>
      {!online && (
        <div className="status status-warn offline-banner" role="alert">
          You are offline. Changes you type in a sheet stay in this tab and are sent when the connection returns. Other actions need a
          connection.
        </div>
      )}
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<AuthPage mode="login" />} />
      <Route path="/signup" element={<AuthPage mode="signup" />} />
      <Route
        path="/"
        element={
          <Protected>
            <Shell>
              <WorkspacesPage />
            </Shell>
          </Protected>
        }
      />
      <Route
        path="/w/:workspaceId"
        element={
          <Protected>
            <Shell>
              <WorkspacePage />
            </Shell>
          </Protected>
        }
      >
        <Route index element={<WorkspaceOverview />} />
        <Route path="s/:sheetId" element={<SheetRoute />} />
        <Route path="members" element={<MembersPage />} />
        <Route path="assistant" element={<AssistantPage />} />
        <Route path="search" element={<SearchPage />} />
      </Route>
      <Route
        path="/invite"
        element={
          <Protected>
            <Shell>
              <InvitePage />
            </Shell>
          </Protected>
        }
      />
      <Route
        path="/settings/notifications"
        element={
          <Protected>
            <Shell>
              <NotificationSettingsPage />
            </Shell>
          </Protected>
        }
      />
      <Route
        path="*"
        element={
          <Shell>
            <h1>Page not found</h1>
            <p>
              This address does not match any page. <Link to="/">Go to your workspaces</Link>
            </p>
          </Shell>
        }
      />
    </Routes>
  );
}
