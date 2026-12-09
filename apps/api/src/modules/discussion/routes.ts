import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { assignmentEventDto, createThreadBody, editCommentBody, listThreadsQuery, pageOf, replyBody, threadDto } from '@collab/shared';
import { actorOf, workspaceParams } from '../workspace/routes.ts';
import type { DiscussionService } from './service.ts';

const sheetParams = workspaceParams.extend({ sheetId: z.string().uuid() });
const threadParams = sheetParams.extend({ threadId: z.string().uuid() });
const commentParams = threadParams.extend({ commentId: z.string().uuid() });

export function discussionRoutes(discussion: DiscussionService) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>();
    app.addHook('preHandler', app.requireAuth);
    const tags = ['comments'];
    const base = '/workspaces/:workspaceId/sheets/:sheetId/threads';

    r.get(
      base,
      { schema: { tags, params: sheetParams, querystring: listThreadsQuery, response: { 200: pageOf(threadDto) } } },
      async (req) => discussion.list(actorOf(req), req.params.workspaceId, req.params.sheetId, req.query),
    );

    // 201 when created; 200 with the same thread when the clientRequestId was already used (retry).
    r.post(
      base,
      { schema: { tags, params: sheetParams, body: createThreadBody, response: { 200: threadDto, 201: threadDto } } },
      async (req, reply) => {
        const res = await discussion.createThread(actorOf(req), req.params.workspaceId, req.params.sheetId, req.body);
        return reply.code(res.created ? 201 : 200).send(res.thread);
      },
    );

    r.get(`${base}/:threadId`, { schema: { tags, params: threadParams, response: { 200: threadDto } } }, async (req) =>
      discussion.get(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.threadId),
    );

    r.post(
      `${base}/:threadId/comments`,
      { schema: { tags, params: threadParams, body: replyBody, response: { 200: threadDto, 201: threadDto } } },
      async (req, reply) => {
        const res = await discussion.reply(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.threadId, req.body);
        return reply.code(res.created ? 201 : 200).send(res.thread);
      },
    );

    r.patch(
      `${base}/:threadId/comments/:commentId`,
      { schema: { tags, params: commentParams, body: editCommentBody, response: { 200: threadDto } } },
      async (req) =>
        discussion.edit(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.threadId, req.params.commentId, req.body.body),
    );

    r.delete(`${base}/:threadId/comments/:commentId`, { schema: { tags, params: commentParams } }, async (req, reply) => {
      await discussion.remove(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.threadId, req.params.commentId);
      return reply.code(204).send();
    });

    r.post(`${base}/:threadId/resolve`, { schema: { tags, params: threadParams, response: { 200: threadDto } } }, async (req) =>
      discussion.setResolved(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.threadId, true),
    );

    r.post(`${base}/:threadId/reopen`, { schema: { tags, params: threadParams, response: { 200: threadDto } } }, async (req) =>
      discussion.setResolved(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.threadId, false),
    );

    r.get(
      '/workspaces/:workspaceId/sheets/:sheetId/assignment-history',
      {
        schema: {
          tags: ['tasks'],
          params: sheetParams,
          querystring: z.object({ taskId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }),
          response: { 200: z.object({ items: z.array(assignmentEventDto) }) },
        },
      },
      async (req) => ({
        items: await discussion.assignmentHistory(
          actorOf(req),
          req.params.workspaceId,
          req.params.sheetId,
          req.query.taskId,
          req.query.limit,
        ),
      }),
    );
  };
}
