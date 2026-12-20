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
