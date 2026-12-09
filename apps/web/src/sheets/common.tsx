import { useEffect, useRef, type ReactNode } from 'react';
import type { MemberDto, SheetDto, SheetType } from '@collab/shared';
import type { CollabBinding } from '../collab/CollabText.tsx';

export const TYPE_LABEL: Record<SheetType, string> = {
  RICH_TEXT: 'Rich text',
  TABLE: 'Table',
  TASK_BOARD: 'Task board',
  DIAGRAM: 'Diagram',
  NOTE: 'Note',
};

/** New stable item ID. IDs are never reused inside a sheet. */
export const newId = (): string => crypto.randomUUID();

/** What every editor and viewer may need besides its own content. */
export interface SheetContext {
  workspaceId: string;
  sheetId: string;
  sheets: SheetDto[];
  members: MemberDto[];
}

export interface EditorProps<C> {
  content: C;
  onChange: (next: C) => void;
  ctx: SheetContext;
  /** Present when the sheet is edited in real time: text boxes bind to the shared text directly. */
  collab?: CollabBinding;
}

/** Swap item i with item j (bounds-checked) and return a new array. */
export function swap<T>(list: readonly T[], i: number, j: number): T[] {
  if (j < 0 || j >= list.length) return [...list];
  const next = [...list];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

/** Accessible in-page confirmation dialog (no window.confirm). */
export function ConfirmDialog(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div className="dialog-backdrop">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        className="dialog"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            props.onCancel();
          }
        }}
      >
        <h3 id="confirm-title">{props.title}</h3>
        <div>{props.children}</div>
        <div className="dialog-actions">
          <button ref={cancelRef} onClick={props.onCancel}>
            Cancel
          </button>
          <button className="primary" disabled={props.busy} onClick={props.onConfirm}>
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
