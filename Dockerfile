# syntax=docker/dockerfile:1.7
# Images for the Collab Space AI stack. Targets:
#   api  - HTTP + WebSocket server; the same image runs the worker and the migrations (different command)
#   web  - the built React app served by nginx, which also proxies /api (and the WebSocket) to the API
# No secrets are baked in: all configuration comes from the environment at run time.

FROM node:22-bookworm-slim AS deps
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app
# Manifests first so the dependency layer is cached until a manifest or the lockfile changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
# Optional build secret "extra_ca": a CA bundle for networks that intercept TLS (corporate proxies).
# It is mounted only for this step and never stored in a layer.
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile

FROM deps AS source
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY apps/web apps/web

FROM source AS web-build
RUN pnpm --filter @collab/web build

FROM node:22-bookworm-slim AS api
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000
WORKDIR /app
COPY --from=source --chown=node:node /app /app
# Never ship a local .env into the image (it is also in .dockerignore).
RUN rm -f apps/api/.env
USER node
WORKDIR /app/apps/api
EXPOSE 4000
# Readiness (database + Redis) is what the orchestrator should wait on.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# SIGTERM -> server.ts closes HTTP/WebSocket connections, the pool and Redis, then exits.
STOPSIGNAL SIGTERM
CMD ["node", "--import", "tsx", "src/server.ts"]

FROM nginx:1.27-alpine AS web
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=web-build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
