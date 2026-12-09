import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { NotificationDto } from '@collab/shared';
import { client, tryRefresh } from '../api.ts';
import { ErrorState, Status } from './Status.tsx';

/** One line of text for a notification (text only; names and titles come from the server). */
export function describeNotification(n: NotificationDto): string {
  const p = n.payload as Record<string, string | number | null | undefined>;
  const who = n.actorName ?? 'Someone';
  switch (n.type) {
    case 'mention':
      return `${who} mentioned you in “${p.sheetTitle}”: ${p.excerpt ?? ''}`;
    case 'comment_reply':
      return `${who} replied in “${p.sheetTitle}”: ${p.excerpt ?? ''}`;
    case 'assignment':
      return `${who} assigned you “${p.taskTitle}” in “${p.sheetTitle}”`;
    case 'sheet_restored':
      return `${who} restored “${p.sheetTitle}” to revision ${p.restoredRevisionNumber}`;
    case 'permission_change': {
      const ws = p.workspaceName ?? 'a workspace';
      switch (p.change) {
        case 'added':
          return `${who} added you to ${ws} as ${String(p.to).toLowerCase()}`;
        case 'role_changed':
          return `${who} changed your role in ${ws} from ${String(p.from).toLowerCase()} to ${String(p.to).toLowerCase()}`;
        case 'removed':
          return `${who} removed you from ${ws}`;
        case 'ownership_received':
          return `${who} made you the owner of ${ws}`;
        case 'ownership_given':
          return `You transferred ownership of ${ws}; you are now an admin`;
        case 'invitation_accepted':
          return `${who} accepted your invitation to ${ws}`;
        default:
          return `Your access to ${ws} changed`;
      }
    }
  }
}

function linkFor(n: NotificationDto): string | null {
  if (n.type === 'permission_change' && n.payload.change === 'removed') return null;
  if (n.workspaceId && n.sheetId) return `/w/${n.workspaceId}/s/${n.sheetId}${n.threadId ? `?comments=1&thread=${n.threadId}` : ''}`;
  if (n.workspaceId) return `/w/${n.workspaceId}`;
  return null;
}

/**
 * Unread badge + list. Live updates come from the authenticated SSE stream; EventSource
 * reconnects by itself and sends Last-Event-ID, so the server replays what was missed (once).
 * When the session cookie expired, the stream is reopened after a silent refresh, continuing from
 * the last id this tab saw.
 */
export function NotificationBell() {
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState<NotificationDto[] | null>(null);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [live, setLive] = useState<'connecting' | 'live' | 'retrying'>('connecting');
  const lastId = useRef<string | null>(null);
  const navigate = useNavigate();
  const panel = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const page = await client.notifications();
      setItems(page.items);
      setNextBefore(page.nextBefore);
      setUnread(page.unreadCount);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let es: EventSource | null = null;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      const after = lastId.current ? `?after=${lastId.current}` : '';
      es = new EventSource(`/api/v1/notifications/stream${after}`);
      es.addEventListener('ready', (e) => {
        setLive('live');
        const d = JSON.parse((e as MessageEvent).data) as { lastId: string };
        if (!lastId.current || BigInt(d.lastId) > BigInt(lastId.current)) lastId.current = d.lastId;
        // Re-sync the list on every (re)connect: covers anything created before the stream was open.
        void load();
      });
      es.addEventListener('notification', (e) => {
        const n = JSON.parse((e as MessageEvent).data) as NotificationDto;
        lastId.current = n.id;
        // The stream guarantees each id once per connection; de-duplicate across reconnects anyway.
        setItems((list) => (list && !list.some((x) => x.id === n.id) ? [n, ...list] : list));
      });
      es.addEventListener('unread', (e) => setUnread((JSON.parse((e as MessageEvent).data) as { unreadCount: number }).unreadCount));
      es.onerror = () => {
        if (!es || es.readyState !== EventSource.CLOSED) return setLive('retrying'); // browser retries by itself
        // Closed for good (e.g. 401): refresh the session and reopen from the last id.
        setLive('retrying');
        es.close();
        retry = setTimeout(async () => {
          if (stopped) return;
          await tryRefresh();
          if (!stopped) connect();
        }, 3000);
      };
    };
    connect();
    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      es?.close();
    };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (panel.current && !panel.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  async function openItem(n: NotificationDto) {
    if (!n.readAt) {
      setUnread((await client.markRead([n.id])).unreadCount);
      setItems((list) => list?.map((x) => (x.id === n.id ? { ...x, readAt: new Date().toISOString() } : x)) ?? list);
    }
    const to = linkFor(n);
    setOpen(false);
    if (to) navigate(to);
  }

  return (
    <div className="bell" ref={panel}>
      <button
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((o) => !o)}
        aria-label={`Notifications, ${unread} unread`}
        data-unread={unread}
      >
        🔔 <span className={`unread-badge${unread ? '' : ' zero'}`}>{unread}</span>
      </button>
      {open && (
        <div className="bell-panel" role="dialog" aria-label="Notifications">
          <div className="bell-head">
            <strong>Notifications</strong>
            <span className="meta">{live === 'live' ? 'live' : live === 'retrying' ? 'reconnecting…' : 'connecting…'}</span>
            <button
              className="link-button"
              disabled={unread === 0}
              onClick={async () => {
                setUnread((await client.markAllRead(items?.[0]?.id)).unreadCount);
                setItems((list) => list?.map((x) => ({ ...x, readAt: x.readAt ?? new Date().toISOString() })) ?? list);
              }}
            >
              Mark all read
            </button>
            <Link to="/settings/notifications" onClick={() => setOpen(false)}>
              Settings
            </Link>
          </div>
          {error !== null && <ErrorState error={error} />}
          {items?.length === 0 && <Status kind="empty">Nothing yet.</Status>}
          <ul className="notification-list">
            {items?.map((n) => (
              <li key={n.id} className={n.readAt ? 'read' : 'unread'} data-notification-type={n.type}>
                <button className="link-button" onClick={() => void openItem(n)}>
                  {!n.readAt && <span className="sr-only">Unread: </span>}
                  {describeNotification(n)}
                </button>
                <div className="meta">{new Date(n.createdAt).toLocaleString()}</div>
              </li>
            ))}
          </ul>
          {nextBefore && (
            <button
              onClick={async () => {
                const page = await client.notifications(nextBefore);
                setItems((list) => [...(list ?? []), ...page.items.filter((x) => !list?.some((y) => y.id === x.id))]);
                setNextBefore(page.nextBefore);
              }}
            >
              Load older
            </button>
          )}
        </div>
      )}
    </div>
  );
}
