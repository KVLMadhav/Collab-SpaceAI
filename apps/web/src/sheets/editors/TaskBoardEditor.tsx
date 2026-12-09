import { useState } from 'react';
import { TASK_STATUS_CATEGORIES, type Task, type TaskBoardContent, type TaskStatusCategory } from '@collab/shared';
import { ConfirmDialog, newId, type EditorProps } from '../common.tsx';
import { memberName } from '../ContentView.tsx';

const CATEGORY_LABEL: Record<TaskStatusCategory, string> = { todo: 'To do', in_progress: 'In progress', done: 'Done' };

export function TaskBoardEditor({ content, onChange, ctx }: EditorProps<TaskBoardContent>) {
  const [labelName, setLabelName] = useState('');
  const [labelColor, setLabelColor] = useState('#3366cc');
  const [deleting, setDeleting] = useState<Task | null>(null);
  const setTask = (t: Task) => onChange({ ...content, tasks: content.tasks.map((x) => (x.id === t.id ? t : x)) });

  /** Move a task up/down among tasks of its own column, by swapping array positions. */
  function reorder(task: Task, dir: -1 | 1) {
    const same = content.tasks.map((t, i) => [t, i] as const).filter(([t]) => t.columnId === task.columnId);
    const k = same.findIndex(([t]) => t.id === task.id);
    const other = same[k + dir];
    if (!other) return;
    const tasks = [...content.tasks];
    const a = same[k]![1];
    const b = other[1];
    [tasks[a], tasks[b]] = [tasks[b]!, tasks[a]!];
    onChange({ ...content, tasks });
  }

  /** Move to another column (keyboard alternative to dragging); the task goes to the end of it. */
  function moveTo(task: Task, columnId: string) {
    if (columnId === task.columnId || !content.columns.some((c) => c.id === columnId)) return;
    onChange({ ...content, tasks: [...content.tasks.filter((t) => t.id !== task.id), { ...task, columnId }] });
  }
  function shift(task: Task, dir: -1 | 1) {
    const ci = content.columns.findIndex((c) => c.id === task.columnId);
    const target = content.columns[ci + dir];
    if (target) moveTo(task, target.id);
  }

  return (
    <div className="editor board-editor">
      <div className="board">
        {content.columns.map((col, ci) => {
          const tasks = content.tasks.filter((t) => t.columnId === col.id);
          return (
            <section key={col.id} className="board-column" aria-label={`Column ${col.name}`} data-item-id={col.id}>
              <input
                aria-label={`Column ${ci + 1} name`}
                value={col.name}
                onChange={(e) =>
                  onChange({ ...content, columns: content.columns.map((c) => (c.id === col.id ? { ...c, name: e.target.value } : c)) })
                }
              />
              <select
                aria-label={`Column ${ci + 1} status`}
                value={col.category}
                onChange={(e) =>
                  onChange({
                    ...content,
                    columns: content.columns.map((c) => (c.id === col.id ? { ...c, category: e.target.value as TaskStatusCategory } : c)),
                  })
                }
              >
                {TASK_STATUS_CATEGORIES.map((s) => (
                  <option key={s} value={s}>
                    {CATEGORY_LABEL[s]}
                  </option>
                ))}
              </select>
              <button
                aria-label={`Delete column ${col.name}`}
                disabled={tasks.length > 0}
                title={tasks.length ? 'Move or delete its tasks first' : undefined}
                onClick={() => onChange({ ...content, columns: content.columns.filter((c) => c.id !== col.id) })}
              >
                ✕
              </button>
              {tasks.map((t, ti) => (
                <article key={t.id} className="task" data-item-id={t.id} aria-label={`Task ${t.title || 'untitled'}`}>
                  <input aria-label={`Task title ${t.title}`} value={t.title} onChange={(e) => setTask({ ...t, title: e.target.value })} />
                  <label>
                    Status
                    <select aria-label={`Status of ${t.title}`} value={t.columnId} onChange={(e) => moveTo(t, e.target.value)}>
                      {content.columns.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name.trim().toLowerCase() === CATEGORY_LABEL[c.category].toLowerCase()
                            ? c.name
                            : `${c.name} (${CATEGORY_LABEL[c.category]})`}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Due
                    <input
                      type="date"
                      aria-label={`Due date of ${t.title}`}
                      value={t.dueDate ?? ''}
                      onChange={(e) => setTask({ ...t, dueDate: e.target.value || null })}
                    />
                  </label>
                  <fieldset>
                    <legend>Assignees</legend>
                    {ctx.members.map((m) => (
                      <label key={m.userId} className="inline">
                        <input
                          type="checkbox"
                          checked={t.assigneeIds.includes(m.userId)}
                          onChange={(e) =>
                            setTask({
                              ...t,
                              assigneeIds: e.target.checked
                                ? [...t.assigneeIds, m.userId].slice(0, 10)
                                : t.assigneeIds.filter((a) => a !== m.userId),
                            })
                          }
                        />
                        {m.displayName}
                      </label>
                    ))}
                    {t.assigneeIds
                      .filter((a) => !ctx.members.some((m) => m.userId === a))
                      .map((a) => (
                        <span key={a} className="meta">
                          {memberName(ctx, a)}
                        </span>
                      ))}
                  </fieldset>
                  {content.labels.length > 0 && (
                    <fieldset>
                      <legend>Labels</legend>
                      {content.labels.map((l) => (
                        <label key={l.id} className="inline">
                          <input
                            type="checkbox"
                            checked={t.labelIds.includes(l.id)}
                            onChange={(e) =>
                              setTask({ ...t, labelIds: e.target.checked ? [...t.labelIds, l.id] : t.labelIds.filter((x) => x !== l.id) })
                            }
                          />
                          <span className="label" style={{ borderColor: l.color }}>
                            {l.name}
                          </span>
                        </label>
                      ))}
                    </fieldset>
                  )}
                  <textarea
                    aria-label={`Task description ${t.title}`}
                    placeholder="Description"
                    value={t.description}
                    onChange={(e) => setTask({ ...t, description: e.target.value })}
                  />
                  <div className="block-tools">
                    <button aria-label={`Move ${t.title} up`} disabled={ti === 0} onClick={() => reorder(t, -1)}>
                      ↑
                    </button>
                    <button aria-label={`Move ${t.title} down`} disabled={ti === tasks.length - 1} onClick={() => reorder(t, 1)}>
                      ↓
                    </button>
                    <button aria-label={`Move ${t.title} to previous column`} disabled={ci === 0} onClick={() => shift(t, -1)}>
                      ←
                    </button>
                    <button
                      aria-label={`Move ${t.title} to next column`}
                      disabled={ci === content.columns.length - 1}
                      onClick={() => shift(t, 1)}
                    >
                      →
                    </button>
                    {ctx.onComment && (
                      <button aria-label={`Comment on ${t.title}`} onClick={() => ctx.onComment!(t.id)}>
                        Comment
                      </button>
                    )}
                    <button aria-label={`Delete task ${t.title}`} onClick={() => setDeleting(t)}>
                      ✕
                    </button>
                  </div>
                </article>
              ))}
              <button
                onClick={() =>
                  onChange({
                    ...content,
                    tasks: [
                      ...content.tasks,
                      { id: newId(), columnId: col.id, title: 'New task', description: '', assigneeIds: [], dueDate: null, labelIds: [] },
                    ],
                  })
                }
              >
                Add task to {col.name}
              </button>
            </section>
          );
        })}
      </div>
      <div className="toolbar">
        <button
          onClick={() =>
            onChange({
              ...content,
              columns: [
                ...content.columns,
                { id: newId(), name: content.columns.length ? `Column ${content.columns.length + 1}` : 'To do', category: 'todo' },
              ],
            })
          }
        >
          Add column
        </button>
        <label className="inline">
          New label
          <input value={labelName} onChange={(e) => setLabelName(e.target.value)} />
        </label>
        <input aria-label="New label colour" type="color" value={labelColor} onChange={(e) => setLabelColor(e.target.value)} />
        <button
          disabled={!labelName.trim()}
          onClick={() => {
            onChange({ ...content, labels: [...content.labels, { id: newId(), name: labelName.trim().slice(0, 50), color: labelColor }] });
            setLabelName('');
          }}
        >
          Add label
        </button>
      </div>
      {deleting && (
        <ConfirmDialog
          title={`Delete task “${deleting.title}”?`}
          confirmLabel="Delete task"
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            onChange({ ...content, tasks: content.tasks.filter((x) => x.id !== deleting.id) });
            setDeleting(null);
          }}
        >
          <p>Comments on it stay, but are marked as detached. You can bring the task back by restoring an earlier version from History.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
