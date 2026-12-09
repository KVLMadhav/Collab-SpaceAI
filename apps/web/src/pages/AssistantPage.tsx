import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  can,
  type AiAnswerResponse,
  type AiDecisionsResponse,
  type AiSourceDto,
  type AiSummaryResponse,
  type AiTaskProposalDto,
  type AiTaskProposalsResponse,
  type TaskBoardContent,
} from '@collab/shared';
import { client } from '../api.ts';
import { ErrorState, Status } from '../components/Status.tsx';
import { useWorkspace } from './WorkspacePage.tsx';
import { Dialog } from '../sheets/common.tsx';

type Tab = 'ask' | 'summary' | 'decisions' | 'tasks';
const TABS: Array<[Tab, string]> = [
  ['ask', 'Ask'],
  ['summary', 'Summary'],
  ['decisions', 'Open decisions'],
  ['tasks', 'Task suggestions'],
];

/**
 * Workspace assistant. Everything shown here is advisory: every statement carries numbered source
 * links into the workspace, unsupported questions get an explicit "not enough evidence", and task
 * suggestions only become tasks after the user confirms them in a dialog.
 */
export function AssistantPage() {
  const { workspaceId = '' } = useParams();
  const [tab, setTab] = useState<Tab>('ask');
  return (
    <section className="assistant" aria-labelledby="assistant-title">
      <h1 id="assistant-title">Assistant</h1>
      <p className="meta">Answers come only from sheets and comments you can open. Check the sources before acting on them.</p>
      <div
        className="tabs"
        role="tablist"
        aria-label="Assistant tools"
        onKeyDown={(e) => {
          // Arrow keys move between tabs (WAI-ARIA tabs pattern); Home/End jump to the ends.
          const i = TABS.findIndex(([id]) => id === tab);
          const next =
            e.key === 'ArrowRight'
              ? (i + 1) % TABS.length
              : e.key === 'ArrowLeft'
                ? (i - 1 + TABS.length) % TABS.length
                : e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? TABS.length - 1
                    : -1;
          if (next < 0) return;
          e.preventDefault();
          setTab(TABS[next]![0]);
          document.getElementById(`ai-tab-${TABS[next]![0]}`)?.focus();
        }}
      >
        {TABS.map(([id, label]) => (
          <button
            key={id}
            id={`ai-tab-${id}`}
            role="tab"
            aria-selected={tab === id}
            aria-controls="ai-tabpanel"
            tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="ai-tabpanel" aria-labelledby={`ai-tab-${tab}`} tabIndex={0}>
        {tab === 'ask' && <AskPanel workspaceId={workspaceId} />}
        {tab === 'summary' && <SummaryPanel workspaceId={workspaceId} />}
        {tab === 'decisions' && <DecisionsPanel workspaceId={workspaceId} />}
        {tab === 'tasks' && <TasksPanel workspaceId={workspaceId} />}
      </div>
    </section>
  );
}

/** Runs one request at a time and keeps its result or error. */
function useRun<T>() {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<T>) {
    setBusy(true);
    setError(null);
    try {
      setData(await fn());
    } catch (e) {
      setError(e);
      setData(null);
    } finally {
      setBusy(false);
    }
  }
  return { data, error, busy, run, setData };
}

function Basis({ r }: { r: { basis: string; providerKind: string; provider: string; warnings: string[]; rejectedCitations: number } }) {
  return (
    <div className="ai-basis">
      {r.basis === 'live' && <span className="badge">Based on current content</span>}
      {r.basis === 'includes_older_version' && (
        <span className="badge badge-warn">Some sources are from an older version (the index is catching up)</span>
      )}
      {r.basis === 'no_source' && <span className="badge">No sources</span>}
      {r.providerKind === 'fake' && <span className="badge">Test provider ({r.provider}): extractive, not a real model</span>}
      {r.rejectedCitations > 0 && <span className="badge badge-warn">{r.rejectedCitations} unsupported citation(s) removed</span>}
      {r.warnings.map((w) => (
        <p key={w} className="meta" role="note">
          ⚠ {w}
        </p>
      ))}
    </div>
  );
}

function Refs({ refs, sources }: { refs: string[]; sources: AiSourceDto[] }) {
  return (
    <span className="ai-refs">
      {refs.map((r) => {
        const s = sources.find((x) => x.ref === r);
        return s ? (
          <Link
            key={r}
            to={s.link}
            className="ai-ref"
            title={`${s.sheetTitle} · ${s.label}`}
            aria-label={`Source ${r}: ${s.sheetTitle}, ${s.label}`}
          >
            [{r}]
          </Link>
        ) : null;
      })}
    </span>
  );
}

function SourceList({ sources }: { sources: AiSourceDto[] }) {
  if (!sources.length) return null;
  return (
    <section aria-label="Sources">
      <h2>Sources</h2>
      <ol className="ai-sources">
        {sources.map((s) => (
          <li key={s.ref} id={`src-${s.ref}`}>
            <strong>[{s.ref}]</strong>{' '}
            <Link to={s.link}>
              {s.sheetTitle} · {s.label}
            </Link>{' '}
            <span className={`badge${s.freshness === 'live' ? '' : ' badge-warn'}`}>
              {s.freshness === 'live' ? 'current' : 'older version'}
            </span>
            <blockquote className="meta">{s.excerpt}</blockquote>
          </li>
        ))}
      </ol>
    </section>
  );
}

function AskPanel({ workspaceId }: { workspaceId: string }) {
  const [question, setQuestion] = useState('');
  const r = useRun<AiAnswerResponse>();
  function submit(e: FormEvent) {
    e.preventDefault();
    if (question.trim()) void r.run(() => client.aiAsk(workspaceId, question.trim()));
  }
  const a = r.data;
  return (
    <div>
      <form onSubmit={submit} className="ai-ask">
        <label htmlFor="ai-question">Question</label>
        <input
          id="ai-question"
          value={question}
          maxLength={1000}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="When is the launch?"
        />
        <button type="submit" disabled={r.busy || !question.trim()}>
          {r.busy ? 'Thinking…' : 'Ask'}
        </button>
      </form>
      {r.error !== null && <ErrorState error={r.error} />}
      {a && (
        <article className="ai-answer" aria-live="polite">
          {a.status === 'insufficient_evidence' ? (
            <Status kind="empty">{a.answer}</Status>
          ) : (
            <ul>
              {a.claims.map((c, i) => (
                <li key={i}>
                  {c.text} <Refs refs={c.sources} sources={a.sources} />
                </li>
              ))}
            </ul>
          )}
          <Basis r={a} />
          <SourceList sources={a.sources} />
        </article>
      )}
    </div>
  );
}

function SummaryPanel({ workspaceId }: { workspaceId: string }) {
  const r = useRun<AiSummaryResponse>();
  const s = r.data;
  return (
    <div>
      <button onClick={() => void r.run(() => client.aiSummary(workspaceId))} disabled={r.busy}>
        {r.busy ? 'Summarizing…' : s ? 'Refresh summary' : 'Summarize workspace'}
      </button>
      {r.error !== null && <ErrorState error={r.error} />}
      {s && (
        <article className="ai-answer">
          <p>
            <strong>Scope:</strong> {s.scope.activeSheets} active sheets in {s.scope.workspaceName} (
            {Object.entries(s.scope.byType)
              .map(([k, v]) => `${v} ${k.toLowerCase().replace('_', ' ')}`)
              .join(', ')}
            ), generated {new Date(s.scope.generatedAt).toLocaleString()}.
          </p>
          <h2>Topics</h2>
          {s.topics.length ? (
            <ul>
              {s.topics.map((t, i) => (
                <li key={i}>
                  {t.text} <Refs refs={t.sources} sources={s.sources} />
                </li>
              ))}
            </ul>
          ) : (
            <Status kind="empty">No topics with valid sources.</Status>
          )}
          <h2>Open tasks</h2>
          {s.openTasks.length ? (
            <ul>
              {s.openTasks.map((t, i) => (
                <li key={i}>
                  {t.title} ({t.status}
                  {t.dueDate ? `, due ${t.dueDate}` : ''}
                  {t.assignees.length ? `, ${t.assignees.join(', ')}` : ', unassigned'}) <Refs refs={t.sources} sources={s.sources} />
                </li>
              ))}
            </ul>
          ) : (
            <Status kind="empty">No open tasks.</Status>
          )}
          <h2>Recent changes</h2>
          <ul>
            {s.changes.map((c, i) => (
              <li key={i}>
                <time dateTime={c.date}>{c.date}</time>: {c.text} <Refs refs={c.sources} sources={s.sources} />
              </li>
            ))}
          </ul>
          <Basis r={s} />
          <SourceList sources={s.sources} />
        </article>
      )}
    </div>
  );
}

function DecisionsPanel({ workspaceId }: { workspaceId: string }) {
  const r = useRun<AiDecisionsResponse>();
  const d = r.data;
  return (
    <div>
      <button onClick={() => void r.run(() => client.aiDecisions(workspaceId))} disabled={r.busy}>
        {r.busy ? 'Looking…' : 'Find unresolved decisions'}
      </button>
      {r.error !== null && <ErrorState error={r.error} />}
      {d && (
        <article className="ai-answer">
          {d.decisions.length ? (
            <ul>
              {d.decisions.map((x, i) => (
                <li key={i}>
                  <strong>{x.question}</strong> <Refs refs={x.sources} sources={d.sources} />
                  {x.options.length > 0 && <div className="meta">Options: {x.options.join(' / ')}</div>}
                  <div className="meta">{x.reason}</div>
                </li>
              ))}
            </ul>
          ) : (
            <Status kind="empty">No candidate unresolved decisions found.</Status>
          )}
          <Basis r={d} />
          <SourceList sources={d.sources} />
        </article>
      )}
    </div>
  );
}

function TasksPanel({ workspaceId }: { workspaceId: string }) {
  const { workspace, sheets } = useWorkspace();
  const canCreate = can(workspace.role, 'sheet.update');
  const [focus, setFocus] = useState('');
  const r = useRun<AiTaskProposalsResponse>();
  const [confirming, setConfirming] = useState<AiTaskProposalDto | null>(null);
  const [done, setDone] = useState<Record<string, string>>({});
  const p = r.data;
  return (
    <div>
      <form
        className="ai-ask"
        onSubmit={(e) => {
          e.preventDefault();
          void r.run(() => client.aiProposeTasks(workspaceId, focus.trim() || undefined));
        }}
      >
        <label htmlFor="ai-focus">Focus (optional)</label>
        <input id="ai-focus" value={focus} maxLength={1000} onChange={(e) => setFocus(e.target.value)} placeholder="pricing survey" />
        <button type="submit" disabled={r.busy}>
          {r.busy ? 'Looking…' : 'Suggest tasks'}
        </button>
      </form>
      {r.error !== null && <ErrorState error={r.error} />}
      {p && (
        <article className="ai-answer">
          {p.proposals.length ? (
            <ul className="ai-proposals">
              {p.proposals.map((t) => (
                <li key={t.id}>
                  <strong>{t.title}</strong> <Refs refs={t.sources} sources={p.sources} />
                  <div className="meta">
                    Suggested owner: {t.ownerSuggestion?.name ?? 'none'} · Due: {t.dueDate ?? 'not stated'} · Confidence{' '}
                    {Math.round(t.confidence * 100)}%
                  </div>
                  {done[t.id] ? (
                    <Status kind="info">{done[t.id]}</Status>
                  ) : canCreate ? (
                    <button onClick={() => setConfirming(t)}>Create task…</button>
                  ) : (
                    <span className="meta">Only editors can turn suggestions into tasks.</span>
                  )}{' '}
                  {!done[t.id] && (
                    <button
                      onClick={() =>
                        void client.aiDismissProposal(workspaceId, t.id).then(
                          () => setDone((d) => ({ ...d, [t.id]: 'Dismissed.' })),
                          () => {},
                        )
                      }
                    >
                      Dismiss
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <Status kind="empty">No task suggestions with valid sources.</Status>
          )}
          <Basis r={p} />
          <SourceList sources={p.sources} />
        </article>
      )}
      {confirming && (
        <ConfirmTask
          workspaceId={workspaceId}
          proposal={confirming}
          boards={sheets.filter((s) => s.type === 'TASK_BOARD')}
          onClose={(msg) => {
            if (msg) setDone((d) => ({ ...d, [confirming.id]: msg }));
            setConfirming(null);
          }}
        />
      )}
    </div>
  );
}

/** The explicit confirmation step: choose board and column, and opt in to assigning. */
function ConfirmTask(props: {
  workspaceId: string;
  proposal: AiTaskProposalDto;
  boards: Array<{ id: string; title: string }>;
  onClose: (message: string | null) => void;
}) {
  const { workspaceId, proposal, boards, onClose } = props;
  const [boardId, setBoardId] = useState(boards[0]?.id ?? '');
  const [columns, setColumns] = useState<Array<{ id: string; name: string }> | null>(null);
  const [columnId, setColumnId] = useState('');
  const [title, setTitle] = useState(proposal.title);
  const [assign, setAssign] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [loadedFor, setLoadedFor] = useState('');

  if (boardId && loadedFor !== boardId) {
    setLoadedFor(boardId);
    setColumns(null);
    void client.content(workspaceId, boardId).then(
      (c) => {
        const cols = (c.content as unknown as TaskBoardContent).columns;
        setColumns(cols);
        setColumnId(cols[0]?.id ?? '');
      },
      (e) => setError(e),
    );
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const res = await client.aiAcceptProposal(workspaceId, proposal.id, {
        sheetId: boardId,
        columnId,
        title,
        assigneeIds: assign && proposal.ownerSuggestion ? [proposal.ownerSuggestion.userId] : [],
      });
      onClose(res.created ? 'Task created.' : 'This task already exists.');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog titleId="confirm-task-title" onClose={() => onClose(null)}>
      <h2 id="confirm-task-title">Create a task from this suggestion?</h2>
      <p className="meta">Nothing is created until you confirm. You can edit the title first.</p>
      {!boards.length ? (
        <Status kind="empty">There is no task board in this workspace yet.</Status>
      ) : (
        <>
          <label>
            Title <input value={title} maxLength={500} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label>
            Board{' '}
            <select value={boardId} onChange={(e) => setBoardId(e.target.value)}>
              {boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>
          </label>
          <label>
            Column{' '}
            <select value={columnId} onChange={(e) => setColumnId(e.target.value)} disabled={!columns}>
              {(columns ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {proposal.ownerSuggestion && (
            <label>
              <input type="checkbox" checked={assign} onChange={(e) => setAssign(e.target.checked)} /> Assign to{' '}
              {proposal.ownerSuggestion.name}
            </label>
          )}
          <p className="meta">Due date: {proposal.dueDate ?? 'none (not stated in the sources)'}</p>
        </>
      )}
      {error !== null && <ErrorState error={error} />}
      <div className="dialog-actions">
        <button onClick={() => onClose(null)}>Cancel</button>
        <button onClick={() => void confirm()} disabled={busy || !boardId || !columnId || !title.trim()}>
          {busy ? 'Creating…' : 'Create task'}
        </button>
      </div>
    </Dialog>
  );
}
