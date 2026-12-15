import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { can, revisionLabelSchema } from '@collab/shared';
import { client } from '../api.js';
import { ErrorState, Status } from '../components/Status.jsx';
import { useLoad } from '../useLoad.js';
import { TYPE_LABEL } from '../sheets/common.jsx';
import { ContentView } from '../sheets/ContentView.jsx';
import { HistoryPanel } from '../sheets/HistoryPanel.jsx';
import { LinksPanel } from '../sheets/LinksPanel.jsx';
import { CommentsPanel } from '../sheets/CommentsPanel.jsx';
import { DiagramEditor } from '../sheets/editors/DiagramEditor.jsx';
import { NoteEditor } from '../sheets/editors/NoteEditor.jsx';
import { RichTextEditor } from '../sheets/editors/RichTextEditor.jsx';
import { TableEditor } from '../sheets/editors/TableEditor.jsx';
import { TaskBoardEditor } from '../sheets/editors/TaskBoardEditor.jsx';
import { useWorkspace } from './WorkspacePage.jsx';
import { useCollabSheet } from '../collab/useCollabSheet.js';
import { ApiError } from '../api.js';
import { useDynamicCss } from '../useDynamicCss.js';

/** Connection state in words. Shown to everyone; editors also see whether their edits are saved. */
export function connectionText(st, canEdit) {
  if (!st) return 'Loading…';
  switch (st.status) {
    case 'connecting':
      return 'Connecting…';
    case 'reconnecting':
      return st.unsaved ? 'Reconnecting… your changes are kept in this tab' : 'Reconnecting…';
    case 'offline':
      return st.unsaved ? 'Offline: your changes are kept in this tab until you reconnect' : 'Offline';
    case 'failed':
      return st.failure?.message ?? 'Disconnected';
    case 'connected':
      if (!canEdit) return 'Live: read only';
      return st.unsaved ? 'Live: saving…' : 'Live: all changes saved';
  }
}

/** CSS that outlines the item each collaborator is working on (works for every editor via data-item-id). */
function focusCss(peers) {
  // Item IDs are validated as hex/dashes by the server; names are fully escaped for CSS strings.
  const esc = (s) => [...s].map((ch) => (/[A-Za-z0-9 ]/.test(ch) ? ch : `\\${ch.codePointAt(0).toString(16)} `)).join('');
  return peers
    .filter((p) => p.focus && /^[0-9a-fA-F-]+$/.test(p.focus.itemId) && /^#[0-9a-fA-F]{6}$/.test(p.user.color))
    .map(
      (p) =>
        `[data-item-id="${p.focus.itemId}"]{outline:2px solid ${p.user.color};outline-offset:1px;position:relative}` +
        `[data-item-id="${p.focus.itemId}"]::after{content:"${esc(p.user.name)}";position:absolute;top:-0.9em;right:0;font-size:11px;color:#fff;background:${p.user.color};padding:0 4px;border-radius:3px;pointer-events:none}`,
    )
    .join('\n');
}

const isTyping = (el) =>
  el instanceof HTMLElement &&
  (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || !!el.closest('[role="dialog"]'));

/** One sheet: editor (or read-only view), save state, links, history, and focus view. */
export function SheetPage() {
  const { workspaceId = '', sheetId = '' } = useParams();
  const { workspace, reloadSheets } = useWorkspace();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const focus = search.get('focus') === '1';
  const showHistory = search.get('history') === '1';
  const focusThread = search.get('thread');
  const showComments = search.get('comments') === '1' || !!focusThread;
  const [focusedItem, setFocusedItem] = useState(null);
  // Day 5: assistant source links point at `?item=<stable item id>`; scroll to it and highlight it.
  const targetItem = search.get('item');
  const sheet = useLoad(() => client.sheet(workspaceId, sheetId), [workspaceId, sheetId]);
  // Sheet pickers and link rendering need every sheet, archived included.
  const all = useLoad(
    async () => [...(await client.sheets(workspaceId, 'ACTIVE')).items, ...(await client.sheets(workspaceId, 'ARCHIVED')).items],
    [workspaceId, sheetId],
  );
  const members = useLoad(() => client.members(workspaceId), [workspaceId]);
  const live = useCollabSheet(workspaceId, sheetId, sheet.data?.type ?? null);
  const st = live.state;
  const [label, setLabel] = useState('');
  const [labelError, setLabelError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [savedVersion, setSavedVersion] = useState(null);
  const [historyKey, setHistoryKey] = useState(0);

  const contentReady = live.content !== null;
  const validTarget = !!targetItem && /^[0-9a-f-]{36}$/i.test(targetItem);
  // Peer focus outlines and the linked-item highlight (CSSOM, allowed by the strict CSP).
  useDynamicCss(focusCss(live.peers));
  useDynamicCss(validTarget ? `[data-item-id="${targetItem}"]{outline:3px solid #f0b400;outline-offset:2px}` : '');
  useEffect(() => {
    if (!validTarget || !contentReady) return;
    // The editor may render a moment after the content arrives: retry briefly.
    let tries = 0;
    const timer = setInterval(() => {
      const el = document.querySelector(`[data-item-id="${targetItem}"]`);
      if (el || ++tries > 20) clearInterval(timer);
      el?.scrollIntoView?.({ block: 'center' });
    }, 100);
    return () => clearInterval(timer);
  }, [targetItem, validTarget, contentReady]);
  // Development-only hook for the two-browser test: read what this client currently shows.
  useEffect(() => {
    if (!import.meta.env.DEV || !live.provider) return;
    window.__collab = {
      content: () => JSON.parse(JSON.stringify(live.provider.doc ? live.content : null)),
      provider: live.provider,
    };
  });

  const toggleParam = (key, on) => {
    const next = new URLSearchParams(search);
    if (on) next.set(key, '1');
    else next.delete(key);
    setSearch(next, { replace: true });
  };

  // Keyboard: Escape returns to the workspace overview. Ctrl/Cmd+S is swallowed: every edit is saved live.
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
      } else if (e.key === 'Escape' && !isTyping(e.target)) {
        navigate(`/w/${workspaceId}`);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate, workspaceId]);

  const back = (
    <Link to={`/w/${workspaceId}`} className="back-link">
      ← Workspace overview <span className="meta">(Esc)</span>
    </Link>
  );

  if (sheet.loading) return <Status kind="loading">Loading sheet…</Status>;
  if (sheet.error !== null) {
    return (
      <div>
        {back}
        <ErrorState error={sheet.error} onRetry={() => void sheet.reload()} />
      </div>
    );
  }
  if (!sheet.data) return null;
  const s = sheet.data;
  const roleCanEdit = can(workspace.role, 'sheet.update') && s.status === 'ACTIVE';
  // The server has the last word: a role change or archive applies live, without a reload.
  const canEdit = roleCanEdit && !!st && st.canEdit && st.status !== 'failed';
  const ctx = {
    workspaceId,
    sheetId,
    sheets: all.data ?? [],
    members: members.data?.items ?? [],
    onComment: (itemId) => {
      setFocusedItem(itemId);
      const next = new URLSearchParams(search);
      next.set('comments', '1');
      next.delete('thread');
      setSearch(next, { replace: true });
      // Move focus to the new-comment box once the panel is there.
      setTimeout(() => document.querySelector('.new-thread textarea')?.focus(), 100);
    },
  };
  const binding = {
    sources: live.sources,
    setText: live.setText,
    setCursor: live.setCursor,
    anchor: live.anchor,
    resolve: live.resolve,
    current: live.current,
    peers: live.peers,
    readOnly: !canEdit,
  };

  async function saveVersion() {
    const parsed = label.trim() ? revisionLabelSchema.safeParse(label) : null;
    if (parsed && !parsed.success) return setLabelError('Version names are 1 to 100 characters.');
    setLabelError(null);
    setActionError(null);
    try {
      const res = await client.checkpoint(workspaceId, sheetId, parsed?.success ? parsed.data : undefined);
      setLabel('');
      setSavedVersion(`Saved version ${res.revisionsCreated.at(-1)?.number ?? ''}`.trim());
      setHistoryKey((k) => k + 1);
    } catch (e) {
      setActionError(e);
    }
  }

  async function restore(revisionId) {
    // The head version moves with live snapshots, so retry a few times on a stale base version.
    live.provider?.expectReset();
    for (let attempt = 0; ; attempt++) {
      const head = await client.content(workspaceId, sheetId);
      try {
        await client.restoreRevision(workspaceId, sheetId, revisionId, head.version);
        break;
      } catch (e) {
        if (!(e instanceof ApiError && e.code === 'STALE_VERSION') || attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
    setHistoryKey((k) => k + 1);
    await reloadSheets();
  }

  function onFocusItem(e) {
    const item = e.target.closest('[data-item-id]');
    live.setFocus(item ? { itemId: item.getAttribute('data-item-id') } : null);
    if (item) setFocusedItem(item.getAttribute('data-item-id'));
  }

  function editor() {
    const content = live.content;
    if (st?.status === 'failed' && !st.synced)
      return <ErrorState error={new ApiError(404, st.failure?.code ?? 'NOT_FOUND', st.failure?.message ?? 'Not available')} />;
    if (!st?.synced || content === null) return <Status kind="loading">Loading content…</Status>;
    if (!canEdit) return <ContentView type={s.type} content={content} ctx={ctx} />;
    const common = { onChange: live.edit, ctx, collab: binding };
    switch (s.type) {
      case 'RICH_TEXT':
        return <RichTextEditor content={content} {...common} />;
      case 'TABLE':
        return <TableEditor content={content} {...common} />;
      case 'TASK_BOARD':
        return <TaskBoardEditor content={content} {...common} />;
      case 'DIAGRAM':
        return <DiagramEditor content={content} {...common} />;
      case 'NOTE':
        return <NoteEditor content={content} {...common} />;
    }
  }

  return (
    <div className={`sheet-view${showHistory ? ' with-history' : ''}${showComments ? ' with-comments' : ''}`}>
      <div className="sheet-main">
        <header className="sheet-header">
          {back}
          <h1>
            {s.title} <span className="sheet-type">{TYPE_LABEL[s.type]}</span>
          </h1>
          <div className="toolbar">
            <button aria-pressed={focus} onClick={() => toggleParam('focus', !focus)}>
              {focus ? 'Exit focus view' : 'Focus view'}
            </button>
            <button aria-pressed={showHistory} onClick={() => toggleParam('history', !showHistory)}>
              History
            </button>
            <button
              aria-pressed={showComments}
              onClick={() => {
                const next = new URLSearchParams(search);
                if (showComments) {
                  next.delete('comments');
                  next.delete('thread');
                } else next.set('comments', '1');
                setSearch(next, { replace: true });
              }}
            >
              Comments
            </button>
            <span role="status" aria-live="polite" className={`save-state conn-${st?.status ?? 'loading'}${st?.unsaved ? ' unsaved' : ''}`}>
              {connectionText(st, canEdit)}
            </span>
            {canEdit && (
              <>
                <label className="inline">
                  Version name
                  <input value={label} maxLength={100} placeholder="optional" onChange={(e) => setLabel(e.target.value)} />
                </label>
                <button disabled={st?.status !== 'connected'} onClick={() => void saveVersion()}>
                  Save version
                </button>
              </>
            )}
          </div>
          <PeerList peers={live.peers} sheets={ctx.sheets} />
        </header>
        {s.status === 'ARCHIVED' && <Status kind="info">This sheet is archived. Restore it from the sidebar to edit it.</Status>}
        {(!can(workspace.role, 'sheet.update') || (st?.status === 'connected' && !st.canEdit && s.status === 'ACTIVE')) && (
          <Status kind="info">You have read-only access.</Status>
        )}
        {labelError && <Status kind="error">{labelError}</Status>}
        {savedVersion && <Status kind="info">{savedVersion}</Status>}
        {actionError !== null && <ErrorState error={actionError} />}
        {st?.notice && (
          <div className="status status-info" role="alert">
            {st.notice}{' '}
            <button className="link-button" onClick={() => live.provider?.dismissNotice()}>
              Dismiss
            </button>
          </div>
        )}
        {live.problems.length > 0 && canEdit && <Status kind="info">Will be fixed when saved: {live.problems[0]}</Status>}
        <div onFocusCapture={onFocusItem} onBlurCapture={(e) => !e.currentTarget.contains(e.relatedTarget) && live.setFocus(null)}>
          {editor()}
        </div>
        <LinksPanel ctx={ctx} refreshKey={`${historyKey}-${live.state?.snapshotVersion ?? 0}`} />
      </div>
      {showComments && (
        <CommentsPanel
          workspaceId={workspaceId}
          sheetId={sheetId}
          type={s.type}
          content={live.content}
          members={ctx.members}
          role={st?.role ?? workspace.role}
          meId={st?.me?.id ?? null}
          archived={s.status === 'ARCHIVED' || st?.sheetStatus === 'ARCHIVED'}
          provider={live.provider}
          focusThreadId={focusThread}
          focusedItemId={focusedItem}
        />
      )}
      {showHistory && (
        <HistoryPanel
          type={s.type}
          ctx={ctx}
          canRestore={canEdit}
          restoreBlockedReason={
            st?.unsaved
              ? 'Wait until your changes are saved before restoring.'
              : st?.status !== 'connected'
                ? 'Reconnect before restoring.'
                : null
          }
          refreshKey={`${historyKey}-${live.state?.snapshotVersion ?? 0}`}
          onRestore={restore}
        />
      )}
    </div>
  );
}

/** Everyone else in this sheet right now (from awareness: in memory, never stored). */
function PeerList({ peers, sheets }) {
  void sheets;
  const people = [...new Map(peers.map((p) => [p.user.id, p])).values()];
  if (people.length === 0) return <p className="meta peers">Only you are here.</p>;
  return (
    <ul className="peers" aria-label="People in this sheet">
      {people.map((p) => (
        <li key={p.user.id} data-peer-id={p.user.id}>
          <span className="peer-dot" style={{ background: p.user.color }} aria-hidden="true" /> {p.user.name}
          {p.cursor ? ' (typing)' : p.focus ? ' (editing)' : ''}
        </li>
      ))}
    </ul>
  );
}
