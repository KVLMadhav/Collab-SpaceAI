import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from './auth.jsx';
import { App } from './App.jsx';
import { ExportSection } from './pages/MembersPage.jsx';

// Component tests with a stubbed fetch. The behaviour of the server is covered by LifecycleTest (Java).

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });

function openAccountPage(deleteReply) {
  const calls = [];
  // jsdom has no EventSource; the notification bell opens one.
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      if (url === '/api/v1/auth/me') return json(200, { user: { id: 'u1', email: 'ann@example.com', displayName: 'Ann' } });
      if (url === '/api/v1/auth/delete-account') {
        calls.push(JSON.parse(init.body));
        return deleteReply();
      }
      return json(200, { items: [], nextCursor: null, unreadCount: 0 });
    }),
  );
  render(
    <MemoryRouter initialEntries={['/settings/account']}>
      <AuthProvider>
        <App />
      </AuthProvider>
    </MemoryRouter>,
  );
  return calls;
}

describe('account deletion', () => {
  it('needs the password and signs the person out', async () => {
    const calls = openAccountPage(() => json(204));
    const button = await screen.findByRole('button', { name: 'Delete my account' });
    expect(button).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Your password'), 'secret words');
    await userEvent.click(button);
    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    expect(calls).toEqual([{ password: 'secret words' }]);
  });

  it('names the workspaces that need a new owner', async () => {
    openAccountPage(() =>
      json(409, { error: { code: 'OWNS_SHARED_WORKSPACES', message: 'x', details: { workspaces: [{ id: 'w1', name: 'Design team' }] } } }),
    );
    await userEvent.type(await screen.findByLabelText('Your password'), 'secret words');
    await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    expect(await screen.findByRole('link', { name: 'Design team' })).toHaveAttribute('href', '/w/w1/members');
    expect(screen.getByRole('button', { name: 'Delete my account' })).toBeEnabled();
  });

  it('says when the password is wrong', async () => {
    openAccountPage(() => json(403, { error: { code: 'WRONG_PASSWORD', message: 'x' } }));
    await userEvent.type(await screen.findByLabelText('Your password'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    expect(await screen.findByText('The password is not correct.')).toBeInTheDocument();
  });
});

describe('workspace export', () => {
  async function clickDownload(body) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, body)),
    );
    const createObjectURL = vi.fn(() => 'blob:x');
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<ExportSection workspaceId="w1" />);
    await userEvent.click(screen.getByRole('button', { name: 'Download workspace' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download workspace' })).toBeEnabled());
    return createObjectURL;
  }

  it('downloads a complete export', async () => {
    expect(await clickDownload({ format: 'collab-space-export', complete: true })).toHaveBeenCalledTimes(1);
  });

  it('never saves an export that was cut off', async () => {
    expect(await clickDownload({ format: 'collab-space-export' })).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});
