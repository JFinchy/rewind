import type http from 'node:http';
import type {
  CodeMap,
  HistoryLedger,
  StepModel,
  TelemetryLog,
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
  | 'live_otel';

/** Complete case payload served by `/api/cases/:id` and `/api/trace/lookup`. */
export interface WorkbenchCase {
  readonly id: string;
  readonly title: string;
  readonly appId: string;
  readonly commitSha: string;
  readonly branchLabel: string;
  readonly source: WorkbenchCaseSource;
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
  readonly host?: string;
  readonly port?: number;
  readonly initialCases?: readonly WorkbenchCase[];
  readonly repoConfigs?: readonly BuildRepoCaseOptions[];
  readonly tempoUrl?: string;
  readonly lokiUrl?: string;
}

/** Running or ready local HTTP workbench server instance. */
export interface WorkbenchServer {
  readonly server: http.Server;
  start(): Promise<void>;
  stop(): Promise<void>;
  url(): string;
  registerCase(workbenchCase: WorkbenchCase): void;
}
