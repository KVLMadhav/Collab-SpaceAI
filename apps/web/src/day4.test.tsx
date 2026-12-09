import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MemberDto, NotificationDto, ThreadDto } from '@collab/shared';
import { CommentBody, CommentsPanel, decodeBody, encodeDraft } from './sheets/CommentsPanel.tsx';
import { describeNotification } from './components/NotificationBell.tsx';

// Component tests with a stubbed fetch: they prove rendering and request shapes only. The backend
// rules (permissions, mentions, idempotency) are proven by apps/api tests against a real database.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ann = '11111111-1111-4111-8111-111111111111';
const bob = '22222222-2222-4222-8222-222222222222';
const members: MemberDto[] = [
  { userId: ann, email: 'ann@example.test', displayName: 'Ann Lee', role: 'EDITOR', joinedAt: '2026-01-01T00:00:00Z' },
  { userId: bob, email: 'bob@example.test', displayName: 'Bob', role: 'VIEWER', joinedAt: '2026-01-01T00:00:00Z' },
];

describe('comment bodies', () => {
  it('renders HTML in a body as text, never as markup', () => {
    const { container } = render(
      <CommentBody
        body={'<img src=x onerror=alert(1)> hi <@' + ann + '>'}
        members={members}
        mentions={[{ userId: ann, displayName: 'Ann Lee' }]}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('<img src=x onerror=alert(1)> hi @Ann Lee');
    expect(container.querySelector('.mention')?.getAttribute('data-user-id')).toBe(ann);
  });

  it('turns picked @names into <@id> tokens and back, longest name first', () => {
    const draft = {
      text: 'ping @Ann Lee and @Bob',
      picks: [
        { userId: bob, name: 'Bob' },
        { userId: ann, name: 'Ann Lee' },
      ],
    };
    const body = encodeDraft(draft);
    expect(body).toBe(`ping <@${ann}> and <@${bob}>`);
    expect(
      decodeBody(body, [
        { userId: ann, displayName: 'Ann Lee' },
        { userId: bob, displayName: 'Bob' },
      ]).text,
    ).toBe(draft.text);
    // Typed text that was not picked stays text (the server would not treat it as a mention).
    expect(encodeDraft({ text: '@Bob hi', picks: [] })).toBe('@Bob hi');
  });
});

describe('notification text', () => {
  it('describes each type in words', () => {
    const base: NotificationDto = {
      id: '1',
      type: 'mention',
      workspaceId: null,
      sheetId: null,
      threadId: null,
      actorId: null,
      actorName: 'Ann',
      payload: { sheetTitle: 'Plan', excerpt: 'look' },
      createdAt: '',
      readAt: null,
    };
    expect(describeNotification(base)).toBe('Ann mentioned you in “Plan”: look');
    expect(describeNotification({ ...base, type: 'assignment', payload: { sheetTitle: 'Sprint', taskTitle: 'Docs' } })).toBe(
      'Ann assigned you “Docs” in “Sprint”',
    );
    expect(describeNotification({ ...base, type: 'permission_change', payload: { workspaceName: 'Team', change: 'removed' } })).toBe(
      'Ann removed you from Team',
    );
  });
});

describe('CommentsPanel', () => {
  const thread: ThreadDto = {
    id: '33333333-3333-4333-8333-333333333333',
    sheetId: '44444444-4444-4444-8444-444444444444',
    anchor: { kind: 'block', id: '55555555-5555-4555-8555-555555555555' },
    anchorLabel: null,
    anchorQuote: 'Deleted paragraph text',
    detached: true,
    createdBy: ann,
    createdByName: 'Ann Lee',
    createdAt: '2026-12-08T10:00:00Z',
    resolvedAt: null,
    resolvedBy: null,
    resolvedByName: null,
    comments: [
      {
        id: '66666666-6666-4666-8666-666666666666',
        threadId: '33333333-3333-4333-8333-333333333333',
        authorId: ann,
        authorName: 'Ann Lee',
        body: 'Why?',
        mentions: [],
        createdAt: '2026-12-08T10:00:00Z',
        editedAt: null,
        deleted: false,
      },
    ],
    canResolve: false,
  };

  it('shows a detached thread with its original quote, and a viewer gets no comment box', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ items: [thread], nextCursor: null }), { status: 200 })),
    );
    render(
      <CommentsPanel
        workspaceId="w"
        sheetId={thread.sheetId}
        type="RICH_TEXT"
        content={{ schemaVersion: 2, blocks: [] }}
        members={members}
        role="VIEWER"
        meId={bob}
        archived={false}
        provider={null}
        focusThreadId={null}
        focusedItemId={null}
      />,
    );
    const li = await screen.findByText('Why?');
    const t = li.closest('li.thread') as HTMLElement;
    expect(within(t).getByText('Detached')).toBeTruthy();
    expect(within(t).getByText('“Deleted paragraph text”')).toBeTruthy();
    expect(screen.queryByLabelText('New comment')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resolve' })).toBeNull();
  });

  it('posts a new comment with a mention token and a client request id', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') calls.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify(init?.method === 'POST' ? thread : { items: [], nextCursor: null }), {
          status: init?.method === 'POST' ? 201 : 200,
        });
      }),
    );
    render(
      <CommentsPanel
        workspaceId="w"
        sheetId={thread.sheetId}
        type="NOTE"
        content={{ schemaVersion: 2, text: '', links: [] }}
        members={members}
        role="COMMENTER"
        meId={bob}
        archived={false}
        provider={null}
        focusThreadId={null}
        focusedItemId={null}
      />,
    );
    const box = await screen.findByLabelText('New comment');
    await userEvent.type(box, 'hi @An');
    await userEvent.click(await screen.findByRole('option', { name: /Ann Lee/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Comment' }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const sent = calls[0]!.body as { anchor: unknown; body: string; clientRequestId: string };
    expect(sent.anchor).toEqual({ kind: 'sheet' });
    expect(sent.body).toBe(`hi <@${ann}>`);
    expect(sent.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
