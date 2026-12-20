# P4 Synchronized Visual Stage & PR Review Mode

Branch: `prawn`
Files changed: `adapters/ui-capture/playwright/src/*`, `packages/ui-workbench/src/*`, `packages/ui-workbench/public/*`

## What to verify

Verifies the high-contrast dark **Visual Stage** (`Architecture` | `UI verification` | `State machine`) with synchronized bottom scrubber playback and the **PR Review** lens (`Dim untouched` / `Changed only`, CI Ghost-Diff drawer, provenance-gated Agent Decision Log, and `State Machine →` Safety Property jumps).

## Steps

1. Build and start the workbench:
   - `npm run build && npm run ui`
   - Open the printed `http://127.0.0.1:<port>` URL.
2. **Visual Stage (`portfolio` & `better-eng` cases):**
   - Switch between **Architecture**, **UI verification**, and **State machine** mode pills.
   - Use the bottom scrubber (`Play / Pause`, `‹`, `›`, clickable step dots, and `ArrowLeft`/`ArrowRight`/`Space`) and confirm the left step cards, 1-line caption, `N / M` counter, and right dark diagram highlight in sync.
   - In **UI verification**, confirm client boundary steps show `Direct UI boundary frame` while internal server steps show `Server step · sharing active UI frame`, alongside Web Vitals (`LCP`, `INP`, `CLS`, `TTFB`) and clickable filmstrip frames.
   - In **State machine**, confirm active state/transition highlighting and the **Safety Properties** callout panel (`verified` vs `"Can't tell"`).
3. **PR Review Mode (`better-eng` case):**
   - Toggle `Dim untouched` vs `Changed only` and `Collapse tests & docs`.
   - Click `Inspect shifted traces` on the CI Ghost-Diff strip and confirm the drawer lists volatile-ignored trace comparisons.
   - Inspect **Agent Decision Log** badges (`Human Prompt`, `Autonomous Agent Choice`, and `Unknown · no provenance`).
   - Click `State Machine →` on a Safety Property and confirm it jumps directly to **Visual Stage** in `State machine` mode at the linked step.

## Pass criteria

Visual Stage scrubbing, SVG highlights, UI verification bindings, and PR Review provenance/jumps render cleanly without console or CSP errors.
