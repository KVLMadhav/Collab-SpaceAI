import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import type { AiAnswerResponse, AiSourceDto, AiTaskProposalsResponse, SheetDto, WorkspaceDto, WorkspaceRole } from '@collab/shared';
import { AssistantPage } from './pages/AssistantPage.tsx';

// Component tests with a STUBBED fetch: they prove rendering and request shapes only. Retrieval,
// permissions and citation validation are proven by apps/api tests against a real database.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ws = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const board = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const item = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const col = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const owner = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const source: AiSourceDto = {
  ref: 'S1',
  chunkId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  sheetId: board,
  sheetTitle: 'Vendor costs',
  sourceType: 'table_row',
  itemId: item,
  label: 'Row 1 “Hetzner hosting”',
  excerpt: 'Vendor: Hetzner hosting; Monthly cost (EUR): 1800',
  link: `/w/${ws}/s/${board}?item=${item}`,
  contentVersion: 3,
  revisionId: null,
  freshness: 'older_version',
  itemUpdatedAt: '2026-12-08T10:00:00Z',
};
const meta = { provider: 'fake-extractive-v1', providerKind: 'fake' as const, rejectedCitations: 0, warnings: [] };

function renderAt(role: WorkspaceRole) {
  const workspace = { id: ws, name: 'Team', role, memberCount: 2 } as unknown as WorkspaceDto;
  const sheets = [{ id: board, title: 'Sprint board', type: 'TASK_BOARD' } as SheetDto];
  render(
    <MemoryRouter initialEntries={[`/w/${ws}/assistant`]}>
      <Routes>
        <Route path="/w/:workspaceId" element={<Outlet context={{ workspace, sheets, reloadSheets: async () => {} }} />}>
          <Route path="assistant" element={<AssistantPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

function stub(routes: Record<string, unknown>, calls: Array<{ url: string; method: string; body: unknown }> = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const key = Object.keys(routes).find((k) => url.includes(k));
      return new Response(key && routes[key] !== null ? JSON.stringify(routes[key]) : null, {
        status: key ? (routes[key] === null ? 204 : 200) : 404,
      });
    }),
  );
  return calls;
}

describe('Assistant: ask', () => {
  it('shows each claim with numbered source links to the item, and labels freshness and the fake provider', async () => {
    const answer: AiAnswerResponse = {
      ...meta,
      basis: 'includes_older_version',
      status: 'answered',
      answer: 'x',
      claims: [{ text: 'Hosting costs 1800 euros a month.', sources: ['S1'] }],
      sources: [source],
    };
    const calls = stub({ '/ai/ask': answer });
    renderAt('VIEWER');
    await userEvent.type(screen.getByLabelText('Question'), 'What does hosting cost?');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText('Hosting costs 1800 euros a month.')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Source S1: Vendor costs/ }).getAttribute('href')).toBe(source.link);
    expect(screen.getByText('older version')).toBeTruthy();
    expect(screen.getByText(/Test provider/)).toBeTruthy();
    expect(calls.find((c) => c.url.endsWith('/ai/ask'))?.body).toEqual({ question: 'What does hosting cost?' });
  });

  it('shows the insufficient-evidence message without sources', async () => {
    stub({
      '/ai/ask': {
        ...meta,
        basis: 'no_source',
        status: 'insufficient_evidence',
        answer: 'There is not enough evidence in this workspace that you can access to answer that.',
        claims: [],
        sources: [],
      },
    });
    renderAt('VIEWER');
    await userEvent.type(screen.getByLabelText('Question'), 'CEO salary?');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText(/not enough evidence/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Sources' })).toBeNull();
  });
});

describe('Assistant: task suggestions', () => {
  const proposals: AiTaskProposalsResponse = {
    ...meta,
    basis: 'live',
    sources: [{ ...source, freshness: 'live' }],
    proposals: [
      {
        id: '99999999-9999-4999-8999-999999999999',
        title: 'Send the pricing survey',
        description: 'd',
        ownerSuggestion: { userId: owner, name: 'Ann' },
        dueDate: '2027-01-20',
        dueDateBasis: 'stated',
        confidence: 0.9,
        sources: ['S1'],
        status: 'proposed',
        requiresConfirmation: true,
      },
    ],
  };

  it('creates nothing until the user confirms, and does not assign unless they opt in', async () => {
    const calls = stub({
      '/ai/task-proposals/99999999-9999-4999-8999-999999999999/accept': { taskId: 'x', sheetId: board, created: true },
      '/ai/task-proposals': proposals,
      [`/sheets/${board}/content`]: {
        content: { schemaVersion: 2, columns: [{ id: col, name: 'To do', category: 'todo' }], labels: [], tasks: [] },
      },
    });
    renderAt('EDITOR');
    await userEvent.click(screen.getByRole('tab', { name: 'Task suggestions' }));
    await userEvent.click(screen.getByRole('button', { name: 'Suggest tasks' }));
    expect(await screen.findByText('Send the pricing survey')).toBeTruthy();
    expect(screen.getByText(/Suggested owner: Ann · Due: 2027-01-20/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Create task…' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(calls.some((c) => c.url.includes('/accept'))).toBe(false);
    await vi.waitFor(() => expect((screen.getByLabelText(/Column/) as HTMLSelectElement).value).toBe(col));
    await userEvent.click(screen.getByRole('button', { name: 'Create task' }));
    expect(await screen.findByText('Task created.')).toBeTruthy();
    const accept = calls.find((c) => c.url.includes('/accept'))!;
    expect(accept.body).toEqual({ sheetId: board, columnId: col, title: 'Send the pricing survey', assigneeIds: [] });
  });

  it('viewers get no create button', async () => {
    stub({ '/ai/task-proposals': proposals });
    renderAt('VIEWER');
    await userEvent.click(screen.getByRole('tab', { name: 'Task suggestions' }));
    await userEvent.click(screen.getByRole('button', { name: 'Suggest tasks' }));
    expect(await screen.findByText('Send the pricing survey')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create task…' })).toBeNull();
    expect(screen.getByText(/Only editors/)).toBeTruthy();
  });
});
