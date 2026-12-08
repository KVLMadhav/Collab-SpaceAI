import type {
  ErrorBody,
  MemberDto,
  PresenceEntryDto,
  RevisionComparisonDto,
  RevisionDetailDto,
  RevisionDto,
  SaveSheetContentResponse,
  SheetContentDto,
  SheetDto,
  SheetLinksDto,
  SheetType,
  UserDto,
  WorkspaceDto,
} from '@collab/shared';

/** Error with the server's stable code so screens can show the right state. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

let refreshing: Promise<boolean> | null = null;
/** One shared silent session refresh (also used by the real-time connection). */
export async function tryRefresh(): Promise<boolean> {
  refreshing ??= fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'same-origin' })
    .then((r) => r.ok)
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

/**
 * Calls the real backend. Cookies carry the session; JavaScript never sees a token.
 * On a 401 it tries one silent refresh, then gives up with UNAUTHENTICATED.
 */
export async function api<T>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : null,
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the server');
  }
  if (res.status === 401 && retry && !path.startsWith('/auth/')) {
    if (await tryRefresh()) return api<T>(method, path, body, false);
  }
  if (res.status === 204) return undefined as T;
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = (data as ErrorBody | null)?.error;
    throw new ApiError(res.status, err?.code ?? 'HTTP_ERROR', err?.message ?? `Request failed (${res.status})`, err?.details);
  }
  return data as T;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export const client = {
  me: () => api<{ user: UserDto }>('GET', '/auth/me'),
  login: (email: string, password: string) => api<{ user: UserDto }>('POST', '/auth/login', { email, password }),
  signup: (email: string, password: string, displayName: string) =>
    api<{ user: UserDto }>('POST', '/auth/signup', { email, password, displayName }),
  logout: () => api<void>('POST', '/auth/logout'),
  workspaces: () => api<Page<WorkspaceDto>>('GET', '/workspaces?limit=100'),
  createWorkspace: (name: string) => api<WorkspaceDto>('POST', '/workspaces', { name }),
  workspace: (id: string) => api<WorkspaceDto>('GET', `/workspaces/${id}`),
  members: (id: string) => api<{ items: MemberDto[] }>('GET', `/workspaces/${id}/members`),
  sheets: (id: string, status: 'ACTIVE' | 'ARCHIVED') =>
    api<Page<SheetDto>>('GET', `/workspaces/${id}/sheets?limit=100&status=${status}`),
  createSheet: (id: string, type: SheetType, title: string) =>
    api<SheetDto>('POST', `/workspaces/${id}/sheets`, { type, title }),
  renameSheet: (id: string, sheetId: string, title: string) =>
    api<SheetDto>('PATCH', `/workspaces/${id}/sheets/${sheetId}`, { title }),
  moveSheet: (id: string, sheetId: string, index: number) =>
    api<SheetDto>('POST', `/workspaces/${id}/sheets/${sheetId}/move`, { index }),
  archiveSheet: (id: string, sheetId: string) => api<SheetDto>('POST', `/workspaces/${id}/sheets/${sheetId}/archive`),
  restoreSheet: (id: string, sheetId: string) => api<SheetDto>('POST', `/workspaces/${id}/sheets/${sheetId}/restore`),
  sheet: (id: string, sheetId: string) => api<SheetDto>('GET', `/workspaces/${id}/sheets/${sheetId}`),
  duplicateSheet: (id: string, sheetId: string) => api<SheetDto>('POST', `/workspaces/${id}/sheets/${sheetId}/duplicate`, {}),
  deleteSheet: (id: string, sheetId: string) => api<void>('DELETE', `/workspaces/${id}/sheets/${sheetId}`),
  content: (id: string, sheetId: string) => api<SheetContentDto>('GET', `/workspaces/${id}/sheets/${sheetId}/content`),
  saveContent: (id: string, sheetId: string, body: { baseVersion: number; content: unknown; checkpoint?: boolean; label?: string }) =>
    api<SaveSheetContentResponse>('PUT', `/workspaces/${id}/sheets/${sheetId}/content`, body),
  revisions: (id: string, sheetId: string) => api<Page<RevisionDto>>('GET', `/workspaces/${id}/sheets/${sheetId}/revisions?limit=50`),
  revision: (id: string, sheetId: string, revisionId: string) =>
    api<RevisionDetailDto>('GET', `/workspaces/${id}/sheets/${sheetId}/revisions/${revisionId}`),
  compareRevision: (id: string, sheetId: string, revisionId: string) =>
    api<RevisionComparisonDto>('GET', `/workspaces/${id}/sheets/${sheetId}/revisions/${revisionId}/compare?to=current`),
  restoreRevision: (id: string, sheetId: string, revisionId: string, baseVersion: number) =>
    api<SaveSheetContentResponse>('POST', `/workspaces/${id}/sheets/${sheetId}/revisions/${revisionId}/restore`, { baseVersion }),
  /** Named version built by the server from the shared real-time document. */
  checkpoint: (id: string, sheetId: string, label?: string) =>
    api<SaveSheetContentResponse>('POST', `/workspaces/${id}/sheets/${sheetId}/checkpoint`, label ? { label } : {}),
  presence: (id: string) => api<{ items: PresenceEntryDto[] }>('GET', `/workspaces/${id}/presence`),
  links: (id: string, sheetId: string) => api<SheetLinksDto>('GET', `/workspaces/${id}/sheets/${sheetId}/links`),
};
