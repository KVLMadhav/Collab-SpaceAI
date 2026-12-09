import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { CLOSE, COLLAB_PROTOCOL_VERSION, saveSheetContentResponse, workspacePresenceDto, createCheckpointBody } from '@collab/shared';
import { forbidden } from '../../lib/errors.ts';
import { authOf } from '../../types.ts';
import { actorOf, workspaceParams } from '../workspace/routes.ts';
import type { CollabHub } from './hub.ts';

const sheetParams = workspaceParams.extend({ sheetId: z.string().uuid() });

export function collaborationRoutes(hub: CollabHub) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>();
    const { config } = app.deps;

    /**
     * Real-time room for one sheet. The upgrade request must carry a valid session cookie
     * (requireAuth runs before the upgrade, so unauthenticated callers get a plain 401 and no socket)
     * and, when sent, the browser Origin must be the web app's origin (cross-site WebSocket hijacking).
     * Workspace membership and the sheet are checked by the hub after the upgrade, with stable close codes.
     */
    r.get(
      '/collab/workspaces/:workspaceId/sheets/:sheetId',
      {
        websocket: true,
        schema: { hide: true, params: sheetParams, querystring: z.object({ protocol: z.coerce.number().int().optional() }) },
        onRequest: async (req) => {
          const origin = req.headers.origin;
          if (origin && origin !== config.WEB_ORIGIN) throw forbidden('Cross-origin WebSocket rejected');
        },
        preHandler: app.requireAuth,
      },
      (socket, req) => {
        if (req.query.protocol !== COLLAB_PROTOCOL_VERSION) {
          socket.close(CLOSE.PROTOCOL_MISMATCH, 'protocol mismatch');
          return;
        }
        const auth = authOf(req);
        hub.accept(socket, auth, req.params.workspaceId, req.params.sheetId).catch((err) => {
          req.log.error({ err }, 'collab: connection setup failed');
          socket.close(CLOSE.GOING_AWAY, 'setup failed');
        });
      },
    );

    r.get(
      '/workspaces/:workspaceId/presence',
      {
        preHandler: app.requireAuth,
        schema: { tags: ['collaboration'], params: workspaceParams, response: { 200: workspacePresenceDto } },
      },
      async (req) => ({ items: await hub.presence(actorOf(req), req.params.workspaceId) }),
    );

    r.post(
      '/workspaces/:workspaceId/sheets/:sheetId/checkpoint',
      {
        preHandler: app.requireAuth,
        schema: { tags: ['collaboration'], params: sheetParams, body: createCheckpointBody, response: { 200: saveSheetContentResponse } },
      },
      async (req) => hub.checkpoint(actorOf(req), req.params.workspaceId, req.params.sheetId, req.body.label ?? null),
    );
  };
}
