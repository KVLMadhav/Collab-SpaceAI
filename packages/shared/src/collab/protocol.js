/**
 * Real-time collaboration wire protocol (one WebSocket per open sheet).
 *
 * URL:  /api/v1/collab/workspaces/:workspaceId/sheets/:sheetId?protocol=<COLLAB_PROTOCOL_VERSION>
 * The session cookie authenticates the upgrade request. The server derives the room from the
 * database row it loaded with the caller's authorization, never from a client-supplied room name.
 *
 * Every frame is binary. Byte 0 is the message kind:
 *   0 SYNC       y-protocols sync message (step 1 = state vector, step 2 = missing updates, update)
 *   1 AWARENESS  y-protocols awareness update (cursors, focus; never stored in PostgreSQL)
 *   2 CONTROL    UTF-8 JSON, see ControlMessage
 */
export const COLLAB_PROTOCOL_VERSION = 1;

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_CONTROL = 2;

/** Largest frame the server accepts (bytes). Bigger frames close the socket with 1009. */
export const COLLAB_MAX_MESSAGE_BYTES = 1024 * 1024;
/** Messages per second a connection may send on average (token bucket), and the burst size. */
export const COLLAB_RATE_PER_SECOND = 60;
export const COLLAB_RATE_BURST = 240;
/** Client heartbeat: ping every 15 s; no pong for 10 s means the connection is dead. */
export const COLLAB_PING_INTERVAL_MS = 15_000;
export const COLLAB_PONG_TIMEOUT_MS = 10_000;
/** Awareness (cursor) updates are sent at most this often by the client. */
export const COLLAB_AWARENESS_THROTTLE_MS = 80;
/** A presence entry that is not refreshed within this time is gone. */
export const PRESENCE_TTL_MS = 30_000;

/** Stable close codes (4000-4999 are application codes). */
export const CLOSE = {
  /** Session missing, expired or revoked. The client refreshes its session and reconnects. */
  UNAUTHENTICATED: 4401,
  /** Membership was removed. */
  ACCESS_REVOKED: 4403,
  /** Workspace or sheet not found, or the caller is not a member (no existence leak). */
  NOT_FOUND: 4404,
  /** Client speaks another protocol version: reload the page. */
  PROTOCOL_MISMATCH: 4400,
  /** The sheet was restored to an earlier revision: a new collaboration epoch started. Reconnect with a fresh document. */
  EPOCH_CHANGED: 4409,
  /** Too many messages, or too many connections for this user / room / server. */
  RATE_LIMITED: 4429,
  TOO_MANY_CONNECTIONS: 4430,
  /** Malformed frame. */
  BAD_MESSAGE: 4422,
  /** Heartbeat missed. */
  TIMEOUT: 4408,
  /** Server shutting down; reconnect. */
  GOING_AWAY: 1001,
};

/** Close codes after which the client must NOT reconnect automatically. */
export const FATAL_CLOSE_CODES = [CLOSE.ACCESS_REVOKED, CLOSE.NOT_FOUND, CLOSE.PROTOCOL_MISMATCH];

/** Field identifiers used in awareness cursors. */
export const cursorField = {
  block: (id) => `blocks/${id}/text`,
  note: () => 'text',
};

/** Deterministic, readable colour for a user (the same on every client). */
export function colorForUser(userId) {
  const palette = ['#d1495b', '#2e86ab', '#3c9d5d', '#8e5ec4', '#e07a1f', '#00838f', '#b5446e', '#5c6bc0'];
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return palette[h % palette.length];
}
