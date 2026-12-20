import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, WebTracerProvider } from '@opentelemetry/sdk-trace-web';
import { invoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core';

const OTEL_ENABLED = import.meta.env.VITE_REWIND_OTEL_ENABLED === '1';

let initialized = false;

/**
 * Lazily registers a browser WebTracerProvider when `VITE_REWIND_OTEL_ENABLED === '1'`.
 * Exports spans to `/otel/v1/traces`, proxied in Vite dev (`vite.config.ts`) to `127.0.0.1:4318`.
 */
export function initMouthpieceWebOtel(): void {
  if (!OTEL_ENABLED || initialized) {
    return;
  }
  initialized = true;

  const provider = new WebTracerProvider({
    resource: resourceFromAttributes({
      'service.name': 'mouthpiece-webview',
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

function mergeTraceparentHeader(
  existing: InvokeOptions['headers'] | undefined,
  traceparent: string,
): Headers {
  const headers = new Headers(existing);
  headers.set('traceparent', traceparent);
  return headers;
}

/**
 * Opt-in wrapper around `@tauri-apps/api/core`'s `invoke()`.
 *
 * When `VITE_REWIND_OTEL_ENABLED === '1'`, starts a `tauri.invoke.<cmd>` span
 * and injects W3C `traceparent` via Tauri v2 IPC HTTP headers (`options.headers`)
 * so Rust extracts parent context centrally without modifying any of the 137
 * `#[tauri::command]` argument structs.
 *
 * ZERO-PII RULE: Never records `args` or command return values on the span,
 * as commands may pass dictated transcripts, clipboard contents, or paths.
 */
export async function tracedInvoke<T>(
  cmd: string,
  args?: InvokeArgs,
  options?: InvokeOptions,
): Promise<T> {
  if (!OTEL_ENABLED) {
    return invoke<T>(cmd, args, options);
  }

  initMouthpieceWebOtel();

  const tracer = trace.getTracer('mouthpiece.ipc');
  return tracer.startActiveSpan(
    `tauri.invoke.${cmd}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        'rpc.system': 'tauri_ipc',
        'rpc.method': cmd,
      },
    },
    async (span) => {
      try {
        const sc = span.spanContext();
        const flags = (sc.traceFlags & 0xff).toString(16).padStart(2, '0');
        const traceparent = `00-${sc.traceId}-${sc.spanId}-${flags}`;

        const nextOptions: InvokeOptions = {
          ...options,
          headers: mergeTraceparentHeader(options?.headers, traceparent),
        };

        return await invoke<T>(cmd, args, nextOptions);
      } catch (err: unknown) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.name : 'InvokeError',
        });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}
