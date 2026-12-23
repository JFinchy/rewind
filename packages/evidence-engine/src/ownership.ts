/**
 * Which recorded log lines belong to one request. A shared trace id is not
 * enough: a trace can cross services, and another service's line says nothing
 * about this one's code.
 */

import type {
  MaskedField,
  NormalizedTrace,
  TelemetryLog,
  TelemetrySpan,
} from '@rewind/core-model';

/** The service a record names; a hidden name is its own value, never a match. */
function serviceOf(attributes: readonly MaskedField[]): string | undefined {
  const recorded = attributes.find((a) => a.key === 'service.name' && a.state !== 'absent');
  if (recorded === undefined) return undefined;
  return recorded.state === 'allowed' ? recorded.display : (recorded.fingerprint ?? 'hidden');
}

/**
 * The entry spans and what descends from them without recording another
 * service. A broken or cyclic parent chain is not this request's.
 */
function ownSpans(
  spanById: ReadonlyMap<string, TelemetrySpan>,
  entrySpans: readonly TelemetrySpan[],
): ReadonlySet<string> {
  const entryIds = new Set(entrySpans.map((s) => s.spanId));
  const services = new Set(entrySpans.map((s) => serviceOf(s.attributes)));
  const own = new Set<string>();
  for (const id of spanById.keys()) {
    const seen = new Set<string>();
    let span = spanById.get(id);
    while (span !== undefined && !seen.has(span.spanId)) {
      seen.add(span.spanId);
      const name = serviceOf(span.attributes);
      if (name !== undefined && !services.has(name)) break;
      if (entryIds.has(span.spanId)) {
        own.add(id);
        break;
      }
      span = span.parentSpanId === undefined ? undefined : spanById.get(span.parentSpanId);
    }
  }
  return own;
}

export interface RequestRecords {
  /** Ids of this request's spans. */
  readonly spanIds: ReadonlySet<string>;
  /** Its own log lines. */
  readonly logs: readonly TelemetryLog[];
  /** Lines shown to belong elsewhere. */
  readonly foreign: number;
  /** Lines that may or may not be its own, so their absence proves nothing. */
  readonly unattributed: number;
}

/**
 * Sort a trace's log lines by ownership. A line is the request's own when its
 * span is, or, with no span id, when every span in the trace is. A line naming
 * another service than the entry spans record is not. With no entry span, no
 * line of a trace that has spans is anyone's.
 */
export function requestRecords(
  trace: NormalizedTrace,
  logs: readonly TelemetryLog[],
  entrySpans: readonly TelemetrySpan[],
): RequestRecords {
  const spanById = new Map(
    trace.spans.filter((s) => s.traceId === trace.traceId).map((s) => [s.spanId, s]),
  );
  const spanIds = ownSpans(spanById, entrySpans);
  const services = new Set(
    entrySpans.flatMap((s) => serviceOf(s.attributes) ?? []),
  );
  const own: TelemetryLog[] = [];
  let foreign = 0;
  let unattributed = 0;
  for (const log of logs) {
    if (log.traceId !== trace.traceId) continue;
    const name = serviceOf(log.attributes);
    if (name !== undefined && services.size > 0 && !services.has(name)) {
      foreign += 1;
    } else if (log.spanId !== undefined) {
      if (spanIds.has(log.spanId)) own.push(log);
      else if (spanById.has(log.spanId)) foreign += 1;
      else unattributed += 1;
    } else if (spanIds.size === spanById.size && (name === undefined || services.size > 0)) {
      own.push(log);
    } else {
      unattributed += 1;
    }
  }
  return { spanIds, logs: own, foreign, unattributed };
}
