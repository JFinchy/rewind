/**
 * verdict(): a pure function from one request's recorded evidence to a small
 * category. It recomputes the step model itself, so it cannot be handed a claim
 * the rules did not make. Lack of data never proves absence: nothing here says
 * a request succeeded, or that no other cause exists.
 */
import {
  assertStepThroughPayloadSafe,
  type Certainty,
  type CodeMap,
  type NormalizedTrace,
  type TelemetryLog,
  type Verdict,
  type VerdictCategory,
  type VerdictCitation,
} from '@rewind/core-model';
import {
  entryConflictOf,
  matchEntryPoint,
  spanOutcome,
  spanStatusCodes,
} from './journey.js';
import { requestRecords } from './ownership.js';
import {
  compareUtf16,
  evaluateEntrySpanMatch,
  mergeAndDeduplicateLogs,
} from './rules.js';
import { stepThrough } from './step-through.js';

export interface VerdictInput {
  readonly traceId: string;
  /** Absent when no recorded trace is held for the request. */
  readonly trace?: NormalizedTrace;
  /** The code map of the trace's own commit, when one is loaded. */
  readonly map?: CodeMap;
  readonly logs?: readonly TelemetryLog[];
  /** Logs could not all be read: claims are weakened. */
  readonly logsIncomplete?: boolean;
  /** Service names the pack declares for the map's app. */
  readonly services?: readonly string[];
}

const DEPENDENCY_RULE_RE = /^ev-(R3_HTTP_EGRESS_SPAN|R4_DB_QUERY_SPAN|R5_IPC_INVOKE_SPAN)-/;
const RECORDED_ONLY = 'Only recorded telemetry was considered; other causes may be unrecorded.';

export function verdict(input: VerdictInput): Verdict {
  const { trace, map } = input;
  const commit = trace?.commitSha;
  const cantTell = (
    reason: string,
    more: Partial<Pick<Verdict, 'entryPointId' | 'citations' | 'contenders' | 'warnings'>> = {},
  ): Verdict => ({
    category: 'cant_tell',
    certainty: "Can't tell",
    reason,
    traceId: input.traceId,
    ...(commit !== undefined ? { commitSha: commit } : {}),
    citations: [],
    contenders: [],
    warnings: [],
    ...more,
  });

  if (trace === undefined || trace.spans.length === 0) {
    return cantTell('No recorded trace is held for this request.');
  }
  if (trace.traceId !== input.traceId || !assertStepThroughPayloadSafe(trace.payloadMeta).ok) {
    return cantTell('The recorded trace cannot be used.');
  }
  if (map === undefined) return cantTell("Can't tell which code produced this trace.");
  const entry = matchEntryPoint(trace, map, input.services);
  if (entry === undefined) {
    const conflict = entryConflictOf(trace, map, input.services);
    return conflict === undefined
      ? cantTell("Can't tell which single entry point this trace ran.")
      : cantTell(conflict, { warnings: [conflict] });
  }
  const proven = { entryPointId: entry.id };

  const entrySpans = trace.spans.filter(
    (span) =>
      span.traceId === trace.traceId &&
      evaluateEntrySpanMatch(entry, { ...trace, spans: [span] }, {
        context: trace.spans,
        ...(input.services !== undefined ? { services: input.services } : {}),
      }).matched,
  );
  const outcomes = new Set(entrySpans.map(spanOutcome));
  if (outcomes.size !== 1) {
    return cantTell('The entry spans of this trace record different outcomes.', proven);
  }
  if (!outcomes.has('failed')) {
    return cantTell(
      'No failure is recorded on the entry span. That does not show the request succeeded.',
      proven,
    );
  }

  const spanById = new Map(
    trace.spans.filter((s) => s.traceId === trace.traceId).map((s) => [s.spanId, s]),
  );
  const allLogs = mergeAndDeduplicateLogs(trace.logs, input.logs ?? []).filter(
    (l) => l.traceId === trace.traceId,
  );
  const records = requestRecords(trace, allLogs, entrySpans, input.services);
  const own = records.spanIds;
  const ownLogList = records.logs;
  // The rules see only this request's records: they stop at the first match, so
  // another service's record would otherwise be taken for, or hide, its own.
  const model = stepThrough({
    trace: { ...trace, spans: [...spanById.values()].filter((s) => own.has(s.spanId)), logs: ownLogList },
    logs: [],
    ancestry: trace.spans,
    map,
    manifest: map.manifest,
    entryPointId: entry.id,
    ...(input.services !== undefined ? { services: input.services } : {}),
    ...(input.logsIncomplete === true ? { logsIncomplete: true } : {}),
  });

  const entryIds = new Set(entrySpans.map((s) => s.spanId));
  const errorSpans = new Set(
    trace.spans
      .filter((s) => s.traceId === trace.traceId && s.statusCode === 'error')
      .map((s) => s.spanId),
  );
  const logIds = new Set(ownLogList.map((l) => l.logId));
  const citedLogs = new Set<string>();
  const citations: VerdictCitation[] = [];
  const cite = (category: VerdictCategory, ruleId: string, nodeId: string, ref?: string) => {
    if (citations.some((c) => c.category === category && c.nodeId === nodeId && c.spanId === ref)) return;
    citations.push({ category, ruleId, nodeId, ...(ref !== undefined ? { spanId: ref } : {}) });
  };

  for (const step of model.steps) {
    if (step.certainty !== 'Evidenced') continue;
    for (const item of step.evidence) {
      const dependency = DEPENDENCY_RULE_RE.exec(item.id)?.[1];
      if (
        dependency !== undefined &&
        errorSpans.has(item.sourceRef) &&
        !entryIds.has(item.sourceRef)
      ) {
        cite('dependency_error', dependency, step.nodeId, item.sourceRef);
      }
      if (item.source === 'error_event' && own.has(item.sourceRef)) {
        cite('thrown_error', 'R7_THROW_ERROR_EVENT', step.nodeId, item.sourceRef);
      } else if (item.source === 'error_event' && logIds.has(item.sourceRef)) {
        citedLogs.add(item.sourceRef);
        cite('thrown_error', 'R7_THROW_ERROR_EVENT', step.nodeId);
      }
    }
  }

  const rejected = entrySpans.every((span) => {
    const codes = spanStatusCodes(span);
    return codes.length > 0 && codes.every((c) => c !== undefined && c >= 400 && c < 500);
  });
  if (rejected) {
    for (const span of entrySpans) cite('request_rejected', 'R1_ENTRY_SPAN_MATCH', entry.id, span.spanId);
  }

  citations.sort((a, b) =>
    compareUtf16(
      `${a.category} ${a.nodeId} ${a.spanId ?? ''}`,
      `${b.category} ${b.nodeId} ${b.spanId ?? ''}`,
    ),
  );
  const contenders = [...new Set(citations.map((c) => c.category))];
  const incomplete =
    input.logsIncomplete === true
      ? ['Logs could not all be read, so another cause may be missing.']
      : [];

  if (contenders.length === 0) {
    return cantTell('A failure is recorded, but nothing evidenced says why.', {
      ...proven,
      warnings: [...incomplete, RECORDED_ONLY],
    });
  }
  if (contenders.length > 1) {
    return cantTell('More than one cause category matches, so none is chosen.', {
      ...proven,
      citations,
      contenders,
      warnings: [...incomplete, RECORDED_ONLY],
    });
  }

  const warnings = [...incomplete];
  const cited = new Set(citations.flatMap((c) => (c.spanId === undefined ? [] : [c.spanId])));
  const unexplained = [...errorSpans].filter((id) => !cited.has(id) && !entryIds.has(id)).length;
  if (unexplained > 0) {
    warnings.push(`${String(unexplained)} other span(s) record an error that no evidenced step explains.`);
  }
  if (citations.some((a) => a.spanId !== undefined && citations.some((b) => b.spanId === a.spanId && b.nodeId !== a.nodeId))) {
    warnings.push('One record matches several code locations; all are cited.');
  }
  if (citations.some((c) => c.category === 'thrown_error' && c.spanId === undefined)) {
    warnings.push('A throw was matched only by a log line, not by a span.');
  }
  const otherLogs = allLogs.filter((l) => l.severity === 'error' && !citedLogs.has(l.logId)).length;
  if (otherLogs > 0) {
    warnings.push(`${String(otherLogs)} error log line(s) are explained by no evidenced step.`);
  }
  const places = new Set(citations.map((c) => c.nodeId)).size;
  if (places > 1) warnings.push(`${String(places)} code locations match; all are cited.`);
  const certainty: Certainty = warnings.length === 0 ? 'Evidenced' : 'Inferred';

  return {
    category: contenders[0]!,
    certainty,
    reason:
      certainty === 'Evidenced'
        ? 'The minimum evidence for this category was recorded.'
        : 'The minimum evidence was recorded, but the data leaves room for another explanation.',
    traceId: input.traceId,
    ...(commit !== undefined ? { commitSha: commit } : {}),
    entryPointId: entry.id,
    citations,
    contenders: [],
    warnings: [...warnings, RECORDED_ONLY],
  };
}
