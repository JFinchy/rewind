import { createHmac, randomBytes } from 'node:crypto';
import {
  MASK_STATES,
  assertStepThroughPayloadSafe,
  canonicalizeJson,
  type MaskPolicy,
  type MaskState,
  type MaskedField,
  type NormalizedTrace,
  type ReplayPayloadMeta,
  type TelemetryLog,
  type TelemetrySpan,
  spanKindOf,
} from '@rewind/core-model';
import { createTextScrubber } from './scrub.js';
import {
  DEFAULT_SAFE_ALLOWLIST,
  MaskerRefusalError,
  type MaskerRefusalCode,
  type RawTelemetryLog,
  type RawTelemetrySpan,
  type RawTraceInput,
  type SessionMasker,
  type SessionMaskerOptions,
} from './types.js';

const PRE_REDACTED_LITERALS = new Set<string>([
  '[redacted]',
  '[masked]',
  '[pre-redacted]',
  '[redacted_refused]',
  '[depth]',
  '[absent]',
]);

/** Words systems write where a value was withheld or never set. */
const PLACEHOLDER_WORDS = new Set<string>([
  'absent', 'anonymized', 'censored', 'filtered', 'hidden', 'masked', 'n/a', 'na', 'nil',
  'none', 'null', 'pre-redacted', 'redacted', 'redacted_refused', 'removed', 'sanitized',
  'scrubbed', 'undefined', 'unknown', 'unset',
]);

/**
 * True for a stand-in such as `****`, `<redacted>`, `null` or an all-zero id.
 * Unrelated records share it, so it must never have a fingerprint of its own.
 */
function isPlaceholder(str: string, identifier = false): boolean {
  const trimmed = str.trim();
  if (identifier && (trimmed === '0' || trimmed === '-1')) return false;
  // `0` and `-1` are what systems send for "no id".
  if (/^(?:[*xX•·#?._]+|-+|[0-]{4,}|0|-1)$/.test(trimmed)) return true;
  const word = trimmed.replace(/^[[<({"']+|[\]>)}"']+$/g, '').trim().toLowerCase();
  return trimmed === '' || PLACEHOLDER_WORDS.has(word);
}

const PRE_REDACTED_CHARS_RE = /^<\d+\s+chars?>$/i;
const VALID_FINGERPRINT_RE = /^hmac-sha256:[0-9a-f]{64}$/;
const MASK_STATE_SET = new Set<string>(MASK_STATES);
const MASKED_FIELD_KEYS = new Set<string>([
  'key',
  'state',
  'display',
  'fingerprint',
]);

interface MaskedFieldLike {
  readonly key: string;
  readonly state: MaskState;
  readonly display: string;
  readonly fingerprint?: unknown;
}

/** Compare two strings deterministically using UTF-16 code-unit order. */
export function compareUtf16(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** Return true when `str` represents an already-redacted or placeholder marker. */
function isPreRedacted(str: string): boolean {
  const trimmed = str.trim();
  if (PRE_REDACTED_LITERALS.has(trimmed.toLowerCase())) {
    return true;
  }
  return PRE_REDACTED_CHARS_RE.test(trimmed);
}

/** Return true when `value` is a plain object record rather than an array or primitive. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Type guard verifying `value` is a valid `MaskState`. */
function isMaskState(value: unknown): value is MaskState {
  return typeof value === 'string' && MASK_STATE_SET.has(value);
}

/** Type guard detecting previously serialized `MaskedField`-shaped records. */
function isMaskedFieldLike(value: unknown): value is MaskedFieldLike {
  if (!isPlainRecord(value)) {
    return false;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (!MASKED_FIELD_KEYS.has(key)) {
      return false;
    }
  }
  return (
    typeof value['key'] === 'string' &&
    isMaskState(value['state']) &&
    typeof value['display'] === 'string' &&
    (value['fingerprint'] === undefined ||
      typeof value['fingerprint'] === 'string')
  );
}

/** Return true when `value` is a valid, non-redacted hex or HMAC fingerprint string. */
function isValidFingerprint(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !isPreRedacted(value) &&
    VALID_FINGERPRINT_RE.test(value.trim())
  );
}

/** Type guard for safe scalar primitive values allowed in cleartext when allowlisted. */
function isPrimitiveScalar(
  value: unknown,
): value is string | number | boolean | bigint {
  const kind = typeof value;
  return (
    kind === 'string' ||
    kind === 'number' ||
    kind === 'boolean' ||
    kind === 'bigint'
  );
}

/** Format a scalar primitive into a safe display string. */
/**
 * A full commit hash under a commit key names code, not a person, and decides
 * which spans are this build's. No other length passes: a card number is shorter.
 */
function isCommitHash(key: string, value: unknown): value is string {
  return (
    ['commit.sha', 'vcs.commit.sha'].includes(key.trim().toLowerCase()) &&
    typeof value === 'string' &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)
  );
}

function safePrimitiveDisplay(
  value: string | number | boolean | bigint,
): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '[non-finite]';
  }
  return String(value);
}

/** Fallback deterministic serializer when `canonicalizeJson` rejects exotic values. */
function safeJsonFallback(value: unknown): string {
  const seen = new Set<object>();

  function serialize(val: unknown): string {
    if (val === null) {
      return 'null';
    }
    switch (typeof val) {
      case 'boolean':
        return val ? 'true' : 'false';
      case 'string':
        return JSON.stringify(val);
      case 'number':
        if (Number.isFinite(val)) {
          return JSON.stringify(val);
        }
        return JSON.stringify({ $type: 'number', value: String(val) });
      case 'bigint':
        return JSON.stringify({ $type: 'bigint', value: val.toString() });
      case 'undefined':
        return '{"$type":"undefined"}';
      case 'symbol':
        return JSON.stringify({ $type: 'symbol', value: String(val) });
      case 'function':
        return JSON.stringify({
          $type: 'function',
          name: val.name || '',
        });
      case 'object':
        break;
    }

    if (seen.has(val)) {
      return '{"$type":"circular"}';
    }
    seen.add(val);
    try {
      if (Array.isArray(val)) {
        const items: string[] = [];
        for (let i = 0; i < val.length; i += 1) {
          items.push(serialize(val[i]));
        }
        return `[${items.join(',')}]`;
      }
      if (val instanceof Date) {
        return JSON.stringify({
          $type: 'Date',
          value: Number.isNaN(val.getTime())
            ? 'InvalidDate'
            : val.toISOString(),
        });
      }
      if (val instanceof RegExp) {
        return JSON.stringify({
          $type: 'RegExp',
          source: val.source,
          flags: val.flags,
        });
      }
      if (val instanceof Error) {
        const extraKeys = Object.keys(val).sort(compareUtf16);
        const extraEntries: string[] = [];
        for (const k of extraKeys) {
          const prop: unknown = Reflect.get(val, k);
          if (prop !== undefined) {
            extraEntries.push(`${JSON.stringify(k)}:${serialize(prop)}`);
          }
        }
        return `{"$type":"Error","name":${JSON.stringify(val.name)},"message":${JSON.stringify(val.message)}${extraEntries.length > 0 ? `,"extra":{${extraEntries.join(',')}}` : ''}}`;
      }
      if (val instanceof Map) {
        const entries = Array.from(val.entries())
          .map(([k, v]) => `[${serialize(k)},${serialize(v)}]`)
          .sort(compareUtf16);
        return `{"$type":"Map","entries":[${entries.join(',')}]}`;
      }
      if (val instanceof Set) {
        const values = Array.from(val.values())
          .map((v) => serialize(v))
          .sort(compareUtf16);
        return `{"$type":"Set","values":[${values.join(',')}]}`;
      }

      const objRecord = val as Record<string, unknown>;
      const keys = Object.keys(objRecord).sort(compareUtf16);
      const entries: string[] = [];
      for (const k of keys) {
        const prop = objRecord[k];
        if (prop !== undefined) {
          entries.push(`${JSON.stringify(k)}:${serialize(prop)}`);
        }
      }
      return `{${entries.join(',')}}`;
    } finally {
      seen.delete(val);
    }
  }

  return serialize(value);
}

/** Normalize an arbitrary telemetry value into a deterministic string for HMAC input. */
function normalizeForHmac(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') {
    return undefined;
  }
  if (typeof value === 'string') {
    return isPreRedacted(value) ? undefined : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'object') {
    try {
      return canonicalizeJson(value);
    } catch {
      return safeJsonFallback(value);
    }
  }
  return String(value);
}

/** Build the deduplicated UTF-16 sorted allowlist and enforce `denyByDefault: true`. */
function resolvePolicy(options?: SessionMaskerOptions): MaskPolicy {
  if (
    options?.policy !== undefined &&
    (typeof options.policy !== 'object' ||
      options.policy === null ||
      Reflect.get(options.policy, 'denyByDefault') !== true)
  ) {
    throw new MaskerRefusalError(
      'DENY_BY_DEFAULT_REQUIRED',
      'MaskPolicy must enforce denyByDefault: true',
    );
  }

  const baseAllowlist = options?.policy
    ? options.policy.allowlist
    : DEFAULT_SAFE_ALLOWLIST;
  const combined = [...baseAllowlist, ...(options?.extraAllowlist ?? [])];
  const deduped = Array.from(
    new Set(combined.map((item) => item.trim()).filter((item) => item.length > 0)),
  ).sort(compareUtf16);

  return Object.freeze({
    allowlist: Object.freeze(deduped),
    denyByDefault: true,
  });
}

/**
 * Create an ephemeral, session-scoped PII scrubber and HMAC-SHA256 fingerprinter.
 *
 * The 32-byte HMAC key lives exclusively inside the function closure and is
 * never persisted, logged, or exposed on the returned `SessionMasker`.
 */
export function createSessionMasker(
  options?: SessionMaskerOptions,
): SessionMasker {
  const policy = resolvePolicy(options);
  const allowlistLookup = new Set<string>(
    policy.allowlist.map((entry) => entry.toLowerCase()),
  );
  const caseless = new Set<string>(options?.caseInsensitiveKeys ?? []);
  const identifiers = new Set<string>(options?.identifierKeys ?? []);
  const sessionKey = randomBytes(32);
  const scrub = createTextScrubber(options?.sensitivePatterns, options?.textScrub);
  // Keys are names, not values: only personal shapes are removed from them.
  const scrubKey = createTextScrubber(options?.sensitivePatterns, 'patterns');

  // Whatever a pack's scrub mode, these must be wholly structural to be shown.
  const structural = createTextScrubber(options?.sensitivePatterns, 'structural');
  const wholeOnly = new Set(['code.function.name', 'db.operation.name', 'exception.type']);

  /** A cleartext field, or `masked` when scrubbing leaves nothing of it. */
  function allowedField(key: string, raw: string, fingerprint?: string): MaskedField {
    const display = scrub(raw);
    const rest = fingerprint !== undefined ? { fingerprint } : {};
    if (wholeOnly.has(key.trim().toLowerCase()) && (display !== raw || structural(raw) !== raw)) {
      return { key, state: 'masked', display: '[masked]', ...rest };
    }
    return display !== raw && display.replaceAll('[masked]', '').trim() === ''
      ? { key, state: 'masked', display: '[masked]', ...rest }
      : { key, state: 'allowed', display, ...rest };
  }

  function isAllowlisted(key: string): boolean {
    return allowlistLookup.has(key.trim().toLowerCase());
  }

  function computeHmac(key: string, normalized: string): string {
    const value = caseless.has(key) ? normalized.trim().toLowerCase() : normalized;
    const digest = createHmac('sha256', sessionKey)
      .update(`${key}\u0000${value}`)
      .digest('hex');
    return `hmac-sha256:${digest}`;
  }

  function fingerprintValue(key: string, value: unknown): string | undefined {
    if (value === null || value === undefined || value === '') {
      return undefined;
    }
    if (typeof value === 'string' && isPreRedacted(value)) {
      return undefined;
    }
    if (isMaskedFieldLike(value)) {
      if (value.state === 'absent' || value.state === 'redacted_refused') {
        return undefined;
      }
      if (value.state === 'masked' || isPreRedacted(value.display)) {
        return isValidFingerprint(value.fingerprint)
          ? value.fingerprint.trim()
          : undefined;
      }
      if (isPlaceholder(value.display, identifiers.has(key))) {
        return undefined;
      }
      return computeHmac(key, value.display);
    }

    const normalized = normalizeForHmac(value);
    if (normalized === undefined || isPlaceholder(normalized, identifiers.has(key))) {
      return undefined;
    }
    return computeHmac(key, normalized);
  }

  function remaskExistingField(key: string, field: MaskedFieldLike): MaskedField {
    if (field.state === 'redacted_refused') {
      return {
        key,
        state: 'redacted_refused',
        display: '[redacted_refused]',
      };
    }
    if (field.state === 'absent') {
      return {
        key,
        state: 'absent',
        display: '[absent]',
      };
    }
    if (field.state === 'masked' || isPreRedacted(field.display)) {
      if (isValidFingerprint(field.fingerprint)) {
        return {
          key,
          state: 'masked',
          display: '[pre-redacted]',
          fingerprint: field.fingerprint.trim(),
        };
      }
      return {
        key,
        state: 'masked',
        display: '[pre-redacted]',
      };
    }

    if (field.display === '') {
      return {
        key,
        state: 'absent',
        display: '[absent]',
      };
    }

    const fingerprint = computeHmac(key, field.display);
    if (isCommitHash(key, field.display)) {
      return { key, state: 'allowed', display: field.display, fingerprint };
    }
    if (isAllowlisted(key)) {
      return allowedField(key, field.display, fingerprint);
    }

    return {
      key,
      state: 'masked',
      display: '[masked]',
      fingerprint,
    };
  }

  function maskField(key: string, value: unknown): MaskedField {
    const field = classifyField(key, value);
    const shown = scrubKey(key);
    return shown === key ? field : { ...field, key: shown };
  }

  function classifyField(key: string, value: unknown): MaskedField {
    if (value === null || value === undefined || value === '') {
      return {
        key,
        state: 'absent',
        display: '[absent]',
      };
    }

    if (isMaskedFieldLike(value)) {
      return remaskExistingField(key, value);
    }

    if (typeof value === 'string' && isPreRedacted(value)) {
      return {
        key,
        state: 'masked',
        display: '[pre-redacted]',
      };
    }

    const fingerprint = fingerprintValue(key, value);

    if (isCommitHash(key, value)) {
      return {
        key,
        state: 'allowed',
        display: value,
        ...(fingerprint !== undefined ? { fingerprint } : {}),
      };
    }

    if (isAllowlisted(key) && isPrimitiveScalar(value)) {
      return allowedField(key, safePrimitiveDisplay(value), fingerprint);
    }

    return fingerprint !== undefined
      ? { key, state: 'masked', display: '[masked]', fingerprint }
      : { key, state: 'masked', display: '[masked]' };
  }

  function maskRecord(
    record: Readonly<Record<string, unknown>>,
  ): readonly MaskedField[] {
    const sortedKeys = Object.keys(record).sort(compareUtf16);
    return sortedKeys.map((key) => maskField(key, record[key]));
  }

  function maskStatusMessage(rawMessage: string): string | undefined {
    if (rawMessage === '') {
      return undefined;
    }
    if (isPreRedacted(rawMessage)) {
      return '[pre-redacted]';
    }
    if (isAllowlisted('status.message') || isAllowlisted('statusMessage')) {
      return scrub(rawMessage);
    }
    return '[masked]';
  }

  function maskSpan(raw: RawTelemetrySpan): TelemetrySpan {
    const attributes = maskRecord(raw.attributes ?? {});
    const maskedStatus =
      raw.statusMessage !== undefined
        ? maskStatusMessage(raw.statusMessage)
        : undefined;
    const kind = spanKindOf(raw.kind);

    return {
      spanId: raw.spanId,
      ...(raw.parentSpanId !== undefined
        ? { parentSpanId: raw.parentSpanId }
        : {}),
      traceId: raw.traceId,
      name: scrub(raw.name),
      startTimeUnixNano: raw.startTimeUnixNano,
      endTimeUnixNano: raw.endTimeUnixNano,
      attributes,
      statusCode: raw.statusCode,
      ...(maskedStatus !== undefined ? { statusMessage: maskedStatus } : {}),
      ...(kind !== undefined ? { kind } : {}),
    };
  }

  /**
   * Log sources may take ids from free text. Ids are kept exactly, so logs
   * still correlate with spans, only when they have an id's shape and carry
   * nothing that looks personal.
   */
  function safeId(id: string): string {
    if (/^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i.test(id)) return id;
    return /^[A-Za-z0-9_.:-]{1,64}$/.test(id) && scrubKey(id) === id ? id : '[masked]';
  }

  function maskLog(raw: RawTelemetryLog): TelemetryLog {
    const body = maskField('body', raw.body);
    const attributes = maskRecord(raw.attributes ?? {});

    return {
      logId: raw.logId,
      ...(raw.traceId !== undefined ? { traceId: safeId(raw.traceId) } : {}),
      ...(raw.spanId !== undefined ? { spanId: safeId(raw.spanId) } : {}),
      timestampUnixNano: raw.timestampUnixNano,
      severity: raw.severity,
      body,
      attributes,
    };
  }

  function assertSafePayloadMeta(meta: ReplayPayloadMeta): void {
    const result = assertStepThroughPayloadSafe(meta);
    if (result.ok) {
      return;
    }
    const hasRevealedError =
      (typeof meta === 'object' &&
        meta !== null &&
        Reflect.get(meta, 'revealed') === true) ||
      result.errors.some((err) => err.path === '$.revealed');
    const hasReadOnlyError = result.errors.some(
      (err) => err.path === '$.readOnly',
    );
    const code: MaskerRefusalCode = hasRevealedError
      ? 'REVEALED_PAYLOAD_REFUSED'
      : hasReadOnlyError
        ? 'MUTATION_REPLAY_REFUSED'
        : 'REVEALED_PAYLOAD_REFUSED';
    const detail = result.errors.map((err) => err.message).join('; ');
    throw new MaskerRefusalError(
      code,
      detail.length > 0 ? detail : 'Unsafe replay payload refused',
    );
  }

  function maskTrace(raw: RawTraceInput): NormalizedTrace {
    assertSafePayloadMeta(raw.payloadMeta);

    const spans = raw.spans.map(maskSpan);
    const logs = raw.logs.map(maskLog);

    return {
      traceId: raw.traceId,
      ...(raw.commitSha !== undefined ? { commitSha: raw.commitSha } : {}),
      spans,
      logs,
      payloadMeta: {
        revealed: raw.payloadMeta.revealed,
        readOnly: raw.payloadMeta.readOnly,
        source: raw.payloadMeta.source,
      },
    };
  }

  return Object.freeze({
    policy,
    fingerprintValue,
    maskField,
    maskRecord,
    maskSpan,
    maskLog,
    maskTrace,
    assertSafePayloadMeta,
  });
}
