# Rewind — Product Requirements Document (PRD)

## 1. Vision & Problem Statement
Modern engineering has a widening gap between **static code** (IDEs, GitHub diffs, massive AI-generated PRs) and **runtime reality** (APM spans, logs, production incidents). Observability tools stop at network spans; code tools stop at static files.

**Rewind** is an open-source, codebase-agnostic **Execution Intelligence Workbench** that bridges static code and runtime truth using one deterministic engine (`stepThrough()`):
- **Incident Triage & Debugging:** Go from any identifier (trace ID, correlation ID, incident URL) to the exact lines of code that ran, with strict proof (`Evidenced`, `Inferred`, `Can't tell`) for every branch, every untaken path, and PII-safe hop-by-hop data mutations.
- **PR Reviews & Living Docs:** Turn large (including AI-generated) PRs and `main` entry points into interactive, compiler-verified visual walkthroughs—combining deterministic AST maps, 3-tier git history, semantic pseudocode folding, and synchronized Architecture / UI Verification / State Machine scrubbing.

## 2. Target Users & Core Jobs-to-be-Done
1. **On-Call / Support Engineers:** Diagnose why a specific request took an unexpected branch without guessing from memory or leaking production PII.
2. **PR Reviewers:** Review behavioral shape changes and autonomous AI agent choices in large PRs without drowning in line-by-line diffs or test/doc noise.
3. **Engineers Onboarding to a Codebase:** Understand *how* a critical flow works and *why* it is written that way via zero-drift, git-derived Living Docs.

## 3. The Five Connected Lenses
The UI specification is captured in the interactive reference prototype at **`docs/prototypes/rewind_workbench.html`**. All five lenses operate over the same deterministic `CodeMap` and `StepModel`:

| Lens | Primary Job | Core UX Mechanics |
| :--- | :--- | :--- |
| **1. Trace (Investigate)** | Paste any ID/incident URL to inspect hops and entry-point payloads. | Left: `CALLER` $\rightarrow$ `GATEWAY` $\rightarrow$ `FETCH` hop spine. Right: Clickable GraphQL `Operation` or REST/IPC payload where clicking any field jumps directly into Step-Through. |
| **2. Step-Through (Debug)** | Walk the exact code path (`RESOLVER`, `SERVICE`, `IF`, `CALL`, `FLAG`, `THROW`). | Exact `file:line` grounding, `Evidenced` / `Inferred` / `Can't tell` badges, untaken arms, `j`/`k` keyboard stepping, collapsible `SERVICE` pills with 1-line pseudocode, interactive **Feature Flag Fork Bars** in Replay/Sandbox mode, and a 3-tab right inspector (`Evidence & Data`, `PR & Diff`, `AI Explain`). |
| **3. Visual Stage (Verify)** | High-level comprehension synced to numbered code steps (`1..N`). | Split view: collapsible code-step cards on the left; high-contrast dark stage on the right switching between **Architecture**, **UI Verification** (synced UI/Playwright frames + Web Vitals filmstrip), and **State Machine** (active state/edge + **Proposed Safety Property** callout). Driven by a universal `Play / < >` scrubber and 1-line captions. |
| **4. History & Living Docs** | Understand *why* a path looks the way it does over time. | 3-tier commit swimlane (*Changed the path*, *Edited logic*, *Outside this path*), PR description ("Why") + inline diff, and zero-LLM-token **Weekly Digests**. |
| **5. PR Review Mode** | Review human and AI-generated PRs by behavioral impact. | Compares `main` $\rightarrow$ `PR #head`, dims untouched rows, collapses test/doc noise, shows **CI Ghost-Diff** results (ignoring volatile timestamps/UUIDs), and flags `Human Prompt` vs. `Autonomous Agent Choice` in the Agent Decision Log. |

## 4. Security, Privacy & Trust Requirements
- **Epistemic Honesty:** Unresolvable dynamic calls or missing telemetry must surface as `unresolved` or `Can't tell`—never guessed.
- **Default-Deny PII:** Masked at the boundary (`{ key, state, display }`) and re-masked on import. Share links carry IDs only (`traceId`, `commitSha`, `step`)—0 bytes of client data.
- **Session-Only HMAC Fingerprints:** Data Timeline proves *"changed between hop 2 and 3"* or *"same as hop 1"* using an ephemeral in-memory key that is never persisted.
- **Read-Only Replay:** Mutations are rejected server-side on every live replay path.
- **Code-Only AI:** LLMs never see traces, logs, or client data.

## 5. Starter Validation Portfolio (Personal Repos)
Before generalizing to large public monorepos, Rewind will be validated end-to-end against three personal repositories using a shared local `grafana/otel-lgtm` hub:

1. **`portfolio` (Next.js / TypeScript):** Validates Next.js App Router (`page.tsx`, `route.ts`, Server Actions), fast `instrumentation.ts` OTel traces, and Playwright-linked **UI Verification** frames in the Visual Stage.
2. **`better-eng` (TypeScript):** Validates TypeScript branch mapping, 3-tier git history swimlanes, PR behavioral diffs, and `Evidenced` vs. `Can't tell` twin tests.
3. **`mouthpiece` (Tauri v2 — React/TS + Rust):** Validates cross-boundary tracing (`React invoke()` $\rightarrow$ `traceparent` $\rightarrow$ `#[tauri::command]` in Rust) and proves the adapter architecture is not locked to web backends.

## 6. Phased Roadmap
- **P0 — Discovery, Docs & Core Contracts:** Inspect starter repos read-only; scaffold monorepo and `packages/core-model`.
- **P0.5 — Local OTel Prep (Opt-In):** Generate `otel-lgtm` Docker Compose and non-destructive OTel instrumentation patches for the 3 starter repos.
- **P1 — Deterministic Map Builder & History Differ:** TypeScript Compiler API mapper (`git archive`), 3-tier history classifier, and `tree-sitter-rust` IPC-boundary adapter.
- **P2 — Evidence Engine, Masker & Tempo/Loki Adapters:** Pure `stepThrough()` engine with twin tests, default-deny masker + HMAC timeline, and local Tempo/Loki adapters.
- **P3 — Local Workbench UI:** Light-mode `127.0.0.1` workbench implementing Trace, Step-Through, and History per `docs/prototypes/rewind_workbench.html`.
- **P4 — Synchronized Visual Stage & PR Review Mode:** Split-stage scrubber (`Architecture` / `UI Verification` / `State Machine`), Playwright frame linker, and PR Review mode.
- **P5 — Read-Only Replay, Sandbox Flag Toggles & MCP:** Inline capture adapter, local sandbox debugger with live flag toggling, and authenticated MCP server.