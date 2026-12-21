/**
 * Merge into `<path-to-better-eng>/server/logger.ts`.
 *
 * Adds W3C `traceparent` parsing alongside `parseCloudTrace()`, attaches the
 * active OTel `traceId` / `spanId` from `@opentelemetry/api` `trace.getActiveSpan()`,
 * and preserves `redact()` on every emitted log field.
 */
import { isSpanContextValid, trace } from '@opentelemetry/api';
import type { NextFunction, Request, Response } from 'express';

const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

export interface ParsedTraceparent {
  traceId: string;
  spanId: string;
}

/** Parses W3C `traceparent: 00-<32-hex-traceId>-<16-hex-spanId>-<2-hex-flags>`. */
export function parseTraceparent(header: string | undefined): ParsedTraceparent | undefined {
  if (!header) {
    return undefined;
  }
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(header.trim());
  if (!match) {
    return undefined;
  }
  const traceId = match[1].toLowerCase();
  const spanId = match[2].toLowerCase();
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) {
    return undefined;
  }
  return { traceId, spanId };
}

/**
 * Drop-in replacement snippet for `log()` in `server/logger.ts`:
 * attaches active OTel `traceId` and `spanId` while keeping `redact(rest)` intact.
 */
export function buildCorrelatedLogEntry(
  severity: string,
  message: string,
  rest: Record<string, unknown>,
  redactFn: (value: unknown) => unknown,
  scrubFn: (s: string) => string,
): Record<string, unknown> {
  const activeSpanContext = trace.getActiveSpan()?.spanContext();
  const redactedRest = redactFn(rest);
  const safeRest =
    typeof redactedRest === 'object' && redactedRest !== null && !Array.isArray(redactedRest)
      ? (redactedRest as Record<string, unknown>)
      : {};
  const entry: Record<string, unknown> = {
    ...safeRest,
    severity,
    message: scrubFn(message),
    time: new Date().toISOString(),
  };

  if (activeSpanContext && isSpanContextValid(activeSpanContext)) {
    entry.traceId = activeSpanContext.traceId;
    entry.spanId = activeSpanContext.spanId;
  }
  return entry;
}

/**
 * Example update inside `requestLogger(req, res, next)` in `server/logger.ts`:
 *
 *   const cloudTraceId = parseCloudTrace(req.headers['x-cloud-trace-context'] as string | undefined);
 *   const w3c = parseTraceparent(req.headers['traceparent'] as string | undefined);
 *   const activeSpanContext = trace.getActiveSpan()?.spanContext();
 *   const activeTraceId =
 *     activeSpanContext && isSpanContextValid(activeSpanContext)
 *       ? activeSpanContext.traceId
 *       : undefined;
 *   const traceId = cloudTraceId || w3c?.traceId || activeTraceId;
 *   req.traceId = traceId;
 *   req.requestId = traceId || crypto.randomUUID();
 */
export function resolveRequestTraceId(
  req: Request,
  parseCloudTraceFn: (header: string | undefined) => string | undefined,
): string | undefined {
  const cloudTraceHeader =
    typeof req.headers['x-cloud-trace-context'] === 'string'
      ? req.headers['x-cloud-trace-context']
      : undefined;
  const traceparentHeader =
    typeof req.headers['traceparent'] === 'string' ? req.headers['traceparent'] : undefined;
  const activeSpanContext = trace.getActiveSpan()?.spanContext();
  const activeTraceId =
    activeSpanContext && isSpanContextValid(activeSpanContext)
      ? activeSpanContext.traceId
      : undefined;

  return (
    parseCloudTraceFn(cloudTraceHeader) ||
    parseTraceparent(traceparentHeader)?.traceId ||
    activeTraceId
  );
}

export type { NextFunction, Response };
