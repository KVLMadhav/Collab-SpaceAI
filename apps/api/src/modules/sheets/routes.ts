import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { createSheetBody, listSheetsQuery, moveSheetBody, pageOf, renameSheetBody, sheetDto } from '@collab/shared';
import { actorOf, workspaceParams } from '../workspace/routes.ts';
import type { SheetService } from './service.ts';
import { z } from 'zod';

const sheetParams = workspaceParams.extend({ sheetId: z.string().uuid() });

export function sheetRoutes(sheets: SheetService) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>();
    app.addHook('preHandler', app.requireAuth);
    const tags = ['sheets'];
    const base = '/workspaces/:workspaceId/sheets';

    r.get(base, { schema: { tags, params: workspaceParams, querystring: listSheetsQuery, response: { 200: pageOf(sheetDto) } } }, async (req) =>
      sheets.list(actorOf(req), req.params.workspaceId, req.query.status, req.query.limit, req.query.cursor),
    );

    r.post(base, { schema: { tags, params: workspaceParams, body: createSheetBody, response: { 201: sheetDto } } }, async (req, reply) =>
      reply.code(201).send(await sheets.create(actorOf(req), req.params.workspaceId, req.body.type, req.body.title)),
    );

    r.get(`${base}/:sheetId`, { schema: { tags, params: sheetParams, response: { 200: sheetDto } } }, async (req) =>
      sheets.get(actorOf(req), req.params.workspaceId, req.params.sheetId),
    );

    r.patch(`${base}/:sheetId`, { schema: { tags, params: sheetParams, body: renameSheetBody, response: { 200: sheetDto } } }, async (req) =>
      sheets.rename(actorOf(req), req.params.workspaceId, req.params.sheetId, req.body.title),
    );

    r.post(`${base}/:sheetId/move`, { schema: { tags, params: sheetParams, body: moveSheetBody, response: { 200: sheetDto } } }, async (req) =>
      sheets.move(actorOf(req), req.params.workspaceId, req.params.sheetId, req.body.index),
    );

    r.post(`${base}/:sheetId/archive`, { schema: { tags, params: sheetParams, response: { 200: sheetDto } } }, async (req) =>
      sheets.setArchived(actorOf(req), req.params.workspaceId, req.params.sheetId, true),
    );

    r.post(`${base}/:sheetId/restore`, { schema: { tags, params: sheetParams, response: { 200: sheetDto } } }, async (req) =>
      sheets.setArchived(actorOf(req), req.params.workspaceId, req.params.sheetId, false),
    );
  };
}
