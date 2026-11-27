# Winston Centralized Logging & Error Tracker (`logtrack`)

Catch every backend error in your Node.js / Express services, group the duplicates into issues, and send organized logs to one central dashboard: **Better Stack Logtail**, **Sentry**, or the **self-hosted dashboard** that comes with this repo. All three can run at the same time.

**Stack:** JavaScript (Node.js 24 ESM). The project card names Winston and Express, and the tool is a CLI, middleware and a small service, so plain JS with no build step is the simplest choice. Dependencies: `winston`, `express`, `commander`. Storage uses the built-in `node:sqlite`.

![Dashboard overview](docs/dashboard-overview.png)

## What it does

| Layer | What you get |
|---|---|
| **Logger** (`createLoggerFromEnv`) | Winston that handles every error call style (`logger.error(err)`, `('msg', err)`, `('msg', {err})`, child loggers) and stores it as `type/message/stack/code/cause`. Request context (request id, user, route) is added automatically through AsyncLocalStorage. Secrets are redacted (password/token/authorization keys, Bearer tokens, JWTs, API keys, DB connection passwords, card numbers checked with Luhn). Pretty console in dev, JSON in prod, rotating files. |
| **Shipping** | Logtail, Sentry (envelope API, no SDK) and collector transports. They send in batches and retry with backoff (honouring `Retry-After` and `X-Sentry-Rate-Limits`). Failed batches are saved to disk and replayed. The queue has a size limit, and a broken destination never crashes or slows the app. |
| **Sentry quota guard** | A dedupe window per fingerprint, an events-per-minute cap and a sample rate, so a crash loop sends one event instead of 10,000. |
| **Express** | `requestContext` (X-Request-Id), `httpLogger` (`GET /orders/:id 200 34ms`, slow requests flagged), `errorHandler` (logs 5xx with full context, sends the client safe JSON with the request id and hides internals in production). |
| **Crash capture** | `installProcessHandlers` logs and flushes `uncaughtException`, `unhandledRejection` and SIGTERM before the process exits. Without it, the errors that kill a process are lost. |
| **Collector + dashboard** (`logtrack serve`) | Ingest API with tokens, issue grouping (fingerprint = error type + normalized message + top in-app frame), affected users count, regressions, a 24 h chart, endpoint p50/p95 and 5xx rate, log search, request-id tracing and live tail. |
| **Alerts** | Slack, Discord, Teams, Telegram or a signed webhook (n8n/Make/Zapier). Alerts fire only for **new issues**, **regressions** (a resolved issue comes back) and **spikes**, with a cooldown, so the team is not flooded. |
| **Diagnosis** | "Explain this error" gives the likely cause, a fix and a severity. It uses the multi-model AI fallback chain (Gemini → Groq → NVIDIA → OpenRouter → Ollama). A rules engine covering about 20 common Node failures always answers when no AI is available. |
| **Digest** | A daily or weekly report in Markdown, HTML or JSON (top issues, new issues, regressions, failing and slow endpoints, plain-English summary) that can be posted to Slack. |

## Quick start (offline demo, no keys needed)

```bash
npm install
node bin/logtrack.js demo          # open http://localhost:4600
```

The demo starts the dashboard, a fake Slack webhook and two instrumented services: an Express `shop-api` and a `billing-worker` cron job. They produce real failures: a database outage (which triggers a spike alert), payment timeouts, a null-property bug, rate limits, card declines (4xx, not issues) and a slow report endpoint. Use `--once` to run it, write `reports/digest.md` and `reports/digest.html`, and exit.

## Add it to a client's Express app

```js
import { createLoggerFromEnv, requestContext, httpLogger, errorHandler, installProcessHandlers, setUser } from 'winston-error-tracker';

const logger = createLoggerFromEnv();          // SERVICE_NAME, LOGTAIL_SOURCE_TOKEN, SENTRY_DSN, COLLECTOR_URL ...
installProcessHandlers(logger);

app.use(requestContext());
app.use(httpLogger(logger, { slowMs: 1000 }));
app.use((req, _res, next) => { if (req.user) setUser(req.user); next(); });   // after auth
// ... routes ...
app.use(errorHandler(logger));                  // last
```

Anywhere in the code: `logger.error('Charge failed', { err, orderId })`. The request id, user and route are added for you. For background jobs, `traceJob('invoice-sync', fn)` gives every run its own id. Use `logger.flush()` at the end of short-lived scripts or Lambdas. A full example is in [examples/express-app.js](examples/express-app.js).

## Destinations

| Destination | Set | Notes |
|---|---|---|
| Better Stack Logtail | `LOGTAIL_SOURCE_TOKEN` (+ `LOGTAIL_ENDPOINT` = your source's ingesting host) | Level `LOGTAIL_LEVEL` (info). |
| Sentry | `SENTRY_DSN` | Errors only by default; `SENTRY_MAX_PER_MIN`, `SENTRY_DEDUPE_SEC`, `SENTRY_SAMPLE_RATE`. Release and environment are tagged, chained causes are kept, and frames are marked in-app or not. |
| Self-hosted | `COLLECTOR_URL` + `COLLECTOR_TOKEN` | Run `logtrack serve` (or Docker) once per client. `COLLECTOR_LEVEL=http` includes access logs, which feed the latency and 5xx numbers. |
| Files | `LOG_DIR` | `<service>.log` + `<service>.error.log`, rotated by size. |

## CLI

```bash
logtrack init                         # .env from .env.example + integration snippet
logtrack doctor [--send-test] [--ping-ai]   # check config; send a test log/error/alert to every destination
logtrack serve [--port 4600]          # collector + dashboard
logtrack demo [--once]                # offline demo
logtrack issues [--status open|resolved|ignored|all] [--sort count] [--json]
logtrack issue <id>                   # stack, context, recent events, diagnosis
logtrack resolve|ignore|reopen <id...>
logtrack explain <id> [--no-ai] [--force]
logtrack digest [--hours 24] [--format md,html,json] [--out reports] [--send]
logtrack tail [--level warn] [--service api]      # live tail from the collector (SSE)
logtrack tail --file logs/api.log     # pretty-print / follow a local Winston JSON log
logtrack ship old.log --to collector|logtail|sentry|all   # backfill / migrate log files
logtrack prune --days 14
```

Every query command works on the local DB (`--db`) or on a remote collector (`--url https://logs.client.com --password ...`).

## Collector API

| Method | Path | Auth |
|---|---|---|
| POST | `/api/ingest`: `{logs:[...]}`, an array, one object, or NDJSON (max 1000 records) | `Authorization: Bearer <INGEST_TOKENS>` |
| GET | `/api/stats?hours=24&service=`, `/api/logs?level=&q=&requestId=&issueId=&kind=`, `/api/issues?status=&sort=&q=`, `/api/issues/:id`, `/api/services`, `/api/stream` (SSE), `/api/digest?format=md\|html` | Basic (`DASHBOARD_USER`/`DASHBOARD_PASSWORD`) |
| POST | `/api/issues/:id/status` `{status}`, `/api/issues/:id/explain` `{force}`, `/api/alerts/test` | Basic |
| GET | `/health`, `/metrics` (Prometheus) | none / Basic |

Any language can send logs. Python, Go or a log shipper can POST JSON lines to `/api/ingest` using the fields `level, message, timestamp, service, env, requestId, route, status, durationMs, user, error{type,message,stack}`.

## Deploy

```bash
cp .env.example .env    # set INGEST_TOKENS, DASHBOARD_PASSWORD, PUBLIC_URL, alert channel
docker compose up -d --build
```

The image is node:24-alpine, runs as a non-root user under tini, has a HEALTHCHECK on `/health`, and keeps SQLite on a volume. Put it behind HTTPS (Caddy, Nginx or the platform's proxy). Logs older than `RETENTION_DAYS` are removed every 6 hours. One small VPS can serve several of a client's services.

## How it works

```
service A ─┐  Winston + transports (batch, retry, spool)            ┌─> Better Stack Logtail
service B ─┼──────────────────────────────────────────────────────────┼─> Sentry (quota guard)
cron job  ─┘                                                        └─> logtrack collector
                                                                         ├─ SQLite: logs, issues, users
                                                                         ├─ fingerprint → issue (new / regression)
                                                                         ├─ alerts (new, regression, spike, cooldown)
                                                                         ├─ diagnosis (AI chain → rules)
                                                                         └─ dashboard, digest, /metrics, SSE tail
```

- `src/logger.js`: formats (`captureErrors`, `addContext`, `redactFormat`, pretty/json) and `createLogger`.
- `src/transports/`: `batch-http.js` (queue, retry, spool, replay), `logtail.js`, `sentry.js`, `collector.js`.
- `src/express.js`, `src/process.js`, `src/context.js`, `src/redact.js`, `src/fingerprint.js`.
- `src/collector/`: `store.js` (node:sqlite), `server.js`, `alerts.js`, `report.js`, `dashboard.html`.
- `src/insights.js`: rules and AI diagnosis. `src/ai/`: multi-model fallback router.

## Tests

```bash
npm test     # 39 tests, no network or keys: fake Logtail/Sentry/Slack/Telegram servers, real Express apps, CLI end-to-end
```

## Security notes

- Set `INGEST_TOKENS` and `DASHBOARD_PASSWORD` before exposing the collector. `serve` warns if they are missing.
- Redaction runs inside the app, before anything leaves the process. Add client-specific field names with `REDACT_KEYS`. `REDACT_EMAILS=true` masks e-mail addresses for strict GDPR clients.
- In production, 5xx responses show the client only `Internal Server Error` and the request id. Support can paste that id into the dashboard to see the full trace.

License: MIT
