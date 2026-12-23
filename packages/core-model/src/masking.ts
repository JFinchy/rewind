/** Visibility state of a masked telemetry or replay field. */
export const MASK_STATES = [
  'masked',
  'allowed',
  'absent',
  'redacted_refused',
] as const;

/** Discriminated visibility state of a masked field. */
export type MaskState = (typeof MASK_STATES)[number];

/** Zero-PII field representation stored in spans, logs, and step evidence. */
export interface MaskedField {
  readonly key: string;
  readonly state: MaskState;
  readonly display: string;
  readonly fingerprint?: string;
}

/** Default-deny masking configuration governing telemetry field retention. */
export interface MaskPolicy {
  readonly allowlist: readonly string[];
  readonly denyByDefault: true;
}

/** Origin mode of a replay or trace capture payload. */
export const REPLAY_SOURCES = [
  'live_trace',
  'sandbox_mock',
  'replay_capture',
] as const;

/** Discriminated origin mode for replay payloads. */
export type ReplaySource = (typeof REPLAY_SOURCES)[number];

/** Safety metadata attached to normalized trace payloads before Step-Through. */
export interface ReplayPayloadMeta {
  readonly revealed: boolean;
  readonly readOnly: boolean;
  readonly source: ReplaySource;
}

/** Vendor-neutral masked telemetry span. */
export const SPAN_KINDS = [
  'server',
  'client',
  'internal',
  'producer',
  'consumer',
  'unspecified',
] as const;

/** Which side of a call a span records. */
export type SpanKind = (typeof SPAN_KINDS)[number];

/** OTLP numbers its kinds from zero in this order. */
const OTLP_KINDS: readonly SpanKind[] = [
  'unspecified',
  'internal',
  'server',
  'client',
  'producer',
  'consumer',
];

/**
 * The kind a source recorded: `undefined` when it recorded none, `unspecified`
 * for anything that is not a known kind, so a bad value is never `server`.
 */
export function spanKindOf(raw: unknown): SpanKind | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') return OTLP_KINDS[raw] ?? 'unspecified';
  if (typeof raw !== 'string') return 'unspecified';
  const name = raw.toLowerCase().replace(/^span_kind_/, '');
  return SPAN_KINDS.find((kind) => kind === name) ?? 'unspecified';
}

export interface TelemetrySpan {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceId: string;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly MaskedField[];
  readonly statusCode: 'unset' | 'ok' | 'error';
  readonly statusMessage?: string;
  /** Absent when the source records no kind. */
  readonly kind?: SpanKind;
}

/** Vendor-neutral masked telemetry log record. */
export interface TelemetryLog {
  readonly logId: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly timestampUnixNano: string;
  readonly severity: 'debug' | 'info' | 'warn' | 'error';
  readonly body: MaskedField;
  readonly attributes: readonly MaskedField[];
}

/** Normalized, default-deny masked trace bundle passed to the evidence engine. */
export interface NormalizedTrace {
  readonly traceId: string;
  readonly commitSha?: string;
  readonly spans: readonly TelemetrySpan[];
  readonly logs: readonly TelemetryLog[];
  readonly payloadMeta: ReplayPayloadMeta;
}
