import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  addMemberBody,
  auditEventDto,
  createWorkspaceBody,
  memberDto,
  pageOf,
  paginationQuery,
  updateMemberBody,
  updateWorkspaceBody,
  workspaceDto,
  workspaceRoleSchema,
} from '@collab/shared';
import { authOf } from '../../types.ts';
import type { Actor, WorkspaceService } from './service.ts';

export const workspaceParams = z.object({ workspaceId: z.string().uuid() });
const memberParams = workspaceParams.extend({ userId: z.string().uuid() });

export function actorOf(req: FastifyRequest): Actor {
  return { userId: authOf(req).userId, requestId: String(req.id), ip: req.ip ?? null };
}

export function workspaceRoutes(workspaces: WorkspaceService) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>();
    app.addHook('preHandler', app.requireAuth);
    const tags = ['workspaces'];

    r.get(
      '/workspaces',
      { schema: { tags, querystring: paginationQuery, response: { 200: pageOf(workspaceDto) } } },
      async (req) => workspaces.listForUser(authOf(req).userId, req.query.limit, req.query.cursor),
    );

    r.post(
      '/workspaces',
      { schema: { tags, body: createWorkspaceBody, response: { 201: workspaceDto } } },
      async (req, reply) => reply.code(201).send(await workspaces.create(actorOf(req), req.body.name)),
    );

    r.get(
      '/workspaces/:workspaceId',
      { schema: { tags, params: workspaceParams, response: { 200: workspaceDto } } },
      async (req) => workspaces.get(actorOf(req), req.params.workspaceId),
    );

    r.patch(
      '/workspaces/:workspaceId',
      { schema: { tags, params: workspaceParams, body: updateWorkspaceBody, response: { 200: workspaceDto } } },
      async (req) => workspaces.rename(actorOf(req), req.params.workspaceId, req.body.name),
    );

    r.get(
      '/workspaces/:workspaceId/members',
      { schema: { tags, params: workspaceParams, response: { 200: z.object({ items: z.array(memberDto) }) } } },
      async (req) => ({ items: await workspaces.listMembers(actorOf(req), req.params.workspaceId) }),
    );

    const memberResult = z.object({ userId: z.string().uuid(), role: workspaceRoleSchema });

    r.post(
      '/workspaces/:workspaceId/members',
      { schema: { tags, params: workspaceParams, body: addMemberBody, response: { 201: memberResult } } },
      async (req, reply) =>
        reply
          .code(201)
          .send(await workspaces.addMember(actorOf(req), req.params.workspaceId, req.body.email, req.body.role)),
    );

    r.patch(
      '/workspaces/:workspaceId/members/:userId',
      { schema: { tags, params: memberParams, body: updateMemberBody, response: { 200: memberResult } } },
      async (req) => {
        const res = await workspaces.changeRole(actorOf(req), req.params.workspaceId, req.params.userId, req.body.role);
        // Live connections of that member are downgraded (or upgraded) before this response is sent.
        app.collab.notifyAuthChange({ workspaceId: req.params.workspaceId, userId: req.params.userId });
        return res;
      },
    );

    r.delete(
      '/workspaces/:workspaceId/members/:userId',
      { schema: { tags, params: memberParams } },
      async (req, reply) => {
        await workspaces.removeMember(actorOf(req), req.params.workspaceId, req.params.userId);
        app.collab.notifyAuthChange({ workspaceId: req.params.workspaceId, userId: req.params.userId });
        return reply.code(204).send();
      },
    );

    r.get(
      '/workspaces/:workspaceId/audit-events',
      { schema: { tags, params: workspaceParams, querystring: paginationQuery, response: { 200: pageOf(auditEventDto) } } },
      async (req) => workspaces.listAudit(actorOf(req), req.params.workspaceId, req.query.limit, req.query.cursor),
    );
  };
}
