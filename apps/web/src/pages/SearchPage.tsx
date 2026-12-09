import { useEffect, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { client } from '../api.ts';
import { ErrorState, Status } from '../components/Status.tsx';
import { useLoad } from '../useLoad.ts';

/**
 * Workspace search over sheets and comments. Uses the same permission-filtered hybrid search as the
 * assistant (full text + embeddings), but returns matches only: no model is called. The query is in
 * the URL, so a search can be refreshed or shared.
 */
export function SearchPage() {
  const { workspaceId = '' } = useParams();
  const [search, setSearch] = useSearchParams();
  const q = (search.get('q') ?? '').trim();
  const [draft, setDraft] = useState(q);
  useEffect(() => setDraft(q), [q]);
  const results = useLoad(async () => (q ? client.aiSearch(workspaceId, q) : null), [workspaceId, q]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const next = draft.trim();
    if (next) setSearch({ q: next });
  }

  const items = results.data?.results ?? [];
  return (
    <section aria-labelledby="search-title">
      <h1 id="search-title">Search{q ? `: “${q}”` : ''}</h1>
      <form role="search" aria-label="Search results query" onSubmit={submit} className="ai-ask">
        <label className="inline">
          Search terms
          <input type="search" value={draft} maxLength={200} onChange={(e) => setDraft(e.target.value)} />
        </label>
        <button type="submit" disabled={results.loading && !!q}>
          Search
        </button>
      </form>
      <p className="meta">
        Matches come from sheets and comments you can open. The search index may lag a few seconds behind the latest edits.
      </p>
      {!q && <Status kind="info">Type a word or phrase to search this workspace.</Status>}
      {q && results.loading && <Status kind="loading">Searching…</Status>}
      {results.error !== null && <ErrorState error={results.error} onRetry={() => void results.reload()} />}
      {q && !results.loading && results.error === null && (
        <Status kind={items.length ? 'info' : 'empty'}>
          {items.length ? `${items.length} ${items.length === 1 ? 'match' : 'matches'}.` : 'No matches.'}
        </Status>
      )}
      {items.length > 0 && (
        <ol className="search-results">
          {items.map((r) => (
            <li key={r.chunkId}>
              <Link to={r.link}>
                {r.sheetTitle} · {r.label}
              </Link>
              {r.freshness === 'older_version' && <span className="badge badge-warn">older version</span>}
              <p className="excerpt">{r.excerpt}</p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
