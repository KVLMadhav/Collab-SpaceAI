import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { forbidden, unauthenticated } from '../../lib/errors.ts';
import type { IdentityService } from './service.ts';
import { ACCESS_COOKIE } from './routes.ts';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * - `requireAuth` derives the user ONLY from a verified access token plus a live session row.
 *   Nothing in the body, query or headers can choose the user or role.
 * - Cross-site request protection: cookies are SameSite=Strict, JSON bodies are required,
 *   and unsafe requests carrying a foreign Origin header are rejected.
 */
export const authPlugin = fp(async function authPlugin(app: FastifyInstance, opts: { identity: IdentityService }) {
  const { tokens, config } = app.deps;
  app.decorateRequest('auth', null);

  app.addHook('onRequest', async (req) => {
    const origin = req.headers.origin;
    if (UNSAFE_METHODS.has(req.method) && origin && origin !== config.WEB_ORIGIN) {
      throw forbidden('Cross-origin request rejected');
    }
  });

  app.decorate('requireAuth', async (req: FastifyRequest) => {
    const token = req.cookies[ACCESS_COOKIE];
    if (!token) throw unauthenticated();
    const claims = await tokens.verifyAccess(token);
    if (!claims) throw unauthenticated();
    if (!(await opts.identity.isSessionActive(claims.sessionId, claims.userId))) throw unauthenticated();
    req.auth = { userId: claims.userId, sessionId: claims.sessionId };
  });
});
