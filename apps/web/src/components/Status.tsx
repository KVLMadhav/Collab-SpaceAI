import type { ReactNode } from 'react';
import { ApiError } from '../api.ts';

type Kind = 'loading' | 'empty' | 'error' | 'info';

export function Status({ kind, children }: { kind: Kind; children: ReactNode }) {
  return (
    <div className={`status status-${kind}`} role={kind === 'error' ? 'alert' : 'status'} aria-live="polite">
      {children}
    </div>
  );
}

/** Turns an API error into the right user-facing state. */
export function ErrorState({ error }: { error: unknown }) {
  if (error instanceof ApiError) {
    if (error.status === 401) return <Status kind="error">Your session has ended. Please sign in again.</Status>;
    if (error.status === 403) return <Status kind="error">You do not have permission to do that.</Status>;
    if (error.status === 404) return <Status kind="error">Not found, or you do not have access.</Status>;
    if (error.status === 400 || error.status === 409 || error.status === 429)
      return <Status kind="error">{error.message}</Status>;
    // AI assistant failures (disabled, timeout, provider trouble, bad model output) carry safe messages.
    if (error.code.startsWith('AI_')) return <Status kind="error">{error.message}</Status>;
    if (error.status === 0) return <Status kind="error">Cannot reach the server. Check that the API is running.</Status>;
    return <Status kind="error">Something went wrong on the server. Please try again.</Status>;
  }
  return <Status kind="error">Something went wrong. Please try again.</Status>;
}
