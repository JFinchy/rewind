# AGENTS.md — Rewind Execution Intelligence Workbench

> Canonical operating rules for Claude Code, Gemini CLI, and orchestrator sub-agents.
> `CLAUDE.md` should contain only `@AGENTS.md`.

## 1. Mission & Epistemic Standard
**Rewind** is an open-source, codebase-agnostic Execution Intelligence Workbench.
**Prime Directive:** Never tell an engineer a branch ran or a property holds when the tool only guessed. Prefer `"Can't tell"` over a confident wrong answer.

## 2. Non-Negotiable Invariants
1. **Determinism:** Building a code map for the same commit SHA twice must produce **byte-identical** JSON (pinned compiler version, sorted object keys, zero timestamps inside maps).
2. **Twin Tests:** Every `Evidenced` rule in `packages/evidence-engine` must ship with two twin tests:
   - *Removal twin:* remove the deciding datum $\rightarrow$ must return `"Can't tell"`.
   - *Corruption twin:* corrupt the deciding datum $\rightarrow$ must return `"Can't tell"`.
3. **Zero-PII Storage:** Deny-by-default masking (`{ key, state, display }`). Refuse unmasked/revealed replays in Step-Through. Session HMAC fingerprint keys live in memory only and are never written to disk.
4. **Read-Only Target Repos:** Rewind reads target repos strictly via `git archive` and `git log`. Never edit, branch, or commit inside target repos during Rewind core phases.
5. **Read-Only Replay:** Reject mutations in every replay path server-side. Interactive breakpoints and flag toggling run against local/sandbox mock stacks only.
6. **Code-Only AI:** Optional AI explanations and collapsed-block pseudocode read code, ASTs, and PR/commit text only—never traces or client payloads—and cache by `(ast_hash + commit_sha)`.
7. **Adapter Isolation:** `packages/core-*` and `packages/evidence-engine` must contain **zero** vendor or framework names (no Next.js, Tauri, Tempo, Loki, Dynatrace, or Splunk hardcoded in core).

## 3. Canonical Reference Artifacts
- **Product Spec:** `PRD.md`
- **System Design & Local OTel:** `ARCHITECTURE.md`
- **Architecture Decisions:** `DECISIONS.md`
- **UI Visual & Interaction Spec:** `docs/prototypes/rewind_workbench.html` (authoritative reference for P3 & P4 layout, color tokens, keyboard shortcuts, and Synchronized Split-Stage Scrubber).
- **Rolling Session State:** `HANDOFF.md` (git-ignored via `.git/info/exclude`).

## 4. Workflow & Delegation
- **Builder vs. Reviewer:** Delegate implementation to Builder sub-agents and independent invariant verification (determinism byte-check, twin tests, PII refusal, adapter isolation grep) to Reviewer sub-agents.
- **Phase Gates (P0 $\rightarrow$ P5):** Build strictly one phase at a time. At the end of each phase, update `HANDOFF.md` and stop for human approval with:
  1. **Plan & Decisions** (files changed + new ADRs in `DECISIONS.md`)
  2. **Verification Evidence** (exact commands run + raw pass/fail output)
  3. **Open Questions** (anything unverified in target repos)

## 5. Standard Verification Commands
- `npm run build` — build all workspace packages
- `npm test` — unit tests + twin-test suite
- `npm run test:determinism` — double-build byte-identity check
- `npm run test:pii` — default-deny masking & revealed-replay refusal
- `npm run typecheck && npm run lint` — strict TS & adapter-isolation checks