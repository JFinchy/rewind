# OTel Prep Guide — `better-eng`

> [!WARNING]
> **Apply only after approval.** These templates live in Rewind under `docs/otel-prep/patches/better-eng/` and have NOT been applied to `/Users/jacobfinch/orca/better-eng`.

## 1. Target Repo Facts
- **Path:** `/Users/jacobfinch/orca/better-eng`
- **Git Status:** `main` == `origin/main` (0 commits behind), currently checked out on `feat/phase0-content-foundation`
- **Stack:** React `19.0.0` + Vite `6.2.0` + Express `4.21.2` (`tsx server.ts` embeds `vite.middlewares` in dev), TypeScript `~5.8.2`
- **Key Files:**
  - `server.ts` — Express server + middleware registration (`requestLogger`, `applySecurity`, `/healthz`, `app.use("/api", requireUser, appCheckGuard)`, `PORT = Number(process.env.PORT) || 3000`)
  - `server/logger.ts` — structured JSON logger (`parseCloudTrace`, `redact`)
  - `server/telemetry.ts` — `aiTelemetry` + `usageHandler` (`AsyncLocalStorage` token/cost accounting)
  - `server/security.ts` — Helmet + CSP (`off` in dev, `enforce` in prod)
  - `src/lib/api.ts` — `apiFetch()` adding `X-EngPrep-Client: 1`, Firebase `Authorization`, and `X-Firebase-AppCheck`

---

## 2. Git Pre-Flight & Package Install

Run in `/Users/jacobfinch/orca/better-eng` after approval:

```bash
git status
git switch main
git pull --ff-only

npm install --save-dev \
  @opentelemetry/api \
  @opentelemetry/sdk-node \
  @opentelemetry/auto-instrumentations-node \
  @opentelemetry/exporter-trace-otlp-http \
  @opentelemetry/exporter-logs-otlp-http \
  @opentelemetry/sdk-logs \
  @opentelemetry/sdk-trace-web \
  @opentelemetry/resources
```

---

## 3. Apply Patch Templates

1. **Copy server bootstrap (`server/otel.ts`):**
   ```bash
   cp docs/otel-prep/patches/better-eng/server/otel.ts \
      /Users/jacobfinch/orca/better-eng/server/otel.ts
   ```
   - Loaded via `tsx --import ./server/otel.ts server.ts` so OTel hooks load before Express/HTTP imports.
   - Inert unless `REWIND_OTEL_ENABLED=1`.
   - Exports OTLP HTTP traces (`/v1/traces`) and OTLP HTTP logs (`/v1/logs`) under `service.name: 'better-eng-server'`.

2. **Copy Express OTLP proxy & route span middleware (`server/otelMiddleware.ts`):**
   ```bash
   cp docs/otel-prep/patches/better-eng/server/otelMiddleware.ts \
      /Users/jacobfinch/orca/better-eng/server/otelMiddleware.ts
   ```

3. **Mount in `server.ts` (CRITICAL MOUNT ORDER):**
   In `startServer()` inside `/Users/jacobfinch/orca/better-eng/server.ts`, mount `mountOtelProxy(app)` and `otelRouteMiddleware` **BEFORE** `app.use("/api", requireUser, appCheckGuard)`:

   ```ts
   import { mountOtelProxy, otelRouteMiddleware } from "./server/otelMiddleware";

   async function startServer() {
     const app = express();
     const PORT = Number(process.env.PORT) || 3000;

     app.use(otelRouteMiddleware); // wraps /api requests in SERVER spans (after context extraction)
     app.use(requestLogger);
     applySecurity(app);

     // Dev-only browser OTLP proxy BEFORE /api auth & body parsers:
     mountOtelProxy(app);

     app.get("/healthz", (_req, res) => {
       res.status(200).json({ ok: true });
     });

     // ... existing express.json() parsers ...

     // Auth & App Check gate:
     app.use("/api", requireUser, appCheckGuard);
   ```
   - **Why `mountOtelProxy(app)` must come before `/api` auth:** browser spans POST to `/otel/v1/traces` without `X-EngPrep-Client` or Firebase ID tokens; mounting before `/api` avoids 401/403 rejections and preserves `server/auth.ts` unaltered.
   - **Why `otelRouteMiddleware` stays zero-PII:** it computes `route` inside `res.on('finish')` using `req.route?.path ? `${req.baseUrl}${req.route.path}` : req.baseUrl || '(unmatched)'` and reads `Boolean(req.isLocalUser)` after `requireUser` has run.

4. **Update `server/logger.ts` for W3C `traceparent` + OTel span correlation:**
   - Merge `parseTraceparent()` and `trace.getActiveSpan()` correlation from [`patches/better-eng/server/logger.traceparent.snippet.ts`](./patches/better-eng/server/logger.traceparent.snippet.ts) into `server/logger.ts`.
   - Keeps `redact()` and `scrubString()` in place on every log entry.

5. **Copy browser tracer & `tracedApiFetch` (`src/lib/otelClient.ts`):**
   ```bash
   cp docs/otel-prep/patches/better-eng/src/lib/otelClient.ts \
      /Users/jacobfinch/orca/better-eng/src/lib/otelClient.ts
   ```
   - Guarded by `import.meta.env.VITE_REWIND_OTEL_ENABLED === '1'`.
   - Use `tracedApiFetch(...)` in place of `apiFetch(...)` (or call it from test/interactive entry points) to emit browser spans to `/otel/v1/traces` and inject W3C `traceparent` into `/api/*` requests.

---

## 4. Zero-PII Rules

- **NEVER** record `Authorization`, `X-Firebase-AppCheck`, raw query strings, prompt text (`params.contents`, `messages`, `systemInstruction`), or Firestore/SQLite row bodies in spans or logs.
- Always keep `server/logger.ts` `redact()` active.
- `otelRouteMiddleware` records ONLY HTTP method, matched Express route template (`http.route`), HTTP status code, and `auth.local_mode` (`boolean`).

---

## 5. Running Without `:3000` Port Collision

Express defaults to `PORT=3000`, which collides with Grafana's UI port (`3000`) in `grafana/otel-lgtm`. Run `better-eng` on `PORT=3010`:

```bash
PORT=3010 \
REWIND_OTEL_ENABLED=1 \
VITE_REWIND_OTEL_ENABLED=1 \
npx tsx --import ./server/otel.ts server.ts
```

1. Open `http://127.0.0.1:3010` in the browser (Local Mode works automatically on `127.0.0.1` / `localhost`).
2. Trigger any `/api/*` call (e.g., `/api/content` or `/api/jobs`) via `tracedApiFetch`.
3. Inspect the linked `better-eng-web` -> `better-eng-server` distributed trace in Grafana Tempo (`http://127.0.0.1:3000`) and correlated `traceId`/`spanId` logs in Loki.
