import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { can, ROLE_RANK, WORKSPACE_ROLES, emailSchema } from '@collab/shared';
import { client } from '../api.js';
import { useAuth } from '../auth.jsx';
import { ConfirmDialog } from '../sheets/common.jsx';
import { ErrorState, Status } from '../components/Status.jsx';
import { useLoad } from '../useLoad.js';
import { useWorkspace } from './WorkspacePage.jsx';

const INVITE_ROLES = ['ADMIN', 'EDITOR', 'COMMENTER', 'VIEWER'];

/**
 * Members, roles, invitations and ownership transfer. Controls follow the same rules the server
 * enforces (admins cannot touch owners or other admins; only an owner transfers ownership); the
 * server checks every request regardless.
 */
export function MembersPage() {
  const { workspace } = useWorkspace();
  const { user } = useAuth();
  const navigate = useNavigate();
  const members = useLoad(() => client.members(workspace.id), [workspace.id]);
  const manage = can(workspace.role, 'members.manage');
  const invitations = useLoad(async () => (manage ? (await client.invitations(workspace.id)).items : []), [workspace.id, manage]);
  const [error, setError] = useState(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('EDITOR');
  const [link, setLink] = useState(null);
  const [confirm, setConfirm] = useState(null);

  const isOwner = workspace.role === 'OWNER';
  const mayChange = (m) => manage && m.userId !== user?.id && (isOwner || ROLE_RANK[m.role] < ROLE_RANK.ADMIN);

  async function act(fn) {
    setError(null);
    try {
      await fn();
      await Promise.all([members.reload(), invitations.reload()]);
    } catch (e) {
      setError(e);
    }
  }

  async function invite(e) {
    e.preventDefault();
    const parsed = emailSchema.safeParse(email);
    if (!parsed.success) return setError(new Error('Enter a valid email address.'));
    await act(async () => {
      const inv = await client.invite(workspace.id, parsed.data, role);
      // The token is in the fragment, which browsers do not send to servers or put in access logs.
      setLink(`${window.location.origin}/invite#token=${inv.token}`);
      setEmail('');
    });
  }

  return (
    <div className="members-page">
      <h1>{workspace.name}: members</h1>
      {members.loading && <Status kind="loading">Loading members…</Status>}
      {members.error !== null && <ErrorState error={members.error} onRetry={() => void members.reload()} />}
      {error !== null &&
        (error instanceof Error && !('status' in error) ? <Status kind="error">{error.message}</Status> : <ErrorState error={error} />)}
      <table className="data-table members-table">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Email</th>
            <th scope="col">Role</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {members.data?.items.map((m) => (
            <tr key={m.userId} data-member-id={m.userId}>
              <td>
                {m.displayName}
                {m.userId === user?.id && <span className="meta"> (you)</span>}
              </td>
              <td>{m.email}</td>
              <td>
                {mayChange(m) ? (
                  <select
                    aria-label={`Role of ${m.displayName}`}
                    value={m.role}
                    onChange={(e) => void act(() => client.changeRole(workspace.id, m.userId, e.target.value))}
                  >
                    {WORKSPACE_ROLES.filter((r) => isOwner || ROLE_RANK[r] < ROLE_RANK.ADMIN || r === m.role).map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                ) : (
                  m.role
                )}
              </td>
              <td>
                {mayChange(m) && (
                  <button aria-label={`Remove ${m.displayName}`} onClick={() => setConfirm({ kind: 'remove', member: m })}>
                    Remove
                  </button>
                )}{' '}
                {isOwner && m.userId !== user?.id && (
                  <button aria-label={`Make ${m.displayName} the owner`} onClick={() => setConfirm({ kind: 'transfer', member: m })}>
                    Transfer ownership
                  </button>
                )}
                {m.userId === user?.id && <button onClick={() => setConfirm({ kind: 'leave', member: m })}>Leave workspace</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {manage && (
        <section aria-label="Invite people">
          <h2>Invite</h2>
          <form className="inline-form" onSubmit={invite} noValidate>
            <label>
              Email
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label>
              Role
              <select aria-label="Invite as" value={role} onChange={(e) => setRole(e.target.value)}>
                {INVITE_ROLES.filter((r) => isOwner || r !== 'ADMIN' || workspace.role === 'ADMIN').map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit">Create invitation link</button>
          </form>
          {link && (
            <div className="status status-info" role="status">
              Share this link with the invited person. It works once, for 7 days, and only when they sign in with that email. Nothing is
              emailed.
              <input readOnly value={link} aria-label="Invitation link" onFocus={(e) => e.target.select()} />
            </div>
          )}
          <h2>Invitations</h2>
          {invitations.data?.length === 0 && <p className="meta">No invitations.</p>}
          <ul className="invitation-list">
            {invitations.data?.map((i) => (
              <li key={i.id}>
                {i.email} · {i.role} · <span className={`badge inv-${i.status}`}>{i.status}</span>
                {i.status === 'pending' && (
                  <button className="link-button" onClick={() => void act(() => client.revokeInvitation(workspace.id, i.id))}>
                    Revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {can(workspace.role, 'workspace.export') && <ExportSection workspaceId={workspace.id} />}

      {confirm && (
        <ConfirmDialog
          title={
            confirm.kind === 'remove'
              ? `Remove ${confirm.member.displayName}?`
              : confirm.kind === 'transfer'
                ? `Make ${confirm.member.displayName} the owner?`
                : 'Leave this workspace?'
          }
          confirmLabel={confirm.kind === 'remove' ? 'Remove' : confirm.kind === 'transfer' ? 'Transfer ownership' : 'Leave'}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const c = confirm;
            setConfirm(null);
            if (c.kind === 'remove') void act(() => client.removeMember(workspace.id, c.member.userId));
            else if (c.kind === 'transfer')
              void act(() => client.transferOwnership(workspace.id, c.member.userId)).then(() => window.location.reload());
            else
              void client
                .removeMember(workspace.id, c.member.userId)
                .then(() => navigate('/'))
                .catch(setError);
          }}
        >
          {confirm.kind === 'remove' && <p>They lose access at once, including any sheet they have open.</p>}
          {confirm.kind === 'transfer' && <p>They become the owner. You become an admin and cannot undo this yourself.</p>}
          {confirm.kind === 'leave' && <p>You will lose access to this workspace. A workspace must keep at least one owner.</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}

/** Downloads the workspace as one JSON file. */
export function ExportSection({ workspaceId }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  async function download() {
    setBusy(true);
    setError(null);
    try {
      const data = await client.exportWorkspace(workspaceId);
      // "complete" is the last field the server writes, so a file without it was cut off.
      if (!data?.complete) throw new Error('incomplete export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `workspace-${workspaceId}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Export">
      <h2>Export</h2>
      <p className="meta">
        One JSON file with members and their emails, all sheets, the list of versions, comments and links. Edits of the last few seconds may
        be missing.
      </p>
      <button disabled={busy} onClick={() => void download()}>
        {busy ? 'Preparing…' : 'Download workspace'}
      </button>
      {error !== null && <ErrorState error={error} />}
    </section>
  );
}

/** Accept an invitation from a link (/invite#token=...). */
export function InvitePage() {
  const location = useLocation();
  const navigate = useNavigate();
  const token = new URLSearchParams(location.hash.replace(/^#/, '')).get('token');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  if (!token) return <Status kind="error">This invitation link is incomplete.</Status>;
  return (
    <div className="auth">
      <h1>Join a workspace</h1>
      <p>You were invited to a workspace. Accepting adds you with the role chosen by the person who invited you.</p>
      <button
        className="primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            const res = await client.acceptInvitation(token);
            navigate(`/w/${res.workspaceId}`, { replace: true });
          } catch (e) {
            setError(e);
          } finally {
            setBusy(false);
          }
        }}
      >
        Accept invitation
      </button>
      {error !== null && <ErrorState error={error} />}
      <p className="meta">
        The link only works for the email address it was sent to. <Link to="/">Go home</Link>
      </p>
    </div>
  );
}

const PREF_LABEL = {
  mention: 'Someone mentions me',
  comment_reply: 'Replies in threads I am part of',
  assignment: 'A task is assigned to me',
  sheet_restored: 'A sheet I worked on is restored',
  permission_change: 'My access changes (always on)',
};

export function NotificationSettingsPage() {
  const prefs = useLoad(() => client.preferences(), []);
  const [items, setItems] = useState(null);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);
  useEffect(() => setItems(prefs.data?.items ?? null), [prefs.data]);
  if (prefs.loading) return <Status kind="loading">Loading…</Status>;
  if (prefs.error !== null) return <ErrorState error={prefs.error} onRetry={() => void prefs.reload()} />;
  return (
    <div className="page">
      <h1>Notification settings</h1>
      <p className="meta">In-app notifications only. Email delivery is not built yet; nothing is ever emailed.</p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setSaved(false);
          setError(null);
          try {
            const res = await client.updatePreferences(
              (items ?? []).filter((i) => !i.mandatory).map((i) => ({ type: i.type, inApp: i.inApp, email: false })),
            );
            setItems(res.items);
            setSaved(true);
          } catch (err) {
            setError(err);
          }
        }}
      >
        <fieldset>
          <legend>Notify me in the app when</legend>
          {items?.map((i) => (
            <label key={i.type} className="inline">
              <input
                type="checkbox"
                checked={i.inApp}
                disabled={i.mandatory}
                onChange={(e) => setItems((list) => list?.map((x) => (x.type === i.type ? { ...x, inApp: e.target.checked } : x)) ?? list)}
              />
              {PREF_LABEL[i.type] ?? i.type}
            </label>
          ))}
        </fieldset>
        <button type="submit">Save</button>
        {saved && <Status kind="info">Saved.</Status>}
        {error !== null && <ErrorState error={error} />}
      </form>
    </div>
  );
}
