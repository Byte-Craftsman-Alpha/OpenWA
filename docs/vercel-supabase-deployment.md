# OpenWA on Vercel (Free Tier) + Supabase Postgres

This fork patches OpenWA so the full **NestJS API + React Dashboard** runs on **Vercel Functions (Fluid Compute)** backed by **Supabase PostgreSQL** — without compromising any existing OpenWA feature (Docker, SQLite, `whatsapp-web.js`, `baileys`, local/S3 storage, plugins, webhooks, or MCP).

## Architecture

| Component | Where it runs | Role |
| --- | --- | --- |
| **API + Dashboard** | Vercel Functions (`api/index.ts` → `dist/serverless.js`) | Full OpenWA REST API, Swagger (`/api/docs`), CSP-nonce-protected React dashboard, API keys, webhooks, automation, search, stats, MCP, and `/api/worker/*` command bridge |
| **Database + Auth State** | Supabase PostgreSQL (`DATABASE_URL`) | Both `main` (auth/audit/browser sessions) and `data` (sessions/messages/webhooks/templates) databases, plus `openwa_baileys_auth` for persistent Signal credentials |
| **WhatsApp Engine Worker** | Vercel Daemon (`worker/Dockerfile`, `1Gi`) *or* any Docker host | Lightweight `@whiskeysockets/baileys` container (no Chromium) maintaining live WhatsApp WebSockets, executing `openwa_worker_commands`, storing messages, and dispatching signed webhooks |

> **Important Hobby (Free Tier) Quota Note**
> Vercel Daemons (Public Beta) include **420 GB-hours/month** of Provisioned Memory and **5 Active CPU-hours/month** on the Hobby plan.
> - At the minimum `1Gi` instance size, a continuously running daemon consumes ~720 GB-hours/month, so Vercel will pause it after **~17.5 days/month** until the 1st of the next month (UTC).
> - To run **24/7 all 30 days/month** for free, set `"instances": {}` under `daemons.baileys-worker` in `vercel.json` and run the exact same `worker/` container on any always-free Docker host (Oracle Cloud Always Free, local machine, etc.) pointing at the same `DATABASE_URL`.

## Environment Variables (Vercel)

| Variable | Required | Value / Notes |
| --- | --- | --- |
| `NODE_ENV` | Yes | `production` |
| `DATABASE_URL` | Yes | Supabase **Session Pooler** URI (`postgresql://postgres.<ref>:<pass>@aws-0-<region>.pooler.supabase.com:5432/postgres`). Session pooler supports IPv4 + `pg_advisory_lock`. |
| `API_MASTER_KEY` | Yes | At least 32 random chars (e.g. `owa_k1_<64 hex chars>`). |
| `API_KEY_PEPPER` | Recommended | Random secret for HMAC hashing of stored API keys. |
| `ENGINE_TYPE` | Yes | `baileys` (defaulted automatically when `VERCEL=1`). |
| `BAILEYS_AUTH_STORE` | Yes | `postgres` (defaulted automatically when `VERCEL=1` with Postgres). |
| `PUPPETEER_SKIP_DOWNLOAD` | Yes | `true` (avoids downloading Chromium during Vercel builds). |
| `ENABLE_SWAGGER` | Optional | `true` to expose `/api/docs` in production. |
| `CORS_ORIGINS` | Optional | Comma-separated origins if using an external frontend. |
| `DATABASE_SKIP_ADVISORY_LOCK` | Optional | Only set `true` if connecting via PgBouncer transaction pooler (port `6543`). |

## Pairing & Sending via the Worker Bridge API

1. Create a session in the Dashboard or via `POST /api/sessions`.
2. Start it on the daemon:
   ```bash
   curl -X POST https://<your-app>.vercel.app/api/worker/commands \
     -H "X-API-Key: $API_MASTER_KEY" \
     -H "Content-Type: application/json" \
     -d '{"type":"start_session","sessionId":"<session-uuid>"}'
   ```
3. Poll the command result (`GET /api/worker/commands/<id>`) or check the session's `config.lastQr` in the database/API to scan the QR code (or enqueue `request_pairing_code` with `{"phone":"<countrycode+number>"}`).
4. Send a message:
   ```bash
   curl -X POST https://<your-app>.vercel.app/api/worker/commands \
     -H "X-API-Key: $API_MASTER_KEY" \
     -H "Content-Type: application/json" \
     -d '{"type":"send_text","sessionId":"<session-uuid>","payload":{"to":"15551234567","text":"Hello from OpenWA!"}}'
   ```
5. Check worker health & queue depth: `GET /api/worker/status`.

## Running the Worker Outside Vercel (24/7 Free Option)

```bash
cd worker
docker build -t openwa-baileys-worker .
docker run -d --restart unless-stopped \
  -e DATABASE_URL="postgresql://postgres.<ref>:<pass>@aws-0-<region>.pooler.supabase.com:5432/postgres" \
  -p 8080:8080 \
  openwa-baileys-worker
```
