# syntax=docker/dockerfile:1.7
# Images for the Collab Space AI stack. Targets:
#   api  - the Java (Spring Boot) HTTP + WebSocket server; it applies database migrations at startup and
#          runs the notification outbox worker and the AI indexer in the same process
#   web  - the built React app served by nginx, which also proxies /api (and the WebSocket) to the API
# No secrets are baked in: all configuration comes from the environment at run time.

FROM node:22-bookworm-slim AS deps
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app
# Manifests first so the dependency layer is cached until a manifest or the lockfile changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
# Optional build secret "extra_ca": a CA bundle for networks that intercept TLS (corporate proxies).
# It is mounted only for this step and never stored in a layer.
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile

FROM deps AS source
COPY packages/shared packages/shared
COPY apps/web apps/web

FROM source AS web-build
RUN pnpm --filter @collab/web build

FROM maven:3.9-eclipse-temurin-21 AS api-build
WORKDIR /build
COPY backend-java/pom.xml ./
COPY backend-java/src src
# The optional "extra_ca" secret is added to a copy of the JDK trust store for this step only (networks that
# intercept TLS); it is never stored in a layer. The Maven repository is a build cache, not a layer.
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,id=maven-repo,target=/root/.m2/repository \
    if [ -s /run/secrets/extra_ca ]; then \
      cp "$JAVA_HOME/lib/security/cacerts" /tmp/cacerts && \
      keytool -importcert -noprompt -alias extra-ca -file /run/secrets/extra_ca -keystore /tmp/cacerts -storepass changeit && \
      export MAVEN_OPTS="-Djavax.net.ssl.trustStore=/tmp/cacerts"; \
    fi; \
    mvn -B -ntp -q -DskipTests package && cp target/collab-space-api-java-*.jar /build/app.jar

FROM eclipse-temurin:21-jre AS api
# curl is used only by the health check below.
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home /app app
WORKDIR /app
COPY --from=api-build --chown=app:app /build/app.jar app.jar
USER app
ENV HOST=0.0.0.0 PORT=4000 SERVER_SHUTDOWN=graceful
EXPOSE 4000
# Readiness (database + Redis) is what the orchestrator should wait on.
HEALTHCHECK --interval=10s --timeout=3s --start-period=40s --retries=5 \
  CMD curl -sf "http://127.0.0.1:${PORT}/health/ready" > /dev/null || exit 1
# SIGTERM -> Spring finishes in-flight requests, then closes WebSocket rooms, the pool and Redis.
STOPSIGNAL SIGTERM
# Exit on OutOfMemoryError so the container restarts: the Day 7 load test showed a JVM that survives one
# keeps running without its connection acceptor and answers nothing.
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75", "-XX:+ExitOnOutOfMemoryError", "-jar", "/app/app.jar"]

FROM nginx:1.27-alpine AS web
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=web-build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
