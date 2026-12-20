import type { NormalizedTrace, ReplayPayloadMeta } from '@rewind/core-model';
import type { RawTelemetrySpan, SessionMasker } from '@rewind/masker';

const DEFAULT_TEMPO_BASE_URL = 'http://127.0.0.1:3200';
const DEFAULT_TIMEOUT_MS = 10_000;
const SAFE_HEX_ID_RE = /^[0-9a-f]{16,32}$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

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
export interface TempoAdapter {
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
    return trimmed.length > 0 ? trimmed : '0';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return '0';
}

/**
 * Normalize a hex or base64-encoded OTLP trace/span identifier into lowercase hex.
 */
function normalizeOtlpId(value: unknown): string | undefined {
  const raw = asNonEmptyString(value);
  if (raw === undefined) {
    return undefined;
  }
  if (SAFE_HEX_ID_RE.test(raw)) {
    return raw.toLowerCase();
  }
  if (BASE64_RE.test(raw)) {
    try {
      const buf = Buffer.from(raw, 'base64');
      if (buf.length === 16 || buf.length === 8) {
        return buf.toString('hex');
      }
    } catch {
      return raw;
    }
  }
  return raw;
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
    const result: Record<string, unknown> = {};
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!isPlainRecord(entry)) {
          continue;
        }
        const key = asNonEmptyString(entry['key']);
        if (key !== undefined) {
          result[key] = decodeOtlpAnyValue(entry['value']);
        }
      }
    }
    return result;
  }
  return undefined;
}

function decodeOtlpAttributes(rawAttrs: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!Array.isArray(rawAttrs)) {
    return result;
  }
  for (const item of rawAttrs) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const key = asNonEmptyString(item['key']);
    if (key === undefined) {
      continue;
    }
    const decoded = decodeOtlpAnyValue(item['value']);
    if (decoded !== undefined) {
      result[key] = decoded;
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
  let discoveredCommitSha: string | undefined;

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

    if (discoveredCommitSha === undefined) {
      discoveredCommitSha =
        asNonEmptyString(resourceAttrs['commit.sha']) ??
        asNonEmptyString(resourceAttrs['vcs.commit.sha']);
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

        const rawParentId = normalizeOtlpId(rawSpan['parentSpanId']);
        const parentSpanId =
          rawParentId !== undefined && !/^0+$/.test(rawParentId)
            ? rawParentId
            : undefined;

        const spanAttrs = decodeOtlpAttributes(rawSpan['attributes']);
        const mergedAttrs: Record<string, unknown> = {
          ...resourceAttrs,
          ...spanAttrs,
        };

        if (discoveredCommitSha === undefined) {
          discoveredCommitSha =
            asNonEmptyString(mergedAttrs['commit.sha']) ??
            asNonEmptyString(mergedAttrs['vcs.commit.sha']);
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
        });
      }
    }
  }

  rawSpans.sort(
    (a, b) =>
      compareUtf16(a.startTimeUnixNano, b.startTimeUnixNano) ||
      compareUtf16(a.spanId, b.spanId),
  );

  const resolvedTraceId =
    (options?.traceId !== undefined
      ? normalizeOtlpId(options.traceId)
      : undefined) ??
    rawSpans[0]?.traceId ??
    '';
  const resolvedCommitSha =
    asNonEmptyString(options?.commitSha) ?? discoveredCommitSha;

  return masker.maskTrace({
    traceId: resolvedTraceId,
    ...(resolvedCommitSha !== undefined
      ? { commitSha: resolvedCommitSha }
      : {}),
    spans: rawSpans,
    logs: [],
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

/**
 * Construct a Grafana Tempo adapter that fetches OTLP traces and masks all
 * returned telemetry through `config.masker`.
 */
export function createTempoAdapter(config: TempoAdapterConfig): TempoAdapter {
  const baseUrl = (config.baseUrl ?? DEFAULT_TEMPO_BASE_URL).replace(
    /\/+$/,
    '',
  );
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { masker } = config;

  function buildRequestInit(): RequestInit {
    if (timeoutMs > 0) {
      return {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      };
    }
    return { method: 'GET' };
  }

  async function checkReady(): Promise<boolean> {
    try {
      const response = await fetchFn(`${baseUrl}/ready`, buildRequestInit());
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
        'Invalid traceId for Tempo fetchTrace: expected 16-32 hexadecimal characters',
      );
    }
    const normalizedTraceId = traceId.toLowerCase();
    const url = `${baseUrl}/api/traces/${encodeURIComponent(normalizedTraceId)}`;
    const response = await fetchFn(url, buildRequestInit());
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Tempo fetchTrace(${normalizedTraceId}) failed with HTTP ${String(response.status)}: ${text.slice(0, 200)}`,
      );
    }
    const rawJson: unknown = await response.json();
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

    if (params?.serviceName !== undefined && params.serviceName.length > 0) {
      tagPairs.push(`service.name=${params.serviceName}`);
    }
    if (params?.tags !== undefined) {
      const sortedTagKeys = Object.keys(params.tags).sort(compareUtf16);
      for (const key of sortedTagKeys) {
        const val = params.tags[key];
        if (val !== undefined) {
          tagPairs.push(`${key}=${val}`);
        }
      }
    }
    if (tagPairs.length > 0) {
      query.set('tags', tagPairs.join(' '));
    }
    if (params?.limit !== undefined) {
      query.set('limit', String(params.limit));
    }
    if (params?.startEpochSec !== undefined) {
      query.set('start', String(params.startEpochSec));
    }
    if (params?.endEpochSec !== undefined) {
      query.set('end', String(params.endEpochSec));
    }

    const qs = query.toString();
    const url =
      qs.length > 0 ? `${baseUrl}/api/search?${qs}` : `${baseUrl}/api/search`;
    const response = await fetchFn(url, buildRequestInit());
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Tempo searchTraces failed with HTTP ${String(response.status)}: ${text.slice(0, 200)}`,
      );
    }

    const rawJson: unknown = await response.json();
    return parseTempoSearchResponse(rawJson);
  }

  return Object.freeze({
    checkReady,
    fetchTrace,
    searchTraces,
  });
}
