import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  listNotificationsQuery,
  markAllReadBody,
  markReadBody,
  notificationPageDto,
  notificationPreferenceDto,
  updatePreferencesBody,
} from '@collab/shared';
import { authOf } from '../../types.ts';
import { actorOf } from '../workspace/routes.ts';
import type { NotificationService } from './service.ts';
import type { NotificationStreams } from './stream.ts';

/** Every route here acts on the CALLER's notifications. No route accepts a user id. */
export function notificationRoutes(notifications: NotificationService, streams: NotificationStreams) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>();
    app.addHook('preHandler', app.requireAuth);
    const tags = ['notifications'];
    const unread = z.object({ unreadCount: z.number().int() });

    r.get(
      '/notifications',
      { schema: { tags, querystring: listNotificationsQuery, response: { 200: notificationPageDto } } },
      async (req) => notifications.list(authOf(req).userId, req.query),
    );

    r.get('/notifications/unread-count', { schema: { tags, response: { 200: unread } } }, async (req) => ({
      unreadCount: await notifications.unreadCount(authOf(req).userId),
    }));

    r.post('/notifications/read', { schema: { tags, body: markReadBody, response: { 200: unread } } }, async (req) =>
      notifications.markRead(authOf(req).userId, req.body.ids),
    );

    r.post('/notifications/read-all', { schema: { tags, body: markAllReadBody, response: { 200: unread } } }, async (req) =>
      notifications.markAllRead(authOf(req).userId, req.body.upTo),
    );

    r.get(
      '/notifications/preferences',
      { schema: { tags, response: { 200: z.object({ items: z.array(notificationPreferenceDto) }) } } },
      async (req) => ({
        items: await notifications.preferences(authOf(req).userId),
      }),
    );

    r.put(
      '/notifications/preferences',
      { schema: { tags, body: updatePreferencesBody, response: { 200: z.object({ items: z.array(notificationPreferenceDto) }) } } },
      async (req) => ({ items: await notifications.updatePreferences(actorOf(req), req.body.items) }),
    );

    /**
     * Live stream (Server-Sent Events). `Last-Event-ID` (sent by EventSource on reconnect) or
     * `?after=` replays what was missed. Rate limiting does not apply to an open stream's events.
     */
    r.get(
      '/notifications/stream',
      {
        schema: {
          tags,
          querystring: z.object({
            after: z
              .string()
              .regex(/^\d{1,19}$/)
              .optional(),
          }),
        },
      },
      async (req, reply) => {
        const auth = authOf(req);
        const header = req.headers['last-event-id'];
        const last = (typeof header === 'string' && /^\d{1,19}$/.test(header) ? header : null) ?? req.query.after ?? null;
        reply.hijack();
        reply.raw.setHeader('x-request-id', String(req.id));
        await streams.open(reply.raw, auth, last);
      },
    );
  };
}
