import type {
  ApmSearch,
  ApmSearchQuery,
  ApmSearchResult,
  ApmTraceSummary,
  NormalizedTrace,
  ReplayPayloadMeta,
} from '@rewind/core-model';
import type {
  RawTelemetryLog,
  RawTelemetrySpan,
  SessionMasker,
} from '@rewind/masker';

const DEFAULT_JAEGER_BASE_URL = 'http://127.0.0.1:16686';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SAFE_HEX_ID_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i;
const ALL_ZERO_ID_RE = /^0+$/;
const NANO_DIGITS_RE = /^\d+$/;
const SAFE_TAG_TOKEN_RE = /^[^\s\u0000-\u001f\u007f="]+$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const UNSAFE_OBJECT_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

/** Configuration options for creating a Jaeger HTTP trace adapter. */
export interface JaegerAdapterConfig {
  readonly baseUrl?: string;
  readonly masker: SessionMasker;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** Query parameters for Jaeger `GET /api/traces` search requests. */
export interface JaegerSearchParams {
  readonly service?: string;
  readonly operation?: string;
  readonly tags?: Readonly<Record<string, string>>;
  readonly limit?: number;
  readonly startUs?: number;
  readonly endUs?: number;
}

/** Sanitized summary metadata for a trace returned by Jaeger search. */
export interface JaegerTraceSummary {
  readonly traceId: string;
  readonly serviceName?: string;
  readonly rootSpanName?: string;
  readonly startTimeUnixNano?: string;
  readonly durationMs?: number;
}

/** Options for parsing or fetching a Jaeger trace. */
export interface JaegerTraceOptions {
  readonly traceId?: string;
  readonly commitSha?: string;
  readonly payloadMeta?: ReplayPayloadMeta;
}

/** Local Jaeger Query API client. */
export interface JaegerAdapter extends ApmSearch {
  checkReady(): Promise<boolean>;
  fetchTrace(
    traceId: string,
    opts?: Omit<JaegerTraceOptions, 'traceId'>,
  ): Promise<NormalizedTrace>;
  searchTraces(params?: JaegerSearchParams): Promise<JaegerTraceSummary[]>;
}

interface ParsedProcessInfo {
  readonly serviceName?: string;
  readonly attributes: Record<string, unknown>;
}

function compareUtf16(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function compareNano(a: string, b: string): number {
  const biA = NANO_DIGITS_RE.test(a) ? BigInt(a) : 0n;
  const biB = NANO_DIGITS_RE.test(b) ? BigInt(b) : 0n;
  if (biA < biB) {
    return -1;
  }
  if (biA > biB) {
    return 1;
  }
  return 0;
}

function createNullRecord<T = unknown>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function validateBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Jaeger baseUrl: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported Jaeger baseUrl protocol "${parsed.protocol}"; expected http: or https:`,
    );
  }
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error(
      'Invalid Jaeger baseUrl: credentials, query strings, and fragments are not permitted',
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function sanitizeErrorSnippet(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function sanitizeSummaryString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

async function readBoundedText(
  response: Response,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<string> {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(
        `Jaeger HTTP response (${String(declaredBytes)} bytes) exceeds ${String(maxBytes)} byte limit`,
      );
    }
  }

  if (response.body !== null && response.body !== undefined) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value !== undefined) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(
              `Jaeger HTTP response exceeded ${String(maxBytes)} byte limit`,
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }

  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new Error(
      `Jaeger HTTP response exceeded ${String(maxBytes)} byte limit`,
    );
  }
  return text;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
  return JSON.parse(text) as unknown;
}

async function readSanitizedErrorSnippet(response: Response): Promise<string> {
  try {
    if (response.body !== null && response.body !== undefined) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      const maxSnippetBytes = 2048;
      try {
        while (total < maxSnippetBytes) {
          const { done, value } = await reader.read();
          if (done || value === undefined) {
            break;
          }
          const remaining = maxSnippetBytes - total;
          const slice =
            value.byteLength > remaining
              ? value.subarray(0, remaining)
              : value;
          chunks.push(slice);
          total += slice.byteLength;
          if (value.byteLength >= remaining) {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return sanitizeErrorSnippet(new TextDecoder().decode(merged));
    }
    const text = await response.text();
    return sanitizeErrorSnippet(text);
  } catch {
    return '';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeHexId(value: unknown): string | undefined {
  const raw = asNonEmptyString(value);
  if (raw === undefined || !SAFE_HEX_ID_RE.test(raw)) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  return ALL_ZERO_ID_RE.test(lower) ? undefined : lower;
}

function toMicrosBigInt(value: unknown): bigint | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (NANO_DIGITS_RE.test(trimmed)) {
      return BigInt(trimmed);
    }
    return undefined;
  }
  if (typeof value === 'bigint' && value >= 0n) {
    return value;
  }
  return undefined;
}

function usToNanoString(value: unknown): string {
  const micros = toMicrosBigInt(value);
  return micros !== undefined ? (micros * 1000n).toString() : '0';
}

function decodeJaegerTags(rawTags: unknown): Record<string, unknown> {
  const result = createNullRecord();
  if (!Array.isArray(rawTags)) {
    return result;
  }
  for (const item of rawTags) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const key = asNonEmptyString(item['key']);
    if (key === undefined || UNSAFE_OBJECT_KEYS.has(key)) {
      continue;
    }
    const val = item['value'];
    if (val !== undefined && val !== null) {
      // Copies that disagree leave the value unknown; the last one does not win.
      const earlier = result[key];
      result[key] =
        earlier === undefined || String(earlier) === String(val) ? val : '[masked]';
    }
  }
  return result;
}

function normalizeLogSeverity(
  value: unknown,
  fallback: 'debug' | 'info' | 'warn' | 'error' = 'info',
): 'debug' | 'info' | 'warn' | 'error' {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 50) {
      return 'error';
    }
    if (value >= 40) {
      return 'warn';
    }
    if (value >= 30) {
      return 'info';
    }
    return 'debug';
  }
  if (typeof value !== 'string') {
    return fallback;
  }
  const lower = value.trim().toLowerCase();
  if (
    lower === 'error' ||
    lower === 'err' ||
    lower === 'fatal' ||
    lower === 'critical' ||
    lower === 'crit' ||
    lower === 'alert' ||
    lower === 'emerg' ||
    lower === 'panic' ||
    lower.startsWith('err')
  ) {
    return 'error';
  }
  if (lower === 'warn' || lower === 'warning') {
    return 'warn';
  }
  if (
    lower === 'debug' ||
    lower === 'trace' ||
    lower === 'verbose' ||
    lower === 'silly'
  ) {
    return 'debug';
  }
  if (lower === 'info') {
    return 'info';
  }
  return fallback;
}

function extractParentSpanId(
  rawSpan: Record<string, unknown>,
  spanId: string,
): string | undefined {
  const refs = rawSpan['references'];
  if (Array.isArray(refs)) {
    for (const ref of refs) {
      if (!isPlainRecord(ref)) {
        continue;
      }
      if (ref['refType'] !== 'CHILD_OF') {
        continue;
      }
      const candidate = normalizeHexId(ref['spanID'] ?? ref['spanId']);
      if (candidate !== undefined && candidate !== spanId) {
        return candidate;
      }
    }
  }
  const directParent = normalizeHexId(
    rawSpan['parentSpanID'] ?? rawSpan['parentSpanId'],
  );
  return directParent !== undefined && directParent !== spanId
    ? directParent
    : undefined;
}

function parseProcesses(
  rawProcesses: unknown,
  discoveredCommitShas: Set<string>,
): Map<string, ParsedProcessInfo> {
  const map = new Map<string, ParsedProcessInfo>();
  if (!isPlainRecord(rawProcesses)) {
    return map;
  }
  for (const [processId, rawProc] of Object.entries(rawProcesses)) {
    if (UNSAFE_OBJECT_KEYS.has(processId) || !isPlainRecord(rawProc)) {
      continue;
    }
    const attrs = decodeJaegerTags(rawProc['tags']);
    const serviceName = asNonEmptyString(rawProc['serviceName']);
    if (serviceName !== undefined && attrs['service.name'] === undefined) {
      attrs['service.name'] = serviceName;
    }
    const sha =
      asNonEmptyString(attrs['commit.sha']) ??
      asNonEmptyString(attrs['vcs.commit.sha']);
    if (sha !== undefined) {
      discoveredCommitShas.add(sha);
    }
    map.set(processId, {
      ...(serviceName !== undefined ? { serviceName } : {}),
      attributes: attrs,
    });
  }
  return map;
}

function extractTraceObject(rawJson: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(rawJson)) {
    return undefined;
  }
  if (Array.isArray(rawJson['data'])) {
    const first = rawJson['data'][0];
    return isPlainRecord(first) ? first : undefined;
  }
  if (Array.isArray(rawJson['spans'])) {
    return rawJson;
  }
  return undefined;
}

function determineSpanStatus(
  attrs: Readonly<Record<string, unknown>>,
): { readonly statusCode: 'unset' | 'ok' | 'error'; readonly statusMessage?: string } {
  const errorVal = attrs['error'];
  const otelStatus = asNonEmptyString(attrs['otel.status_code'])?.toUpperCase();
  const isError =
    errorVal === true || errorVal === 'true' || otelStatus === 'ERROR';
  const statusCode: 'unset' | 'ok' | 'error' = isError
    ? 'error'
    : otelStatus === 'OK'
      ? 'ok'
      : 'unset';
  const statusMessage =
    asNonEmptyString(attrs['otel.status_description']) ??
    asNonEmptyString(attrs['status.message']);
  return {
    statusCode,
    ...(statusMessage !== undefined ? { statusMessage } : {}),
  };
}

/**
 * Parse a Jaeger Query API trace payload (`{ data: [...] }` or single trace
 * object) into a masked, deterministically ordered `NormalizedTrace`.
 *
 * Refuses unsafe `payloadMeta` (`revealed: true` or non-sandbox `readOnly: false`)
 * and scrubs all span attributes, status messages, and span logs through `masker`.
 */
export function parseJaegerTrace(
  rawJson: unknown,
  masker: SessionMasker,
  options?: JaegerTraceOptions,
): NormalizedTrace {
  const payloadMeta: ReplayPayloadMeta = options?.payloadMeta ?? {
    revealed: false,
    readOnly: true,
    source: 'live_trace',
  };
  masker.assertSafePayloadMeta(payloadMeta);

  const traceObj = extractTraceObject(rawJson);
  const optionTraceId =
    options?.traceId !== undefined ? normalizeHexId(options.traceId) : undefined;

  if (traceObj === undefined) {
    const commitSha = asNonEmptyString(options?.commitSha);
    return masker.maskTrace({
      traceId: optionTraceId ?? '',
      ...(commitSha !== undefined ? { commitSha } : {}),
      spans: [],
      logs: [],
      payloadMeta,
    });
  }

  const traceObjTraceId = normalizeHexId(
    traceObj['traceID'] ?? traceObj['traceId'],
  );
  const discoveredCommitShas = new Set<string>();
  const processes = parseProcesses(
    traceObj['processes'],
    discoveredCommitShas,
  );

  const rawSpans: RawTelemetrySpan[] = [];
  const rawLogs: RawTelemetryLog[] = [];
  const spansInput = Array.isArray(traceObj['spans']) ? traceObj['spans'] : [];

  for (const rawSpan of spansInput) {
    if (!isPlainRecord(rawSpan)) {
      continue;
    }
    const spanId = normalizeHexId(rawSpan['spanID'] ?? rawSpan['spanId']);
    if (spanId === undefined) {
      continue;
    }
    const traceId =
      normalizeHexId(rawSpan['traceID'] ?? rawSpan['traceId']) ??
      traceObjTraceId ??
      optionTraceId;
    if (traceId === undefined) {
      continue;
    }

    const parentSpanId = extractParentSpanId(rawSpan, spanId);
    const processId = asNonEmptyString(rawSpan['processID']);
    const processInfo =
      processId !== undefined ? processes.get(processId) : undefined;

    const mergedAttrs = createNullRecord();
    if (processInfo !== undefined) {
      for (const [k, v] of Object.entries(processInfo.attributes)) {
        if (!UNSAFE_OBJECT_KEYS.has(k)) {
          mergedAttrs[k] = v;
        }
      }
    }

    const spanTags = decodeJaegerTags(rawSpan['tags']);
    for (const [k, v] of Object.entries(spanTags)) {
      if (!UNSAFE_OBJECT_KEYS.has(k)) {
        mergedAttrs[k] = v;
      }
    }

    if (
      mergedAttrs['error.type'] === undefined &&
      asNonEmptyString(mergedAttrs['exception.type']) !== undefined
    ) {
      mergedAttrs['error.type'] = mergedAttrs['exception.type'];
    }

    const spanCommitSha =
      asNonEmptyString(mergedAttrs['commit.sha']) ??
      asNonEmptyString(mergedAttrs['vcs.commit.sha']);
    if (spanCommitSha !== undefined) {
      discoveredCommitShas.add(spanCommitSha);
    }

    const startUs = toMicrosBigInt(rawSpan['startTime']) ?? 0n;
    const durationUs = toMicrosBigInt(rawSpan['duration']) ?? 0n;
    const startTimeUnixNano = (startUs * 1000n).toString();
    const endTimeUnixNano = ((startUs + durationUs) * 1000n).toString();

    const { statusCode, statusMessage } = determineSpanStatus(mergedAttrs);
    const name =
      typeof rawSpan['operationName'] === 'string'
        ? rawSpan['operationName']
        : '';

    rawSpans.push({
      spanId,
      ...(parentSpanId !== undefined ? { parentSpanId } : {}),
      traceId,
      name,
      startTimeUnixNano,
      endTimeUnixNano,
      attributes: mergedAttrs,
      statusCode,
      ...(statusMessage !== undefined ? { statusMessage } : {}),
      // A tag repeated with different values was made unreadable above.
      ...(spanTags['span.kind'] !== undefined ? { kind: String(spanTags['span.kind']) } : {}),
    });

    const spanLogs = Array.isArray(rawSpan['logs']) ? rawSpan['logs'] : [];
    for (let logIdx = 0; logIdx < spanLogs.length; logIdx += 1) {
      const logEntry = spanLogs[logIdx];
      if (!isPlainRecord(logEntry)) {
        continue;
      }
      const logFields = decodeJaegerTags(logEntry['fields']);
      if (
        logFields['service.name'] === undefined &&
        processInfo?.serviceName !== undefined
      ) {
        logFields['service.name'] = processInfo.serviceName;
      }
      const errorKind =
        asNonEmptyString(logFields['exception.type']) ??
        asNonEmptyString(logFields['error.kind']);
      if (logFields['error.type'] === undefined && errorKind !== undefined) {
        logFields['error.type'] = errorKind;
      }

      const logTimestampNano =
        logEntry['timestamp'] !== undefined
          ? usToNanoString(logEntry['timestamp'])
          : startTimeUnixNano;
      const defaultSeverity: 'info' | 'error' =
        logFields['event'] === 'error' || logFields['error.type'] !== undefined
          ? 'error'
          : 'info';
      const severity = normalizeLogSeverity(
        logFields['severity'] ??
          logFields['level'] ??
          logFields['severity_text'],
        defaultSeverity,
      );
      const body =
        logFields['message'] ??
        logFields['msg'] ??
        logFields['event'] ??
        (Object.keys(logFields).length > 0 ? logFields : '');

      rawLogs.push({
        logId: `jaeger-${spanId}-${logTimestampNano}-${String(logIdx)}`,
        traceId,
        spanId,
        timestampUnixNano: logTimestampNano,
        severity,
        body,
        attributes: logFields,
      });
    }
  }

  rawSpans.sort(
    (a, b) =>
      compareNano(a.startTimeUnixNano, b.startTimeUnixNano) ||
      compareUtf16(a.spanId, b.spanId),
  );
  rawLogs.sort(
    (a, b) =>
      compareNano(a.timestampUnixNano, b.timestampUnixNano) ||
      compareUtf16(a.logId, b.logId),
  );

  const resolvedTraceId =
    optionTraceId ?? traceObjTraceId ?? rawSpans[0]?.traceId ?? '';
  const discoveredCommitSha =
    discoveredCommitShas.size === 1
      ? Array.from(discoveredCommitShas)[0]
      : undefined;
  const resolvedCommitSha =
    asNonEmptyString(options?.commitSha) ?? discoveredCommitSha;

  return masker.maskTrace({
    traceId: resolvedTraceId,
    ...(resolvedCommitSha !== undefined
      ? { commitSha: resolvedCommitSha }
      : {}),
    spans: rawSpans,
    logs: rawLogs,
    payloadMeta,
  });
}

function parseJaegerSearchResponse(rawJson: unknown): JaegerTraceSummary[] {
  if (!isPlainRecord(rawJson) || !Array.isArray(rawJson['data'])) {
    return [];
  }

  const summaries: JaegerTraceSummary[] = [];
  for (const item of rawJson['data']) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const traceId = normalizeHexId(item['traceID'] ?? item['traceId']);
    if (traceId === undefined) {
      continue;
    }

    const processes = parseProcesses(item['processes'], new Set<string>());
    const spans = Array.isArray(item['spans']) ? item['spans'] : [];

    let rootSpan: Record<string, unknown> | undefined;
    let rootIsChildless = false;
    let rootStartNano = '0';
    let rootSpanId = '';

    let minStartUs: bigint | undefined;
    let maxEndUs: bigint | undefined;

    for (const rawSpan of spans) {
      if (!isPlainRecord(rawSpan)) {
        continue;
      }
      const spanId = normalizeHexId(rawSpan['spanID'] ?? rawSpan['spanId']) ?? '';
      const startUs = toMicrosBigInt(rawSpan['startTime']);
      const durationUs = toMicrosBigInt(rawSpan['duration']) ?? 0n;

      if (startUs !== undefined) {
        if (minStartUs === undefined || startUs < minStartUs) {
          minStartUs = startUs;
        }
        const endUs = startUs + durationUs;
        if (maxEndUs === undefined || endUs > maxEndUs) {
          maxEndUs = endUs;
        }
      }

      const parentId =
        spanId.length > 0 ? extractParentSpanId(rawSpan, spanId) : undefined;
      const isChildless = parentId === undefined;
      const startNano = usToNanoString(rawSpan['startTime']);

      if (rootSpan === undefined) {
        rootSpan = rawSpan;
        rootIsChildless = isChildless;
        rootStartNano = startNano;
        rootSpanId = spanId;
        continue;
      }

      if (isChildless && !rootIsChildless) {
        rootSpan = rawSpan;
        rootIsChildless = true;
        rootStartNano = startNano;
        rootSpanId = spanId;
      } else if (
        isChildless === rootIsChildless &&
        (compareNano(startNano, rootStartNano) < 0 ||
          (compareNano(startNano, rootStartNano) === 0 &&
            compareUtf16(spanId, rootSpanId) < 0))
      ) {
        rootSpan = rawSpan;
        rootStartNano = startNano;
        rootSpanId = spanId;
      }
    }

    const rootProcessId =
      rootSpan !== undefined
        ? asNonEmptyString(rootSpan['processID'])
        : undefined;
    const firstProcess = processes.values().next().value;
    const serviceName = sanitizeSummaryString(
      (rootProcessId !== undefined
        ? processes.get(rootProcessId)?.serviceName
        : undefined) ?? firstProcess?.serviceName,
    );
    const rootSpanName =
      rootSpan !== undefined
        ? sanitizeSummaryString(rootSpan['operationName'])
        : undefined;
    const startTimeUnixNano =
      rootSpan !== undefined && rootSpan['startTime'] !== undefined
        ? usToNanoString(rootSpan['startTime'])
        : undefined;
    const durationMs =
      minStartUs !== undefined && maxEndUs !== undefined && maxEndUs >= minStartUs
        ? Number(maxEndUs - minStartUs) / 1000
        : undefined;

    summaries.push({
      traceId,
      ...(serviceName !== undefined ? { serviceName } : {}),
      ...(rootSpanName !== undefined ? { rootSpanName } : {}),
      ...(startTimeUnixNano !== undefined ? { startTimeUnixNano } : {}),
      ...(durationMs !== undefined && Number.isFinite(durationMs)
        ? { durationMs }
        : {}),
    });
  }

  return summaries;
}

/** Backends may trim leading zeros from a trace id; restore them. */
function padTraceId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[0-9a-f]{1,32}$/i.test(value)) return undefined;
  if (/^0+$/.test(value)) return undefined;
  const lower = value.toLowerCase();
  return lower.length === 16 ? lower : lower.padStart(32, '0');
}

/** Read a search answer strictly: anything unclear is a failure, not "no traces". */
function parseSearchStrict(rawJson: unknown): ApmTraceSummary[] {
  const bad = new Error('Jaeger search returned an unrecognized response');
  if (!isPlainRecord(rawJson) || !Array.isArray(rawJson['data'])) throw bad;
  const errors = rawJson['errors'];
  if (Array.isArray(errors) && errors.length > 0) throw bad;
  const items: unknown[] = rawJson['data'];
  const padded = items.map((item) => {
    if (!isPlainRecord(item)) throw bad;
    const traceId = padTraceId(item['traceID'] ?? item['traceId']);
    if (traceId === undefined) throw bad;
    return { ...item, traceID: traceId };
  });
  const summaries = parseJaegerSearchResponse({ data: padded });
  if (summaries.length !== items.length) throw bad;
  return summaries.map(({ rootSpanName, ...rest }) => ({
    ...rest,
    ...(rootSpanName !== undefined ? { entryName: rootSpanName } : {}),
  }));
}

/**
 * Construct a Jaeger Query API adapter that fetches traces and scrubs all
 * returned spans and span logs through `config.masker`.
 */
export function createJaegerAdapter(config: JaegerAdapterConfig): JaegerAdapter {
  const baseUrl = validateBaseUrl(config.baseUrl ?? DEFAULT_JAEGER_BASE_URL);
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Jaeger timeoutMs must be a finite positive number');
  }
  const { masker } = config;

  function buildRequestInit(): RequestInit {
    return {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    };
  }

  async function checkReady(): Promise<boolean> {
    try {
      const response = await fetchFn(
        `${baseUrl}/api/services`,
        buildRequestInit(),
      );
      await response.body?.cancel?.().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    }
  }

  async function fetchTrace(
    traceId: string,
    opts?: Omit<JaegerTraceOptions, 'traceId'>,
  ): Promise<NormalizedTrace> {
    if (opts?.payloadMeta !== undefined) {
      masker.assertSafePayloadMeta(opts.payloadMeta);
    }
    if (!SAFE_HEX_ID_RE.test(traceId) || ALL_ZERO_ID_RE.test(traceId)) {
      throw new Error(
        'Invalid traceId for Jaeger fetchTrace: expected non-zero 16 or 32 hexadecimal characters',
      );
    }
    const normalizedTraceId = traceId.toLowerCase();
    const url = `${baseUrl}/api/traces/${encodeURIComponent(normalizedTraceId)}`;
    const response = await fetchFn(url, buildRequestInit());
    if (!response.ok) {
      const snippet = await readSanitizedErrorSnippet(response);
      // `status` lets a caller tell "no such trace" (404) from a failure.
      throw Object.assign(
        new Error(
          `Jaeger fetchTrace(${normalizedTraceId}) failed with HTTP ${String(response.status)}${snippet.length > 0 ? `: ${snippet}` : ''}`,
        ),
        { status: response.status },
      );
    }
    const rawJson = await readBoundedJson(response);
    return parseJaegerTrace(rawJson, masker, {
      traceId: normalizedTraceId,
      ...(opts?.commitSha !== undefined ? { commitSha: opts.commitSha } : {}),
      ...(opts?.payloadMeta !== undefined
        ? { payloadMeta: opts.payloadMeta }
        : {}),
    });
  }

  async function searchTraces(
    params?: JaegerSearchParams,
  ): Promise<JaegerTraceSummary[]> {
    const query = new URLSearchParams();

    if (params?.service !== undefined) {
      if (!SAFE_TAG_TOKEN_RE.test(params.service)) {
        throw new Error('Invalid Jaeger search service');
      }
      query.set('service', params.service);
    }
    if (params?.operation !== undefined) {
      const trimmed = params.operation.trim();
      if (trimmed.length === 0 || CONTROL_CHARS_RE.test(trimmed)) {
        throw new Error('Invalid Jaeger search operation');
      }
      query.set('operation', trimmed);
    }
    if (params?.tags !== undefined) {
      const cleanTags = createNullRecord<string>();
      const sortedKeys = Object.keys(params.tags).sort(compareUtf16);
      for (const key of sortedKeys) {
        if (UNSAFE_OBJECT_KEYS.has(key)) {
          throw new Error(`Invalid Jaeger search tag key "${key}"`);
        }
        const val = params.tags[key];
        if (val !== undefined) {
          if (!SAFE_TAG_TOKEN_RE.test(key) || !SAFE_TAG_TOKEN_RE.test(val)) {
            throw new Error(`Invalid Jaeger search tag key/value for "${key}"`);
          }
          cleanTags[key] = val;
        }
      }
      if (Object.keys(cleanTags).length > 0) {
        query.set('tags', JSON.stringify(cleanTags));
      }
    }
    if (params?.limit !== undefined) {
      if (
        !Number.isFinite(params.limit) ||
        !Number.isInteger(params.limit) ||
        params.limit <= 0
      ) {
        throw new Error('Jaeger searchTraces limit must be a positive integer');
      }
      query.set('limit', String(params.limit));
    }
    if (params?.startUs !== undefined) {
      if (!Number.isFinite(params.startUs) || params.startUs <= 0) {
        throw new Error(
          'Jaeger searchTraces startUs must be a finite positive number',
        );
      }
      query.set('start', String(Math.trunc(params.startUs)));
    }
    if (params?.endUs !== undefined) {
      if (!Number.isFinite(params.endUs) || params.endUs <= 0) {
        throw new Error(
          'Jaeger searchTraces endUs must be a finite positive number',
        );
      }
      query.set('end', String(Math.trunc(params.endUs)));
    }
    if (
      params?.startUs !== undefined &&
      params?.endUs !== undefined &&
      params.endUs < params.startUs
    ) {
      throw new Error('Jaeger searchTraces endUs must be >= startUs');
    }

    const qs = query.toString();
    const url =
      qs.length > 0
        ? `${baseUrl}/api/traces?${qs}`
        : `${baseUrl}/api/traces`;
    const response = await fetchFn(url, buildRequestInit());
    if (!response.ok) {
      const snippet = await readSanitizedErrorSnippet(response);
      throw new Error(
        `Jaeger searchTraces failed with HTTP ${String(response.status)}${snippet.length > 0 ? `: ${snippet}` : ''}`,
      );
    }

    const rawJson = await readBoundedJson(response);
    return parseJaegerSearchResponse(rawJson);
  }

  async function search(query: ApmSearchQuery): Promise<ApmSearchResult> {
    if (query.service === undefined) {
      return {
        status: 'unsupported',
        reason: 'This backend searches one service at a time and none is declared.',
      };
    }
    const params = new URLSearchParams({
      service: query.service,
      // The service is its own parameter; it is not a tag on spans here.
      ...(query.attribute === 'service.name' && query.value === query.service
        ? {}
        : { tags: JSON.stringify({ [query.attribute]: query.value }) }),
      limit: String(query.limit),
      start: String(Math.floor(query.startEpochMs) * 1000),
      end: String(Math.ceil(query.endEpochMs) * 1000),
    });
    const response = await fetchFn(
      `${baseUrl}/api/traces?${params.toString()}`,
      buildRequestInit(),
    );
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      // The body may quote the searched value, so only the status is kept.
      throw new Error(`Jaeger search failed with HTTP ${String(response.status)}`);
    }
    const traces = parseSearchStrict(await readBoundedJson(response));
    return { status: 'ok', traces };
  }

  return Object.freeze({
    search,
    checkReady,
    fetchTrace,
    searchTraces,
  });
}
