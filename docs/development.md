# Development

The short version is in the [README](../README.md).

## Containers

Needs Docker with Compose v2. Nothing secret is committed: you supply the JWT secret.

```bash
export JWT_SECRET=$(openssl rand -hex 32)
docker compose --profile app up -d --build --wait   # postgres, redis, api (Java), web
SEED_BASE=http://localhost:8080 node scripts/seed-demo.mjs   # optional demo data (needs Node 22 on the host)
open http://localhost:8080                             # sign in as ann@demo.local / "demo password 123"
docker compose --profile app logs -f api               # logs
docker compose --profile app down                      # stop (data kept in the pgdata/redisdata volumes)
docker compose --profile app down -v                   # stop and RESET all data
```

Port clashes with a local PostgreSQL/Redis: `PG_PORT=55432 REDIS_PORT=56379 docker compose ...`. Behind a
TLS-intercepting proxy, pass its CA for the image build: `EXTRA_CA_CERT=/path/ca.pem docker compose ... --build`; the file must hold one certificate.
The containers use Secure cookies; browsers accept those on `http://localhost` only, so any other host needs
HTTPS in front.

## Without containers

Prerequisites: Java 21 and Maven 3.9+, Node 22+ and pnpm 10 (`corepack enable`), PostgreSQL 16 and Redis 7.

```bash
pnpm install
# Option A: data services in containers (needs Docker)
docker compose up -d postgres redis
# Option B: local services. Create role "collab" (password collab_local_dev) and database collab_space.

cp backend-java/.env.example backend-java/.env    # then set JWT_SECRET to a long random string
set -a && . backend-java/.env && set +a
pnpm format:check && pnpm lint && pnpm test && pnpm build   # JavaScript checks
pnpm test:java                                    # Java tests (Docker for Testcontainers, see backend-java/README.md)

pnpm dev:api                                      # Java API on http://127.0.0.1:4000 (migrates the database at startup)
pnpm dev:web                                      # http://localhost:5173 (proxies /api to the API)
pnpm seed:demo                                    # optional: demo team with all five sheet types (needs dev:api)
# browser checks, with dev:web running, Chrome installed and the jar built (cd backend-java && mvn -DskipTests package):
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e        # Day 1 flow (needs dev:api)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day2   # editors, history, restore, focus view (needs dev:api)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day3   # two users, live editing (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day4   # comments, mentions, notifications, invitations (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day5   # assistant: cited answer, refusal, task confirmation (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day6   # main two-user workflow + axe-core accessibility scans (starts its own API)
pnpm eval:ai                                      # AI evaluation set with the fake providers (Java)
node apps/web/scripts/load-collab.mjs             # small WebSocket load check against dev:api
```

## Backup, restore and reset

```bash
pg_dump --format=custom --no-owner postgres://collab:collab_local_dev@localhost:5432/collab_space > collab-$(date +%F).dump
createdb collab_space_restore && pg_restore --no-owner -d postgres://collab:collab_local_dev@localhost:5432/collab_space_restore collab-YYYY-MM-DD.dump
docker compose --profile app down -v                                   # reset the container stack
dropdb collab_space && createdb collab_space                           # reset a local database (the API migrates it at startup)
```

Cloud backups (Cloud SQL point-in-time recovery) and rollback: [`deployment.md`](deployment.md).

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request: format and lint; web and
shared tests plus the production build; the Java tests against PostgreSQL and Redis (Testcontainers) with
the AI evaluation set; the Day 3 to Day 6 browser workflows against the Java backend; the container stack
(`docker compose --profile app up --wait`); and Terraform validation. Failure evidence (Playwright traces,
screenshots, logs) is uploaded when a browser job fails.

## Repository layout

```
backend-java/                 Java 21 / Spring Boot API (the only backend)
  src/main/java/com/collabspace/
    identity                  signup, login, refresh rotation, logout, Argon2id, JWT cookies
    workspace                 workspaces, members, Policy.java (the one authorization layer)
    sheets                    catalog, validated content, optimistic concurrency, revisions, restore, links
    collab                    WebSocket rooms, Java Yjs engine (collab/yjs), presence, persistence, epochs
    discussion                comment threads, mentions, resolve, assignment history
    notification              outbox, worker (retry/backoff/dead letter), inbox, SSE stream
    lifecycle                 account deletion, workspace export
    ai                        indexer, permission-filtered hybrid search, assistant, fake + real providers
    audit, health, ratelimit, common
  src/main/resources/db/migration   SQL migrations (Flyway)
  src/test/java               JUnit tests against real PostgreSQL and Redis
apps/web/                     React app in JavaScript: pages, editors for all five types, history,
                              comments, notifications, assistant; e2e/ browser workflows; scripts/load-collab.mjs
packages/shared/src           roles + permission table, sheet content schemas, API contracts,
                              collab/ (CRDT document layout, wire protocol, convergence tests)
deploy/gcp                    Terraform for Cloud Run + Cloud SQL + Memorystore (validated, not applied)
docker/                       nginx config and security headers for the web image
```

## Troubleshooting

| Symptom                                                     | Cause and fix                                                                                                                                   |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| API exits at start mentioning `JWT_SECRET`                  | Set `JWT_SECRET` to 32+ characters                                                                                                              |
| API exits at start with a Flyway validation error           | An existing migration file was edited. Restore it and add a new numbered migration instead                                                      |
| `port is already allocated` from compose                    | Local PostgreSQL/Redis on 5432/6379: `PG_PORT=55432 REDIS_PORT=56379 docker compose ...`                                                        |
| `Pool overlaps with other one on this address space` | Another copy of this project still has its Docker network: run `docker compose --profile app down` there |
| Image build fails with TLS errors behind a corporate proxy  | `EXTRA_CA_CERT=/path/ca.pem docker compose ... --build`; the file must hold one certificate                                                                                         |
| Signed in, but every request is 401 on a non-localhost host | Secure cookies need HTTPS; put TLS in front, or use `http://localhost`                                                                          |
| `/health/ready` is 503                                      | It names the dependency: `{"checks":{"database":"ok","redis":"unavailable"}}`. While Redis is down all REST requests fail closed (rate limiter) |
| Everyone gets rate limited behind a proxy                   | Set `SERVER_FORWARD_HEADERS_STRATEGY=native` and `SERVER_TOMCAT_REMOTEIP_INTERNAL_PROXIES` to your proxy's exact address (the containers do)    |
| Browser check fails with `csp violation`                    | New code used an inline `<style>`/`style` element or `eval`; see `apps/web/src/useDynamicCss.js`                                                |
