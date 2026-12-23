import { isDeclared, same, serviceOf } from './services.js';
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
  /** Service names the pack declares for the app. */
  readonly services?: readonly string[];
  /** All spans of the trace, when `trace.spans` holds fewer. */
  readonly context?: readonly TelemetrySpan[];
  /** Logs could not all be read. */
  readonly logsIncomplete?: boolean;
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

/** The token scrubbing leaves where it removed part of a value. */
const MASK_TOKEN = '[masked]';

/**
 * The field is there but its value cannot be read, wholly or in part. That is
 * not the same as absent: the hidden value may contradict a readable one.
 */
export function isUnreadable(field: MaskedField): boolean {
  return (
    field.state !== 'absent' &&
    (field.state !== 'allowed' ||
      field.display.length === 0 ||
      field.display.includes(MASK_TOKEN))
  );
}

function hasUnreadable(fields: readonly MaskedField[], keys: readonly string[]): boolean {
  return fields.some((field) => keys.includes(field.key) && isUnreadable(field));
}

/** Search only the text that survived scrubbing, never the mask token itself. */
function readableIncludes(text: string, needle: string): boolean {
  return text.split(MASK_TOKEN).some((part) => part.includes(needle));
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

  // A hidden route or method may be a different one, so the span name alone proves nothing.
  if (
    hasUnreadable(span.attributes, ['http.route', 'http.method', 'http.request.method'])
  ) {
    return { matched: false, matchedFields: [] };
  }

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

/** The attributes that say which entry point a span is, by kind. */
function identifyingKeys(kind: EntryPoint['kind']): readonly string[] {
  if (kind === 'http_route') return ['http.route', 'http.method', 'http.request.method'];
  if (kind === 'ipc_command') return ['command'];
  return ['action.name', 'code.function', 'code.function.name'];
}

/**
 * True for a span R1 cannot read but cannot rule out: it hides an identifying
 * value, nothing readable contradicts `ep`, and a readable value or its name
 * points there. It proves no entry, but it may be a second request.
 */
export function mayBeEntrySpan(
  ep: EntryPoint,
  trace: NormalizedTrace,
  span: TelemetrySpan,
  proven: readonly TelemetrySpan[],
  services: readonly string[] = [],
): boolean {
  const keys = identifyingKeys(ep.kind);
  const attributes = span.attributes.filter((a) => !(keys.includes(a.key) && isUnreadable(a)));
  if (attributes.length === span.attributes.length) return false;
  const matchesAs = (name: string) =>
    evaluateEntrySpanMatch(
      ep,
      { ...trace, spans: [{ ...span, name, attributes }] },
      { context: trace.spans, services },
    ).matched;
  return (
    matchesAs(span.name) ||
    (proven.some((p) => p.name === span.name) && matchesAs(ep.label))
  );
}

const COMMIT_KEYS = ['commit.sha', 'vcs.commit.sha'];

/**
 * True for a span shown to be a request this app received.
 *
 * With no recorded kind, only the trace root is. With a kind, only a `server`
 * span is; below spans of another service (a gateway, a browser) it must also
 * be shown to be this app's: it records the commit itself, or the pack declares
 * its service. Otherwise it may be a downstream service that serves a route of
 * the same name.
 */
function isIncomingHttpSpan(
  span: TelemetrySpan,
  context: readonly TelemetrySpan[],
  services: ReadonlySet<string>,
  commitSha: string | undefined,
): boolean {
  if (span.kind === undefined) return span.parentSpanId === undefined;
  if (span.kind !== 'server') return false;
  if (span.parentSpanId === undefined) return true;
  // Only the readable commit the trace was recorded at counts, and only if the
  // span records no other.
  const commits = span.attributes.filter((a) => COMMIT_KEYS.includes(a.key) && a.state !== 'absent');
  if (commits.length > 0 && commits.every((a) => a.state === 'allowed' && a.display === commitSha)) {
    return true;
  }
  const own = serviceOf(span.attributes);
  if (isDeclared(own, services)) return true;
  if (typeof own !== 'string') return false;
  const byId = new Map(context.filter((s) => s.traceId === span.traceId).map((s) => [s.spanId, s]));
  const seen = new Set([span.spanId]);
  let parentId: string | undefined = span.parentSpanId;
  while (parentId !== undefined) {
    const parent = byId.get(parentId);
    if (parent === undefined || seen.has(parentId) || !same(serviceOf(parent.attributes), own)) {
      return false;
    }
    seen.add(parentId);
    parentId = parent.parentSpanId;
  }
  return true;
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
      // An outgoing call, or a downstream service serving a route of the same
      // name, is not this app receiving a request.
      if (
        !isIncomingHttpSpan(
          span,
          options?.context ?? trace.spans,
          new Set(options?.services ?? []),
          trace.commitSha,
        )
      ) {
        continue;
      }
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
      if (hasUnreadable(span.attributes, ['action.name', 'code.function', 'code.function.name'])) {
        continue;
      }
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
      const nameMatches = span.name === ep.symbol || span.name === ep.label;
      // A function that names something else outweighs the span name.
      const qualified = getAllowedField(span.attributes, 'code.function.name');
      const otherFunction =
        (fnField !== undefined && !fnMatches) ||
        (qualified !== undefined && qualified.display.split(/\.|::/).pop() !== ep.symbol);
      if (otherFunction && !actionMatches) {
        continue;
      }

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
      if (hasUnreadable(span.attributes, ['command'])) {
        continue;
      }
      const cmdField = getAllowedField(span.attributes, 'command');
      const cmdMatches =
        cmdField !== undefined &&
        (cmdField.display === ep.label || cmdField.display === ep.symbol);
      // A command that names something else outweighs the span name.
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
    // A recorded prefix that names something else outweighs the body.
    if (
      prefixField !== undefined &&
      !prefixField.display.startsWith(edge.staticKey) &&
      !edge.staticKey.startsWith(prefixField.display)
    ) {
      continue;
    }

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
    // A URL, route or provider that is recorded must agree before the name counts.
    const sameKind = expected.includes('://')
      ? ['http.url', 'url.full']
      : expected.startsWith('/')
        ? ['http.route']
        : ['egress.provider'];
    const contradicted =
      matchedFields.length === 0 &&
      span.attributes.some(
        (a) =>
          sameKind.includes(a.key) &&
          a.state !== 'absent' &&
          (isUnreadable(a) || a.display !== expected),
      );
    const nameMatches = span.name === expected && !contradicted;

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

const DB_VERB_RE = /^\s*(select|insert|update|delete|upsert)\b/i;

/** The expected statement is a verb and the span records another, or hides its own. */
function operationContradicts(attributes: readonly MaskedField[], expected: string): boolean {
  const wanted = DB_VERB_RE.exec(expected)?.[1]?.toLowerCase();
  if (wanted === undefined) return false;
  return attributes.some((a) => {
    if ((a.key !== 'db.operation' && a.key !== 'db.operation.name') || a.state === 'absent') return false;
    if (isUnreadable(a)) return true;
    const found = DB_VERB_RE.exec(a.display)?.[1]?.toLowerCase();
    return found !== undefined && found !== wanted;
  });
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
    const sysField = getAllowedField(span.attributes, 'db.system');

    const matchedFields: MaskedField[] = [];
    if (opField !== undefined && opField.display === expected) {
      matchedFields.push(opField);
    }
    if (sysField !== undefined && sysField.display === expected) {
      matchedFields.push(sysField);
    }
    if (operationContradicts(span.attributes, expected)) continue;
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
    if (span.traceId !== trace.traceId || hasUnreadable(span.attributes, ['command'])) {
      continue;
    }

    const cmdField = getAllowedField(span.attributes, 'command');
    const cmdMatches =
      cmdField !== undefined && cmdField.display === edge.staticKey;
    // A command that names something else outweighs the span name.
    if (cmdField !== undefined && !cmdMatches) continue;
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
  readonly fingerprint: string | undefined;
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
  const records = [
    ...trace.spans
      .filter((span) => span.traceId === trace.traceId)
      .map((span) => ({ span, log: undefined, attributes: span.attributes })),
    ...logs
      .filter((log) => log.traceId === trace.traceId)
      .map((log) => ({ span: undefined, log, attributes: log.attributes })),
  ];

  const matchingKeyFingerprints = new Set<string>();
  for (const record of records) {
    const keyField = getAllowedField(record.attributes, 'flag.key');
    if (keyField?.display === edge.staticKey && keyField.fingerprint !== undefined) {
      matchingKeyFingerprints.add(keyField.fingerprint);
    }
  }

  for (const record of records) {
    const rawKey = record.attributes.find((field) => field.key === 'flag.key');
    const rawValue = record.attributes.find((field) => field.key === 'flag.value');
    if (rawKey === undefined) {
      continue;
    }
    // A hidden key may be this flag unless its fingerprint says otherwise, and
    // so may an empty key that still carries a value.
    const hiddenKeyMayMatch =
      rawKey.state === 'absent'
        ? rawValue !== undefined
        : isUnreadable(rawKey) &&
          (rawKey.fingerprint === undefined ||
            matchingKeyFingerprints.has(rawKey.fingerprint));
    const keyMatches = !isUnreadable(rawKey) && rawKey.display === edge.staticKey;
    if (!keyMatches && !hiddenKeyMayMatch) {
      continue;
    }
    if (
      hiddenKeyMayMatch ||
      rawValue === undefined ||
      rawValue.state !== 'allowed' ||
      isUnreadable(rawValue)
    ) {
      return noMatch(
        ruleId,
        `An evaluation that is or may be "${edge.staticKey}" has a key or value that cannot be read`,
      );
    }

    const value = rawValue.display;
    const booleanValue =
      value === 'true' ? true : value === 'false' ? false : undefined;
    const matchedFields = [rawKey, rawValue];
    candidates.push(
      record.span !== undefined
        ? {
            evidence: makeSpanEvidence(
              `ev-${ruleId}-${edge.id}-${record.span.spanId}`,
              'flag_evaluation',
              record.span,
              `Feature flag "${edge.staticKey}" evaluated to "${value}" in span "${record.span.name}"`,
              matchedFields,
            ),
            value,
            fingerprint: rawValue.fingerprint,
            booleanValue,
            durationMs: computeSpanDurationMs(record.span),
          }
        : {
            evidence: makeLogEvidence(
              `ev-${ruleId}-${edge.id}-${record.log.logId}`,
              'flag_evaluation',
              record.log,
              `Feature flag "${edge.staticKey}" evaluated to "${value}" in log "${record.log.logId}"`,
              matchedFields,
            ),
            value,
            fingerprint: rawValue.fingerprint,
            booleanValue,
            durationMs: undefined,
          },
    );
  }

  const first = candidates[0];
  if (first === undefined) {
    return noMatch(
      ruleId,
      `No span or log with matching traceId had allowed flag.key="${edge.staticKey}" and flag.value`,
    );
  }

  // Equal text is not enough: fingerprints tell apart raw values that display alike.
  const fingerprints = new Set(
    candidates.flatMap((c) => (c.fingerprint === undefined ? [] : [c.fingerprint])),
  );
  for (const candidate of candidates) {
    if (candidate.value !== first.value || fingerprints.size > 1) {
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

const CLASS_NAME_RE = /^[A-Z]\w*$/;
const ERROR_CLASS_RE = /^(?:[\w$]+\.)*[A-Z]\w*(?:Error|Exception)$/;

/** The thrown class is named and the record names another, or hides its own. */
function errorTypeContradicts(attributes: readonly MaskedField[], expected: string): boolean {
  if (!CLASS_NAME_RE.test(expected)) return false;
  return attributes.some((a) => {
    if ((a.key !== 'error.type' && a.key !== 'exception.type') || a.state === 'absent') return false;
    if (isUnreadable(a)) return true;
    return ERROR_CLASS_RE.test(a.display) && a.display.split('.').pop() !== expected;
  });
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
    if (errorTypeContradicts(span.attributes, edge.staticKey)) continue;

    const errorTypeField = getAllowedField(span.attributes, 'error.type');
    const typeMatches =
      errorTypeField !== undefined && errorTypeField.display === edge.staticKey;
    const statusMsg = span.statusMessage;
    const isSentinelStatus =
      statusMsg !== undefined &&
      MASKED_STATUS_SENTINELS.has(statusMsg.trim().toLowerCase());
    const msgMatches =
      statusMsg !== undefined &&
      !isSentinelStatus &&
      readableIncludes(statusMsg, edge.staticKey);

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
    if (errorTypeContradicts(log.attributes, edge.staticKey)) continue;

    const errorTypeField = getAllowedField(log.attributes, 'error.type');
    const prefixField = getAllowedField(log.attributes, 'log.prefix');

    const typeMatches =
      errorTypeField !== undefined && errorTypeField.display === edge.staticKey;
    const bodyMatches =
      log.body.state === 'allowed' && readableIncludes(log.body.display, edge.staticKey);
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

  if (options?.logsIncomplete === true && edge.kind === 'feature_flag') {
    return noMatch(
      ruleMap[edge.kind],
      'Logs are incomplete: a missing one may report another flag value',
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
