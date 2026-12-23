# P12 Investigate lens follow-ups

Branch: `JFinchy/rewind-investigate-lens`
Files changed: see `git log` on the branch

## What to verify

App services, span-kind entry matching, release paging, MCP scope and card
cleartext were tested with synthetic data and mock servers only. Real telemetry
and a real release list may look different.

## Steps

1. `npm run build`
2. Load a trace of a service behind a gateway or instrumented browser
   (`--repo <repo> --app <appId> --otlp <capture.json>` or `--jaeger <url>`) and
   **Step through** it.
3. In a pack, declare `appServices` for an app whose logs or downstream spans use
   another `service.name`; step through the same request with and without it.
4. Open an incident for an environment with more than 30 releases, with
   `REWIND_DEPLOYS_TOKEN` exported.
5. In an MCP client, call `history_digest` with a `repoPath` outside the roots,
   then `lookup` and `step_through` on an imported trace.
6. Press **Subject card** with your own pack, listing each word fact's `values`.

## Pass criteria

- Step 2: the entry is `Evidenced` only if the route span is your service's; a
  downstream service's route of the same name is never named as the entry. A
  call the request made into another service shows as the call, not as that
  service's own database or log steps.
- Step 3: the other service's records are `Evidenced` only with the declaration.
- Step 4: releases beyond 30 are read; the deploy window names the right commit
  or says it can't tell, and an unchanged release list is not reported truncated.
- Step 5: the outside path is refused; the imported case is listed and steps.
- Step 6: no personal value is in cleartext, and the facts you expect still show.
