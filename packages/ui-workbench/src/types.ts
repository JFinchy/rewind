import type { DeploysAdapter, IncidentAdapter } from '@rewind/core-model';
import type { DomainPack } from '@rewind/core-model';
import type { Investigator } from './investigator.js';
import type http from 'node:http';
import type {
  SandboxFlagArmTelemetry,
  SandboxFlagState,
  SandboxForkResult,
} from '@rewind/adapter-inline-capture';
import type { StepFrameBinding } from '@rewind/adapter-playwright';
import type { RawTraceInput } from '@rewind/masker';
import type {
  Certainty,
  CodeMap,
  CodeNodeKind,
  DecisionOrigin,
  HistoryLedger,
  SafetyProperty,
  StepModel,
  TelemetryLog,
  VisualStage,
} from '@rewind/core-model';

/** Visual badge tone for a single trace hop in the workbench pipeline strip. */
export type WorkbenchBadgeTone =
  | 'slate'
  | 'blue'
  | 'violet'
  | 'emerald'
  | 'amber';

/** Entry point summary pill nested inside a trace hop card. */
export interface WorkbenchHopEntryPoint {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly highlighted?: boolean;
}

/** Single architectural hop rendered along the top trace waterfall strip. */
export interface WorkbenchTraceHop {
  readonly id: string;
  readonly badge: string;
  readonly badgeTone: WorkbenchBadgeTone;
  readonly title: string;
  readonly durationMs: number;
  readonly detail: string;
  readonly entryPoints?: readonly WorkbenchHopEntryPoint[];
}

/** Clickable token linking an operation description to an entry point and hop. */
export interface WorkbenchOperationField {
  readonly token: string;
  readonly entryPointId: string;
  readonly hopId: string;
  readonly label: string;
}

/** Origin classification for a workbench case bundle. */
export type WorkbenchCaseSource =
  | 'real_codemap'
  | 'builtin_sample'
  | 'live_otel'
  | 'imported_capture';

/** Single behavioral diff row in PR Review mode. */
export interface PrReviewRow {
  readonly stepNumber: number;
  readonly stepId: string;
  readonly nodeId: string;
  readonly kind: CodeNodeKind;
  readonly symbol: string;
  readonly certainty: Certainty;
  readonly depth: number;
  readonly file: string;
  readonly line: number;
  /** `unknown`: no history or file list says what changed. */
  readonly status: 'changed' | 'untouched' | 'unknown';
  readonly foldable: boolean;
  readonly pseudocode?: string;
  readonly diffSummary?: string;
}

/** Provenance-gated entry in the Agent Decision Log. */
export interface PrDecisionLogEntry {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly origin: DecisionOrigin;
  readonly provenanceRef: string | null;
  readonly relatedStepNumbers: readonly number[];
  readonly file: string;
  readonly line?: number;
}

/** Single CI Ghost-Diff replay comparison record. */
export interface PrGhostDiffEntry {
  readonly traceId: string;
  readonly status: 'unchanged_path' | 'shifted_output';
  readonly summary: string;
  readonly ignoredVolatileFields?: readonly string[];
}

/** Aggregate CI Ghost-Diff summary ignoring volatile runtime fields. */
export interface PrGhostDiffSummary {
  readonly replayedTraces: number;
  readonly unchangedCount: number;
  readonly shiftedCount: number;
  readonly ignoredVolatileFields: readonly string[];
  readonly entries: readonly PrGhostDiffEntry[];
}

/** Behavioral PR review diff, provenance log, safety invariants, and Ghost-Diff summary. */
export interface PrReviewModel {
  readonly prNumber: number | null;
  readonly title: string;
  readonly baseCommitSha: string | null;
  readonly headCommitSha: string;
  readonly logicLinesAdded: number;
  readonly logicLinesRemoved: number;
  readonly pathShapeDelta: number;
  readonly collapsedNoiseFiles: readonly string[];
  readonly rows: readonly PrReviewRow[];
  readonly decisionLog: readonly PrDecisionLogEntry[];
  readonly safetyProperties: readonly SafetyProperty[];
  readonly ghostDiff: PrGhostDiffSummary;
}

/** Complete case payload served by `/api/cases/:id` and `/api/trace/lookup`. */
export interface WorkbenchCase {
  readonly id: string;
  readonly title: string;
  readonly appId: string;
  readonly commitSha: string;
  readonly branchLabel: string;
  readonly source: WorkbenchCaseSource;
  /** True when the trace is not shown to have run the model's entry point. */
  readonly entryUnproven?: boolean;
  /** No loaded case has the trace's commit: recorded hops and logs only. */
  readonly unmapped?: boolean;
  readonly traceId: string;
  readonly statusLabel: string;
  readonly totalDurationMs: number;
  readonly subtitle: string;
  readonly operationKind: string;
  readonly operationText: string;
  readonly operationFields: readonly WorkbenchOperationField[];
  readonly hops: readonly WorkbenchTraceHop[];
  readonly codeMap: CodeMap;
  readonly stepModel: StepModel;
  readonly historyLedger: HistoryLedger;
  readonly correlatedLogs: readonly TelemetryLog[];
  readonly visualStage: VisualStage;
  readonly stepFrameBindings: Readonly<Record<string, StepFrameBinding>>;
  readonly prReview: PrReviewModel;
  readonly sandboxFlags?: readonly SandboxFlagState[];
}

/** Server-only sandbox replay configuration kept off serialized `WorkbenchCase` JSON. */
export interface SandboxCaseConfig {
  readonly baseTrace: RawTraceInput;
  readonly flagArmTelemetry: Readonly<
    Record<string, Readonly<Record<string, SandboxFlagArmTelemetry>>>
  >;
}

/** Safe masked payload returned by `GET /api/cases/:id/sandbox-fork`. */
export interface SandboxForkResponse {
  readonly mode: 'sandbox_mock';
  readonly stepModel: StepModel;
  readonly flagStates: readonly SandboxFlagState[];
  readonly flippedFromBase: SandboxForkResult['flippedFromBase'];
}

/** Payload returned by `GET /api/cases/:id/stage`. */
export interface VisualStageResponse {
  readonly visualStage: VisualStage;
  readonly stepFrameBindings: Readonly<Record<string, StepFrameBinding>>;
}

/** Payload returned by `GET /api/cases/:id/pr`. */
export interface PrReviewResponse {
  readonly prReview: PrReviewModel;
}

/** Lightweight summary row returned in `GET /api/workbench`. */
export interface WorkbenchCaseSummary {
  readonly id: string;
  readonly title: string;
  readonly appId: string;
  readonly commitSha: string;
  readonly branchLabel: string;
  readonly source: WorkbenchCase['source'];
  readonly traceId: string;
  readonly statusLabel: string;
  readonly totalDurationMs: number;
  readonly subtitle: string;
  readonly entryPointsCount: number;
  readonly nodesCount: number;
  readonly stepsCount: number;
  readonly certaintySummary: StepModel['certaintySummary'];
}

/** Static code-only AI explanation cached strictly by `(astHash, commitSha)`. */
export interface CodeOnlyExplanation {
  readonly cacheKey: string;
  readonly astHash: string;
  readonly commitSha: string;
  readonly stepId: string;
  readonly symbol: string;
  readonly location: string;
  readonly summary: string;
  readonly branchesSummary: string;
  readonly boundariesSummary: string;
  readonly historyWhy: string | null;
  readonly provenance: 'code_only_static_ast';
  readonly traceBytesRead: 0;
}

/** Result returned by `buildCodeOnlyExplanation` and `GET /api/explain`. */
export interface ExplainResult {
  readonly explanation: CodeOnlyExplanation;
  readonly cached: boolean;
}

/** Options for loading a read-only workbench case from a local git repository. */
export interface BuildRepoCaseOptions {
  readonly id?: string;
  readonly title?: string;
  readonly repoPath: string;
  readonly ref?: string;
  readonly appId: string;
  readonly entryPointId?: string;
  readonly traceId?: string;
  readonly branchLabel?: string;
  readonly maxCommits?: number;
}

/** Configuration options for constructing the local read-only workbench server. */
export interface WorkbenchServerOptions {
  /** Reads incidents; absent means the incident lens says it cannot answer. */
  readonly incidentAdapter?: IncidentAdapter;
  readonly deploysAdapter?: DeploysAdapter;
  readonly host?: string;
  readonly port?: number;
  readonly initialCases?: readonly WorkbenchCase[];
  readonly repoConfigs?: readonly BuildRepoCaseOptions[];
  readonly tempoUrl?: string;
  readonly lokiUrl?: string;
  readonly jaegerUrl?: string;
  readonly sandboxConfigs?:
    | ReadonlyMap<string, SandboxCaseConfig>
    | Readonly<Record<string, SandboxCaseConfig>>;
  /** Optional domain pack enabling subject lookup. */
  readonly domainPack?: DomainPack;
  /** OTLP JSON or JSONL captures imported at startup. */
  readonly otlpFiles?: readonly string[];
  /** Runtime recordings to show, written by the capture tool. */
  readonly recordingFiles?: readonly string[];
}

/** Running or ready local HTTP workbench server instance. */
export interface WorkbenchServer {
  readonly server: http.Server;
  start(): Promise<void>;
  stop(): Promise<void>;
  url(): string;
  registerCase(workbenchCase: WorkbenchCase): void;
  /** The same answers without HTTP, for the MCP server. */
  readonly investigator: Investigator;
}

/** One side of a comparison. */
export interface TraceComparisonSide {
  readonly caseId: string;
  readonly traceId: string;
}

/** Node-by-node comparison of two requests. */
export interface TraceComparison {
  readonly left: TraceComparisonSide;
  readonly right: TraceComparisonSide;
  readonly status: 'compared' | 'cant_tell';
  readonly reason?: string;
  readonly rows: readonly {
    readonly nodeId: string;
    readonly symbol: string;
    readonly left: string;
    readonly right: string;
    readonly result: 'both_evidenced' | 'differs' | 'cant_tell';
  }[];
}
