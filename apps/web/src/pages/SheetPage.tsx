import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  can,
  revisionLabelSchema,
  type DiagramContent,
  type NoteContent,
  type RichTextContent,
  type TableContent,
  type TaskBoardContent,
} from '@collab/shared';
import { client } from '../api.ts';
import { ErrorState, Status } from '../components/Status.tsx';
import { useLoad } from '../useLoad.ts';
import { TYPE_LABEL, type SheetContext } from '../sheets/common.tsx';
import { ContentView } from '../sheets/ContentView.tsx';
import { HistoryPanel } from '../sheets/HistoryPanel.tsx';
import { LinksPanel } from '../sheets/LinksPanel.tsx';
import { useSheetContent, type SaveStatus } from '../sheets/useSheetContent.ts';
import { DiagramEditor } from '../sheets/editors/DiagramEditor.tsx';
import { NoteEditor } from '../sheets/editors/NoteEditor.tsx';
import { RichTextEditor } from '../sheets/editors/RichTextEditor.tsx';
import { TableEditor } from '../sheets/editors/TableEditor.tsx';
import { TaskBoardEditor } from '../sheets/editors/TaskBoardEditor.tsx';
import { useWorkspace } from './WorkspacePage.tsx';

const STATUS_TEXT: Record<SaveStatus, string> = {
  loading: 'Loading…',
  saved: 'All changes saved',
  dirty: 'Unsaved changes',
  saving: 'Saving…',
  conflict: 'Not saved: conflict',
  invalid: 'Not saved',
  error: 'Not saved: error',
};

const isTyping = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || !!el.closest('[role="dialog"]'));

/** One sheet: editor (or read-only view), save state, links, history, and focus view. */
export function SheetPage() {
  const { workspaceId = '', sheetId = '' } = useParams();
  const { workspace, reloadSheets } = useWorkspace();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const focus = search.get('focus') === '1';
  const showHistory = search.get('history') === '1';
  const sheet = useLoad(() => client.sheet(workspaceId, sheetId), [workspaceId, sheetId]);
  // Sheet pickers and link rendering need every sheet, archived included.
  const all = useLoad(
    async () => [...(await client.sheets(workspaceId, 'ACTIVE')).items, ...(await client.sheets(workspaceId, 'ARCHIVED')).items],
    [workspaceId, sheetId],
  );
  const members = useLoad(() => client.members(workspaceId), [workspaceId]);
  const doc = useSheetContent(workspaceId, sheetId, sheet.data?.type ?? null);
  const [label, setLabel] = useState('');
  const [labelError, setLabelError] = useState<string | null>(null);

  const toggleParam = (key: string, on: boolean) => {
    const next = new URLSearchParams(search);
    if (on) next.set(key, '1');
    else next.delete(key);
    setSearch(next, { replace: true });
  };

  // Keyboard: Escape returns to the workspace overview; Ctrl/Cmd+S saves now.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void doc.saveNow();
      } else if (e.key === 'Escape' && !isTyping(e.target)) {
        navigate(`/w/${workspaceId}`);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doc, navigate, workspaceId]);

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
        <ErrorState error={sheet.error} />
      </div>
    );
  }
  if (!sheet.data) return null;
  const s = sheet.data;
  const canEdit = can(workspace.role, 'sheet.update') && s.status === 'ACTIVE';
  const ctx: SheetContext = { workspaceId, sheetId, sheets: all.data ?? [], members: members.data?.items ?? [] };
  const dirty = doc.status === 'dirty' || doc.status === 'saving' || doc.status === 'invalid' || doc.status === 'conflict';

  async function saveVersion() {
    const parsed = label.trim() ? revisionLabelSchema.safeParse(label) : null;
    if (parsed && !parsed.success) return setLabelError('Version names are 1 to 100 characters.');
    setLabelError(null);
    const res = await doc.saveNow({ checkpoint: true, ...(parsed?.success ? { label: parsed.data } : {}) });
    if (res) setLabel('');
  }

  function editor() {
    const content = doc.draft;
    if (doc.status === 'loading' || content === null) return <Status kind="loading">Loading content…</Status>;
    if (!canEdit) return <ContentView type={s.type} content={content} ctx={ctx} />;
    switch (s.type) {
      case 'RICH_TEXT':
        return <RichTextEditor content={content as RichTextContent} onChange={doc.edit} ctx={ctx} />;
      case 'TABLE':
        return <TableEditor content={content as TableContent} onChange={doc.edit} ctx={ctx} />;
      case 'TASK_BOARD':
        return <TaskBoardEditor content={content as TaskBoardContent} onChange={doc.edit} ctx={ctx} />;
      case 'DIAGRAM':
        return <DiagramEditor content={content as DiagramContent} onChange={doc.edit} ctx={ctx} />;
      case 'NOTE':
        return <NoteEditor content={content as NoteContent} onChange={doc.edit} ctx={ctx} />;
    }
  }

  return (
    <div className={`sheet-view${showHistory ? ' with-history' : ''}`}>
      <div className="sheet-main">
        <header className="sheet-header">
          {back}
          <h2>
            {s.title} <span className="sheet-type">{TYPE_LABEL[s.type]}</span>
          </h2>
          <div className="toolbar">
            <button aria-pressed={focus} onClick={() => toggleParam('focus', !focus)}>
              {focus ? 'Exit focus view' : 'Focus view'}
            </button>
            <button aria-pressed={showHistory} onClick={() => toggleParam('history', !showHistory)}>
              History
            </button>
            {canEdit && (
              <>
                <span role="status" aria-live="polite" className={`save-state save-${doc.status}`}>
                  {STATUS_TEXT[doc.status]}
                  {doc.server && doc.status === 'saved' ? ` (edit ${doc.server.version})` : ''}
                </span>
                <button disabled={doc.status !== 'dirty'} onClick={() => void doc.saveNow()}>
                  Save now
                </button>
                <label className="inline">
                  Version name
                  <input value={label} maxLength={100} placeholder="optional" onChange={(e) => setLabel(e.target.value)} />
                </label>
                <button disabled={doc.status === 'conflict' || doc.status === 'invalid' || doc.status === 'loading'} onClick={() => void saveVersion()}>
                  Save version
                </button>
              </>
            )}
          </div>
        </header>
        {s.status === 'ARCHIVED' && <Status kind="info">This sheet is archived. Restore it from the sidebar to edit it.</Status>}
        {!can(workspace.role, 'sheet.update') && <Status kind="info">You have read-only access.</Status>}
        {labelError && <Status kind="error">{labelError}</Status>}
        {doc.message && <Status kind="error">{doc.message}</Status>}
        {doc.status === 'conflict' && (
          <div className="status status-error" role="alert">
            Someone saved a newer version{doc.conflictVersion ? ` (edit ${doc.conflictVersion})` : ''} while you were editing. Your changes are not saved yet.
            <div className="toolbar">
              <button onClick={() => void doc.discardMine()}>Load their version (discard mine)</button>
              <button onClick={() => void doc.overwriteWithMine()}>Keep mine (overwrite)</button>
            </div>
          </div>
        )}
        {doc.status === 'error' && doc.error !== null && <ErrorState error={doc.error} />}
        {editor()}
        <LinksPanel ctx={ctx} refreshKey={doc.server?.version} />
      </div>
      {showHistory && (
        <HistoryPanel
          type={s.type}
          ctx={ctx}
          canRestore={canEdit}
          restoreBlockedReason={dirty ? 'Save or discard your unsaved changes before restoring.' : null}
          refreshKey={`${doc.server?.version}-${doc.server?.latestRevision?.number}`}
          onRestore={async (id) => {
            await doc.restore(id);
            await reloadSheets();
          }}
        />
      )}
    </div>
  );
}
