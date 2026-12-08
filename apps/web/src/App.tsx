import { Link, Route, Routes } from 'react-router-dom';
import { Protected, useAuth } from './auth.tsx';
import { AuthPage } from './pages/AuthPage.tsx';
import { WorkspacesPage } from './pages/WorkspacesPage.tsx';
import { WorkspacePage } from './pages/WorkspacePage.tsx';

function Shell({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  return (
    <>
      <header className="topbar">
        <Link to="/">Collab Space AI</Link>
        {user && (
          <span>
            {user.displayName} <button onClick={() => void logout()}>Sign out</button>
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
      <Route path="/w/:workspaceId" element={<Protected><Shell><WorkspacePage /></Shell></Protected>} />
      <Route path="*" element={<Shell><p>Page not found. <Link to="/">Go home</Link></p></Shell>} />
    </Routes>
  );
}
