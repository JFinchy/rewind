import type { TelemetryLog } from '@rewind/core-model';
import type { RawTelemetryLog, SessionMasker } from '@rewind/masker';

const DEFAULT_LOKI_BASE_URL = 'http://127.0.0.1:3100';
const DEFAULT_TIMEOUT_MS = 10_000;
const SAFE_HEX_TRACE_ID_RE = /^[0-9a-f]{16,32}$/i;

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

function copyMappedAttributes(
  source: Readonly<Record<string, unknown>>,
  target: Record<string, unknown>,
  skipKeys?: ReadonlySet<string>,
): void {
  for (const [key, value] of Object.entries(source)) {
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
    if (key === 'log_prefix') {
      if (target['log.prefix'] === undefined) {
        target['log.prefix'] = value;
      }
      continue;
    }
    if (key === 'error_type') {
      if (target['error.type'] === undefined) {
        target['error.type'] = value;
      }
      continue;
    }
    target[key] = value;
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
    const errMsg = asNonEmptyString(rawJson['error']) ?? 'Unknown Loki error';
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

    const streamLabels: Record<string, string> = {};
    if (isPlainRecord(streamEntry['stream'])) {
      for (const [k, v] of Object.entries(streamEntry['stream'])) {
        if (typeof v === 'string') {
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
      const tsNs = rawTs.trim();
      if (tsNs.length === 0) {
        continue;
      }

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

      const rawAttributes: Record<string, unknown> = {};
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
      compareUtf16(a.timestampUnixNano, b.timestampUnixNano) ||
      compareUtf16(a.logId, b.logId),
  );

  return parsedLogs;
}

/**
 * Construct a Grafana Loki adapter that queries local/remote Loki HTTP APIs and
 * masks all returned logs through `config.masker`.
 */
export function createLokiAdapter(config: LokiAdapterConfig): LokiAdapter {
  const baseUrl = (config.baseUrl ?? DEFAULT_LOKI_BASE_URL).replace(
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
      params.set('limit', String(opts.limit));
    }
    if (opts?.startUnixNano !== undefined) {
      params.set('start', opts.startUnixNano);
    }
    if (opts?.endUnixNano !== undefined) {
      params.set('end', opts.endUnixNano);
    }
    if (opts?.direction !== undefined) {
      params.set('direction', opts.direction);
    }

    const url = `${baseUrl}/loki/api/v1/query_range?${params.toString()}`;
    const response = await fetchFn(url, buildRequestInit());
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Loki query_range failed with HTTP ${String(response.status)}: ${text.slice(0, 200)}`,
      );
    }

    const rawJson: unknown = await response.json();
    return parseLokiQueryRange(rawJson, masker);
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
    const logql = `{service_name=~".+"} |= "${safeHexTraceId}"`;
    return queryRange(logql, opts);
  }

  return Object.freeze({
    checkReady,
    queryRange,
    queryLogsByTraceId,
  });
}
