import { randomUUID as uuid } from 'node:crypto';
import { expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signup, type Client } from './helpers.ts';

export interface Person {
  client: Client;
  id: string;
  email: string;
}

/** Owner plus one member of every other role, an outsider with their own workspace + sheet. */
export async function setupTeam(app: FastifyInstance, tag: string) {
  const mk = async (name: string): Promise<Person> => {
    const s = await signup(app, `${tag}-${name}`);
    return { client: s.client, id: s.user.id, email: s.email };
  };
  const owner = await mk('owner');
  const ws = (await owner.client.req('POST', '/api/v1/workspaces', { name: `${tag} team` })).json().id as string;
  const people: Record<'admin' | 'editor' | 'commenter' | 'viewer', Person> = {} as never;
  for (const [key, role] of [
    ['admin', 'ADMIN'],
    ['editor', 'EDITOR'],
    ['commenter', 'COMMENTER'],
    ['viewer', 'VIEWER'],
  ] as const) {
    const p = await mk(key);
    const res = await owner.client.req('POST', `/api/v1/workspaces/${ws}/members`, { email: p.email, role });
    expect(res.statusCode).toBe(201);
    people[key] = p;
  }
  const outsider = await mk('outsider');
  const otherWs = (await outsider.client.req('POST', '/api/v1/workspaces', { name: 'elsewhere' })).json().id as string;
  const otherSheet = (
    await outsider.client.req('POST', `/api/v1/workspaces/${otherWs}/sheets`, { type: 'RICH_TEXT', title: 'secret' })
  ).json().id as string;
  return { owner, ws, ...people, outsider, otherWs, otherSheet };
}

export async function newSheet(by: Client, ws: string, type: string, title = type): Promise<string> {
  const res = await by.req('POST', `/api/v1/workspaces/${ws}/sheets`, { type, title });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

/** REST save on top of the current head (retries once on a stale version). */
export async function save(by: Client, ws: string, sheetId: string, content: unknown) {
  for (let i = 0; i < 3; i++) {
    const head = (await by.req('GET', `/api/v1/workspaces/${ws}/sheets/${sheetId}/content`)).json();
    const res = await by.req('PUT', `/api/v1/workspaces/${ws}/sheets/${sheetId}/content`, { baseVersion: head.version, content });
    if (res.statusCode !== 409) return res;
  }
  throw new Error('save kept conflicting');
}

export function richText(blocks: Array<{ id?: string; text: string }>) {
  return { schemaVersion: 2, blocks: blocks.map((b) => ({ id: b.id ?? uuid(), type: 'paragraph', spans: [{ text: b.text }] })) };
}

export function board(
  tasks: Array<{ id: string; title: string; assigneeIds: string[] }>,
  columnId = '00000000-0000-4000-8000-000000000001',
) {
  return {
    schemaVersion: 2,
    columns: [{ id: columnId, name: 'To do', category: 'todo' }],
    labels: [],
    tasks: tasks.map((t) => ({ ...t, columnId, description: '', dueDate: null, labelIds: [] })),
  };
}

export const threadsUrl = (ws: string, sheetId: string) => `/api/v1/workspaces/${ws}/sheets/${sheetId}/threads`;

/**
 * The general per-IP limit (600/min) is shared through Redis by every test file (all requests come
 * from 127.0.0.1). Day 4 files raise their own limit and clear the shared counters afterwards so
 * later files start fresh. Production limits are unchanged.
 */
export const DAY4_TEST_ENV = { RATE_LIMIT_MAX: '100000' };
export async function clearRateLimits() {
  const { Redis } = await import('ioredis');
  const { TEST_REDIS_URL } = await import('./env.ts');
  const r = new Redis(TEST_REDIS_URL);
  const keys = await r.keys('rl:global:*');
  if (keys.length) await r.del(...keys);
  r.disconnect();
}
