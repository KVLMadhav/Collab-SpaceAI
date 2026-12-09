import { useEffect, useState, type FormEvent } from 'react';
import type { PresenceEntryDto } from '@collab/shared';
import { Link, NavLink, Outlet, useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { can, SHEET_TYPES, sheetTitleSchema, type SheetDto, type SheetType, type WorkspaceDto } from '@collab/shared';
import { client } from '../api.ts';
import { ErrorState, Status } from '../components/Status.tsx';
import { useLoad } from '../useLoad.ts';
import { ConfirmDialog, TYPE_LABEL } from '../sheets/common.tsx';

export interface WorkspaceOutlet {
  workspace: WorkspaceDto;
  /** Active sheets, in order. */
  sheets: SheetDto[];
  reloadSheets: () => Promise<void>;
}
export const useWorkspace = () => useOutletContext<WorkspaceOutlet>();

/** Workspace layout: sheet sidebar + the overview or one sheet in the main area. */
export function WorkspacePage() {
  const { workspaceId = '', sheetId } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const focus = !!sheetId && search.get('focus') === '1';
  const [showArchived, setShowArchived] = useState(false);
  const status = showArchived ? 'ARCHIVED' : 'ACTIVE';
  const ws = useLoad(() => client.workspace(workspaceId), [workspaceId]);
  const sheets = useLoad(() => client.sheets(workspaceId, status), [workspaceId, status]);
  const active = useLoad(() => client.sheets(workspaceId, 'ACTIVE'), [workspaceId]);
  const [actionError, setActionError] = useState<unknown>(null);
  const [type, setType] = useState<SheetType>('RICH_TEXT');
  const [title, setTitle] = useState('');
  const [validation, setValidation] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SheetDto | null>(null);

  if (ws.loading) return <Status kind="loading">Loading workspace…</Status>;
  if (ws.error !== null) return <ErrorState error={ws.error} />;
  if (!ws.data) return null;
  const role = ws.data.role;
  // Showing or hiding controls is only for convenience. The backend checks every request.
  const canEdit = can(role, 'sheet.update');
  const canDelete = can(role, 'sheet.delete');

  const reloadSheets = async () => {
    await Promise.all([sheets.reload(), active.reload()]);
  };

  async function act(fn: () => Promise<unknown>) {
    setActionError(null);
    try {
      await fn();
      await reloadSheets();
    } catch (e) {
      setActionError(e);
    }
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    const parsed = sheetTitleSchema.safeParse(title);
    if (!parsed.success) return setValidation('Sheet title must be 1 to 200 characters.');
    setValidation(null);
    await act(async () => {
      const s = await client.createSheet(workspaceId, type, parsed.data);
      navigate(`/w/${workspaceId}/s/${s.id}`);
    });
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
  const outlet: WorkspaceOutlet = { workspace: ws.data, sheets: active.data?.items ?? [], reloadSheets };

  return (
    <div className={`workspace${focus ? ' focus' : ''}`}>
      {!focus && (
        <aside className="sidebar" aria-label="Sheets">
          <header>
            <h2>
              <Link to={`/w/${workspaceId}`}>{ws.data.name}</Link>
            </h2>
            <p className="meta">
              Your role: {role} · <Link to={`/w/${workspaceId}/members`}>{ws.data.memberCount} {ws.data.memberCount === 1 ? 'member' : 'members'}</Link> ·{' '}
              <NavLink to={`/w/${workspaceId}/assistant`}>Assistant</NavLink>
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
                <NavLink className="sheet-title" to={`/w/${workspaceId}/s/${s.id}`}>
                  {s.title}
                </NavLink>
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
                        <button aria-label={`Duplicate ${s.title}`} onClick={() => act(() => client.duplicateSheet(workspaceId, s.id))}>
                          Duplicate
                        </button>
                        <button onClick={() => act(() => client.archiveSheet(workspaceId, s.id))}>Archive</button>
                      </>
                    ) : (
                      <>
                        <button onClick={() => act(() => client.restoreSheet(workspaceId, s.id))}>Restore</button>
                        {canDelete && (
                          <button aria-label={`Delete ${s.title} permanently`} onClick={() => setDeleting(s)}>
                            Delete
                          </button>
                        )}
                      </>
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
          <OnlineNow workspaceId={ws.data.id} sheets={active.data?.items ?? []} />
        </aside>
      )}
      <section className="page">
        <Outlet context={outlet} />
      </section>
      {deleting && (
        <ConfirmDialog
          title={`Delete “${deleting.title}” permanently?`}
          confirmLabel="Delete permanently"
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const s = deleting;
            setDeleting(null);
            void act(() => client.deleteSheet(workspaceId, s.id));
          }}
        >
          <p>This removes the sheet, its content and its whole version history. It cannot be undone.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

/** Workspace overview: all active sheets as cards. */
export function WorkspaceOverview() {
  const { workspace, sheets } = useWorkspace();
  return (
    <div>
      <h2>{workspace.name}: overview</h2>
      {sheets.length === 0 ? (
        <Status kind="info">This workspace has no sheets. Add one from the sidebar.</Status>
      ) : (
        <ul className="sheet-cards" aria-label="All sheets">
          {sheets.map((s) => (
            <li key={s.id}>
              <Link to={`/w/${workspace.id}/s/${s.id}`}>
                <span className="sheet-type">{TYPE_LABEL[s.type]}</span> {s.title}
              </Link>
              <div className="meta">Updated {new Date(s.updatedAt).toLocaleString()}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Who is online in this workspace and which sheet they have open. Polled every 10 s from the
 * server's expiring presence (Redis); display names only.
 */
function OnlineNow({ workspaceId, sheets }: { workspaceId: string; sheets: SheetDto[] }) {
  const [items, setItems] = useState<PresenceEntryDto[]>([]);
  useEffect(() => {
    let stop = false;
    const load = () =>
      client
        .presence(workspaceId)
        .then((r) => !stop && setItems(r.items))
        .catch(() => {});
    void load();
    const t = setInterval(load, 10_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [workspaceId]);
  if (items.length === 0) return null;
  return (
    <section aria-label="Online now">
      <h3>Online now</h3>
      <ul className="presence-list">
        {items.map((p) => (
          <li key={p.userId}>
            <span className="peer-dot" style={{ background: p.color }} aria-hidden="true" /> {p.displayName}
            {p.sheetIds.length > 0 && <span className="meta"> · {p.sheetIds.map((id) => sheets.find((s) => s.id === id)?.title ?? 'a sheet').join(', ')}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
