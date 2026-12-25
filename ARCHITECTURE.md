# Rewind — System Architecture

## 1. Repository Layout
Rewind separates its **vendor-agnostic core** (`packages/`) from **stack-specific integrations** (`adapters/`). Any team can adopt Rewind by implementing thin adapters without forking the core.

```text
rewind/
├── AGENTS.md
├── CLAUDE.md                        # 1-line @AGENTS.md shim
├── PRD.md
├── ARCHITECTURE.md
├── DECISIONS.md
├── docs/
│   └── prototypes/
│       └── rewind_workbench.html    # Canonical UI & interaction spec (P3/P4)
├── ops/
│   ├── otel-lgtm/                   # Loopback Grafana/Tempo/Loki stack
│   ├── otel-collector/              # Loopback OTel Collector + PII scrub + multi-APM profiles
│   └── jaeger/                      # Loopback Jaeger v2 all-in-one stack
├── packages/
│   ├── core-model/                  # Pure TS types & JSON schemas (zero runtime deps)
│   ├── map-builder/                 # Language-agnostic deterministic CodeMap orchestrator via `git archive` (TS, Tauri Rust, Go in `adapters/languages/`)
│   ├── history-differ/              # 3-tier merge classifier (`git rev-list --first-parent`)
│   ├── evidence-engine/             # Pure function: stepThrough() + twin-test harness
│   ├── masker/                      # Deny-by-default PII scrubber + session HMAC fingerprinter
│   ├── ui-workbench/                # Local 127.0.0.1 workbench (Trace, Step, Stage, History, PR)
│   └── mcp-server/                  # Auth-gated MCP tools (lookup, step_through, history_digest)
└── adapters/
    ├── languages/
    │   ├── typescript/              # Primary full AST + branch + flag mapper
    │   ├── tauri-rust/              # tree-sitter-rust IPC-boundary mapper (#[tauri::command])
    │   └── go/                      # tree-sitter-go static AST mapper (HTTP/gRPC/flags/DB)
    ├── apm/
    │   ├── tempo/                   # Local Grafana Tempo adapter (v1 reference)
    │   ├── jaeger/                  # Jaeger v2 / Query REST API adapter
    │   ├── otlp-file/               # Offline OTLP JSON/JSONL file adapter
    │   └── datadog/                 # Datadog APM trace adapter
    ├── logs/
    │   └── loki/                    # Local Grafana Loki adapter (v1 reference)
    ├── deploys/
    │   └── git-local/               # Planned placeholder (README.md only): local/deployment SHA resolver
    ├── gateway/
    │   └── inline-capture/          # Read-only replay + inline response extension capture
    └── ui-capture/
        └── playwright/              # Links Playwright screenshots/traces to VisualStage steps
```

## 2. Core Data Contracts (`packages/core-model`)
To support Next.js, generic TypeScript apps, GraphQL Federation, and Tauri IPC without framework coupling in core, all mappers emit two universal primitives:

- **`EntryPoint`:**
  - `kind`: `'http_route' | 'server_action' | 'graphql_resolver' | 'ipc_command' | 'ui_trigger'`
  - `id`, `symbol`, `file`, `line`, `commitSha`, `astHash`
- **`BoundaryEdge`:**
  - `kind`: `'http_egress' | 'db_query' | 'ipc_invoke' | 'feature_flag' | 'log_call' | 'throw'`
  - `target`, `staticKey` (e.g., literal flag name, static log prefix, or URL template), `resolved: boolean`
- **`StepModel` (Output of `stepThrough()`):**
  - Pure function: `stepThrough({ trace, logs, map, manifest }) -> StepModel`
  - Runs identically in Node, browser, or unit tests.
  - Labels every branch `Evidenced` | `Inferred` | `Can't tell`, attaches untaken arms (`flipCondition`), and computes `DataTimeline` entries using ephemeral session HMACs.
- **`VisualStage`:**
  - Numbered code steps (`1..N`) bound to `Architecture` nodes, `UI Verification` frames + Web Vitals, `State Machine` transitions, and `SafetyProperty` assertions.

## 3. Determinism & Storage Contract
- **Read-Only Git Access:** `map-builder` extracts target commits via `git archive <sha>` into a temp directory. Target repos are never modified.
- **Byte-Identical Maps:** Pin the TypeScript compiler version in the manifest, recursively sort all JSON keys, and omit timestamps from map files. Store content-hashed maps under `.rewind/maps/<app>.<hash>.json`.
- **Zero-PII Persistence:** Ephemeral case imports live under `.rewind/cases/<case-id>/` (git-ignored, deleted on close), re-masked on import, and refuse any payload flagged `revealed: true`.

## 4. Local OTel Hub (`grafana/otel-lgtm`)
All three starter repos (`repo-a`, `repo-b`, `repo-c`) export telemetry to one shared local Docker container bound strictly to loopback (see `ops/otel-lgtm/docker-compose.yml`):

```bash
docker run -d --name otel-lgtm \
  -p 127.0.0.1:3000:3000 \
  -p 127.0.0.1:3100:3100 \
  -p 127.0.0.1:3200:3200 \
  -p 127.0.0.1:4317:4317 \
  -p 127.0.0.1:4318:4318 \
  -v otel-lgtm-data:/data \
  grafana/otel-lgtm
```

- **Ingestion:** OTLP gRPC `127.0.0.1:4317`, OTLP HTTP `http://127.0.0.1:4318`.
- **Querying:** Grafana UI `http://127.0.0.1:3000` (`admin`/`admin`), Loki `http://127.0.0.1:3100`, Tempo `http://127.0.0.1:3200`.
- **Browser CORS:** OTLP HTTP does not allow browser origins by default. Vite/Next.js dev servers should proxy `/otel/v1/traces` $\rightarrow$ `http://127.0.0.1:4318/v1/traces` during local development.
- **Tauri IPC Propagation (`repo-c`):** React webview injects W3C `traceparent` via Tauri v2 IPC HTTP headers (`invoke(cmd, args, { headers: { traceparent } })`); Rust `#[tauri::command]` wrapper extracts it into the active `tracing-opentelemetry` span without altering command argument structs.

## 5. UI Prototype Handoff
The file `docs/prototypes/rewind_workbench.html` defines the exact visual hierarchy, light-mode workbench palette, high-contrast dark Visual Stage canvas, keyboard navigation (`j`/`k`, `Space`, `ArrowLeft`/`ArrowRight`, `⌘K`), and component structure for Phases P3 and P4. Builders should port its structure into `packages/ui-workbench` rather than inventing a new layout.