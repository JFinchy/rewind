# Local `grafana/otel-lgtm` Stack (`ops/otel-lgtm`)

Single-container local observability hub for Rewind (`Grafana`, `Tempo`, `Loki`, and `OTLP` gRPC/HTTP), bound strictly to `127.0.0.1`.

## Quick Start

```bash
docker compose -f ops/otel-lgtm/docker-compose.yml up -d
```

Exposed loopback-only ports:
- `127.0.0.1:${REWIND_GRAFANA_PORT:-3000}` -> Grafana UI (`admin` / `admin`)
- `127.0.0.1:3100` -> Loki HTTP API
- `127.0.0.1:3200` -> Tempo HTTP API
- `127.0.0.1:4317` -> OTLP gRPC ingestion
- `127.0.0.1:4318` -> OTLP HTTP ingestion (`/v1/traces`, `/v1/logs`, `/v1/metrics`)

## Avoiding Port 3000 Collisions

Because Next.js (`portfolio`) and Express (`better-eng`) commonly default to port `3000`, avoid collisions using either option:

1. Move Grafana to another loopback port:
   ```bash
   REWIND_GRAFANA_PORT=3005 docker compose -f ops/otel-lgtm/docker-compose.yml up -d
   ```
2. Or keep Grafana on `3000` and run the target app on a non-colliding port (e.g., `PORT=3001` for `portfolio` or `PORT=3010` for `better-eng`).

## Smoke Check

Verify Grafana, Tempo, Loki, and end-to-end zero-PII OTLP/HTTP trace ingestion:

```bash
node ops/otel-lgtm/verify-otel-lgtm.mjs
```

If Grafana is running on an alternate port:

```bash
REWIND_GRAFANA_PORT=3005 node ops/otel-lgtm/verify-otel-lgtm.mjs
```

## Query Endpoints: Direct APIs vs. Grafana Datasource Proxy

Rewind adapters query Tempo and Loki directly over loopback by default:
- **Direct Tempo API:** `http://127.0.0.1:3200` (e.g., `GET /ready`, `GET /api/traces/<traceId>`)
- **Direct Loki API:** `http://127.0.0.1:3100` (e.g., `GET /ready`, `GET /loki/api/v1/query_range`)

If you prefer querying through Grafana's authenticated datasource proxy instead:
- **Grafana Datasource Proxy:** `http://127.0.0.1:${REWIND_GRAFANA_PORT:-3000}/api/datasources/proxy/uid/<datasource-uid>/...`

## Teardown

Stop the container while preserving stored telemetry in the `otel-lgtm-data` volume:

```bash
docker compose -f ops/otel-lgtm/docker-compose.yml down
```

Stop the container and delete all stored traces, logs, and metrics (`otel-lgtm-data`):

```bash
docker compose -f ops/otel-lgtm/docker-compose.yml down -v
```
