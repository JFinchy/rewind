const GLOBAL_SDK_KEY = Symbol.for('rewind.portfolio.otelSdk');

type GlobalWithOtel = typeof globalThis & {
  [GLOBAL_SDK_KEY]?: { start(): void };
};

/**
 * Next.js 16 native instrumentation hook (`src/instrumentation.ts`).
 *
 * Opt-in only: completely inert (and avoids loading OTel SDK modules) unless
 * `REWIND_OTEL_ENABLED=1` and running on the Node.js runtime (`NEXT_RUNTIME === 'nodejs'`).
 */
export async function register(): Promise<void> {
  if (process.env.REWIND_OTEL_ENABLED !== '1') {
    return;
  }
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    return;
  }

  const g = globalThis as GlobalWithOtel;
  if (g[GLOBAL_SDK_KEY]) {
    return;
  }

  const [{ getNodeAutoInstrumentations }, { OTLPTraceExporter }, { NodeSDK }] =
    await Promise.all([
      import('@opentelemetry/auto-instrumentations-node'),
      import('@opentelemetry/exporter-trace-otlp-http'),
      import('@opentelemetry/sdk-node'),
    ]);

  const baseEndpoint = (
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://127.0.0.1:4318'
  ).replace(/\/+$/, '');

  const sdk = new NodeSDK({
    serviceName: 'portfolio',
    traceExporter: new OTLPTraceExporter({
      url: `${baseEndpoint}/v1/traces`,
    }),
    instrumentations: [
      getNodeAutoInstrumentations({
        // Prevent noisy filesystem spans during Next.js dev bundling.
        '@opentelemetry/instrumentation-fs': { enabled: false },
      }),
    ],
  });

  sdk.start();
  g[GLOBAL_SDK_KEY] = sdk;
}
