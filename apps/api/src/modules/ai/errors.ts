import { AppError } from '../../lib/errors.ts';

/** Stable error codes for the AI boundary. Messages never contain workspace content or credentials. */
export const aiError = {
  disabled: () => new AppError(503, 'AI_DISABLED', 'The AI assistant is turned off on this server'),
  realCallsDisabled: () => new AppError(503, 'AI_DISABLED', 'Calls to the external AI model are turned off (cost control)'),
  budget: () => new AppError(503, 'AI_BUDGET_EXHAUSTED', 'The daily AI call budget is used up. Try again tomorrow.'),
  rateLimited: (retryAfterSeconds: number) =>
    new AppError(429, 'AI_RATE_LIMITED', 'Too many assistant requests. Wait a moment and try again.', { retryAfterSeconds }),
  timeout: () => new AppError(504, 'AI_TIMEOUT', 'The AI model did not answer in time'),
  cancelled: () => new AppError(499, 'AI_CANCELLED', 'The request was cancelled'),
  busy: () =>
    new AppError(503, 'AI_PROVIDER_BUSY', 'The AI provider is rate limiting requests. Try again shortly.', { retryAfterSeconds: 30 }),
  provider: (why: string) => new AppError(502, 'AI_PROVIDER_ERROR', `The AI provider failed (${why})`),
  badOutput: (why: string) => new AppError(502, 'AI_BAD_OUTPUT', `The AI model returned output that failed validation (${why})`),
};
