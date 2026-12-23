import fsPromises from 'node:fs/promises';
import type {
  NormalizedTrace,
  ReplayPayloadMeta,
  TelemetryLog,
} from '@rewind/core-model';
import type {
  RawTelemetryLog,
  RawTelemetrySpan,
  SessionMasker,
} from '@rewind/masker';

/** Maximum OTLP JSON/JSONL file or payload size accepted (16 MiB). */
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

const SAFE_HEX_ID_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i;
const BASE64_OR_URL_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const ALL_ZERO_ID_RE = /^0+$/;
const NANO_DIGITS_RE = /^\d+$/;
const UNSAFE_OBJECT_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

/** Options for parsing an OTLP JSON or JSONL payload. */
export interface OtlpFileParseOptions {
  readonly traceId?: string;
  readonly commitSha?: string;
  readonly payloadMeta?: ReplayPayloadMeta;
}

/** Configuration options for creating an OTLP file adapter. */
export interface OtlpFileAdapterConfig {
  readonly masker: SessionMasker;
  readonly maxFileBytes?: number;
}

/** Result of loading and masking an OTLP JSON or JSONL capture. */
export interface OtlpFileLoadResult {
  readonly traces: readonly NormalizedTrace[];
  readonly orphanLogs: readonly TelemetryLog[];
  readonly spanCount: number;
  readonly logCount: number;
}

/** Local OTLP JSON / JSONL file ingestion adapter. */
export interface OtlpFileAdapter {
  loadFile(
    filePath: string,
    opts?: OtlpFileParseOptions,
  ): Promise<OtlpFileLoadResult>;
  parseJson(
    rawJson: unknown,
    opts?: OtlpFileParseOptions,
  ): OtlpFileLoadResult;
  parseJsonl(
    rawText: string,
    opts?: OtlpFileParseOptions,
  ): OtlpFileLoadResult;
}

interface TraceGroupAccumulator {
  readonly spans: RawTelemetrySpan[];
  readonly logs: RawTelemetryLog[];
  readonly commitShas: Set<string>;
}

interface OtlpAccumulator {
  readonly groups: Map<string, TraceGroupAccumulator>;
  readonly orphanLogs: RawTelemetryLog[];
  logSequence: number;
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

function normalizeOtlpSeverity(
  severityNumber: unknown,
  severityText: unknown,
): 'debug' | 'info' | 'warn' | 'error' {
  if (typeof severityNumber === 'number' && Number.isFinite(severityNumber)) {
    if (severityNumber >= 17) {
      return 'error';
    }
    if (severityNumber >= 13) {
      return 'warn';
    }
    if (severityNumber >= 9) {
      return 'info';
    }
    if (severityNumber >= 1) {
      return 'debug';
    }
  }
  if (typeof severityText === 'string') {
    const lower = severityText.trim().toLowerCase();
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
  }
  return 'info';
}

function getOrCreateGroup(
  acc: OtlpAccumulator,
  traceId: string,
): TraceGroupAccumulator {
  const existing = acc.groups.get(traceId);
  if (existing !== undefined) {
    return existing;
  }
  const created: TraceGroupAccumulator = {
    spans: [],
    logs: [],
    commitShas: new Set<string>(),
  };
  acc.groups.set(traceId, created);
  return created;
}

function extractExceptionPromotion(rawEvents: unknown): {
  readonly hasException: boolean;
  readonly exceptionType?: string;
  readonly exceptionMessage?: string;
} {
  if (!Array.isArray(rawEvents)) {
    return { hasException: false };
  }
  let hasException = false;
  let exceptionType: string | undefined;
  let exceptionMessage: string | undefined;

  for (const event of rawEvents) {
    if (!isPlainRecord(event)) {
      continue;
    }
    const eventAttrs = decodeOtlpAttributes(event['attributes']);
    const candidateType = asNonEmptyString(eventAttrs['exception.type']);
    const candidateMessage = asNonEmptyString(eventAttrs['exception.message']);
    const isExceptionEvent =
      event['name'] === 'exception' ||
      candidateType !== undefined ||
      candidateMessage !== undefined;
    if (!isExceptionEvent) {
      continue;
    }
    hasException = true;
    if (exceptionType === undefined && candidateType !== undefined) {
      exceptionType = candidateType;
    }
    if (exceptionMessage === undefined && candidateMessage !== undefined) {
      exceptionMessage = candidateMessage;
    }
  }

  return {
    hasException,
    ...(exceptionType !== undefined ? { exceptionType } : {}),
    ...(exceptionMessage !== undefined ? { exceptionMessage } : {}),
  };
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

function ingestResourceSpans(
  batches: readonly unknown[],
  acc: OtlpAccumulator,
  fallbackTraceId: string | undefined,
): void {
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
        const traceId = normalizeOtlpId(rawSpan['traceId']) ?? fallbackTraceId;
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

        const exceptionInfo = extractExceptionPromotion(rawSpan['events']);
        if (
          exceptionInfo.exceptionType !== undefined &&
          mergedAttrs['error.type'] === undefined
        ) {
          mergedAttrs['error.type'] = exceptionInfo.exceptionType;
        }
        if (
          mergedAttrs['error.type'] === undefined &&
          asNonEmptyString(mergedAttrs['exception.type']) !== undefined
        ) {
          mergedAttrs['error.type'] = mergedAttrs['exception.type'];
        }

        let statusCode = mapOtlpStatusCode(rawSpan['status']);
        if (statusCode === 'unset' && exceptionInfo.hasException) {
          statusCode = 'error';
        }
        const rawStatusMessage = isPlainRecord(rawSpan['status'])
          ? asNonEmptyString(rawSpan['status']['message'])
          : undefined;
        const statusMessage =
          rawStatusMessage ?? exceptionInfo.exceptionMessage;

        const name =
          typeof rawSpan['name'] === 'string' ? rawSpan['name'] : '';

        const group = getOrCreateGroup(acc, traceId);
        if (resourceCommitSha !== undefined) {
          group.commitShas.add(resourceCommitSha);
        }
        const spanCommitSha =
          asNonEmptyString(spanAttrs['commit.sha']) ??
          asNonEmptyString(spanAttrs['vcs.commit.sha']);
        if (spanCommitSha !== undefined) {
          group.commitShas.add(spanCommitSha);
        }

        group.spans.push({
          spanId,
          ...(parentSpanId !== undefined ? { parentSpanId } : {}),
          traceId,
          name,
          startTimeUnixNano: normalizeNanoString(rawSpan['startTimeUnixNano']),
          endTimeUnixNano: normalizeNanoString(rawSpan['endTimeUnixNano']),
          attributes: mergedAttrs,
          statusCode,
          ...(statusMessage !== undefined ? { statusMessage } : {}),
          ...(rawSpan['kind'] !== undefined ? { kind: rawSpan['kind'] as string | number } : {}),
        });
        group.logs.push(...eventLogs(rawSpan['events'], traceId, spanId));
      }
    }
  }
}

function ingestResourceLogs(
  batches: readonly unknown[],
  acc: OtlpAccumulator,
  fallbackTraceId: string | undefined,
): void {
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

    const scopeContainers: unknown[] = [];
    if (Array.isArray(batch['scopeLogs'])) {
      scopeContainers.push(...batch['scopeLogs']);
    }
    if (Array.isArray(batch['instrumentationLibraryLogs'])) {
      scopeContainers.push(...batch['instrumentationLibraryLogs']);
    }

    for (const scopeEntry of scopeContainers) {
      if (
        !isPlainRecord(scopeEntry) ||
        !Array.isArray(scopeEntry['logRecords'])
      ) {
        continue;
      }

      for (const rawLog of scopeEntry['logRecords']) {
        if (!isPlainRecord(rawLog)) {
          continue;
        }
        const traceId = normalizeOtlpId(rawLog['traceId']) ?? fallbackTraceId;
        const spanId = normalizeOtlpId(rawLog['spanId']);

        const recordAttrs = decodeOtlpAttributes(rawLog['attributes']);
        const mergedAttrs = createNullRecord();
        for (const [k, v] of Object.entries(resourceAttrs)) {
          if (!UNSAFE_OBJECT_KEYS.has(k)) {
            mergedAttrs[k] = v;
          }
        }
        for (const [k, v] of Object.entries(recordAttrs)) {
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

        const primaryTimeNano =
          rawLog['timeUnixNano'] !== undefined &&
          rawLog['timeUnixNano'] !== null
            ? normalizeNanoString(rawLog['timeUnixNano'])
            : '0';
        const timeNano =
          primaryTimeNano !== '0'
            ? primaryTimeNano
            : normalizeNanoString(rawLog['observedTimeUnixNano']);
        const severity = normalizeOtlpSeverity(
          rawLog['severityNumber'],
          rawLog['severityText'] ?? mergedAttrs['severity'],
        );
        const decodedBody = decodeOtlpAnyValue(rawLog['body']);
        const body = decodedBody !== undefined ? decodedBody : '';

        acc.logSequence += 1;
        const logId = `otlp-log-${traceId ?? 'orphan'}-${timeNano}-${String(acc.logSequence)}`;

        const rawTelemetryLog: RawTelemetryLog = {
          logId,
          ...(traceId !== undefined ? { traceId } : {}),
          ...(spanId !== undefined ? { spanId } : {}),
          timestampUnixNano: timeNano,
          severity,
          body,
          attributes: mergedAttrs,
        };

        if (traceId !== undefined) {
          const group = getOrCreateGroup(acc, traceId);
          if (resourceCommitSha !== undefined) {
            group.commitShas.add(resourceCommitSha);
          }
          const logCommitSha =
            asNonEmptyString(recordAttrs['commit.sha']) ??
            asNonEmptyString(recordAttrs['vcs.commit.sha']);
          if (logCommitSha !== undefined) {
            group.commitShas.add(logCommitSha);
          }
          group.logs.push(rawTelemetryLog);
        } else {
          acc.orphanLogs.push(rawTelemetryLog);
        }
      }
    }
  }
}

function ingestOtlpObject(
  rawJson: unknown,
  acc: OtlpAccumulator,
  fallbackTraceId: string | undefined,
): void {
  if (Array.isArray(rawJson)) {
    for (const item of rawJson) {
      ingestOtlpObject(item, acc, fallbackTraceId);
    }
    return;
  }
  if (!isPlainRecord(rawJson)) {
    return;
  }
  if (Array.isArray(rawJson['resourceSpans'])) {
    ingestResourceSpans(rawJson['resourceSpans'], acc, fallbackTraceId);
  } else if (Array.isArray(rawJson['batches'])) {
    ingestResourceSpans(rawJson['batches'], acc, fallbackTraceId);
  }
  if (Array.isArray(rawJson['resourceLogs'])) {
    ingestResourceLogs(rawJson['resourceLogs'], acc, fallbackTraceId);
  }
}

function finalizeAccumulator(
  acc: OtlpAccumulator,
  masker: SessionMasker,
  payloadMeta: ReplayPayloadMeta,
  explicitCommitSha: string | undefined,
): OtlpFileLoadResult {
  const sortedTraceIds = Array.from(acc.groups.keys()).sort(compareUtf16);
  const traces: NormalizedTrace[] = [];
  let spanCount = 0;
  let logCount = 0;

  for (const traceId of sortedTraceIds) {
    const group = acc.groups.get(traceId);
    if (group === undefined) {
      continue;
    }
    group.spans.sort(
      (a, b) =>
        compareNano(a.startTimeUnixNano, b.startTimeUnixNano) ||
        compareUtf16(a.spanId, b.spanId),
    );
    group.logs.sort(
      (a, b) =>
        compareNano(a.timestampUnixNano, b.timestampUnixNano) ||
        compareUtf16(a.logId, b.logId),
    );

    const discoveredCommitSha =
      group.commitShas.size === 1
        ? Array.from(group.commitShas)[0]
        : undefined;
    const commitSha = explicitCommitSha ?? discoveredCommitSha;

    const maskedTrace = masker.maskTrace({
      traceId,
      ...(commitSha !== undefined ? { commitSha } : {}),
      spans: group.spans,
      logs: group.logs,
      payloadMeta,
    });
    traces.push(maskedTrace);
    spanCount += maskedTrace.spans.length;
    logCount += maskedTrace.logs.length;
  }

  acc.orphanLogs.sort(
    (a, b) =>
      compareNano(a.timestampUnixNano, b.timestampUnixNano) ||
      compareUtf16(a.logId, b.logId),
  );
  const maskedOrphanLogs = acc.orphanLogs.map((log) => masker.maskLog(log));
  logCount += maskedOrphanLogs.length;

  return {
    traces,
    orphanLogs: maskedOrphanLogs,
    spanCount,
    logCount,
  };
}

function resolvePayloadMeta(
  masker: SessionMasker,
  options?: OtlpFileParseOptions,
): ReplayPayloadMeta {
  const payloadMeta: ReplayPayloadMeta = options?.payloadMeta ?? {
    revealed: false,
    readOnly: true,
    source: 'live_trace',
  };
  masker.assertSafePayloadMeta(payloadMeta);
  return payloadMeta;
}

function resolveMaxBytes(maxFileBytes?: number): number {
  const limit = maxFileBytes ?? MAX_FILE_BYTES;
  if (
    !Number.isFinite(limit) ||
    !Number.isInteger(limit) ||
    limit <= 0 ||
    limit > MAX_FILE_BYTES
  ) {
    throw new Error(
      `Invalid maxFileBytes: must be a positive integer <= ${String(MAX_FILE_BYTES)}`,
    );
  }
  return limit;
}

/**
 * Parse a standard OTLP/JSON payload (`ExportTraceServiceRequest`,
 * `ExportLogsServiceRequest`, or merged `{ resourceSpans, resourceLogs }`)
 * into trace-grouped, masked `NormalizedTrace[]` and `orphanLogs`.
 */
export function parseOtlpJsonPayload(
  rawJson: unknown,
  masker: SessionMasker,
  options?: OtlpFileParseOptions,
): OtlpFileLoadResult {
  const payloadMeta = resolvePayloadMeta(masker, options);
  const fallbackTraceId =
    options?.traceId !== undefined
      ? normalizeOtlpId(options.traceId)
      : undefined;
  const explicitCommitSha = asNonEmptyString(options?.commitSha);

  const acc: OtlpAccumulator = {
    groups: new Map(),
    orphanLogs: [],
    logSequence: 0,
  };
  ingestOtlpObject(rawJson, acc, fallbackTraceId);
  return finalizeAccumulator(acc, masker, payloadMeta, explicitCommitSha);
}

/**
 * Parse newline-delimited OTLP JSONL text (as emitted by the OTel Collector
 * file exporter) into trace-grouped, masked `NormalizedTrace[]` and `orphanLogs`.
 *
 * Refuses payloads exceeding `MAX_FILE_BYTES` and strips raw line contents
 * from parse error messages so unmasked telemetry cannot leak.
 */
export function parseOtlpJsonl(
  rawText: string,
  masker: SessionMasker,
  options?: OtlpFileParseOptions,
  maxBytes = MAX_FILE_BYTES,
): OtlpFileLoadResult {
  const payloadMeta = resolvePayloadMeta(masker, options);
  const limit = resolveMaxBytes(maxBytes);
  const byteLen = Buffer.byteLength(rawText, 'utf8');
  if (byteLen > limit) {
    throw new Error(
      `OTLP JSONL payload (${String(byteLen)} bytes) exceeds ${String(limit)} byte limit`,
    );
  }

  const fallbackTraceId =
    options?.traceId !== undefined
      ? normalizeOtlpId(options.traceId)
      : undefined;
  const explicitCommitSha = asNonEmptyString(options?.commitSha);

  const acc: OtlpAccumulator = {
    groups: new Map(),
    orphanLogs: [],
    logSequence: 0,
  };

  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) {
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new Error(
        `Malformed OTLP JSONL at line ${String(i + 1)}: invalid JSON`,
      );
    }
    ingestOtlpObject(parsed, acc, fallbackTraceId);
  }

  return finalizeAccumulator(acc, masker, payloadMeta, explicitCommitSha);
}

/**
 * Load and parse an OTLP JSON or JSONL file from disk, enforcing the
 * `MAX_FILE_BYTES` size cap before reading and scrubbing all telemetry via `masker`.
 */
export async function loadOtlpFile(
  filePath: string,
  masker: SessionMasker,
  options?: OtlpFileParseOptions,
  maxBytes = MAX_FILE_BYTES,
): Promise<OtlpFileLoadResult> {
  const payloadMeta = resolvePayloadMeta(masker, options);
  const limit = resolveMaxBytes(maxBytes);

  if (
    typeof filePath !== 'string' ||
    filePath.trim().length === 0 ||
    filePath.includes('\0')
  ) {
    throw new Error('Invalid OTLP file path');
  }

  const stat = await fsPromises.stat(filePath);
  if (!stat.isFile()) {
    throw new Error('OTLP path is not a regular file');
  }
  if (stat.size > limit) {
    throw new Error(
      `OTLP file (${String(stat.size)} bytes) exceeds ${String(limit)} byte limit`,
    );
  }

  const buf = await fsPromises.readFile(filePath);
  if (buf.byteLength > limit) {
    throw new Error(
      `OTLP file (${String(buf.byteLength)} bytes) exceeds ${String(limit)} byte limit`,
    );
  }

  const text = buf.toString('utf8');
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return {
      traces: [],
      orphanLogs: [],
      spanCount: 0,
      logCount: 0,
    };
  }

  let parsedJson: unknown;
  let isSingleJson = false;
  try {
    parsedJson = JSON.parse(trimmed) as unknown;
    isSingleJson = true;
  } catch {
    isSingleJson = false;
  }

  const forwardedOpts: OtlpFileParseOptions = {
    ...(options?.traceId !== undefined ? { traceId: options.traceId } : {}),
    ...(options?.commitSha !== undefined
      ? { commitSha: options.commitSha }
      : {}),
    payloadMeta,
  };

  if (isSingleJson) {
    return parseOtlpJsonPayload(parsedJson, masker, forwardedOpts);
  }
  return parseOtlpJsonl(text, masker, forwardedOpts, limit);
}

/**
 * Construct a bound OTLP JSON/JSONL file adapter that scrubs all spans and
 * logs through `config.masker`.
 */
export function createOtlpFileAdapter(
  config: OtlpFileAdapterConfig,
): OtlpFileAdapter {
  const { masker } = config;
  const maxBytes = resolveMaxBytes(config.maxFileBytes);

  return Object.freeze({
    loadFile(
      filePath: string,
      opts?: OtlpFileParseOptions,
    ): Promise<OtlpFileLoadResult> {
      return loadOtlpFile(filePath, masker, opts, maxBytes);
    },
    parseJson(
      rawJson: unknown,
      opts?: OtlpFileParseOptions,
    ): OtlpFileLoadResult {
      return parseOtlpJsonPayload(rawJson, masker, opts);
    },
    parseJsonl(
      rawText: string,
      opts?: OtlpFileParseOptions,
    ): OtlpFileLoadResult {
      return parseOtlpJsonl(rawText, masker, opts, maxBytes);
    },
  });
}
