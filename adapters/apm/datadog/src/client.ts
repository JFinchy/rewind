import type { NormalizedTrace, ReplayPayloadMeta } from '@rewind/core-model';
import type { RawTelemetrySpan, SessionMasker } from '@rewind/masker';

const DEFAULT_DATADOG_SITE: DatadogSite = 'datadoghq.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_FETCH_FROM = 'now-24h';
const DEFAULT_SEARCH_FROM = 'now-1h';
const DEFAULT_TIME_TO = 'now';
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;
const MAX_FETCH_SPAN_LIMIT = 1000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_FLATTEN_DEPTH = 16;

const DATADOG_TRACE_ID_RE = /^[0-9a-f]{1,32}$/i;
const DATADOG_SPAN_ID_RE = /^[0-9a-f]{1,32}$/i;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
]);
const ALL_ZERO_ID_RE = /^0+$/;
const NANO_DIGITS_RE = /^\d+$/;
const ISO_8601_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_SERVICE_TOKEN_RE = /^[^\s\u0000-\u001f\u007f="'\\():*]+$/;

const UNSAFE_OBJECT_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const DATADOG_ENVELOPE_KEYS = new Set<string>([
  'trace_id',
  'span_id',
  'parent_id',
  'resource_name',
  'operation_name',
  'service',
  'start_timestamp',
  'end_timestamp',
  'start',
  'end',
  'duration',
  'status',
  'status_message',
  'error',
  'tags',
  'custom',
]);

/** Supported Datadog regional API domains permitted by the site allowlist. */
export type DatadogSite =
  | 'datadoghq.com'
  | 'us3.datadoghq.com'
  | 'us5.datadoghq.com'
  | 'datadoghq.eu'
  | 'ap1.datadoghq.com'
  | 'ddog-gov.com';

/** Strict allowlist of official Datadog site domains to prevent SSRF via `site`. */
export const ALLOWED_DATADOG_SITES: ReadonlySet<string> = new Set<DatadogSite>([
  'datadoghq.com',
  'us3.datadoghq.com',
  'us5.datadoghq.com',
  'datadoghq.eu',
  'ap1.datadoghq.com',
  'ddog-gov.com',
]);

/** Configuration options for creating a read-only Datadog APM trace adapter. */
export interface DatadogAdapterConfig {
  readonly apiKey: string;
  readonly appKey: string;
  readonly site?: DatadogSite;
  readonly baseUrl?: string;
  readonly masker: SessionMasker;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** Query parameters for Datadog `POST /api/v2/spans/events/search` trace lookups. */
export interface DatadogSearchParams {
  readonly service?: string;
  readonly query?: string;
  readonly limit?: number;
  readonly from?: string;
  readonly to?: string;
}

/** Options for parsing or fetching a Datadog span trace bundle. */
export interface DatadogTraceOptions {
  readonly traceId?: string;
  readonly commitSha?: string;
  readonly payloadMeta?: ReplayPayloadMeta;
  readonly from?: string;
  readonly to?: string;
}

/** Sanitized trace summary returned by `searchTraces` without raw PII or custom bags. */
export interface DatadogTraceSummary {
  readonly traceId: string;
  readonly service?: string;
  readonly resourceName?: string;
  readonly spanName?: string;
  readonly startTimeUnixNano?: string;
  readonly durationMs?: number;
  readonly status?: 'unset' | 'ok' | 'error';
}

/** Read-only Datadog APM trace query client. */
export interface DatadogAdapter {
  checkReady(): Promise<boolean>;
  fetchTrace(
    traceId: string,
    opts?: Omit<DatadogTraceOptions, 'traceId'>,
  ): Promise<NormalizedTrace>;
  searchTraces(params?: DatadogSearchParams): Promise<DatadogTraceSummary[]>;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeAttributeKey(key: string): boolean {
  if (key.length === 0 || UNSAFE_OBJECT_KEYS.has(key)) {
    return false;
  }
  const segments = key.split('.');
  for (const segment of segments) {
    if (UNSAFE_OBJECT_KEYS.has(segment)) {
      return false;
    }
  }
  return true;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateCredential(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    CONTROL_CHAR_RE.test(value)
  ) {
    throw new Error(
      `Invalid Datadog ${label}: must be a non-empty string without control characters`,
    );
  }
  return value.trim();
}

function buildSecretScrubber(secrets: readonly string[]): (text: string) => string {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (secret.length > 0) {
      variants.add(secret);
      const encoded = encodeURIComponent(secret);
      if (encoded.length > 0) {
        variants.add(encoded);
      }
    }
  }
  const ordered = Array.from(variants).sort((a, b) => b.length - a.length);
  return (text: string): string => {
    let scrubbed = text;
    for (const token of ordered) {
      if (scrubbed.includes(token)) {
        scrubbed = scrubbed.split(token).join('[redacted]');
      }
    }
    return scrubbed;
  };
}

function scrubUnknownSecrets(
  value: unknown,
  scrub: (text: string) => string,
  depth = 0,
): unknown {
  if (typeof value === 'string') {
    return scrub(value);
  }
  if (depth >= MAX_FLATTEN_DEPTH || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubUnknownSecrets(item, scrub, depth + 1));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const result = createNullRecord();
  for (const [k, v] of Object.entries(value)) {
    if (!isSafeAttributeKey(k)) {
      continue;
    }
    result[k] = scrubUnknownSecrets(v, scrub, depth + 1);
  }
  return result;
}

function validateBaseUrl(
  rawUrl: string,
  scrub: (text: string) => string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(scrub(`Invalid Datadog baseUrl: "${rawUrl}"`));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported Datadog baseUrl protocol "${parsed.protocol}"; expected http: or https:`,
    );
  }
  if (
    parsed.protocol === 'http:' &&
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new Error(
      'Invalid Datadog baseUrl: http: is only permitted for loopback hosts (127.0.0.1, localhost, ::1); use https:',
    );
  }
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error(
      'Invalid Datadog baseUrl: credentials, query strings, and fragments are not permitted',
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
        `Datadog HTTP response (${String(declaredBytes)} bytes) exceeds ${String(maxBytes)} byte limit`,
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
              `Datadog HTTP response exceeded ${String(maxBytes)} byte limit`,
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
      `Datadog HTTP response exceeded ${String(maxBytes)} byte limit`,
    );
  }
  return text;
}

async function readBoundedJson(
  response: Response,
  scrub: (text: string) => string,
): Promise<unknown> {
  let text: string;
  try {
    text = await readBoundedText(response, MAX_RESPONSE_BYTES);
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Datadog HTTP response read failed';
    throw new Error(scrub(msg));
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error('Datadog HTTP response contained invalid JSON');
    }
    const msg =
      err instanceof Error ? err.message : 'Datadog HTTP response JSON parse failed';
    throw new Error(scrub(msg));
  }
}

async function readSanitizedErrorSnippet(
  response: Response,
  scrub: (text: string) => string,
): Promise<string> {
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
      return sanitizeErrorSnippet(scrub(new TextDecoder().decode(merged)));
    }
    const text = await response.text();
    return sanitizeErrorSnippet(scrub(text));
  } catch {
    return '';
  }
}

function normalizeDatadogTraceId(value: unknown): string | undefined {
  const raw = asNonEmptyString(value);
  if (raw === undefined || !DATADOG_TRACE_ID_RE.test(raw)) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  return ALL_ZERO_ID_RE.test(lower) ? undefined : lower;
}

function normalizeDatadogSpanId(value: unknown): string | undefined {
  const raw = asNonEmptyString(value);
  if (raw === undefined || !DATADOG_SPAN_ID_RE.test(raw)) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  return ALL_ZERO_ID_RE.test(lower) ? undefined : lower;
}

/**
 * Parse an ISO-8601 timestamp (preserving up to nanosecond fractional digits)
 * or an integer nanosecond string/number into a non-negative Unix nanosecond string.
 */
function parseTimestampToUnixNano(value: unknown): string {
  if (typeof value === 'bigint') {
    return value >= 0n ? value.toString() : '0';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0
      ? BigInt(Math.trunc(value)).toString()
      : '0';
  }
  if (typeof value !== 'string') {
    return '0';
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return '0';
  }
  if (NANO_DIGITS_RE.test(trimmed)) {
    return BigInt(trimmed).toString();
  }

  const match = ISO_8601_RE.exec(trimmed);
  if (match === null) {
    return '0';
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracDigits = match[7] ?? '';
  const tz = match[8] ?? 'Z';

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return '0';
  }

  const utcDate = new Date(
    Date.UTC(year, month - 1, day, hour, minute, second, 0),
  );
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day ||
    utcDate.getUTCHours() !== hour ||
    utcDate.getUTCMinutes() !== minute ||
    utcDate.getUTCSeconds() !== second
  ) {
    return '0';
  }

  let offsetMs = 0;
  if (tz.toUpperCase() !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const digits = tz.slice(1).replace(':', '');
    const tzHours = Number(digits.slice(0, 2));
    const tzMinutes = Number(digits.slice(2, 4));
    if (tzHours > 23 || tzMinutes > 59) {
      return '0';
    }
    offsetMs = sign * (tzHours * 60 + tzMinutes) * 60_000;
  }

  const baseMs = BigInt(utcDate.getTime() - offsetMs);
  const nanoPart = BigInt(fracDigits.slice(0, 9).padEnd(9, '0'));
  const totalNano = baseMs * 1_000_000n + nanoPart;
  return totalNano >= 0n ? totalNano.toString() : '0';
}

function resolveEndTimeUnixNano(
  attrs: Record<string, unknown>,
  startNano: string,
): string {
  const explicitEnd = attrs['end_timestamp'] ?? attrs['end'];
  if (explicitEnd !== undefined && explicitEnd !== null) {
    return parseTimestampToUnixNano(explicitEnd);
  }
  const rawDuration = attrs['duration'];
  if (
    typeof rawDuration === 'number' &&
    Number.isFinite(rawDuration) &&
    rawDuration >= 0 &&
    NANO_DIGITS_RE.test(startNano)
  ) {
    return (BigInt(startNano) + BigInt(Math.trunc(rawDuration))).toString();
  }
  if (
    typeof rawDuration === 'string' &&
    NANO_DIGITS_RE.test(rawDuration.trim()) &&
    NANO_DIGITS_RE.test(startNano)
  ) {
    return (BigInt(startNano) + BigInt(rawDuration.trim())).toString();
  }
  return '0';
}

function mapDatadogStatus(
  attrs: Record<string, unknown>,
): 'unset' | 'ok' | 'error' {
  const errFlag = attrs['error'];
  if (
    errFlag === 1 ||
    errFlag === true ||
    errFlag === '1' ||
    errFlag === 'true'
  ) {
    return 'error';
  }
  const status = asNonEmptyString(attrs['status'])?.toLowerCase();
  if (status === 'error' || status === 'err') {
    return 'error';
  }
  if (status === 'ok') {
    return 'ok';
  }
  return 'unset';
}

function flattenObjectInto(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  prefix: string,
  depth = 0,
): void {
  if (depth >= MAX_FLATTEN_DEPTH) {
    return;
  }
  const keys = Object.keys(source).sort(compareUtf16);
  for (const key of keys) {
    if (!isSafeAttributeKey(key)) {
      continue;
    }
    const fullKey = prefix.length > 0 ? `${prefix}.${key}` : key;
    if (!isSafeAttributeKey(fullKey)) {
      continue;
    }
    const value = source[key];
    if (value === undefined) {
      continue;
    }
    if (isPlainRecord(value)) {
      flattenObjectInto(value, target, fullKey, depth + 1);
    } else {
      target[fullKey] = value;
    }
  }
}

function parseDatadogTagsInto(
  rawTags: unknown,
  target: Record<string, unknown>,
): void {
  if (Array.isArray(rawTags)) {
    for (const item of rawTags) {
      if (typeof item !== 'string') {
        continue;
      }
      const colonIdx = item.indexOf(':');
      if (colonIdx > 0) {
        const key = item.slice(0, colonIdx).trim();
        const val = item.slice(colonIdx + 1);
        if (isSafeAttributeKey(key)) {
          target[key] = val;
        }
      } else if (colonIdx === -1) {
        const key = item.trim();
        if (isSafeAttributeKey(key)) {
          target[key] = true;
        }
      }
    }
    return;
  }
  if (isPlainRecord(rawTags)) {
    flattenObjectInto(rawTags, target, '');
  }
}

function extractSpanAttributes(
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  const merged = createNullRecord();

  const service = asNonEmptyString(attrs['service']);
  if (service !== undefined) {
    merged['service.name'] = service;
  }
  const operationName = asNonEmptyString(attrs['operation_name']);
  if (operationName !== undefined) {
    merged['operation.name'] = operationName;
  }
  const resourceName = asNonEmptyString(attrs['resource_name']);
  if (resourceName !== undefined) {
    merged['resource.name'] = resourceName;
  }

  for (const key of Object.keys(attrs).sort(compareUtf16)) {
    if (DATADOG_ENVELOPE_KEYS.has(key) || !isSafeAttributeKey(key)) {
      continue;
    }
    const val = attrs[key];
    if (val === undefined) {
      continue;
    }
    if (isPlainRecord(val)) {
      flattenObjectInto(val, merged, key);
    } else {
      merged[key] = val;
    }
  }

  if (attrs['tags'] !== undefined) {
    parseDatadogTagsInto(attrs['tags'], merged);
  }
  if (isPlainRecord(attrs['custom'])) {
    flattenObjectInto(attrs['custom'], merged, '');
  }

  return merged;
}

/**
 * Parse a Datadog Spans Search API v2 JSON payload (`data[]`) into a masked,
 * deterministically ordered `NormalizedTrace`.
 *
 * Enforces `MAX_RESPONSE_BYTES` when given a raw JSON string, refuses unsafe
 * `payloadMeta` (`revealed: true` or non-sandbox `readOnly: false`), flattens
 * `custom` and `tags` into null-prototype records skipping `__proto__`,
 * `constructor`, and `prototype`, omits conflicting `commit.sha` values, and
 * scrubs all attributes through `masker`.
 */
export function parseDatadogSpans(
  rawJson: unknown,
  masker: SessionMasker,
  opts?: DatadogTraceOptions,
): NormalizedTrace {
  const payloadMeta: ReplayPayloadMeta = opts?.payloadMeta ?? {
    revealed: false,
    readOnly: true,
    source: 'live_trace',
  };
  masker.assertSafePayloadMeta(payloadMeta);

  let parsedPayload: unknown = rawJson;
  if (typeof rawJson === 'string') {
    if (new TextEncoder().encode(rawJson).byteLength > MAX_RESPONSE_BYTES) {
      throw new Error(
        `Datadog payload exceeded ${String(MAX_RESPONSE_BYTES)} byte limit`,
      );
    }
    try {
      parsedPayload = JSON.parse(rawJson) as unknown;
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new Error('Datadog payload contained invalid JSON');
      }
      throw new Error('Datadog payload could not be parsed as JSON');
    }
  }

  const normalizedOptsTraceId =
    opts?.traceId !== undefined
      ? normalizeDatadogTraceId(opts.traceId)
      : undefined;

  const rawSpans: RawTelemetrySpan[] = [];
  const discoveredCommitShas = new Set<string>();

  const entries =
    isPlainRecord(parsedPayload) && Array.isArray(parsedPayload['data'])
      ? parsedPayload['data']
      : [];

  for (const entry of entries) {
    if (!isPlainRecord(entry) || !isPlainRecord(entry['attributes'])) {
      continue;
    }
    const attrs = entry['attributes'];

    const spanId = normalizeDatadogSpanId(attrs['span_id']);
    if (spanId === undefined) {
      continue;
    }
    const traceId =
      normalizeDatadogTraceId(attrs['trace_id']) ?? normalizedOptsTraceId;
    if (traceId === undefined) {
      continue;
    }

    const parentSpanId = normalizeDatadogSpanId(attrs['parent_id']);
    const startTimeUnixNano = parseTimestampToUnixNano(
      attrs['start_timestamp'] ?? attrs['start'],
    );
    const endTimeUnixNano = resolveEndTimeUnixNano(attrs, startTimeUnixNano);

    const mergedAttrs = extractSpanAttributes(attrs);
    const spanCommitSha =
      asNonEmptyString(mergedAttrs['commit.sha']) ??
      asNonEmptyString(mergedAttrs['vcs.commit.sha']);
    if (spanCommitSha !== undefined) {
      discoveredCommitShas.add(spanCommitSha);
    }

    const statusCode = mapDatadogStatus(attrs);
    const statusMessage = asNonEmptyString(attrs['status_message']);
    const name =
      asNonEmptyString(attrs['resource_name']) ??
      asNonEmptyString(attrs['operation_name']) ??
      '';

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
    });
  }

  rawSpans.sort(
    (a, b) =>
      compareNano(a.startTimeUnixNano, b.startTimeUnixNano) ||
      compareUtf16(a.spanId, b.spanId),
  );

  const resolvedTraceId =
    normalizedOptsTraceId ?? rawSpans[0]?.traceId ?? '';
  const discoveredCommitSha =
    discoveredCommitShas.size === 1
      ? Array.from(discoveredCommitShas)[0]
      : undefined;
  const resolvedCommitSha =
    asNonEmptyString(opts?.commitSha) ?? discoveredCommitSha;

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

function parseDatadogSearchSummaries(
  rawJson: unknown,
  scrub: (text: string) => string,
): DatadogTraceSummary[] {
  if (!isPlainRecord(rawJson) || !Array.isArray(rawJson['data'])) {
    return [];
  }

  interface CandidateSummary {
    readonly summary: DatadogTraceSummary;
    readonly isRoot: boolean;
  }

  const byTraceId = new Map<string, CandidateSummary>();

  for (const entry of rawJson['data']) {
    if (!isPlainRecord(entry) || !isPlainRecord(entry['attributes'])) {
      continue;
    }
    const attrs = entry['attributes'];
    const traceId = normalizeDatadogTraceId(attrs['trace_id']);
    if (traceId === undefined) {
      continue;
    }

    const parentSpanId = normalizeDatadogSpanId(attrs['parent_id']);
    const isRoot = parentSpanId === undefined;
    const service = asNonEmptyString(attrs['service']);
    const resourceName = asNonEmptyString(attrs['resource_name']);
    const spanName =
      resourceName ?? asNonEmptyString(attrs['operation_name']);
    const startRaw = attrs['start_timestamp'] ?? attrs['start'];
    const startTimeUnixNano =
      startRaw !== undefined ? parseTimestampToUnixNano(startRaw) : undefined;
    const endTimeUnixNano =
      startTimeUnixNano !== undefined
        ? resolveEndTimeUnixNano(attrs, startTimeUnixNano)
        : undefined;

    let durationMs: number | undefined;
    if (
      startTimeUnixNano !== undefined &&
      endTimeUnixNano !== undefined &&
      NANO_DIGITS_RE.test(startTimeUnixNano) &&
      NANO_DIGITS_RE.test(endTimeUnixNano)
    ) {
      const diff = BigInt(endTimeUnixNano) - BigInt(startTimeUnixNano);
      if (diff >= 0n) {
        const ms = Number(diff) / 1_000_000;
        if (Number.isFinite(ms)) {
          durationMs = ms;
        }
      }
    } else if (
      typeof attrs['duration'] === 'number' &&
      Number.isFinite(attrs['duration']) &&
      attrs['duration'] >= 0
    ) {
      durationMs = attrs['duration'] / 1_000_000;
    }

    const status = mapDatadogStatus(attrs);
    const summary: DatadogTraceSummary = {
      traceId: scrub(traceId),
      ...(service !== undefined
        ? { service: sanitizeErrorSnippet(scrub(service)) }
        : {}),
      ...(resourceName !== undefined
        ? { resourceName: sanitizeErrorSnippet(scrub(resourceName)) }
        : {}),
      ...(spanName !== undefined
        ? { spanName: sanitizeErrorSnippet(scrub(spanName)) }
        : {}),
      ...(startTimeUnixNano !== undefined ? { startTimeUnixNano } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      status,
    };

    const existing = byTraceId.get(traceId);
    if (existing === undefined || (!existing.isRoot && isRoot)) {
      byTraceId.set(traceId, { summary, isRoot });
    }
  }

  return Array.from(byTraceId.values()).map((item) => item.summary);
}

function validateTimeToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`Invalid Datadog ${label} time expression`);
  }
  return trimmed;
}

/**
 * Construct a read-only Datadog APM adapter that validates site/baseUrl config,
 * never leaks `apiKey` or `appKey`, and masks all returned trace telemetry
 * through `config.masker`.
 */
export function createDatadogAdapter(
  config: DatadogAdapterConfig,
): DatadogAdapter {
  const apiKey = validateCredential(config.apiKey, 'apiKey');
  const appKey = validateCredential(config.appKey, 'appKey');
  const scrub = buildSecretScrubber([apiKey, appKey]);

  if (config.site !== undefined) {
    if (
      typeof config.site !== 'string' ||
      !ALLOWED_DATADOG_SITES.has(config.site)
    ) {
      throw new Error(
        'Invalid Datadog site: must be an allowed Datadog site domain',
      );
    }
  }

  const baseUrl =
    config.baseUrl !== undefined
      ? validateBaseUrl(config.baseUrl, scrub)
      : `https://api.${config.site ?? DEFAULT_DATADOG_SITE}`;

  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Datadog timeoutMs must be a finite positive number');
  }
  const { masker } = config;

  function buildAuthHeaders(includeJsonBody: boolean): Record<string, string> {
    return {
      'DD-API-KEY': apiKey,
      'DD-APPLICATION-KEY': appKey,
      Accept: 'application/json',
      ...(includeJsonBody ? { 'Content-Type': 'application/json' } : {}),
    };
  }

  async function safeFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchFn(url, { ...init, redirect: 'error' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Datadog request failed';
      throw new Error(scrub(msg));
    }
  }

  async function checkReady(): Promise<boolean> {
    try {
      const response = await safeFetch(`${baseUrl}/api/v1/validate`, {
        method: 'GET',
        headers: buildAuthHeaders(false),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => undefined);
        return false;
      }
      const text = await readBoundedText(response, 64 * 1024);
      if (text.trim().length === 0) {
        return true;
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        if (isPlainRecord(parsed) && typeof parsed['valid'] === 'boolean') {
          return parsed['valid'];
        }
      } catch {
        // Non-JSON 2xx response still indicates endpoint readiness.
      }
      return true;
    } catch {
      return false;
    }
  }

  async function fetchTrace(
    traceId: string,
    opts?: Omit<DatadogTraceOptions, 'traceId'>,
  ): Promise<NormalizedTrace> {
    if (opts?.payloadMeta !== undefined) {
      masker.assertSafePayloadMeta(opts.payloadMeta);
    }
    if (
      typeof traceId !== 'string' ||
      !DATADOG_TRACE_ID_RE.test(traceId) ||
      ALL_ZERO_ID_RE.test(traceId)
    ) {
      throw new Error(
        'Invalid traceId for Datadog fetchTrace: expected 1 to 32 non-zero hexadecimal/decimal characters',
      );
    }
    const normalizedTraceId = traceId.toLowerCase();
    const from =
      opts?.from !== undefined
        ? validateTimeToken(opts.from, 'from')
        : DEFAULT_FETCH_FROM;
    const to =
      opts?.to !== undefined
        ? validateTimeToken(opts.to, 'to')
        : DEFAULT_TIME_TO;

    const body = JSON.stringify({
      data: {
        type: 'search_request',
        attributes: {
          filter: {
            query: `trace_id:${normalizedTraceId}`,
            from,
            to,
          },
          page: {
            limit: MAX_FETCH_SPAN_LIMIT,
          },
          sort: 'timestamp',
        },
      },
    });

    const response = await safeFetch(`${baseUrl}/api/v2/spans/events/search`, {
      method: 'POST',
      headers: buildAuthHeaders(true),
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const snippet = await readSanitizedErrorSnippet(response, scrub);
      throw new Error(
        scrub(
          `Datadog fetchTrace(${normalizedTraceId}) failed with HTTP ${String(response.status)}${snippet.length > 0 ? `: ${snippet}` : ''}`,
        ),
      );
    }

    const rawJson = await readBoundedJson(response, scrub);
    const scrubbedJson = scrubUnknownSecrets(rawJson, scrub);
    return parseDatadogSpans(scrubbedJson, masker, {
      traceId: normalizedTraceId,
      ...(opts?.commitSha !== undefined
        ? { commitSha: scrub(opts.commitSha) }
        : {}),
      ...(opts?.payloadMeta !== undefined
        ? { payloadMeta: opts.payloadMeta }
        : {}),
    });
  }

  async function searchTraces(
    params?: DatadogSearchParams,
  ): Promise<DatadogTraceSummary[]> {
    let limit = DEFAULT_SEARCH_LIMIT;
    if (params?.limit !== undefined) {
      if (
        typeof params.limit !== 'number' ||
        !Number.isFinite(params.limit) ||
        !Number.isInteger(params.limit) ||
        params.limit < 1 ||
        params.limit > MAX_SEARCH_LIMIT
      ) {
        throw new Error(
          `Datadog searchTraces limit must be an integer between 1 and ${String(MAX_SEARCH_LIMIT)}`,
        );
      }
      limit = params.limit;
    }

    const queryParts: string[] = [];
    if (params?.service !== undefined) {
      if (
        typeof params.service !== 'string' ||
        !SAFE_SERVICE_TOKEN_RE.test(params.service)
      ) {
        throw new Error('Invalid Datadog search service token');
      }
      queryParts.push(`service:${params.service}`);
    }
    if (params?.query !== undefined) {
      if (
        typeof params.query !== 'string' ||
        params.query.trim().length === 0 ||
        CONTROL_CHAR_RE.test(params.query)
      ) {
        throw new Error('Invalid Datadog search query');
      }
      queryParts.push(params.query.trim());
    }

    const from =
      params?.from !== undefined
        ? validateTimeToken(params.from, 'from')
        : DEFAULT_SEARCH_FROM;
    const to =
      params?.to !== undefined
        ? validateTimeToken(params.to, 'to')
        : DEFAULT_TIME_TO;

    const body = JSON.stringify({
      data: {
        type: 'search_request',
        attributes: {
          filter: {
            query: queryParts.length > 0 ? queryParts.join(' ') : '*',
            from,
            to,
          },
          page: {
            limit,
          },
          sort: '-timestamp',
        },
      },
    });

    const response = await safeFetch(`${baseUrl}/api/v2/spans/events/search`, {
      method: 'POST',
      headers: buildAuthHeaders(true),
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const snippet = await readSanitizedErrorSnippet(response, scrub);
      throw new Error(
        scrub(
          `Datadog searchTraces failed with HTTP ${String(response.status)}${snippet.length > 0 ? `: ${snippet}` : ''}`,
        ),
      );
    }

    const rawJson = await readBoundedJson(response, scrub);
    return parseDatadogSearchSummaries(rawJson, scrub);
  }

  return Object.freeze({
    checkReady,
    fetchTrace,
    searchTraces,
  });
}
