import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertReadOnlyReplayRequest,
  ReplayRefusalError,
  runSandboxFlagFork,
} from '@rewind/adapter-inline-capture';
import { createJaegerAdapter } from '@rewind/adapter-jaeger';
import { createLokiAdapter } from '@rewind/adapter-loki';
import { createOtlpFileAdapter } from '@rewind/adapter-otlp-file';
import {
  classifyReplayability,
  combineHistory,
  createApmHistoryAdapter,
  createImportedHistoryAdapter,
} from '@rewind/adapter-request-history';
import { createTempoAdapter } from '@rewind/adapter-tempo';
import {
  declaredServices,
  searchableSubjectValue,
  validateCodeMap,
  validateHistoryLedger,
  validateStepModel,
  validateVisualStage,
  type MaskedField,
  type EntryPoint,
  type NormalizedTrace,
  type Replayability,
  type RequestHistoryResult,
  type RequestHistoryRow,
  type SafetyProperty,
  type StepModel,
  type TelemetryLog,
  type TelemetrySpan,
  buildTicketExport,
  findAffectedJourneys,
  isVerdictCategory,
  withHumanOverride,
  type Verdict,
  type VerdictCategory,
  type RuntimeRecording,
} from '@rewind/core-model';
import {
  stepThrough,
  matchEntryPoint,
  mergeAndDeduplicateLogs,
  verdict,
} from '@rewind/evidence-engine';
import { createSessionMasker } from '@rewind/masker';
import { loadRecording, viewRecording } from './recordings.js';
import {
  buildCaseFromGitRepo,
  createBuiltinCases,
  getSandboxConfigForCase,
} from './data-provider.js';
import {
  buildCodeOnlyExplanation,
  createExplainCache,
} from './explain.js';
import { buildJourneyReport, createOlderMapLoader, type LoadedRequest } from './journeys.js';
import {
  createIncidentService,
  INCIDENT_HEADER,
  type TraceEnvironment,
  type TraceSearch,
  type TraceSearchQuery,
} from './incident.js';
import {
  createIdentifierLookup,
  IDENTIFIER_HEADER,
  isLoopbackHostHeader,
  readIdentifierHeader,
} from './lookup.js';
import { buildPrReviewModel } from './pr-review.js';
import { journeyImpact } from './journey-impact.js';
import { toIncidentTriage, type Investigator } from './investigator.js';
import { buildUnmappedCase, UNMAPPED_MESSAGE } from './unmapped.js';
import {
  compareCases,
  createCardBuilder,
  createSubjectDirectory,
  rootRequestMethod,
  sensitivePatternsOf,
  type RememberedSubject,
} from './subjects.js';
import type {
  PrReviewResponse,
  SandboxCaseConfig,
  SandboxForkResponse,
  VisualStageResponse,
  WorkbenchCase,
  WorkbenchCaseSummary,
  WorkbenchServer,
  WorkbenchServerOptions,
  WorkbenchTraceHop,
} from './types.js';
import {
  buildVisualStageForCase,
  collectEvidencedItemIdsByStepNumber,
  isSafetyPropertyVerifiedEvidenced,
} from './visual-stage.js';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
]);

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4310;
/** Imported traces listed as cases for `Investigator.listCases`. */
const MAX_LISTED_IMPORTS = 100;
const MAX_CACHED_LIVE_CASES = 20;
const MAX_REMEMBERED_TRACE_IDS = 2000;
/** Imported history rows loaded to judge playback; the rest stay unknown. */
const MAX_JUDGED_ROWS = 100;
const MAX_TRACE_LOG_LINES = 1000;
/** Logs are read this far either side of a trace's spans. */
const LOG_WINDOW_SLACK_NANO = 300_000_000_000n;
const SUBJECT_ROUTE_RE = /^\/api\/subjects\/([0-9a-f]{64})\/(card|history|journeys)$/;
const TRACE_ROUTE_RE = /^\/api\/traces\/([0-9a-f]{16}|[0-9a-f]{32})\/(case|replay)$/;
const BLAST_ROUTE_RE = /^\/api\/incidents\/([A-Za-z0-9_-]{1,64})\/blast-radius$/;
const BACKEND_TRACE_ID_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i;
const MIN_TRACE_PREFIX_LENGTH = 8;
const REVEALED_QUERY_RE = /(?:^|[?&])(?:revealed|unmasked)=true(?:&|$)/i;

/**
 * Validate that a telemetry adapter base URL is a well-formed `http:` or `https:` URL.
 */
export function validateTelemetryBaseUrl(
  rawUrl: string,
  label: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label} URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid ${label} URL protocol "${parsed.protocol}": expected http: or https:`,
    );
  }
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error(
      `Invalid ${label} URL: credentials, query strings, and fragments are not permitted`,
    );
  }
  return rawUrl;
}

function parseNanoBigInt(raw: string): bigint | undefined {
  try {
    return BigInt(raw);
  } catch {
    return undefined;
  }
}

function logWindow(trace: NormalizedTrace): { startUnixNano?: string; endUnixNano?: string } {
  const starts = trace.spans.flatMap((s) => parseNanoBigInt(s.startTimeUnixNano) ?? []);
  const ends = trace.spans.flatMap((s) => parseNanoBigInt(s.endTimeUnixNano) ?? []);
  if (starts.length === 0 || ends.length === 0) return {};
  const first = starts.reduce((a, b) => (b < a ? b : a));
  const last = ends.reduce((a, b) => (b > a ? b : a));
  const start = first > LOG_WINDOW_SLACK_NANO ? first - LOG_WINDOW_SLACK_NANO : 0n;
  return {
    startUnixNano: start.toString(),
    endUnixNano: (last + LOG_WINDOW_SLACK_NANO).toString(),
  };
}

function computeSpanDurationMs(span: TelemetrySpan): number {
  const start = parseNanoBigInt(span.startTimeUnixNano);
  const end = parseNanoBigInt(span.endTimeUnixNano);
  if (start === undefined || end === undefined || end <= start) {
    return 0;
  }
  return Math.round(Number(end - start) / 10_000) / 100;
}

function deriveLiveTraceDurationAndHops(trace: NormalizedTrace): {
  readonly totalDurationMs: number;
  readonly hops: readonly WorkbenchTraceHop[];
} {
  const sortedSpans = [...trace.spans].sort((a, b) => {
    const aStart = parseNanoBigInt(a.startTimeUnixNano) ?? 0n;
    const bStart = parseNanoBigInt(b.startTimeUnixNano) ?? 0n;
    if (aStart < bStart) return -1;
    if (aStart > bStart) return 1;
    return a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0;
  });

  let minStart: bigint | undefined;
  let maxEnd: bigint | undefined;
  for (const span of sortedSpans) {
    const s = parseNanoBigInt(span.startTimeUnixNano);
    const e = parseNanoBigInt(span.endTimeUnixNano);
    if (s !== undefined && (minStart === undefined || s < minStart)) {
      minStart = s;
    }
    if (e !== undefined && (maxEnd === undefined || e > maxEnd)) {
      maxEnd = e;
    }
  }

  const totalDurationMs =
    minStart !== undefined && maxEnd !== undefined && maxEnd > minStart
      ? Math.round(Number(maxEnd - minStart) / 10_000) / 100
      : 0;

  const hops: WorkbenchTraceHop[] = sortedSpans.map((span) => ({
    id: `hop-${span.spanId}`,
    badge:
      span.statusCode === 'error'
        ? 'ERR'
        : span.parentSpanId === undefined
          ? 'ROOT'
          : 'SPAN',
    badgeTone:
      span.statusCode === 'error'
        ? 'amber'
        : span.parentSpanId === undefined
          ? 'blue'
          : 'violet',
    title: span.name,
    durationMs: computeSpanDurationMs(span),
    detail: `Span ${span.spanId} (${span.statusCode})`,
  }));

  return { totalDurationMs, hops };
}

const SENSITIVE_PII_KEYS: ReadonlySet<string> = new Set([
  'email',
  'actor.email',
  'user.email',
  'password',
  'secret',
  'token',
  'authorization',
  'apikey',
  'api_key',
  'api.key',
  'cookie',
  'set-cookie',
  'message',
  'name',
  'ssn',
]);

const STATIC_CSP =
  "default-src 'self'; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const MIME_TYPES: ReadonlyMap<string, string> = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
]);

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  headOnly: boolean,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (headOnly) {
    res.end();
    return;
  }
  res.end(body);
}

function assertMaskedFieldSafe(field: MaskedField, context: string): void {
  if (field.state === 'redacted_refused') {
    throw new Error(
      `Refused case registration: redacted_refused marker present in ${context} (${field.key})`,
    );
  }
  if (
    field.state === 'allowed' &&
    SENSITIVE_PII_KEYS.has(field.key.trim().toLowerCase())
  ) {
    throw new Error(
      `Refused case registration: unmasked sensitive PII key "${field.key}" in ${context}`,
    );
  }
}

function validateStepModelSafe(
  stepModel: StepModel,
  contextLabel: string,
): void {
  const stepResult = validateStepModel(stepModel);
  if (!stepResult.ok) {
    const details = stepResult.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join('; ');
    throw new Error(
      `Refused ${contextLabel}: invalid StepModel (${details})`,
    );
  }

  for (const step of stepModel.steps) {
    for (const ev of step.evidence) {
      for (const field of ev.matchedFields) {
        assertMaskedFieldSafe(
          field,
          `${contextLabel} step "${step.stepId}" evidence "${ev.id}"`,
        );
      }
    }
  }

  for (const timeline of stepModel.dataTimeline) {
    for (const hop of timeline.hops) {
      assertMaskedFieldSafe(
        hop.maskedValue,
        `${contextLabel} dataTimeline "${timeline.key}" hop ${String(hop.hopIndex)}`,
      );
    }
  }
}

function validateRegisteredCase(workbenchCase: WorkbenchCase): void {
  const mapResult = validateCodeMap(workbenchCase.codeMap);
  if (!mapResult.ok) {
    const details = mapResult.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join('; ');
    throw new Error(
      `Refused case "${workbenchCase.id}": invalid CodeMap (${details})`,
    );
  }

  validateStepModelSafe(workbenchCase.stepModel, `case "${workbenchCase.id}"`);

  const ledgerResult = validateHistoryLedger(workbenchCase.historyLedger);
  if (!ledgerResult.ok) {
    const details = ledgerResult.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join('; ');
    throw new Error(
      `Refused case "${workbenchCase.id}": invalid HistoryLedger (${details})`,
    );
  }

  const stageResult = validateVisualStage(workbenchCase.visualStage);
  if (!stageResult.ok) {
    const details = stageResult.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join('; ');
    throw new Error(
      `Refused case "${workbenchCase.id}": invalid VisualStage (${details})`,
    );
  }

  const evidencedIdsByStepNumber = collectEvidencedItemIdsByStepNumber(
    workbenchCase.stepModel,
  );
  const checkSafetyList = (
    properties: readonly SafetyProperty[],
    sourceLabel: string,
  ): void => {
    for (const sp of properties) {
      if (sp.status !== 'verified') {
        continue;
      }
      if (
        !isSafetyPropertyVerifiedEvidenced(
          sp,
          workbenchCase.stepModel,
          evidencedIdsByStepNumber,
        )
      ) {
        throw new Error(
          `Refused case "${workbenchCase.id}": verified SafetyProperty "${sp.id}" in ${sourceLabel} lacks valid EvidenceItem.id refs scoped to existing Evidenced relatedStepNumbers`,
        );
      }
    }
  };
  checkSafetyList(workbenchCase.visualStage.safetyProperties, 'visualStage');
  checkSafetyList(workbenchCase.prReview.safetyProperties, 'prReview');

  for (const decision of workbenchCase.prReview.decisionLog) {
    const hasRef =
      decision.provenanceRef !== null &&
      decision.provenanceRef.trim().length > 0;
    if (!hasRef && decision.origin !== 'unknown') {
      throw new Error(
        `Refused case "${workbenchCase.id}": DecisionLogEntry "${decision.id}" lacks provenanceRef so origin must be "unknown"`,
      );
    }
  }

  for (const log of workbenchCase.correlatedLogs) {
    assertMaskedFieldSafe(
      log.body,
      `case "${workbenchCase.id}" log "${log.logId}" body`,
    );
    for (const attr of log.attributes) {
      assertMaskedFieldSafe(
        attr,
        `case "${workbenchCase.id}" log "${log.logId}" attribute`,
      );
    }
  }
}

function isSandboxConfigMap(
  value:
    | ReadonlyMap<string, SandboxCaseConfig>
    | Readonly<Record<string, SandboxCaseConfig>>,
): value is ReadonlyMap<string, SandboxCaseConfig> {
  return value instanceof Map;
}

function toCaseSummary(item: WorkbenchCase): WorkbenchCaseSummary {
  return {
    id: item.id,
    title: item.title,
    appId: item.appId,
    commitSha: item.commitSha,
    branchLabel: item.branchLabel,
    source: item.source,
    traceId: item.traceId,
    statusLabel: item.statusLabel,
    totalDurationMs: item.totalDurationMs,
    subtitle: item.subtitle,
    entryPointsCount: item.codeMap.entryPoints.length,
    nodesCount: item.codeMap.nodes.length,
    stepsCount: item.stepModel.steps.length,
    certaintySummary: item.stepModel.certaintySummary,
  };
}

const ENVIRONMENT_ATTRIBUTES = ['deployment.environment', 'deployment.environment.name'];

/** What a trace records of its environment. Values stay masked. */
function traceStartAndEnvironments(trace: NormalizedTrace): {
  startEpochMs?: number;
  environments: readonly string[];
  environmentUnreadable: boolean;
} {
  const starts = trace.spans
    .map((s) => parseNanoBigInt(s.startTimeUnixNano))
    .filter((t) => t !== undefined);
  const recorded = trace.spans.flatMap((s) =>
    s.attributes.filter((a) => ENVIRONMENT_ATTRIBUTES.includes(a.key) && a.state !== 'absent'),
  );
  return {
    ...(starts.length > 0
      ? { startEpochMs: Number(starts.reduce((a, b) => (b < a ? b : a)) / 1_000_000n) }
      : {}),
    environments: [...new Set(recorded.flatMap((a) => a.fingerprint ?? []))],
    // Recorded with nothing to compare: not the same as not recorded.
    environmentUnreadable: recorded.some((a) => a.fingerprint === undefined),
  };
}

/** A query that names several cases is never resolved by picking one. */
type LocalMatch =
  | { readonly status: 'one'; readonly case: WorkbenchCase }
  | { readonly status: 'ambiguous'; readonly count: number }
  | { readonly status: 'none' };

function findMatchingLocalCase(
  cases: ReadonlyMap<string, WorkbenchCase>,
  query: string,
  allowPrefix = true,
): LocalMatch {
  const qLower = query.trim().toLowerCase();
  if (qLower.length === 0) return { status: 'none' };

  const tiers: ((item: WorkbenchCase) => boolean)[] = [
    (item) => item.traceId.toLowerCase() === qLower,
    // A fragment is only trusted when it is long.
    (item) =>
      allowPrefix &&
      qLower.length >= MIN_TRACE_PREFIX_LENGTH &&
      item.traceId.toLowerCase().startsWith(qLower),
    (item) => item.id.toLowerCase() === qLower,
    (item) =>
      item.codeMap.entryPoints.some((ep) =>
        [ep.symbol, ep.label, ep.id].some((name) => name.toLowerCase() === qLower),
      ),
  ];
  for (const matches of tiers) {
    const found = [...cases.values()].filter(matches);
    if (found.length === 1) return { status: 'one', case: found[0]! };
    if (found.length > 1) return { status: 'ambiguous', count: found.length };
  }
  return { status: 'none' };
}

function isAllowedStaticRelPath(relPath: string): boolean {
  if (relPath === 'index.html' || relPath === 'styles.css' || relPath === 'app.js') {
    return true;
  }
  if (relPath === 'runtime.html' || relPath === 'runtime.js') {
    return true;
  }
  if (
    (relPath.startsWith('lib/') || relPath.startsWith('lenses/')) &&
    relPath.endsWith('.js') &&
    !relPath.slice(relPath.indexOf('/') + 1).includes('/')
  ) {
    return true;
  }
  return false;
}

/** A case built from one trace, as opposed to a loaded code map. */
function isTraceCase(item: WorkbenchCase): boolean {
  return item.source === 'live_otel' || item.source === 'imported_capture';
}

/** What asking the telemetry backends for one trace id established. */
type LiveLookup =
  | { readonly status: 'found'; readonly case: WorkbenchCase; readonly trace?: NormalizedTrace }
  /** Every configured backend answered that it has no such trace. */
  | { readonly status: 'not_found' }
  /** A backend failed, or its trace could not be turned into a case. */
  | { readonly status: 'error' }
  /** Nothing was asked: no backend, or not a value that may go into a URL. */
  | { readonly status: 'not_queried' };

/** True when a trace id may be placed into a backend URL. */
function mayQueryBackendFor(query: string): boolean {
  // An all-digit string is more likely an account or card number than a trace
  // id, so it is never put into a backend URL.
  return BACKEND_TRACE_ID_RE.test(query) && /[a-f]/i.test(query);
}

/**
 * Create a loopback-only, strictly read-only local HTTP workbench server.
 */
export function createWorkbenchServer(
  options?: WorkbenchServerOptions,
): WorkbenchServer {
  const host = options?.host ?? DEFAULT_HOST;
  if (!isLoopbackHost(host)) {
    throw new Error(
      `Refused non-loopback host "${host}": Rewind workbench must bind strictly to loopback (127.0.0.1, localhost, or ::1)`,
    );
  }
  if (options?.tempoUrl !== undefined) {
    validateTelemetryBaseUrl(options.tempoUrl, '--tempo');
  }
  if (options?.lokiUrl !== undefined) {
    validateTelemetryBaseUrl(options.lokiUrl, '--loki');
  }
  if (options?.jaegerUrl !== undefined) {
    validateTelemetryBaseUrl(options.jaegerUrl, '--jaeger');
  }

  const configuredPort = options?.port ?? DEFAULT_PORT;
  let boundPort = configuredPort;

  const publicDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'public',
  );
  const publicDirPrefix = publicDir.endsWith(path.sep)
    ? publicDir
    : `${publicDir}${path.sep}`;

  const cases = new Map<string, WorkbenchCase>();
  const recordings: RuntimeRecording[] = [];
  const sandboxConfigs = new Map<string, SandboxCaseConfig>();
  const explainCache = createExplainCache();
  const subjects = createSubjectDirectory();
  const identifierLookup = createIdentifierLookup(options?.domainPack, subjects.remember);
  const buildCard = createCardBuilder(options?.domainPack);
  const sensitivePatterns = sensitivePatternsOf(options?.domainPack);
  // Every masker that ingests telemetry knows the pack's sensitive formats.
  const newMasker = () => createSessionMasker({ sensitivePatterns });
  const servicesOf = (appId: string) => declaredServices(options?.domainPack?.manifest, appId);
  // One masker for imports and fetched traces: history and journeys match on
  // its fingerprints.
  const importMasker = createSessionMasker({
    sensitivePatterns: sensitivePatternsOf(options?.domainPack),
    // Environments are compared with releases by fingerprint, never shown.
    caseInsensitiveKeys: ENVIRONMENT_ATTRIBUTES,
    // A subject whose id is 0 or -1 must still match its own requests.
    identifierKeys:
      options?.domainPack?.manifest.history === undefined
        ? []
        : [options.domainPack.manifest.history.attribute],
  });
  const imported = new Map<string, NormalizedTrace>();
  const replayability = new Map<
    string,
    {
      verdict: Replayability;
      errored: boolean;
      startEpochMs?: number;
      environments: readonly string[];
      environmentUnreadable: boolean;
      unmapped: boolean;
      entry?: EntryPoint;
      method?: string;
    }
  >();
  /** Listed trace id to the subjects whose history listed it. Memory only. */
  const historyTraceIds = new Map<string, Set<string>>();

  function knownEntryNames(): ReadonlySet<string> {
    return new Set(
      [...cases.values()].flatMap((c) =>
        c.codeMap.entryPoints.flatMap((ep) => [ep.symbol, ep.label]),
      ),
    );
  }
  let initializedExternalSources = false;

  if (options?.sandboxConfigs !== undefined) {
    if (isSandboxConfigMap(options.sandboxConfigs)) {
      for (const [id, cfg] of options.sandboxConfigs.entries()) {
        sandboxConfigs.set(id, cfg);
      }
    } else {
      for (const [id, cfg] of Object.entries(options.sandboxConfigs)) {
        sandboxConfigs.set(id, cfg);
      }
    }
  }

  /** Computed while the trace is at hand; the case itself keeps no spans. */
  const verdicts = new WeakMap<WorkbenchCase, Verdict>();

  function reviewCase(found: WorkbenchCase, override?: VerdictCategory) {
    const computed = verdicts.get(found) ?? verdict({ traceId: found.traceId });
    const review = withHumanOverride(computed, override);
    const entry = found.codeMap.entryPoints.find((ep) => ep.id === computed.entryPointId);
    const journeys =
      entry === undefined
        ? []
        : findAffectedJourneys(options?.domainPack?.manifest.journeys ?? [], [
            { traceId: found.traceId, appId: found.appId, entry },
          ]);
    return {
      review,
      export: buildTicketExport(review, {
        incidentIds: incidents.incidentsFor(found.traceId),
        journeys: journeys.map((j) => ({
          journeyId: j.journeyId,
          stepIds: j.steps.map((s) => s.stepId),
        })),
      }),
    };
  }

  function registerCase(workbenchCase: WorkbenchCase): void {
    validateRegisteredCase(workbenchCase);
    if (isTraceCase(workbenchCase)) {
      if (cases.has(workbenchCase.id)) {
        cases.delete(workbenchCase.id);
      }
      const liveIds: string[] = [];
      for (const [id, item] of cases.entries()) {
        if (isTraceCase(item)) {
          liveIds.push(id);
        }
      }
      while (liveIds.length >= MAX_CACHED_LIVE_CASES) {
        const oldestId = liveIds.shift();
        if (oldestId === undefined) {
          break;
        }
        cases.delete(oldestId);
        sandboxConfigs.delete(oldestId);
      }
    }
    cases.set(workbenchCase.id, workbenchCase);
    if (!sandboxConfigs.has(workbenchCase.id)) {
      const dataCfg = getSandboxConfigForCase(workbenchCase);
      if (dataCfg !== undefined) {
        sandboxConfigs.set(workbenchCase.id, dataCfg);
      }
    }
  }

  if (options?.initialCases !== undefined) {
    for (const item of options.initialCases) {
      registerCase(item);
    }
  }

  async function tryLiveTraceLookup(query: string): Promise<LiveLookup> {
    if (
      (options?.tempoUrl === undefined && options?.jaegerUrl === undefined) ||
      !mayQueryBackendFor(query)
    ) {
      return { status: 'not_queried' };
    }

    const masker = importMasker;
    const fetchers: (() => Promise<NormalizedTrace>)[] = [];
    if (options.tempoUrl !== undefined) {
      const baseUrl = options.tempoUrl;
      fetchers.push(() => createTempoAdapter({ baseUrl, masker }).fetchTrace(query));
    }
    if (options.jaegerUrl !== undefined) {
      const baseUrl = options.jaegerUrl;
      fetchers.push(() => createJaegerAdapter({ baseUrl, masker }).fetchTrace(query));
    }

    let trace: NormalizedTrace | undefined;
    let failed = false;
    for (const fetchTrace of fetchers) {
      try {
        const answer = await fetchTrace();
        if (answer.spans.length > 0) {
          trace = answer;
          break;
        }
        // Success without spans is not a clear "no such trace".
        failed = true;
      } catch (err: unknown) {
        if ((err as { status?: unknown }).status !== 404) failed = true;
      }
    }

    if (trace === undefined) {
      return { status: failed ? 'error' : 'not_found' };
    }

    return buildTraceCase(trace, query, masker);
  }

  /**
   * Check a case built from a trace and remember what playback may rely on.
   * Playback is judged over the spans and every log gathered for the trace; if
   * those logs could not all be read, a read-only verdict is not known.
   */
  function registered(
    trace: NormalizedTrace,
    logs: readonly TelemetryLog[],
    logsIncomplete: boolean,
    built: WorkbenchCase,
  ): LiveLookup {
    validateRegisteredCase(built);
    verdicts.set(
      built,
      verdict({
        traceId: trace.traceId,
        trace,
        ...(built.unmapped === true
          ? {}
          : { map: built.codeMap, services: servicesOf(built.codeMap.manifest.appId) }),
        logs,
        logsIncomplete,
      }),
    );
    const method = rootRequestMethod(trace);
    const read = classifyReplayability({ ...trace, logs: [...trace.logs, ...logs] });
    const playback = logsIncomplete && read === 'read_only' ? 'cant_tell' : read;
    const entry = built.unmapped === true ? undefined : matchEntryPoint(trace, built.codeMap, servicesOf(built.codeMap.manifest.appId));
    replayability.set(trace.traceId, {
      // A write once recorded stays recorded, whatever a later read misses.
      verdict:
        replayability.get(trace.traceId)?.verdict === 'not_replayable' ? 'not_replayable' : playback,
      unmapped: built.unmapped === true,
      ...(entry !== undefined ? { entry } : {}),
      errored: trace.spans.some((span) => span.statusCode === 'error'),
      ...traceStartAndEnvironments(trace),
      ...(method !== undefined ? { method } : {}),
    });
    return { status: 'found', case: built, trace };
  }

  async function buildTraceCase(
    trace: NormalizedTrace,
    query: string,
    masker: ReturnType<typeof createSessionMasker>,
    source: 'live_otel' | 'imported_capture' = 'live_otel',
  ): Promise<LiveLookup> {
    try {
      let lokiLogs: readonly TelemetryLog[] = [];
      let logsUnavailable = false;
      let logsTruncated = false;
      // An imported capture holds only what was exported, so Loki is asked too.
      if (options?.lokiUrl !== undefined) {
        const loki = createLokiAdapter({
          baseUrl: options.lokiUrl,
          masker,
        });
        lokiLogs = await loki
          .queryLogsByTraceId(source === 'live_otel' ? query : trace.traceId, {
            ...logWindow(trace),
            limit: MAX_TRACE_LOG_LINES,
            onIncomplete: () => {
              logsTruncated = true;
            },
          })
          .catch(() => {
            logsUnavailable = true;
            return [];
          });
      }
      const logsIncomplete = logsUnavailable || logsTruncated;
      // No line at all does not show the query can find this trace's logs, so
      // playback never reads that as "the logs record no write".
      const logsUnproven =
        logsIncomplete || (options?.lokiUrl !== undefined && lokiLogs.length === 0);

      const isLive = source === 'live_otel';
      const id = `${isLive ? 'live' : 'imported'}-${trace.traceId.slice(0, 12)}`;
      const statusLabel = [
        isLive ? 'Live OTel' : 'Imported capture',
        ...(trace.spans.some((s) => s.statusCode === 'error') ? ['Error'] : []),
        'Masked',
        ...(logsUnavailable ? ['Logs unavailable'] : []),
        ...(logsTruncated ? ['Logs incomplete'] : []),
      ].join(' · ');
      // Span events and captured records stay when Loki returns lines too.
      const correlatedLogs = mergeAndDeduplicateLogs(trace.logs, lokiLogs);
      const { totalDurationMs, hops } = deriveLiveTraceDurationAndHops(trace);

      // Another commit's code says nothing about this trace, so a code map is
      // used only when exactly one loaded one has the trace's own commit.
      const sameCommit = [...cases.values()].filter(
        (c) =>
          !isTraceCase(c) &&
          trace.commitSha !== undefined &&
          c.commitSha === trace.commitSha,
      );
      const maps = new Set(sameCommit.map((c) => c.codeMap.manifest.contentHash));
      const templateCase = maps.size === 1 ? sameCommit[0] : undefined;
      if (templateCase === undefined) {
        const unmapped = buildUnmappedCase({
          trace,
          logs: correlatedLogs,
          id,
          title: `${isLive ? 'Live' : 'Imported'} Trace ${trace.traceId.slice(0, 8)} — unknown code`,
          source,
          statusLabel,
          totalDurationMs,
          hops,
          loadedCommits: [...cases.values()].filter((c) => !isTraceCase(c)).map((c) => c.commitSha),
        });
        return registered(trace, lokiLogs, logsUnproven, unmapped);
      }

      const stepModel = stepThrough({
        trace,
        logs: lokiLogs,
        map: templateCase.codeMap,
        manifest: templateCase.codeMap.manifest,
        services: servicesOf(templateCase.codeMap.manifest.appId),
        logsIncomplete,
      });

      const entry = matchEntryPoint(
        trace,
        templateCase.codeMap,
        servicesOf(templateCase.codeMap.manifest.appId),
      );
      // A ledger describes one entry point; another one's history is not borrowed,
      // and neither is a fallback's.
      const historyLedger =
        entry !== undefined && templateCase.historyLedger.entryPointId === entry.id
          ? templateCase.historyLedger
          : {
              ...templateCase.historyLedger,
              entryPointId: stepModel.entryPointId,
              baseCommitSha: null,
              entries: [],
              tierCounts: { changedPath: 0, editedLogic: 0, outsidePath: 0 },
            };

      const visualStage = buildVisualStageForCase({
        codeMap: templateCase.codeMap,
        stepModel,
      });
      const prReview = buildPrReviewModel({
        headCommitSha: templateCase.commitSha,
        codeMap: templateCase.codeMap,
        stepModel,
        historyLedger,
      });

      // Built field by field: what the loaded case says about its own trace
      // (operation, subtitle, branch) is never carried over to this one.
      const { appId } = templateCase.codeMap.manifest;
      const operationText = entry?.label ?? "Can't tell which entry point this trace ran";
      const liveCase: WorkbenchCase = {
        id,
        title: `${appId} — ${isLive ? 'Live' : 'Imported'} Trace ${trace.traceId.slice(0, 8)}`,
        appId,
        commitSha: templateCase.commitSha,
        branchLabel: 'unknown',
        source,
        traceId: trace.traceId,
        statusLabel,
        totalDurationMs,
        subtitle: `Recorded trace of ${appId} at ${templateCase.commitSha.slice(0, 7)}`,
        operationKind: entry?.kind ?? 'Unknown',
        ...(entry === undefined ? { entryUnproven: true } : {}),
        operationText,
        operationFields: [],
        hops,
        codeMap: templateCase.codeMap,
        stepModel,
        historyLedger,
        correlatedLogs,
        visualStage,
        stepFrameBindings: {},
        prReview,
      };
      return registered(trace, lokiLogs, logsUnproven, liveCase);
    } catch {
      return { status: 'error' };
    }
  }

  /** An imported capture answers first; only then are backends asked. */
  async function lookupTrace(query: string): Promise<LiveLookup> {
    const capture = imported.get(query.toLowerCase());
    const answer =
      capture !== undefined
        ? await buildTraceCase(capture, query, importMasker, 'imported_capture')
        : await tryLiveTraceLookup(query);
    if (answer.status === 'found') registerCase(answer.case);
    return answer;
  }

  /** Load the case for a trace that a history answer listed. */
  async function openHistoryTrace(traceId: string): Promise<LiveLookup | { status: 'ambiguous' }> {
    const local = findMatchingLocalCase(cases, traceId, false);
    if (local.status === 'ambiguous') return { status: 'ambiguous' };
    return local.status === 'one' ? { status: 'found', case: local.case } : lookupTrace(traceId);
  }

  /** Make a listed trace openable. Without a subject, it is compared with none. */
  function rememberTraceId(traceId: string, subject?: string): void {
    const owners = historyTraceIds.get(traceId) ?? new Set<string>();
    if (subject !== undefined) owners.add(subject);
    historyTraceIds.set(traceId, owners);
    if (historyTraceIds.size > MAX_REMEMBERED_TRACE_IDS) {
      historyTraceIds.delete(historyTraceIds.keys().next().value!);
    }
  }

  /**
   * History with each row judged as the replay route would judge it. A backend
   * summary is never `read_only`; an imported one is loaded, logs and code map
   * included, before it may be.
   */
  async function judgedHistory(remembered: RememberedSubject): Promise<RequestHistoryResult> {
    const history = await subjectHistory(remembered);
    const rows: RequestHistoryRow[] = [];
    let loads = 0;
    for (const row of history.rows) {
      if (row.replay === 'read_only' && !replayability.has(row.traceId) && loads < MAX_JUDGED_ROWS) {
        loads += 1;
        await loadRequest(row.traceId);
      }
      const replay = replayability.has(row.traceId)
        ? listedReplayability(row.traceId)
        : row.replay === 'read_only'
          ? 'cant_tell'
          : row.replay;
      rows.push({ ...row, replay });
    }
    return { ...history, rows };
  }

  async function subjectHistory(
    remembered: RememberedSubject,
  ): Promise<RequestHistoryResult> {
    const pack = options?.domainPack;
    const declared = pack?.manifest.history;
    if (pack === undefined || declared === undefined) {
      return {
        status: 'unsupported',
        rows: [],
        warnings: ['The domain pack does not declare how its subjects appear in telemetry.'],
      };
    }
    const query = {
      attribute: declared.attribute,
      value: remembered.nativeId,
      ...(declared.service !== undefined ? { service: declared.service } : {}),
    };
    const searchMasker = newMasker();
    const backends = [
      ...(options?.tempoUrl !== undefined
        ? [createTempoAdapter({ baseUrl: options.tempoUrl, masker: searchMasker })]
        : []),
      ...(options?.jaegerUrl !== undefined
        ? [createJaegerAdapter({ baseUrl: options.jaegerUrl, masker: searchMasker })]
        : []),
    ];
    const sources = [
      createImportedHistoryAdapter({
        sensitivePatterns,
        traces: [...imported.values()],
        masker: importMasker,
        knownEntryNames,
      }),
      createApmHistoryAdapter({
        sensitivePatterns,
        backends,
        knownEntryNames,
        mayPutInUrl: (value) => searchableSubjectValue(pack.manifest, value) === value,
      }),
    ];
    const result = combineHistory(
      await Promise.all(sources.map((source) => source.listRequests(query))),
    );
    for (const row of result.rows) rememberTraceId(row.traceId, remembered.nativeId);
    return result;
  }

  const olderMaps = createOlderMapLoader(options?.repoConfigs ?? [], () => [...cases.values()]);

  /** A trace and its own commit's map, without adding to the case list. */
  async function loadRequest(traceId: string): Promise<LoadedRequest | undefined> {
    const capture = imported.get(traceId.toLowerCase());
    const answer =
      capture !== undefined
        ? await buildTraceCase(capture, traceId, importMasker, 'imported_capture')
        : await tryLiveTraceLookup(traceId);
    if (answer.status !== 'found' || answer.trace === undefined) return undefined;
    return {
      trace: answer.trace,
      ...(answer.case.unmapped === true
        ? {}
        : { map: answer.case.codeMap, services: servicesOf(answer.case.codeMap.manifest.appId) }),
    };
  }

  async function subjectJourneys(remembered: RememberedSubject) {
    return buildJourneyReport({
      journeys: options?.domainPack?.manifest.journeys ?? [],
      history: await subjectHistory(remembered),
      load: loadRequest,
      replayOf: listedReplayability,
      headMaps: [...cases.values()].filter((c) => !isTraceCase(c)).map((c) => c.codeMap),
      olderMaps,
    });
  }

  /** What a list may say about playing a loaded trace back. */
  function listedReplayability(traceId: string): Replayability {
    const known = replayability.get(traceId);
    if (known?.verdict === 'not_replayable') return 'not_replayable';
    return replayRefusal(traceId) === undefined && known?.unmapped === false
      ? 'read_only'
      : 'cant_tell';
  }

  /** Why playback is refused, or `undefined` when it is allowed. */
  function replayRefusal(traceId: string): string | undefined {
    const known = replayability.get(traceId);
    if (known?.verdict === 'not_replayable') {
      return 'Not replayable: the trace records a step that writes.';
    }
    if (known?.verdict !== 'read_only' || known.method === undefined) {
      return "Can't tell whether this request only reads, so it is not replayable.";
    }
    try {
      assertReadOnlyReplayRequest({
        method: known.method,
        url: 'http://127.0.0.1/',
        readOnly: true,
      });
      return undefined;
    } catch (err: unknown) {
      if (err instanceof ReplayRefusalError) return `Not replayable: ${err.message}`;
      throw err;
    }
  }

  /** Traces of one service in a time window, from imports and backends. */
  async function findServiceTraces(query: TraceSearchQuery): Promise<TraceSearch> {
    const ids = new Set<string>();
    const warnings: string[] = [];
    let truncated = false;
    for (const trace of imported.values()) {
      const inService = trace.spans.some((s) =>
        s.attributes.some(
          (a) => a.key === 'service.name' && a.state === 'allowed' && a.display === query.service,
        ),
      );
      const inWindow = trace.spans.some((s) => {
        const ms = Number((parseNanoBigInt(s.startTimeUnixNano) ?? 0n) / 1_000_000n);
        return ms >= query.startEpochMs && ms <= query.endEpochMs;
      });
      if (inService && inWindow) ids.add(trace.traceId);
    }
    if (imported.size > 0) {
      warnings.push('An imported capture covers only what was exported into it.');
    }
    const searchMasker = newMasker();
    const backends = [
      ...(options?.tempoUrl !== undefined
        ? [createTempoAdapter({ baseUrl: options.tempoUrl, masker: searchMasker })]
        : []),
      ...(options?.jaegerUrl !== undefined
        ? [createJaegerAdapter({ baseUrl: options.jaegerUrl, masker: searchMasker })]
        : []),
    ];
    let answered = imported.size > 0;
    let failed = false;
    if (options?.tempoUrl !== undefined) {
      truncated = true;
      warnings.push('Tempo search may return only part of the matching traces.');
    }
    for (const backend of backends) {
      try {
        const answer = await backend.search({
          ...query,
          attribute: 'service.name',
          value: query.service,
        });
        if (answer.status !== 'ok') {
          truncated = true;
          warnings.push(answer.reason);
          continue;
        }
        answered = true;
        if (answer.traces.length >= query.limit) truncated = true;
        for (const trace of answer.traces) ids.add(trace.traceId);
      } catch {
        failed = true;
        truncated = true;
        warnings.push('A telemetry backend did not answer; traces may be missing.');
      }
    }
    if (failed && ids.size === 0) {
      return { status: 'error', reason: 'A telemetry backend did not answer.' };
    }
    if (!answered) {
      return { status: 'unsupported', reason: 'No telemetry backend or capture can be searched.' };
    }
    const traceIds = [...ids];
    for (const id of traceIds) rememberTraceId(id);
    return { status: 'ok', traceIds, truncated, warnings };
  }

  function compareEnvironment(
    known: { environments: readonly string[]; environmentUnreadable: boolean },
    declared: string,
  ): TraceEnvironment {
    const wanted = ENVIRONMENT_ATTRIBUTES.map((key) => importMasker.fingerprintValue(key, declared));
    if (known.environments.some((f) => wanted.includes(f))) return 'same';
    if (known.environmentUnreadable) return 'unreadable';
    return known.environments.length > 0 ? 'other' : 'not_recorded';
  }

  const incidents = createIncidentService({
    ...(options?.incidentAdapter !== undefined ? { adapter: options.incidentAdapter } : {}),
    ...(options?.deploysAdapter !== undefined ? { deploys: options.deploysAdapter } : {}),
    ...(options?.domainPack !== undefined ? { pack: options.domainPack } : {}),
    sensitivePatterns,
    findTraces: findServiceTraces,
    openTrace: async (traceId, environment) => {
      const answer = await openHistoryTrace(traceId);
      if (answer.status !== 'found') return undefined;
      const known = replayability.get(answer.case.traceId);
      if (known === undefined) return { case: answer.case };
      return {
        case: answer.case,
        failed: known.errored,
        environment: compareEnvironment(known, environment),
        ...(known.startEpochMs !== undefined ? { startEpochMs: known.startEpochMs } : {}),
        ...(known.entry !== undefined ? { entry: known.entry } : {}),
      };
    },
  });

  /** Card, history, per-trace and comparison routes. Returns false if unmatched. */
  async function handleInvestigateRoute(
    url: URL,
    res: http.ServerResponse,
    headOnly: boolean,
  ): Promise<boolean> {
    const subjectRoute = SUBJECT_ROUTE_RE.exec(url.pathname);
    if (subjectRoute !== null) {
      const remembered = subjects.find(subjectRoute[1]!);
      if (remembered === undefined) {
        sendJson(res, 404, { error: 'Unknown subject. Look it up again.' }, headOnly);
      } else if (subjectRoute[2] === 'card') {
        sendJson(res, 200, { card: await buildCard(remembered) }, headOnly);
      } else if (subjectRoute[2] === 'journeys') {
        sendJson(res, 200, { journeys: await subjectJourneys(remembered) }, headOnly);
      } else {
        sendJson(res, 200, { history: await judgedHistory(remembered) }, headOnly);
      }
      return true;
    }

    const traceRoute = TRACE_ROUTE_RE.exec(url.pathname);
    const comparing = url.pathname === '/api/compare';
    if (traceRoute === null && !comparing) return false;
    const ids = comparing
      ? [url.searchParams.get('left') ?? '', url.searchParams.get('right') ?? '']
      : [traceRoute![1]!];
    // Only ids a history answer listed: nothing typed by hand reaches a backend.
    if (!ids.every((id) => historyTraceIds.has(id))) {
      sendJson(res, 404, { error: 'Unknown request. Load the history again.' }, headOnly);
      return true;
    }
    if (comparing) {
      const [left, right] = ids.map((id) => historyTraceIds.get(id)!);
      if (![...left!].some((subject) => right!.has(subject))) {
        const error =
          left!.size === 0 || right!.size === 0
            ? "Can't tell whose requests these are: no subject's history listed them, so they are not compared."
            : 'These requests belong to different subjects, so they are not compared.';
        sendJson(res, 409, { error }, headOnly);
        return true;
      }
    }
    const found: WorkbenchCase[] = [];
    for (const id of ids) {
      const answer = await openHistoryTrace(id);
      if (answer.status !== 'found') {
        const [status, error] =
          answer.status === 'not_found'
            ? [404, 'The backend no longer has this trace.']
            : answer.status === 'ambiguous'
              ? [409, "Can't tell: several cases hold this trace."]
              : [502, "Can't tell: this trace could not be loaded or mapped."];
        sendJson(res, status as number, { error }, headOnly);
        return true;
      }
      found.push(answer.case);
    }
    if (comparing) {
      sendJson(res, 200, { comparison: compareCases(found[0]!, found[1]!) }, headOnly);
      return true;
    }
    if (traceRoute![2] === 'replay') {
      const refusal =
        replayRefusal(ids[0]!) ??
        (found[0]!.unmapped === true
          ? `${UNMAPPED_MESSAGE}, so there are no steps to play back.`
          : undefined);
      if (refusal !== undefined) {
        sendJson(res, 403, { error: refusal }, headOnly);
        return true;
      }
    }
    sendJson(res, 200, { case: found[0] }, headOnly);
    return true;
  }

  async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(
        res,
        405,
        { error: 'Read-only workbench: mutations are rejected server-side' },
        false,
      );
      return;
    }

    const headOnly = method === 'HEAD';
    // Every route, static files included: blocks DNS-rebinding reads.
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden host' }, headOnly);
      return;
    }

    const rawUrl = req.url ?? '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, `http://${host === '::1' ? '[::1]' : host}`);
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL' }, headOnly);
      return;
    }

    let hasRevealedQueryParam = REVEALED_QUERY_RE.test(parsedUrl.search);
    if (!hasRevealedQueryParam) {
      for (const [rawKey, rawVal] of parsedUrl.searchParams.entries()) {
        const keyLower = rawKey.trim().toLowerCase();
        if (keyLower === 'revealed' || keyLower === 'unmasked') {
          const valLower = rawVal.trim().toLowerCase();
          if (valLower !== 'false' && valLower !== '0') {
            hasRevealedQueryParam = true;
            break;
          }
        }
      }
    }

    if (hasRevealedQueryParam) {
      sendJson(
        res,
        403,
        {
          error:
            'Refused: unmasked or revealed payloads are prohibited in Step-Through',
        },
        headOnly,
      );
      return;
    }

    const pathname = parsedUrl.pathname;

    if (pathname === '/api/health') {
      sendJson(
        res,
        200,
        {
          ok: true,
          readOnly: true,
          host,
          casesCount: cases.size,
        },
        headOnly,
      );
      return;
    }

    if (pathname === '/api/workbench') {
      const summaries = [...cases.values()].map(toCaseSummary);
      sendJson(res, 200, { cases: summaries }, headOnly);
      return;
    }

    if (pathname.startsWith('/api/cases/')) {
      const rest = pathname.slice('/api/cases/'.length);
      const segments = rest.split('/');
      const encodedId = segments[0] ?? '';
      if (encodedId.length === 0 || segments.length > 2) {
        sendJson(res, 404, { error: 'Case not found' }, headOnly);
        return;
      }
      let caseId: string;
      try {
        caseId = decodeURIComponent(encodedId);
      } catch {
        sendJson(res, 400, { error: 'Invalid case identifier' }, headOnly);
        return;
      }
      const found = cases.get(caseId);
      if (found === undefined) {
        sendJson(res, 404, { error: 'Case not found' }, headOnly);
        return;
      }

      if (segments.length === 1) {
        sendJson(res, 200, { case: found }, headOnly);
        return;
      }

      const subRoute = segments[1];
      if (subRoute === 'verdict') {
        const keys = [...parsedUrl.searchParams.keys()];
        const override = parsedUrl.searchParams.get('override') ?? undefined;
        // A category and nothing else: free text could name a person.
        if (
          keys.some((key) => key !== 'override') ||
          keys.length > 1 ||
          (override !== undefined && !isVerdictCategory(override))
        ) {
          sendJson(res, 400, { error: 'Only an override category is accepted' }, headOnly);
          return;
        }
        sendJson(res, 200, reviewCase(found, override), headOnly);
        return;
      }
      if (subRoute === 'journey-impact') {
        const impact = journeyImpact(found, options?.domainPack?.manifest.journeys ?? []);
        sendJson(res, 200, { impact }, headOnly);
        return;
      }
      if (subRoute === 'stage') {
        const payload: VisualStageResponse = {
          visualStage: found.visualStage,
          stepFrameBindings: found.stepFrameBindings,
        };
        sendJson(res, 200, payload, headOnly);
        return;
      }

      if (subRoute === 'pr') {
        const payload: PrReviewResponse = {
          prReview: found.prReview,
        };
        sendJson(res, 200, payload, headOnly);
        return;
      }

      if (subRoute === 'sandbox-fork') {
        const cfg =
          sandboxConfigs.get(found.id) ?? getSandboxConfigForCase(found);
        if (cfg === undefined) {
          sendJson(
            res,
            404,
            { error: 'No sandbox flag configuration for this case' },
            headOnly,
          );
          return;
        }

        const flagParams = parsedUrl.searchParams.getAll('flag');
        const valueParams = parsedUrl.searchParams.getAll('value');
        if (flagParams.length !== valueParams.length) {
          sendJson(
            res,
            400,
            { error: 'Mismatched flag and value query parameters' },
            headOnly,
          );
          return;
        }

        const knownFlagKeys = new Set<string>(Object.keys(cfg.flagArmTelemetry));
        for (const edge of found.codeMap.boundaryEdges) {
          if (
            edge.kind === 'feature_flag' &&
            edge.staticKey !== null &&
            edge.staticKey.length > 0
          ) {
            knownFlagKeys.add(edge.staticKey);
          }
        }

        const flagOverrides: Record<string, boolean | string> = {};
        for (let i = 0; i < flagParams.length; i += 1) {
          const flagKey = (flagParams[i] ?? '').trim();
          const rawVal = (valueParams[i] ?? '').trim();
          if (flagKey.length === 0 || rawVal.length === 0) {
            sendJson(
              res,
              400,
              { error: 'Query parameters flag and value must be non-empty' },
              headOnly,
            );
            return;
          }
          if (!knownFlagKeys.has(flagKey)) {
            sendJson(
              res,
              400,
              {
                error: `Unknown feature flag "${flagKey}" for case "${found.id}"`,
              },
              headOnly,
            );
            return;
          }
          flagOverrides[flagKey] =
            rawVal === 'true' ? true : rawVal === 'false' ? false : rawVal;
        }

        try {
          const forkResult = runSandboxFlagFork({
            codeMap: found.codeMap,
            entryPointId: found.stepModel.entryPointId,
            baseTrace: cfg.baseTrace,
            flagOverrides,
            flagArmTelemetry: cfg.flagArmTelemetry,
          });

          validateStepModelSafe(
            forkResult.stepModel,
            `sandbox-fork "${found.id}"`,
          );
          for (const log of forkResult.trace.logs) {
            assertMaskedFieldSafe(
              log.body,
              `sandbox-fork "${found.id}" log "${log.logId}" body`,
            );
            for (const attr of log.attributes) {
              assertMaskedFieldSafe(
                attr,
                `sandbox-fork "${found.id}" log "${log.logId}" attribute`,
              );
            }
          }

          const payload: SandboxForkResponse = {
            mode: forkResult.mode,
            stepModel: forkResult.stepModel,
            flagStates: forkResult.flagStates,
            flippedFromBase: forkResult.flippedFromBase,
          };
          sendJson(res, 200, payload, headOnly);
        } catch (err: unknown) {
          if (err instanceof ReplayRefusalError) {
            sendJson(res, 403, { error: err.message }, headOnly);
            return;
          }
          throw err;
        }
        return;
      }

      sendJson(res, 404, { error: 'Case endpoint not found' }, headOnly);
      return;
    }

    if (await handleInvestigateRoute(parsedUrl, res, headOnly)) return;

    if (pathname === '/api/recordings') {
      // Head maps only: a case built from a trace reuses one of them.
      const maps = [...cases.values()].filter((c) => !isTraceCase(c)).map((c) => c.codeMap);
      sendJson(res, 200, { recordings: recordings.map((r) => viewRecording(r, maps)) }, headOnly);
      return;
    }

    if (pathname === '/api/incident') {
      // The URL is pasted text, so it travels in a header like an identifier.
      const raw = readIdentifierHeader(req.headers[INCIDENT_HEADER]);
      if (parsedUrl.search !== '' || raw === undefined) {
        sendJson(res, 400, { error: `Send the incident URL in the ${INCIDENT_HEADER} header` }, headOnly);
        return;
      }
      sendJson(res, 200, { incident: await incidents.open(raw) }, headOnly);
      return;
    }

    const blastRoute = BLAST_ROUTE_RE.exec(pathname);
    if (blastRoute !== null) {
      const answer = await incidents.blastRadius(blastRoute[1]!);
      if (answer === undefined) {
        sendJson(res, 404, { error: 'Unknown incident. Open its URL again.' }, headOnly);
      } else {
        sendJson(res, 200, { blastRadius: answer }, headOnly);
      }
      return;
    }

    if (pathname === '/api/trace/lookup') {
      const idQuery = parsedUrl.searchParams.get('id')?.trim() ?? '';
      if (idQuery.length === 0) {
        sendJson(
          res,
          400,
          { error: 'Missing required query parameter: id' },
          headOnly,
        );
        return;
      }

      const localMatch = findMatchingLocalCase(cases, idQuery);
      if (localMatch.status === 'one') {
        sendJson(res, 200, { case: localMatch.case, matchedBy: 'local_index' }, headOnly);
        return;
      }
      if (localMatch.status === 'ambiguous') {
        sendJson(
          res,
          409,
          { error: `Can't tell: ${String(localMatch.count)} cases match` },
          headOnly,
        );
        return;
      }

      const live = await lookupTrace(idQuery);
      if (live.status === 'found') {
        sendJson(res, 200, { case: live.case, matchedBy: live.case.source }, headOnly);
        return;
      }
      if (live.status === 'error') {
        sendJson(
          res,
          502,
          { error: "Can't tell: the telemetry backend did not answer" },
          headOnly,
        );
        return;
      }

      sendJson(res, 404, { error: 'Trace not found' }, headOnly);
      return;
    }

    if (pathname === '/api/lookup') {
      // The identifier may be personal data, so it travels in a header and
      // never in the URL.
      if ([...parsedUrl.searchParams.keys()].some((key) => key !== 'kind')) {
        sendJson(
          res,
          400,
          { error: `Send the identifier in the ${IDENTIFIER_HEADER} header, not the URL` },
          headOnly,
        );
        return;
      }
      const identifier = readIdentifierHeader(req.headers[IDENTIFIER_HEADER]);
      if (identifier === undefined) {
        sendJson(res, 400, { error: 'Missing or malformed identifier header' }, headOnly);
        return;
      }
      const chosenKind = parsedUrl.searchParams.get('kind') ?? undefined;
      const result = await identifierLookup(identifier, chosenKind);
      if (result === undefined) {
        sendJson(res, 400, { error: 'Kind is not a candidate for this identifier' }, headOnly);
        return;
      }

      // Trace/case matching only when the pack does not claim the identifier:
      // never send a sensitive value to a telemetry backend, and never let a
      // short number silently prefix-match a trace id.
      const { candidates } = result.detection;
      const mayBeCase =
        chosenKind === undefined &&
        !candidates.some((c) => c.sensitive || c.confidence === 'exact');
      if (mayBeCase) {
        const local = findMatchingLocalCase(cases, identifier, candidates.length === 0);
        if (local.status === 'one') {
          sendJson(res, 200, { ...result, case: local.case, matchedBy: 'local_index' }, headOnly);
          return;
        }
        if (local.status === 'ambiguous') {
          sendJson(res, 200, { ...result, caseMatch: local }, headOnly);
          return;
        }
        const live = await lookupTrace(identifier);
        if (live.status === 'found') {
          sendJson(res, 200, { ...result, case: live.case, matchedBy: live.case.source }, headOnly);
          return;
        }
        if (live.status === 'error') {
          // A failed backend is not an empty one.
          sendJson(res, 200, { ...result, telemetry: { status: 'error' } }, headOnly);
          return;
        }
      }
      sendJson(res, 200, result, headOnly);
      return;
    }

    if (pathname === '/api/explain') {
      const caseId = parsedUrl.searchParams.get('caseId')?.trim() ?? '';
      const stepId = parsedUrl.searchParams.get('stepId')?.trim() ?? '';
      const requestedNodeId = parsedUrl.searchParams.get('nodeId')?.trim() ?? '';
      if (caseId.length === 0 || (stepId.length === 0 && requestedNodeId.length === 0)) {
        sendJson(
          res,
          400,
          { error: 'Missing required query parameters: caseId and stepId' },
          headOnly,
        );
        return;
      }

      const foundCase = cases.get(caseId);
      if (foundCase === undefined) {
        sendJson(res, 404, { error: 'Case not found' }, headOnly);
        return;
      }

      let targetNodeId: string | undefined;
      let targetStepId: string;

      if (requestedNodeId.length > 0) {
        const foundNode = foundCase.codeMap.nodes.find(
          (node) => node.id === requestedNodeId,
        );
        if (foundNode === undefined) {
          sendJson(res, 404, { error: 'CodeNode not found in CodeMap' }, headOnly);
          return;
        }
        targetNodeId = foundNode.id;
        targetStepId = stepId.length > 0 ? stepId : foundNode.id;
      } else {
        const foundStep = foundCase.stepModel.steps.find(
          (step) => step.stepId === stepId,
        );
        if (foundStep === undefined) {
          sendJson(res, 404, { error: 'Step not found in StepModel' }, headOnly);
          return;
        }
        targetNodeId = foundStep.nodeId;
        targetStepId = foundStep.stepId;
      }

      try {
        const result = buildCodeOnlyExplanation(
          foundCase.codeMap,
          foundCase.historyLedger,
          targetNodeId,
          targetStepId,
          explainCache,
        );
        sendJson(res, 200, result, headOnly);
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : 'Unable to explain step';
        sendJson(res, 404, { error: message }, headOnly);
      }
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'API endpoint not found' }, headOnly);
      return;
    }

    // Static asset serving from publicDir with strict path containment.
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { error: 'Invalid URL encoding' }, headOnly);
      return;
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      sendJson(res, 403, { error: 'Forbidden path' }, headOnly);
      return;
    }

    const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    if (relPath.includes('..') || !isAllowedStaticRelPath(relPath)) {
      sendJson(res, 404, { error: 'Not found' }, headOnly);
      return;
    }

    const resolvedFile = path.resolve(publicDir, relPath);
    if (!resolvedFile.startsWith(publicDirPrefix)) {
      sendJson(res, 403, { error: 'Forbidden path outside public directory' }, headOnly);
      return;
    }

    let fileBytes: Buffer;
    try {
      const realPublicDir = fs.realpathSync(publicDir);
      const realPublicPrefix = realPublicDir.endsWith(path.sep)
        ? realPublicDir
        : `${realPublicDir}${path.sep}`;
      const realFile = fs.realpathSync(resolvedFile);
      if (!realFile.startsWith(realPublicPrefix)) {
        sendJson(res, 403, { error: 'Forbidden path outside public directory' }, headOnly);
        return;
      }
      const stat = fs.statSync(realFile);
      if (!stat.isFile()) {
        sendJson(res, 404, { error: 'Not found' }, headOnly);
        return;
      }
      fileBytes = fs.readFileSync(realFile);
    } catch {
      sendJson(res, 404, { error: 'Not found' }, headOnly);
      return;
    }

    const ext = path.extname(resolvedFile).toLowerCase();
    const contentType = MIME_TYPES.get(ext) ?? 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': fileBytes.byteLength,
      'Content-Security-Policy': STATIC_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    if (headOnly) {
      res.end();
      return;
    }
    res.end(fileBytes);
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(
          res,
          500,
          { error: 'Internal server error' },
          req.method === 'HEAD',
        );
      } else {
        res.end();
      }
    });
  });

  async function load(): Promise<void> {
    if (!initializedExternalSources) {
      initializedExternalSources = true;
      recordings.push(...(options?.recordingFiles ?? []).map(loadRecording));
      const reader = createOtlpFileAdapter({ masker: importMasker });
      for (const file of options?.otlpFiles ?? []) {
        for (const trace of (await reader.loadFile(file)).traces) {
          if (trace.spans.length === 0) continue;
          if (imported.has(trace.traceId)) {
            throw new Error('Refused import: one trace appears in two capture files');
          }
          imported.set(trace.traceId, trace);
        }
      }
      if (options?.repoConfigs !== undefined) {
        for (const repoConfig of options.repoConfigs) {
          const builtCase = await buildCaseFromGitRepo(repoConfig);
          registerCase(builtCase);
        }
      } else if (options?.initialCases === undefined && cases.size === 0) {
        const builtins = await createBuiltinCases();
        for (const item of builtins) {
          registerCase(item);
        }
      }
    }
  }

  /** Cases of imported traces, built once: a capture does not change. */
  const importedCases = new Map<string, WorkbenchCase>();

  async function listCases() {
    await load();
    const byId = new Map<string, WorkbenchCase>(cases);
    const captures = [...imported.values()].slice(0, MAX_LISTED_IMPORTS);
    let omitted = imported.size - captures.length;
    const shared = new Set<string>();
    for (const trace of captures) {
      let built = importedCases.get(trace.traceId);
      if (built === undefined) {
        const answer = await buildTraceCase(trace, trace.traceId, importMasker, 'imported_capture');
        if (answer.status !== 'found') {
          omitted += 1;
          continue;
        }
        built = answer.case;
        importedCases.set(trace.traceId, built);
      }
      // Two traces under one case id could not be told apart by it.
      const holder = byId.get(built.id);
      if (holder !== undefined && holder.traceId !== built.traceId) shared.add(built.id);
      byId.set(built.id, built);
    }
    for (const id of shared) byId.delete(id);
    return {
      cases: [...byId.values()].filter((c) => !investigator.isSensitive(c.traceId)),
      omitted: omitted + shared.size * 2,
    };
  }

  const investigator: Investigator = {
    load,
    listCases,
    lookupSubject: (identifier, kind) => identifierLookup(identifier, kind),
    async triageIncident(incidentUrl) {
      const answer = await incidents.open(incidentUrl);
      const blast =
        answer.status === 'found'
          ? await incidents.blastRadius(answer.incident.incidentId)
          : undefined;
      return toIncidentTriage(answer, blast);
    },
    async verdictFor(target) {
      let found: WorkbenchCase;
      if ('caseId' in target) {
        const local =
          cases.get(target.caseId) ??
          (await listCases()).cases.find((c) => c.id === target.caseId);
        if (local === undefined) return { status: 'not_found', reason: 'No such case is loaded.' };
        found = local;
      } else {
        if (investigator.isSensitive(target.traceId)) {
          return { status: 'not_found', reason: 'That is not a trace id that can be looked up.' };
        }
        const answer = await openHistoryTrace(target.traceId);
        if (answer.status === 'ambiguous') {
          return { status: 'ambiguous', reason: "Can't tell: several cases hold this trace." };
        }
        if (answer.status === 'error') {
          return { status: 'error', reason: "Can't tell: this trace could not be loaded." };
        }
        if (answer.status !== 'found') {
          return { status: 'not_found', reason: 'No capture or backend holds this trace.' };
        }
        found = answer.case;
      }
      return { status: 'ok', ...reviewCase(found) };
    },
    isSensitive: (text) =>
      text.includes('@') ||
      sensitivePatterns.some((source) => new RegExp(`^(?:${source})$`).test(text.trim())),
  };

  async function start(): Promise<void> {
    await load();

    if (server.listening) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const addr = server.address();
        if (addr !== null && typeof addr === 'object') {
          boundPort = addr.port;
        }
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(configuredPort, host);
    });
  }

  async function stop(): Promise<void> {
    if (!server.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err !== undefined) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  function url(): string {
    const formattedHost = host === '::1' ? '[::1]' : host;
    return `http://${formattedHost}:${String(boundPort)}`;
  }

  return {
    server,
    start,
    stop,
    url,
    registerCase,
    investigator,
  };
}
