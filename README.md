# Rewind — Execution Intelligence Workbench

**Rewind** is an open-source, codebase-agnostic Execution Intelligence Workbench that reconciles deterministic static AST maps (`CodeMap`) and git history (`HistoryLedger`) with telemetry (`NormalizedTrace` / `TelemetryLog`) into masked, cited execution explanations (`StepModel`).

The **Investigate lens** takes an on-call engineer from an identifier (a customer id, an order number, an incident URL, a trace id) to a verdict that cites its evidence, or says it can't tell.

> **Prime Directive:** Never tell an engineer a branch ran or a property holds when the tool only guessed. Prefer `"Can't tell"` over a confident wrong answer.

---

## Terms

- **`CodeMap`**: deterministic JSON describing one commit's entry points, code nodes and boundaries (database, HTTP, log, flag, throw).
- **`StepModel`**: one request's steps laid over a `CodeMap`, each with a certainty.
- **`Evidenced`**: a tested rule matched recorded data that decides the claim.
- **`Inferred`**: consistent with what was recorded, but not decided by it (for example, requests joined by time alone).
- **`Can't tell`** (`cant_tell` as a verdict): the data is missing, hidden or conflicting, so no claim is made.

---

## Quickstart

Requires **Node.js 22.12 or later** in the 22 line, or 24, or 26 and later: that is what the test runner declares (`package.json` says only `>=22`). Only Node 24 was tried.

```bash
npm install
npm run build
```

npm may warn that it did not run the `tree-sitter` install scripts. The build and tests passed here with that warning.

```bash
npm run typecheck
npm run lint
npm test
npm run test:determinism
npm run test:pii
```

### Try the Investigate lens with the example bookshop pack

This makes a throwaway two-route shop and a matching two-request capture, one of which fails. Run it from the repository root.

```bash
export SHOP=$(mktemp -d)
git -C "$SHOP" init -q
mkdir -p "$SHOP/app/api/books" "$SHOP/app/api/cart"
printf 'export async function GET() {\n  return Response.json({ ok: true });\n}\n' > "$SHOP/app/api/books/route.ts"
printf 'export async function POST() {\n  throw new Error("cart is unavailable");\n}\n' > "$SHOP/app/api/cart/route.ts"
git -C "$SHOP" add -A
git -C "$SHOP" -c user.name=Demo -c user.email=demo@example.com commit -qm shop
node -e '
const [head, file] = process.argv.slice(1);
const attr = (key, value) => ({ key, value: { stringValue: value } });
const span = (trace, n, method, route, status) => ({
  traceId: trace.repeat(16), spanId: "d4".repeat(8), name: method + " " + route,
  startTimeUnixNano: String(n * 1000000000), endTimeUnixNano: String(n * 1000000000 + 1000),
  attributes: [attr("http.method", method), attr("http.route", route),
    attr("http.status_code", status), attr("bookshop.customer_id", "CUS-0001")],
  ...(status === "500" ? { status: { code: 2 }, events: [{ name: "exception", attributes: [
    attr("exception.type", "Error"), attr("exception.message", "cart is unavailable")] }] } : {}),
});
require("fs").writeFileSync(file, JSON.stringify({ resourceSpans: [{
  resource: { attributes: [attr("service.name", "bookshop-web"), attr("commit.sha", head)] },
  scopeSpans: [{ spans: [span("a1", 1, "GET", "/api/books", "200"), span("a2", 2, "POST", "/api/cart", "500")] }],
}] }));
' "$(git -C "$SHOP" rev-parse HEAD)" "$SHOP/capture.json"

npm run ui -- --repo "$SHOP" --app bookshop --otlp "$SHOP/capture.json" \
  --pack adapters/domain/example-bookshop/dist/index.js
```

Open `http://127.0.0.1:4310`, then in the **Trace** lens:

1. Look up `CUS-0001`. Try **Subject card**, **Request history** and **Journeys**.
2. In the history, **Step through** the `POST /api/cart` request and press **Show verdict**: `thrown_error`, `Evidenced`, citing `R7_THROW_ERROR_EVENT`. It states that a matching throw was recorded, not that it caused the failure.
3. That request is **Not replayable** (it is a `POST`). `GET /api/books` can be replayed, and its verdict is `cant_tell`: no failure is recorded, which does not show it succeeded.
4. In **Journeys**, "Check out" is `not observed`, `Can't tell`.

`npm run ui` with no flags shows built-in sample cases instead. Stop with Ctrl-C.

---

## The Investigate lens

| Step | What you get | Where | What it will not claim |
|---|---|---|---|
| **Identifier lookup** | A domain pack names what kind of identifier you typed and resolves it to a session-only opaque subject ref. A looser match asks you to choose. | Trace lens lookup box, MCP `lookup_subject` | An unrecognised input is "Can't tell". "Cannot search by this kind" and "no subject matches" are different answers. |
| **Subject card** | The facts the pack declares, each `allowed`, `masked` or `absent`. Fetched per request, not stored. | **Subject card** button | Undeclared facts are dropped. |
| **Request history** | The subject's requests from imported captures and searchable backends, with replay eligibility and node-by-node compare. | **Request history** button | Says when the list may be partial. |
| **Journeys** | The pack's product paths laid over those requests (`reached`, `failed`, `not observed`), stale steps and suggested journeys. | **Journeys** button | Time-gap grouping is at most `Inferred`. A step not seen is "Can't tell". |
| **Replay** | Plays the captured trace back in the Visual Stage. Nothing is re-sent. | **Replay** on a row or step | Refused when a write is recorded or the trace cannot be judged read-only. |
| **Step-Through** | The request's code path at its own commit, with a certainty on each step. | **Step through** | A trace whose commit matches no loaded code map has no steps. |
| **Incidents and blast radius** | Masked incident, releases around it, a candidate release, failed traces grouped by evidenced path, links to PR Review. | Paste an incident URL into the lookup box, then **Blast radius** | The release is a candidate, not a cause. |
| **Verdict, override, export** | `dependency_error`, `thrown_error`, `request_rejected` or `cant_tell`, with cited rule, node and span ids. A human override is shown beside the computed verdict, not instead of it, and is not stored. The ticket export holds ids only. | Step-Through **Show verdict**, MCP `verdict` | No root cause and no "it succeeded". |
| **MCP tools** | `lookup_subject`, `incident_triage`, `verdict`, plus `lookup`, `step_through`, `history_digest`. `lookup` and `step_through` see the same cases as `verdict`. | `rewind-mcp` | Arguments are not echoed; the three investigation tools audit only ids they produced. |
| **Runtime capture** | What a local mock sandbox entered, and masked watches at breakpoints. | Capture CLI, then `/runtime.html` | Never says code did not run. |
| **Data flow** (library) | Static "may flow" report from entry point parameters. | `buildDataFlow` in `@rewind/map-builder` | Lists what it cannot follow and clears `complete`. |
| **Replay identity** (library) | Adds a token with an expiry to one read-only request against a pinned loopback sandbox. | `createReplayGateway`, `createReplayIdentity` in `@rewind/adapter-inline-capture` | Not wired to any page or route. |

### The on-call journey

```mermaid
flowchart TD
    start(["On-call: what happened?"]) --> box["Lookup box (Trace lens)"]
    box -->|"incident URL"| inc["Masked incident; releases, or Can't tell"]
    box -->|"identifier"| det{"Which kind?"}
    box -->|"trace id"| trace["One recorded request"]
    det -->|"unrecognised"| ct1["Can't tell"]
    det -->|"looser match"| pick["You choose the kind"]
    det -->|"exact"| subj{"Subject found?"}
    pick --> subj
    subj -->|"no, or cannot search"| none["No match, or Can't tell"]
    subj -->|"yes"| views["Subject card, Request history, Journeys"]
    views --> trace
    inc --> blast["Blast radius: traces grouped by evidenced path"]
    blast --> trace
    blast --> pr["PR Review: journeys that may be affected"]
    trace --> commit{"commit.sha matches loaded code?"}
    commit -->|"no"| ct2["Can't tell which code ran"]
    commit -->|"yes"| steps["Step-Through"]
    trace --> ro{"Recorded evidence shows only reads?"}
    ro -->|"yes"| replay["Replay: plays the capture, sends nothing"]
    ro -->|"write or unknown"| norep["Not replayable, or Can't tell"]
    steps --> verdict{"Enough evidence of one failure?"}
    verdict -->|"no"| ct3["cant_tell"]
    verdict -->|"yes"| cited["Cited verdict"]
    cited --> override["Optional human override, shown beside it"]
    ct3 --> override
    override --> export["Ids-only ticket export"]
```

### Architecture and trust boundaries

```mermaid
flowchart LR
    subgraph sources["Sources: read only"]
        repo[("Target git repo")]
        tel[("Traces, logs, capture files")]
        ext[("Incident and release APIs")]
    end
    subgraph adapters["Adapters"]
        lang["Languages: TypeScript, Rust IPC, Go"]
        apm["APM, logs, history"]
        inc["Incident, deploys"]
    end
    pack["Domain pack: your module, trusted code"]
    subgraph core["Core: no vendor or framework names"]
        model["core-model: schemas and ports"]
        mask["masker: deny by default"]
        map["map-builder, history-differ"]
        ev["evidence-engine"]
    end
    subgraph serve["Loopback only"]
        wb["Workbench: GET and HEAD"]
        mcp["MCP server: token required"]
    end
    repo -->|"git archive"| lang
    repo -->|"git log, git diff"| map
    lang --> map
    tel -->|"ingest"| apm
    ext -->|"GET"| inc
    apm --> mask
    inc --> mask
    pack --> mask
    apm -->|"searches carry subject ids"| tel
    mask --> ev
    map --> ev
    model -.- ev
    ev --> wb
    ev --> mcp
    wb --> you(["Engineer's browser"])
    mcp --> agent(["MCP client"])
    mcp -->|"history_digest: configured roots and --repo only, unless unrestricted"| other[("Other local git repos")]
```

```mermaid
flowchart LR
    subgraph mock["Your machine: local mock sandbox"]
        app["App with REWIND_SANDBOX=sandbox_mock"]
    end
    cap["Capture CLI: node-inspector"]
    file[("Recording file: values masked")]
    wb["Workbench: /runtime.html"]
    repo[("Target git repo")] -->|"git archive, read only"| cap
    cap -->|"attaches, breakpoints pause it"| app
    app -->|"loopback inspector"| cap
    cap --> file
    file -->|"--recording"| wb
```

The session HMAC key, subject refs, verdict overrides and the replay identity token are held in memory only. On disk, Rewind writes the recording file (`--out`, refused inside the target repository), the MCP audit log (`--audit-log`), temporary extracts of the commit being read and, for the built-in samples, temporary sample repositories. The temporary directories are removed afterwards, but a hard kill can leave `rewind-archive-*` or `rewind-showcase-*` in the OS temp directory. The domain pack runs with the server's privileges, so load only one you trust.

---

## Using it on your own system

### Workbench flags

`npm run ui -- --help` lists them.

| Flag | Purpose |
|---|---|
| `--port <n>` | Port on `127.0.0.1` (default 4310) |
| `--repo <path>`, `--ref <sha>`, `--app <id>`, `--entry <id>` | Code to explain traces with (one repository; read only) |
| `--pack <module>` | Domain pack. This runs its code. |
| `--otlp <file>` | OTLP JSON/JSONL capture of traces and logs (repeatable) |
| `--tempo <url>`, `--jaeger <url>` | Trace backends |
| `--loki <url>` | Log backend |
| `--incident-host <host>`, `--incident-api <url>` | Incident source (needs `REWIND_INCIDENT_TOKEN`) |
| `--deploys-api <url>` | Release source (`REWIND_DEPLOYS_TOKEN` for private repositories) |
| `--recording <file>` | Runtime recording for `/runtime.html` (repeatable) |

### Writing a domain pack

A pack is a module that exports `domainPack`: a manifest (data) and a subject adapter (code). Keep it in your own repository; see [`adapters/domain/example-bookshop/src/index.ts`](./adapters/domain/example-bookshop/src/index.ts) for every section, including `journeys`, `incidentServices` and `appServices`. A minimal plain JavaScript pack:

```js
export const domainPack = {
  manifest: {
    schemaVersion: '1.0.0',
    packId: 'my-shop',
    subjectType: 'customer',
    identifierKinds: [
      { kind: 'customer_id', label: 'Customer id', sensitive: false, exactPattern: '^CUS-\\d{4}$' },
    ],
    cardFacts: [{ key: 'plan', label: 'Plan', disclosure: 'allowed', values: ['free', 'paid'] }],
    history: { attribute: 'myshop.customer_id', identifierKind: 'customer_id', service: 'my-shop-web' },
  },
  subjectAdapter: {
    async resolveSubject({ kind, value }) {
      if (kind !== 'customer_id') return { status: 'unsupported' };
      return { status: 'found', nativeIds: [value] };
    },
    async fetchCard() {
      return { status: 'found', facts: { plan: 'free' } };
    },
  },
};
```

- Patterns are anchored regular expressions. `exactPattern` resolves at once; `likelyPattern` asks the user first.
- Mark personal identifiers `sensitive: true`. Declare every personal fact `masked`. As a backstop, a key matching a built-in list of personal names (email, name, phone, address, contact, handle, login and so on) cannot be `allowed`.
- Cleartext is denied by default even for an `allowed` fact. A word is shown only if the fact lists it in `values`, its key ends in `category`, `level`, `plan`, `status`, `tier` or `type`, and it passes the structural scrubber. A date is shown only under `member_since`, `customer_since`, or `created`, `updated`, `expires` or `renews` with `_at` or `_on`. A number is shown only under a key ending in `count`, `points` or `total`. Booleans are shown. A pack that lists personal words in `values` would show them.
- `appServices` lists the service names that are one app: `[{ appId: 'my-shop', services: ['my-shop-web', 'my-shop-api'] }]`. When the entry span's service is in the list, spans and log lines of the others count like its own, except a request one of them serves: a `server` or `consumer` span reached through a `client` or `producer` span, and everything below it, is a separate request. Names must match exactly what telemetry records; a hidden or masked name never matches.
- `history.identifierKind` must be a non-sensitive kind, because its value goes into backend search URLs. All-digit ids are never searched.
- A journey with an `appId` only counts requests from the app loaded with that `--app`.

### Connecting telemetry and logs

Your service's traces need:

- `commit.sha` (or `vcs.commit.sha`) equal to the commit loaded with `--repo`/`--ref`. Without it there are no steps.
- One `service.name` used consistently by spans and logs, or the pack's `appServices` when the app uses several.
- For HTTP routes, a span of kind `server`. Below another service's spans (a gateway, an instrumented browser) it must also record the trace's own `commit.sha` as a full 40 or 64 character hash (a resource attribute does) or belong to a declared app service. Where no span kind is recorded, the route span must be the trace root.
- The pack's `history.attribute` on spans, for request history.

```bash
# imported captures: no backend needed
npm run ui -- --repo <repo> --app <appId> --pack <module> --otlp <capture.json>

# local backends (remote URLs are accepted too: see Limits)
npm run ui -- --repo <repo> --app <appId> --pack <module> --tempo http://127.0.0.1:3200 --loki http://127.0.0.1:3100
npm run ui -- --repo <repo> --app <appId> --pack <module> --jaeger http://127.0.0.1:16686
```

Local stacks are in [`ops/`](./ops/); see [`docs/otel-prep/`](./docs/otel-prep/README.md). Backend history searches cover the last 24 hours and at most 50 traces. With `--loki`, a request with no log line cannot be replayed. These backend commands follow the CLI source; they have not been run against real backends.

### Connecting incidents and releases

Declare `incidentServices` in your pack (incident service id, telemetry service, repository, environment). Up to 300 releases of an environment are read (at most 305 requests per incident opened; without `REWIND_DEPLOYS_TOKEN` the vendor's anonymous rate limit is far lower). Export the credentials in your shell; do not put them on the command line or in a file in this repository.

- `REWIND_INCIDENT_TOKEN`: required with `--incident-host`.
- `REWIND_DEPLOYS_TOKEN`: turns on the release source.

```bash
npm run ui -- --pack <module> --repo <repo> --jaeger http://127.0.0.1:16686 \
  --incident-host <your-account>.pagerduty.com --deploys-api https://api.github.com
```

Then paste an incident URL into the lookup box. Tokens are read once and removed from the process environment before the pack loads. This path is tested against local mock servers only.

### MCP server

`npm run mcp -- --help` lists the flags. It accepts the workbench's source flags (`--repo`, `--ref`, `--app`, `--entry`, `--pack`, `--otlp`, `--tempo`, `--loki`, `--jaeger`, `--incident-host`, `--incident-api`, `--deploys-api`). Without them, the investigation tools (`lookup_subject`, `incident_triage`, `verdict`) have nothing to answer from.

`lookup`, `step_through` and `history_digest` by `caseId` see the same cases `verdict` does: the `--repo` case (or the built-in samples without `--repo`), one `imported-<trace id prefix>` case per `--otlp` trace (the first 100), and traces loaded during the session. A trace whose id has the format of a sensitive identifier is left out. This is tested in process, not with a real MCP client.

```bash
# Token: at least 16 characters, no whitespace
export REWIND_MCP_TOKEN="replace-with-16plus-char-secret"

# HTTP on loopback, at http://127.0.0.1:4174/mcp with "Authorization: Bearer <token>"
npm run mcp -- --http --port 4174 --allowed-repo-root <repo>

# stdio (--silent keeps the npm banner out of stdout)
npm run --silent mcp -- --allowed-repo-root <repo> --repo <repo> --app <appId> --pack <module> --otlp <capture.json>
```

A typical stdio client entry (field names vary by client, and no particular client has been tried):

```json
{
  "mcpServers": {
    "rewind": {
      "command": "node",
      "args": ["/abs/path/rewind/packages/mcp-server/dist/cli.js", "--allowed-repo-root", "/abs/path/repo", "--repo", "/abs/path/repo", "--app", "my-app", "--pack", "/abs/path/pack.mjs", "--otlp", "/abs/path/capture.json"],
      "env": { "REWIND_MCP_TOKEN": "replace-with-16plus-char-secret" }
    }
  }
}
```

For `verdict`, give a `traceId` or a `caseId` that `lookup` lists.

Other options:

- `--host <loopback>` for HTTP mode.
- `--audit-log <path>`: append sanitized `AuditRecord` JSONL lines to a file.
- `--allowed-repo-root <dir>` (repeatable) or `REWIND_MCP_ALLOWED_REPO_ROOTS` (delimited by `path.delimiter`): the directories `history_digest` `repoPath` may read, along with `--repo`. The path and the top level of the git repository holding it must both be inside one, so allowing a subfolder of a repository is not enough. **With none of these, every `repoPath` is refused.**
- `--unrestricted-repo-paths`: lets a client holding the token have `history_digest` read any local git repository the server's user can read. It cannot be combined with `--allowed-repo-root`.

### Runtime capture

For TypeScript that Node runs by type stripping, in a local mock sandbox only. Start your app from a clean checkout:

```bash
REWIND_SANDBOX=sandbox_mock node --inspect=127.0.0.1:9229 server.ts
```

Capture refuses the process if it looks hosted, or if a variable named `ENV`, `ENVIRONMENT` or `STAGE`, or ending in `_ENV`, `_ENVIRONMENT` or `_STAGE` (any case), has a value other than empty, `development`, `dev`, `test`, `testing`, `local`, `sandbox` or `sandbox_mock`. Unset such variables for that process with `env -u NAME`. Then, in a second shell, start the capture and send your requests while it records:

```bash
node adapters/runtime/node-inspector/dist/cli.js \
  --inspector http://127.0.0.1:9229 --repo <repo> --app <appId> \
  --break app/api/price/route.ts:4 --watch qty --seconds 30 --out /tmp/run.json

npm run ui -- --repo <repo> --app <appId> --recording /tmp/run.json
# open http://127.0.0.1:4310/runtime.html
```

Other flags: `--ref`, `--app-root` (where the process loads the repository from). `--out` must be a new file outside the repository: its checkouts (the main one included, when you record from a linked worktree) and its git directory are refused. With `git --separate-git-dir` the main checkout cannot be found from a linked worktree, so only the git directory and linked worktrees are refused. Only files reached from a recognised entry point are in the code map, so a breakpoint elsewhere is refused.

---

## Core Invariants

1. **Determinism:** Building a `CodeMap` for the same commit SHA twice produces byte-identical canonical JSON (pinned TypeScript compiler version, UTF-16 sorted object keys, zero timestamps inside maps).
2. **Twin Tests:** Every `Evidenced` rule in `packages/evidence-engine` ships with both a *Removal twin* and a *Corruption twin* that downgrade to `"Can't tell"` when the deciding datum is missing or corrupted.
3. **Zero-PII Storage:** Deny-by-default masking (`{ key, state, display }`) with closure-scoped in-memory session HMAC fingerprints; `revealed: true` / `unmasked: true` requests are refused across Step-Through, Workbench, Gateway Replay, and MCP. Pattern scrubbing has a known gap: see [Limits](#limits).
4. **Read-Only Target Repos:** Target repositories are inspected strictly via read-only `git archive`, `git rev-parse`, `git ls-tree`, `git log`, `git diff` and `git diff-tree`—never modified.
5. **Read-Only Replay:** No page or MCP tool sends a live replay. **Replay** plays back a captured trace. The live runner (`runReadOnlyReplay`) is a library only, and rejects mutations (`POST`/`PUT`/`PATCH`/`DELETE`, HTTP method-override headers, redirects, GraphQL `mutation`/`subscription`, and `readOnly: false`). Feature Flag Fork Bars are an in-process simulation labelled `sandbox_mock`; they contact no stack. In the workbench only one built-in sample (`repo-b-memory-route`) has fork data. The workbench and MCP `step_through` refuse flag overrides on anything but a built-in sample, so a fork is never shown for an imported capture, a live trace or a case built from your repository.
6. **Code-Only AI:** AST explanations read only static `CodeMap` and `HistoryLedger` data (`traceBytesRead: 0`) cached by `(astHash + commitSha)`.
7. **Adapter Isolation:** `packages/core-*` and `packages/evidence-engine` contain zero vendor or framework tokens (enforced by `npm run lint`).

---

## Monorepo Layout

### Core Packages (`packages/`)
- `packages/core-model` — Framework-agnostic schemas & validators (`EntryPoint`, `BoundaryEdge`, `CodeMap`, `StepModel`, `HistoryLedger`, `VisualStage`, `MaskedField`). Zero runtime dependencies.
- `packages/map-builder` — Deterministic `CodeMap` extraction via `git archive <sha>` and language adapters.
- `packages/history-differ` — 3-tier `--first-parent` git history classifier (`changed_path`, `edited_logic`, `outside_path`).
- `packages/masker` — Default-deny PII scrubber and ephemeral session HMAC data timeline fingerprinter.
- `packages/evidence-engine` — Pure `stepThrough()` and `verdict()` with `R1`–`R7` step rules, `R8` deploy window and `R9`–`R10` runtime rules, each with twin tests.
- `packages/ui-workbench` — Loopback-only Vanilla ES Modules workbench serving Trace (with the Investigate lens), Step-Through (with simulated Flag Fork Bars on one built-in sample), History & Living Docs, Synchronized Visual Stage, and PR Review Mode.
- `packages/mcp-server` — Auth-gated, loopback-only, zero-PII JSON-RPC MCP server exposing `lookup`, `step_through`, `history_digest`, `lookup_subject`, `incident_triage`, and `verdict` (stdio & HTTP transports). `lookup` and `step_through` cover the same cases as `verdict`.

### Adapters (`adapters/`)
- `adapters/languages/typescript` — TypeScript Compiler API extractor (`http_route`, `server_action`, `graphql_resolver`, `ui_trigger`, `ipc_invoke`, feature flags, DB/HTTP/log/throw boundaries).
- `adapters/languages/tauri-rust` — `tree-sitter-rust` IPC extractor linking frontend `invoke()` boundaries to Rust `#[tauri::command]` handlers.
- `adapters/languages/go` (`@rewind/adapter-go`) — `tree-sitter-go` static AST extractor (`net/http`, Gin, Chi, gRPC, feature flags, DB/HTTP/log/error boundaries) with zero Go toolchain dependency.
- `adapters/apm/tempo` & `adapters/logs/loki` — Local OpenTelemetry Tempo & Loki adapters.
- `adapters/apm/jaeger` (`@rewind/adapter-jaeger`) — Jaeger v2 / Query API trace adapter with mask-at-ingestion scrubbing.
- `adapters/apm/otlp-file` (`@rewind/adapter-otlp-file`) — Offline OTLP JSON / JSONL trace & log file adapter.
- `adapters/apm/datadog` (`@rewind/adapter-datadog`) — Datadog APM trace adapter normalizing spans through `SessionMasker`. Library only: no CLI flag uses it.
- `adapters/ui-capture/playwright` — Playwright frame linker and read-only asset discovery. No CLI flag: the workbench uses it for the built-in samples, and for a `--repo` only when the app id is `repo-a`.
- `adapters/gateway/inline-capture` — Fail-closed read-only HTTP/GraphQL replay runner, in-process flag-fork simulator and the replay identity library.
- `adapters/history/request-history` — Request history over a searchable APM or imported captures.
- `adapters/incident/pagerduty` & `adapters/deploys/github` — Incident and release sources.
- `adapters/runtime/node-inspector` — Capture CLI for a local mock sandbox.
- `adapters/domain/example-bookshop` — Example domain pack with invented data.

---

### Optional Verification Environment Variables

- **Real-repo integration & determinism suites** (skipped safely when unset):
  - `REWIND_REPO_A=/path/to/repo-a`
  - `REWIND_REPO_B=/path/to/repo-b`
  - `REWIND_REPO_C=/path/to/repo-c`
- **Live local telemetry stacks** (see [`ops/otel-lgtm/docker-compose.yml`](./ops/otel-lgtm/docker-compose.yml), [`ops/otel-collector/`](./ops/otel-collector/), [`ops/jaeger/`](./ops/jaeger/), and [`docs/otel-prep/README.md`](./docs/otel-prep/README.md)):
  - `REWIND_LIVE_OTEL_TEST=1`

---

## Limits

**Not verified**

- No real Tempo, Jaeger, Loki, PagerDuty or GitHub service has been queried. Those adapters are tested against mocks and local stand-ins, so their behaviour against the real thing is unknown.
- No screen has been manually verified, including Step-Through, History, Visual Stage, PR Review and the flag fork bars. No real application has been captured or judged.
- Every item in [`manual-testing-inbox/PRIORITIES.md`](./manual-testing-inbox/PRIORITIES.md) is still unchecked.

**Reads "Can't tell" by design**

- **Strict single service.** Only the request's own spans and logs under one entry service are evidence, or under the services a pack declares as one app. An undeclared downstream service, or logs named differently from spans, are set aside. Two services serving the matched route in one trace prove neither, declared or not. Two requests matching one entry point in a trace prove neither.
- **`commit.sha` is required.** A trace without a matching one has no steps.
- **HTTP entry spans** must be `server` spans, or the trace root where no kind is recorded. Behind a gateway or browser they also need the full `commit.sha` or a declared service, as above.
- **More than 300 releases** in an environment, any release page or status that could not be read, or a release list that changed while it was paged: the deploy window rule gives no `Evidenced` answer.
- **`skipped` never appears** with the shipped history adapters, because none can prove its history is complete.
- **Runtime capture** covers only type-stripped TypeScript (`.ts`, `.mts`, `.cts`). Built, bundled or source-mapped code, worker threads and child processes are not covered.
- A failed request whose cause was not instrumented, a throw answered with a 4xx, and the built-in sample cases in the workbench get `cant_tell`.

**No screen or route**

- The replay identity hook is a library only, pinned to loopback sandbox origins. It requires an expiry in the future but sets no maximum lifetime.
- Nothing reads the data flow report yet.

**Access and egress**

- The workbench has no authentication. It listens on loopback and checks the `Host` header, so any local user or process that can reach the port can read it.
- `--tempo`, `--jaeger` and `--loki` accept remote hosts. History searches then send subject ids off your machine.

**Cannot be detected**

- Scrubbing is pattern based. It cannot catch a person's name or a letters-only token.
- Replay eligibility judges only what was recorded. A write that was not instrumented is invisible, so "read-only" is not proof that nothing was written.
- It also cannot see a write described only by a log message, or logged more than 5 minutes outside the trace.
- Hiding or losing one branch arm's telemetry can leave the other looking like the only one.
- A loopback port can be a tunnel, and a process that calls itself a sandbox may still use a real database.

---

## Documentation

- Product specification: [`PRD.md`](./PRD.md)
- System architecture & local OTel topology: [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- Architecture Decision Records (`ADR-001`–`ADR-022`): [`DECISIONS.md`](./DECISIONS.md)
- Engineering invariants & workflow rules: [`AGENTS.md`](./AGENTS.md)
- Local OTel instrumentation prep guides: [`docs/otel-prep/README.md`](./docs/otel-prep/README.md)
- Go OTel prep guide: [`docs/otel-prep/go.md`](./docs/otel-prep/go.md)
- Multi-APM backends & OTel Collector guide: [`docs/otel-prep/apm-backends.md`](./docs/otel-prep/apm-backends.md)

---

## License

[MIT](./LICENSE)
