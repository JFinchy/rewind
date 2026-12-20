# P3 Local Workbench UI

Branch: `prawn`
Files changed: `packages/ui-workbench/src/*`, `packages/ui-workbench/public/*`

## What to verify

Verifies the light-mode Vanilla ES Modules workbench served on `127.0.0.1` across all three P3 lenses (**Trace**, **Step-Through**, **History & Living Docs**), keyboard shortcuts, native `<dialog>` / `popover` interactions, and IDs-only share links.

## Steps

1. Build and start the local workbench:
   - `npm run build && npm run ui`
   - Open the printed `http://127.0.0.1:<port>` URL in a browser.
2. **Trace lens:**
   - Hover dotted tokens in the right-hand Operation panel and confirm the matching hop card in the left Hop Spine highlights.
   - Click a dotted operation token (or `Step through` button) and confirm it jumps straight to **Step-Through**.
   - Paste `4bf92f35` into the trace lookup input and click `Lookup`.
3. **Step-Through lens:**
   - Press `j` and `k` to step through execution nodes and verify the right inspector updates.
   - Press `Space` on a foldable `SERVICE` helper pill (or click `Fold / Expand`) and confirm child steps collapse/expand cleanly.
   - Switch between **Evidence & Data** (inspect Data Timeline HMAC mutation callout), **PR & Diff**, and **AI Explain** (verify `Code-only · 0 trace bytes` provenance).
4. **History & Living Docs lens:**
   - Switch cases via the sidebar dropdown to `better-eng` (`GET /api/memory`).
   - Click `Weekly Digest` (`0 LLM tokens`) and click commit dots across the 3-tier SVG swimlane (`Changed path`, `Edited logic`, `Outside path`); toggle `Show commits outside path`.
5. **Overlays & Share Link:**
   - Press `⌘K` (or `/`) to open the Command Palette `<dialog>`, filter with typing, and jump with `ArrowDown` + `Enter`.
   - Click `Zero-PII · Masked` to open the `popover` and click `Copy share link` to confirm the hash only contains `#lens=...&case=...&step=...`.

## Pass criteria

All three lenses render crisply without console/CSP errors, keyboard shortcuts (`j`/`k`/`Space`/`⌘K`/`Esc`) respond smoothly, and zero raw PII strings appear anywhere in the UI.
