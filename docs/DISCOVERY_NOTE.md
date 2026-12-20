# Rewind — Starter Repo Discovery Note (P0)

Read-only inventory of the three starter validation repositories inspected via `git` and static file inspection (zero edits made to target repositories).

> **Canonical UI Prototype Confirmed:** `docs/prototypes/rewind_workbench.html` is present in the workspace (verified `133,923` bytes).

## 1. `portfolio` (`/Users/jacobfinch/orca/portfolio`)
- **Remote & HEAD:** `JFinchy/portfolio.git` — `main` (`03954ff`, in sync with `origin/main`, 0 behind), 21 total commits, 21 first-parent, 0 merge commits (linear history).
- **Stack:** Next.js `16.1.6` (App Router, `src/app/`), React `19.2.4`, TypeScript `5.9.3`, Tailwind CSS v4, Zod v4, Resend v6, Playwright `1.58.2` + `@axe-core/playwright`.
- **Entry Points & Boundaries:** `src/app/page.tsx`, `src/app/resume/page.tsx`, and Server Action `src/app/actions/send-message.ts` (`'use server'`, Zod validation, `resend.emails.send` HTTP egress, `console.error`/`console.log`, `revalidatePath`). No `route.ts` or `instrumentation.ts` exists yet.
- **Verification Assets:** Playwright suites (`portfolio.spec.ts`, `visual-regression.spec.ts`, `interactions.spec.ts`, `accessibility.spec.ts`, `performance.spec.ts`).

## 2. `better-eng` (`/Users/jacobfinch/orca/better-eng`)
- **Remote & Branches:** `JFinchy/better-eng` — `main` == `origin/main` (0 behind; 74 commits, 13 first-parent, 11 merge commits); checked-out worktree HEAD is `feat/phase0-content-foundation` (`4d8f943`, 74 commits, 23 first-parent, 10 merge commits).
- **Stack:** React `19.0.0` + Vite `6.2.0` + Express `4.21.2` (`tsx server.ts` embeds Vite middleware in dev via `createViteServer` + `app.use(vite.middlewares)`), TypeScript `~5.8.2`, Tailwind CSS v4, `better-sqlite3` (lazy local mode), Firebase/Firestore v12 (cloud mode), `@google/genai`, Vitest `5.0.5`, Playwright `1.64.1`.
- **Entry Points & Middleware:** ~30 Express REST routes across `server.ts`, `server/content.ts`, `server/ai.ts`, `server/tts.ts` (`/healthz`, `/api/content`, `/api/ai/*`, `/api/jobs`, `/api/study`, `/api/flashcards`, `/api/chats`, `/api/memory`, `/api/sessions`, `/api/images/*`, `/api/synapse/*`, `/api/client-errors`); structured JSON logger (`server/logger.ts` with `X-Cloud-Trace-Context` parsing & PII redaction); `server/telemetry.ts`, `server/auth.ts`, `server/appCheck.ts`, `server/limits.ts`, and `localModeOnly` gating.
- **Architecture Notes:** Express + embedded Vite allows `/otel/v1/traces` dev proxying cleanly in Express or Vite middleware; 11 merges on `main` provide real 3-tier history differ data.

## 3. `mouthpiece` (`/Users/jacobfinch/orca/projects/dev-whisper`)
- **Remote & HEAD:** `JFinchy/mouthpiece.git` — local `main` (`a3c88d8`, v0.6.1) is **57 commits behind** `origin/main` (`210eef9`, v0.6.8); local `main` has 161 total commits, 121 first-parent, 17 merge commits.
- **Stack:** Tauri v2 (`tauri = "2"`, `@tauri-apps/api = "^2"`), React `19.1.0` + Vite `7.3.7` + Tailwind CSS v4 + DaisyUI v5 + TypeScript `~5.8.3`, Rust edition 2021 (`src-tauri/Cargo.toml`, crate `tauri-app` / `tauri_app_lib`).
- **IPC Surface:** 137 `#[tauri::command]` / `#[tauri::command(async)]` handlers across `src-tauri/src/` and ~159 `invoke(...)` / `invoke<T>(...)` calls across `src/`.
- **Logging & Dev Modes:** Custom in-memory ring buffer `applog!` in `src-tauri/src/logging.rs` (does not use `tracing` yet; `tracing` + `tracing-opentelemetry` will be additive in P0.5). Has `dev:mock` (`VITE_MOCK_BACKEND=1`) and Playwright E2E.

## P0.5–P4 Implications
- **P0.5 (Local OTel Prep):** `portfolio` needs a new `instrumentation.ts` plus dev OTLP proxy; `better-eng` can hook Express middleware & Vite dev proxy while bridging `X-Cloud-Trace-Context` / `server/telemetry.ts`; `mouthpiece` requires additive `tracing` + `tracing-opentelemetry` alongside `applog!` and `traceparent` injection into `invoke()` payloads.
- **P1 (Map Builder & History Differ):** TypeScript adapter must recognize Next.js App Router pages and `'use server'` actions, Express route registrations, and Tauri `invoke()` calls (`ipc_invoke`), while `adapters/languages/tauri-rust` must match both `#[tauri::command]` and `#[tauri::command(async)]`. `better-eng` (11 merges) and `mouthpiece` (17 merges) exercise 3-tier `--first-parent` diffs; `portfolio` (0 merges) exercises linear commit history fallback.
- **P2–P4 (Evidence, Masker, Stage):** `better-eng` `server/logger.ts` PII redaction aligns with Rewind's boundary masking; `portfolio` Playwright specs (including visual regression & performance) and `mouthpiece` `dev:mock` Playwright E2E directly validate P4 UI Verification frames and Web Vitals filmstrips.

## Open Questions
1. **`better-eng` `server/telemetry.ts` & `X-Cloud-Trace-Context`:** Confirm exact span/correlation format already emitted so P0.5 OTel instrumentation avoids duplicate headers or conflicting context propagation.
2. **`mouthpiece` `invoke()` payload wrapper:** Confirm whether all ~159 `invoke` calls go through a shared TS wrapper or call `@tauri-apps/api/core` directly, and whether Rust commands accept an optional trace context parameter or Tauri header/state without breaking existing `dev:mock` contracts.
3. **`portfolio` Server Action OTel propagation:** Verify whether Next.js `16.1.6` built-in OTel support automatically propagates trace context into `'use server'` Server Actions or requires an explicit wrapper for Resend egress spans.

## Architectural Refinements & Feasibility Notes
1. **`better-eng` OTLP Browser Proxy in Express:** The OTLP browser proxy lives in Express (`server.ts`) rather than a standalone Vite proxy, matching `tsx server.ts` embedding `vite.middlewares`.
2. **Multi-Route & Merge Coverage Allocation:** Because `portfolio` has 0 merge commits and 1 Server Action (`sendMessage` calling Resend), multi-route and 3-tier merge validation relies on `better-eng` (11 merges on `main`) and `mouthpiece` (17 merges on `main`).
3. **`mouthpiece` IPC Header Propagation:** Propagate `traceparent` via Tauri v2 **IPC headers** (`invoke(cmd, args, { headers: { traceparent } })`) paired with a central wrapper around `tauri::generate_handler![...]` instead of altering 137 command payload signatures.
4. **`node_modules`-Free `map-builder` (P1):** Run `map-builder` **`node_modules`-free** directly over `git archive <sha>` using intra-repo AST resolution, `tsconfig.json` `paths`, and static imports; any unresolvable external dispatch stays `resolved: false`.
5. **Zero-PII Telemetry vs. Session HMAC Boundary:** Tempo/Loki ingestion fingerprints only fields actually present in telemetry and marks already-redacted values as `unobserved` (`fingerprint: null`). Pre-storage sensitive-field HMAC tracking belongs at the inline-capture / collector / Sandbox boundary (P5).
6. **Pure In-Memory Branch Epistemic Boundary:** Pure in-memory branches lacking boundary edges or logs legitimately emit `"Can't tell"` rather than weakening twin tests or guessing execution.
7. **P4 UI Frames & PR Review Provenance:** P4 UI Verification frames bind to client/UI boundary steps (sharing the active frame across internal server steps), and PR Review `DecisionOrigin` (`human_prompt` vs `autonomous_agent_choice`) requires explicit provenance metadata and defaults to `unknown`.

## Optional Secondary Validation Candidates
- **`techstore-playground`** (`/Users/jacobfinch/Documents/repos/playground`, worktree `/Users/jacobfinch/orca/workspaces/playground/snipefish`: `pnpm` + Turborepo with `api-graphql`, `api-rest`, `api-trpc`, `web-next`, `web-react`, `web-solid`, `web-svelte`, `web-leptos`) — direct high-value candidate for P1/P2 `graphql_resolver`, tRPC boundary mapping, and multi-app UI validation.
- **`garage-graph`** (`/Users/jacobfinch/orca/workspaces/garage-graph/confirm-mcp-is-working`, TanStack Start + LangGraph + SQLite) — candidate for server-function mapping and P4 State Machine validation.
- **`swingcam`** (`/Users/jacobfinch/orca/workspaces/swingcam/killifish`, `@modelcontextprotocol/sdk` + SQLite + Zustand) — reference candidate for P5 MCP integration and stateful pipelines.
- **In-Repo Synthetic Fixture App** (GraphQL + Feature Flags + multi-hop) — small local fixture to exercise `graphql_resolver`, Feature Flag Fork Bars, and multi-hop HMAC Data Timelines.
- **Rewind Self-Dogfooding (P1–P5)** — run Rewind's own codebase and telemetry through the workbench across P1–P5.
