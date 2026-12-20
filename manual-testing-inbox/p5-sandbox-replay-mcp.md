# P5 Sandbox Flag Fork Bars & Auth-Gated MCP Server

Branch: `prawn`
Files changed: `adapters/gateway/inline-capture/src/*`, `packages/mcp-server/src/*`, `packages/ui-workbench/src/*`, `packages/ui-workbench/public/*`

## What to verify

Verifies interactive **Sandbox Feature Flag Fork Bars** inside Step-Through (`better-eng` `localModeOnly` toggle) and the authenticated, audited **`packages/mcp-server`** (`lookup`, `step_through`, `history_digest`).

## Steps

1. **Sandbox Feature Flag Fork Bars (`packages/ui-workbench`):**
   - Run `npm run build && npm run ui` and open `http://127.0.0.1:<port>`.
   - Select the `better-eng` (`GET /api/memory`) case and open **Step-Through**.
   - Under `if (localModeOnly)` / `FLAG`, click the `false` pill inside **SANDBOX FORK · localModeOnly**.
   - Confirm the top `Sandbox Mock Active` banner appears, the `memory.remote.fallback` log arm flips to `Evidenced`, and `memory.query.complete` moves into untaken arms.
   - Click `Reset to captured trace` and confirm the original `Evidenced` branch restores cleanly.
2. **Auth-Gated MCP Server (`packages/mcp-server`):**
   - Start loopback HTTP mode with a 16+ char token:
     `REWIND_MCP_TOKEN="dev-rewind-token-123456" npm run mcp -- --http --port 4174`
   - Confirm `curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:4174/mcp -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'` returns `401`.
   - Confirm authenticated `tools/call` for `lookup` and `history_digest` succeeds with `200` and zero raw PII.

## Pass criteria

Sandbox flag toggling updates the Step-Through tree & inspector without mutating live replay paths or leaking PII, and MCP rejects unauthenticated/revealed calls fail-closed.
