import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { NodeSDK } from '@opentelemetry/sdk-node';

/**
 * Opt-in OpenTelemetry bootstrap for the `better-eng` Express + Vite server.
 *
 * Load via:
 *   REWIND_OTEL_ENABLED=1 tsx --import ./server/otel.ts server.ts
 *
 * Inert no-op when `REWIND_OTEL_ENABLED !== '1'`.
 */
function bootstrapServerOtel(): void {
  if (process.env.REWIND_OTEL_ENABLED !== '1') {
    return;
  }

  const baseEndpoint = (
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://127.0.0.1:4318'
  ).replace(/\/+$/, '');

  const sdk = new NodeSDK({
    serviceName: 'better-eng-server',
    traceExporter: new OTLPTraceExporter({
      url: `${baseEndpoint}/v1/traces`,
    }),
    logRecordProcessors: [
      new BatchLogRecordProcessor(
        new OTLPLogExporter({
          url: `${baseEndpoint}/v1/logs`,
        }),
      ),
    ],
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
      }),
    ],
  });

  sdk.start();

  const shutdown = (): void => {
    void sdk.shutdown().catch((err: unknown) => {
      console.error('OTel SDK shutdown error:', err instanceof Error ? err.message : String(err));
    });
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

bootstrapServerOtel();
