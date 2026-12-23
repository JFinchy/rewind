import {
  SCHEMA_VERSION,
  type NormalizedTrace,
  type TelemetryLog,
} from '@rewind/core-model';
import type { WorkbenchCase, WorkbenchCaseSource, WorkbenchTraceHop } from './types.js';

/** What every lens says about a trace no loaded case can explain. */
export const UNMAPPED_MESSAGE = "Can't tell which code produced this trace";

export interface UnmappedCaseInput {
  readonly trace: NormalizedTrace;
  readonly logs: readonly TelemetryLog[];
  readonly id: string;
  readonly title: string;
  readonly source: WorkbenchCaseSource;
  readonly statusLabel: string;
  readonly totalDurationMs: number;
  readonly hops: readonly WorkbenchTraceHop[];
  readonly loadedCommits: readonly string[];
}

/**
 * A case holding only what was recorded: masked hops and logs. It borrows no
 * code map, so it has no steps, history, diff or safety properties.
 */
export function buildUnmappedCase(input: UnmappedCaseInput): WorkbenchCase {
  const { trace } = input;
  // The recorded commit is free text from telemetry. Digits alone could be any
  // number, so it is shown only with a hex letter or if it is a loaded commit.
  const recorded = trace.commitSha ?? '';
  const commitSha =
    /^[0-9a-f]{7,64}$/i.test(recorded) &&
    (/[a-f]/i.test(recorded) || input.loadedCommits.includes(recorded))
      ? recorded
      : 'unknown';
  const appId = 'unknown';
  const entryPointId = 'unmapped';
  return {
    id: input.id,
    title: input.title,
    appId,
    commitSha,
    branchLabel: 'unknown',
    source: input.source,
    unmapped: true,
    traceId: trace.traceId,
    statusLabel: input.statusLabel,
    totalDurationMs: input.totalDurationMs,
    subtitle: UNMAPPED_MESSAGE,
    operationKind: 'Unknown',
    operationText: UNMAPPED_MESSAGE,
    operationFields: [],
    hops: input.hops,
    codeMap: {
      manifest: {
        schemaVersion: SCHEMA_VERSION,
        appId,
        commitSha,
        compilerVersion: 'none',
        contentHash: 'none',
        languages: [],
        sourceFileCount: 0,
      },
      entryPoints: [],
      nodes: [],
      boundaryEdges: [],
    },
    stepModel: {
      schemaVersion: SCHEMA_VERSION,
      traceId: trace.traceId,
      commitSha,
      entryPointId,
      steps: [],
      dataTimeline: [],
      certaintySummary: { evidenced: 0, inferred: 0, cantTell: 0 },
      warnings: [UNMAPPED_MESSAGE],
    },
    historyLedger: {
      schemaVersion: SCHEMA_VERSION,
      appId,
      entryPointId,
      headCommitSha: commitSha,
      baseCommitSha: null,
      entries: [],
      tierCounts: { changedPath: 0, editedLogic: 0, outsidePath: 0 },
    },
    correlatedLogs: input.logs,
    visualStage: {
      schemaVersion: SCHEMA_VERSION,
      commitSha,
      entryPointId,
      availableModes: [],
      steps: [],
      architecture: { nodes: [], edges: [] },
      uiFrames: [],
      stateMachine: { initialState: 'UNKNOWN', states: [], transitions: [] },
      safetyProperties: [],
    },
    stepFrameBindings: {},
    prReview: {
      prNumber: null,
      title: UNMAPPED_MESSAGE,
      baseCommitSha: null,
      headCommitSha: commitSha,
      logicLinesAdded: 0,
      logicLinesRemoved: 0,
      pathShapeDelta: 0,
      collapsedNoiseFiles: [],
      rows: [],
      decisionLog: [],
      safetyProperties: [],
      ghostDiff: {
        replayedTraces: 0,
        unchangedCount: 0,
        shiftedCount: 0,
        ignoredVolatileFields: [],
        entries: [],
      },
    },
  };
}
