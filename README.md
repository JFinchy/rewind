# Rewind — Execution Intelligence Workbench

**Rewind** is an open-source, codebase-agnostic Execution Intelligence Workbench that reconciles deterministic static AST maps (`CodeMap`) and git history (`HistoryLedger`) with telemetry (`NormalizedTrace` / `TelemetryLog`) into compiler-verified, zero-PII execution explanations (`StepModel`).

> **Prime Directive:** Never tell an engineer a branch ran or a property holds when the tool only guessed. Prefer `"Can't tell"` over a confident wrong answer.

---

## Core Invariants

1. **Determinism:** Building a `CodeMap` for the same commit SHA twice produces byte-identical canonical JSON (pinned TypeScript compiler version, UTF-16 sorted object keys, zero timestamps inside maps).
2. **Twin Tests:** Every `Evidenced` rule in `packages/evidence-engine` ships with both a *Removal twin* and a *Corruption twin* that downgrade to `"Can't tell"` when the deciding datum is missing or corrupted.
3. **Zero-PII Storage:** Deny-by-default masking (`{ key, state, display }`) with closure-scoped in-memory session HMAC fingerprints; `revealed: true` / `unmasked: true` requests are refused across Step-Through, Workbench, Gateway Replay, and MCP.
4. **Read-Only Target Repos:** Target repositories are inspected strictly via read-only `git archive`, `git rev-parse`, `git ls-tree`, and `git log`—never modified.
5. **Read-Only Replay:** Live replay rejects mutations (`POST`/`PUT`/`PATCH`/`DELETE`, HTTP method-override headers, redirects, GraphQL `mutation`/`subscription`, and `readOnly: false`) server-side; interactive Feature Flag Fork Bars run only against local loopback `sandbox_mock` stacks.
6. **Code-Only AI:** AST explanations read only static `CodeMap` and `HistoryLedger` data (`traceBytesRead: 0`) cached by `(astHash + commitSha)`.
7. **Adapter Isolation:** `packages/core-*` and `packages/evidence-engine` contain zero vendor or framework tokens (enforced by `npm run lint`).

---

## Monorepo Layout

### Core Packages (`packages/`)
- `packages/core-model` — Framework-agnostic schemas & validators (`EntryPoint`, `BoundaryEdge`, `CodeMap`, `StepModel`, `HistoryLedger`, `VisualStage`, `MaskedField`). Zero runtime dependencies.
- `packages/map-builder` — Deterministic `CodeMap` extraction via `git archive <sha>` and language adapters.
- `packages/history-differ` — 3-tier `--first-parent` git history classifier (`changed_path`, `edited_logic`, `outside_path`).
- `packages/masker` — Default-deny PII scrubber and ephemeral session HMAC data timeline fingerprinter.
- `packages/evidence-engine` — Pure `stepThrough()` reconciliation engine with `R1`–`R7` twin-tested rules.
- `packages/ui-workbench` — Loopback-only Vanilla ES Modules workbench serving Trace, Step-Through (with Sandbox Flag Fork Bars), History & Living Docs, Synchronized Visual Stage, and PR Review Mode.
- `packages/mcp-server` — Auth-gated, loopback-only, zero-PII JSON-RPC MCP server exposing `lookup`, `step_through`, `history_digest`, `lookup_subject`, `incident_triage`, and `verdict` (stdio & HTTP transports).

### Adapters (`adapters/`)
- `adapters/languages/typescript` — TypeScript Compiler API extractor (`http_route`, `server_action`, `graphql_resolver`, `ui_trigger`, `ipc_invoke`, feature flags, DB/HTTP/log/throw boundaries).
- `adapters/languages/tauri-rust` — `tree-sitter-rust` IPC extractor linking frontend `invoke()` boundaries to Rust `#[tauri::command]` handlers.
- `adapters/languages/go` (`@rewind/adapter-go`) — `tree-sitter-go` static AST extractor (`net/http`, Gin, Chi, gRPC, feature flags, DB/HTTP/log/error boundaries) with zero Go toolchain dependency.
- `adapters/apm/tempo` & `adapters/logs/loki` — Local OpenTelemetry Tempo & Loki adapters.
- `adapters/apm/jaeger` (`@rewind/adapter-jaeger`) — Jaeger v2 / Query API trace adapter with mask-at-ingestion scrubbing.
- `adapters/apm/otlp-file` (`@rewind/adapter-otlp-file`) — Offline OTLP JSON / JSONL trace & log file adapter.
- `adapters/apm/datadog` (`@rewind/adapter-datadog`) — Datadog APM trace adapter normalizing spans through `SessionMasker`.
- `adapters/ui-capture/playwright` — Playwright frame linker and read-only asset discovery.
- `adapters/gateway/inline-capture` — Fail-closed read-only HTTP/GraphQL replay runner and local loopback sandbox flag-fork simulator.

---

## Quickstart

Requires **Node.js >= 22**.

```bash
# Install dependencies & build all workspace packages
npm install
npm run build

# Run strict checks & full test suites
npm run typecheck
npm run lint
npm test
npm run test:determinism
npm run test:pii
```

### Launch the Local Workbench UI

```bash
npm run ui
# Opens loopback server on http://127.0.0.1:4310 (supports --repo <path> --ref <sha> --tempo <url> --loki <url> --jaeger <url>)
```

### Launch the Authenticated MCP Server

```bash
# Requires a token with >= 16 non-whitespace chars (and no whitespace)
REWIND_MCP_TOKEN="replace-with-16plus-char-secret" npm run mcp -- --http --port 4174
```

Or over stdio for JSON-RPC clients (use `--silent` or invoke `node` directly so `stdout` carries pure JSON-RPC with no `npm` banner):

```bash
REWIND_MCP_TOKEN="replace-with-16plus-char-secret" npm run --silent mcp
# Or directly:
REWIND_MCP_TOKEN="replace-with-16plus-char-secret" node packages/mcp-server/dist/cli.js
```

Optional flags and environment variables:
- `--audit-log <path>` — Append sanitized `AuditRecord` JSONL lines to a file.
- `--allowed-repo-root <dir>` (repeatable) / `REWIND_MCP_ALLOWED_REPO_ROOTS` (delimited by `path.delimiter`, e.g. `:` on POSIX or `;` on Windows) — Restrict `history_digest` `repoPath` lookups to approved repository root directories.

### Optional Verification Environment Variables

- **Real-repo integration & determinism suites** (skipped safely when unset):
  - `REWIND_REPO_A=/path/to/repo-a`
  - `REWIND_REPO_B=/path/to/repo-b`
  - `REWIND_REPO_C=/path/to/repo-c`
- **Live local telemetry stacks** (see [`ops/otel-lgtm/docker-compose.yml`](./ops/otel-lgtm/docker-compose.yml), [`ops/otel-collector/`](./ops/otel-collector/), [`ops/jaeger/`](./ops/jaeger/), and [`docs/otel-prep/README.md`](./docs/otel-prep/README.md)):
  - `REWIND_LIVE_OTEL_TEST=1`

---

## Documentation

- Product specification: [`PRD.md`](./PRD.md)
- System architecture & local OTel topology: [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- Architecture Decision Records (`ADR-001`–`ADR-015`): [`DECISIONS.md`](./DECISIONS.md)
- Engineering invariants & workflow rules: [`AGENTS.md`](./AGENTS.md)
- Local OTel instrumentation prep guides: [`docs/otel-prep/README.md`](./docs/otel-prep/README.md)
- Go OTel prep guide: [`docs/otel-prep/go.md`](./docs/otel-prep/go.md)
- Multi-APM backends & OTel Collector guide: [`docs/otel-prep/apm-backends.md`](./docs/otel-prep/apm-backends.md)

---

## License

[MIT](./LICENSE)
