import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiError } from './api.ts';
import { errorMessage } from './components/Status.tsx';
import { formatForKey, toggleFormat } from './sheets/format.ts';
import { ConfirmDialog, PromptDialog } from './sheets/common.tsx';
import { SearchPage } from './pages/SearchPage.tsx';
import { TableEditor } from './sheets/editors/TableEditor.tsx';
import type { TableContent } from '@collab/shared';

// Day 6 unit and component tests. fetch is STUBBED here: these prove rendering, keyboard handling and
// pure logic. The real stack is exercised by apps/web/e2e/day6.mjs.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('inline formatting', () => {
  it('wraps, unwraps and inserts an empty pair at the caret', () => {
    expect(toggleFormat('make this bold', 5, 9, 'bold')).toEqual({ text: 'make **this** bold', start: 7, end: 11 });
    expect(toggleFormat('make **this** bold', 7, 11, 'bold')).toEqual({ text: 'make this bold', start: 5, end: 9 });
    // The selection may include the markers themselves.
    expect(toggleFormat('make **this** bold', 5, 13, 'bold')).toEqual({ text: 'make this bold', start: 5, end: 9 });
    expect(toggleFormat('ab', 1, 1, 'code')).toEqual({ text: 'a``b', start: 2, end: 2 });
    // Reversed selection is normalised.
    expect(toggleFormat('xyz', 2, 0, 'strike')).toEqual({ text: '~~xy~~z', start: 2, end: 4 });
  });
  it('does not treat the inner half of bold markers as italic', () => {
    expect(toggleFormat('**word**', 2, 6, 'italic')).toEqual({ text: '***word***', start: 3, end: 7 });
    expect(toggleFormat('*word*', 1, 5, 'italic')).toEqual({ text: 'word', start: 0, end: 4 });
  });
  it('maps keyboard shortcuts (Ctrl or Cmd) and ignores others', () => {
    const k = (key: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) =>
      formatForKey({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
    expect(k('b', { ctrlKey: true })).toBe('bold');
    expect(k('I', { metaKey: true })).toBe('italic');
    expect(k('u', { ctrlKey: true })).toBe('underline');
    expect(k('X', { ctrlKey: true, shiftKey: true })).toBe('strike');
    expect(k('e', { ctrlKey: true })).toBe('code');
    expect(k('b')).toBeNull();
    expect(k('b', { ctrlKey: true, altKey: true })).toBeNull();
    expect(k('c', { ctrlKey: true })).toBeNull();
  });
});

describe('error states', () => {
  it('explains rate limits with the server wait time, and keeps the input on recoverable errors', () => {
    expect(errorMessage(new ApiError(429, 'RATE_LIMITED', 'x', undefined, 12))).toBe(
      'Too many requests. Please wait 12 seconds and try again.',
    );
    expect(errorMessage(new ApiError(429, 'RATE_LIMITED', 'x'))).toMatch(/wait a moment/);
    expect(errorMessage(new ApiError(409, 'STALE_VERSION', 'x'))).toMatch(/Your input is kept/);
    expect(errorMessage(new ApiError(0, 'NETWORK_ERROR', 'x'))).toMatch(/Cannot reach the server.*input is kept/);
    expect(errorMessage(new ApiError(500, 'INTERNAL', 'stack trace here'))).not.toMatch(/stack/);
    expect(errorMessage(new ApiError(404, 'NOT_FOUND', 'x'))).toBe('Not found, or you do not have access.');
  });
});

describe('dialogs', () => {
  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        {open && (
          <ConfirmDialog title="Delete it?" confirmLabel="Delete" onCancel={() => setOpen(false)} onConfirm={() => setOpen(false)}>
            <p>Body</p>
          </ConfirmDialog>
        )}
      </>
    );
  }
  it('moves focus in, traps Tab, closes on Escape and returns focus to the opener', async () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open' });
    await userEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Delete it?' });
    expect(dialog).toHaveAccessibleDescription('Body');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
  it('prompt dialog validates before submitting and submits once', async () => {
    const onSubmit = vi.fn(async () => {});
    render(
      <PromptDialog
        title="Rename"
        label="New title"
        initial="Old"
        submitLabel="Save"
        validate={(v) => (v.trim() ? null : 'Required')}
        onSubmit={onSubmit}
        onCancel={() => {}}
      />,
    );
    const input = screen.getByLabelText('New title');
    expect(input).toHaveFocus();
    await userEvent.clear(input);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Required');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(onSubmit).not.toHaveBeenCalled();
    await userEvent.type(input, 'New');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('New');
  });
});

describe('table keyboard navigation', () => {
  const content: TableContent = {
    schemaVersion: 1,
    columns: [
      { id: 'c1', name: 'Name', type: 'text' },
      { id: 'c2', name: 'Cost', type: 'number' },
    ],
    rows: [
      { id: 'r1', cells: { c1: 'A', c2: 1 } },
      { id: 'r2', cells: { c1: 'B', c2: 2 } },
    ],
    sort: { columnId: 'c2', direction: 'desc' },
  } as unknown as TableContent;
  it('Alt+Arrow moves between cells, plain arrows do not, and the sorted column is announced', async () => {
    render(<TableEditor content={content} onChange={() => {}} ctx={{ workspaceId: 'w', sheetId: 's', sheets: [], members: [] }} />);
    expect(screen.getByRole('columnheader', { name: /Cost/ })).toHaveAttribute('aria-sort', 'descending');
    // Sorted descending: row 1 is B (cost 2).
    const first = screen.getByLabelText('Row 1 Name');
    expect(first).toHaveValue('B');
    first.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(first).toHaveFocus();
    await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}');
    expect(screen.getByLabelText('Row 1 Cost')).toHaveFocus();
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(screen.getByLabelText('Row 2 Cost')).toHaveFocus();
    await userEvent.keyboard('{Alt>}{Home}{/Alt}');
    expect(screen.getByLabelText('Row 2 Name')).toHaveFocus();
  });
  it('asks before deleting a column that holds values', async () => {
    const onChange = vi.fn();
    render(<TableEditor content={content} onChange={onChange} ctx={{ workspaceId: 'w', sheetId: 's', sheets: [], members: [] }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Delete column Cost' }));
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Delete column' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0].columns).toHaveLength(1);
  });
});

describe('workspace search', () => {
  it('reads the query from the URL, shows matches with links, and an empty state', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        const hit = url.includes('q=budget');
        return new Response(
          JSON.stringify({
            ranking: 'rrf',
            results: hit
              ? [
                  {
                    ref: 'S1',
                    chunkId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
                    sheetId: 's1',
                    sheetTitle: 'Launch plan',
                    sourceType: 'rich_text_section',
                    itemId: 'i1',
                    label: 'Section “Budget”',
                    excerpt: 'The budget is 40000 euros.',
                    link: '/w/w1/s/s1?item=i1',
                    contentVersion: 2,
                    revisionId: null,
                    freshness: 'live',
                    itemUpdatedAt: '2026-12-08T10:00:00Z',
                  },
                ]
              : [],
          }),
          { status: 200 },
        );
      }),
    );
    render(
      <MemoryRouter initialEntries={['/w/w1/search?q=budget']}>
        <Routes>
          <Route path="/w/:workspaceId/search" element={<SearchPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('link', { name: 'Launch plan · Section “Budget”' })).toHaveAttribute('href', '/w/w1/s/s1?item=i1');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Search: “budget”');
    expect(calls[0]).toContain('/api/v1/workspaces/w1/ai/search?q=budget');
    const box = screen.getByLabelText('Search terms');
    await userEvent.clear(box);
    await userEvent.type(box, 'zebra{Enter}');
    expect(await screen.findByText('No matches.')).toBeInTheDocument();
  });
});
