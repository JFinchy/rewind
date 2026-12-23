# P7 Subject card and request history (Investigate lens)

Branch: `JFinchy/rewind-investigate-lens`
Files changed: see `git log` on the branch.

## What to verify

After a lookup, the engineer can open a subject card and request history, then step through, replay or compare rows. Automated tests use mock backends and do not drive a real browser.

## Steps

1. `npm install && npm run build`
2. Save a synthetic capture:
   ```bash
   cat > /tmp/rewind-capture.json <<'JSON'
   {"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"bookshop-web"}},{"key":"commit.sha","value":{"stringValue":"0dec0de0dec0de0dec0de0dec0de0dec0de0de00"}}]},"scopeSpans":[{"spans":[
   {"traceId":"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1","spanId":"d4d4d4d4d4d4d4d4","name":"GET /people/ada.reader@example.com","startTimeUnixNano":"1700000000000000000","endTimeUnixNano":"1700000000100000000","attributes":[{"key":"http.method","value":{"stringValue":"GET"}},{"key":"bookshop.customer_id","value":{"stringValue":"CUS-0001"}}]},
   {"traceId":"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2","spanId":"e5e5e5e5e5e5e5e5","name":"POST /orders","startTimeUnixNano":"1700000001000000000","endTimeUnixNano":"1700000001100000000","attributes":[{"key":"http.method","value":{"stringValue":"POST"}},{"key":"bookshop.customer_id","value":{"stringValue":"CUS-0001"}}]}
   ]}]}]}
   JSON
   ```
3. `node packages/ui-workbench/dist/cli.js --pack adapters/domain/example-bookshop/dist/index.js --otlp /tmp/rewind-capture.json`
4. Open `http://127.0.0.1:4310/` with DevTools Network open. Look up `ada.reader@example.com`.
5. Click **Subject card**, then **Request history**.
6. Click **Compare** on both rows.
7. Click **Replay** on the GET row, go back to the Trace lens, then **Step through** on the other.
8. Look up `nonsense@example.org`, then `ada.reader@example.com` again and switch case in the sidebar.
9. Restart without `--otlp` and repeat the history request.
10. If a local Tempo or Jaeger is available, restart with `--tempo` or `--jaeger` and repeat step 5.

## Pass criteria

- Card: tier and join date shown, email `masked`, loyalty points `absent`, a fetched time and a source time.
- History: two rows with masked entry names; the POST row says **Not replayable**.
- Compare shows a node table; nothing claims a request ran code it did not record.
- Replay opens the Visual Stage and says nothing is re-sent. The loaded case shows `[masked]` in place of the email.
- Change the capture's `commit.sha` to `ffffffffffffffffffffffffffffffffffffffff` and restart: Step through shows "Can't tell which code produced this trace" in every lens (Trace, Step, History, Stage, PR), Trace still lists hops, and Replay is refused.
- `nonsense@example.org` leaves the input empty. Switching case removes the lookup card.
- Without `--otlp`: "Can't tell", with a mention of `--otlp`.
- No request URL or the address bar contains the email or `CUS-0001`.
- With a real backend: rows appear for spans tagged `bookshop.customer_id`, and opening one works (check ids that start with zeros).
- Tables are readable in the lookup card.
- With a real backend and `--loki`: a GET trace whose logs record `db.operation=DELETE` or `email.sent=true` is refused, including logs ingested over OTLP (trace id in structured metadata); with Loki stopped, or with no log line for the trace, playback says it can't tell.
- A loaded live or imported trace shows its own operation (or "Can't tell which entry point this trace ran") and branch `unknown`, never a sample case's description.
