import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import {
  compareRevisionQuery,
  createSheetBody,
  duplicateSheetBody,
  listRevisionsQuery,
  listSheetsQuery,
  moveSheetBody,
  pageOf,
  renameSheetBody,
  restoreRevisionBody,
  revisionComparisonDto,
  revisionDetailDto,
  revisionDto,
  saveSheetContentResponse,
  sheetContentDto,
  sheetDto,
  sheetLinksDto,
  updateSheetContentBody,
} from '@collab/shared';
import { actorOf, workspaceParams } from '../workspace/routes.ts';
import type { SheetService } from './service.ts';
import type { SheetContentService } from './content-service.ts';
import { z } from 'zod';

const sheetParams = workspaceParams.extend({ sheetId: z.string().uuid() });
const revisionParams = sheetParams.extend({ revisionId: z.string().uuid() });

export function sheetRoutes(sheets: SheetService, contents: SheetContentService) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>();
    app.addHook('preHandler', app.requireAuth);
    const tags = ['sheets'];
    const base = '/workspaces/:workspaceId/sheets';

    r.get(
      base,
      { schema: { tags, params: workspaceParams, querystring: listSheetsQuery, response: { 200: pageOf(sheetDto) } } },
      async (req) => sheets.list(actorOf(req), req.params.workspaceId, req.query.status, req.query.limit, req.query.cursor),
    );

    r.post(base, { schema: { tags, params: workspaceParams, body: createSheetBody, response: { 201: sheetDto } } }, async (req, reply) =>
      reply.code(201).send(await sheets.create(actorOf(req), req.params.workspaceId, req.body.type, req.body.title)),
    );

    r.get(`${base}/:sheetId`, { schema: { tags, params: sheetParams, response: { 200: sheetDto } } }, async (req) =>
      sheets.get(actorOf(req), req.params.workspaceId, req.params.sheetId),
    );

    r.patch(
      `${base}/:sheetId`,
      { schema: { tags, params: sheetParams, body: renameSheetBody, response: { 200: sheetDto } } },
      async (req) => sheets.rename(actorOf(req), req.params.workspaceId, req.params.sheetId, req.body.title),
    );

    r.post(
      `${base}/:sheetId/move`,
      { schema: { tags, params: sheetParams, body: moveSheetBody, response: { 200: sheetDto } } },
      async (req) => sheets.move(actorOf(req), req.params.workspaceId, req.params.sheetId, req.body.index),
    );

    // Archived sheets are read-only: live editors are downgraded at once (and upgraded again on restore).
    r.post(`${base}/:sheetId/archive`, { schema: { tags, params: sheetParams, response: { 200: sheetDto } } }, async (req) => {
      const res = await sheets.setArchived(actorOf(req), req.params.workspaceId, req.params.sheetId, true);
      app.collab.notifyAuthChange({ workspaceId: req.params.workspaceId, sheetId: req.params.sheetId });
      return res;
    });

    r.post(`${base}/:sheetId/restore`, { schema: { tags, params: sheetParams, response: { 200: sheetDto } } }, async (req) => {
      const res = await sheets.setArchived(actorOf(req), req.params.workspaceId, req.params.sheetId, false);
      app.collab.notifyAuthChange({ workspaceId: req.params.workspaceId, sheetId: req.params.sheetId });
      return res;
    });

    r.post(
      `${base}/:sheetId/duplicate`,
      { schema: { tags, params: sheetParams, body: duplicateSheetBody, response: { 201: sheetDto } } },
      async (req, reply) =>
        reply.code(201).send(await sheets.duplicate(actorOf(req), req.params.workspaceId, req.params.sheetId, req.body.title)),
    );

    r.delete(`${base}/:sheetId`, { schema: { tags, params: sheetParams } }, async (req, reply) => {
      await sheets.remove(actorOf(req), req.params.workspaceId, req.params.sheetId);
      app.collab.notifyAuthChange({ workspaceId: req.params.workspaceId, sheetId: req.params.sheetId });
      return reply.code(204).send();
    });

    // Content (head) with optimistic concurrency.
    r.get(`${base}/:sheetId/content`, { schema: { tags, params: sheetParams, response: { 200: sheetContentDto } } }, async (req, reply) => {
      const c = await contents.get(actorOf(req), req.params.workspaceId, req.params.sheetId);
      return reply.header('etag', `"${c.version}"`).send(c);
    });

    // Content bodies may be up to MAX_CONTENT_BYTES; leave room so the API's own CONTENT_TOO_LARGE error is what clients see.
    r.put(
      `${base}/:sheetId/content`,
      {
        bodyLimit: 2_000_000,
        schema: { tags, params: sheetParams, body: updateSheetContentBody, response: { 200: saveSheetContentResponse } },
      },
      async (req, reply) => {
        const c = await contents.save(actorOf(req), req.params.workspaceId, req.params.sheetId, req.body);
        return reply.header('etag', `"${c.version}"`).send(c);
      },
    );

    // Revision history.
    r.get(
      `${base}/:sheetId/revisions`,
      { schema: { tags, params: sheetParams, querystring: listRevisionsQuery, response: { 200: pageOf(revisionDto) } } },
      async (req) => contents.listRevisions(actorOf(req), req.params.workspaceId, req.params.sheetId, req.query.limit, req.query.cursor),
    );

    r.get(
      `${base}/:sheetId/revisions/:revisionId`,
      { schema: { tags, params: revisionParams, response: { 200: revisionDetailDto } } },
      async (req) => contents.getRevision(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.revisionId),
    );

    r.get(
      `${base}/:sheetId/revisions/:revisionId/compare`,
      { schema: { tags, params: revisionParams, querystring: compareRevisionQuery, response: { 200: revisionComparisonDto } } },
      async (req) => contents.compare(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.revisionId, req.query.to),
    );

    r.post(
      `${base}/:sheetId/revisions/:revisionId/restore`,
      { schema: { tags, params: revisionParams, body: restoreRevisionBody, response: { 200: saveSheetContentResponse } } },
      async (req) =>
        contents.restore(actorOf(req), req.params.workspaceId, req.params.sheetId, req.params.revisionId, req.body.baseVersion),
    );

    // Cross-sheet links (derived from content) and backlinks.
    r.get(`${base}/:sheetId/links`, { schema: { tags, params: sheetParams, response: { 200: sheetLinksDto } } }, async (req) =>
      contents.links(actorOf(req), req.params.workspaceId, req.params.sheetId),
    );
  };
}
