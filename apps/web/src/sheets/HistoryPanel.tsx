import { useState } from 'react';
import type { RevisionComparisonDto, RevisionDetailDto, RevisionDto, SheetType } from '@collab/shared';
import { client } from '../api.ts';
import { ErrorState, Status } from '../components/Status.tsx';
import { useLoad } from '../useLoad.ts';
import { ConfirmDialog, type SheetContext } from './common.tsx';
import { ContentView } from './ContentView.tsx';

const REASON: Record<RevisionDto['reason'], string> = {
  created: 'Created',
  autosave: 'Autosaved',
  checkpoint: 'Saved version',
  restore: 'Restored',
  duplicate: 'Duplicated',
};

function describe(c: RevisionComparisonDto): string {
  if (c.identical) return 'Same as the current content.';
  const parts = c.collections.flatMap((x) => {
    const bits = [];
    if (x.added.length) bits.push(`${x.added.length} added`);
    if (x.removed.length) bits.push(`${x.removed.length} removed`);
    if (x.changed.length) bits.push(`${x.changed.length} changed`);
    if (x.reordered) bits.push('reordered');
    return bits.length ? [`${x.name}: ${bits.join(', ')}`] : [];
  });
  if (c.fieldsChanged.length) parts.push(`changed: ${c.fieldsChanged.join(', ')}`);
  return `Compared with current: ${parts.join('; ')}.`;
}

/**
 * Version list, read-only preview, comparison metadata and restore with confirmation.
 * `refreshKey` reloads the list after saves.
 */
export function HistoryPanel(props: {
  type: SheetType;
  ctx: SheetContext;
  canRestore: boolean;
  restoreBlockedReason: string | null;
  refreshKey: unknown;
  onRestore: (revisionId: string) => Promise<unknown>;
}) {
  const { ctx } = props;
  const list = useLoad(() => client.revisions(ctx.workspaceId, ctx.sheetId), [ctx.workspaceId, ctx.sheetId, props.refreshKey]);
  const [selected, setSelected] = useState<{ rev: RevisionDetailDto; cmp: RevisionComparisonDto } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function open(r: RevisionDto) {
    setError(null);
    setNotice(null);
    try {
      const [rev, cmp] = await Promise.all([
        client.revision(ctx.workspaceId, ctx.sheetId, r.id),
        client.compareRevision(ctx.workspaceId, ctx.sheetId, r.id),
      ]);
      setSelected({ rev, cmp });
    } catch (e) {
      setError(e);
    }
  }

  async function confirmRestore() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      await props.onRestore(selected.rev.id);
      setNotice(`Restored revision ${selected.rev.number} as a new revision. Earlier history is unchanged.`);
      setSelected(null);
      await list.reload();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <aside className="history" aria-label="Version history">
      <h2>Version history</h2>
      <p className="meta">
        Edits save automatically. A version is kept when you choose “Save version”, when someone else edits, every 10 minutes of editing,
        and on every restore.
      </p>
      {list.loading && <Status kind="loading">Loading history…</Status>}
      {list.error !== null && <ErrorState error={list.error} onRetry={() => void list.reload()} />}
      <ol className="revision-list">
        {(list.data?.items ?? []).map((r) => (
          <li key={r.id}>
            <button className="link-button" aria-pressed={selected?.rev.id === r.id} onClick={() => void open(r)}>
              #{r.number} {r.label ? `“${r.label}”` : REASON[r.reason]}
            </button>
            <div className="meta">
              {r.createdByName} · {new Date(r.createdAt).toLocaleString()}
            </div>
          </li>
        ))}
      </ol>
      {notice && <Status kind="info">{notice}</Status>}
      {error !== null && <ErrorState error={error} />}
      {selected && (
        <section aria-label={`Preview of revision ${selected.rev.number}`} className="revision-preview">
          <h3>
            Revision {selected.rev.number} preview ({REASON[selected.rev.reason]})
          </h3>
          <p className="meta">{describe(selected.cmp)}</p>
          <div className="preview-box">
            <ContentView type={props.type} content={selected.rev.content} ctx={ctx} />
          </div>
          {props.canRestore && (
            <>
              <button className="primary" disabled={!!props.restoreBlockedReason} onClick={() => setConfirming(true)}>
                Restore this version
              </button>
              {props.restoreBlockedReason && <p className="meta">{props.restoreBlockedReason}</p>}
            </>
          )}
        </section>
      )}
      {confirming && selected && (
        <ConfirmDialog
          title={`Restore revision ${selected.rev.number}?`}
          confirmLabel="Restore"
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void confirmRestore()}
        >
          <p>
            The sheet will show this version again. This adds a new revision; nothing in the history is deleted, so you can undo it by
            restoring another version.
          </p>
        </ConfirmDialog>
      )}
    </aside>
  );
}
