import { useState, type FormEvent } from 'react';
import { useParams } from 'react-router-dom';
import { can, SHEET_TYPES, sheetTitleSchema, type SheetDto, type SheetType } from '@collab/shared';
import { client } from '../api.ts';
import { ErrorState, Status } from '../components/Status.tsx';
import { useLoad } from '../useLoad.ts';

const TYPE_LABEL: Record<SheetType, string> = {
  RICH_TEXT: 'Rich text',
  TABLE: 'Table',
  TASK_BOARD: 'Task board',
  DIAGRAM: 'Diagram',
  NOTE: 'Note',
};

export function WorkspacePage() {
  const { workspaceId = '' } = useParams();
  const [showArchived, setShowArchived] = useState(false);
  const status = showArchived ? 'ARCHIVED' : 'ACTIVE';
  const ws = useLoad(() => client.workspace(workspaceId), [workspaceId]);
  const sheets = useLoad(() => client.sheets(workspaceId, status), [workspaceId, status]);
  const [actionError, setActionError] = useState<unknown>(null);
  const [type, setType] = useState<SheetType>('RICH_TEXT');
  const [title, setTitle] = useState('');
  const [validation, setValidation] = useState<string | null>(null);

  if (ws.loading) return <Status kind="loading">Loading workspace…</Status>;
  if (ws.error !== null) return <ErrorState error={ws.error} />;
  if (!ws.data) return null;
  const role = ws.data.role;
  // Showing or hiding controls is only for convenience. The backend checks every request.
  const canEdit = can(role, 'sheet.update');

  async function act(fn: () => Promise<unknown>) {
    setActionError(null);
    try {
      await fn();
      await sheets.reload();
    } catch (e) {
      setActionError(e);
    }
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    const parsed = sheetTitleSchema.safeParse(title);
    if (!parsed.success) return setValidation('Sheet title must be 1 to 200 characters.');
    setValidation(null);
    await act(() => client.createSheet(workspaceId, type, parsed.data));
    setTitle('');
  }

  async function rename(s: SheetDto) {
    const next = window.prompt('New title', s.title);
    if (next === null) return;
    const parsed = sheetTitleSchema.safeParse(next);
    if (!parsed.success) return setValidation('Sheet title must be 1 to 200 characters.');
    await act(() => client.renameSheet(workspaceId, s.id, parsed.data));
  }

  const items = sheets.data?.items ?? [];

  return (
    <div className="workspace">
      <aside className="sidebar" aria-label="Sheets">
        <header>
          <h2>{ws.data.name}</h2>
          <p className="meta">
            Your role: {role} · {ws.data.memberCount} {ws.data.memberCount === 1 ? 'member' : 'members'}
          </p>
        </header>
        <div className="tabs" role="group" aria-label="Sheet status">
          <button aria-pressed={!showArchived} onClick={() => setShowArchived(false)}>
            Active
          </button>
          <button aria-pressed={showArchived} onClick={() => setShowArchived(true)}>
            Archived
          </button>
        </div>
        {sheets.loading && <Status kind="loading">Loading sheets…</Status>}
        {sheets.error !== null && <ErrorState error={sheets.error} />}
        {!sheets.loading && sheets.error === null && items.length === 0 && (
          <Status kind="empty">{showArchived ? 'No archived sheets.' : 'No sheets yet.'}</Status>
        )}
        <ol className="sheet-list">
          {items.map((s, i) => (
            <li key={s.id} className={s.status === 'ARCHIVED' ? 'archived' : ''}>
              <span className="sheet-type">{TYPE_LABEL[s.type]}</span>
              <span className="sheet-title">{s.title}</span>
              {s.status === 'ARCHIVED' && <span className="badge">Archived</span>}
              {canEdit && (
                <span className="actions">
                  {s.status === 'ACTIVE' ? (
                    <>
                      <button aria-label={`Move ${s.title} up`} disabled={i === 0} onClick={() => act(() => client.moveSheet(workspaceId, s.id, i - 1))}>
                        ↑
                      </button>
                      <button
                        aria-label={`Move ${s.title} down`}
                        disabled={i === items.length - 1}
                        onClick={() => act(() => client.moveSheet(workspaceId, s.id, i + 1))}
                      >
                        ↓
                      </button>
                      <button onClick={() => rename(s)}>Rename</button>
                      <button onClick={() => act(() => client.archiveSheet(workspaceId, s.id))}>Archive</button>
                    </>
                  ) : (
                    <button onClick={() => act(() => client.restoreSheet(workspaceId, s.id))}>Restore</button>
                  )}
                </span>
              )}
            </li>
          ))}
        </ol>
        {sheets.data?.nextCursor && <p className="meta">Showing the first 100 sheets.</p>}
        {actionError !== null && <ErrorState error={actionError} />}
        {canEdit && !showArchived && (
          <form onSubmit={create} className="inline-form" noValidate>
            <label>
              Type
              <select value={type} onChange={(e) => setType(e.target.value as SheetType)}>
                {SHEET_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Title
              <input value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <button type="submit">Add sheet</button>
            {validation && <Status kind="error">{validation}</Status>}
          </form>
        )}
        {!canEdit && <p className="meta">You have read-only access to this workspace.</p>}
      </aside>
      <section className="page">
        <Status kind="info">Sheet editors arrive on Day 2. Pick a sheet type and title on the left to add one.</Status>
      </section>
    </div>
  );
}
