# P6 Identifier lookup (Investigate lens)

Branch: `JFinchy/rewind-investigate-lens`
Files changed: see `git log` on the branch.

## What to verify

The Trace lens lookup box accepts any identifier, resolves it to an opaque subject through a domain pack, asks when unsure, and keeps the identifier out of URLs.

## Steps

1. `npm install && npm run build`
2. `node packages/ui-workbench/dist/cli.js --pack adapters/domain/example-bookshop/dist/index.js`
3. Open `http://127.0.0.1:4310/`, keep DevTools Network open.
4. In the lookup box submit, one at a time: `ada.reader@example.com`, `000123`, `GC-0000-0000`, `BK-999999`, `nonsense`.
5. After `000123`, click **Order number (likely)**.
6. Paste the trace id shown in the header and submit.

## Pass criteria

- Email: "Subject found." with a shortened `hmac-sha256:` ref, the box empties, and neither the address bar nor any request URL contains the email.
- `000123`: two choices, nothing resolved until you pick. Picking one reports no matching subject.
- Gift card: "Can't tell: this subject source cannot search by that kind."
- `BK-999999`: "No subject matches this identifier."
- `nonsense`: "Can't tell what this identifier is. No trace or case was loaded for it.".
- Trace id: the case loads as before.
- `shared.household@example.com`: says 2 subjects match.
- Submit 300 characters after a successful lookup: the old result card disappears.
- The lookup card is readable in the layout.
