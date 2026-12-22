# OTel Prep Guide — `repo-a`

> [!WARNING]
> **Apply only after approval.** These templates live in Rewind under `docs/otel-prep/patches/repo-a/` and have NOT been applied to `<path-to-repo-a>`.

## 1. Target Repo Facts
- **Path:** `<path-to-repo-a>`
- **Git Status:** `main` == `origin/main` (in sync)
- **Framework:** Next.js `16.1.6` (App Router under `src/app/`), React `19.2.4`, TypeScript `5.9.3`
- **Key Files:**
  - `next.config.js` — declares `serverExternalPackages: ['resend', '@react-email/render', 'html-to-text']` and `images`
  - `tsconfig.json` — defines `@/lib/*` -> `./src/app/lib/*`
  - `src/app/actions/send-message.ts` — `'use server'` Server Action using Zod v4 + `resend.emails.send(...)`
  - Playwright specs: `repo-a.spec.ts`, `visual-regression.spec.ts`, `interactions.spec.ts`, `accessibility.spec.ts`, `performance.spec.ts`

---

## 2. Git Pre-Flight & Package Install

Run in `<path-to-repo-a>` after approval:

```bash
git status
git switch main
git pull --ff-only

npm install --save-dev \
  @opentelemetry/sdk-node \
  @opentelemetry/auto-instrumentations-node \
  @opentelemetry/exporter-trace-otlp-http \
  @opentelemetry/api
```

---

## 3. Apply Patch Templates

1. **Copy Node OTel bootstrap:**
   ```bash
   cp docs/otel-prep/patches/repo-a/src/instrumentation.ts \
      <path-to-repo-a>/src/instrumentation.ts
   ```
   - Uses Next.js 16 native `register()` in `src/instrumentation.ts` (no `experimental.instrumentationHook` flag needed).
   - Strict opt-in: no-op unless `REWIND_OTEL_ENABLED=1` and `NEXT_RUNTIME=nodejs`.
   - Exports traces to `${OTEL_EXPORTER_OTLP_ENDPOINT || 'http://127.0.0.1:4318'}/v1/traces` with `service.name: 'repo-a'`.

2. **Copy Server Action zero-PII span helper:**
   ```bash
   mkdir -p <path-to-repo-a>/src/app/lib
   cp docs/otel-prep/patches/repo-a/src/app/lib/otel-action.ts \
      <path-to-repo-a>/src/app/lib/otel-action.ts
   ```

3. **Update `next.config.js`:**
   - Merge the `rewrites()` block from [`patches/repo-a/next.config.otel.snippet.js`](./patches/repo-a/next.config.otel.snippet.js) into `<path-to-repo-a>/next.config.js`, preserving `serverExternalPackages` and `images`.
   - Maps `/otel/v1/traces` -> `http://127.0.0.1:4318/v1/traces` ONLY when `REWIND_OTEL_ENABLED === '1'` and `NODE_ENV !== 'production'`.

4. **Instrument `sendMessage` in `src/app/actions/send-message.ts`:**
   Wrap the body of `sendMessage` using `withSendMessageSpan` (resolved via `@/lib/otel-action`):

   ```ts
   import { withSendMessageSpan } from '@/lib/otel-action'
   // ...
   export async function sendMessage(prevState: any, formData: FormData) {
     return withSendMessageSpan(async (otel) => {
       try {
         const validatedFields = schema.safeParse({
           name: formData.get('name'),
           email: formData.get('email'),
           message: formData.get('message'),
           interest: formData.get('interest'),
         })

         if (!validatedFields.success) {
           otel.recordValidation(false)
           return {
             success: false,
             errors: validatedFields.error.flatten().fieldErrors,
             message: 'Please fix the errors below',
           }
         }
         otel.recordValidation(true)

         const { name, email, message, interest } = validatedFields.data
         const emailResult = await resend.emails.send({ /* existing payload */ })

         if (emailResult.error) {
           otel.recordEgress('resend', false)
           console.error('Email sending failed:', emailResult.error)
           return {
             success: false,
             message: 'Failed to send message. Please try again later.',
           }
         }

         otel.recordEgress('resend', true)
         // ... existing revalidatePath('/') & return
       } catch (error) {
         otel.recordEgress('resend', false)
         console.error('Contact form error:', error)
         return {
           success: false,
           message: 'An unexpected error occurred. Please try again later.',
         }
       }
     })
   }
   ```

---

## 4. Zero-PII Rules

- **Allowed span attributes:** `action.name` (`"sendMessage"`), `validation.ok` (`boolean`), `egress.provider` (`"resend"`), `email.sent` (`boolean`).
- **Forbidden attributes (NEVER record):** `name`, `email`, `message`, `interest`, `RESEND_API_KEY`, `FROM_EMAIL`, `TO_EMAIL`, or full error objects/bodies that echo form values.

---

## 5. Running & Triggering a Trace Without Live Resend Delivery

Because `grafana/otel-lgtm` binds `:3000` by default, run Next.js on port `3001` (or launch Grafana with `REWIND_GRAFANA_PORT=3005`):

```bash
# Terminal 1: Start repo-a on :3001 with opt-in OTel enabled
PORT=3001 REWIND_OTEL_ENABLED=1 npm run dev
```

### Option A — Validation-Failure Path (zero Resend key required)
1. Open `http://127.0.0.1:3001` and submit the contact form with invalid/short fields (e.g., empty name or `< 10` char message).
2. `sendMessage` enters `withSendMessageSpan`, emits `server_action.sendMessage` with `action.name="sendMessage"` and `validation.ok=false`, and returns early without calling `resend.emails.send`.
3. Verify in Grafana Tempo (`http://127.0.0.1:3000` -> Explore -> Tempo -> Service `repo-a`).

### Option B — Mock Resend Path (exercises `egress.provider='resend'`)
1. Start with a dummy key so `new Resend(...)` initializes and returns an API error response without sending live email:
   ```bash
   PORT=3001 REWIND_OTEL_ENABLED=1 RESEND_API_KEY=re_mock_rewind_test npm run dev
   ```
   Or run the Playwright interaction test with mocked/intercepted form submission against `http://127.0.0.1:3001`.
2. Submit valid form fields: `validation.ok=true`, `egress.provider="resend"`, `email.sent=false` are recorded cleanly on the Tempo span with zero PII.
