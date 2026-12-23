# Architecture Decision Records (ADRs)

---

### ADR-001: Deterministic AST Code Maps over RAG / Vector Search
- **Status:** Accepted
- **Context:** Vector embeddings are probabilistic and hallucinate control-flow edges, middleware, and dynamic dispatch.
- **Decision:** Build execution maps deterministically using the TypeScript Compiler API (reading commits via `git archive`), content-hashed and verified byte-identical across builds. Vector search is strictly optional for code discovery—never for execution evidence.
- **Consequences:** Higher upfront parser work per language, but 100% trustworthy `Evidenced` / `Can't tell` branch proof and zero-drift Living Docs.

---

### ADR-002: Default-Deny PII Masking & Ephemeral Session HMAC Fingerprints
- **Status:** Accepted
- **Context:** Debugging production requests requires knowing *where* a value mutated across hops without storing or leaking raw PII.
- **Decision:** Mask all fields by default (`{ key, state, display }`) on an explicit allowlist of non-identifying keys. Refuse revealed replays in Step-Through. Compute per-session in-memory HMAC fingerprints (key never written to disk) so the Data Timeline can prove *"changed between hop 2 and 3"* with 0 bytes of stored PII.
- **Consequences:** Engineers cannot view raw client strings inside Step-Through or shared links; exact-value debugging is routed to local Sandbox mock runs.

---

### ADR-003: IPC-Boundary Scope for Rust (`tree-sitter-rust`) in v1
- **Status:** Accepted
- **Context:** `repo-c` is a Tauri v2 app (React/TS + Rust). Building a full Rust type-checker/borrow-aware analyzer in v1 would stall delivery.
- **Decision:** Keep full AST branch mapping in TypeScript for v1, and scope `adapters/languages/tauri-rust` to `tree-sitter-rust` parsing of `#[tauri::command]` entry points, top-level branches, and `tracing::*` log macros linked to TS `invoke()` calls.
- **Consequences:** Proves cross-language IPC tracing early without over-investing in Rust static analysis before core TypeScript phases stabilize.

---

### ADR-004: `grafana/otel-lgtm` (Tempo + Loki) as v1 Reference Adapters
- **Status:** Accepted
- **Context:** Validating Rewind against personal repos (`repo-a`, `repo-b`, `repo-c`) requires real OTel traces and correlated logs with minimal infra overhead.
- **Decision:** Standardize on a single local `grafana/otel-lgtm` container exposing OTLP (`:4317`, `:4318`), Tempo (`:3200`), Loki (`:3100`), and Grafana (`:3000`), and implement `adapters/apm/tempo` and `adapters/logs/loki` as the first reference adapters.
- **Consequences:** Zero-cost local validation with real telemetry; enterprise adapters (Dynatrace, Datadog, Splunk) follow the exact same interface later.

---

### ADR-005: `docs/prototypes/rewind_workbench.html` as Canonical UI Spec
- **Status:** Accepted
- **Context:** Keeping UI implementation aligned across multi-agent sessions (Claude Code, Gemini CLI) requires a concrete visual and interaction reference.
- **Decision:** Commit the interactive HTML prototype to `docs/prototypes/rewind_workbench.html` as the authoritative spec for P3 (Trace, Step-Through, History) and P4 (Synchronized Visual Stage & PR Review Mode).
- **Consequences:** Eliminates layout drift during P3/P4; any deliberate UI divergence must be recorded as a new ADR.

---

### ADR-006: Monorepo Toolchain & Canonical Determinism
- **Status:** Accepted
- **Context:** Phase P0 establishes the TypeScript monorepo toolchain and byte-identical determinism guarantees for `packages/core-model` and downstream mappers.
- **Decision:** Use npm workspaces (`packages/*`, `adapters/*/*`), pin exact `typescript@5.9.3` across the workspace, and standardize on Vitest as the test runner. Enforce zero runtime dependencies and zero `node:*` imports in `packages/core-model`, and implement canonical JSON serialization with recursive UTF-16 code-unit key sorting and zero timestamps inside code maps.
- **Consequences:** Byte-identical `CodeMap` builds across OS/Node environments, browser-safe core contracts, and strict compile-time checking (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`).

---

### ADR-007: Verified Starter Repo Stack Alignment
- **Status:** Accepted
- **Context:** Read-only discovery of the three starter validation repositories revealed exact stacks, entry points, and logging/IPC surfaces that differ from initial high-level assumptions.
- **Decision:** Align P0.5–P4 adapter and instrumentation plans to verified repo details:
  1. `repo-b` runs React 19 + Vite 6 + Express 4 (`tsx server.ts` with embedded Vite middleware) backed by `better-sqlite3` (local) and Firebase/Firestore v12 (cloud), with 11 merges on `main` and an existing `server/telemetry.ts` / `server/logger.ts`.
  2. `repo-c` uses 137 `#[tauri::command]` / `#[tauri::command(async)]` handlers, ~159 `invoke()` calls, and a custom `applog!` ring buffer in `src-tauri/src/logging.rs` (meaning `tracing` + `tracing-opentelemetry` will be added additively in P0.5 without removing `applog!`).
  3. `repo-a` is Next.js `16.1.6` App Router with `'use server'` Server Actions (`send-message.ts`), Resend v6 egress, Playwright suites, and a strictly linear 21-commit history (0 merges).
- **Consequences:** Prevents wasted adapter assumptions in P0.5/P1 and ensures `history-differ` handles both multi-merge (`repo-b`, `repo-c`) and linear (`repo-a`) histories cleanly.

---

### ADR-008: P0 Feasibility & Epistemic Boundary Refinements
- **Status:** Accepted
- **Context:** P0 discovery and prototype verification surfaced concrete runtime constraints across the starter repos, `git archive` static analysis, telemetry redaction boundaries, and P4 provenance/frame mapping.
- **Decision:** Adopt seven architectural and epistemic refinements across P0.5–P5:
  1. **`repo-b` OTLP Proxy Placement:** Place the browser OTLP proxy in Express (`server.ts`) rather than a standalone Vite proxy.
  2. **Validation Coverage Split:** Use `repo-b` (11 merges on `main`) and `repo-c` (17 merges on `main`) for multi-route and 3-tier merge validation; keep `repo-a` (0 merges, 1 Server Action `sendMessage` calling Resend) scoped to linear history and Server Action egress.
  3. **`repo-c` `traceparent` Propagation:** Use Tauri v2 IPC headers (`invoke(cmd, args, { headers: { traceparent } })`) and a central wrapper around `tauri::generate_handler![...]` instead of changing 137 command payload signatures.
  4. **`node_modules`-Free `map-builder` (P1):** Build code maps strictly over `git archive <sha>` without `node_modules` (intra-repo AST, `tsconfig.json` `paths`, and static imports), marking unresolvable external dispatch as `resolved: false`.
  5. **Zero-PII Telemetry vs. Session HMAC Boundary:** During Tempo/Loki ingestion, fingerprint only fields present in telemetry and mark pre-redacted values `unobserved` (`fingerprint: null`); defer pre-storage sensitive-field HMAC tracking to the inline-capture / collector / Sandbox boundary (P5).
  6. **In-Memory Branch Epistemic Strictness:** Pure in-memory branches without boundary edges or logs must emit `"Can't tell"` rather than relaxing twin-test requirements.
  7. **P4 Frame Binding & `DecisionOrigin`:** Bind P4 UI Verification frames to client/UI boundary steps (sharing the active frame across internal server steps), and require explicit provenance metadata for PR Review `DecisionOrigin` (`human_prompt` vs `autonomous_agent_choice`), defaulting to `unknown`.
- **Consequences:** Keeps P1 deterministic and `node_modules`-free, avoids invasive edits to target repo command signatures, preserves twin-test epistemic rigor, and prevents fabricated HMAC mutation claims or agent/human attribution guesses.

---

### ADR-009: Opt-In Local OTel Prep & Zero-Impact Target Instrumentation
- **Status:** Accepted
- **Context:** Phase P0.5 prepares local observability (`grafana/otel-lgtm`) and target-repo OTel wiring for `repo-a`, `repo-b`, and `repo-c` while respecting Rewind's read-only target-repo invariant and zero-PII guarantees.
- **Decision:**
  1. **Zero-Impact Target Repo Prep:** Store all target instrumentation as documentation guides and patch templates inside Rewind until a human explicitly approves applying them to any target repository; never modify external target repositories during P0.5.
  2. **Opt-In Runtime Activation & Zero-PII Export:** Guard all target OTel hooks behind explicit opt-in controls (environment variables for TypeScript/Node apps, and an additive Cargo `otel` feature flag for `repo-c` Rust) and emit zero-PII span/log attributes (no raw request bodies, user emails, transcripts, or secrets).
  3. **Loopback-Only `otel-lgtm` & Port Configurability:** Bind every `ops/otel-lgtm` service port strictly to `127.0.0.1` and parameterize the Grafana host port via `REWIND_GRAFANA_PORT` (default `3000`) to avoid local dev-server collisions.
  4. **Tauri v2 IPC Header Propagation (`repo-c`):** Propagate W3C `traceparent` using Tauri v2 IPC headers (`invoke(cmd, args, { headers: { traceparent } })`) paired with a central wrapper around `tauri::generate_handler![...]` rather than altering existing Rust command payload signatures.
- **Consequences:** Target repositories stay untouched and overhead-free when OTel is disabled, local telemetry never exposes ports beyond `127.0.0.1`, and `repo-c` gains end-to-end IPC tracing without breaking `dev:mock` or 137 command signatures.

---

### ADR-010: P1 Deterministic `node_modules`-Free TS Mapper, `tree-sitter-rust` IPC Adapter, File-Prefiltered 3-Tier History Differ & P3 Vanilla ES Modules UI
- **Status:** Accepted
- **Context:** Phase P1 requires deterministic `CodeMap` builds over read-only `git archive` snapshots (without `node_modules`), cross-language IPC linking for `repo-c` (`invoke()` to `#[tauri::command]`), and 3-tier `--first-parent` history classification across both merge-heavy (`repo-b`) and linear (`repo-a`) histories. Additionally, the UI framework choice for P3 (`packages/ui-workbench`) was confirmed to favor minimal dependencies and low token/complexity overhead.
- **Decision:**
  1. **`node_modules`-Free TypeScript Mapper (`adapters/languages/typescript`):** Parse `.ts`/`.tsx` ASTs via pinned `typescript@5.9.3` (`ts.createSourceFile`), resolve intra-repo relative and `tsconfig.json` `paths` aliases against archived files only, follow intra-repo helpers up to `maxHelperDepth = 3` with cycle guards, normalize `\r\n` -> `\n` before hashing, and mark dynamic/unresolvable dispatch `resolved: false`.
  2. **Scoped `tree-sitter-rust` IPC Mapper (`adapters/languages/tauri-rust`):** Load `tree-sitter@0.25.1` + `tree-sitter-rust@0.24.0` prebuilds via `createRequire` in ESM; extract `#[tauri::command]` / `#[tauri::command(...)]` functions, `if`/`match` branches, and `tracing::*` / `applog!` / `panic!` / `Err` edges; link TS `ipc_invoke` edges to Rust `ipc_command` entry points deterministically in `@rewind/map-builder`.
  3. **Line-Shift-Resilient, File-Prefiltered 3-Tier History Differ (`packages/history-differ`):** Match entry points across commits by `(kind, file, symbol)` fallback when line numbers shift, compare structural branch/boundary multiset signatures rather than line-embedded IDs, skip `beforeMap` rebuilds when `touchedFiles` has zero overlap with reachable files (`outside_path`), and cache `CodeMap`s per `commitSha`.
  4. **P3 UI Framework (`packages/ui-workbench`):** Standardize on **Vanilla ES Modules** aligned directly with `docs/prototypes/rewind_workbench.html` and `@rewind/core-model` to keep build complexity, dependencies, and context overhead minimal.
- **Consequences:** Byte-identical `CodeMap` builds across real commits (`repo-a`, `repo-b`, `repo-c`), fast `--first-parent` 3-tier classification without false `changed_path` churn on line shifts, and a lean zero-framework P3 workbench plan.

---

### ADR-011: P2 Pure Evidence Engine Rules, Twin-Test Contract & Mask-at-Ingestion Tempo/Loki Adapters
- **Status:** Accepted
- **Context:** Phase P2 implements `packages/evidence-engine`, `packages/masker`, `adapters/apm/tempo`, and `adapters/logs/loki` under Rewind's strict epistemic honesty, zero-PII storage, and adapter-isolation invariants.
- **Decision:**
  1. **Seven Evidenced Rules with Twin-Test Parity (`packages/evidence-engine`):** Require explicit `traceId` parity, `commitSha` parity, and `state === 'allowed'` telemetry evidence across all seven rules (`R1_ENTRY_SPAN_MATCH` through `R7_THROW_ERROR_EVENT`). Every rule ships with both a Removal Twin and a Corruption Twin returning `"Can't tell"`. Pure in-memory branches without boundary telemetry and conflicting multi-arm evidence also downgrade strictly to `"Can't tell"`.
  2. **Default-Deny Closure-Scoped Session Masker (`packages/masker`):** Enforce `denyByDefault: true`, keep the 32-byte `crypto.randomBytes` HMAC key strictly inside a non-exported function closure, omit fingerprints on pre-redacted strings (`[redacted]`, `[masked]`, `<N chars>`) so `DataTimeline` classifies them as `'unobserved'`, and fail closed on `revealed: true` or non-sandbox `readOnly: false`.
  3. **Mask-at-Ingestion APM/Log Adapters (`adapters/apm/tempo`, `adapters/logs/loki`):** Normalize hex/base64 OTLP trace/span IDs, validate hex `traceId`s before constructing LogQL queries, and scrub every span attribute, span status message, log body, and log attribute through `SessionMasker` before returning `NormalizedTrace` or `TelemetryLog[]`.
  4. **Zero-Node Core Verification (`scripts/lint-adapter-isolation.mjs`):** Extend adapter-isolation linting to reject both `node:*` and bare Node builtin imports in `packages/core-*` and `packages/evidence-engine`.
- **Consequences:** `stepThrough()` executes identically in browser or Node with zero runtime leakage of vendor details or raw PII, and every `Evidenced` claim is backed by automated removal/corruption twin tests.

---

### ADR-012: P3 Loopback Vanilla ES Modules Workbench & Code-Only Explain Caching
- **Status:** Accepted
- **Context:** Phase P3 introduces `packages/ui-workbench`, serving the Trace, Step-Through, and History & Living Docs lenses modeled on `docs/prototypes/rewind_workbench.html` while preserving Rewind's read-only replay, zero-PII, and code-only AI invariants.
- **Decision:**
  1. **Zero-Build Vanilla ES Modules UI (`packages/ui-workbench/public/`):** Port the light-mode workbench in pure Vanilla ES Modules with native `<dialog closedby="any">`, native `popover="auto"`, WAI-ARIA `tablist`/`tab`/`tabpanel`, zero inline event handlers, strict `escapeHtml()` template sanitization, and IDs-only URL hash sync (`#lens=...&case=...&step=...`).
  2. **Loopback Read-Only HTTP Server (`packages/ui-workbench/src/server.ts`):** Bind strictly to loopback (`127.0.0.1` / `localhost` / `::1`), reject non-`GET`/`HEAD` requests with `405`, reject `?revealed=true` / `?unmasked=true` with `403`, enforce `realpathSync` containment on static files, and set a strict CSP (`object-src 'none'`, `connect-src 'self'`).
  3. **Code-Only AI Explain Endpoint (`packages/ui-workbench/src/explain.ts`):** Accept only static `CodeMap` and `HistoryLedger` data (`traceBytesRead: 0`) and cache explanations in memory by `${node.astHash}:${codeMap.manifest.commitSha}`.
  4. **Genuine Pipeline Showcase Cases (`packages/ui-workbench/src/data-provider.ts`):** Run built-in showcase fixtures and `--repo` loads through `buildCodeMapFromDirectory` / `buildCodeMap`, `createSessionMasker()`, `stepThrough()`, and core validators rather than hand-crafted mock `StepModel`s.
- **Consequences:** Zero frontend bundler overhead, strict CSP compliance without inline handlers, and end-to-end verification that the UI displays genuine masked & twin-tested execution intelligence.

---

### ADR-013: P4 Synchronized Visual Stage, Playwright Frame Linker & Provenance-Gated PR Review Mode
- **Status:** Accepted
- **Context:** Phase P4 completes the five-lens workbench by adding the Synchronized Visual Stage (`Architecture`, `UI verification`, `State machine`), Playwright capture linking (`adapters/ui-capture/playwright`), and PR Review Mode (`Dim untouched`, pseudocode folding, CI Ghost-Diff, Agent Decision Log, and Safety Properties).
- **Decision:**
  1. **Honest Playwright Frame Binding (`adapters/ui-capture/playwright`):** Sanitize screenshot references against traversal/script schemes; bind Playwright frames directly (`direct_ui_boundary`) only to client/UI boundary steps (`ui_trigger`, `entry`, `return`, `throw`, or explicit hints) while internal server steps inherit the active in-flight frame (`shared_server_step`), and discover committed `repo-a` Playwright specs/screenshots strictly read-only via `git rev-parse` + `git ls-tree`.
  2. **Evidence-Backed Safety Properties (`packages/ui-workbench/src/visual-stage.ts`):** Permit `status: 'verified'` on a `SafetyProperty` only when `evidenceRefs` contains at least one real `EvidenceItem.id` belonging to an `'Evidenced'` step; otherwise downgrade to `"Can't tell"` (and enforce this check in `validateRegisteredCase`).
  3. **Provenance-Gated `DecisionOrigin` & Volatile-Ignored Ghost-Diff (`packages/ui-workbench/src/pr-review.ts`):** Force `origin: 'unknown'` when a `PrDecisionLogEntry` lacks an explicit `provenanceRef`, never guessing `'human_prompt'` vs `'autonomous_agent_choice'`; explicitly record ignored volatile fields (`timestamp`, `requestId`, `traceId`, `uuid`) on CI Ghost-Diff summaries.
  4. **Zero-Inline-Handler Dark Visual Stage & PR Review Lenses (`packages/ui-workbench/public/lenses/stage.js`, `pr.js`):** Render interactive dark-canvas SVG Architecture/State Machine diagrams, UI Verification filmstrips/Web Vitals, bottom `Play`/`‹`/`›` scrubber bar (`ArrowLeft`/`ArrowRight`/`Space`), and PR diff/decision panels with strict `escapeHtml()`.
- **Consequences:** All five prototype lenses operate over deterministic, validated models without relaxing epistemic honesty or CSP/XSS guardrails.

---

### ADR-014: P5 Read-Only Replay Enforcement, Local Sandbox Flag Fork Bars & Auth-Gated Audited MCP Server
- **Status:** Accepted
- **Context:** Phase P5 completes the Rewind Execution Intelligence Workbench roadmap by adding inline replay capture (`adapters/gateway/inline-capture`), interactive Feature Flag Fork Bars in `packages/ui-workbench`, and an MCP interface (`packages/mcp-server`) exposing `lookup`, `step_through`, and `history_digest`.
- **Decision:**
  1. **Server-Side Read-Only Replay Refusal (`adapters/gateway/inline-capture/src/replay.ts`):** Permit only `GET`, `HEAD`, `OPTIONS`, and `POST` carrying a verified read-only executable GraphQL `query`/shorthand/`fragment` document (single-pass tokenizer handling `#` comments strictly outside strings/block strings, `\"""` escapes, method-override header refusal, `http:`/`https:` scheme check, `redirect: 'manual'`, and 3xx redirect refusal); reject all other `POST`/`PUT`/`PATCH`/`DELETE`, GraphQL `mutation`/`subscription`, non-GraphQL `POST`, `readOnly !== true`, and `revealed !== false` fail-closed, and mask captured `extensions.rewind` telemetry via `SessionMasker`.
  2. **Loopback-Only Sandbox Flag Forking (`adapters/gateway/inline-capture/src/sandbox.ts`, `packages/ui-workbench`):** Keep unmasked `SandboxCaseConfig` base traces strictly in instance-scoped server memory (`WeakMap<WorkbenchCase, SandboxCaseConfig>`, never serialized in `/api/cases/:id`), validate `GET /api/cases/:id/sandbox-fork` flag keys against prototype-pollution keys and known case flags, enforce `http:`/`https:` loopback targets without embedded credentials, respect negated flag branch polarity (`!flagKey`) across `sandbox.ts` and `packages/evidence-engine/src/step-through.ts`, and guard UI toggling with `AbortController`, request sequence numbers, multi-flag merging, `nodeId`-keyed `/api/explain`, and explicit `Simulated · sandbox_mock` epistemic badges.
  3. **Constant-Time Auth, Option-Injection Protection & Zero-PII Audit Logs (`packages/mcp-server`, `packages/history-differ`, `packages/map-builder`):** Require whitespace-free tokens >= 16 characters verified via `crypto.timingSafeEqual` on SHA-256 digests; bind HTTP MCP strictly to loopback (`127.0.0.1`/`localhost`/`::1`) with clean 413 handling; enforce recursive/case-insensitive `revealed`/`unmasked` refusal (`-32003`) and runtime `additionalProperties: false` / bounds across all 3 tools; validate git refs (`assertSafeGitRef` + `--end-of-options` + optional `allowedRepoRoots`) against `git log --output=` injection; normalize audit `toolName` to allowlisted names with `0o600` JSONL writes; and execute `history_digest` read-only (`0` LLM tokens).
- **Consequences:** Live replay paths cannot mutate state, local sandbox flag exploration stays strictly sandboxed, masked, and epistemically honest, and external AI/IDE agents access Rewind only through authenticated, audited, zero-PII MCP tools.

---

### ADR-015: Static Go AST Mapping (`tree-sitter-go`) & Multi-APM / OTel Collector Adapter Isolation
- **Status:** Accepted
- **Context:** Expanding Rewind beyond TypeScript and Tauri Rust requires supporting Go backend services and additional enterprise/OSS telemetry backends (Jaeger v2, OTLP JSON/JSONL files, Datadog, Honeycomb, New Relic, SigNoz, Elastic APM, AWS ADOT) without introducing external compiler toolchain dependencies or vendor coupling into core packages.
- **Decision:**
  1. **Go Static AST Adapter (`adapters/languages/go`, `@rewind/adapter-go`):** Parse `.go` sources over read-only `git archive` snapshots using `tree-sitter` + `tree-sitter-go` (`createGoAdapter()`), requiring **no Go toolchain** on the host. Extract `net/http`, Gin, Chi, and gRPC entry points alongside control-flow branches, feature flags, DB/HTTP/log/error boundaries with deterministic canonical IDs and AST hashes.
  2. **Multi-APM Adapters Behind Mask-at-Ingestion (`adapters/apm/{jaeger,otlp-file,datadog}`):** Implement `@rewind/adapter-jaeger`, `@rewind/adapter-otlp-file`, and `@rewind/adapter-datadog` as thin adapters normalizing vendor payloads into `NormalizedTrace` and scrubbing every span attribute/message through `SessionMasker` before reaching `@rewind/evidence-engine` or `@rewind/ui-workbench`.
  3. **Loopback OTel Collector & Multi-Backend Routing (`ops/otel-collector/`, `ops/jaeger/`):** Provide a loopback-bound `otel/opentelemetry-collector-contrib` configuration (`127.0.0.1:4317`, `4318`, `13133`) with `attributes/rewind_pii_scrub` pre-export deletion, local JSONL export (`.rewind/otlp/traces.jsonl`), local `otlp/local` forwarding, and `${env:...}`-parameterized vendor profiles—plus a loopback `jaegertracing/jaeger:2` Compose stack (`--jaeger <url>` in `ui-workbench`).
  4. **Composition-Root Wiring & Core Isolation:** Register `createGoAdapter` and `createJaegerAdapter` strictly in composition roots (`packages/ui-workbench`, `packages/mcp-server`), keeping `packages/core-*` and `packages/evidence-engine` 100% free of Go or APM vendor references.
- **Consequences:** Rewind maps Go repositories deterministically without requiring `go` installed, connects to Tempo, Jaeger, OTLP files, Datadog, and OTel-compatible APMs uniformly, and preserves adapter isolation and zero-PII guarantees end-to-end.

---

### ADR-016: Investigate Lens P6 (Subjects, Domain Packs & Identifier Lookup)
- **Status:** Accepted
- **Context:** On-call engineers start from an arbitrary identifier, not a trace id. The core must stay free of company specifics, and many identifiers are personal data. The Investigate lens plan (sections 3 to 7) was not available when P6 was built, so these contracts were derived from the P6 build prompt and need reconciling against the plan.
- **Decision:**
  1. **Declarative identifier kinds.** A domain pack manifest declares `kind`, `label`, `sensitive` and anchored `exactPattern` / `likelyPattern` strings, validated before use. `detectIdentifier` in `core-model` is pure. Only a single `exact` match reaches the subject adapter unprompted; `likely` and `ambiguous` require a human choice.
  2. **Opaque subject refs.** Adapters return native ids; the composition root converts each to a session-keyed HMAC (`SubjectRef`) before it leaves. `unsupported`, `not_found` and `error` are distinct, and adapter error text is discarded.
  3. **GET-only lookup with the identifier in a header.** `/api/lookup` reads `x-rewind-identifier`, rejects any query parameter except `kind`, and requires a loopback `Host`. This keeps identifiers out of URLs without adding a POST route to a read-only server.
  4. **No telemetry egress for claimed identifiers.** Trace/case matching is skipped for sensitive or exact candidates and for explicit kind choices, and trace-id prefix matching is off when any pack candidate exists.
  5. **Packs load from a module path (`--pack`).** Company packs live in separate repos. This repo ships only `adapters/domain/example-bookshop`.
  6. **Deferred:** allowed card facts and `SubjectCard` (P7), request history and `ApmSearch` (P7), journeys (P8), incidents, deploys and service maps (P9), verdicts (P10). No evidence or verdict rule was added, so there are no new twin pairs.
- **Consequences:** A team adopts lookup by writing a pack module, which runs with the workbench's privileges and so must be trusted. Subject refs change on every restart. The older `/api/trace/lookup?id=` route remains for compatibility; the UI no longer calls it.

---

### ADR-017: Investigate Lens P7 (Subject Card, Request History & Row Actions)
- **Status:** Accepted
- **Context:** After P6 names a subject, the engineer needs what is known about it and what it did. Both cross personal data into new places: a card, and backend search URLs. The plan sections were still unavailable, so contracts were derived from the build prompt.
- **Invariants at risk and their tests:** Zero-PII (`investigate-routes.pii`, `history.pii`, `lookup-view.pii`); read-only replay (`history.pii` replayability, route 403 test); adapter isolation (`npm run lint`); determinism (no hashed artifact changed; `test:determinism`). No evidence or verdict rule was added.
- **Decision:**
  1. **Declared facts only.** A manifest lists `cardFacts` with `allowed` or `masked`. Undeclared facts are dropped, missing ones are `absent`, personal keys, compounds included (`email`, `phonenumber`, `address1`, `dob`, `iban`, `postcode`, `card_number`, `national_id`, `ip`, any `...name`), can never be `allowed`, and an allowed value that looks like a sensitive identifier is masked. Cards are fetched per request and not stored. `fetchedAt` is ours; `sourceAsOf` appears only if the source gave one.
  2. **What may enter a backend URL.** Only a subject id that exactly matches the declared non-sensitive kind, matches no sensitive kind and is not all digits (`searchableSubjectValue`). Anything else is `unsupported` and no request is made. The backend still receives this id, so a pack must declare an id it is safe to log there.
  3. **`ApmSearch` is strict.** `search()` on the Tempo and Jaeger adapters throws on any response it does not fully understand, so a bad answer is never "no requests". Backend searches cover the last 24 hours and at most 50 traces, and say so.
  4. **Two history adapters** in `adapters/history/request-history`: one over `ApmSearch`, one over imported captures that matches the masker's session fingerprints, so no raw value is kept. Any failed source with no rows is `error`.
  5. **Import is `--otlp <file>`, not upload.** An upload needs a POST route on a read-only server. The UI names the flag when history cannot be answered.
  6. **Rows and traces.** Only trace ids a history answer listed can be opened or compared, and two are compared only if one subject's history listed both. History entry names are shown only when they match a loaded code symbol.
  7. **Replay** plays back the captured trace in the Visual Stage and re-sends nothing. Spans and every gathered log are judged together. Logs are read from five minutes before the trace to five minutes after, up to 1000 lines; a failed, malformed or full answer makes a read-only verdict "can't tell", and so does an answer with no line for the trace, because it does not show that the query can find this service's logs (a service that logs nothing cannot be replayed while `--loki` is set). Loki is queried twice, by line filter and by `trace_id` structured metadata (OTLP ingestion keeps the id only there), and OTLP names such as `db_operation` get their first dot back; sources that disagree leave the value unreadable. Span events are kept as logs, and Jaeger tags repeated with different values are unreadable. Writes that only a log message describes, or that are logged outside that window, are not seen. Every recorded span must show a read (`GET`, `HEAD`, `OPTIONS` or a recognized read operation), under one complete root request, with nothing that writes or is unrecognized; then it passes `assertReadOnlyReplayRequest`. Missing data is never "no write". A recorded write is "not replayable"; anything unknown is "can't tell". Backend summaries are "can't tell" until opened.
  8. **Compare** is node by node over step models. Selections are kept per subject. It refuses when a trace is unmapped or the commits or entry points differ, and calls equal uncertain records "can't tell", not equal.
  9. **Hardening from P6 review:** every route checks the loopback `Host`; a backend failure is "can't tell" (404 alone means absent); all-digit strings never become a trace id in a URL; a query naming several cases loads none.
  10. **No borrowed code (replaces the earlier fallback).** Until now, live lookup mapped a trace with no matching `commit.sha` onto the first loaded case, which could show `Evidenced` against unrelated code. A code map is now used only on an exact commit match with one loaded map. Otherwise the case is unmapped: masked hops and logs, no steps, code, history, diff or safety properties, and every lens says "Can't tell which code produced this trace". It cannot be replayed or compared. Its recorded commit is shown only if it has a hex letter or is a loaded commit. A mapped trace's case is built field by field from the trace and the code map: the branch is "unknown", and the operation is named only when exactly one entry point matches. The MCP server ingests no traces, so it had no such fallback.
  11. **Scrubbing lives in the masker**, so live, imported, history, log and sandbox ingestion all get it. Span names, allowlisted values, log ids and status messages are default-deny: after repeated percent-decoding, the pack's sensitive patterns and built-in email, phone and long-number shapes are removed anywhere in the text, then any segment that is not a method, route word, code identifier or short number is masked. Keys and pack-allowed card values use patterns only, so dates survive.
- **Consequences:** Traces that omit `commit.sha` (most uninstrumented services) now show no steps; teams must record it. Scrubbing over-masks some harmless values (ids in paths, versions such as `1.2.3`, non-ASCII text), which hides evidence. Hiding is only safe if a rule treats a hidden value as unknown rather than absent. The first P7 build did not: a masked flag value was skipped and a readable one beside it was reported as Evidenced. The rules now block on an unreadable `flag.value` (or a flag key that may be the same flag), compare evaluations by fingerprint as well as display, do not fall back to the span name past a hidden route, method or action name, and the data timeline does not report "unchanged" across a hidden hop. Positive-match rules can still lose a match, and where code has two arms, hiding one arm's evidence (a masked log body, say) leaves the other looking like the only one, as missing telemetry would. It cannot tell a person's name, or a letters-only token, from a route word. Subject refs and the list of openable traces reset on restart.
- **Missing and hidden logs:** when logs could not all be read (`StepThroughInput.logsIncomplete`: failed, malformed or capped), flag rules do not match, and a branch with a flag, or whose other arm would be shown by a log, is "Can't tell". An unreadable `log.prefix` lists no arm as untaken. A `flag.key` without a value, or an empty key with a value, blocks the flag rule. A hidden `command` or `code.function` does not fall back to the span name. A complete answer with no lines does not count as incomplete here; only replay treats it that way.
- **Test runs and git:** `vitest.setup.ts` removes inherited `GIT_DIR` and related variables before every test file, because a hook or `rebase --exec` otherwise sends fixture commits into the real repository.

---

### ADR-018: Investigate Lens P8 (Journeys, Stale Steps & Suggestions)
- **Status:** Accepted
- **Context:** An on-call engineer needs to see how far a subject got through a product path. A journey is a claim across several requests, so it can overstate both presence and absence. The plan sections were still unavailable, so contracts were derived from the build prompt.
- **Invariants at risk and their tests:** Epistemic honesty (`journey-twins`, `stale`, `journey-routes.pii`); determinism (`journey.determinism`); zero PII (`journey-routes.pii`); read-only replay (`journey-routes.pii`, `journey-view.pii`); adapter isolation (`npm run lint`).
- **Decision:**
  1. **Declared in the pack manifest.** A journey lists steps by entry point kind and label or symbol, a `maxGapMs`, optionally a `correlationAttribute` and an `appId`. With an `appId`, only that app's requests serve its steps. No two steps may share an entry point.
  2. **A request serves a step only on evidence.** The trace's own commit must have a loaded map and `R1_ENTRY_SPAN_MATCH` must match exactly one entry point. Unmapped, ambiguous, unmatched and unloadable requests are "unexamined", never guessed from a span name or a history summary.
  3. **Grouping.** Requests carrying the correlation attribute group by its session fingerprint; the rest group by time gap. To make fingerprints comparable, imports and every fetched trace now share one session masker. The masker gives placeholders (`****`, `<redacted>`, `null`, all-zero ids and the like) no fingerprint, so they join nothing. The list cannot be complete: a constant such as `test` still looks like a key.
  4. **States.** `reached` and `failed` (span status error, or HTTP status 400 or more, on the entry span) are `Evidenced` only in a key run, and drop to `Inferred` if a later unexamined or keyless request may be a retry. A time-gap run is at most `Inferred` and never shows `skipped`. `skipped` is never `Evidenced`: it needs a key run, whole history, an earlier and a later step around it in time order, a current step, and no keyless or same-key request anywhere that is unexamined or serves the step. Otherwise `not_observed`, "Can't tell". A missing or hidden outcome is unknown, not success.
  5. **Whole history is a flag the source sets** (`RequestHistoryResult.complete`, absent means false), only when it covers every request of the subject in every service. Warning text is not read. The built-in adapters search one attribute, in one service for backends, or an exported capture, so they never set it. **With the adapters shipped here, `skipped` is therefore never shown.** The rule exists for a source that can prove coverage.
  6. **Stale** is judged against one app: the journey's `appId`, or the only loaded app. That app's loaded maps must all be of one commit (the head). A step is stale only when an earlier commit of the app had the entry point and the head does not; the history differ decides `renamed` or `removed`. Otherwise "can't tell". Earlier maps are built read-only, at most 20 commits per repo, only when a step is not current.
  7. **Replay** is per step through the existing route, so the P7 rules and server refusal apply unchanged. Journey replay walks read-only steps one click at a time and names each step it passes over.
  8. **Suggestions** are entry point sequences seen at least twice within a 30 minute gap that no journey declares. They are labelled as suggestions and carry no certainty.
  9. **No MCP change.** Journeys are not exposed over MCP, share links or exports.
  10. **Partial history does not cap a keyed step.** `reached` and `failed` in a key run stay `Evidenced` when history is partial: the request and its key were both observed. Only absence (`skipped`) needs whole history. A later attempt that was never listed is not ruled out, so the state is that of the latest request seen.
- **Consequences:** Absence is almost never claimed: journeys show what was seen. A system without a correlation attribute only ever shows `Inferred`. Opening the journeys view fetches each listed trace (at most 100). Head maps are the loaded ones, so steps of an app that is not loaded read "can't tell".

---

### ADR-019: Investigate Lens P9 (Incidents, Releases, Blast Radius & R8)
- **Status:** Accepted
- **Context:** On-call work often starts from an incident link. Incident text is full of personal data, needs a credential to read, and contains URLs someone else chose. Plan sections 3 to 7 were unavailable, so contracts were derived from the build spec. (ADR-018 is reserved for P8.)
- **Invariants at risk and their tests:** Zero-PII and credential handling (`incident-routes.pii`, `pagerduty.pii`); read-only access (the same tests assert every outbound request is `GET`); adapter isolation (`npm run lint`, now also rejecting the two new vendor names); evidence honesty (`deploy-window.test` twins). No hashed artifact changed.
- **Decision:**
  1. **Ports in core, vendors in adapters.** `IncidentAdapter` and `DeploysAdapter` are in `core-model`; `adapters/incident/pagerduty` and `adapters/deploys/github` implement them. A pack's `incidentServices` maps a service id to a telemetry service, repository and environment, all restricted to plain names because they enter URLs.
  2. **All incident free text is masked**, not scrubbed: a structural scrub cannot tell a name from a word. Only times, system ids and closed enums are shown.
  3. **Credentials** come from `REWIND_INCIDENT_TOKEN` and `REWIND_DEPLOYS_TOKEN`, read once and removed from the environment before the pack is loaded. Each token goes only to its vendor's API hosts or loopback, so self-hosted release servers are not supported yet. Redirects are refused, error bodies are never read, and no URL from a response is requested.
  4. **Incident URLs** must be https on the configured `--incident-host` with an `/incidents/<ID>` path. The URL travels in a header.
  5. **R8_DEPLOY_WINDOW** is `Evidenced` only inside `[deployedAt, verifiedAt]`. `verifiedAt` is the earliest of the next release request, a status ending the release, and the time the source was asked. Releases finish out of order and can succeed again, so every success time is carried, plus every failure and in-progress time. The answer is `Can't tell` if another commit's release was active in `[deployedAt, at]`, had not finished at `deployedAt`, or could not be read, and whenever the release list was truncated. Traces of the service and environment that started after `deployedAt`, in the 15 minutes before the start, are compared too; a different `commit.sha` also gives `Can't tell`, and an incomplete comparison says so. It states what the release record covers, not which process served a request. It is kept out of `EVIDENCE_RULE_IDS`, which lists the step-through rules.
  6. **First bad release** is the release with the latest success at or before the incident start, always labelled a candidate, with a warning when its window had already ended. It is `cant_tell` when any success history could not be read.
  7. **Blast radius** reads at most 20 traces of the mapped service, from one hour before the start to the resolution (or six hours after), keeps those with an error span, and groups them by entry point and the ordered `Evidenced` node ids. Traces with no code map or no evidenced step are listed as unexplained.
  8. **Partial data is labelled.** Each incident section is `complete`, `truncated` or `unavailable`; release and trace lists carry `truncated`. A release status request that fails voids the whole release answer.
  9. **Follow-ups.** A release of another commit that failed between the covering release's request and its success makes R8 `Can't tell`. Environment names match without regard to case; a trace's environment stays masked and is matched by session fingerprint. "Recorded but unreadable" is compared anyway and marks the comparison partial, as do traces with no `commit.sha`. A Tempo search may be partial, so trace lists that used it are marked truncated.
  10. **Proven entry only.** A step model falls back to an entry point when none matches, so blast radius groups and affected journeys use a trace only when exactly one entry point matches it and it is that one. When the entry is not proven, `stepThrough` makes every step `Can't tell` (explicit entry point included), no history ledger is borrowed and requests are not compared. Views with no trace are unchanged. Span kind was not recorded, so an HTTP entry span had to be the trace root (superseded by ADR-022 items 2 and 3). Server action, resolver and command spans are not held to this.
- **Consequences:** Only the 30 most recently requested releases are read, and a longer history makes R8 `Can't tell`, so an environment with more releases than that gets no `Evidenced` answer. A release that never reached a final status also blocks it. Opening an incident also loads up to 20 traces to compare commits. Masked incident text tells the engineer little beyond structure, so they still read the incident in its own tool. A rollback done outside the release system is invisible to R8. An incident covering several services is mapped by its one primary service. Loading blast radius traces uses the 20-entry trace case cache.

---

### ADR-020: Investigate Lens P10 (Verdicts, Ticket Export & MCP Triage)
- **Status:** Accepted
- **Context:** On-call work ends in an answer that is pasted into a ticket. An answer overstates more easily than a step list does, and MCP and exports are new ways out for personal data. Plan section 4.6 (the category table) was never provided, so the table below was derived and needs reconciling against the plan.
- **Invariants at risk and their tests:** Epistemic honesty (`verdict-twins`, `entry-ambiguity`); zero PII (`verdict-routes.pii`, `investigate-tools.pii`); read-only (`verdict-routes.pii` 405 and free-text refusal); adapter isolation (`npm run lint`); determinism (no hashed artifact changed).
- **Decision:**
  1. **`verdict()` is pure** and takes the trace, the code map of its own commit and the logs, not a step model, so it cannot be handed a claim the rules did not make. Every category needs a proven entry point (exactly one match) and a recorded failure on the entry span.

     | Category | Minimum evidence beyond the common rule |
     |---|---|
     | `dependency_error` | An Evidenced database, HTTP or IPC step whose own span records an error. The span descends from the entry span in the same service and is not the entry span. |
     | `thrown_error` | An Evidenced throw matched by such a span, or by the request's own error log (then `Inferred` only). |
     | `request_rejected` | A readable 4xx status on every entry span. |
     | `cant_tell` | Anything less, or two or more categories at once. |

  2. **No root cause and no success.** Each claim states what was recorded. A healthy-looking entry span is `cant_tell`, and no category says an incident or release caused anything. Incomplete logs, an unexplained error span or error log, or several matching code locations lower the claim to `Inferred` with a warning.
  3. **Override beside, never instead.** A human picks a category; no free text is accepted, because a note could name a person. The server stores none: the page holds it in memory and sends it with the export request as one enum. A write route would have broken the read-only server.
  4. **Ticket export is ids only.** Every value is checked against an id shape, and reasons and warnings are not copied. Citations carry span ids, not log ids, which some sources build from text.
  5. **Links.** An incident's blast radius opens PR Review of a traced group. PR Review lists journeys with a step whose code is in a file the reviewed commit touched: file level, "may be affected", and `cant_tell` when no history says what changed. An export names an incident only when its blast radius listed the trace.
  6. **MCP** (`lookup_subject`, `incident_triage`, `verdict`) reuses a workbench that is never started, behind the same token gate. Nothing from these tools' arguments is audited; the record carries only the trace or incident id the tool produced. `incident_triage` omits incident text entirely, masked or not. For the older tools, audit targets that look sensitive are now dropped and "not found" errors no longer echo the argument.
  7. **Only the request's own records are evidence**, in `stepThrough` and `verdict()`, under a strict single-service default. R1 reads the full trace; if the matched entry spans record more than one service (or some record none), no entry is proven. With a proven entry, only spans descending from the entry span without naming a different or unreadable service are read by the other rules and the data timeline; a sibling, a second root or a span with a missing parent is not. The rest are counted in a warning, and no arm is listed untaken if it records something for that arm. Hidden names without a fingerprint never match each other. A log line is its own when its span is and its service does not disagree, or, with no span id, when every span is the request's own. A line is foreign only when its span is in the trace, another service is positively recorded and nothing says it is ours; under an unnamed entry span a named line is not the request's own; every other rejected line is unattributed, which counts as logs incomplete and makes a log-only throw `Inferred`. Playback classification reads every record: another service's write still blocks read-only.
     - **Newer attribute names:** `db.operation.name`, `code.function.name` and `exception.type` are shown only when wholly structural, in every scrub mode. A Rust `a::b` is structural (`:` separates segments), so it is shown and compared by its last segment. `url.full` can carry personal data and is not allowlisted: like `http.url`, a hidden one cannot be compared, so a span named for a URL does not match on its name. In replay classification a readable `db.operation.name` can show a write, never a read, so allowlisting it only makes playback stricter.
     - **One request per entry match:** matching spans are one request only when all others descend from one of them through spans of its service. Two roots, siblings, a broken parent chain, a cycle or two records under one span id prove no entry: Step-Through, `verdict()`, journeys and blast radius read `Can't tell` and say why. A span that hides an identifying value (such as `code.function.name`) still counts as a possible second request when nothing readable contradicts it and a readable value or a matched span's name points at the entry. For HTTP routes only parentless spans match, so the rule compares roots: route spans below a gateway or client span match nothing (`Can't tell`, without this warning), and a framework span below a route span is not matched at all. A recursive call of the same service nested inside the request is counted as part of it.
     - **Limit, unlabelled downstream logs:** a line with no `service.name` under one of the request's spans, or with no span id in a trace whose spans are all the request's, counts as its own even if an uninstrumented downstream process wrote it.
     - **Limit, naming mismatch:** if logs and spans name the same service differently (or a frontend and backend of one app use two names), its records are set aside and the answer is `Can't tell`. Declaring extra service names for an app is added by ADR-022.
  8. **Contradiction blocks a match.** A span name or log body does not count when a recorded command, database verb, URL, route, provider, error class, log prefix or function names something else, or (command, verb, error class) cannot be read.
  9. **Journey steps** resolve to one entry point by label, else by a unique symbol; code is followed from the root at its file and line. An unplaced step is listed as unknown, and with no match the answer is `cant_tell`. A shared symbol with no root at the entry's file and line leaves the step unknown.
  10. **Earlier gaps closed.** An explicit `entryPointId` needs exactly one matching entry; a match below the trace root is named in a warning; Step-Through shows warnings; PR rows are `unknown`, not `untouched`, without history or with a commit that lists nothing touched; a contradicting `command` attribute rejects an IPC entry.
- **Consequences:** Records of a downstream service with its own `service.name` are not evidence, even where the code map covers that service. Most requests will read `cant_tell`, including a failed request whose cause was not instrumented and a throw that answers with a 4xx (two categories). Built-in sample cases hold no trace, so they are always `cant_tell`. A dependency span with a broken parent chain is not counted. The first-match behaviour of the boundary rules means a later failing call of the same name may be missed, which gives `cant_tell`. Verdicts exist only for traces the running session loaded.

---

### ADR-021: Investigate Lens P11 (Runtime Capture, Data Flow & Replay Identity)
- **Status:** Accepted
- **Context:** The last phase reads a running process, follows values through source, and lets a replay carry a credential. Each can claim too much or leak. Plan sections 3 to 7 were never provided, so contracts were derived from the build spec.
- **Invariants at risk and their tests:** Epistemic honesty (`runtime-twins`, `capture.pii`, `data-flow.determinism`, `recordings.pii`); zero PII (`capture.pii`, `recordings.pii`, `gateway.pii`); read-only targets and replay (`guard`, `capture.pii`, `gateway.pii`, `recordings.pii`); determinism (`data-flow.determinism`); adapter isolation (`npm run lint`).
- **Decision:**
  1. **Capture is a CLI that writes a file** (`adapters/runtime/node-inspector`). The workbench only reads it (`--recording`, `GET /api/recordings`, `/runtime.html`), so it gained no write route and never talks to a debugger. The tool sends the sandbox no requests; the user drives it.
  2. **What may be attached to.** An `http://` inspector on a loopback literal, or `localhost` when every address it resolves to is loopback, connected by address. No redirect, exactly one `node` target, socket on the same port. Before anything else one fixed expression (`throwOnSideEffect`) reads the environment: `REWIND_SANDBOX=sandbox_mock` is required, every `*ENV`, `*ENVIRONMENT` or `*STAGE` variable must name a local, development or test environment, and hosted-platform markers, matched by exact name without reading their values (Kubernetes, AWS Lambda and ECS, Fly, Vercel, Cloud Run and Functions, App Engine, App Service, Container Apps, Heroku, Render, Railway, Netlify, Cloudflare Pages, Nomad) refuse. No pid is ever signalled. A pause this tool did not set is not resumed: the capture ends with `Can't tell`. When no other debugger holds that pause, detaching releases it.
  3. **Exact source only.** A file counts when the runtime's script is byte for byte the commit's (for TypeScript, with types blanked in place plus the trailer the runtime adds) and is loaded once. Otherwise nothing is said about it. Built, bundled or source-mapped code is therefore `Can't tell`.
  4. **`R9_EXACT_RUN`** says a function, or a `then`/`else`/`case`/`default`/`catch` arm, was entered during the window by some request. It never says code did not run, or that a statement ran (a call can throw halfway through a block). Arms need block counters, which the runtime does not give code that had already run, so a warm sandbox yields functions only. Generators, `finally`, default values and class field initialisers are not claimed. Only code map nodes are reported.
  5. **`R10_BREAKPOINT_PAUSE`** records a pause only at its own breakpoint on the requested line; a moved breakpoint is refused. Both rules live in the evidence engine with removal and corruption twins and are kept out of `EVIDENCE_RULE_IDS`.
  6. **Watches are not expressions.** A watch is a dotted identifier path read with `Runtime.getProperties`, which runs no accessor. Accessors and proxies are refused, the global, `with` and `eval` scopes are not read, and a name bound in two scopes is unavailable. Breakpoints take no condition.
  7. **Values are always masked**, under a `runtime.watch.` key that no allowlist holds. A recording keeps the type, `[masked]` or `[absent]`, and a number that is equal for equal values within the run. No value, fingerprint or object content is written. The loader accepts only that shape, shows it only against the map whose commit and content hash it names, and scrubs its text again. A recording is otherwise trusted like an imported capture.
  8. **Data flow** (`buildDataFlow`): the TypeScript adapter emits a per-function value IR and `map-builder` propagates entry-point parameters to a fixpoint. It is a static "may flow" answer, byte-identical for a commit, and is not part of the code map or its hash. A callee is followed only when it is one function declaration or `const` function that nothing assigns to. Parentheses and casts around a callee are ignored; a callee that is not a name, method or element is listed as what is called; after a spread argument no position is followed. `complete` rests on an allowlist of constructs, so an unmodelled one clears it. A `this` annotation is not an argument position. Everything else (methods, externals, reassignment, assignments, redeclarations, nested functions and scopes, captured values, generators, loop and catch bindings, spreads, defaults, computed keys, evaluated text, markup) is listed as unresolved and clears `complete`. Implicit flows through conditions are not tracked. No UI, MCP tool or evidence rule reads the report.
  9. **Identity hook** (`createReplayGateway`, `createReplayIdentity`). Origins are pinned per environment and must be loopback address literals of a `sandbox_mock` environment whose name does not look like production or staging. The token lives in a closure, is bound to the one environment it was made for, has an expiry that `describe()` reports, is added to the one request, is removed from the response before it is parsed, and is in no error or log. Redirects, writes, `revealed: true` and caller-supplied credential headers are refused.
- **Spec deviations:** "hosts pinned per env" covers loopback only, because runtime features in this phase may not reach anything else. "Token in page memory, expiry shown" is not wired to a page: the workbench has no route that sends a live replay, and adding one would have it forward a credential. The gateway is a library until that is decided.
- **Limits:** A loopback port can be a tunnel to another machine, and a process can declare itself a sandbox while its database is real; neither can be detected. Worker threads and child processes are not captured. A breakpoint pauses the sandbox briefly. A variable not yet initialised in an inner scope could leave an outer one of the same name as the only one seen. The runtime capture handles TypeScript run by Node's type stripping (`.ts`, `.mts`, `.cts`); the code map holds no plain JavaScript. The token is removed only in the exact form it was sent.

---

### ADR-022: Investigate Lens Follow-ups (App Services, Span Kind, Release Paging, MCP Scope, Card Cleartext)
- **Status:** Accepted
- **Context:** ADR-016..021 left limits and open decisions that made the lens read `Can't tell` for ordinary deployments, or let a little more through than it should.
- **Invariants at risk and their tests:** Epistemic honesty (`service-declarations`, `span-kind`, `github-deploys`, `data-flow`); zero PII (`card-disclosure.pii`, `repo-scope.pii`, `lookup.pii`); read-only (`output-path`, `guard`); adapter isolation (`npm run lint`); determinism (span kind is in no hashed artifact).
- **Decision:**
  1. **Declared app services.** A manifest may list `appServices: [{ appId, services }]` (plain names, each in one app). The names count like the entry's own service, for spans and log lines in Step-Through, `verdict()` and everything built on them, only when the entry's own readable name is in the list too. A hidden name never matches. **Conflict rules do not relax:** matching entry spans in two services prove neither, and the chain between two matching spans must be of the entry's own service, so a call out to a declared service and back is still a second request. Journeys and blast radius gain nothing beyond this from a declaration, and a trace search is still by the one service asked for.
  2. **Span kind** is recorded by the Tempo, Jaeger, OTLP file and Datadog adapters. A value that is not a known kind, or copies that disagree, is `unspecified`. With a kind, only `server` can be an HTTP entry. Without one, the root rule stands. An explicit `unspecified` is a recorded kind, so it never counts.
  3. **A server span below another service** (or below a parent that was not exported) is an entry only if it records `commit.sha` itself or its service is declared. Kind alone cannot tell our service behind a gateway from a downstream service serving a route of the same name, which would name code that did not run. A recorded commit is the trace's commit, because disagreeing ones leave the trace with none. A server span reached from another matching one through a `client` or `producer` span is a second request.
  4. **Releases** are paged up to 300 (3 list requests and 300 status requests, 10 at a time). Page addresses are built from the configured base; `Link` is read only for whether there is more. A first page that fails is an error; any later failure stops further requests and marks the list truncated, so R8 is `Can't tell`.
  5. **MCP repository paths** are refused unless under `--allowed-repo-root`, the environment roots or `--repo`, or `--unrestricted-repo-paths` is given. `lookup` and `step_through` read the investigator's cases (at most 100 imported traces, the rest counted), leaving out sensitive-looking trace ids.
  6. **Card cleartext is default-deny** (supersedes ADR-017 item 1 for `allowed` values): words only under a safe key ending and only when structural; otherwise booleans, ISO dates and short numbers. `contact`, `handle` and `login` can never be `allowed`.
  7. **`/api/trace/lookup?id=` is removed** (supersedes the ADR-016 consequence).
  8. **Data flow** no longer skips `f(x)<T>` with the types, and a `using` declaration clears `complete`. `--out` is refused in every checkout and the common git directory; `CONTAINER_APP_JOB_NAME` is a hosted marker.
- **Limits:** A downstream service that records the same `commit.sha`, or one wrongly listed in `appServices`, is trusted. A trace root of kind `server` is taken as this app's, as the root was before. A second server span nested directly (no client span between) counts as the same request. A safe card key can still hold a name if the pack puts one there. With `--separate-git-dir` the main checkout of a linked worktree cannot be found.
- **Verified against mocks and synthetic data only:** no real telemetry, release service or MCP client.
