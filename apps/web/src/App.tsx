import { Link, Route, Routes, useParams } from 'react-router-dom';
import { Protected, useAuth } from './auth.tsx';
import { AuthPage } from './pages/AuthPage.tsx';
import { WorkspacesPage } from './pages/WorkspacesPage.tsx';
import { WorkspaceOverview, WorkspacePage } from './pages/WorkspacePage.tsx';
import { SheetPage } from './pages/SheetPage.tsx';
import { AssistantPage } from './pages/AssistantPage.tsx';
import { InvitePage, MembersPage, NotificationSettingsPage } from './pages/MembersPage.tsx';
import { NotificationBell } from './components/NotificationBell.tsx';

/** Remount per sheet so no editor state leaks from one sheet into another. */
function SheetRoute() {
  const { sheetId } = useParams();
  return <SheetPage key={sheetId} />;
}

function Shell({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  return (
    <>
      <header className="topbar">
        <Link to="/">Collab Space AI</Link>
        {user && (
          <span className="topbar-right">
            <NotificationBell /> {user.displayName} <button onClick={() => void logout()}>Sign out</button>
          </span>
        )}
      </header>
      <main>{children}</main>
    </>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<AuthPage mode="login" />} />
      <Route path="/signup" element={<AuthPage mode="signup" />} />
      <Route path="/" element={<Protected><Shell><WorkspacesPage /></Shell></Protected>} />
      <Route path="/w/:workspaceId" element={<Protected><Shell><WorkspacePage /></Shell></Protected>}>
        <Route index element={<WorkspaceOverview />} />
        <Route path="s/:sheetId" element={<SheetRoute />} />
        <Route path="members" element={<MembersPage />} />
        <Route path="assistant" element={<AssistantPage />} />
      </Route>
      <Route path="/invite" element={<Protected><Shell><InvitePage /></Shell></Protected>} />
      <Route path="/settings/notifications" element={<Protected><Shell><NotificationSettingsPage /></Shell></Protected>} />
      <Route path="*" element={<Shell><p>Page not found. <Link to="/">Go home</Link></p></Shell>} />
    </Routes>
  );
}
