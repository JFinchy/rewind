# OTel Prep Guide — `mouthpiece`

> [!WARNING]
> **Apply only after approval.** These templates live in Rewind under `docs/otel-prep/patches/mouthpiece/` and have NOT been applied to `/Users/jacobfinch/orca/projects/dev-whisper`.

## 1. Target Repo Facts (`origin/main` `210eef9`, v0.6.8)
- **Path:** `/Users/jacobfinch/orca/projects/dev-whisper`
- **Git Status:** Local `main` (`a3c88d8`, v0.6.1) is **57 commits behind** `origin/main` (`210eef9`, v0.6.8), and the working tree currently has local edits.
- **Stack:** Tauri v2 (`tauri = "2"`), React `19.1.0` + Vite `7.3.x`, TypeScript `~5.8.3`, Rust edition `2021` (`src-tauri/Cargo.toml`)
- **IPC Surface:** 137 `#[tauri::command]` / `#[tauri::command(async)]` handlers registered in `src-tauri/src/lib.rs:437` (`tauri::generate_handler![...]`) and ~159 `invoke(...)` calls across `src/`
- **Logging & Dev Modes:**
  - `src-tauri/src/logging.rs` — custom `applog!` ring buffer + `app.log` mirror with `LOG_TRANSCRIPTS` (`false` by default; `said()` redacts to `<N chars>`)
  - `dev:mock` script (`VITE_MOCK_BACKEND=1 vite --port 1430`) and `tauri dev` (`vite` on `:1420`)
  - `src-tauri/tauri.conf.json` — `devCsp: null`, prod CSP `connect-src 'self' ipc: http://ipc.localhost`

---

## 2. Git Pre-Flight & Package Install

Run in `/Users/jacobfinch/orca/projects/dev-whisper` **before** applying any patch:

```bash
git status
# Inspect and stash any local working-tree edits first:
# git stash push -m "pre-otel-prep"
git switch main
git pull --ff-only
```

Install frontend OTel dependencies (dev-only):

```bash
bun add -D \
  @opentelemetry/api \
  @opentelemetry/sdk-trace-web \
  @opentelemetry/exporter-trace-otlp-http \
  @opentelemetry/resources
```

---

## 3. Apply Patch Templates

1. **Copy frontend `tracedInvoke` wrapper (`src/lib/tracedInvoke.ts`):**
   ```bash
   cp docs/otel-prep/patches/mouthpiece/src/lib/tracedInvoke.ts \
      /Users/jacobfinch/orca/projects/dev-whisper/src/lib/tracedInvoke.ts
   ```
   - Guarded by `import.meta.env.VITE_REWIND_OTEL_ENABLED === '1'`.
   - Passes W3C `traceparent` via **Tauri v2 IPC HTTP headers** (`invoke<T>(cmd, args, { headers: { traceparent } })`) — zero changes to Rust command argument structs.

2. **Add Vite dev proxy (`vite.config.ts`):**
   - Merge the `server.proxy` block from [`patches/mouthpiece/vite.config.otel.snippet.ts`](./patches/mouthpiece/vite.config.otel.snippet.ts) into `vite.config.ts`.
   - Proxies `/otel/v1/traces` -> `http://127.0.0.1:4318/v1/traces` only when `VITE_REWIND_OTEL_ENABLED === '1'`.

3. **Add optional `otel` Cargo feature (`src-tauri/Cargo.toml`):**
   - Merge [`patches/mouthpiece/src-tauri/Cargo.otel.snippet.toml`](./patches/mouthpiece/src-tauri/Cargo.otel.snippet.toml) into `src-tauri/Cargo.toml`.
   - Feature `otel` is **OFF by default**, so standard builds and `cargo test --lib` are untouched.
   - Uses `opentelemetry_sdk = "0.27"` with `rt-tokio` (aligning with Tauri v2's `tauri::async_runtime`) and `opentelemetry-otlp = "0.27"` (`http-proto` + `reqwest-client`).
   - Run `cd src-tauri && cargo check --features otel` immediately after merging to verify exact feature/version resolution against `Cargo.lock`.

4. **Copy Rust OTel module (`src-tauri/src/otel.rs`) & wire into `src-tauri/src/lib.rs`:**
   ```bash
   cp docs/otel-prep/patches/mouthpiece/src-tauri/src/otel.rs \
      /Users/jacobfinch/orca/projects/dev-whisper/src-tauri/src/otel.rs
   ```
   In `src-tauri/src/lib.rs`:
   - Declare the gated module:
     ```rust
     #[cfg(feature = "otel")]
     mod otel;
     ```
   - Initialize inside `run()` (keep `_otel_guard` alive for the lifetime of `run()`):
     ```rust
     #[cfg(feature = "otel")]
     let _otel_guard = otel::init_otel();
     ```
   - Wrap the central `invoke_handler` at `src-tauri/src/lib.rs:437` without altering any of the 137 `#[tauri::command]` signatures:
     ```rust
     #[cfg(feature = "otel")]
     let app_builder = app_builder.invoke_handler(otel::traced_invoke_handler(
         tauri::generate_handler![ /* existing 137 commands */ ],
     ));
     #[cfg(not(feature = "otel"))]
     let app_builder = app_builder.invoke_handler(
         tauri::generate_handler![ /* existing 137 commands */ ],
     );
     ```
     *(Or wrap via a tiny `#[cfg(feature = "otel")]` helper function that takes `tauri::generate_handler![...]` directly.)*

5. **Add additive `applog!` bridge (`src-tauri/src/logging.rs`):**
   - Merge the `#[cfg(feature = "otel")]` `tracing::info!` hook from [`patches/mouthpiece/src-tauri/src/logging.otel.snippet.rs`](./patches/mouthpiece/src-tauri/src/logging.otel.snippet.rs) into `logging::emit()`.

---

## 4. Zero-PII Rules (CRITICAL)

- **Keep `LOG_TRANSCRIPTS` OFF (`false`):** In `Settings > Privacy`, leave *"Include transcript text in logs"* disabled during any Rewind capture session so `logging::said()` emits `<N chars>` rather than dictated text.
- **Never record `invoke` arguments or payloads:** `tracedInvoke` and `otel::traced_invoke_handler` record ONLY the command name (`rpc.method` / `command`), never `invoke.message.payload()`, clipboard entries, or audio buffers.
- **Production CSP remains closed:** `tauri.conf.json` (`connect-src 'self' ipc: http://ipc.localhost`) is untouched; OTLP HTTP export only runs in dev (`devCsp: null`).

---

## 5. Running & Port Collision Check

Mouthpiece runs Vite on `:1420` (Tauri dev) and `:1430` (`dev:mock`), so it has **no `:3000` port collision** with Grafana (`:3000`).

### Option A — Mock Frontend Mode (`dev:mock`, no Rust compilation needed)
```bash
VITE_REWIND_OTEL_ENABLED=1 bun run dev:mock
```
Open `http://127.0.0.1:1430` and verify `mouthpiece-webview` spans arrive in Grafana Tempo (`http://127.0.0.1:3000`).

### Option B — Full Tauri IPC Mode (Browser -> Tauri HTTP `traceparent` -> Rust `tracing`)
```bash
REWIND_OTEL_ENABLED=1 \
VITE_REWIND_OTEL_ENABLED=1 \
bun run tauri dev -- --features otel
```
Trigger any IPC command wrapped by `tracedInvoke` and verify the linked `mouthpiece-webview` (`tauri.invoke.<cmd>`) -> `mouthpiece-rust` (`tauri.ipc`) span tree in Tempo.
