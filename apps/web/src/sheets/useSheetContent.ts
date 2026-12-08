import { useCallback, useEffect, useRef, useState } from 'react';
import { MAX_CONTENT_BYTES, SHEET_CONTENT_REGISTRY, contentByteSize, type SaveSheetContentResponse, type SheetContentDto, type SheetType } from '@collab/shared';
import { ApiError, client } from '../api.ts';

export type SaveStatus = 'loading' | 'saved' | 'dirty' | 'saving' | 'conflict' | 'invalid' | 'error';

export const AUTOSAVE_DELAY_MS = 1200;

/** Client-side check with the same shared schema the server uses, so obvious mistakes never leave the browser. */
export function validateDraft(type: SheetType, draft: unknown): string | null {
  const bytes = contentByteSize(draft);
  if (bytes > MAX_CONTENT_BYTES) return `This sheet is too large (${bytes} bytes; the limit is ${MAX_CONTENT_BYTES}).`;
  const r = SHEET_CONTENT_REGISTRY[type].schema.safeParse(draft);
  if (r.success) return null;
  const i = r.error.issues[0]!;
  return `Not saved: ${i.message}${i.path.length ? ` (at ${i.path.join('.')})` : ''}.`;
}

/**
 * Optimistic editing with an explicit version check.
 *
 * Edits apply locally at once and are saved after AUTOSAVE_DELAY_MS of quiet (or immediately with
 * saveNow / Ctrl+S). Every save sends the version it was based on; if someone saved in between,
 * the server answers 409 STALE_VERSION and the person chooses: load theirs or overwrite with mine.
 * This is NOT real-time collaboration: two people editing at once get a conflict, not a merge (Day 3).
 */
export function useSheetContent(workspaceId: string, sheetId: string, type: SheetType | null) {
  const [server, setServer] = useState<SheetContentDto | null>(null);
  const [draft, setDraft] = useState<unknown>(null);
  const [status, setStatus] = useState<SaveStatus>('loading');
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [conflictVersion, setConflictVersion] = useState<number | null>(null);

  const version = useRef(0);
  const draftRef = useRef<unknown>(null);
  const editSeq = useRef(0);
  const saving = useRef(false);
  const again = useRef<null | { checkpoint?: boolean; label?: string }>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusRef = useRef<SaveStatus>('loading');
  const setStat = (s: SaveStatus) => {
    statusRef.current = s;
    setStatus(s);
  };

  const apply = useCallback((c: SheetContentDto) => {
    version.current = c.version;
    draftRef.current = c.content;
    editSeq.current += 1;
    setServer(c);
    setDraft(c.content);
    setConflictVersion(null);
    setMessage(null);
    setStat('saved');
  }, []);

  const load = useCallback(async () => {
    setStat('loading');
    setError(null);
    try {
      apply(await client.content(workspaceId, sheetId));
    } catch (e) {
      setError(e);
      setStat('error');
    }
  }, [workspaceId, sheetId, apply]);

  useEffect(() => {
    void load();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  const saveNow = useCallback(
    async (opts: { checkpoint?: boolean; label?: string } = {}): Promise<SaveSheetContentResponse | null> => {
      if (!type) return null;
      if (timer.current) clearTimeout(timer.current);
      if (statusRef.current === 'conflict') return null;
      if (saving.current) {
        again.current = { ...again.current, ...opts };
        return null;
      }
      const invalid = validateDraft(type, draftRef.current);
      if (invalid) {
        setMessage(invalid);
        setStat('invalid');
        return null;
      }
      saving.current = true;
      const sentSeq = editSeq.current;
      setStat('saving');
      try {
        const res = await client.saveContent(workspaceId, sheetId, { baseVersion: version.current, content: draftRef.current, ...opts });
        version.current = res.version;
        setServer(res);
        setError(null);
        setMessage(null);
        setStat(editSeq.current === sentSeq ? 'saved' : 'dirty');
        return res;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && e.code === 'STALE_VERSION') {
          setConflictVersion((e.details as { currentVersion?: number } | undefined)?.currentVersion ?? null);
          setStat('conflict');
        } else {
          setError(e);
          setStat('error');
        }
        return null;
      } finally {
        saving.current = false;
        const queued = again.current;
        again.current = null;
        if (queued || statusRef.current === 'dirty') void saveNowRef.current(queued ?? {});
      }
    },
    [workspaceId, sheetId, type],
  );
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  const edit = useCallback(
    (next: unknown) => {
      draftRef.current = next;
      editSeq.current += 1;
      setDraft(next);
      if (statusRef.current === 'conflict') return; // keep the person's draft, but wait for their decision
      if (!type) return;
      const invalid = validateDraft(type, next);
      if (invalid) {
        setMessage(invalid);
        setStat('invalid');
        if (timer.current) clearTimeout(timer.current);
        return;
      }
      setMessage(null);
      if (!saving.current) setStat('dirty');
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void saveNowRef.current(), AUTOSAVE_DELAY_MS);
    },
    [type],
  );

  /** Conflict choice 1: drop my draft and load the newer version. */
  const discardMine = load;

  /** Conflict choice 2: re-base my draft on the newest version and save it (the other person's edit stays in history only if it was sealed). */
  const overwriteWithMine = useCallback(async () => {
    try {
      const latest = await client.content(workspaceId, sheetId);
      version.current = latest.version;
      setConflictVersion(null);
      setStat('dirty');
      await saveNowRef.current();
    } catch (e) {
      setError(e);
      setStat('error');
    }
  }, [workspaceId, sheetId]);

  const restore = useCallback(
    async (revisionId: string) => {
      const res = await client.restoreRevision(workspaceId, sheetId, revisionId, version.current);
      apply(res);
      return res;
    },
    [workspaceId, sheetId, apply],
  );

  // Warn before leaving with unsaved edits.
  useEffect(() => {
    const dirty = status === 'dirty' || status === 'saving' || status === 'conflict' || status === 'invalid';
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [status]);

  return { server, draft, status, error, message, conflictVersion, edit, saveNow, discardMine, overwriteWithMine, restore, reload: load };
}
