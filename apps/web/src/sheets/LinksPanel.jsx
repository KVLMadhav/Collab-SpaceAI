import { Link } from 'react-router-dom';
import { client } from '../api.js';
import { ErrorState } from '../components/Status.jsx';
import { useLoad } from '../useLoad.js';
import { TYPE_LABEL } from './common.jsx';

/** Outgoing links and backlinks, from the server's workspace-scoped link table. */
export function LinksPanel({ ctx, refreshKey }) {
  const links = useLoad(() => client.links(ctx.workspaceId, ctx.sheetId), [ctx.workspaceId, ctx.sheetId, refreshKey]);
  if (links.error !== null) return <ErrorState error={links.error} onRetry={() => void links.reload()} />;
  const render = (title, items) => (
    <div>
      <h2>{title}</h2>
      {items.length === 0 ? (
        <p className="meta">None.</p>
      ) : (
        <ul>
          {items.map((s) => (
            <li key={s.id}>
              <Link to={`/w/${ctx.workspaceId}/s/${s.id}`}>{s.title}</Link>{' '}
              <span className="meta">
                {TYPE_LABEL[s.type]}
                {s.status === 'ARCHIVED' ? ' · archived' : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
  return (
    <section className="links-panel" aria-label="Links">
      {render('Links to', links.data?.outgoing ?? [])}
      {render('Linked from (backlinks)', links.data?.backlinks ?? [])}
    </section>
  );
}
