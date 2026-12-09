import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { SHEET_CONTENT_REGISTRY, type SheetType, type WorkspaceRole } from '@collab/shared';
import { WorkspaceOverview, WorkspacePage } from './pages/WorkspacePage.tsx';
import { SheetPage } from './pages/SheetPage.tsx';
import { installFakeCollab } from './test-collab.ts';

// Component tests against an in-memory fake of the API (stubbed fetch) and of the real-time server
// (src/test-collab.ts, a stubbed WebSocket speaking the real protocol with real Yjs documents). They
// prove the screens send the right edits and render the right states; they do NOT prove the backend
// works (apps/api tests do) and they are not a two-browser test (apps/web/e2e/day3.mjs is).

const W = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TYPES: SheetType[] = ['RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM', 'NOTE'];

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function fakeServer(opts: { role?: WorkspaceRole; putStatus?: number; missing?: boolean } = {}) {
  const sheets = TYPES.map((type, i) => ({
    id: id(i + 1),
    workspaceId: W,
    type,
    title: `${type} sheet`,
    position: i,
    status: 'ACTIVE',
    createdBy: ME,
    lastEditedBy: ME,
    currentVersionId: id(100 + i),
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    archivedAt: null,
  }));
  const versions = new Map(sheets.map((s) => [s.id, 3]));
  const contents = new Map<string, unknown>(sheets.map((s) => [s.id, SHEET_CONTENT_REGISTRY[s.type].empty()]));
  const live = installFakeCollab(
    (sheetId) => {
      const sh = sheets.find((x) => x.id === sheetId);
      return sh && !opts.missing ? { type: sh.type, content: contents.get(sheetId) as never } : null;
    },
    { canEdit: (opts.role ?? 'EDITOR') !== 'VIEWER' },
  );
  const revision = (sheetId: string, n: number) => ({
    id: id(900 + n),
    number: n,
    reason: n === 1 ? 'created' : 'checkpoint',
    label: n === 2 ? 'Draft one' : null,
    createdBy: ME,
    createdByName: 'Me',
    createdAt: '2026-12-08T00:00:00.000Z',
    schemaVersion: 2,
    checksum: 'a'.repeat(64),
    byteSize: 40,
    contentVersion: n,
    restoredFromRevisionId: null,
    sheetId,
  });
  const contentDto = (sheetId: string) => {
    const s = sheets.find((x) => x.id === sheetId)!;
    return {
      sheetId,
      type: s.type,
      version: versions.get(sheetId)!,
      schemaVersion: 2,
      storedSchemaVersion: 2,
      content: contents.get(sheetId),
      checksum: 'b'.repeat(64),
      byteSize: 30,
      updatedBy: ME,
      updatedAt: '2026-12-08T00:00:00.000Z',
      latestRevision: revision(sheetId, 2),
      headInHistory: false,
    };
  };
  const calls: Call[] = [];
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const err = (status: number, code: string, message: string, details?: unknown) =>
    json(status, { error: { code, message, requestId: 'r', ...(details ? { details } : {}) } });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const url = String(input).replace('/api/v1', '');
      calls.push({ method, url, body });
      const path = url.split('?')[0]!;
      if (path === `/workspaces/${W}`)
        return json(200, { id: W, name: 'Team', role: opts.role ?? 'EDITOR', memberCount: 2, createdAt: '', updatedAt: '' });
      if (path === `/workspaces/${W}/presence`) return json(200, { items: [] });
      if (path === `/workspaces/${W}/members`)
        return json(200, { items: [{ userId: ME, email: 'me@x.test', displayName: 'Me', role: 'EDITOR', joinedAt: '' }] });
      if (path === `/workspaces/${W}/sheets`) {
        const status = new URL(`http://x${url}`).searchParams.get('status') ?? 'ACTIVE';
        return json(200, { items: sheets.filter((s) => s.status === status), nextCursor: null });
      }
      const m = /^\/workspaces\/[^/]+\/sheets\/([^/]+)(\/.*)?$/.exec(path);
      if (!m) return err(404, 'NOT_FOUND', 'Route not found');
      const [, sheetId, rest = ''] = m as unknown as [string, string, string?];
      if (opts.missing || !sheets.some((s) => s.id === sheetId)) return err(404, 'NOT_FOUND', 'Sheet not found');
      if (rest === '')
        return json(
          200,
          sheets.find((s) => s.id === sheetId),
        );
      if (rest === '/content' && method === 'GET') return json(200, contentDto(sheetId));
      if (rest === '/content' && method === 'PUT') {
        if (opts.putStatus === 409)
          return err(409, 'STALE_VERSION', 'This sheet changed', { currentVersion: 9, baseVersion: body.baseVersion });
        if (body.baseVersion !== versions.get(sheetId))
          return err(409, 'STALE_VERSION', 'stale', { currentVersion: versions.get(sheetId) });
        versions.set(sheetId, versions.get(sheetId)! + 1);
        contents.set(sheetId, body.content);
        return json(200, { ...contentDto(sheetId), unchanged: false, revisionsCreated: [] });
      }
      if (rest === '/checkpoint' && method === 'POST')
        return json(200, { ...contentDto(sheetId), unchanged: false, revisionsCreated: [revision(sheetId, 3)] });
      if (rest === '/links')
        return json(200, { outgoing: [], backlinks: [{ id: id(5), title: 'NOTE sheet', type: 'NOTE', status: 'ACTIVE' }] });
      if (rest === '/revisions') return json(200, { items: [revision(sheetId, 2), revision(sheetId, 1)], nextCursor: null });
      const rev = /^\/revisions\/([^/]+)(\/compare|\/restore)?$/.exec(rest);
      if (rev) {
        const n = rev[1] === id(902) ? 2 : 1;
        if (rev[2] === '/compare') {
          return json(200, {
            from: { revisionId: rev[1], number: n, checksum: 'a'.repeat(64), byteSize: 40 },
            to: { revisionId: null, number: null, label: 'Current', checksum: 'b'.repeat(64), byteSize: 30 },
            identical: false,
            checksumEqual: false,
            byteSizeDelta: -10,
            collections: [],
            fieldsChanged: ['text'],
          });
        }
        if (rev[2] === '/restore') {
          versions.set(sheetId, versions.get(sheetId)! + 1);
          contents.set(sheetId, { schemaVersion: 2, text: 'restored text', links: [] });
          live.reset(sheetId, { schemaVersion: 2, text: 'restored text', links: [] });
          return json(200, { ...contentDto(sheetId), unchanged: false, revisionsCreated: [revision(sheetId, 3)] });
        }
        return json(200, { ...revision(sheetId, n), content: { schemaVersion: 2, text: 'old text', links: [] } });
      }
      return err(404, 'NOT_FOUND', 'Route not found');
    }),
  );
  return { calls, contents, versions, live, puts: () => calls.filter((c) => c.method === 'PUT') };
}

function Where() {
  const l = useLocation();
  return <div data-testid="location">{l.pathname + l.search}</div>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/w/:workspaceId" element={<WorkspacePage />}>
          <Route index element={<WorkspaceOverview />} />
          <Route path="s/:sheetId" element={<SheetPage />} />
        </Route>
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

const sheetUrl = (n: number, q = '') => `/w/${W}/s/${id(n)}${q}`;
/** Wait until the live connection reports every local edit as acknowledged. */
const allSaved = async () => expect(await screen.findByText('Live: all changes saved')).toBeInTheDocument();
/** Content the (fake) real-time server holds for a sheet. */
const serverContent = <T,>(srv: { live: { content: (id: string) => unknown } }, n: number) => srv.live.content(id(n)) as T;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('sheet editors save validated content with stable IDs', () => {
  it('RICH_TEXT: adds a heading, formats text, saves structured spans', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(1));
    await userEvent.click(await screen.findByRole('button', { name: 'Add heading' }));
    fireEvent.change(screen.getByLabelText('Block 1 text'), { target: { value: 'Plan for **Friday**' } });
    const preview = document.querySelector('.rich-text h3')!; // H2 in the editor is an <h3> in the page
    expect(preview).toHaveTextContent('Plan for Friday');
    expect(preview.querySelector('strong')).toHaveTextContent('Friday');
    await allSaved();
    const doc = serverContent<{ blocks: { id: string; spans: unknown }[] }>(srv, 1);
    expect(doc.blocks[0]!.spans).toEqual([{ text: 'Plan for ' }, { text: 'Friday', marks: ['bold'] }]);
    expect(doc.blocks[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(srv.puts()).toHaveLength(0); // live edits go through the real-time connection, not PUT
  });

  it('TABLE: adds a number column and row, saves a typed cell', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(2));
    await userEvent.click(await screen.findByRole('button', { name: 'Add column' }));
    await userEvent.selectOptions(screen.getByLabelText('Column 1 type'), 'number');
    await userEvent.click(screen.getByRole('button', { name: 'Add row' }));
    fireEvent.change(screen.getByLabelText('Row 1 Column 1'), { target: { value: '42' } });
    await allSaved();
    const content = {
      content: serverContent<{ columns: { id: string; type: string }[]; rows: { cells: Record<string, unknown> }[] }>(srv, 2),
    };
    const col = content.content.columns[0]!;
    expect(col.type).toBe('number');
    expect(content.content.rows[0]!.cells[col.id]).toBe(42);
  });

  it('TASK_BOARD: adds a column, a task, an assignee and a due date', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(3));
    await userEvent.click(await screen.findByRole('button', { name: 'Add column' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add task to To do' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Me' }));
    fireEvent.change(screen.getByLabelText('Due'), { target: { value: '2027-01-15' } });
    await allSaved();
    const board = serverContent<{ tasks: { assigneeIds: string[]; dueDate: string; columnId: string }[]; columns: { id: string }[] }>(
      srv,
      3,
    );
    expect(board.tasks[0]).toMatchObject({ assigneeIds: [ME], dueDate: '2027-01-15', columnId: board.columns[0]!.id });
  });

  it('DIAGRAM: adds two shapes and connects them', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(4));
    await userEvent.click(await screen.findByRole('button', { name: 'Add shape' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add shape' }));
    await userEvent.selectOptions(screen.getByLabelText('From'), 'Shape 1');
    await userEvent.selectOptions(screen.getByLabelText('To'), 'Shape 2');
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(screen.getByRole('img', { name: 'Diagram with 2 shapes' })).toBeInTheDocument();
    await allSaved();
    const d = serverContent<{ nodes: { id: string }[]; edges: { from: string; to: string }[] }>(srv, 4);
    expect(d.edges[0]).toMatchObject({ from: d.nodes[0]!.id, to: d.nodes[1]!.id });
  });

  it('NOTE: edits text and links another sheet', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(5));
    fireEvent.change(await screen.findByLabelText('Note'), { target: { value: 'Retro notes' } });
    await userEvent.selectOptions(screen.getByLabelText('Link a sheet'), 'TABLE sheet');
    await userEvent.click(screen.getByRole('button', { name: 'Add link' }));
    await allSaved();
    expect(serverContent(srv, 5)).toMatchObject({ text: 'Retro notes', links: [id(2)] });
    expect(within(screen.getByRole('region', { name: 'Links' })).getByRole('link', { name: 'NOTE sheet' })).toBeInTheDocument(); // backlink from the server
  });
});

describe('save states', () => {
  it('shows the connection state, keeps edits while disconnected, and sends them after reconnecting', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(5));
    await allSaved();
    srv.live.dropAll();
    expect(await screen.findByText(/^Reconnecting/)).toBeInTheDocument();
    srv.live.holdAcks(true);
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'written while disconnected' } });
    expect(screen.getByLabelText('Note')).toHaveValue('written while disconnected'); // kept locally
    srv.live.holdAcks(false);
    await waitFor(() => expect(serverContent<{ text: string }>(srv, 5).text).toBe('written while disconnected'), { timeout: 3000 });
    await allSaved();
  });

  it('content that breaks a rule is flagged (and repaired when stored) instead of blocking typing', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(2));
    await userEvent.click(await screen.findByRole('button', { name: 'Add column' }));
    fireEvent.change(screen.getByLabelText('Column 1 name'), { target: { value: '   ' } });
    expect(await screen.findByText(/^Will be fixed when saved: /)).toBeInTheDocument();
    await allSaved();
    // The server-side storage materialization fills the required name.
    expect(serverContent<{ columns: { name: string }[] }>(srv, 2).columns[0]!.name).toBe('Untitled');
  });

  it('a viewer gets a read-only view without editing controls', async () => {
    fakeServer({ role: 'VIEWER' });
    renderAt(sheetUrl(5));
    expect(await screen.findByText('You have read-only access.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Note')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save version' })).not.toBeInTheDocument();
  });
});

describe('focus view and navigation', () => {
  it('focus view hides the sidebar and survives a reload through the URL', async () => {
    fakeServer();
    renderAt(sheetUrl(5));
    expect(await screen.findByRole('navigation', { name: 'Workspace and sheets' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Focus view' }));
    expect(screen.queryByRole('navigation', { name: 'Workspace and sheets' })).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`${sheetUrl(5)}?focus=1`);
    cleanup();
    fakeServer();
    renderAt(sheetUrl(5, '?focus=1'));
    expect(await screen.findByRole('button', { name: 'Exit focus view' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('navigation', { name: 'Workspace and sheets' })).not.toBeInTheDocument();
  });

  it('Escape and the visible link return to the workspace overview', async () => {
    fakeServer();
    renderAt(sheetUrl(1, '?focus=1'));
    await screen.findByRole('button', { name: 'Exit focus view' });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(new RegExp(`^/w/${W}$`)));
    expect(await screen.findByRole('heading', { name: 'Team: overview' })).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('list', { name: 'All sheets' })).getByRole('link', { name: /NOTE sheet/ }));
    await userEvent.click(await screen.findByRole('link', { name: /Workspace overview/ }));
    expect(screen.getByTestId('location')).toHaveTextContent(new RegExp(`^/w/${W}$`));
  });

  it('a missing or forbidden sheet shows the not-found state with a way back', async () => {
    fakeServer({ missing: true });
    renderAt(sheetUrl(77));
    expect(await screen.findByRole('alert')).toHaveTextContent(/not found, or you do not have access/i);
    expect(screen.getByRole('link', { name: /Workspace overview/ })).toBeInTheDocument();
  });
});

describe('version history', () => {
  it('previews a revision, asks for confirmation, and only restores after confirming', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(5, '?history=1'));
    await userEvent.click(await screen.findByRole('button', { name: /#2 “Draft one”/ }));
    const preview = await screen.findByRole('region', { name: 'Preview of revision 2' });
    expect(within(preview).getByText('old text')).toBeInTheDocument();
    expect(within(preview).getByText(/changed: text/)).toBeInTheDocument();

    await userEvent.click(within(preview).getByRole('button', { name: 'Restore this version' }));
    const dialog = screen.getByRole('dialog', { name: 'Restore revision 2?' });
    expect(dialog).toHaveTextContent(/nothing in the history is deleted/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(srv.calls.some((c) => c.url.endsWith('/restore'))).toBe(false);

    await userEvent.click(within(preview).getByRole('button', { name: 'Restore this version' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(srv.calls.some((c) => c.method === 'POST' && c.url.endsWith(`/revisions/${id(902)}/restore`))).toBe(true));
    expect(srv.calls.find((c) => c.url.endsWith('/restore'))!.body).toEqual({ baseVersion: 3 });
    expect(await screen.findByText(/Restored revision 2 as a new revision/)).toBeInTheDocument();
    // The live document is replaced (new epoch) and the editor shows the restored text.
    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('restored text'));
  });

  it('blocks restore while edits are not yet acknowledged by the server', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(5, '?history=1'));
    await allSaved();
    srv.live.holdAcks(true);
    fireEvent.change(await screen.findByLabelText('Note'), { target: { value: 'unsaved' } });
    expect(await screen.findByText('Live: saving…')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: /#2/ }));
    expect(await screen.findByRole('button', { name: 'Restore this version' })).toBeDisabled();
    expect(screen.getByText(/Wait until your changes are saved/)).toBeInTheDocument();
  });

  it('"Save version" asks the server for a checkpoint of the shared document', async () => {
    const srv = fakeServer();
    renderAt(sheetUrl(5));
    await allSaved();
    await userEvent.type(screen.getByLabelText('Version name'), 'Milestone');
    await userEvent.click(screen.getByRole('button', { name: 'Save version' }));
    await waitFor(() => expect(srv.calls.some((c) => c.method === 'POST' && c.url.endsWith('/checkpoint'))).toBe(true));
    expect(srv.calls.find((c) => c.url.endsWith('/checkpoint'))!.body).toEqual({ label: 'Milestone' });
    expect(await screen.findByText('Saved version 3')).toBeInTheDocument();
  });
});
