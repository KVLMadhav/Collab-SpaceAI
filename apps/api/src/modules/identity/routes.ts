import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { loginBody, signupBody, userDto } from '@collab/shared';
import { AppError, unauthenticated } from '../../lib/errors.ts';
import { hitRateLimit } from '../../lib/redis.ts';
import { authOf } from '../../types.ts';
import type { IdentityService, IssuedSession, RequestMeta } from './service.ts';

export const ACCESS_COOKIE = 'csa_access';
export const REFRESH_COOKIE = 'csa_refresh';
const REFRESH_COOKIE_PATH = '/api/v1/auth';

export function requestMeta(req: FastifyRequest): RequestMeta {
  return { requestId: String(req.id), ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null };
}

export function identityRoutes(identity: IdentityService) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>();
    const { config, redis } = app.deps;

    const cookieBase = { httpOnly: true, secure: config.COOKIE_SECURE, sameSite: 'strict' as const };

    function setSessionCookies(reply: FastifyReply, s: IssuedSession) {
      reply.setCookie(ACCESS_COOKIE, s.accessToken, { ...cookieBase, path: '/api', maxAge: config.ACCESS_TOKEN_TTL_SECONDS });
      reply.setCookie(REFRESH_COOKIE, s.refreshToken, {
        ...cookieBase,
        path: REFRESH_COOKIE_PATH,
        maxAge: config.REFRESH_TOKEN_TTL_DAYS * 86_400,
      });
    }
    function clearSessionCookies(reply: FastifyReply) {
      reply.clearCookie(ACCESS_COOKIE, { ...cookieBase, path: '/api' });
      reply.clearCookie(REFRESH_COOKIE, { ...cookieBase, path: REFRESH_COOKIE_PATH });
    }

    /** Two Redis-backed limits: per client IP, and per target email (slows guessing one account). */
    async function enforceAuthRateLimit(kind: string, ip: string, email: string) {
      const max = config.LOGIN_RATE_LIMIT_MAX;
      const win = config.LOGIN_RATE_LIMIT_WINDOW_SECONDS;
      const byIp = await hitRateLimit(redis, `rl:${kind}:ip:${ip}`, max * 3, win);
      const byEmail = await hitRateLimit(redis, `rl:${kind}:email:${email}`, max, win);
      if (!byIp.allowed || !byEmail.allowed) {
        throw new AppError(429, 'RATE_LIMITED', 'Too many attempts. Try again later.', {
          retryAfterSeconds: Math.max(byIp.retryAfter, byEmail.retryAfter),
        });
      }
    }

    const userResponse = { 200: z.object({ user: userDto }), 201: z.object({ user: userDto }) };

    r.post(
      '/auth/signup',
      { schema: { tags: ['auth'], body: signupBody, response: { 201: userResponse[201] } } },
      async (req, reply) => {
        await enforceAuthRateLimit('signup', req.ip, req.body.email);
        const session = await identity.signup(req.body, requestMeta(req));
        setSessionCookies(reply, session);
        return reply.code(201).send({ user: session.user });
      },
    );

    r.post(
      '/auth/login',
      { schema: { tags: ['auth'], body: loginBody, response: { 200: userResponse[200] } } },
      async (req, reply) => {
        await enforceAuthRateLimit('login', req.ip, req.body.email);
        const session = await identity.login(req.body, requestMeta(req));
        setSessionCookies(reply, session);
        return { user: session.user };
      },
    );

    r.post('/auth/refresh', { schema: { tags: ['auth'], response: { 200: userResponse[200] } } }, async (req, reply) => {
      const token = req.cookies[REFRESH_COOKIE];
      if (!token) throw unauthenticated();
      try {
        const session = await identity.refresh(token, requestMeta(req));
        setSessionCookies(reply, session);
        return { user: session.user };
      } catch (err) {
        clearSessionCookies(reply);
        throw err;
      }
    });

    r.post('/auth/logout', { preHandler: app.requireAuth, schema: { tags: ['auth'] } }, async (req, reply) => {
      const auth = authOf(req);
      await identity.logout(auth.sessionId, auth.userId, requestMeta(req));
      // Sockets opened with this session close now, not at the next periodic recheck.
      app.collab.notifyAuthChange({ workspaceId: '*', sessionId: auth.sessionId });
      app.notificationStreams.closeWhere((l) => l.sessionId === auth.sessionId);
      clearSessionCookies(reply);
      return reply.code(204).send();
    });

    r.get(
      '/auth/me',
      { preHandler: app.requireAuth, schema: { tags: ['auth'], response: { 200: userResponse[200] } } },
      async (req) => {
        const user = await identity.getUser(authOf(req).userId);
        if (!user) throw unauthenticated();
        return { user };
      },
    );
  };
}
