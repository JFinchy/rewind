import type {
  ApmSearch,
  ApmSearchQuery,
  ApmSearchResult,
  ApmTraceSummary,
  NormalizedTrace,
  ReplayPayloadMeta,
} from '@rewind/core-model';
import type { RawTelemetryLog,
  RawTelemetrySpan, SessionMasker } from '@rewind/masker';

const DEFAULT_TEMPO_BASE_URL = 'http://127.0.0.1:3200';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SAFE_HEX_ID_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i;
const BASE64_OR_URL_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const ALL_ZERO_ID_RE = /^0+$/;
const NANO_DIGITS_RE = /^\d+$/;
const SAFE_TAG_TOKEN_RE = /^[^\s\u0000-\u001f\u007f="]+$/;
const UNSAFE_OBJECT_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

/** Configuration options for creating a Grafana Tempo trace adapter. */
export interface TempoAdapterConfig {
  readonly baseUrl?: string;
  readonly masker: SessionMasker;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** Query parameters for Tempo `GET /api/search` requests. */
export interface TempoSearchParams {
  readonly serviceName?: string;
  readonly tags?: Readonly<Record<string, string>>;
  readonly limit?: number;
  readonly startEpochSec?: number;
  readonly endEpochSec?: number;
}

/** Summary metadata for a trace returned by Tempo search. */
export interface TempoTraceSummary {
  readonly traceID: string;
  readonly rootServiceName?: string;
  readonly rootTraceName?: string;
  readonly startTimeUnixNano?: string;
  readonly durationMs?: number;
}

/** Options for parsing or fetching a Tempo OTLP trace. */
export interface TempoTraceOptions {
  readonly traceId?: string;
  readonly commitSha?: string;
  readonly payloadMeta?: ReplayPayloadMeta;
}

/** Local Grafana Tempo OTLP trace query client. */
export interface TempoAdapter extends ApmSearch {
  checkReady(): Promise<boolean>;
  fetchTrace(
    traceId: string,
    opts?: Omit<TempoTraceOptions, 'traceId'>,
  ): Promise<NormalizedTrace>;
  searchTraces(params?: TempoSearchParams): Promise<TempoTraceSummary[]>;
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
    throw new Error(`Invalid Tempo baseUrl: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported Tempo baseUrl protocol "${parsed.protocol}"; expected http: or https:`,
    );
  }
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error(
      'Invalid Tempo baseUrl: credentials, query strings, and fragments are not permitted',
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
        `Tempo HTTP response (${String(declaredBytes)} bytes) exceeds ${String(maxBytes)} byte limit`,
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
              `Tempo HTTP response exceeded ${String(maxBytes)} byte limit`,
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
      `Tempo HTTP response exceeded ${String(maxBytes)} byte limit`,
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

function normalizeNanoString(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (NANO_DIGITS_RE.test(trimmed)) {
      return BigInt(trimmed).toString();
    }
    return '0';
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return BigInt(Math.trunc(value)).toString();
  }
  if (typeof value === 'bigint' && value >= 0n) {
    return value.toString();
  }
  return '0';
}

/**
 * Normalize a hex or base64/base64url-encoded OTLP trace/span identifier into
 * lowercase hex, rejecting invalid lengths and all-zero IDs.
 */
function normalizeOtlpId(value: unknown): string | undefined {
  const raw = asNonEmptyString(value);
  if (raw === undefined) {
    return undefined;
  }
  if (SAFE_HEX_ID_RE.test(raw)) {
    const lower = raw.toLowerCase();
    return ALL_ZERO_ID_RE.test(lower) ? undefined : lower;
  }
  if (BASE64_OR_URL_RE.test(raw)) {
    const standardB64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    if (standardB64.length % 4 === 1) {
      return undefined;
    }
    try {
      const buf = Buffer.from(standardB64, 'base64');
      if (buf.length !== 16 && buf.length !== 8) {
        return undefined;
      }
      if (
        standardB64.replace(/=+$/, '') !==
        buf.toString('base64').replace(/=+$/, '')
      ) {
        return undefined;
      }
      const hex = buf.toString('hex');
      return ALL_ZERO_ID_RE.test(hex) ? undefined : hex;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Decode an OTLP `AnyValue` union object into a plain JS value. */
function decodeOtlpAnyValue(value: unknown): unknown {
  if (!isPlainRecord(value)) {
    return value;
  }
  if (typeof value['stringValue'] === 'string') {
    return value['stringValue'];
  }
  if (value['intValue'] !== undefined) {
    const rawInt = value['intValue'];
    if (typeof rawInt === 'number') {
      return rawInt;
    }
    if (typeof rawInt === 'string') {
      const parsed = Number(rawInt);
      if (
        Number.isSafeInteger(parsed) &&
        String(parsed) === rawInt.trim()
      ) {
        return parsed;
      }
      return rawInt;
    }
  }
  if (value['doubleValue'] !== undefined) {
    const rawDouble = value['doubleValue'];
    if (typeof rawDouble === 'number') {
      return rawDouble;
    }
    if (typeof rawDouble === 'string') {
      const parsed = Number(rawDouble);
      return Number.isFinite(parsed) ? parsed : rawDouble;
    }
  }
  if (typeof value['boolValue'] === 'boolean') {
    return value['boolValue'];
  }
  if (typeof value['bytesValue'] === 'string') {
    return value['bytesValue'];
  }
  if (isPlainRecord(value['arrayValue'])) {
    const arr = value['arrayValue']['values'];
    if (Array.isArray(arr)) {
      return arr.map((item) => decodeOtlpAnyValue(item));
    }
    return [];
  }
  if (isPlainRecord(value['kvlistValue'])) {
    const entries = value['kvlistValue']['values'];
    const result = createNullRecord();
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!isPlainRecord(entry)) {
          continue;
        }
        const key = asNonEmptyString(entry['key']);
        if (key !== undefined && !UNSAFE_OBJECT_KEYS.has(key)) {
          result[key] = decodeOtlpAnyValue(entry['value']);
        }
      }
    }
    return result;
  }
  return undefined;
}

function decodeOtlpAttributes(rawAttrs: unknown): Record<string, unknown> {
  const result = createNullRecord();
  if (!Array.isArray(rawAttrs)) {
    return result;
  }
  for (const item of rawAttrs) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const key = asNonEmptyString(item['key']);
    if (key === undefined || UNSAFE_OBJECT_KEYS.has(key)) {
      continue;
    }
    const decoded = decodeOtlpAnyValue(item['value']);
    if (decoded !== undefined) {
      // Copies that disagree leave the value unknown; the last one does not win.
      const earlier = result[key];
      result[key] =
        earlier === undefined || JSON.stringify(earlier) === JSON.stringify(decoded)
          ? decoded
          : '[masked]';
    }
  }
  return result;
}

function mapOtlpStatusCode(rawStatus: unknown): 'unset' | 'ok' | 'error' {
  if (!isPlainRecord(rawStatus)) {
    return 'unset';
  }
  const code = rawStatus['code'];
  if (code === 2 || code === 'STATUS_CODE_ERROR' || code === 'ERROR') {
    return 'error';
  }
  if (code === 1 || code === 'STATUS_CODE_OK' || code === 'OK') {
    return 'ok';
  }
  return 'unset';
}

/** Span events carry writes, flags and errors too, so they are kept as logs. */
function eventLogs(
  rawEvents: unknown,
  traceId: string,
  spanId: string,
): RawTelemetryLog[] {
  if (!Array.isArray(rawEvents)) return [];
  return rawEvents.flatMap((event, index) => {
    if (!isPlainRecord(event)) return [];
    const attributes = decodeOtlpAttributes(event['attributes']);
    // `exception.*` alone says nothing about a write, flag or log branch.
    if (Object.keys(attributes).every((key) => key.startsWith('exception.'))) return [];
    const errorType = asNonEmptyString(attributes['exception.type']);
    if (attributes['error.type'] === undefined && errorType !== undefined) {
      attributes['error.type'] = errorType;
    }
    return [
      {
        logId: `event-${spanId}-${String(index)}`,
        traceId,
        spanId,
        timestampUnixNano: normalizeNanoString(event['timeUnixNano']),
        severity: event['name'] === 'exception' || errorType !== undefined ? 'error' : 'info',
        body: typeof event['name'] === 'string' ? event['name'] : '',
        attributes,
      } satisfies RawTelemetryLog,
    ];
  });
}

/**
 * Parse a Tempo OTLP JSON trace response (`batches[]` or `resourceSpans[]`)
 * into a masked, deterministically ordered `NormalizedTrace`.
 *
 * Refuses unsafe `payloadMeta` (`revealed: true` or non-sandbox `readOnly: false`)
 * and scrubs all span attributes and status messages through `masker`.
 */
export function parseOtlpTrace(
  rawJson: unknown,
  masker: SessionMasker,
  options?: TempoTraceOptions,
): NormalizedTrace {
  const payloadMeta: ReplayPayloadMeta = options?.payloadMeta ?? {
    revealed: false,
    readOnly: true,
    source: 'live_trace',
  };
  masker.assertSafePayloadMeta(payloadMeta);

  const rawSpans: RawTelemetrySpan[] = [];
  const rawLogs: RawTelemetryLog[] = [];
  const discoveredCommitShas = new Set<string>();

  const batches: unknown[] = [];
  if (isPlainRecord(rawJson)) {
    if (Array.isArray(rawJson['batches'])) {
      batches.push(...rawJson['batches']);
    } else if (Array.isArray(rawJson['resourceSpans'])) {
      batches.push(...rawJson['resourceSpans']);
    }
  }

  for (const batch of batches) {
    if (!isPlainRecord(batch)) {
      continue;
    }
    const resource = isPlainRecord(batch['resource'])
      ? batch['resource']
      : undefined;
    const resourceAttrs = decodeOtlpAttributes(resource?.['attributes']);

    const resourceCommitSha =
      asNonEmptyString(resourceAttrs['commit.sha']) ??
      asNonEmptyString(resourceAttrs['vcs.commit.sha']);
    if (resourceCommitSha !== undefined) {
      discoveredCommitShas.add(resourceCommitSha);
    }

    const scopeContainers: unknown[] = [];
    if (Array.isArray(batch['scopeSpans'])) {
      scopeContainers.push(...batch['scopeSpans']);
    }
    if (Array.isArray(batch['instrumentationLibrarySpans'])) {
      scopeContainers.push(...batch['instrumentationLibrarySpans']);
    }

    for (const scopeEntry of scopeContainers) {
      if (!isPlainRecord(scopeEntry) || !Array.isArray(scopeEntry['spans'])) {
        continue;
      }

      for (const rawSpan of scopeEntry['spans']) {
        if (!isPlainRecord(rawSpan)) {
          continue;
        }
        const spanId = normalizeOtlpId(rawSpan['spanId']);
        if (spanId === undefined) {
          continue;
        }
        const traceId =
          normalizeOtlpId(rawSpan['traceId']) ??
          (options?.traceId !== undefined
            ? normalizeOtlpId(options.traceId)
            : undefined);
        if (traceId === undefined) {
          continue;
        }

        const parentSpanId = normalizeOtlpId(rawSpan['parentSpanId']);

        const spanAttrs = decodeOtlpAttributes(rawSpan['attributes']);
        const mergedAttrs = createNullRecord();
        for (const [k, v] of Object.entries(resourceAttrs)) {
          if (!UNSAFE_OBJECT_KEYS.has(k)) {
            mergedAttrs[k] = v;
          }
        }
        for (const [k, v] of Object.entries(spanAttrs)) {
          if (!UNSAFE_OBJECT_KEYS.has(k)) {
            mergedAttrs[k] = v;
          }
        }

        const spanCommitSha =
          asNonEmptyString(mergedAttrs['commit.sha']) ??
          asNonEmptyString(mergedAttrs['vcs.commit.sha']);
        if (spanCommitSha !== undefined) {
          discoveredCommitShas.add(spanCommitSha);
        }

        const statusCode = mapOtlpStatusCode(rawSpan['status']);
        const statusMessage = isPlainRecord(rawSpan['status'])
          ? asNonEmptyString(rawSpan['status']['message'])
          : undefined;

        const name =
          typeof rawSpan['name'] === 'string' ? rawSpan['name'] : '';

        rawSpans.push({
          spanId,
          ...(parentSpanId !== undefined ? { parentSpanId } : {}),
          traceId,
          name,
          startTimeUnixNano: normalizeNanoString(
            rawSpan['startTimeUnixNano'],
          ),
          endTimeUnixNano: normalizeNanoString(rawSpan['endTimeUnixNano']),
          attributes: mergedAttrs,
          statusCode,
          ...(statusMessage !== undefined ? { statusMessage } : {}),
          ...(rawSpan['kind'] !== undefined ? { kind: rawSpan['kind'] as string | number } : {}),
        });
        rawLogs.push(...eventLogs(rawSpan['events'], traceId, spanId));
      }
    }
  }

  rawSpans.sort(
    (a, b) =>
      compareNano(a.startTimeUnixNano, b.startTimeUnixNano) ||
      compareUtf16(a.spanId, b.spanId),
  );

  const resolvedTraceId =
    (options?.traceId !== undefined
      ? normalizeOtlpId(options.traceId)
      : undefined) ??
    rawSpans[0]?.traceId ??
    '';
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

function parseTempoSearchResponse(rawJson: unknown): TempoTraceSummary[] {
  if (!isPlainRecord(rawJson) || !Array.isArray(rawJson['traces'])) {
    return [];
  }

  const summaries: TempoTraceSummary[] = [];
  for (const item of rawJson['traces']) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const traceID = normalizeOtlpId(item['traceID'] ?? item['traceId']);
    if (traceID === undefined) {
      continue;
    }
    const rootServiceName = asNonEmptyString(item['rootServiceName']);
    const rootTraceName = asNonEmptyString(item['rootTraceName']);
    const startTimeUnixNano =
      item['startTimeUnixNano'] !== undefined
        ? normalizeNanoString(item['startTimeUnixNano'])
        : undefined;
    const rawDuration = item['durationMs'];
    const durationMs =
      typeof rawDuration === 'number' && Number.isFinite(rawDuration)
        ? rawDuration
        : typeof rawDuration === 'string' &&
            rawDuration.trim().length > 0 &&
            Number.isFinite(Number(rawDuration))
          ? Number(rawDuration)
          : undefined;

    summaries.push({
      traceID,
      ...(rootServiceName !== undefined ? { rootServiceName } : {}),
      ...(rootTraceName !== undefined ? { rootTraceName } : {}),
      ...(startTimeUnixNano !== undefined ? { startTimeUnixNano } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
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
  const bad = new Error('Tempo search returned an unrecognized response');
  if (!isPlainRecord(rawJson)) throw bad;
  const traces = rawJson['traces'];
  // An empty result omits `traces` but still reports `metrics`.
  if (traces === undefined && isPlainRecord(rawJson['metrics'])) return [];
  if (!Array.isArray(traces)) throw bad;
  return traces.map((item) => {
    if (!isPlainRecord(item)) throw bad;
    const traceId = padTraceId(item['traceID'] ?? item['traceId']);
    if (traceId === undefined) throw bad;
    const entryName = asNonEmptyString(item['rootTraceName']);
    const serviceName = asNonEmptyString(item['rootServiceName']);
    const durationMs = item['durationMs'];
    return {
      traceId,
      ...(entryName !== undefined ? { entryName } : {}),
      ...(serviceName !== undefined ? { serviceName } : {}),
      ...(item['startTimeUnixNano'] !== undefined
        ? { startTimeUnixNano: normalizeNanoString(item['startTimeUnixNano']) }
        : {}),
      ...(typeof durationMs === 'number' && Number.isFinite(durationMs)
        ? { durationMs }
        : {}),
    };
  });
}

/**
 * Construct a Grafana Tempo adapter that fetches OTLP traces and masks all
 * returned telemetry through `config.masker`.
 */
export function createTempoAdapter(config: TempoAdapterConfig): TempoAdapter {
  const baseUrl = validateBaseUrl(config.baseUrl ?? DEFAULT_TEMPO_BASE_URL);
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Tempo timeoutMs must be a finite positive number');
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
      const response = await fetchFn(`${baseUrl}/ready`, buildRequestInit());
      await response.body?.cancel?.().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    }
  }

  async function fetchTrace(
    traceId: string,
    opts?: Omit<TempoTraceOptions, 'traceId'>,
  ): Promise<NormalizedTrace> {
    if (opts?.payloadMeta !== undefined) {
      masker.assertSafePayloadMeta(opts.payloadMeta);
    }
    if (!SAFE_HEX_ID_RE.test(traceId)) {
      throw new Error(
        'Invalid traceId for Tempo fetchTrace: expected 16 or 32 hexadecimal characters',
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
          `Tempo fetchTrace(${normalizedTraceId}) failed with HTTP ${String(response.status)}${snippet.length > 0 ? `: ${snippet}` : ''}`,
        ),
        { status: response.status },
      );
    }
    const rawJson = await readBoundedJson(response);
    return parseOtlpTrace(rawJson, masker, {
      traceId: normalizedTraceId,
      ...(opts?.commitSha !== undefined ? { commitSha: opts.commitSha } : {}),
      ...(opts?.payloadMeta !== undefined
        ? { payloadMeta: opts.payloadMeta }
        : {}),
    });
  }

  async function searchTraces(
    params?: TempoSearchParams,
  ): Promise<TempoTraceSummary[]> {
    const query = new URLSearchParams();
    const tagPairs: string[] = [];

    if (params?.serviceName !== undefined) {
      if (!SAFE_TAG_TOKEN_RE.test(params.serviceName)) {
        throw new Error('Invalid Tempo search serviceName');
      }
      tagPairs.push(`service.name=${params.serviceName}`);
    }
    if (params?.tags !== undefined) {
      const sortedTagKeys = Object.keys(params.tags).sort(compareUtf16);
      for (const key of sortedTagKeys) {
        const val = params.tags[key];
        if (val !== undefined) {
          if (!SAFE_TAG_TOKEN_RE.test(key) || !SAFE_TAG_TOKEN_RE.test(val)) {
            throw new Error(`Invalid Tempo search tag key/value for "${key}"`);
          }
          tagPairs.push(`${key}=${val}`);
        }
      }
    }
    if (tagPairs.length > 0) {
      query.set('tags', tagPairs.join(' '));
    }
    if (params?.limit !== undefined) {
      if (
        !Number.isFinite(params.limit) ||
        !Number.isInteger(params.limit) ||
        params.limit <= 0
      ) {
        throw new Error('Tempo searchTraces limit must be a positive integer');
      }
      query.set('limit', String(params.limit));
    }
    if (params?.startEpochSec !== undefined) {
      if (!Number.isFinite(params.startEpochSec) || params.startEpochSec <= 0) {
        throw new Error(
          'Tempo searchTraces startEpochSec must be a finite positive number',
        );
      }
      query.set('start', String(params.startEpochSec));
    }
    if (params?.endEpochSec !== undefined) {
      if (!Number.isFinite(params.endEpochSec) || params.endEpochSec <= 0) {
        throw new Error(
          'Tempo searchTraces endEpochSec must be a finite positive number',
        );
      }
      query.set('end', String(params.endEpochSec));
    }

    const qs = query.toString();
    const url =
      qs.length > 0 ? `${baseUrl}/api/search?${qs}` : `${baseUrl}/api/search`;
    const response = await fetchFn(url, buildRequestInit());
    if (!response.ok) {
      const snippet = await readSanitizedErrorSnippet(response);
      throw new Error(
        `Tempo searchTraces failed with HTTP ${String(response.status)}${snippet.length > 0 ? `: ${snippet}` : ''}`,
      );
    }

    const rawJson = await readBoundedJson(response);
    return parseTempoSearchResponse(rawJson);
  }

  async function search(query: ApmSearchQuery): Promise<ApmSearchResult> {
    if (
      !SAFE_TAG_TOKEN_RE.test(query.attribute) ||
      !SAFE_TAG_TOKEN_RE.test(query.value)
    ) {
      return { status: 'unsupported', reason: 'This value cannot be a search tag.' };
    }
    const params = new URLSearchParams({
      tags: `${query.attribute}=${query.value}`,
      limit: String(query.limit),
      start: String(Math.floor(query.startEpochMs / 1000)),
      end: String(Math.ceil(query.endEpochMs / 1000)),
    });
    const response = await fetchFn(
      `${baseUrl}/api/search?${params.toString()}`,
      buildRequestInit(),
    );
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      // The body may quote the searched value, so only the status is kept.
      throw new Error(`Tempo search failed with HTTP ${String(response.status)}`);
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
