# Rewind Local OTel Prep Guides & Opt-In Patch Templates (P0.5)

> [!WARNING]
> **APPLY ONLY AFTER APPROVAL:** Nothing in this directory has been applied to any target repository. All three target repositories (`portfolio`, `better-eng`, `mouthpiece`) remain **read-only and unmodified**. Apply patches only after explicit user approval and after running the git pre-flight sync commands below.

## 1. Master Target Matrix

| Repo | Local Path | Target Branch | Git Sync Status | Opt-In Env / Feature Guard | Dev Port & `:3000` Collision Note | Telemetry Signals | Zero-PII Guardrails |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`portfolio`** | `<path-to-portfolio>` | `main` | `main` == `origin/main` (`03954ff`, 0 behind) | `REWIND_OTEL_ENABLED=1` (`NODE_ENV !== 'production'` for `/otel` proxy) | Next.js defaults to `:3000`, which collides with Grafana `:3000`. Run Next.js with `PORT=3001` (or shift Grafana to `REWIND_GRAFANA_PORT=3005`). | Node OTLP traces (`service.name: 'portfolio'`), Next.js `register()` + `sendMessage` Server Action span | Record ONLY `action.name`, `validation.ok`, `egress.provider`, `email.sent`. **NEVER** record `name`, `email`, `message`, or `RESEND_API_KEY`. |
| **`better-eng`** | `<path-to-better-eng>` | `main` | `main` == `origin/main` (0 behind); currently on `feat/phase0-content-foundation` | Server: `REWIND_OTEL_ENABLED=1` + `tsx --import ./server/otel.ts server.ts`; Browser: `VITE_REWIND_OTEL_ENABLED=1` | Express defaults to `:3000`, which collides with Grafana `:3000`. Run Express with `PORT=3010` (or shift Grafana to `:3005`). | Node OTLP traces + OTLP logs (`service.name: 'better-eng-server'`), Express route templates, browser `tracedApiFetch` -> W3C `traceparent` | Route templates only (`req.route.path`, never raw URL/query). Preserve `server/logger.ts` `redact()`. **NEVER** record prompts, tokens, `Authorization`, `X-Firebase-AppCheck`, or Firestore/SQLite row bodies. |
| **`mouthpiece`** | `<path-to-mouthpiece>` | `main` | Local `main` (`a3c88d8`, v0.6.1) is **57 commits behind** `origin/main` (`210eef9`, v0.6.8); working tree has local edits | Rust compile-time: `--features otel` (default OFF) + runtime `REWIND_OTEL_ENABLED=1`; Browser: `VITE_REWIND_OTEL_ENABLED=1` | Vite `:1420` (Tauri dev) / `:1430` (`dev:mock`). **No `:3000` collision.** | Browser `tracedInvoke` -> W3C `traceparent` via Tauri v2 IPC HTTP headers -> Rust `tracing` `tauri.ipc` span + `applog!` bridge | Keep `LOG_TRANSCRIPTS` **OFF** (`false`) during Rewind capture so `said()` emits `<N chars>` instead of dictated speech; never record clipboard/audio/transcript text. |

---

## 2. Shared Local OTel Collector (`grafana/otel-lgtm`)

All three apps export telemetry to a single local `grafana/otel-lgtm` container (see `ops/otel-lgtm/docker-compose.yml` for the canonical loopback-bound Compose definition):

```bash
# Recommended:
docker compose -f ops/otel-lgtm/docker-compose.yml up -d

# Or via docker run (bound strictly to 127.0.0.1; requires target apps to use PORT=3001 / PORT=3010):
docker run -d --name otel-lgtm \
  -p 127.0.0.1:3000:3000 \
  -p 127.0.0.1:3100:3100 \
  -p 127.0.0.1:3200:3200 \
  -p 127.0.0.1:4317:4317 \
  -p 127.0.0.1:4318:4318 \
  -v otel-lgtm-data:/data \
  grafana/otel-lgtm
```

If you prefer keeping `portfolio` or `better-eng` on `:3000`, map Grafana's host port to `3005` instead:

```bash
REWIND_GRAFANA_PORT=3005 docker compose -f ops/otel-lgtm/docker-compose.yml up -d
```

- **OTLP HTTP Ingestion:** `http://127.0.0.1:4318` (`/v1/traces`, `/v1/logs`)
- **OTLP gRPC Ingestion:** `127.0.0.1:4317`
- **Grafana UI:** `http://127.0.0.1:3000` (or `http://127.0.0.1:3005`, default `admin` / `admin`)
- **Loki API:** `http://127.0.0.1:3100`
- **Tempo API:** `http://127.0.0.1:3200`

---

## 3. Git Pre-Flight Sync Commands (Run Before Applying Any Patches)

Verify every target repository is clean and synced to `origin/main` before applying any template:

### `portfolio` (`<path-to-portfolio>`)
- Current state: `main` == `origin/main` (`03954ff`, 0 commits behind).
```bash
git -C <path-to-portfolio> status
git -C <path-to-portfolio> switch main
git -C <path-to-portfolio> pull --ff-only
```

### `better-eng` (`<path-to-better-eng>`)
- Current state: `main` == `origin/main` (0 commits behind), currently checked out on `feat/phase0-content-foundation`.
```bash
git -C <path-to-better-eng> status
git -C <path-to-better-eng> switch main
git -C <path-to-better-eng> pull --ff-only
```

### `mouthpiece` (`<path-to-mouthpiece>`)
- Current state: local `main` (`a3c88d8`, v0.6.1) is **57 commits behind** `origin/main` (`210eef9`, v0.6.8), and the working tree has local edits.
- **Important:** Inspect and stash or commit local edits cleanly before fast-forwarding `main`.
```bash
git -C <path-to-mouthpiece> status
# If local edits exist, inspect and stash them first:
# git -C <path-to-mouthpiece> stash push -m "pre-otel-prep"
git -C <path-to-mouthpiece> switch main
git -C <path-to-mouthpiece> pull --ff-only
```

---

## 4. Per-Repo Guides & Patch Templates

1. **Portfolio (Next.js 16 App Router):**
   - Guide: [`docs/otel-prep/portfolio.md`](./portfolio.md)
   - Patches: [`docs/otel-prep/patches/portfolio/`](./patches/portfolio/)
2. **Better-Eng (React 19 + Vite 6 + Express 4):**
   - Guide: [`docs/otel-prep/better-eng.md`](./better-eng.md)
   - Patches: [`docs/otel-prep/patches/better-eng/`](./patches/better-eng/)
3. **Mouthpiece (Tauri v2 + React 19 + Vite 7):**
   - Guide: [`docs/otel-prep/mouthpiece.md`](./mouthpiece.md)
   - Patches: [`docs/otel-prep/patches/mouthpiece/`](./patches/mouthpiece/)

---

## 5. Language-Agnostic & Multi-APM Backend Guides

1. **Go Services (`net/http`, Gin, Chi, gRPC, `database/sql`, `slog`):**
   - Guide: [`docs/otel-prep/go.md`](./go.md)
   - Bootstrap template: [`docs/otel-prep/patches/go/otel.go`](./patches/go/otel.go)
2. **Multi-APM Backends & Loopback OTel Collector (Tempo/Loki, Jaeger v2, OTLP File, Datadog, Honeycomb, New Relic, SigNoz, Elastic, AWS ADOT):**
   - Guide: [`docs/otel-prep/apm-backends.md`](./apm-backends.md)
   - Collector configs: [`ops/otel-collector/`](../../ops/otel-collector/) and [`ops/jaeger/`](../../ops/jaeger/)
