# P10 Verdicts, ticket export and MCP triage

Branch: `JFinchy/rewind-investigate-lens`
Files changed: see `git log` on the branch

## What to verify

A request gets a verdict with cited evidence, or "can't tell". The new UI has
only been rendered to strings in tests, never clicked in a browser, and no real
telemetry has been judged.

## Steps

1. `npm run build`
2. `npm run ui -- --pack adapters/domain/example-bookshop/dist/index.js --repo <repo> --jaeger http://127.0.0.1:16686`
3. Open a failed request by trace id. In Step-Through press "Show verdict".
4. Press an override button, then "Clear override". Copy the export text.
5. Reload the page and press "Show verdict" again.
6. Open PR Review and read "Affected journeys".
7. Press "Blast radius" after PR Review was already open: "Affected journeys" refreshes.
8. With an incident source configured (see `p9-incidents.md`), press "Blast radius", then "PR review" on a group.
9. In an MCP client run `rewind-mcp` with the same `--pack`, `--jaeger` and `--repo` flags, and call `lookup_subject`, `verdict` and `incident_triage`.

## Pass criteria

- The verdict cites span and node ids that match the trace; a healthy request reads `cant_tell`.
- The computed verdict stays visible under an override; after a reload the override is gone.
- The export and every MCP response hold ids only: no name, email, message text or `[masked]`.
- The MCP audit log holds no argument you typed.
- On a trace that crosses services, Step-Through says how many log lines were set aside, and no arm or throw rests on one of them.
- Without history, PR rows read "Can't tell if changed", never dimmed as untouched.
