# P9 Incidents, releases and blast radius

Branch: `JFinchy/investigate-p9`
Files changed: see `git log` on the branch

## What to verify

Pasting an incident URL shows the masked incident, what was released, and failed
traces grouped by path. Automated tests use local mock servers only, so the real
incident and release APIs have never been called.

## Steps

1. `npm run build`
2. Copy `adapters/domain/example-bookshop` to a pack outside this repo and set
   `incidentServices` to a real test service id, repository and environment.
3. Export `REWIND_INCIDENT_TOKEN` (read-only API key) and, for a private
   repository, `REWIND_DEPLOYS_TOKEN` in your own shell. Do not put them in a file.
4. `npm run ui -- --pack <pack module> --incident-host <you>.pagerduty.com --deploys-api https://api.github.com --jaeger http://127.0.0.1:16686 --repo <repo>`
5. In the Trace lens, paste an incident URL and press Lookup.
6. Press "Blast radius" and open one listed trace.

## Pass criteria

- Title, alert, log entry and change texts all show `[masked]`; no name or email anywhere.
- The release line's commit and time match what the repository's deployments page shows.
- The candidate is labelled "not a cause".
- Truncated or unreadable sections say so; none shows as simply empty.
- An incident URL on another host is refused.
