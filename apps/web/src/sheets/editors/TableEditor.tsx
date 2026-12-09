import {
  COLUMN_TYPES,
  cellFits,
  sortedRows,
  type CellValue,
  type ColumnType,
  type TableColumn,
  type TableContent,
  type TableRow,
} from '@collab/shared';
import { useState, type KeyboardEvent } from 'react';
import { ConfirmDialog, newId, type EditorProps } from '../common.tsx';

/**
 * Alt+Arrow moves focus to the neighbouring cell (plain arrows keep moving the caret inside a cell),
 * Alt+Home / Alt+End jump to the first / last cell of the row. Works on header and body cells.
 */
export function moveCellFocus(e: KeyboardEvent<HTMLTableElement>) {
  if (!e.altKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const cell = (e.target as HTMLElement).closest('td, th');
  const row = cell?.parentElement as HTMLTableRowElement | null;
  const table = e.currentTarget;
  if (!cell || !row) return;
  const rows = [...table.querySelectorAll('tr')];
  const r = rows.indexOf(row);
  const c = [...row.children].indexOf(cell);
  const [nr, nc] =
    e.key === 'ArrowUp'
      ? [r - 1, c]
      : e.key === 'ArrowDown'
        ? [r + 1, c]
        : e.key === 'ArrowLeft'
          ? [r, c - 1]
          : e.key === 'ArrowRight'
            ? [r, c + 1]
            : e.key === 'Home'
              ? [r, 0]
              : [r, row.children.length - 1];
  const target = rows[nr]?.children[nc];
  const control = target?.querySelector<HTMLElement>('input, select, button, textarea');
  if (!control) return;
  e.preventDefault();
  control.focus();
}

/** Changing a column's type clears cells that no longer fit, so the table always stays valid. */
function retype(content: TableContent, col: TableColumn, type: ColumnType): TableContent {
  const next: TableColumn =
    type === 'select' ? { id: col.id, name: col.name, type, options: col.options ?? [] } : { id: col.id, name: col.name, type };
  return {
    ...content,
    columns: content.columns.map((c) => (c.id === col.id ? next : c)),
    rows: content.rows.map((r) => {
      const v = r.cells[col.id];
      if (v === undefined || cellFits(next, v)) return r;
      const cells = { ...r.cells };
      delete cells[col.id];
      return { ...r, cells };
    }),
  };
}

/** Options are edited as a comma-separated list; existing labels keep their option IDs. */
function setOptions(content: TableContent, col: TableColumn, text: string): TableContent {
  const labels = [
    ...new Set(
      text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ].slice(0, 100);
  const options = labels.map((label) => col.options?.find((o) => o.label === label) ?? { id: newId(), label: label.slice(0, 100) });
  const keep = new Set(options.map((o) => o.id));
  const next = { ...col, options };
  return {
    ...content,
    columns: content.columns.map((c) => (c.id === col.id ? next : c)),
    rows: content.rows.map((r) => {
      const v = r.cells[col.id];
      if (typeof v !== 'string' || keep.has(v)) return r;
      const cells = { ...r.cells };
      delete cells[col.id];
      return { ...r, cells };
    }),
  };
}

function CellInput({
  col,
  value,
  onChange,
  label,
}: {
  col: TableColumn;
  value: CellValue | undefined;
  onChange: (v: CellValue) => void;
  label: string;
}) {
  switch (col.type) {
    case 'number':
      return (
        <input
          aria-label={label}
          type="number"
          value={typeof value === 'number' ? value : ''}
          onChange={(e) => onChange(e.target.value === '' || !Number.isFinite(e.target.valueAsNumber) ? null : e.target.valueAsNumber)}
        />
      );
    case 'boolean':
      return <input aria-label={label} type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />;
    case 'date':
      return (
        <input
          aria-label={label}
          type="date"
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value || null)}
        />
      );
    case 'select':
      return (
        <select aria-label={label} value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value || null)}>
          <option value="">—</option>
          {(col.options ?? []).map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      );
    default:
      return (
        <input
          aria-label={label}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
        />
      );
  }
}

export function TableEditor({ content, onChange }: EditorProps<TableContent>) {
  const [confirmColumn, setConfirmColumn] = useState<TableColumn | null>(null);
  const setCell = (row: TableRow, colId: string, v: CellValue) =>
    onChange({ ...content, rows: content.rows.map((r) => (r.id === row.id ? { ...r, cells: { ...r.cells, [colId]: v } } : r)) });
  const removeColumn = (col: TableColumn) =>
    onChange({
      ...content,
      columns: content.columns.filter((c) => c.id !== col.id),
      rows: content.rows.map((r) => {
        const cells = { ...r.cells };
        delete cells[col.id];
        return { ...r, cells };
      }),
      sort: content.sort?.columnId === col.id ? null : content.sort,
    });
  const rows = sortedRows(content);

  return (
    <div className="editor table-editor">
      <p className="meta" id="table-help">
        Typed columns with sorting. There are no formulas: every cell holds a plain value. Alt+Arrow keys move between cells.
      </p>
      <div className="table-scroll">
        <table className="data-table" aria-label="Table data" aria-describedby="table-help" onKeyDown={moveCellFocus}>
          <thead>
            <tr>
              {content.columns.map((col, i) => (
                <th
                  key={col.id}
                  scope="col"
                  data-item-id={col.id}
                  aria-sort={
                    content.sort?.columnId === col.id ? (content.sort.direction === 'asc' ? 'ascending' : 'descending') : undefined
                  }
                >
                  <input
                    aria-label={`Column ${i + 1} name`}
                    value={col.name}
                    onChange={(e) =>
                      onChange({ ...content, columns: content.columns.map((c) => (c.id === col.id ? { ...c, name: e.target.value } : c)) })
                    }
                  />
                  <select
                    aria-label={`Column ${i + 1} type`}
                    value={col.type}
                    onChange={(e) => onChange(retype(content, col, e.target.value as ColumnType))}
                  >
                    {COLUMN_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                  {col.type === 'select' && (
                    <input
                      aria-label={`Column ${i + 1} options`}
                      placeholder="Option A, Option B"
                      defaultValue={(col.options ?? []).map((o) => o.label).join(', ')}
                      onBlur={(e) => onChange(setOptions(content, col, e.target.value))}
                    />
                  )}
                  <button
                    aria-label={`Delete column ${col.name}`}
                    onClick={() =>
                      content.rows.some((r) => r.cells[col.id] !== undefined && r.cells[col.id] !== null)
                        ? setConfirmColumn(col)
                        : removeColumn(col)
                    }
                  >
                    ✕
                  </button>
                </th>
              ))}
              <th scope="col">
                <span className="sr-only">Row actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={row.id} data-item-id={row.id}>
                {content.columns.map((col) => (
                  <td key={col.id}>
                    <CellInput
                      label={`Row ${r + 1} ${col.name}`}
                      col={col}
                      value={row.cells[col.id]}
                      onChange={(v) => setCell(row, col.id, v)}
                    />
                  </td>
                ))}
                <td>
                  <button
                    aria-label={`Delete row ${r + 1}`}
                    onClick={() => onChange({ ...content, rows: content.rows.filter((x) => x.id !== row.id) })}
                  >
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="toolbar">
        <button
          onClick={() =>
            onChange({
              ...content,
              columns: [...content.columns, { id: newId(), name: `Column ${content.columns.length + 1}`, type: 'text' }],
            })
          }
        >
          Add column
        </button>
        <button
          disabled={content.columns.length === 0}
          onClick={() => onChange({ ...content, rows: [...content.rows, { id: newId(), cells: {} }] })}
        >
          Add row
        </button>
        <label className="inline">
          Sort by
          <select
            value={content.sort?.columnId ?? ''}
            onChange={(e) =>
              onChange({
                ...content,
                sort: e.target.value ? { columnId: e.target.value, direction: content.sort?.direction ?? 'asc' } : null,
              })
            }
          >
            <option value="">Not sorted</option>
            {content.columns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        {content.sort && (
          <button
            onClick={() =>
              onChange({ ...content, sort: { ...content.sort!, direction: content.sort!.direction === 'asc' ? 'desc' : 'asc' } })
            }
          >
            {content.sort.direction === 'asc' ? 'Ascending' : 'Descending'}
          </button>
        )}
      </div>
      {confirmColumn && (
        <ConfirmDialog
          title={`Delete column “${confirmColumn.name}”?`}
          confirmLabel="Delete column"
          onCancel={() => setConfirmColumn(null)}
          onConfirm={() => {
            removeColumn(confirmColumn);
            setConfirmColumn(null);
          }}
        >
          <p>Its values in every row are removed. You can get them back by restoring an earlier version from History.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
