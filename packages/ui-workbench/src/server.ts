import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReplayRefusalError,
  runSandboxFlagFork,
} from '@rewind/adapter-inline-capture';
import { createJaegerAdapter } from '@rewind/adapter-jaeger';
import { createLokiAdapter } from '@rewind/adapter-loki';
import { createTempoAdapter } from '@rewind/adapter-tempo';
import {
  validateCodeMap,
  validateHistoryLedger,
  validateStepModel,
  validateVisualStage,
  type MaskedField,
  type NormalizedTrace,
  type SafetyProperty,
  type StepModel,
  type TelemetryLog,
  type TelemetrySpan,
} from '@rewind/core-model';
import { stepThrough } from '@rewind/evidence-engine';
import { createSessionMasker } from '@rewind/masker';
import {
  buildCaseFromGitRepo,
  createBuiltinCases,
  getSandboxConfigForCase,
} from './data-provider.js';
import {
  buildCodeOnlyExplanation,
  createExplainCache,
} from './explain.js';
import {
  createIdentifierLookup,
  IDENTIFIER_HEADER,
  isLoopbackHostHeader,
  readIdentifierHeader,
} from './lookup.js';
import { buildPrReviewModel } from './pr-review.js';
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
const MAX_CACHED_LIVE_CASES = 20;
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

function findMatchingLocalCase(
  cases: ReadonlyMap<string, WorkbenchCase>,
  query: string,
  allowPrefix = true,
): WorkbenchCase | undefined {
  const qLower = query.trim().toLowerCase();
  if (qLower.length === 0) {
    return undefined;
  }

  for (const item of cases.values()) {
    if (item.traceId.toLowerCase() === qLower) {
      return item;
    }
  }
  // A fragment is only trusted when it is long and names exactly one trace.
  if (allowPrefix && qLower.length >= MIN_TRACE_PREFIX_LENGTH) {
    const prefixed = [...cases.values()].filter((item) =>
      item.traceId.toLowerCase().startsWith(qLower),
    );
    if (prefixed.length === 1) {
      return prefixed[0];
    }
  }
  for (const item of cases.values()) {
    if (item.id.toLowerCase() === qLower) {
      return item;
    }
  }
  for (const item of cases.values()) {
    const epMatch = item.codeMap.entryPoints.some(
      (ep) =>
        ep.symbol.toLowerCase() === qLower ||
        ep.label.toLowerCase() === qLower ||
        ep.id.toLowerCase() === qLower,
    );
    if (epMatch) {
      return item;
    }
  }
  return undefined;
}

function isAllowedStaticRelPath(relPath: string): boolean {
  if (relPath === 'index.html' || relPath === 'styles.css' || relPath === 'app.js') {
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

/** What asking the telemetry backends for one trace id established. */
type LiveLookup =
  | { readonly status: 'found'; readonly case: WorkbenchCase }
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
  const sandboxConfigs = new Map<string, SandboxCaseConfig>();
  const explainCache = createExplainCache();
  const identifierLookup = createIdentifierLookup(options?.domainPack);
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

  function registerCase(workbenchCase: WorkbenchCase): void {
    validateRegisteredCase(workbenchCase);
    if (workbenchCase.source === 'live_otel') {
      if (cases.has(workbenchCase.id)) {
        cases.delete(workbenchCase.id);
      }
      const liveIds: string[] = [];
      for (const [id, item] of cases.entries()) {
        if (item.source === 'live_otel') {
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

    const masker = createSessionMasker();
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

    try {
      let lokiLogs: readonly TelemetryLog[] = [];
      let logsUnavailable = false;
      if (options.lokiUrl !== undefined) {
        const loki = createLokiAdapter({
          baseUrl: options.lokiUrl,
          masker,
        });
        lokiLogs = await loki.queryLogsByTraceId(query).catch(() => {
          logsUnavailable = true;
          return [];
        });
      }

      const templateCase =
        [...cases.values()].find(
          (c) =>
            trace.commitSha !== undefined &&
            c.commitSha === trace.commitSha,
        ) ?? [...cases.values()][0];

      if (templateCase === undefined) {
        return { status: 'error' };
      }

      const stepModel = stepThrough({
        trace,
        logs: lokiLogs,
        map: templateCase.codeMap,
        manifest: templateCase.codeMap.manifest,
      });

      const visualStage = buildVisualStageForCase({
        codeMap: templateCase.codeMap,
        stepModel,
      });
      const prReview = buildPrReviewModel({
        headCommitSha: templateCase.commitSha,
        codeMap: templateCase.codeMap,
        stepModel,
        historyLedger: templateCase.historyLedger,
      });

      const { totalDurationMs, hops } = deriveLiveTraceDurationAndHops(trace);
      const { sandboxFlags: _omittedSandboxFlags, ...templateWithoutSandbox } =
        templateCase;
      const liveCase: WorkbenchCase = {
        ...templateWithoutSandbox,
        id: `live-${trace.traceId.slice(0, 12)}`,
        title: `${templateCase.appId} — Live Trace ${trace.traceId.slice(0, 8)}`,
        source: 'live_otel',
        traceId: trace.traceId,
        statusLabel: `${
          trace.spans.some((s) => s.statusCode === 'error')
            ? 'Live OTel · Error · Masked'
            : 'Live OTel · Masked'
        }${logsUnavailable ? ' · Logs unavailable' : ''}`,
        totalDurationMs,
        hops,
        stepModel,
        correlatedLogs: lokiLogs.length > 0 ? lokiLogs : trace.logs,
        visualStage,
        stepFrameBindings: {},
        prReview,
      };
      validateRegisteredCase(liveCase);
      return { status: 'found', case: liveCase };
    } catch {
      return { status: 'error' };
    }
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
      if (localMatch !== undefined) {
        sendJson(res, 200, { case: localMatch, matchedBy: 'local_index' }, headOnly);
        return;
      }

      const live = await tryLiveTraceLookup(idQuery);
      if (live.status === 'found') {
        registerCase(live.case);
        sendJson(res, 200, { case: live.case, matchedBy: 'live_otel' }, headOnly);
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
        if (local !== undefined) {
          sendJson(res, 200, { ...result, case: local, matchedBy: 'local_index' }, headOnly);
          return;
        }
        const live = await tryLiveTraceLookup(identifier);
        if (live.status === 'found') {
          registerCase(live.case);
          sendJson(res, 200, { ...result, case: live.case, matchedBy: 'live_otel' }, headOnly);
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

  async function start(): Promise<void> {
    if (!initializedExternalSources) {
      initializedExternalSources = true;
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
  };
}
