import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { anchorKey, can, commentBodySchema, listAnchors, splitMentions } from '@collab/shared';
import { client } from '../api.js';
import { ErrorState, Status } from '../components/Status.jsx';

const newRequestId = () => crypto.randomUUID();

export function CommentsPanel(p) {
  const [threads, setThreads] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('open');
  const canComment = can(p.role, 'sheet.comment') && !p.archived;

  const reload = useCallback(async () => {
    try {
      setThreads((await client.threads(p.workspaceId, p.sheetId)).items);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [p.workspaceId, p.sheetId]);

  useEffect(() => {
    void reload();
    // Others' comments arrive as a live signal; the slow poll is only a fallback.
    const off = p.provider?.onComments(() => void reload());
    const timer = setInterval(() => void reload(), 30_000);
    return () => {
      off?.();
      clearInterval(timer);
    };
  }, [reload, p.provider]);

  // Open the right tab for a linked thread, once per link (the person may switch tabs afterwards).
  const tabSetFor = useRef(null);
  useEffect(() => {
    const t = threads?.find((x) => x.id === p.focusThreadId);
    if (t && tabSetFor.current !== t.id) {
      tabSetFor.current = t.id;
      setTab(t.resolvedAt ? 'resolved' : 'open');
    }
  }, [threads, p.focusThreadId]);
  useEffect(() => {
    if (p.focusThreadId) document.getElementById(`thread-${p.focusThreadId}`)?.scrollIntoView({ block: 'nearest' });
  }, [p.focusThreadId, tab, threads]);

  const shown = (threads ?? []).filter((t) => (tab === 'open' ? !t.resolvedAt : !!t.resolvedAt));
  const openCount = (threads ?? []).filter((t) => !t.resolvedAt).length;

  return (
    <aside className="comments" aria-label="Comments">
      <h2>Comments</h2>
      <div className="tabs" role="group" aria-label="Thread status">
        <button aria-pressed={tab === 'open'} onClick={() => setTab('open')}>
          Open ({openCount})
        </button>
        <button aria-pressed={tab === 'resolved'} onClick={() => setTab('resolved')}>
          Resolved ({(threads?.length ?? 0) - openCount})
        </button>
      </div>
      {canComment && <NewThread {...p} onDone={reload} />}
      {!canComment && (
        <p className="meta">
          {p.archived ? 'This sheet is archived: comments are read-only.' : 'Your role can read comments but not add them.'}
        </p>
      )}
      {error !== null && <ErrorState error={error} />}
      {threads === null && error === null && <Status kind="loading">Loading comments…</Status>}
      {threads !== null && shown.length === 0 && (
        <Status kind="empty">{tab === 'open' ? 'No open comments.' : 'No resolved comments.'}</Status>
      )}
      <ol className="thread-list">
        {shown.map((t) => (
          <ThreadView key={t.id} thread={t} {...p} canComment={canComment} highlighted={t.id === p.focusThreadId} onChange={reload} />
        ))}
      </ol>
    </aside>
  );
}

function NewThread(p) {
  const anchors = useMemo(
    () => (p.content ? listAnchors(p.type, p.content) : [{ anchor: { kind: 'sheet' }, label: 'Whole sheet', quote: '' }]),
    [p.type, p.content],
  );
  const [anchorIdx, setAnchorIdx] = useState(0);
  const [requestId, setRequestId] = useState(newRequestId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState({ text: '', picks: [] });

  // Preselect the item the person is working on.
  useEffect(() => {
    if (!p.focusedItemId) return;
    const i = anchors.findIndex(
      (a) =>
        a.anchor.kind !== 'sheet' &&
        (anchorKey(a.anchor) === p.focusedItemId || (a.anchor.kind === 'cell' && a.anchor.rowId === p.focusedItemId)),
    );
    if (i >= 0) setAnchorIdx(i);
  }, [p.focusedItemId, anchors]);
  const current = anchors[anchorIdx] ?? anchors[0];

  async function submit(e) {
    e.preventDefault();
    const body = encodeDraft(draft);
    const parsed = commentBodySchema.safeParse(body);
    if (!parsed.success) return setError(new Error(parsed.error.issues[0]?.message ?? 'Invalid comment'));
    setBusy(true);
    setError(null);
    try {
      // The same request id is reused if this click is retried after a network error: no duplicate.
      await client.createThread(p.workspaceId, p.sheetId, current.anchor, parsed.data, requestId);
      setDraft({ text: '', picks: [] });
      setRequestId(newRequestId());
      await p.onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="new-thread" onSubmit={submit} noValidate>
      <label>
        Comment on
        <select value={anchorIdx} onChange={(e) => setAnchorIdx(Number(e.target.value))}>
          {anchors.map((a, i) => (
            <option key={`${a.anchor.kind}-${anchorKey(a.anchor) ?? ''}`} value={i}>
              {a.label}
              {a.quote ? `: ${a.quote.slice(0, 40)}` : ''}
            </option>
          ))}
        </select>
      </label>
      <MentionInput label="New comment" members={p.members} value={draft} onChange={setDraft} />
      <button type="submit" disabled={busy || !draft.text.trim()}>
        {busy ? 'Posting…' : 'Comment'}
      </button>
      {error !== null &&
        (error instanceof Error && !('status' in error) ? <Status kind="error">{error.message}</Status> : <ErrorState error={error} />)}
    </form>
  );
}

function ThreadView(p) {
  const t = p.thread;
  const [reply, setReply] = useState({ text: '', picks: [] });
  const [requestId, setRequestId] = useState(newRequestId);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function act(fn) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await p.onChange();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li
      id={`thread-${t.id}`}
      className={`thread${p.highlighted ? ' highlighted' : ''}${t.detached ? ' detached' : ''}`}
      data-thread-id={t.id}
    >
      <div className="thread-anchor">
        {t.detached ? (
          <>
            <span className="badge">Detached</span> The commented content was deleted.
            {t.anchorQuote && <blockquote className="quote">“{t.anchorQuote}”</blockquote>}
          </>
        ) : (
          <>
            <strong>{t.anchorLabel}</strong>
            {t.anchorQuote && t.anchor.kind !== 'sheet' && <blockquote className="quote">“{t.anchorQuote}”</blockquote>}
          </>
        )}
      </div>
      <ol className="comment-list">
        {t.comments.map((c) => (
          <CommentView key={c.id} c={c} {...p} busy={busy} act={act} />
        ))}
      </ol>
      {t.resolvedAt && <p className="meta">Resolved by {t.resolvedByName ?? 'someone'}</p>}
      <div className="thread-actions">
        {t.canResolve && !p.archived && (
          <button disabled={busy} onClick={() => act(() => client.setResolved(p.workspaceId, p.sheetId, t.id, !t.resolvedAt))}>
            {t.resolvedAt ? 'Reopen' : 'Resolve'}
          </button>
        )}
      </div>
      {p.canComment && !t.resolvedAt && (
        <form
          className="reply"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const parsed = commentBodySchema.safeParse(encodeDraft(reply));
            if (!parsed.success) return setError(new Error(parsed.error.issues[0]?.message ?? 'Invalid reply'));
            void act(async () => {
              await client.reply(p.workspaceId, p.sheetId, t.id, parsed.data, requestId);
              setReply({ text: '', picks: [] });
              setRequestId(newRequestId());
            });
          }}
        >
          <MentionInput label="Reply" members={p.members} value={reply} onChange={setReply} rows={2} />
          <button type="submit" disabled={busy || !reply.text.trim()}>
            Reply
          </button>
        </form>
      )}
      {error !== null &&
        (error instanceof Error && !('status' in error) ? <Status kind="error">{error.message}</Status> : <ErrorState error={error} />)}
    </li>
  );
}

function CommentView(p) {
  const { c } = p;
  const [editing, setEditing] = useState(null);
  const mine = c.authorId === p.meId;
  const canDelete = !c.deleted && ((mine && can(p.role, 'sheet.comment')) || can(p.role, 'members.manage')) && !p.archived;
  return (
    <li className="comment" data-comment-id={c.id}>
      <div className="meta-line">
        <strong>{c.authorName}</strong> <time dateTime={c.createdAt}>{new Date(c.createdAt).toLocaleString()}</time>
        {c.editedAt && <span className="meta"> (edited)</span>}
      </div>
      {c.deleted ? (
        <p className="meta">Comment deleted.</p>
      ) : editing ? (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const parsed = commentBodySchema.safeParse(encodeDraft(editing));
            if (!parsed.success) return;
            void p.act(async () => {
              await client.editComment(p.workspaceId, p.sheetId, c.threadId, c.id, parsed.data);
              setEditing(null);
            });
          }}
        >
          <MentionInput label="Edit comment" members={p.members} value={editing} onChange={setEditing} rows={2} />
          <button type="submit" disabled={p.busy}>
            Save
          </button>{' '}
          <button type="button" onClick={() => setEditing(null)}>
            Cancel
          </button>
        </form>
      ) : (
        <p className="comment-body">
          <CommentBody body={c.body} members={p.members} mentions={c.mentions} />
        </p>
      )}
      {!c.deleted && !editing && (
        <span className="comment-actions">
          {mine && can(p.role, 'sheet.comment') && !p.archived && (
            <button className="link-button" onClick={() => setEditing(decodeBody(c.body, c.mentions))}>
              Edit
            </button>
          )}{' '}
          {canDelete && (
            <button
              className="link-button"
              disabled={p.busy}
              onClick={() => void p.act(() => client.deleteComment(p.workspaceId, p.sheetId, c.threadId, c.id))}
            >
              Delete
            </button>
          )}
        </span>
      )}
    </li>
  );
}

/** Text nodes only. A mention of someone who has since left shows as "@former member". */
export function CommentBody({ body, members, mentions }) {
  return (
    <>
      {splitMentions(body).map((part, i) =>
        'text' in part ? (
          <span key={i}>{part.text}</span>
        ) : (
          <span key={i} className="mention" data-user-id={part.userId}>
            @
            {mentions.find((m) => m.userId === part.userId)?.displayName ??
              members.find((m) => m.userId === part.userId)?.displayName ??
              'former member'}
          </span>
        ),
      )}
    </>
  );
}

export function encodeDraft(d) {
  let out = d.text;
  // Longest names first so "@Ann Lee" is not cut by "@Ann".
  for (const pick of [...d.picks].sort((a, b) => b.name.length - a.name.length)) out = out.split(`@${pick.name}`).join(`<@${pick.userId}>`);
  return out;
}

export function decodeBody(body, mentions) {
  const picks = [];
  const text = splitMentions(body)
    .map((p) => {
      if ('text' in p) return p.text;
      const name = mentions.find((m) => m.userId === p.userId)?.displayName ?? 'former member';
      if (!picks.some((x) => x.userId === p.userId)) picks.push({ userId: p.userId, name });
      return `@${name}`;
    })
    .join('');
  return { text, picks };
}

function MentionInput({ label, members, value, onChange, rows = 3 }) {
  const ref = useRef(null);
  const listId = useId();
  const [query, setQuery] = useState(null);
  const [active, setActive] = useState(0);
  // Caret position to restore after inserting a mention, applied before the next keystroke.
  const pendingCaret = useRef(null);
  useLayoutEffect(() => {
    if (pendingCaret.current === null || !ref.current) return;
    ref.current.focus();
    ref.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [value.text]);
  const options = query === null ? [] : members.filter((m) => m.displayName.toLowerCase().includes(query.toLowerCase())).slice(0, 8);

  const detect = (text, caret) => {
    const m = /(^|\s)@([^\s@]{0,40})$/.exec(text.slice(0, caret));
    setQuery(m ? m[2] : null);
    setActive(0);
  };

  const choose = (m) => {
    const el = ref.current;
    const caret = el?.selectionStart ?? value.text.length;
    const before = value.text.slice(0, caret).replace(/@([^\s@]{0,40})$/, `@${m.displayName} `);
    const text = before + value.text.slice(caret);
    onChange({
      text,
      picks: value.picks.some((x) => x.userId === m.userId) ? value.picks : [...value.picks, { userId: m.userId, name: m.displayName }],
    });
    setQuery(null);
    pendingCaret.current = before.length;
  };

  const onKey = (e) => {
    if (!options.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (a + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (a - 1 + options.length) % options.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      choose(options[active]);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      setQuery(null);
    }
  };

  return (
    <div className="mention-input">
      <label>
        {label}
        <textarea
          ref={ref}
          rows={rows}
          maxLength={5000}
          value={value.text}
          placeholder="Type @ to mention someone"
          aria-controls={options.length ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={options.length ? `${listId}-${active}` : undefined}
          onKeyDown={onKey}
          onChange={(e) => {
            onChange({ ...value, text: e.target.value });
            detect(e.target.value, e.target.selectionStart);
          }}
          onBlur={() => setTimeout(() => setQuery(null), 150)}
        />
      </label>
      {options.length > 0 && (
        <ul id={listId} role="listbox" className="mention-options" aria-label="Members">
          {options.map((m, i) => (
            <li
              key={m.userId}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(m);
              }}
            >
              {m.displayName} <span className="meta">{m.role.toLowerCase()}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
