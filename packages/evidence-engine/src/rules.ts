import type {
  BoundaryEdge,
  EntryPoint,
  EvidenceItem,
  MaskedField,
  NormalizedTrace,
  TelemetryLog,
  TelemetrySpan,
} from '@rewind/core-model';

/** Canonical identifiers for all Evidenced proof rules in Rewind. */
export const EVIDENCE_RULE_IDS = [
  'R1_ENTRY_SPAN_MATCH',
  'R2_LOG_PREFIX_BRANCH',
  'R3_HTTP_EGRESS_SPAN',
  'R4_DB_QUERY_SPAN',
  'R5_IPC_INVOKE_SPAN',
  'R6_FEATURE_FLAG_EVAL',
  'R7_THROW_ERROR_EVENT',
] as const;

/** Discriminated identifier of a Step-Through Evidenced rule. */
export type EvidenceRuleId = (typeof EVIDENCE_RULE_IDS)[number];

/** Positive evaluation result when telemetry satisfies an Evidenced rule. */
export interface RuleMatchResult {
  readonly matched: true;
  readonly ruleId: EvidenceRuleId;
  readonly evidence: readonly EvidenceItem[];
  readonly summary: string;
  readonly flagKey?: string;
  readonly flagBooleanValue?: boolean;
  readonly durationMs?: number;
}

/** Negative evaluation result when telemetry is absent, masked, or conflicting. */
export interface RuleNoMatchResult {
  readonly matched: false;
  readonly ruleId: EvidenceRuleId;
  readonly reason: string;
}

/** Outcome of evaluating a single Evidenced rule against trace telemetry. */
export type RuleEvaluationResult = RuleMatchResult | RuleNoMatchResult;

/** Options controlling rule evaluation behavior. */
export interface RuleEvaluationOptions {
  readonly commitMismatch?: boolean;
}

const HTTP_LABEL_PATTERN =
  /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)$/i;
const LOG_PREFIX_BOUNDARY_RE = /^[\s:./-]/;
const MASKED_STATUS_SENTINELS = new Set<string>([
  '[masked]',
  '[pre-redacted]',
  '[redacted_refused]',
]);

function matchesLogPrefixBoundary(text: string, prefix: string): boolean {
  if (text === prefix) {
    return true;
  }
  if (!text.startsWith(prefix)) {
    return false;
  }
  const remainder = text.slice(prefix.length);
  return remainder.length === 0 || LOG_PREFIX_BOUNDARY_RE.test(remainder);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesIdentifierBoundary(text: string, token: string): boolean {
  if (token.length === 0) {
    return false;
  }
  const pattern = new RegExp(
    `(?:^|[^A-Za-z0-9_$])${escapeRegExp(token)}(?:$|[^A-Za-z0-9_$])`,
  );
  return pattern.test(text);
}

/** Compare two strings deterministically by UTF-16 code units. */
export function compareUtf16(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Merge `trace.logs` and `inputLogs`, deduplicating by `logId` in deterministic
 * arrival order.
 */
export function mergeAndDeduplicateLogs(
  traceLogs: readonly TelemetryLog[],
  inputLogs: readonly TelemetryLog[],
): TelemetryLog[] {
  const seen = new Set<string>();
  const merged: TelemetryLog[] = [];
  for (const log of traceLogs) {
    if (!seen.has(log.logId)) {
      seen.add(log.logId);
      merged.push(log);
    }
  }
  for (const log of inputLogs) {
    if (!seen.has(log.logId)) {
      seen.add(log.logId);
      merged.push(log);
    }
  }
  return merged;
}

/**
 * Return the `MaskedField` for `key` only when its visibility state is
 * `'allowed'` and its display string is non-empty.
 */
export function getAllowedField(
  fields: readonly MaskedField[],
  key: string,
): MaskedField | undefined {
  for (const field of fields) {
    if (field.key === key) {
      if (field.state === 'allowed' && field.display.length > 0) {
        return field;
      }
      return undefined;
    }
  }
  return undefined;
}

/**
 * Return the display value of `key` ONLY when `field.state === 'allowed'` and
 * `field.display.length > 0`. Masked, absent, or refused fields return `undefined`.
 */
export function getAllowedAttr(
  fields: readonly MaskedField[],
  key: string,
): string | undefined {
  return getAllowedField(fields, key)?.display;
}

function computeSpanDurationMs(span: TelemetrySpan): number | undefined {
  try {
    const start = BigInt(span.startTimeUnixNano);
    const end = BigInt(span.endTimeUnixNano);
    if (end < start) {
      return undefined;
    }
    const diffMs = Number(end - start) / 1_000_000;
    return Number.isFinite(diffMs) && diffMs >= 0 ? diffMs : undefined;
  } catch {
    return undefined;
  }
}

function noMatch(ruleId: EvidenceRuleId, reason: string): RuleNoMatchResult {
  return { matched: false, ruleId, reason };
}

function makeSpanEvidence(
  id: string,
  source: EvidenceItem['source'],
  span: TelemetrySpan,
  summary: string,
  matchedFields: readonly MaskedField[],
): EvidenceItem {
  return {
    id,
    source,
    sourceRef: span.spanId,
    summary,
    matchedFields,
  };
}

function makeLogEvidence(
  id: string,
  source: EvidenceItem['source'],
  log: TelemetryLog,
  summary: string,
  matchedFields: readonly MaskedField[],
): EvidenceItem {
  return {
    id,
    source,
    sourceRef: log.logId,
    summary,
    matchedFields,
  };
}

function matchesHttpEntrySpan(
  ep: EntryPoint,
  span: TelemetrySpan,
): { readonly matched: boolean; readonly matchedFields: readonly MaskedField[] } {
  const labelMatch = HTTP_LABEL_PATTERN.exec(ep.label);
  const expectedMethod = labelMatch?.[1]?.toUpperCase();
  const expectedRoute = labelMatch?.[2];

  const routeField = getAllowedField(span.attributes, 'http.route');
  const methodField =
    getAllowedField(span.attributes, 'http.method') ??
    getAllowedField(span.attributes, 'http.request.method');

  if (
    expectedMethod !== undefined &&
    methodField !== undefined &&
    methodField.display.toUpperCase() !== expectedMethod
  ) {
    return { matched: false, matchedFields: [] };
  }

  if (routeField !== undefined) {
    if (expectedMethod !== undefined && methodField === undefined) {
      return { matched: false, matchedFields: [] };
    }
    const routeMatches =
      (expectedRoute !== undefined && routeField.display === expectedRoute) ||
      routeField.display === ep.label ||
      routeField.display === ep.symbol;
    if (!routeMatches) {
      return { matched: false, matchedFields: [] };
    }
    const fields: MaskedField[] = [routeField];
    if (methodField !== undefined) {
      fields.push(methodField);
    }
    return { matched: true, matchedFields: fields };
  }

  if (
    span.name === ep.label ||
    (ep.symbol === ep.label && span.name === ep.symbol)
  ) {
    const fields: MaskedField[] = [];
    if (methodField !== undefined) {
      fields.push(methodField);
    }
    return { matched: true, matchedFields: fields };
  }

  return { matched: false, matchedFields: [] };
}

/**
 * Evaluate `R1_ENTRY_SPAN_MATCH` for an `EntryPoint` against spans in `trace`.
 */
export function evaluateEntrySpanMatch(
  ep: EntryPoint,
  trace: NormalizedTrace,
  options?: RuleEvaluationOptions,
): RuleEvaluationResult {
  const ruleId: EvidenceRuleId = 'R1_ENTRY_SPAN_MATCH';
  if (options?.commitMismatch === true) {
    return noMatch(ruleId, 'Commit SHA mismatch invalidates trace evidence');
  }

  for (const span of trace.spans) {
    if (span.traceId !== trace.traceId) {
      continue;
    }

    if (ep.kind === 'http_route') {
      const httpMatch = matchesHttpEntrySpan(ep, span);
      if (httpMatch.matched) {
        const durationMs = computeSpanDurationMs(span);
        const summary = `Entry http_route "${ep.label}" matched span "${span.name}"`;
        return {
          matched: true,
          ruleId,
          evidence: [
            makeSpanEvidence(
              `ev-${ruleId}-${span.spanId}`,
              'span',
              span,
              summary,
              httpMatch.matchedFields,
            ),
          ],
          summary,
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      }
      continue;
    }

    if (
      ep.kind === 'server_action' ||
      ep.kind === 'graphql_resolver' ||
      ep.kind === 'ui_trigger'
    ) {
      const actionField = getAllowedField(span.attributes, 'action.name');
      const fnField = getAllowedField(span.attributes, 'code.function');
      const matchedFields: MaskedField[] = [];

      const actionMatches =
        actionField !== undefined &&
        (actionField.display === ep.symbol || actionField.display === ep.label);
      if (actionField !== undefined && !actionMatches) {
        continue;
      }
      const fnMatches =
        fnField !== undefined &&
        (fnField.display === ep.symbol || fnField.display === ep.label);
      if (fnField !== undefined && !fnMatches) {
        continue;
      }
      const nameMatches = span.name === ep.symbol || span.name === ep.label;

      if (actionMatches && actionField !== undefined) {
        matchedFields.push(actionField);
      }
      if (fnMatches && fnField !== undefined) {
        matchedFields.push(fnField);
      }

      if (actionMatches || fnMatches || nameMatches) {
        const durationMs = computeSpanDurationMs(span);
        const summary = `Entry ${ep.kind} "${ep.symbol}" matched span "${span.name}"`;
        return {
          matched: true,
          ruleId,
          evidence: [
            makeSpanEvidence(
              `ev-${ruleId}-${span.spanId}`,
              'span',
              span,
              summary,
              matchedFields,
            ),
          ],
          summary,
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      }
      continue;
    }

    if (ep.kind === 'ipc_command') {
      const cmdField = getAllowedField(span.attributes, 'command');
      const cmdMatches =
        cmdField !== undefined &&
        (cmdField.display === ep.label || cmdField.display === ep.symbol);
      if (cmdField !== undefined && !cmdMatches) {
        continue;
      }
      const nameMatches =
        span.name === ep.label ||
        span.name === ep.symbol ||
        span.name === `ipc.${ep.label}` ||
        span.name === `ipc.${ep.symbol}`;

      if (cmdMatches || nameMatches) {
        const durationMs = computeSpanDurationMs(span);
        const matchedFields = cmdMatches && cmdField !== undefined ? [cmdField] : [];
        const summary = `Entry ipc_command "${ep.label}" matched span "${span.name}"`;
        return {
          matched: true,
          ruleId,
          evidence: [
            makeSpanEvidence(
              `ev-${ruleId}-${span.spanId}`,
              'span',
              span,
              summary,
              matchedFields,
            ),
          ],
          summary,
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      }
    }
  }

  return noMatch(
    ruleId,
    `No trace span with matching traceId matched entry point "${ep.label}"`,
  );
}

function evaluateLogPrefixBranch(
  edge: BoundaryEdge,
  trace: NormalizedTrace,
  logs: readonly TelemetryLog[],
): RuleEvaluationResult {
  const ruleId: EvidenceRuleId = 'R2_LOG_PREFIX_BRANCH';
  if (!edge.resolved) {
    return noMatch(ruleId, 'Log call boundary edge is unresolved');
  }
  if (edge.staticKey === null || edge.staticKey.length === 0) {
    return noMatch(ruleId, 'Log call boundary edge has no staticKey');
  }

  for (const log of logs) {
    if (log.traceId !== trace.traceId) {
      continue;
    }

    const bodyMatches =
      log.body.state === 'allowed' &&
      matchesLogPrefixBoundary(log.body.display, edge.staticKey);
    const prefixField = getAllowedField(log.attributes, 'log.prefix');
    const prefixMatches =
      prefixField !== undefined &&
      matchesLogPrefixBoundary(prefixField.display, edge.staticKey);

    if (bodyMatches || prefixMatches) {
      const matchedFields: MaskedField[] = [];
      if (bodyMatches) {
        matchedFields.push(log.body);
      }
      if (prefixMatches && prefixField !== undefined) {
        matchedFields.push(prefixField);
      }
      const summary = `Log prefix "${edge.staticKey}" matched log "${log.logId}"`;
      return {
        matched: true,
        ruleId,
        evidence: [
          makeLogEvidence(
            `ev-${ruleId}-${edge.id}-${log.logId}`,
            'log',
            log,
            summary,
            matchedFields,
          ),
        ],
        summary,
      };
    }
  }

  return noMatch(
    ruleId,
    `No log with matching traceId matched static prefix "${edge.staticKey}"`,
  );
}

function evaluateHttpEgressSpan(
  edge: BoundaryEdge,
  trace: NormalizedTrace,
): RuleEvaluationResult {
  const ruleId: EvidenceRuleId = 'R3_HTTP_EGRESS_SPAN';
  if (!edge.resolved) {
    return noMatch(ruleId, 'HTTP egress boundary edge is unresolved');
  }

  const expected = edge.staticKey !== null ? edge.staticKey : edge.target;
  if (expected.length === 0) {
    return noMatch(ruleId, 'HTTP egress boundary edge has empty match target');
  }

  for (const span of trace.spans) {
    if (span.traceId !== trace.traceId) {
      continue;
    }

    const providerField = getAllowedField(span.attributes, 'egress.provider');
    const routeField = getAllowedField(span.attributes, 'http.route');
    const urlField = getAllowedField(span.attributes, 'http.url');

    const matchedFields: MaskedField[] = [];
    if (providerField !== undefined && providerField.display === expected) {
      matchedFields.push(providerField);
    }
    if (routeField !== undefined && routeField.display === expected) {
      matchedFields.push(routeField);
    }
    if (urlField !== undefined && urlField.display === expected) {
      matchedFields.push(urlField);
    }
    const nameMatches = span.name === expected;

    if (matchedFields.length > 0 || nameMatches) {
      const durationMs = computeSpanDurationMs(span);
      const summary = `HTTP egress "${expected}" matched span "${span.name}"`;
      return {
        matched: true,
        ruleId,
        evidence: [
          makeSpanEvidence(
            `ev-${ruleId}-${edge.id}-${span.spanId}`,
            'span',
            span,
            summary,
            matchedFields,
          ),
        ],
        summary,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
  }

  return noMatch(
    ruleId,
    `No span with matching traceId matched HTTP egress "${expected}"`,
  );
}

function evaluateDbQuerySpan(
  edge: BoundaryEdge,
  trace: NormalizedTrace,
): RuleEvaluationResult {
  const ruleId: EvidenceRuleId = 'R4_DB_QUERY_SPAN';
  if (!edge.resolved) {
    return noMatch(ruleId, 'DB query boundary edge is unresolved');
  }

  const expected = edge.staticKey !== null ? edge.staticKey : edge.target;
  if (expected.length === 0) {
    return noMatch(ruleId, 'DB query boundary edge has empty match target');
  }

  for (const span of trace.spans) {
    if (span.traceId !== trace.traceId) {
      continue;
    }

    const opField = getAllowedField(span.attributes, 'db.operation');
    if (opField !== undefined && opField.display !== expected) {
      continue;
    }
    const sysField = getAllowedField(span.attributes, 'db.system');

    const matchedFields: MaskedField[] = [];
    if (opField !== undefined && opField.display === expected) {
      matchedFields.push(opField);
    }
    if (sysField !== undefined && sysField.display === expected) {
      matchedFields.push(sysField);
    }
    const nameMatches = span.name === expected;

    if (matchedFields.length > 0 || nameMatches) {
      const durationMs = computeSpanDurationMs(span);
      const summary = `DB query "${expected}" matched span "${span.name}"`;
      return {
        matched: true,
        ruleId,
        evidence: [
          makeSpanEvidence(
            `ev-${ruleId}-${edge.id}-${span.spanId}`,
            'span',
            span,
            summary,
            matchedFields,
          ),
        ],
        summary,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
  }

  return noMatch(
    ruleId,
    `No span with matching traceId matched DB query "${expected}"`,
  );
}

function evaluateIpcInvokeSpan(
  edge: BoundaryEdge,
  trace: NormalizedTrace,
): RuleEvaluationResult {
  const ruleId: EvidenceRuleId = 'R5_IPC_INVOKE_SPAN';
  if (!edge.resolved) {
    return noMatch(ruleId, 'IPC invoke boundary edge is unresolved');
  }
  if (edge.staticKey === null || edge.staticKey.length === 0) {
    return noMatch(ruleId, 'IPC invoke boundary edge has no staticKey');
  }

  for (const span of trace.spans) {
    if (span.traceId !== trace.traceId) {
      continue;
    }

    const cmdField = getAllowedField(span.attributes, 'command');
    const cmdMatches =
      cmdField !== undefined && cmdField.display === edge.staticKey;
    if (cmdField !== undefined && !cmdMatches) {
      continue;
    }
    const nameMatches =
      span.name === edge.staticKey ||
      span.name.endsWith(`.${edge.staticKey}`);

    if (cmdMatches || nameMatches) {
      const durationMs = computeSpanDurationMs(span);
      const matchedFields = cmdMatches && cmdField !== undefined ? [cmdField] : [];
      const summary = `IPC invoke "${edge.staticKey}" matched span "${span.name}"`;
      return {
        matched: true,
        ruleId,
        evidence: [
          makeSpanEvidence(
            `ev-${ruleId}-${edge.id}-${span.spanId}`,
            'span',
            span,
            summary,
            matchedFields,
          ),
        ],
        summary,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
  }

  return noMatch(
    ruleId,
    `No span with matching traceId matched IPC command "${edge.staticKey}"`,
  );
}

interface FlagCandidate {
  readonly evidence: EvidenceItem;
  readonly value: string;
  readonly booleanValue: boolean | undefined;
  readonly durationMs: number | undefined;
}

function evaluateFeatureFlagEval(
  edge: BoundaryEdge,
  trace: NormalizedTrace,
  logs: readonly TelemetryLog[],
): RuleEvaluationResult {
  const ruleId: EvidenceRuleId = 'R6_FEATURE_FLAG_EVAL';
  if (!edge.resolved) {
    return noMatch(ruleId, 'Feature flag boundary edge is unresolved');
  }
  if (edge.staticKey === null || edge.staticKey.length === 0) {
    return noMatch(ruleId, 'Feature flag boundary edge has no staticKey');
  }

  const candidates: FlagCandidate[] = [];

  for (const span of trace.spans) {
    if (span.traceId !== trace.traceId) {
      continue;
    }
    const keyField = getAllowedField(span.attributes, 'flag.key');
    const valField = getAllowedField(span.attributes, 'flag.value');
    if (
      keyField !== undefined &&
      keyField.display === edge.staticKey &&
      valField !== undefined
    ) {
      const booleanValue =
        valField.display === 'true'
          ? true
          : valField.display === 'false'
            ? false
            : undefined;
      candidates.push({
        evidence: makeSpanEvidence(
          `ev-${ruleId}-${edge.id}-${span.spanId}`,
          'flag_evaluation',
          span,
          `Feature flag "${edge.staticKey}" evaluated to "${valField.display}" in span "${span.name}"`,
          [keyField, valField],
        ),
        value: valField.display,
        booleanValue,
        durationMs: computeSpanDurationMs(span),
      });
    }
  }

  for (const log of logs) {
    if (log.traceId !== trace.traceId) {
      continue;
    }
    const keyField = getAllowedField(log.attributes, 'flag.key');
    const valField = getAllowedField(log.attributes, 'flag.value');
    if (
      keyField !== undefined &&
      keyField.display === edge.staticKey &&
      valField !== undefined
    ) {
      const booleanValue =
        valField.display === 'true'
          ? true
          : valField.display === 'false'
            ? false
            : undefined;
      candidates.push({
        evidence: makeLogEvidence(
          `ev-${ruleId}-${edge.id}-${log.logId}`,
          'flag_evaluation',
          log,
          `Feature flag "${edge.staticKey}" evaluated to "${valField.display}" in log "${log.logId}"`,
          [keyField, valField],
        ),
        value: valField.display,
        booleanValue,
        durationMs: undefined,
      });
    }
  }

  const first = candidates[0];
  if (first === undefined) {
    return noMatch(
      ruleId,
      `No span or log with matching traceId had allowed flag.key="${edge.staticKey}" and flag.value`,
    );
  }

  for (const candidate of candidates) {
    if (candidate.value !== first.value) {
      return noMatch(
        ruleId,
        `Conflicting flag.value evaluations observed for "${edge.staticKey}"`,
      );
    }
  }

  return {
    matched: true,
    ruleId,
    evidence: [first.evidence],
    summary: first.evidence.summary,
    flagKey: edge.staticKey,
    ...(first.booleanValue !== undefined
      ? { flagBooleanValue: first.booleanValue }
      : {}),
    ...(first.durationMs !== undefined ? { durationMs: first.durationMs } : {}),
  };
}

function evaluateThrowErrorEvent(
  edge: BoundaryEdge,
  trace: NormalizedTrace,
  logs: readonly TelemetryLog[],
): RuleEvaluationResult {
  const ruleId: EvidenceRuleId = 'R7_THROW_ERROR_EVENT';
  if (!edge.resolved) {
    return noMatch(ruleId, 'Throw boundary edge is unresolved');
  }
  if (edge.staticKey === null || edge.staticKey.length === 0) {
    return noMatch(ruleId, 'Throw boundary edge has no staticKey');
  }

  for (const span of trace.spans) {
    if (span.traceId !== trace.traceId || span.statusCode !== 'error') {
      continue;
    }

    const errorTypeField = getAllowedField(span.attributes, 'error.type');
    if (errorTypeField !== undefined && errorTypeField.display !== edge.staticKey) {
      continue;
    }
    const typeMatches =
      errorTypeField !== undefined && errorTypeField.display === edge.staticKey;
    const statusMsg = span.statusMessage;
    const isSentinelStatus =
      statusMsg !== undefined &&
      MASKED_STATUS_SENTINELS.has(statusMsg.trim().toLowerCase());
    const msgMatches =
      statusMsg !== undefined &&
      !isSentinelStatus &&
      matchesIdentifierBoundary(statusMsg, edge.staticKey);

    if (typeMatches || msgMatches) {
      const durationMs = computeSpanDurationMs(span);
      const matchedFields =
        typeMatches && errorTypeField !== undefined ? [errorTypeField] : [];
      const summary = `Throw "${edge.staticKey}" matched error span "${span.name}"`;
      return {
        matched: true,
        ruleId,
        evidence: [
          makeSpanEvidence(
            `ev-${ruleId}-${edge.id}-${span.spanId}`,
            'error_event',
            span,
            summary,
            matchedFields,
          ),
        ],
        summary,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
  }

  for (const log of logs) {
    if (log.traceId !== trace.traceId || log.severity !== 'error') {
      continue;
    }

    const errorTypeField = getAllowedField(log.attributes, 'error.type');
    if (errorTypeField !== undefined && errorTypeField.display !== edge.staticKey) {
      continue;
    }
    const prefixField = getAllowedField(log.attributes, 'log.prefix');

    const typeMatches =
      errorTypeField !== undefined && errorTypeField.display === edge.staticKey;
    const bodyMatches =
      log.body.state === 'allowed' &&
      matchesIdentifierBoundary(log.body.display, edge.staticKey);
    const prefixMatches =
      prefixField !== undefined && prefixField.display === edge.staticKey;

    if (typeMatches || bodyMatches || prefixMatches) {
      const matchedFields: MaskedField[] = [];
      if (typeMatches && errorTypeField !== undefined) {
        matchedFields.push(errorTypeField);
      }
      if (bodyMatches) {
        matchedFields.push(log.body);
      }
      if (prefixMatches && prefixField !== undefined) {
        matchedFields.push(prefixField);
      }
      const summary = `Throw "${edge.staticKey}" matched error log "${log.logId}"`;
      return {
        matched: true,
        ruleId,
        evidence: [
          makeLogEvidence(
            `ev-${ruleId}-${edge.id}-${log.logId}`,
            'error_event',
            log,
            summary,
            matchedFields,
          ),
        ],
        summary,
      };
    }
  }

  return noMatch(
    ruleId,
    `No error span or error log matched throw boundary "${edge.staticKey}"`,
  );
}

/**
 * Evaluate the applicable Evidenced rule (`R2`–`R7`) for a static `BoundaryEdge`
 * against normalized trace spans and deduplicated logs.
 */
export function evaluateBoundaryEdgeRule(
  edge: BoundaryEdge,
  trace: NormalizedTrace,
  logs: readonly TelemetryLog[],
  options?: RuleEvaluationOptions,
): RuleEvaluationResult {
  const ruleMap: Record<BoundaryEdge['kind'], EvidenceRuleId> = {
    log_call: 'R2_LOG_PREFIX_BRANCH',
    http_egress: 'R3_HTTP_EGRESS_SPAN',
    db_query: 'R4_DB_QUERY_SPAN',
    ipc_invoke: 'R5_IPC_INVOKE_SPAN',
    feature_flag: 'R6_FEATURE_FLAG_EVAL',
    throw: 'R7_THROW_ERROR_EVENT',
  };

  if (options?.commitMismatch === true) {
    return noMatch(
      ruleMap[edge.kind],
      'Commit SHA mismatch invalidates trace evidence',
    );
  }

  switch (edge.kind) {
    case 'log_call':
      return evaluateLogPrefixBranch(edge, trace, logs);
    case 'http_egress':
      return evaluateHttpEgressSpan(edge, trace);
    case 'db_query':
      return evaluateDbQuerySpan(edge, trace);
    case 'ipc_invoke':
      return evaluateIpcInvokeSpan(edge, trace);
    case 'feature_flag':
      return evaluateFeatureFlagEval(edge, trace, logs);
    case 'throw':
      return evaluateThrowErrorEvent(edge, trace, logs);
  }
}
