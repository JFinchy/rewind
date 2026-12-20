import { SpanStatusCode, trace } from '@opentelemetry/api';

const tracer = trace.getTracer('portfolio.server-actions');

/**
 * Strict allow-listed attributes for the `sendMessage` Server Action span.
 *
 * ZERO-PII RULE: NEVER record `name`, `email`, `message`, `interest`,
 * `RESEND_API_KEY`, or raw error payloads containing user input.
 */
export interface SendMessageSpanRecorder {
  recordValidation(ok: boolean): void;
  recordEgress(provider: 'resend', sent: boolean): void;
}

/**
 * Wraps a `sendMessage` Server Action execution in an opt-in OpenTelemetry span.
 *
 * When `REWIND_OTEL_ENABLED !== '1'`, executes `fn` directly with no-op recorders
 * and zero span creation overhead.
 */
export async function withSendMessageSpan<T>(
  fn: (recorder: SendMessageSpanRecorder) => Promise<T>,
): Promise<T> {
  if (process.env.REWIND_OTEL_ENABLED !== '1') {
    return fn({
      recordValidation: () => undefined,
      recordEgress: () => undefined,
    });
  }

  return tracer.startActiveSpan('server_action.sendMessage', async (span) => {
    span.setAttribute('action.name', 'sendMessage');

    const recorder: SendMessageSpanRecorder = {
      recordValidation(ok: boolean) {
        span.setAttribute('validation.ok', ok);
      },
      recordEgress(provider: 'resend', sent: boolean) {
        span.setAttribute('egress.provider', provider);
        span.setAttribute('email.sent', sent);
      },
    };

    try {
      const result = await fn(recorder);
      return result;
    } catch (err: unknown) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.name : 'UnknownError',
      });
      throw err;
    } finally {
      span.end();
    }
  });
}
