# Deployment — LogicForge

Status: local development, Docker, and two public deployment paths are all supported.
The live serverless deployment is Vercel; `render.yaml` provides a one-click Render
Blueprint; `Dockerfile.full` covers any container host.

## Prerequisites

- Python ≥ 3.12 (developed on 3.13.5)
- Node ≥ 20 (developed on v24.15.0) — for the web workspace

## Backend (API)

```bash
python -m venv .venv
source .venv/Scripts/activate          # Windows Git Bash
pip install -r requirements.txt
pip install -e .
uvicorn logicforge_api.main:app --reload --port 8000
```

Health check: `GET http://127.0.0.1:8000/api/health`

Persistence is a local SQLite file (`logicforge.db`, created on first write;
WAL mode, stdlib-only).

## Frontend (web workspace)

```bash
cd apps/web
npm install
npm run dev        # dev server (proxies /api to :8000)
npm run build      # production build (tsc + vite) — output apps/web/dist
```

## CI (GitHub Actions)

`.github/workflows/ci.yml` runs on push/PR:
1. Python job: install → `ruff check .` → `mypy --strict` (12 engines + api) →
   `pytest --cov --cov-fail-under=90` → engine boundary validation → live API probe.
2. Web job: `npm ci` → `npm run build`.
3. Security job: `pip-audit` (Python deps) + `npm audit --omit=dev`.
4. E2E job: single-origin stack on :8000 → Playwright chromium suite.
5. Docker job: build `Dockerfile.full` → smoke test (health + UI over HTTP).

## Docker (single origin)

```bash
docker compose up --build
# → http://localhost:8000 serves both the UI and the API
```

- `Dockerfile.full`: Node stage builds the frontend (`npm ci + tsc + vite`), then a
  Python 3.12 slim stage runs uvicorn serving `apps/web/dist` and the API together.
- `docker-compose.yml`: one service, health check on `/api/health`.

## Vercel (serverless, live)

`api/index.py` + `vercel.json` deploy the FastAPI app as a single serverless function
that also serves the built UI. `vercel.json` runs the locked frontend build before
packaging (`SERVE_WEB_DIST` and `includeFiles` bundle the engines, API, and dist).
`LOGICFORGE_DB` is deliberately routed to `/tmp/logicforce.db` on Vercel so project
routes can run during a warm invocation. Serverless instances have no persistent,
shared disk: SQLite writes are ephemeral across cold starts and must not be used for
durable or multi-instance project storage.

## Render (Blueprint)

`render.yaml` defines one web service from `Dockerfile.full` with a
`/api/health` check. In Render: New → Blueprint → pick the repo → Deploy.

## Production readiness checklist (added Phase 6)

The deterministic engine routes are stateless, but the optional SQLite persistence
layer is process-local. The items below are the remaining steps between this repo
and a shared deployment:

1. **Process model** — keep SQLite deployments to one process, or replace it with a
   shared datastore before adding workers/instances. Pure simulation and verification
   routes may scale independently only when persistence is not in use.
2. **TLS** — terminate HTTPS at your reverse proxy (Caddy/nginx/cloud LB), or use
   the platform's built-in TLS (Vercel and Render both provide it automatically).
3. **Monitoring** — every response now carries `X-Process-Time-Ms` and
   `X-API-Version`; scrape them (or add Prometheus middleware) and alert on the
   `/api/health` endpoint. Uvicorn logs to stdout in Docker — ship to your log sink.
4. **Resource limits** — set CPU/memory caps for the container in your runtime
   (compose `mem_limit` / Render plan), sized for your worker count.
5. **Restart policy** — the compose service uses `restart: unless-stopped`.
6. **Auth** — reads are open; writes are gated by an optional bearer token
   (`LOGICFORGE_AUTH_TOKEN`). Set it before exposing writes beyond a trusted
   network. Multi-user auth/multi-tenancy remains out of scope (see
   `docs/ENGINEERING_DECISIONS.md` D5).
7. **AI keys** — `LOGICFORGE_AI_API_KEY` may be set as a server-side default for
   the chat layer; per-user browser keys still take precedence. Never commit keys.

## Hardening defaults (Phase 2 — security & backend hardening)

The API ships with the OWASP API Top 10 controls enabled by default:

- **Rate limits** (per client IP, in-memory sliding window): 240 req/min global,
  30 req/min on `/api/assistant/*` (which triggers upstream work). 429 responses
  carry `Retry-After`. Tune or disable with `LOGICFORGE_RATE_LIMIT` and
  `LOGICFORGE_ASSISTANT_RATE_LIMIT` (a value of `off` disables).
- **Body-size cap**: requests over 1 MiB are rejected with 413
  (`LOGICFORGE_MAX_BODY_BYTES` to tune).
- **Global error handler**: unhandled exceptions return a generic 500 envelope —
  no stack traces or internals leak to clients.
- **BYOK hardening**: provider URLs must be https to a **public** host —
  loopback/private/reserved literals and resolved addresses are rejected
  (DNS-rebinding defense), redirects are not followed, the key is never echoed
  or stored, and every generative response carries provenance
  (`data.grounded_router_ran`) showing the grounded router ran first.
