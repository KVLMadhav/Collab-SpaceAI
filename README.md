<div align="center">

# Collab Space AI

[![CI](https://github.com/KVLMadhav/collab-spaceai/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KVLMadhav/collab-spaceai/actions/workflows/ci.yml)
![Java](https://img.shields.io/badge/Java-21-b07219)
![Spring Boot](https://img.shields.io/badge/Spring%20Boot-3.5-6db33f)
![JavaScript](https://img.shields.io/badge/JavaScript-React%2019-f1e05a)

[Run it](#run-it-in-three-commands) · [Measured results](#measured-results) · [Decisions](#key-decisions-and-what-they-cost) · [Limitations](#limitations) · [Demo script](#three-minute-demo) · [All docs](#documentation)

</div>

Teams keep plans, tables and tasks in different tools, and lose edits when two people change the same thing.
This workspace merges live edits from several people and confirms an edit only after it is in the database.
Its assistant answers from what the asker is allowed to read, and shows the source of every statement.

**Live URL:** none. There is no public demo for now, so run it locally with the three commands below. The project has never been
deployed ([options and cost](docs/deployment.md#choosing-a-host)).

[![Two people edit, the server is killed, nothing is lost](docs/demo/poster.png)](docs/demo/demo.mp4)

**[Watch the 43-second demo](docs/demo/demo.mp4)**: two real browsers and the real containers. The server is killed while Ann types.
Recorded without cuts by [a script](apps/web/e2e/record-demo.mjs).

| Two people editing live                                            | Answer with a checked source (test provider, not a real model) |
| ------------------------------------------------------------------ | -------------------------------------------------------------- |
| ![Live co-editing with presence](docs/screenshots/live-collab.png) | ![Assistant with cited source](docs/screenshots/assistant.png) |

## Architecture

```mermaid
flowchart LR
  B[React + Yjs<br/>JavaScript] -->|HTTPS, WebSocket| N[nginx<br/>strict CSP]
  N --> API[Spring Boot, Java 21<br/>Policy.authorize on every request<br/>live rooms · outbox worker · indexer]
  API --> PG[(PostgreSQL 16<br/>content, edit log, outbox,<br/>full text + vectors)]
  API <--> RD[(Redis 7<br/>relay between instances,<br/>rate limits, presence)]
  API -.optional.-> OL[Ollama<br/>local embeddings]
  API -.optional.-> LLM[Claude API]
  P[Prometheus · Alertmanager · Grafana] -->|/metrics| API
```

The server has its own Java implementation of the Yjs update format, checked against documents recorded from the
real library. More diagrams: [docs/architecture.md](docs/architecture.md).

## Run it in three commands

Needs Docker with Compose v2, and `openssl`.

```bash
git clone https://github.com/KVLMadhav/Collab-SpaceAI.git && cd Collab-SpaceAI
export JWT_SECRET=$(openssl rand -hex 32)
docker compose --profile app up -d --build --wait
```

Open <http://localhost:8080> and create an account. For a filled demo team (needs Node 22), run
`SEED_BASE=http://localhost:8080 node scripts/seed-demo.mjs` and sign in as `ann@demo.local` with
`demo password 123`. Development setup, tests and troubleshooting: [docs/development.md](docs/development.md).

## Measured results

Everything ran on one shared 4-vCPU machine together with the database and the load generator. These are checks of
correctness under load, **not capacity figures**.

| What                                                   | Result                                                                            | Evidence                                                                       |
| ------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 1000 WebSockets in 100 rooms, 10 load processes        | 507,546 of 507,546 edits delivered, 100 of 100 rooms converged, p95 104 to 204 ms | [day7-java-realtime.json](docs/measurements/day7-java-realtime.json)           |
| API killed with SIGKILL 10 times while two people type | 0 acknowledged edits lost, 3 of 3 runs                                            | [crash-recovery-10-rounds.txt](docs/measurements/crash-recovery-10-rounds.txt) |
| REST with 251 sheets                                   | p95: list 28 ms, save 14 ms, search 35 ms                                         | [day7-java-bench.json](docs/measurements/day7-java-bench.json)                 |
| Automated tests                                        | 234 Java (real PostgreSQL and Redis), 87 JavaScript                               | [checks-2026-12-25.txt](docs/measurements/checks-2026-12-25.txt)               |
| Two browsers through HTTPS on the single-server setup  | converged; 17 views, 0 axe-core violations                                        | [https-stack-two-browsers.txt](docs/measurements/https-stack-two-browsers.txt) |
| Alert after stopping the API                           | `ApiInstanceDown` reached a local webhook 2 min 24 s after the stop               | [alert-delivery.txt](docs/measurements/alert-delivery.txt)                     |

### Evaluation

| Set                                    | What it measures          | Provider                     | Result                                    | Status                                                                                             |
| -------------------------------------- | ------------------------- | ---------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Pilot, 16 questions, seen while tuning | Retrieval, old embeddings | `fake-hash-256`              | recall@5 0.563, MRR@10 0.469              | [saved run](docs/measurements/retrieval-pilot.json)                                                |
| Pilot, 16 questions, seen while tuning | Retrieval, new embeddings | `nomic-embed-text` in Ollama | recall@5 0.938, MRR@10 0.884              | [saved run](docs/measurements/retrieval-pilot.json)                                                |
| 30 questions by the project owner      | Retrieval, old and new    | both                         |                                           | **NOT TESTED**: questions not written yet ([format](docs/evaluation/README.md))                    |
| 15 assistant cases                     | Sources and refusals      | fake, rule-based             | 16 of 16 citations valid, 4 of 4 refusals | proves the checks around the model, not a model ([saved run](docs/measurements/ai-eval-fake.json)) |
| 15 assistant cases                     | Sources and refusals      | Claude                       |                                           | **NOT TESTED**: paid run not approved yet                                                          |

## Key decisions and what they cost

| Decision                                                                                            | Why                                                                              | Price                                                                                                           |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Optimistic locking** for REST saves: a save names the version it is based on, an old one gets 409 | No lock is held while a person thinks, and nobody's work is overwritten silently | The client must reload and retry. Live typing uses CRDT merging instead                                         |
| **Redis relay** between API instances                                                               | Two people on different servers see each other's edits at once                   | One more dependency. Correctness does not rely on it: every update is also in PostgreSQL                        |
| **Write batching**: edits wait up to 100 ms and are stored as one row                               | Far fewer writes while people type                                               | "Saved" appears about 0.1 s later. A crash loses only edits that were never confirmed, and browsers resend them |
| **404 for outsiders**, never 403                                                                    | A 403 would confirm that a guessed id exists                                     | Harder to debug: a missing sheet and a missing right look the same                                              |
| **Rate limiter fails closed** when Redis is down                                                    | An outage must not allow unlimited password guessing                             | Redis down means the REST API answers 503                                                                       |
| **Vectors in a plain array column**, compared one by one                                            | No extension to install; permissions and search in one SQL query                 | Slows down as a workspace grows. An index (pgvector) is the next step                                           |

## Limitations

- **Never deployed.** Terraform is validated and the single-server setup ran locally with HTTPS. No public URL exists.
- **No real model was called.** The Claude request is tested against a local stub only.
- **Real embeddings are measured on a small pilot set** that was also used to choose a threshold.
- **Alerts reached a local receiver, not a person.** There is no on-call rotation and no tracing.
- **Deleting an account keeps text typed into shared sheets**, and there are no retention jobs. Not a claim of GDPR
  compliance ([details](docs/data-lifecycle.md)).
- **No external security review** and no screen-reader test. Accessibility checks are automated only.
- **Spring Boot 3.5 gets no more free fixes.** CI scans every library for known vulnerabilities. Ten open advisories have
  no free fix in the release lines used here; each concerns a feature this code does not use ([reasons and expiry](osv-scanner.toml)).
- **Load numbers come from one machine.**

What may and may not be claimed: [docs/portfolio-claims.md](docs/portfolio-claims.md).

## Three-minute demo

Start with the seeded team. Open one normal and one private browser window.

| Time | Do                                                                                            | Say                                                                                              |
| ---- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 0:00 | Sign in as `ann@demo.local` and `ben@demo.local`, open the same text sheet                    | "Two people, one document. The cursor names come from the server, so nobody can pretend."        |
| 0:30 | Type in the same paragraph in both windows                                                    | "A CRDT merges both edits. The word saved appears after the commit, not before."                 |
| 1:00 | `docker compose kill -s KILL api`, keep typing, then `docker compose --profile app up -d api` | "The server is gone. Confirmed edits are in PostgreSQL, the others are resent from the browser." |
| 1:45 | Open **History**, restore an old version                                                      | "Restoring adds a revision. The database refuses to change old ones."                            |
| 2:10 | Ask the assistant something from a sheet, then something that is nowhere                      | "Permissions are part of the search query. Without evidence it says so. This is a test model."   |
| 2:40 | Open `/w/<random id>`                                                                         | "404, the same as for a workspace that exists but is not mine."                                  |

## Documentation

| Read                                                                                                                                                                                                                                      | For                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| [Interview defense](docs/interview-defense.md)                                                                                                                                                                                            | Ten hard questions with short answers and files |
| [Progress](docs/progress.md) · [Verification](docs/final-verification-report.md) · [Claim audit](docs/claim-audit.md)                                                                                                                     | What was checked, with PASS, FAIL or NOT TESTED |
| [Architecture](docs/architecture.md) · [Java backend](backend-java/README.md) · [Development](docs/development.md)                                                                                                                        | How it works and how to work on it              |
| [Threat model](docs/threat-model.md) · [Data lifecycle](docs/data-lifecycle.md)                                                                                                                                                           | Attacks, controls, export and deletion          |
| [Observability](docs/observability.md) · [Deployment](docs/deployment.md)                                                                                                                                                                 | Metrics, alerts, runbook, hosting               |
| [Evaluation](docs/evaluation/README.md)                                                                                                                                                                                                   | Question format, metrics and cost               |
| [Rules for contributors](AGENTS.md) · Daily reports [1](docs/day-1-report.md) [2](docs/day-2-report.md) [3](docs/day-3-report.md) [4](docs/day-4-report.md) [5](docs/day-5-report.md) [6](docs/day-6-report.md) [7](docs/day-7-report.md) | History                                         |
