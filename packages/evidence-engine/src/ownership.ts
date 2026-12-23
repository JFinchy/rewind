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

/**
 * The service a record names: `undefined` when it names none, `null` for a
 * hidden name with no fingerprint, which matches nothing, not even itself.
 */
type ServiceName = string | null | undefined;

function serviceOf(attributes: readonly MaskedField[]): ServiceName {
  const recorded = attributes.find((a) => a.key === 'service.name' && a.state !== 'absent');
  if (recorded === undefined) return undefined;
  if (recorded.state === 'allowed') return `name:${recorded.display}`;
  return recorded.fingerprint ? `fingerprint:${recorded.fingerprint}` : null;
}

const same = (name: ServiceName, entry: ServiceName) => name !== null && name === entry;

/** Two names that can be compared, and differ. Anything hidden proves nothing. */
function differs(name: ServiceName, entry: ServiceName): boolean {
  if (typeof name !== 'string' || typeof entry !== 'string') return false;
  return name.split(':')[0] === entry.split(':')[0] && name !== entry;
}

/** Entry spans that do not all record one service prove no single request. */
export function entryServicesConflict(entrySpans: readonly TelemetrySpan[]): boolean {
  if (entrySpans.length < 2) return false;
  const names = entrySpans.map((s) => serviceOf(s.attributes));
  return names.includes(null) || new Set(names).size > 1;
}

export interface RequestRecords {
  /** Spans descending from an entry span without naming another service. */
  readonly spanIds: ReadonlySet<string>;
  /** Spans that are, or descend from, one naming another service: not read. */
  readonly otherSpanIds: ReadonlySet<string>;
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
 * id, when every span in the trace is. A line is foreign only when another
 * service is positively recorded and nothing says it is ours. With no entry
 * span, no line of a trace that has spans is anyone's.
 */
export function requestRecords(
  trace: NormalizedTrace,
  logs: readonly TelemetryLog[],
  entrySpans: readonly TelemetrySpan[],
): RequestRecords {
  const spanById = new Map(
    trace.spans.filter((s) => s.traceId === trace.traceId).map((s) => [s.spanId, s]),
  );
  const entryIds = new Set(entrySpans.map((s) => s.spanId));
  const entry = entrySpans[0] === undefined ? undefined : serviceOf(entrySpans[0].attributes);
  const spanIds = new Set<string>();
  const otherSpanIds = new Set<string>();
  const foreignSpanIds = new Set<string>();
  // With no entry span there is no service to compare with.
  for (const id of entryIds.size > 0 ? spanById.keys() : []) {
    const seen = new Set<string>();
    let span = spanById.get(id);
    while (span !== undefined && !seen.has(span.spanId)) {
      seen.add(span.spanId);
      // What is above the entry span, such as a gateway, is not part of the chain.
      if (entryIds.has(span.spanId)) {
        if (!otherSpanIds.has(id)) spanIds.add(id);
        break;
      }
      const name = serviceOf(span.attributes);
      if (name !== undefined && !same(name, entry)) otherSpanIds.add(id);
      if (differs(name, entry)) foreignSpanIds.add(id);
      span = span.parentSpanId === undefined ? undefined : spanById.get(span.parentSpanId);
    }
  }

  const own: TelemetryLog[] = [];
  let foreign = 0;
  let unattributed = 0;
  for (const log of logs) {
    if (log.traceId !== trace.traceId) continue;
    const name = serviceOf(log.attributes);
    const agrees = name === undefined || entry === undefined || same(name, entry);
    const spanId = log.spanId;
    if (spanId !== undefined && spanIds.has(spanId)) {
      if (agrees) own.push(log);
      else unattributed += 1;
    } else if (spanId !== undefined && foreignSpanIds.has(spanId)) {
      if (same(name, entry)) unattributed += 1;
      else foreign += 1;
    } else if (differs(name, entry)) {
      foreign += 1;
    } else if (spanId === undefined && spanIds.size === spanById.size && agrees) {
      own.push(log);
    } else {
      unattributed += 1;
    }
  }
  return { spanIds, otherSpanIds, logs: own, foreign, unattributed };
}
