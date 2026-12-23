import type { TelemetryLog } from '@rewind/core-model';
import type { RawTelemetryLog, SessionMasker } from '@rewind/masker';

const DEFAULT_LOKI_BASE_URL = 'http://127.0.0.1:3100';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SAFE_HEX_TRACE_ID_RE = /^[0-9a-f]{16,32}$/i;
const NANO_DIGITS_RE = /^\d+$/;
const UNSAFE_OBJECT_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

/** Configuration options for creating a Grafana Loki log adapter. */
export interface LokiAdapterConfig {
  readonly baseUrl?: string;
  readonly masker: SessionMasker;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** Query parameters for Loki `/loki/api/v1/query_range` requests. */
export interface LokiQueryOptions {
  readonly startUnixNano?: string;
  readonly endUnixNano?: string;
  readonly limit?: number;
  readonly direction?: 'forward' | 'backward';
  /** Called when the answer reaches `limit`, so more lines may exist. */
  readonly onIncomplete?: () => void;
}

/** Local Grafana Loki structured-log query client. */
export interface LokiAdapter {
  checkReady(): Promise<boolean>;
  queryRange(logql: string, opts?: LokiQueryOptions): Promise<TelemetryLog[]>;
  queryLogsByTraceId(
    traceId: string,
    opts?: LokiQueryOptions,
  ): Promise<TelemetryLog[]>;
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
    throw new Error(`Invalid Loki baseUrl: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported Loki baseUrl protocol "${parsed.protocol}"; expected http: or https:`,
    );
  }
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error(
      'Invalid Loki baseUrl: credentials, query strings, and fragments are not permitted',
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
        `Loki HTTP response (${String(declaredBytes)} bytes) exceeds ${String(maxBytes)} byte limit`,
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
              `Loki HTTP response exceeded ${String(maxBytes)} byte limit`,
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
      `Loki HTTP response exceeded ${String(maxBytes)} byte limit`,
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

function normalizeSeverity(
  value: unknown,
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
    return 'info';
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
  return 'info';
}

function normalizeTraceIdCandidate(raw: string): string {
  const trimmed = raw.trim();
  if (SAFE_HEX_TRACE_ID_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

function extractGcpTraceId(value: unknown): string | undefined {
  const str = asNonEmptyString(value);
  if (str === undefined) {
    return undefined;
  }
  const parts = str.split('/');
  const last = parts[parts.length - 1];
  return last !== undefined && last.length > 0
    ? normalizeTraceIdCandidate(last)
    : undefined;
}

function extractTraceId(
  parsed: Record<string, unknown> | undefined,
  stream: Readonly<Record<string, string>>,
): string | undefined {
  if (parsed !== undefined) {
    const attrs = isPlainRecord(parsed['attributes'])
      ? parsed['attributes']
      : undefined;
    const candidates: unknown[] = [
      parsed['traceId'],
      parsed['trace_id'],
      parsed['traceid'],
      attrs?.['traceId'],
      attrs?.['trace_id'],
      attrs?.['traceid'],
    ];
    for (const candidate of candidates) {
      const str = asNonEmptyString(candidate);
      if (str !== undefined) {
        return normalizeTraceIdCandidate(str);
      }
    }

    const gcpTrace =
      extractGcpTraceId(parsed['logging.googleapis.com/trace']) ??
      extractGcpTraceId(attrs?.['logging.googleapis.com/trace']);
    if (gcpTrace !== undefined) {
      return gcpTrace;
    }
  }

  const streamCandidate =
    asNonEmptyString(stream['trace_id']) ??
    asNonEmptyString(stream['traceId']) ??
    asNonEmptyString(stream['traceid']);
  return streamCandidate !== undefined
    ? normalizeTraceIdCandidate(streamCandidate)
    : undefined;
}

function extractSpanId(
  parsed: Record<string, unknown> | undefined,
  stream: Readonly<Record<string, string>>,
): string | undefined {
  if (parsed !== undefined) {
    const attrs = isPlainRecord(parsed['attributes'])
      ? parsed['attributes']
      : undefined;
    const candidates: unknown[] = [
      parsed['spanId'],
      parsed['span_id'],
      parsed['spanid'],
      attrs?.['spanId'],
      attrs?.['span_id'],
      attrs?.['spanid'],
    ];
    for (const candidate of candidates) {
      const str = asNonEmptyString(candidate);
      if (str !== undefined) {
        return str.toLowerCase();
      }
    }
  }

  const streamCandidate =
    asNonEmptyString(stream['span_id']) ??
    asNonEmptyString(stream['spanId']) ??
    asNonEmptyString(stream['spanid']);
  return streamCandidate !== undefined
    ? streamCandidate.toLowerCase()
    : undefined;
}

/**
 * OTLP ingestion turns `db.operation` into `db_operation`. These namespaces get
 * their first dot back, so the rules and replay checks see them.
 */
const OTLP_NAMESPACE_RE =
  /^(action|code|db|egress|email|error|exception|faas|flag|graphql|http|log|messaging|rpc)[._](.+)$/;
const OTLP_ALIASES: Readonly<Record<string, string>> = {
  db_operation_name: 'db.operation.name',
  http_request_method: 'http.request.method',
};

function copyMappedAttributes(
  source: Readonly<Record<string, unknown>>,
  target: Record<string, unknown>,
  skipKeys?: ReadonlySet<string>,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      continue;
    }
    if (skipKeys !== undefined && skipKeys.has(key)) {
      continue;
    }
    if (key === 'service_name') {
      if (target['service.name'] === undefined) {
        target['service.name'] = value;
      }
      continue;
    }
    if (key === 'severity_text' || key === 'severityText') {
      if (target['severity'] === undefined) {
        target['severity'] = normalizeSeverity(value);
      }
      continue;
    }
    const namespaced = OTLP_NAMESPACE_RE.exec(key);
    if (namespaced === null) {
      target[key] = value;
      continue;
    }
    const dotted = OTLP_ALIASES[key] ?? `${namespaced[1]!}.${namespaced[2]!}`;
    // Sources that disagree leave the value unknown; neither one wins.
    const earlier = target[dotted];
    target[dotted] =
      earlier === undefined || String(earlier) === String(value) ? value : '[masked]';
  }
}

function canonicalStreamKey(stream: Readonly<Record<string, string>>): string {
  const keys = Object.keys(stream).sort(compareUtf16);
  return keys.map((k) => `${k}=${stream[k] ?? ''}`).join('\u0001');
}

function makeDeterministicLogId(
  tsNs: string,
  streamKey: string,
  line: string,
  masker: SessionMasker,
): string {
  const fp = masker.fingerprintValue(
    'logId',
    `${tsNs}\u0000${streamKey}\u0000${line}`,
  );
  const digest =
    fp !== undefined ? fp.replace(/^hmac-sha256:/, '').slice(0, 16) : '0';
  return `loki-${tsNs}-${digest}`;
}

/** True for a `[timestamp, line]` pair the parser can read. */
function isLogEntry(entry: unknown): boolean {
  return (
    Array.isArray(entry) &&
    typeof entry[0] === 'string' &&
    entry[0].trim().length > 0 &&
    typeof entry[1] === 'string'
  );
}

/**
 * Parse a raw Grafana Loki `/loki/api/v1/query_range` JSON response into
 * masked, deterministically ordered `TelemetryLog[]`.
 *
 * Every log line and attribute dictionary is scrubbed at the ingestion
 * boundary through `masker.maskLog(...)` so raw PII never escapes the adapter.
 */
export function parseLokiQueryRange(
  rawJson: unknown,
  masker: SessionMasker,
): TelemetryLog[] {
  if (!isPlainRecord(rawJson)) {
    return [];
  }
  if (rawJson['status'] === 'error') {
    const errMsg = sanitizeErrorSnippet(
      asNonEmptyString(rawJson['error']) ?? 'Unknown Loki error',
    );
    throw new Error(`Loki query returned error: ${errMsg}`);
  }
  const data = rawJson['data'];
  if (!isPlainRecord(data) || !Array.isArray(data['result'])) {
    return [];
  }

  const parsedLogs: TelemetryLog[] = [];
  const seenLogIds = new Set<string>();

  for (const streamEntry of data['result']) {
    if (!isPlainRecord(streamEntry)) {
      continue;
    }

    const streamLabels = createNullRecord<string>();
    if (isPlainRecord(streamEntry['stream'])) {
      for (const [k, v] of Object.entries(streamEntry['stream'])) {
        if (!UNSAFE_OBJECT_KEYS.has(k) && typeof v === 'string') {
          streamLabels[k] = v;
        }
      }
    }

    const values = streamEntry['values'];
    if (!Array.isArray(values)) {
      continue;
    }

    const streamKey = canonicalStreamKey(streamLabels);

    for (const tuple of values) {
      if (!Array.isArray(tuple) || tuple.length < 2) {
        continue;
      }
      const rawTs: unknown = tuple[0];
      const rawLine: unknown = tuple[1];
      if (typeof rawTs !== 'string' || typeof rawLine !== 'string') {
        continue;
      }
      const trimmedTs = rawTs.trim();
      if (trimmedTs.length === 0) {
        continue;
      }
      const tsNs = normalizeNanoString(trimmedTs);

      let parsedLine: Record<string, unknown> | undefined;
      try {
        const candidate: unknown = JSON.parse(rawLine);
        if (isPlainRecord(candidate)) {
          parsedLine = candidate;
        }
      } catch {
        parsedLine = undefined;
      }

      const traceId = extractTraceId(parsedLine, streamLabels);
      const spanId = extractSpanId(parsedLine, streamLabels);

      const parsedAttrs =
        parsedLine !== undefined && isPlainRecord(parsedLine['attributes'])
          ? parsedLine['attributes']
          : undefined;
      const severity = normalizeSeverity(
        parsedLine?.['severity'] ??
          parsedLine?.['severity_text'] ??
          parsedLine?.['severityText'] ??
          parsedLine?.['level'] ??
          parsedAttrs?.['severity'] ??
          parsedAttrs?.['level'] ??
          streamLabels['severity'] ??
          streamLabels['severity_text'] ??
          streamLabels['level'] ??
          streamLabels['detected_level'],
      );

      const rawAttributes = createNullRecord();
      copyMappedAttributes(streamLabels, rawAttributes);

      if (parsedLine !== undefined) {
        if (isPlainRecord(parsedLine['resources'])) {
          copyMappedAttributes(parsedLine['resources'], rawAttributes);
        }
        if (parsedAttrs !== undefined) {
          copyMappedAttributes(parsedAttrs, rawAttributes);
        }
        copyMappedAttributes(
          parsedLine,
          rawAttributes,
          new Set(['attributes', 'resources']),
        );
      }

      // Normalize severity attribute after mapping raw fields.
      rawAttributes['severity'] = severity;

      const rawBody: unknown =
        parsedLine !== undefined
          ? (parsedLine['message'] ??
            parsedLine['msg'] ??
            parsedLine['body'] ??
            rawLine)
          : rawLine;

      const logId = makeDeterministicLogId(tsNs, streamKey, rawLine, masker);
      if (seenLogIds.has(logId)) {
        continue;
      }
      seenLogIds.add(logId);

      const rawLog: RawTelemetryLog = {
        logId,
        ...(traceId !== undefined ? { traceId } : {}),
        ...(spanId !== undefined ? { spanId } : {}),
        timestampUnixNano: tsNs,
        severity,
        body: rawBody,
        attributes: rawAttributes,
      };

      parsedLogs.push(masker.maskLog(rawLog));
    }
  }

  parsedLogs.sort(
    (a, b) =>
      compareNano(a.timestampUnixNano, b.timestampUnixNano) ||
      compareUtf16(a.logId, b.logId),
  );

  return parsedLogs;
}

/**
 * Construct a Grafana Loki adapter that queries local/remote Loki HTTP APIs and
 * masks all returned logs through `config.masker`.
 */
export function createLokiAdapter(config: LokiAdapterConfig): LokiAdapter {
  const baseUrl = validateBaseUrl(config.baseUrl ?? DEFAULT_LOKI_BASE_URL);
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Loki timeoutMs must be a finite positive number');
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

  async function queryRange(
    logql: string,
    opts?: LokiQueryOptions,
  ): Promise<TelemetryLog[]> {
    if (logql.trim().length === 0) {
      throw new Error('Loki queryRange requires a non-empty LogQL query');
    }

    const params = new URLSearchParams();
    params.set('query', logql);
    if (opts?.limit !== undefined) {
      if (
        !Number.isFinite(opts.limit) ||
        !Number.isInteger(opts.limit) ||
        opts.limit <= 0
      ) {
        throw new Error('Loki queryRange limit must be a positive integer');
      }
      params.set('limit', String(opts.limit));
    }
    if (opts?.startUnixNano !== undefined) {
      if (!NANO_DIGITS_RE.test(opts.startUnixNano.trim())) {
        throw new Error(
          'Loki queryRange startUnixNano must be a non-negative integer nanosecond string',
        );
      }
      params.set('start', opts.startUnixNano.trim());
    }
    if (opts?.endUnixNano !== undefined) {
      if (!NANO_DIGITS_RE.test(opts.endUnixNano.trim())) {
        throw new Error(
          'Loki queryRange endUnixNano must be a non-negative integer nanosecond string',
        );
      }
      params.set('end', opts.endUnixNano.trim());
    }
    if (opts?.direction !== undefined) {
      params.set('direction', opts.direction);
    }

    const url = `${baseUrl}/loki/api/v1/query_range?${params.toString()}`;
    const response = await fetchFn(url, buildRequestInit());
    if (!response.ok) {
      const snippet = await readSanitizedErrorSnippet(response);
      throw new Error(
        `Loki query_range failed with HTTP ${String(response.status)}${snippet.length > 0 ? `: ${snippet}` : ''}`,
      );
    }

    const rawJson = await readBoundedJson(response);
    const logs = parseLokiQueryRange(rawJson, masker);
    // An answer with no result list is a failure, not "there are no logs".
    const data = isPlainRecord(rawJson) ? rawJson['data'] : undefined;
    const streams = isPlainRecord(data) ? data['result'] : undefined;
    if (!Array.isArray(streams)) {
      throw new Error('Loki query_range answer has no result list');
    }
    let lines = 0;
    let malformed = false;
    for (const stream of streams) {
      const values: unknown = isPlainRecord(stream) ? stream['values'] : undefined;
      if (!Array.isArray(values)) {
        malformed = true;
        continue;
      }
      lines += values.length;
      malformed ||= !values.every(isLogEntry);
    }
    if (malformed || (opts?.limit !== undefined && lines >= opts.limit)) {
      opts?.onIncomplete?.();
    }
    return logs;
  }

  async function queryLogsByTraceId(
    traceId: string,
    opts?: LokiQueryOptions,
  ): Promise<TelemetryLog[]> {
    if (!SAFE_HEX_TRACE_ID_RE.test(traceId)) {
      throw new Error(
        'Invalid traceId for Loki query: expected 16-32 hexadecimal characters',
      );
    }
    const safeHexTraceId = traceId.toLowerCase();
    // The id is either in the line, or, after OTLP ingestion, only in
    // structured metadata. A line filter does not see the latter.
    const selector = '{service_name=~".+"}';
    const byId = new Map<string, TelemetryLog>();
    for (const logql of [
      `${selector} |~ "(?i)${safeHexTraceId}"`,
      // A label filter names one label, so each spelling is its own query.
      ...['trace_id', 'traceID', 'traceid'].map(
        (label) => `${selector} | ${label}=~"(?i)${safeHexTraceId}"`,
      ),
    ]) {
      for (const log of await queryRange(logql, opts)) byId.set(log.logId, log);
    }
    return [...byId.values()]
      .filter((log) => log.traceId === undefined || log.traceId === safeHexTraceId)
      .sort(
        (a, b) =>
          compareNano(a.timestampUnixNano, b.timestampUnixNano) ||
          compareUtf16(a.logId, b.logId),
      );
  }

  return Object.freeze({
    checkReady,
    queryRange,
    queryLogsByTraceId,
  });
}
