import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as Y from 'yjs';
import {
  applyTextChange,
  blockSources,
  contentProblems,
  materialize,
  reconcile,
  sharedText,
  type AwarenessState,
  type PeerUser,
  type SheetContent,
  type SheetType,
  type TextPath,
} from '@collab/shared';
import { CollabProvider, type ProviderState } from './provider.ts';

export interface Peer {
  clientId: number;
  user: PeerUser;
  cursor: { field: string; anchor: number; head: number } | null;
  focus: { itemId: string; field?: string } | null;
}

/** Turns a text path into the awareness field name and back. */
export const fieldName = (p: TextPath) => (p.collection === null ? p.field : `${p.collection}/${p.itemId}/${p.field}`);
function parseField(f: string): TextPath {
  const parts = f.split('/');
  return parts.length === 3 ? { collection: parts[0]!, itemId: parts[1]!, field: parts[2]! } : { collection: null, field: f };
}

/** Factory, replaceable in tests. */
export type ProviderFactory = (workspaceId: string, sheetId: string) => CollabProvider;
let factory: ProviderFactory = (w, s) => new CollabProvider(w, s);
export function setProviderFactory(f: ProviderFactory | null) {
  factory = f ?? ((w, s) => new CollabProvider(w, s));
}

/**
 * Real-time sheet content.
 *
 * - `content` is materialized from the shared Yjs document on every change (local or remote).
 * - `edit(next)` applies what the editor changed (rendered content -> next) to the document as one
 *   CRDT transaction; untouched parts are not written, so a remote change is never reverted.
 * - `setText(path, before, after)` edits one shared text directly (typing), shifting past remote edits.
 * - Cursors and focus are awareness data: in memory and relayed, never saved.
 */
export function useCollabSheet(workspaceId: string, sheetId: string, type: SheetType | null) {
  // Created in an effect (not useMemo) so every provider that is created is also destroyed,
  // including the extra mount/unmount cycle of React StrictMode in development.
  const [provider, setProvider] = useState<CollabProvider | null>(null);
  useEffect(() => {
    if (!type) return;
    const p = factory(workspaceId, sheetId);
    setProvider(p);
    return () => {
      p.destroy();
      setProvider((cur) => (cur === p ? null : cur));
    };
  }, [workspaceId, sheetId, type]);

  const subscribeState = useCallback((f: () => void) => (provider ? provider.onState(f) : () => {}), [provider]);
  const state: ProviderState | null = useSyncExternalStore(subscribeState, () => provider?.state ?? null);

  const read = useCallback(() => {
    if (!provider || !type) return null;
    return { content: materialize(provider.doc, type), sources: type === 'RICH_TEXT' ? blockSources(provider.doc) : {} };
  }, [provider, type]);
  const [view, setView] = useState(read);
  useEffect(() => {
    setView(read());
    if (!provider) return;
    return provider.onDoc(() => setView(read()));
  }, [provider, read]);

  // The content the editor last rendered: the base of the next local edit.
  const rendered = useRef<SheetContent | null>(null);
  useLayoutEffect(() => {
    rendered.current = view?.content ?? null;
  });

  const edit = useCallback(
    (next: unknown) => {
      if (!provider || !type || !rendered.current || !provider.state.canEdit) return;
      const base = rendered.current;
      provider.doc.transact(() => reconcile(provider.doc, type, next as SheetContent, base));
    },
    [provider, type],
  );

  const setText = useCallback(
    (path: TextPath, before: string, after: string) => {
      if (!provider || !provider.state.canEdit) return;
      const t = sharedText(provider.doc, path);
      if (!t) return;
      provider.doc.transact(() => applyTextChange(t, before, after));
    },
    [provider],
  );

  // ---------------------------------------------------------------- awareness
  const subscribeAwareness = useCallback((f: () => void) => (provider ? provider.onAwareness(f) : () => {}), [provider]);
  const awarenessVersion = useSyncExternalStore(subscribeAwareness, () => provider?.awarenessVersion ?? 0);
  const peers: Peer[] = useMemo(() => {
    void awarenessVersion;
    if (!provider) return [];
    const out: Peer[] = [];
    for (const [clientId, raw] of provider.awareness.getStates()) {
      if (clientId === provider.doc.clientID) continue;
      const s = raw as AwarenessState;
      if (!s.user) continue;
      let cursor: Peer['cursor'] = null;
      if (s.cursor) {
        const t = sharedText(provider.doc, parseField(s.cursor.field));
        if (t) {
          const abs = (rel: unknown) => {
            try {
              const pos = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(rel), provider.doc);
              return pos && pos.type === t ? pos.index : null;
            } catch {
              return null;
            }
          };
          const anchor = abs(s.cursor.anchor);
          const head = abs(s.cursor.head);
          if (anchor !== null && head !== null) cursor = { field: s.cursor.field, anchor, head };
        }
      }
      out.push({ clientId, user: s.user, cursor, focus: s.focus ?? null });
    }
    return out.sort((a, b) => a.user.name.localeCompare(b.user.name) || a.clientId - b.clientId);
    // `view` changes after every document edit: cursor positions are re-resolved against the new text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, awarenessVersion, view]);

  const setCursor = useCallback(
    (path: TextPath | null, anchor = 0, head = anchor) => {
      if (!provider) return;
      if (!path) return provider.setLocal({ cursor: null });
      const t = sharedText(provider.doc, path);
      if (!t) return;
      const rel = (i: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, Math.min(i, t.length)));
      provider.setLocal({ cursor: { field: fieldName(path), anchor: rel(anchor), head: rel(head) } });
    },
    [provider],
  );
  const anchor = useCallback(
    (path: TextPath, index: number): unknown => {
      const t = provider ? sharedText(provider.doc, path) : null;
      return t ? Y.createRelativePositionFromTypeIndex(t, Math.min(index, t.length), -1) : null;
    },
    [provider],
  );
  const resolve = useCallback(
    (path: TextPath, rel: unknown): number | null => {
      const t = provider ? sharedText(provider.doc, path) : null;
      if (!t || !rel) return null;
      const pos = Y.createAbsolutePositionFromRelativePosition(rel as Y.RelativePosition, provider!.doc);
      return pos && pos.type === t ? pos.index : null;
    },
    [provider],
  );
  const current = useCallback((path: TextPath) => (provider ? (sharedText(provider.doc, path)?.toString() ?? null) : null), [provider]);
  const setFocus = useCallback((focus: AwarenessState['focus']) => provider?.setLocal({ focus }), [provider]);

  // Warn before closing the tab with edits the server has not acknowledged.
  useEffect(() => {
    if (!state?.unsaved) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [state?.unsaved]);

  const problems = useMemo(() => (view && type ? contentProblems(type, view.content) : []), [view, type]);

  return {
    provider,
    state,
    content: view?.content ?? null,
    sources: view?.sources ?? {},
    problems,
    edit,
    setText,
    peers,
    setCursor,
    setFocus,
    anchor,
    resolve,
    current,
  };
}
