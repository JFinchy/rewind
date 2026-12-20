import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, WebTracerProvider } from '@opentelemetry/sdk-trace-web';
import { apiFetch } from './api';

const OTEL_ENABLED = import.meta.env.VITE_REWIND_OTEL_ENABLED === '1';

let initialized = false;

/**
 * Initializes the browser WebTracerProvider once when `VITE_REWIND_OTEL_ENABLED === '1'`.
 * Exports spans to same-origin `/otel/v1/traces` (proxied in dev by `server/otelMiddleware.ts`).
 */
export function initBrowserOtel(): void {
  if (!OTEL_ENABLED || initialized) {
    return;
  }
  initialized = true;

  const provider = new WebTracerProvider({
    resource: resourceFromAttributes({
      'service.name': 'better-eng-web',
    }),
    spanProcessors: [
      new BatchSpanProcessor(
        new OTLPTraceExporter({
          url: '/otel/v1/traces',
        }),
      ),
    ],
  });

  provider.register();
}

function stripQueryAndOrigin(input: string): string {
  const qIndex = input.indexOf('?');
  const withoutQuery = qIndex >= 0 ? input.slice(0, qIndex) : input;
  if (withoutQuery.startsWith('/')) {
    return withoutQuery;
  }
  try {
    return new URL(withoutQuery).pathname;
  } catch {
    return '/api';
  }
}

/**
 * Opt-in wrapper around `apiFetch()` (`src/lib/api.ts`) that creates a browser client
 * span and injects a W3C `traceparent` header so Express and Loki correlate with UI actions.
 *
 * ZERO-PII RULE: Never reads, logs, or attaches `Authorization`, `X-Firebase-AppCheck`,
 * query strings, or request/response bodies.
 */
export async function tracedApiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!OTEL_ENABLED) {
    return apiFetch(input, init);
  }

  initBrowserOtel();

  const method = (init.method || 'GET').toUpperCase();
  const safePath = stripQueryAndOrigin(input);
  const tracer = trace.getTracer('better-eng.web');

  return tracer.startActiveSpan(
    `HTTP ${method} ${safePath}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        'http.request.method': method,
        'url.path': safePath,
      },
    },
    async (span) => {
      try {
        const headers = new Headers(init.headers);
        const sc = span.spanContext();
        const flags = (sc.traceFlags & 0xff).toString(16).padStart(2, '0');
        headers.set('traceparent', `00-${sc.traceId}-${sc.spanId}-${flags}`);

        const response = await apiFetch(input, { ...init, headers });
        span.setAttribute('http.response.status_code', response.status);
        if (response.status >= 500) {
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        return response;
      } catch (err: unknown) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.name : 'FetchError',
        });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}
