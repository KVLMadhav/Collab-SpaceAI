import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from './api.js';
import { ErrorState } from './components/Status.jsx';
import { AuthProvider } from './auth.jsx';
import { AuthPage } from './pages/AuthPage.jsx';
import { WorkspacesPage } from './pages/WorkspacesPage.jsx';

// These are component tests with a stubbed fetch. They prove the UI states render;
// they do NOT prove the real backend works (that is covered by the Java backend tests).

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubFetch(routes) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      const hit = Object.entries(routes).find(([k]) => url.startsWith(k));
      const r = hit?.[1] ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: 'nf', requestId: 'x' } } };
      return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
    }),
  );
}

describe('ErrorState', () => {
  it.each([
    [401, /session has ended/i],
    [403, /do not have permission/i],
    [404, /not found, or you do not have access/i],
    [500, /went wrong on the server/i],
    [0, /cannot reach the server/i],
  ])('maps HTTP %s to a clear message', (status, text) => {
    render(<ErrorState error={new ApiError(status, 'X', 'm')} />);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
  });
});

it('a wrong password is not reported as an ended session', () => {
  render(<ErrorState error={new ApiError(401, 'INVALID_CREDENTIALS', 'm')} />);
  expect(screen.getByRole('alert')).toHaveTextContent('The email or password is not correct.');
});

describe('AuthPage', () => {
  it('shows validation errors before calling the server', async () => {
    stubFetch({
      '/api/v1/auth/me': { status: 401, body: { error: { code: 'UNAUTHENTICATED', message: 'x', requestId: 'r' } } },
      '/api/v1/auth/refresh': { status: 401 },
    });
    render(
      <MemoryRouter>
        <AuthProvider>
          <AuthPage mode="signup" />
        </AuthProvider>
      </MemoryRouter>,
    );
    await userEvent.click(await screen.findByRole('button', { name: /create account/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/at least 12 characters/i);
    expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/auth/signup'))).toBe(false);
  });
});

describe('WorkspacesPage', () => {
  it('shows the empty state from a real-shaped API response', async () => {
    stubFetch({ '/api/v1/workspaces': { status: 200, body: { items: [], nextCursor: null } } });
    render(
      <MemoryRouter>
        <WorkspacesPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/loading/i);
    expect(await screen.findByText(/not in any workspace yet/i)).toBeInTheDocument();
  });

  it('shows a server error state', async () => {
    stubFetch({ '/api/v1/workspaces': { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'x', requestId: 'r' } } } });
    render(
      <MemoryRouter>
        <WorkspacesPage />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(/went wrong on the server/i);
  });
});
