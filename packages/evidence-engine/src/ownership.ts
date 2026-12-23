/**
 * Which recorded log lines belong to one request. A shared trace id is not
 * enough: a trace can cross services, and another service's line says nothing
 * about this one's code.
 */

import { mayBeEntrySpan } from './rules.js';
import { differs, same, sameApp, serviceOf } from './services.js';
import type {
  EntryPoint,
  NormalizedTrace,
  TelemetryLog,
  TelemetrySpan,
} from '@rewind/core-model';

export const SERVICES_CONFLICT =
  'The entry spans record more than one service, so no single request is proven';
export const SEVERAL_REQUESTS =
  'This trace holds more than one request matching the entry point, so it does not identify one request';

/**
 * Why the spans matching one entry point do not show one request, if they do
 * not. Spans that descend from another of them, through spans of the same
 * service, instrument the same request; anything else is a further one.
 */
export function entryConflict(
  trace: NormalizedTrace,
  entrySpans: readonly TelemetrySpan[],
): typeof SERVICES_CONFLICT | typeof SEVERAL_REQUESTS | undefined {
  const entryIds = new Set(entrySpans.map((s) => s.spanId));
  if (entryIds.size === 0) return undefined;
  const names = entrySpans.map((s) => serviceOf(s.attributes));
  if (entrySpans.length > 1 && (names.includes(null) || new Set(names).size > 1)) {
    return SERVICES_CONFLICT;
  }
  // Two records under one id are two matches, and the parent chain is ambiguous.
  const records = trace.spans.filter((s) => s.traceId === trace.traceId && entryIds.has(s.spanId));
  if (records.length > entryIds.size) return SEVERAL_REQUESTS;
  const spanById = new Map(
    trace.spans.filter((s) => s.traceId === trace.traceId).map((s) => [s.spanId, s]),
  );
  const nested = (start: TelemetrySpan): boolean => {
    const seen = new Set([start.spanId]);
    let span = spanById.get(start.parentSpanId ?? '');
    while (span !== undefined && !seen.has(span.spanId)) {
      if (entryIds.has(span.spanId)) return true;
      // A server span reached through an outgoing call is a further request.
      if (start.kind === 'server' && (span.kind === 'client' || span.kind === 'producer')) return false;
      const name = serviceOf(span.attributes);
      if (name !== undefined && !same(name, names[0])) return false;
      seen.add(span.spanId);
      span = spanById.get(span.parentSpanId ?? '');
    }
    return false;
  };
  const outermost = new Set(entrySpans.filter((s) => !nested(s)).map((s) => s.spanId));
  // None at all means they name each other as parents.
  return outermost.size === 1 ? undefined : SEVERAL_REQUESTS;
}

/**
 * {@link entryConflict} over the spans that match `entry`, counting those that
 * may match it but cannot be read.
 */
export function requestConflict(
  trace: NormalizedTrace,
  entry: EntryPoint,
  entrySpans: readonly TelemetrySpan[],
  services: readonly string[] = [],
): ReturnType<typeof entryConflict> {
  if (entrySpans.length === 0) return undefined;
  const matched = new Set(entrySpans);
  const possible = trace.spans.filter(
    (s) => s.traceId === trace.traceId && !matched.has(s) && mayBeEntrySpan(entry, trace, s, entrySpans, services),
  );
  return entryConflict(trace, [...entrySpans, ...possible]);
}

export interface RequestRecords {
  /** Spans descending from an entry span without naming another app's service. */
  readonly spanIds: ReadonlySet<string>;
  /** Its own log lines. */
  readonly logs: readonly TelemetryLog[];
  /** Lines shown to belong elsewhere. */
  readonly foreign: number;
  /** Lines that may or may not be its own, so their absence proves nothing. */
  readonly unattributed: number;
}

/**
 * Sort a trace's spans and log lines by ownership. A span naming a service
 * other than the entry's, and all below it, is another's. A line is the
 * request's own when its span is and nothing on it disagrees, or, with no span
 * id, when every span in the trace is. A server or consumer span reached through
 * an outgoing call, in whichever service, is a request of its own: it and all
 * below it are not this one's, and their lines may or may not be. A line is foreign only when its span is
 * in the trace, another service is positively recorded and nothing says it is
 * ours. With no entry
 * span, no line of a trace that has spans is anyone's. `services` are the names
 * the pack declares for the app: with the entry's among them, the others count
 * as the entry's own.
 */
export function requestRecords(
  trace: NormalizedTrace,
  logs: readonly TelemetryLog[],
  entrySpans: readonly TelemetrySpan[],
  services: readonly string[] = [],
): RequestRecords {
  const declared = new Set(services);
  const spanById = new Map(
    trace.spans.filter((s) => s.traceId === trace.traceId).map((s) => [s.spanId, s]),
  );
  const entryIds = new Set(entrySpans.map((s) => s.spanId));
  const entry = entrySpans[0] === undefined ? undefined : serviceOf(entrySpans[0].attributes);
  const spanIds = new Set<string>();
  const foreignSpanIds = new Set<string>();
  // With no entry span there is no service to compare with.
  for (const id of entryIds.size > 0 ? spanById.keys() : []) {
    const seen = new Set<string>();
    let span = spanById.get(id);
    let otherNamed = false;
    // Walking upwards: a request was received below, and then a call was made.
    let received = false;
    let nested = false;
    while (span !== undefined && !seen.has(span.spanId)) {
      seen.add(span.spanId);
      // What is above the entry span, such as a gateway, is not part of the chain.
      if (received && (span.kind === 'client' || span.kind === 'producer')) nested = true;
      if (entryIds.has(span.spanId)) {
        if (!otherNamed && !nested) spanIds.add(id);
        break;
      }
      const name = serviceOf(span.attributes);
      if (name !== undefined && !sameApp(name, entry, declared)) otherNamed = true;
      if (differs(name, entry) && !sameApp(name, entry, declared)) foreignSpanIds.add(id);
      received ||= span.kind === 'server' || span.kind === 'consumer';
      span = span.parentSpanId === undefined ? undefined : spanById.get(span.parentSpanId);
    }
  }

  const own: TelemetryLog[] = [];
  let foreign = 0;
  let unattributed = 0;
  for (const log of logs) {
    if (log.traceId !== trace.traceId) continue;
    const name = serviceOf(log.attributes);
    // As for spans: under an unnamed entry span, a named line is not ours.
    const agrees = name === undefined || sameApp(name, entry, declared);
    const spanId = log.spanId;
    if (spanId !== undefined && spanIds.has(spanId)) {
      if (agrees) own.push(log);
      else unattributed += 1;
    } else if (spanId !== undefined && foreignSpanIds.has(spanId)) {
      if (sameApp(name, entry, declared)) unattributed += 1;
      else foreign += 1;
    } else if (spanId !== undefined && spanById.has(spanId) && differs(name, entry) && !agrees) {
      foreign += 1;
    } else if (spanId === undefined && spanIds.size === spanById.size && agrees) {
      own.push(log);
    } else {
      unattributed += 1;
    }
  }
  return { spanIds, logs: own, foreign, unattributed };
}
