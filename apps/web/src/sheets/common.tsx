import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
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
  /** Opens the comments panel with this item preselected as the comment's anchor. */
  onComment?: (itemId: string) => void;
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

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Modal dialog behaviour shared by every dialog: focus moves into the dialog (to `initial`, or the
 * first control), Tab and Shift+Tab stay inside it, Escape closes it, and focus returns to the
 * element that opened it when it closes.
 */
export function useDialogFocus(ref: RefObject<HTMLElement | null>, onEscape: () => void, initial?: RefObject<HTMLElement | null>) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const box = ref.current;
    (initial?.current ?? box?.querySelector<HTMLElement>(FOCUSABLE) ?? box)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (!box) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        escape.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest('[hidden], [aria-hidden="true"]'));
      if (items.length === 0) return e.preventDefault();
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    };
    box?.addEventListener('keydown', onKey);
    return () => {
      box?.removeEventListener('keydown', onKey);
      // Return focus to where the person was, if that element still exists.
      if (opener && opener.isConnected) opener.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** Modal dialog frame: backdrop, role, label, focus trap and focus return. */
export function Dialog(props: {
  titleId: string;
  onClose: () => void;
  children: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>;
  describedBy?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, props.onClose, props.initialFocus);
  return (
    <div className="dialog-backdrop">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={props.titleId}
        aria-describedby={props.describedBy}
        className="dialog"
        tabIndex={-1}
      >
        {props.children}
      </div>
    </div>
  );
}

/** Accessible in-page confirmation dialog (no window.confirm). Cancel has focus first. */
export function ConfirmDialog(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog titleId="confirm-title" describedBy="confirm-body" onClose={props.onCancel} initialFocus={cancelRef}>
      <h2 id="confirm-title">{props.title}</h2>
      <div id="confirm-body">{props.children}</div>
      <div className="dialog-actions">
        <button ref={cancelRef} onClick={props.onCancel}>
          Cancel
        </button>
        <button className="primary" disabled={props.busy} onClick={props.onConfirm}>
          {props.busy ? 'Working…' : props.confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

/** Text input dialog (replaces window.prompt): validates before calling onSubmit. */
export function PromptDialog(props: {
  title: string;
  label: string;
  initial: string;
  submitLabel: string;
  validate: (v: string) => string | null;
  onSubmit: (v: string) => Promise<void> | void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(props.initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog titleId="prompt-title" onClose={props.onCancel} initialFocus={inputRef}>
      <form
        noValidate
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          const problem = props.validate(value);
          if (problem) return setError(problem);
          setBusy(true);
          try {
            await props.onSubmit(value);
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2 id="prompt-title">{props.title}</h2>
        <label>
          {props.label}
          <input
            ref={inputRef}
            value={value}
            aria-invalid={!!error}
            aria-describedby={error ? 'prompt-error' : undefined}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        {error && (
          <p id="prompt-error" className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Saving…' : props.submitLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
