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
import { requestConflict } from './ownership.js';

const HTTP_STATUS_KEYS = ['http.response.status_code', 'http.status_code'];
const MAX_SUGGESTIONS = 5;

export interface ObserveRequestInput {
  readonly trace: NormalizedTrace;
  /** The code map of the trace's own commit, when one is loaded. */
  readonly map?: CodeMap;
  readonly correlationAttributes: readonly string[];
  readonly replay: Replayability;
  /** Service names the pack declares for the map's app. */
  readonly services?: readonly string[];
}

/** Each recorded HTTP status of a span; `undefined` for one that cannot be read. */
export function spanStatusCodes(span: TelemetrySpan): (number | undefined)[] {
  return span.attributes
    .filter((a) => HTTP_STATUS_KEYS.includes(a.key) && a.state !== 'absent')
    .map((a) =>
      a.state === 'allowed' && /^[1-5]\d\d$/.test(a.display) ? Number(a.display) : undefined,
    );
}

export function spanOutcome(span: TelemetrySpan): RequestOutcome {
  const codes = spanStatusCodes(span);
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
 * The entry point a trace ran, only when the map is of the trace's own commit
 * and `R1_ENTRY_SPAN_MATCH` matches exactly one. A step model's fallback entry
 * point is not this.
 */
export function matchEntryPoint(
  trace: NormalizedTrace,
  map: CodeMap,
  services: readonly string[] = [],
): EntryPoint | undefined {
  if (
    trace.commitSha === undefined ||
    trace.commitSha !== map.manifest.commitSha ||
    trace.payloadMeta.revealed !== false
  ) {
    return undefined;
  }
  const [entry, spans] = singleEntry(trace, map, services);
  return entry === undefined || requestConflict(trace, entry, spans, services) !== undefined
    ? undefined
    : entry;
}

/** The spans that match `entry`, each judged within the whole trace. */
function spansOf(
  trace: NormalizedTrace,
  entry: EntryPoint,
  services: readonly string[],
): readonly TelemetrySpan[] {
  return trace.spans.filter(
    (span) =>
      evaluateEntrySpanMatch(entry, { ...trace, spans: [span] }, { context: trace.spans, services })
        .matched,
  );
}

/** The one entry point the trace matches, with the spans that match it. */
function singleEntry(
  trace: NormalizedTrace,
  map: CodeMap,
  services: readonly string[],
): readonly [EntryPoint | undefined, readonly TelemetrySpan[]] {
  const matched = map.entryPoints.filter(
    (ep) => evaluateEntrySpanMatch(ep, trace, { services }).matched,
  );
  const [entry] = matched;
  if (entry === undefined || matched.length > 1) return [undefined, []];
  return [entry, spansOf(trace, entry, services)];
}

/** Why the trace's matching spans do not show one request, when that is the reason. */
export function entryConflictOf(
  trace: NormalizedTrace,
  map: CodeMap,
  services: readonly string[] = [],
): string | undefined {
  const [entry, spans] = singleEntry(trace, map, services);
  return entry === undefined ? undefined : requestConflict(trace, entry, spans, services);
}

/** Observe what one request served, by the entry point it is shown to have run. */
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
  const entry = map === undefined ? undefined : matchEntryPoint(trace, map, input.services);
  if (map === undefined || entry === undefined) return unknown;
  const outcomes = spansOf(trace, entry, input.services ?? []).map(spanOutcome);
  return {
    ...base,
    entry: {
      appId: map.manifest.appId,
      kind: entry.kind,
      label: entry.label,
      symbol: entry.symbol,
    },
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

function serves(
  request: JourneyRequest,
  step: JourneyStepDefinition,
  appId: string | undefined,
): boolean {
  const entry = request.entry;
  return (
    entry !== undefined &&
    (appId === undefined || entry.appId === appId) &&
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
 * - `reached` and `failed` need an observed entry point. They are `Evidenced`
 *   only in a run joined by a recorded key with no later attempt possibly
 *   hidden; a time gap is a rule of thumb, so it never gives more than
 *   `Inferred`.
 * - `skipped` is never `Evidenced`: absence proves nothing. It needs a key run,
 *   complete history, an earlier and a later step observed around it, a step
 *   that still matches the code, and no request anywhere (unexamined, or
 *   serving this step) that could belong to the run.
 * - Everything else is `not_observed`, which is "can't tell", not failure.
 */
export function runJourney(
  definition: JourneyDefinition,
  input: RunJourneyInput,
): JourneyRun[] {
  const placed = place(input.requests);
  const complete = input.historyComplete && placed.length === input.requests.length;
  const attribute = definition.correlationAttribute;
  const keyed = (r: JourneyRequest) =>
    attribute === undefined ? undefined : r.keys?.[attribute];
  const keyOf = (p: Placed) => keyed(p.request);
  const relevant = placed.filter((p) => definition.steps.some((s) => serves(p.request, s, definition.appId)));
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
    const members = new Set(items.map((p) => p.request));
    /** Requests outside this run that may still be its attempt at a step. */
    const hidden = (step: JourneyStepDefinition) =>
      input.requests.filter(
        (r) =>
          !members.has(r) &&
          (keyed(r) === undefined || keyed(r) === runKey) &&
          (r.entry === undefined || serves(r, step, definition.appId)),
      );
    const matches = definition.steps.map((step) => items.filter((p) => serves(p.request, step, definition.appId)));

    const steps = definition.steps.map((step, index): JourneyStepResult => {
      const common = { stepId: step.id, label: step.label, attempts: matches[index]!.length };
      const latest = matches[index]!.at(-1);
      if (latest !== undefined) {
        const { request } = latest;
        const failed = request.outcome === 'failed';
        // One with no start time may have come later too.
        const retried = hidden(step).some(
          (r) => !/^\d+$/.test(r.startTimeUnixNano ?? '') || BigInt(r.startTimeUnixNano!) >= latest.start,
        );
        const byKey = runKey !== undefined;
        const reasons = [
          failed
            ? 'The latest request seen for this step ran its entry point and recorded a failure.'
            : request.outcome === 'succeeded'
              ? 'A request ran this entry point and recorded success.'
              : "A request ran this entry point. Can't tell whether it succeeded.",
          ...(byKey ? [] : ['Joined to this run by time alone, so it may belong to another.']),
          ...(retried ? ['A later attempt may be hidden among other requests.'] : []),
        ];
        return {
          ...common,
          state: failed ? 'failed' : 'reached',
          certainty: byKey && !retried ? 'Evidenced' : 'Inferred',
          reason: reasons.join(' '),
          traceId: request.traceId,
          outcome: request.outcome,
          replay: request.replay,
        };
      }
      const before = matches.slice(0, index).flat();
      const after = matches.slice(index + 1).flat();
      const bracketed = before.some((b) => after.some((a) => b.start < a.start));
      const current = input.staleness.some((s) => s.stepId === step.id && s.status === 'current');
      if (runKey !== undefined && bracketed && complete && current && hidden(step).length === 0) {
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
      (j) => j.steps.length === run.length && j.steps.every((s, i) => serves(run[i]!.request, s, j.appId)),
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
