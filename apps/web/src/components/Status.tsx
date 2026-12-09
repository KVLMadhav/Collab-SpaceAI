import type { ReactNode } from 'react';
import { ApiError } from '../api.ts';

type Kind = 'loading' | 'empty' | 'error' | 'info' | 'warn';

export function Status({ kind, children }: { kind: Kind; children: ReactNode }) {
  return (
    <div className={`status status-${kind}`} role={kind === 'error' ? 'alert' : 'status'} aria-live="polite">
      {children}
    </div>
  );
}

/** The user-facing message for an error. Pure, so every screen says the same thing for the same failure. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'Your session has ended. Please sign in again.';
    if (error.status === 403) return 'You do not have permission to do that.';
    if (error.status === 404) return 'Not found, or you do not have access.';
    if (error.status === 429)
      return error.retryAfter
        ? `Too many requests. Please wait ${error.retryAfter} seconds and try again.`
        : 'Too many requests. Please wait a moment and try again.';
    if (error.code === 'STALE_VERSION')
      return 'Someone changed this since you opened it. Your input is kept: reload the latest version, then try again.';
    if (error.status === 400 || error.status === 409 || error.status === 413) return error.message;
    // AI assistant failures (disabled, timeout, provider trouble, bad model output) carry safe messages.
    if (error.code.startsWith('AI_')) return error.message;
    if (error.status === 0) return 'Cannot reach the server. Check your connection; your input is kept so you can try again.';
    return 'Something went wrong on the server. Your input is kept; please try again.';
  }
  if (error instanceof Error && error.message) return error.message;
  return 'Something went wrong. Please try again.';
}

/** Turns an API error into the right user-facing state, with an optional retry action. */
export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const retryable = !(error instanceof ApiError) || error.status === 0 || error.status === 429 || error.status >= 500;
  return (
    <Status kind="error">
      {errorMessage(error)}
      {onRetry && retryable && (
        <>
          {' '}
          <button className="link-button" onClick={onRetry}>
            Try again
          </button>
        </>
      )}
    </Status>
  );
}
