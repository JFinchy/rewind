import type { CodeMap, CodeMapManifest, CodeNodeKind } from './code-map.js';
import type {
  MaskedField,
  NormalizedTrace,
  TelemetryLog, TelemetrySpan,
} from './masking.js';
import type {
  BoundaryEdge,
  SchemaVersion,
  SourceLocation,
} from './primitives.js';

/** Epistemic certainty assigned to an execution step. */
export const CERTAINTY_VALUES = ['Evidenced', 'Inferred', "Can't tell"] as const;

/** Discriminated certainty level. */
export type Certainty = (typeof CERTAINTY_VALUES)[number];

/** Categories of evidence backing a step certainty claim. */
export const EVIDENCE_SOURCES = [
  'span',
  'log',
  'boundary_edge',
  'ast_static',
  'flag_evaluation',
  'error_event',
] as const;

/** Discriminated source of a step evidence item. */
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

/** Concrete evidence record linking a step to masked telemetry or static AST facts. */
export interface EvidenceItem {
  readonly id: string;
  readonly source: EvidenceSource;
  readonly sourceRef: string;
  readonly summary: string;
  readonly matchedFields: readonly MaskedField[];
}

/** Branch arm that was not taken during the traced execution. */
export interface UntakenArm {
  readonly nodeId: string;
  readonly label: string;
  readonly location: SourceLocation;
  readonly flipCondition: string;
  readonly flagKey?: string;
  readonly reason: string;
}

/** Mutation state of a tracked field at a single hop along the data timeline. */
export const DATA_MUTATION_STATUSES = [
  'introduced',
  'unchanged',
  'changed',
  'dropped',
  'unobserved',
] as const;

/** Discriminated mutation status for a data timeline hop. */
export type DataMutationStatus = (typeof DATA_MUTATION_STATUSES)[number];

/** Single hop observation for a masked/fingerprinted field in the data timeline. */
export interface DataTimelineHop {
  readonly hopIndex: number;
  readonly stepId: string;
  readonly label: string;
  readonly fingerprint: string | null;
  readonly status: DataMutationStatus;
  readonly maskedValue: MaskedField;
}

/** Cross-hop mutation ledger for a single tracked key without raw PII. */
export interface DataTimeline {
  readonly key: string;
  readonly hops: readonly DataTimelineHop[];
  readonly mutatedBetweenHops: readonly (readonly [number, number])[];
}

/** Single reconstructed step in the Step-Through execution narrative. */
export interface ExecutionStep {
  readonly stepId: string;
  readonly stepNumber: number;
  readonly nodeId: string;
  readonly kind: CodeNodeKind;
  readonly symbol: string;
  readonly location: SourceLocation;
  readonly depth: number;
  readonly certainty: Certainty;
  readonly certaintyReason: string;
  readonly evidence: readonly EvidenceItem[];
  readonly untakenArms: readonly UntakenArm[];
  readonly boundaryEdges: readonly BoundaryEdge[];
  readonly foldedPseudocode?: string;
  readonly durationMs?: number;
}

/** Aggregate count of steps by epistemic certainty level. */
export interface CertaintySummary {
  readonly evidenced: number;
  readonly inferred: number;
  readonly cantTell: number;
}

/** Complete Step-Through model produced by the evidence engine. */
export interface StepModel {
  readonly schemaVersion: SchemaVersion;
  readonly traceId: string;
  readonly commitSha: string;
  readonly entryPointId: string;
  readonly certaintySummary: CertaintySummary;
  readonly steps: readonly ExecutionStep[];
  readonly dataTimeline: readonly DataTimeline[];
  readonly warnings: readonly string[];
}

/** Input contract passed to a Step-Through reconciliation implementation. */
export interface StepThroughInput {
  readonly trace: NormalizedTrace;
  readonly logs: readonly TelemetryLog[];
  readonly map: CodeMap;
  readonly manifest: CodeMapManifest;
  readonly entryPointId?: string;
  /** Logs could not all be read: a missing one may contradict what was seen. */
  readonly logsIncomplete?: boolean;
  /** Service names the pack declares for the map's app. */
  readonly services?: readonly string[];
  /** All spans of the trace, when `trace.spans` was narrowed to one request. */
  readonly ancestry?: readonly TelemetrySpan[];
}

/** Function contract for reconciling a normalized trace against a code map. */
export type StepThroughFn = (input: StepThroughInput) => StepModel;
