import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  aiAcceptProposalBody,
  aiAcceptProposalResponse,
  aiAnswerResponse,
  aiAskBody,
  aiDecisionsResponse,
  aiSearchQuery,
  aiSearchResponse,
  aiStatusResponse,
  aiSummaryResponse,
  aiTaskProposalBody,
  aiTaskProposalsResponse,
} from '@collab/shared';
import { actorOf, workspaceParams } from '../workspace/routes.ts';
import type { AiService } from './service.ts';

/** Aborts when the client disconnects before the response is sent (cancels the model call). */
function cancelOnClose(reply: FastifyReply): AbortSignal {
  const ac = new AbortController();
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) ac.abort();
  });
  return ac.signal;
}

export function aiRoutes(ai: AiService) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>();
    app.addHook('preHandler', app.requireAuth);
    const tags = ['ai'];
    const base = '/workspaces/:workspaceId/ai';
    const proposalParams = workspaceParams.extend({ proposalId: z.string().uuid() });

    r.get(`${base}/status`, { schema: { tags, params: workspaceParams, response: { 200: aiStatusResponse } } }, async (req) =>
      ai.status(actorOf(req), req.params.workspaceId),
    );
    r.get(
      `${base}/search`,
      { schema: { tags, params: workspaceParams, querystring: aiSearchQuery, response: { 200: aiSearchResponse } } },
      async (req, reply) => ai.search(actorOf(req), req.params.workspaceId, req.query.q, req.query.limit, cancelOnClose(reply)),
    );
    r.post(
      `${base}/ask`,
      { schema: { tags, params: workspaceParams, body: aiAskBody, response: { 200: aiAnswerResponse } } },
      async (req, reply) => ai.ask(actorOf(req), req.params.workspaceId, req.body.question, cancelOnClose(reply)),
    );
    r.post(`${base}/summary`, { schema: { tags, params: workspaceParams, response: { 200: aiSummaryResponse } } }, async (req, reply) =>
      ai.summary(actorOf(req), req.params.workspaceId, cancelOnClose(reply)),
    );
    r.post(`${base}/decisions`, { schema: { tags, params: workspaceParams, response: { 200: aiDecisionsResponse } } }, async (req, reply) =>
      ai.decisions(actorOf(req), req.params.workspaceId, cancelOnClose(reply)),
    );
    r.post(
      `${base}/task-proposals`,
      { schema: { tags, params: workspaceParams, body: aiTaskProposalBody, response: { 200: aiTaskProposalsResponse } } },
      async (req, reply) => ai.proposeTasks(actorOf(req), req.params.workspaceId, req.body.focus, cancelOnClose(reply)),
    );
    r.post(
      `${base}/task-proposals/:proposalId/accept`,
      { schema: { tags, params: proposalParams, body: aiAcceptProposalBody, response: { 200: aiAcceptProposalResponse } } },
      async (req) => ai.acceptProposal(actorOf(req), req.params.workspaceId, req.params.proposalId, req.body),
    );
    r.post(`${base}/task-proposals/:proposalId/dismiss`, { schema: { tags, params: proposalParams } }, async (req, reply) => {
      await ai.dismissProposal(actorOf(req), req.params.workspaceId, req.params.proposalId);
      return reply.code(204).send();
    });
  };
}
