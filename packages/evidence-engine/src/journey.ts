import type {
  CodeMap,
  EntryPoint,
  JourneyDefinition,
  JourneyGrouping,
  JourneyRequest,
  JourneyRun,
  JourneyStepDefinition,
  JourneyStepResult,
  JourneySuggestion,
  NormalizedTrace,
  Replayability,
  RequestOutcome,
  StepStaleness,
  TelemetrySpan,
} from '@rewind/core-model';
import { compareUtf16, evaluateEntrySpanMatch } from './rules.js';

const HTTP_STATUS_KEYS = ['http.response.status_code', 'http.status_code'];
const MAX_SUGGESTIONS = 5;

export interface ObserveRequestInput {
  readonly trace: NormalizedTrace;
  /** The code map of the trace's own commit, when one is loaded. */
  readonly map?: CodeMap;
  readonly correlationAttributes: readonly string[];
  readonly replay: Replayability;
}

function spanOutcome(span: TelemetrySpan): RequestOutcome {
  const recorded = span.attributes.filter(
    (a) => HTTP_STATUS_KEYS.includes(a.key) && a.state !== 'absent',
  );
  const codes = recorded.map((a) =>
    a.state === 'allowed' && /^[1-5]\d\d$/.test(a.display) ? Number(a.display) : undefined,
  );
  if (span.statusCode === 'error' || codes.some((c) => c !== undefined && c >= 400)) {
    return 'failed';
  }
  // A hidden status may be a failure, so it blocks any claim of success.
  if (codes.includes(undefined)) return 'unrecorded';
  return span.statusCode === 'ok' || codes.length > 0 ? 'succeeded' : 'unrecorded';
}

function startOf(trace: NormalizedTrace): string | undefined {
  let min: bigint | undefined;
  for (const span of trace.spans) {
    if (!/^\d+$/.test(span.startTimeUnixNano)) continue;
    const start = BigInt(span.startTimeUnixNano);
    if (start > 0n && (min === undefined || start < min)) min = start;
  }
  return min?.toString();
}

/** One fingerprint per attribute; several different ones name no run. */
function keysOf(trace: NormalizedTrace, attributes: readonly string[]): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const attribute of attributes) {
    const seen = new Set(
      trace.spans.flatMap((s) =>
        s.attributes.flatMap((a) =>
          a.key === attribute && a.fingerprint !== undefined ? [a.fingerprint] : [],
        ),
      ),
    );
    if (seen.size === 1) keys[attribute] = [...seen][0]!;
  }
  return keys;
}

/**
 * Observe what one request served. An entry point is named only when the map is
 * of the trace's own commit and `R1_ENTRY_SPAN_MATCH` matches exactly one.
 */
export function observeRequest(input: ObserveRequestInput): JourneyRequest {
  const { trace, map } = input;
  const start = startOf(trace);
  const base = {
    traceId: trace.traceId,
    ...(start !== undefined ? { startTimeUnixNano: start } : {}),
    keys: keysOf(trace, input.correlationAttributes),
    replay: input.replay,
  };
  const unknown: JourneyRequest = { ...base, outcome: 'unrecorded' };
  if (
    map === undefined ||
    trace.commitSha === undefined ||
    trace.commitSha !== map.manifest.commitSha ||
    trace.payloadMeta.revealed !== false
  ) {
    return unknown;
  }
  const matched: EntryPoint[] = map.entryPoints.filter(
    (ep) => evaluateEntrySpanMatch(ep, trace).matched,
  );
  if (matched.length !== 1) return unknown;
  const entry = matched[0]!;
  const outcomes = trace.spans
    .filter((span) => evaluateEntrySpanMatch(entry, { ...trace, spans: [span] }).matched)
    .map(spanOutcome);
  return {
    ...base,
    entry: { kind: entry.kind, label: entry.label, symbol: entry.symbol },
    outcome: outcomes.includes('failed')
      ? 'failed'
      : outcomes.every((o) => o === 'succeeded')
        ? 'succeeded'
        : 'unrecorded',
  };
}

interface Placed {
  readonly request: JourneyRequest;
  readonly start: bigint;
}

function place(requests: readonly JourneyRequest[]): Placed[] {
  return requests
    .flatMap((request) =>
      /^\d+$/.test(request.startTimeUnixNano ?? '')
        ? [{ request, start: BigInt(request.startTimeUnixNano!) }]
        : [],
    )
    .sort((a, b) =>
      a.start === b.start
        ? compareUtf16(a.request.traceId, b.request.traceId)
        : a.start < b.start
          ? -1
          : 1,
    );
}

/** Split an ordered list wherever the pause exceeds the gap. */
function splitByGap(items: readonly Placed[], maxGapMs: number): Placed[][] {
  const gap = BigInt(maxGapMs) * 1_000_000n;
  const groups: Placed[][] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last !== undefined && item.start - last.at(-1)!.start <= gap) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

function serves(request: JourneyRequest, step: JourneyStepDefinition): boolean {
  const entry = request.entry;
  return (
    entry !== undefined &&
    entry.kind === step.entryKind &&
    (entry.label === step.entry || entry.symbol === step.entry)
  );
}

export interface RunJourneyInput {
  readonly requests: readonly JourneyRequest[];
  /** True only on positive evidence that nothing was truncated or unanswered. */
  readonly historyComplete: boolean;
  readonly staleness: readonly StepStaleness[];
}

/**
 * Lay a subject's observed requests over a declared journey.
 *
 * - `reached` and `failed` need an observed entry point. Membership of a
 *   time-gap run is only as good as the history, so partial history makes
 *   them `Inferred`.
 * - `skipped` is never `Evidenced`: absence proves nothing. It needs complete
 *   history, an earlier and a later step observed around it, nothing in the run
 *   left unexamined and a step that still matches the code.
 * - Everything else is `not_observed`, which is "can't tell", not failure.
 */
export function runJourney(
  definition: JourneyDefinition,
  input: RunJourneyInput,
): JourneyRun[] {
  const placed = place(input.requests);
  const complete = input.historyComplete && placed.length === input.requests.length;
  const attribute = definition.correlationAttribute;
  const keyOf = (p: Placed) =>
    attribute === undefined ? undefined : p.request.keys?.[attribute];
  const relevant = placed.filter((p) => definition.steps.some((s) => serves(p.request, s)));
  const unexamined = placed.filter((p) => p.request.entry === undefined);

  const byKey = new Map<string, Placed[]>();
  for (const item of relevant) {
    const key = keyOf(item);
    if (key === undefined) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), item]);
  }
  const groups: { groupedBy: JourneyGrouping; items: Placed[] }[] = [
    ...[...byKey.values()].map((items) => ({ groupedBy: 'correlation_key' as const, items })),
    ...splitByGap(
      relevant.filter((p) => keyOf(p) === undefined),
      definition.maxGapMs,
    ).map((items) => ({ groupedBy: 'time_gap' as const, items })),
  ];
  groups.sort((a, b) => (a.items[0]!.start < b.items[0]!.start ? -1 : 1));

  return groups.map(({ groupedBy, items }) => {
    const first = items[0]!.start;
    const last = items.at(-1)!.start;
    const runKey = groupedBy === 'correlation_key' ? keyOf(items[0]!) : undefined;
    const inSpan = (p: Placed) => p.start >= first && p.start <= last;
    // A keyed run also owns its key's requests; other keys are other runs.
    const unknown = unexamined.filter((p) =>
      runKey === undefined
        ? inSpan(p)
        : keyOf(p) === runKey || (keyOf(p) === undefined && inSpan(p)),
    );
    const certain = groupedBy === 'correlation_key' || complete;
    const matches = definition.steps.map((step) => items.filter((p) => serves(p.request, step)));

    const steps = definition.steps.map((step, index): JourneyStepResult => {
      const common = { stepId: step.id, label: step.label, attempts: matches[index]!.length };
      const latest = matches[index]!.at(-1)?.request;
      if (latest !== undefined) {
        const failed = latest.outcome === 'failed';
        const reasons = [
          failed
            ? 'The latest request for this step ran its entry point and recorded a failure.'
            : latest.outcome === 'succeeded'
              ? 'A request ran this entry point and recorded success.'
              : "A request ran this entry point. Can't tell whether it succeeded.",
          ...(certain ? [] : ['History is partial, so it may belong to another run.']),
          ...(unknown.length > 0 ? ['Later attempts may be among the unexamined requests.'] : []),
        ];
        return {
          ...common,
          state: failed ? 'failed' : 'reached',
          certainty: certain ? 'Evidenced' : 'Inferred',
          reason: reasons.join(' '),
          traceId: latest.traceId,
          outcome: latest.outcome,
          replay: latest.replay,
        };
      }
      const before = matches.slice(0, index).flat();
      const after = matches.slice(index + 1).flat();
      const bracketed = before.some((b) => after.some((a) => b.start < a.start));
      // A request for this step that was grouped elsewhere may still be this run's.
      const elsewhere = relevant.some(
        (p) =>
          serves(p.request, step) &&
          inSpan(p) &&
          (runKey === undefined || keyOf(p) === undefined),
      );
      const current = input.staleness.some((s) => s.stepId === step.id && s.status === 'current');
      if (bracketed && complete && unknown.length === 0 && !elsewhere && current) {
        return {
          ...common,
          state: 'skipped',
          certainty: 'Inferred',
          reason:
            'Earlier and later steps were observed and this one was not, within what was searched. Telemetry can be sampled.',
        };
      }
      return {
        ...common,
        state: 'not_observed',
        certainty: "Can't tell",
        reason: "No request for this step was observed. Can't tell whether it happened.",
      };
    });
    return {
      groupedBy,
      startTimeUnixNano: first.toString(),
      steps,
      unexamined: unknown.length,
    };
  });
}

/**
 * Entry point sequences that recur across time-gap runs and that no declared
 * journey already describes. Deterministic; a suggestion, never evidence.
 */
export function suggestJourneys(
  requests: readonly JourneyRequest[],
  declared: readonly JourneyDefinition[],
  maxGapMs: number,
): JourneySuggestion[] {
  const counts = new Map<string, { entries: string[]; occurrences: number }>();
  const examined = place(requests).filter((p) => p.request.entry !== undefined);
  for (const group of splitByGap(examined, maxGapMs)) {
    const run = group.filter(
      (p, i) => i === 0 || p.request.entry!.label !== group[i - 1]!.request.entry!.label,
    );
    const known = declared.some(
      (j) => j.steps.length === run.length && j.steps.every((s, i) => serves(run[i]!.request, s)),
    );
    if (run.length < 2 || known) continue;
    const entries = run.map((p) => p.request.entry!.label);
    const signature = JSON.stringify(entries);
    const found = counts.get(signature) ?? { entries, occurrences: 0 };
    found.occurrences += 1;
    counts.set(signature, found);
  }
  return [...counts.entries()]
    .filter(([, v]) => v.occurrences >= 2)
    .sort(
      ([a, x], [b, y]) =>
        y.occurrences - x.occurrences || y.entries.length - x.entries.length || compareUtf16(a, b),
    )
    .slice(0, MAX_SUGGESTIONS)
    .map(([, v]) => v);
}
