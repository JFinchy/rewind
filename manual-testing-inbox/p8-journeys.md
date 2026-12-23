# P8 Journeys (Investigate lens)

Branch: `JFinchy/investigate-p8`
Files changed: see `git log` on the branch (ADR-018).

## What to verify

A subject's past requests laid over the pack's journeys, with stale steps,
step-by-step replay of read-only steps and suggested journeys. Automated tests
cover the rules and routes; a person needs to check the page reads honestly and
the replay buttons behave in a browser.

## Steps

1. From the repository root run `npm ci && npm run build`.
2. Make a throwaway shop repo and a capture (both in a temp folder):

```sh
export SHOP=$(mktemp -d)
git -C "$SHOP" init -q
for r in books:GET cart:POST checkout:POST; do
  mkdir -p "$SHOP/app/api/${r%:*}"
  printf 'export async function %s() {\n  return Response.json({ ok: true });\n}\n' "${r#*:}" > "$SHOP/app/api/${r%:*}/route.ts"
done
git -C "$SHOP" add -A && git -C "$SHOP" commit -qm shop
rm -r "$SHOP/app/api/checkout"
git -C "$SHOP" add -A && git -C "$SHOP" commit -qm "remove checkout"
node -e '
const [head, file] = process.argv.slice(1);
const attr = (key, value) => ({ key, value: { stringValue: value } });
const span = (n, method, route) => ({
  traceId: ("a" + n).repeat(16), spanId: "d4".repeat(8), name: method + " " + route,
  startTimeUnixNano: String(n * 1000000000), endTimeUnixNano: String(n * 1000000000 + 1000),
  attributes: [attr("http.method", method), attr("http.route", route), attr("bookshop.customer_id", "CUS-0001")],
});
require("fs").writeFileSync(file, JSON.stringify({ resourceSpans: [{
  resource: { attributes: [attr("commit.sha", head)] },
  scopeSpans: [{ spans: [span(1, "GET", "/api/books"), span(2, "POST", "/api/cart")] }],
}] }));
' "$(git -C "$SHOP" rev-parse HEAD)" "$SHOP/capture.json"
npm run ui -- --repo "$SHOP" --app bookshop --otlp "$SHOP/capture.json" \
  --pack adapters/domain/example-bookshop/dist/index.js
```

3. Open the printed URL. In **Trace**, look up `CUS-0001`, then press
   **Journeys**.
4. Press **Replay read-only steps** in the run, return to **Trace**, press it
   again.
5. Press **Step through** on the cart step.

## Pass criteria

- One run of "Buy a book", "grouped by time gap only".
- "Browse books" is `reached`, `Inferred` (joined to the run by time alone),
  with a **Replay** button. "Add to cart" is `reached` with a disabled
  **Not replayable** button. "Check out" is `not observed`, `Can't tell`.
- "Check out" is listed as stale: the head commit no longer has the entry point.
- The first journey replay plays browsing in the Visual Stage; the next says
  "Add to cart" is not replayable and does not play it.
- The page shows a warning that history may be partial. No email or customer id
  appears in the journey panel, the URL or the terminal.

Not covered here: `failed` and `Evidenced` (a key run) need a live backend or a
capture with `bookshop.checkout_id` and a status; see `journey-routes.pii` and
`journey-twins`. `skipped` cannot appear with the shipped adapters, because none
can prove its history is complete (ADR-018).
