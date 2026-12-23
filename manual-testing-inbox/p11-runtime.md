# P11 Runtime capture, data flow and replay identity

Branch: `JFinchy/rewind-investigate-lens`
Files changed: see `git log` on the branch

## What to verify

A recording of a local mock sandbox shows only what really ran, with every value
masked. Tests use small throwaway processes: no real application has been
captured, and `/runtime.html` has never been opened in a browser.

## Steps

1. `npm run build`
2. Start your own app, from a clean checkout, as a mock sandbox:
   `REWIND_SANDBOX=sandbox_mock node --inspect=127.0.0.1:9229 <entry>.ts`.
   Variables named `*ENV`, `*ENVIRONMENT` or `*STAGE` with other values are
   refused; unset them for that process (`env -u NAME ...`).
3. Before sending it any request, run
   `node adapters/runtime/node-inspector/dist/cli.js --inspector http://127.0.0.1:9229 --repo <repo> --app <appId> --break <file>:<line> --watch <name> --seconds 30 --out /tmp/run.json`
4. During the 30 seconds send one request that takes a known branch.
5. `npm run ui -- --repo <repo> --app <appId> --recording /tmp/run.json`, then open
   `http://127.0.0.1:4310/runtime.html` and move the pause slider.
6. Run step 3 again against `NODE_ENV=production` and against a sandbox without
   `REWIND_SANDBOX`.
7. Edit a source file without committing, restart the sandbox and record again.

## Pass criteria

- The taken function and arm are listed, the other arm is not.
- Every watch shows `[masked]`, `unavailable` or `refused`; `/tmp/run.json` holds no
  value from the request.
- Step 6 refuses both and writes no file. Step 7 lists nothing for the edited file
  and says why.
- The sandbox keeps serving after the capture ends.

The data flow pass and the replay gateway have no screen; their tests are
`npx vitest run data-flow gateway.pii`.
