/** Error with the server's stable code so screens can show the right state. */
export class ApiError extends Error {
  status;
  code;
  details;
  retryAfter;
  constructor(
    status,
    code,
    message,
    details,
    /** Seconds from the Retry-After header (rate limits). */
    retryAfter,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

let refreshing = null;
/** One shared silent session refresh (also used by the real-time connection). */
export async function tryRefresh() {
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
export async function api(method, path, body, retry = true) {
  let res;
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
    if (await tryRefresh()) return api(method, path, body, false);
  }
  if (res.status === 204) return undefined;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = data?.error;
    const retryAfter = Number(res.headers.get('retry-after'));
    throw new ApiError(
      res.status,
      err?.code ?? 'HTTP_ERROR',
      err?.message ?? `Request failed (${res.status})`,
      err?.details,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    );
  }
  return data;
}

const aiBase = (id) => `/workspaces/${id}/ai`;

export const client = {
  // Day 5: workspace-aware assistant (advisory; task proposals need explicit acceptance)
  aiSearch: (id, q) => api('GET', `${aiBase(id)}/search?q=${encodeURIComponent(q)}`),
  aiAsk: (id, question) => api('POST', `${aiBase(id)}/ask`, { question }),
  aiSummary: (id) => api('POST', `${aiBase(id)}/summary`),
  aiDecisions: (id) => api('POST', `${aiBase(id)}/decisions`),
  aiProposeTasks: (id, focus) => api('POST', `${aiBase(id)}/task-proposals`, focus ? { focus } : {}),
  aiAcceptProposal: (id, proposalId, body) => api('POST', `${aiBase(id)}/task-proposals/${proposalId}/accept`, body),
  aiDismissProposal: (id, proposalId) => api('POST', `${aiBase(id)}/task-proposals/${proposalId}/dismiss`),
  me: () => api('GET', '/auth/me'),
  login: (email, password) => api('POST', '/auth/login', { email, password }),
  signup: (email, password, displayName) => api('POST', '/auth/signup', { email, password, displayName }),
  logout: () => api('POST', '/auth/logout'),
  deleteAccount: (password) => api('POST', '/auth/delete-account', { password }),
  workspaces: () => api('GET', '/workspaces?limit=100'),
  createWorkspace: (name) => api('POST', '/workspaces', { name }),
  workspace: (id) => api('GET', `/workspaces/${id}`),
  exportWorkspace: (id) => api('GET', `/workspaces/${id}/export`),
  members: (id) => api('GET', `/workspaces/${id}/members`),
  sheets: (id, status) => api('GET', `/workspaces/${id}/sheets?limit=100&status=${status}`),
  createSheet: (id, type, title) => api('POST', `/workspaces/${id}/sheets`, { type, title }),
  renameSheet: (id, sheetId, title) => api('PATCH', `/workspaces/${id}/sheets/${sheetId}`, { title }),
  moveSheet: (id, sheetId, index) => api('POST', `/workspaces/${id}/sheets/${sheetId}/move`, { index }),
  archiveSheet: (id, sheetId) => api('POST', `/workspaces/${id}/sheets/${sheetId}/archive`),
  restoreSheet: (id, sheetId) => api('POST', `/workspaces/${id}/sheets/${sheetId}/restore`),
  sheet: (id, sheetId) => api('GET', `/workspaces/${id}/sheets/${sheetId}`),
  duplicateSheet: (id, sheetId) => api('POST', `/workspaces/${id}/sheets/${sheetId}/duplicate`, {}),
  deleteSheet: (id, sheetId) => api('DELETE', `/workspaces/${id}/sheets/${sheetId}`),
  content: (id, sheetId) => api('GET', `/workspaces/${id}/sheets/${sheetId}/content`),
  saveContent: (id, sheetId, body) => api('PUT', `/workspaces/${id}/sheets/${sheetId}/content`, body),
  revisions: (id, sheetId) => api('GET', `/workspaces/${id}/sheets/${sheetId}/revisions?limit=50`),
  revision: (id, sheetId, revisionId) => api('GET', `/workspaces/${id}/sheets/${sheetId}/revisions/${revisionId}`),
  compareRevision: (id, sheetId, revisionId) =>
    api('GET', `/workspaces/${id}/sheets/${sheetId}/revisions/${revisionId}/compare?to=current`),
  restoreRevision: (id, sheetId, revisionId, baseVersion) =>
    api('POST', `/workspaces/${id}/sheets/${sheetId}/revisions/${revisionId}/restore`, { baseVersion }),
  /** Named version built by the server from the shared real-time document. */
  checkpoint: (id, sheetId, label) => api('POST', `/workspaces/${id}/sheets/${sheetId}/checkpoint`, label ? { label } : {}),
  presence: (id) => api('GET', `/workspaces/${id}/presence`),
  links: (id, sheetId) => api('GET', `/workspaces/${id}/sheets/${sheetId}/links`),
  // Day 4: comments, notifications, membership
  threads: (id, sheetId, status = 'all') => api('GET', `/workspaces/${id}/sheets/${sheetId}/threads?limit=100&status=${status}`),
  createThread: (id, sheetId, anchor, body, clientRequestId) =>
    api('POST', `/workspaces/${id}/sheets/${sheetId}/threads`, { anchor, body, clientRequestId }),
  reply: (id, sheetId, threadId, body, clientRequestId) =>
    api('POST', `/workspaces/${id}/sheets/${sheetId}/threads/${threadId}/comments`, { body, clientRequestId }),
  editComment: (id, sheetId, threadId, commentId, body) =>
    api('PATCH', `/workspaces/${id}/sheets/${sheetId}/threads/${threadId}/comments/${commentId}`, { body }),
  deleteComment: (id, sheetId, threadId, commentId) =>
    api('DELETE', `/workspaces/${id}/sheets/${sheetId}/threads/${threadId}/comments/${commentId}`),
  setResolved: (id, sheetId, threadId, resolved) =>
    api('POST', `/workspaces/${id}/sheets/${sheetId}/threads/${threadId}/${resolved ? 'resolve' : 'reopen'}`),
  assignmentHistory: (id, sheetId, taskId) =>
    api('GET', `/workspaces/${id}/sheets/${sheetId}/assignment-history${taskId ? `?taskId=${taskId}` : ''}`),
  notifications: (before) => api('GET', `/notifications?limit=20${before ? `&before=${before}` : ''}`),
  markRead: (ids) => api('POST', '/notifications/read', { ids }),
  markAllRead: (upTo) => api('POST', '/notifications/read-all', upTo ? { upTo } : {}),
  preferences: () => api('GET', '/notifications/preferences'),
  updatePreferences: (items) => api('PUT', '/notifications/preferences', { items }),
  addMember: (id, email, role) => api('POST', `/workspaces/${id}/members`, { email, role }),
  changeRole: (id, userId, role) => api('PATCH', `/workspaces/${id}/members/${userId}`, { role }),
  removeMember: (id, userId) => api('DELETE', `/workspaces/${id}/members/${userId}`),
  transferOwnership: (id, userId) => api('POST', `/workspaces/${id}/transfer-ownership`, { userId }),
  invitations: (id) => api('GET', `/workspaces/${id}/invitations`),
  invite: (id, email, role) => api('POST', `/workspaces/${id}/invitations`, { email, role }),
  revokeInvitation: (id, invitationId) => api('DELETE', `/workspaces/${id}/invitations/${invitationId}`),
  acceptInvitation: (token) => api('POST', '/invitations/accept', { token }),
};
