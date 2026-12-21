# Multi-APM Backend & OTel Collector Guide

Rewind's core engine (`@rewind/evidence-engine`) consumes normalized, masked `NormalizedTrace` and `TelemetryLog` contracts—decoupled from any specific APM vendor. Choose any supported backend below or route telemetry through Rewind's loopback OTel Collector.

---

## 1. Supported APM & Telemetry Backends

| Backend | Adapter Package | Local Docker Compose | Workbench CLI / Query Mechanism | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Grafana Tempo & Loki (`otel-lgtm`)** | `@rewind/adapter-tempo`, `@rewind/adapter-loki` | `ops/otel-lgtm/docker-compose.yml` | `--tempo http://127.0.0.1:3200 --loki http://127.0.0.1:3100` | Default v1 reference stack (Grafana `:3000`, OTLP `:4317`/`:4318`). |
| **Jaeger v2** | `@rewind/adapter-jaeger` | `ops/jaeger/docker-compose.yml` | `--jaeger http://127.0.0.1:16686` | All-in-one Jaeger v2 UI & Query REST API (`:16686`) + OTLP (`:4317`/`:4318`). |
| **OTLP File (JSON / JSONL)** | `@rewind/adapter-otlp-file` | `ops/otel-collector/docker-compose.yml` (`file/rewind`) | Reads `.rewind/otlp/traces.jsonl` directly | Zero external server needed after export; ideal for offline CI artifacts. |
| **Datadog APM** | `@rewind/adapter-datadog` | `ops/otel-collector/` (`datadog` exporter) | `createDatadogAdapter({ baseUrl, apiKey, appKey, masker })` | Maps Datadog spans to `NormalizedTrace` and masks through `SessionMasker`. |
| **Honeycomb** | Via OTel Collector (`otlphttp/honeycomb`) | `ops/otel-collector/otel-collector-config.yaml` | Dual-export to `file/rewind` + Honeycomb | Set `HONEYCOMB_API_KEY`; local `.rewind/otlp/traces.jsonl` stays queryable offline. |
| **New Relic** | Via OTel Collector (`otlp/newrelic`) | `ops/otel-collector/otel-collector-config.yaml` | Dual-export to `file/rewind` + New Relic | Set `NEW_RELIC_LICENSE_KEY`. |
| **SigNoz** | Via OTel Collector (`otlp/signoz`) | `ops/otel-collector/otel-collector-config.yaml` | Dual-export to `file/rewind` + SigNoz | Set `SIGNOZ_OTLP_ENDPOINT` and `SIGNOZ_INGESTION_KEY`. |
| **Elastic APM** | Via OTel Collector (`otlp/elastic`) | `ops/otel-collector/otel-collector-config.yaml` | Dual-export to `file/rewind` + Elastic APM | Set `ELASTIC_APM_OTLP_ENDPOINT` and `ELASTIC_APM_SECRET_TOKEN`. |
| **AWS X-Ray / ADOT** | Via OTel Collector (`awsxray` / `otlphttp/adot`) | `ops/otel-collector/otel-collector-config.yaml` | Dual-export to `file/rewind` + AWS ADOT | Set `AWS_REGION` or `ADOT_OTLP_ENDPOINT`. |

---

## 2. Quickstart Recipes

### A. Local `grafana/otel-lgtm` (Tempo + Loki)

```bash
docker compose -f ops/otel-lgtm/docker-compose.yml up -d
npm run ui -- \
  --repo /path/to/repo \
  --tempo http://127.0.0.1:3200 \
  --loki http://127.0.0.1:3100
```

### B. Local Jaeger v2

```bash
docker compose -f ops/jaeger/docker-compose.yml up -d
npm run ui -- \
  --repo /path/to/repo \
  --jaeger http://127.0.0.1:16686
```

### C. Loopback OTel Collector + PII Scrub + JSONL File Capture

The collector in `ops/otel-collector/` binds strictly to `127.0.0.1` (`4317`, `4318`, `13133`), deletes sensitive PII keys (`email`, `user.email`, `actor.email`, `authorization`, `password`, `secret`, `token`, `cookie`), and exports strictly to `file/rewind` (`.rewind/otlp/traces.jsonl`) by default so standalone startup never emits connection-refused errors or loops back onto port `4317`:

```bash
mkdir -p .rewind/otlp
docker compose -f ops/otel-collector/docker-compose.yml up -d

# Probe collector health on loopback:
curl -fsS http://127.0.0.1:13133/
```

To forward traces from `ops/otel-collector/` to another local collector (`otlp/local` via `host.docker.internal:4317` or a shared Compose network with a distinct port) or an external APM (Honeycomb, Datadog, New Relic, SigNoz, Elastic APM, or AWS ADOT), uncomment the target exporter block in [`ops/otel-collector/otel-collector-config.yaml`](../../ops/otel-collector/otel-collector-config.yaml), add it to `service.pipelines.traces.exporters`, and pass any required `${env:...}` secrets via shell environment variables—never committing keys to git.
