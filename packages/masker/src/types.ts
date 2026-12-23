import type {
  MaskPolicy,
  MaskedField,
  NormalizedTrace,
  ReplayPayloadMeta,
  TelemetryLog,
  TelemetrySpan,
} from '@rewind/core-model';

/**
 * Strictly non-identifying structural keys permitted in cleartext by the
 * default Rewind masking policy.
 */
export const DEFAULT_SAFE_ALLOWLIST: readonly string[] = [
  'http.method',
  'http.request.method',
  'http.route',
  'http.status_code',
  'http.response.status_code',
  'service.name',
  'code.function',
  'action.name',
  'validation.ok',
  'egress.provider',
  'email.sent',
  'auth.local_mode',
  'command',
  'rpc.method',
  'db.system',
  'db.operation',
  'flag.key',
  'flag.value',
  'error.type',
  // Newer names for the above, shown only when wholly structural.
  'code.function.name',
  'db.operation.name',
  'exception.type',
  'rewind.smoke',
  'severity',
  'log.prefix',
] as const;

/** Unmasked telemetry span prior to default-deny PII scrubbing. */
export interface RawTelemetrySpan {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceId: string;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly statusCode: 'unset' | 'ok' | 'error';
  readonly statusMessage?: string;
  /** As the source wrote it; only a known kind survives masking. */
  readonly kind?: string | number;
}

/** Unmasked telemetry log record prior to default-deny PII scrubbing. */
export interface RawTelemetryLog {
  readonly logId: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly timestampUnixNano: string;
  readonly severity: 'debug' | 'info' | 'warn' | 'error';
  readonly body: unknown;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

/** Unmasked trace bundle passed into the session masker. */
export interface RawTraceInput {
  readonly traceId: string;
  readonly commitSha?: string;
  readonly spans: readonly RawTelemetrySpan[];
  readonly logs: readonly RawTelemetryLog[];
  readonly payloadMeta: ReplayPayloadMeta;
}

/** Machine-readable reason codes for fail-closed masking and replay refusals. */
export type MaskerRefusalCode =
  | 'REVEALED_PAYLOAD_REFUSED'
  | 'MUTATION_REPLAY_REFUSED'
  | 'DENY_BY_DEFAULT_REQUIRED';

/** Error thrown when a masking policy or replay payload violates Rewind safety invariants. */
export class MaskerRefusalError extends Error {
  readonly code: MaskerRefusalCode;

  /** Construct a fail-closed refusal error with an explicit invariant code. */
  constructor(code: MaskerRefusalCode, message: string) {
    super(message);
    this.name = 'MaskerRefusalError';
    this.code = code;
  }
}

/** Configuration options for constructing an ephemeral session masker. */
export interface SessionMaskerOptions {
  readonly policy?: MaskPolicy;
  /**
   * Keys whose values are fingerprinted without regard to case, so they can be
   * matched against a declared name while staying masked.
   */
  readonly caseInsensitiveKeys?: readonly string[];
  /** Keys that hold a subject's id, where `0` and `-1` are ids, not stand-ins. */
  readonly identifierKeys?: readonly string[];
  readonly extraAllowlist?: readonly string[];
  /** Regular expression sources of identifiers that must never appear in cleartext. */
  readonly sensitivePatterns?: readonly string[];
  /** Defaults to `structural`, which is default-deny. See `createTextScrubber`. */
  readonly textScrub?: 'structural' | 'patterns';
}

/** Ephemeral session-scoped PII scrubber and HMAC fingerprinter. */
export interface SessionMasker {
  readonly policy: MaskPolicy;
  fingerprintValue(key: string, value: unknown): string | undefined;
  maskField(key: string, value: unknown): MaskedField;
  maskRecord(record: Readonly<Record<string, unknown>>): readonly MaskedField[];
  maskSpan(raw: RawTelemetrySpan): TelemetrySpan;
  maskLog(raw: RawTelemetryLog): TelemetryLog;
  maskTrace(raw: RawTraceInput): NormalizedTrace;
  assertSafePayloadMeta(meta: ReplayPayloadMeta): void;
}
