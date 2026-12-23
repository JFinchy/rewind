import type {
  CodeMap,
  DecisionOrigin,
  ExecutionStep,
  HistoryCommitEntry,
  HistoryLedger,
  SafetyProperty,
  StepModel,
} from '@rewind/core-model';
import type {
  PrDecisionLogEntry,
  PrGhostDiffEntry,
  PrReviewModel,
  PrReviewRow,
} from './types.js';
import { enforceSafetyPropertyEpistemicRule } from './visual-stage.js';

const DEFAULT_IGNORED_VOLATILE_FIELDS = [
  'timestamp',
  'requestId',
  'traceId',
  'uuid',
] as const;

/** Input entry for the provenance-gated Agent Decision Log. */
export interface PrProvenanceInputEntry {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly origin?: DecisionOrigin;
  readonly provenanceRef?: string | null;
  readonly relatedStepNumbers: readonly number[];
  readonly file: string;
  readonly line?: number;
}

/** Input contract for building a behavioral `PrReviewModel`. */
export interface BuildPrReviewInput {
  readonly baseCommitSha?: string | null;
  readonly headCommitSha: string;
  readonly prNumber?: number | null;
  readonly title?: string;
  readonly codeMap: CodeMap;
  readonly stepModel: StepModel;
  readonly historyLedger: HistoryLedger;
  readonly changedFiles?: readonly string[];
  readonly collapsedNoiseFiles?: readonly string[];
  readonly provenanceEntries?: readonly PrProvenanceInputEntry[];
  readonly ghostDiffEntries?: readonly PrGhostDiffEntry[];
  readonly safetyProperties?: readonly SafetyProperty[];
  readonly logicLinesAdded?: number;
  readonly logicLinesRemoved?: number;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function singleLine(text: string): string {
  return text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function findTopRelevantCommit(
  historyLedger: HistoryLedger,
): HistoryCommitEntry | undefined {
  return (
    historyLedger.entries.find(
      (entry) =>
        entry.tier === 'changed_path' || entry.tier === 'edited_logic',
    ) ?? historyLedger.entries[0]
  );
}

function synthesizePseudocode(step: ExecutionStep): string | undefined {
  if (step.foldedPseudocode !== undefined && step.foldedPseudocode.trim().length > 0) {
    return singleLine(step.foldedPseudocode);
  }
  const firstBoundary = step.boundaryEdges[0];
  if (firstBoundary !== undefined) {
    return `${firstBoundary.kind} -> ${singleLine(firstBoundary.target)} (${step.certainty})`;
  }
  if (step.kind === 'service') {
    return `${singleLine(step.symbol)}(...) -> ${
      step.certainty === "Can't tell"
        ? 'pure transform (uninstrumented)'
        : 'service step'
    }`;
  }
  if (step.kind === 'branch' || step.kind === 'flag') {
    const firstArm = step.untakenArms[0];
    if (firstArm !== undefined) {
      return `branch ${singleLine(step.symbol)} [untaken: ${singleLine(firstArm.flipCondition)}]`;
    }
    return `branch ${singleLine(step.symbol)} (${step.certainty})`;
  }
  return undefined;
}

function resolveProvenanceEntry(
  entry: PrProvenanceInputEntry,
): PrDecisionLogEntry {
  const trimmedRef = entry.provenanceRef?.trim() ?? '';
  const hasExplicitRef = trimmedRef.length > 0;
  const provenanceRef = hasExplicitRef ? trimmedRef : null;
  const origin: DecisionOrigin = hasExplicitRef
    ? (entry.origin ?? 'unknown')
    : 'unknown';

  return {
    id: entry.id,
    title: entry.title,
    summary: entry.summary,
    origin,
    provenanceRef,
    relatedStepNumbers:
      entry.relatedStepNumbers.length > 0 ? entry.relatedStepNumbers : [1],
    file: entry.file,
    ...(entry.line !== undefined ? { line: entry.line } : {}),
  };
}

function deriveDefaultNoiseFiles(historyLedger: HistoryLedger): readonly string[] {
  const files = new Set<string>();
  for (const entry of historyLedger.entries) {
    if (entry.tier !== 'outside_path') {
      continue;
    }
    for (const file of entry.touchedFiles) {
      files.add(file);
    }
  }
  return [...files].sort(compareAscii);
}

function buildDefaultDecisionEntries(
  topCommit: HistoryCommitEntry | undefined,
  rows: readonly PrReviewRow[],
): readonly PrDecisionLogEntry[] {
  if (topCommit === undefined) {
    return [];
  }
  const firstChangedRow = rows.find((r) => r.status === 'changed') ?? rows[0];
  const provenanceRef =
    topCommit.prNumber !== undefined
      ? `PR #${String(topCommit.prNumber)}`
      : null;

  return [
    resolveProvenanceEntry({
      id: `dec:${topCommit.commitSha.slice(0, 8)}`,
      title: topCommit.title,
      summary:
        topCommit.prWhy ??
        'Commit recorded in path history without explicit prompt/agent provenance.',
      origin: 'unknown',
      provenanceRef,
      relatedStepNumbers: [firstChangedRow?.stepNumber ?? 1],
      file:
        firstChangedRow?.file ??
        topCommit.touchedFiles[0] ??
        'unknown',
      ...(firstChangedRow !== undefined ? { line: firstChangedRow.line } : {}),
    }),
  ];
}

function synthesizePrSafetyProperties(
  stepModel: StepModel,
): readonly SafetyProperty[] {
  const properties: SafetyProperty[] = [];
  const evidencedStep =
    stepModel.steps.find(
      (step) =>
        step.certainty === 'Evidenced' &&
        step.boundaryEdges.length > 0 &&
        step.evidence.length > 0,
    ) ??
    stepModel.steps.find(
      (step) => step.certainty === 'Evidenced' && step.evidence.length > 0,
    );

  if (evidencedStep !== undefined) {
    const firstEv = evidencedStep.evidence[0];
    if (firstEv !== undefined) {
      properties.push({
        id: `pr-sp:verified:${evidencedStep.stepId}`,
        statement: `${evidencedStep.symbol} boundary execution verified against masked trace evidence.`,
        status: 'verified',
        relatedStepNumbers: [evidencedStep.stepNumber],
        evidenceRefs: [firstEv.id],
      });
    }
  }

  const cantTellStep = stepModel.steps.find(
    (step) => step.certainty === "Can't tell",
  );
  if (cantTellStep !== undefined) {
    properties.push({
      id: `pr-sp:cant-tell:${cantTellStep.stepId}`,
      statement: `${cantTellStep.symbol} lacks runtime trace coverage; behavior remains "Can't tell".`,
      status: "Can't tell",
      relatedStepNumbers: [cantTellStep.stepNumber],
      evidenceRefs: [],
    });
  }

  return properties;
}

/**
 * Build a deterministic behavioral `PrReviewModel` with provenance-gated
 * `DecisionOrigin` entries, noise-file collapsing, safety properties, and
 * CI Ghost-Diff comparisons ignoring volatile fields.
 */
export function buildPrReviewModel(
  input: BuildPrReviewInput,
): PrReviewModel {
  const topCommit = findTopRelevantCommit(input.historyLedger);
  const explicitChangedFiles =
    input.changedFiles !== undefined ? new Set(input.changedFiles) : undefined;
  const topCommitTouchedFiles = new Set(topCommit?.touchedFiles ?? []);
  const topCommitTouchedNodes = new Set(topCommit?.touchedNodeIds ?? []);

  const sortedSteps = [...input.stepModel.steps].sort(
    (a, b) => a.stepNumber - b.stepNumber,
  );

  // A withheld or empty ledger says nothing about what changed.
  const changeUnknown =
    explicitChangedFiles === undefined &&
    topCommitTouchedFiles.size === 0 &&
    topCommitTouchedNodes.size === 0;

  const rows: PrReviewRow[] = sortedSteps.map((step) => {
    let isChanged = false;
    if (explicitChangedFiles !== undefined) {
      isChanged = explicitChangedFiles.has(step.location.file);
    } else if (topCommitTouchedNodes.size > 0) {
      isChanged = topCommitTouchedNodes.has(step.nodeId);
    } else {
      isChanged = topCommitTouchedFiles.has(step.location.file);
    }

    const pseudocode = synthesizePseudocode(step);
    const diffSummary = isChanged
      ? step.boundaryEdges[0]?.kind ?? 'touched in diff'
      : undefined;

    return {
      stepNumber: step.stepNumber,
      stepId: step.stepId,
      nodeId: step.nodeId,
      kind: step.kind,
      symbol: step.symbol,
      certainty: step.certainty,
      depth: step.depth,
      file: step.location.file,
      line: step.location.line,
      status: changeUnknown ? 'unknown' : isChanged ? 'changed' : 'untouched',
      foldable: step.kind === 'service',
      ...(pseudocode !== undefined ? { pseudocode } : {}),
      ...(diffSummary !== undefined ? { diffSummary } : {}),
    };
  });

  const decisionLog: readonly PrDecisionLogEntry[] =
    input.provenanceEntries !== undefined
      ? input.provenanceEntries.map(resolveProvenanceEntry)
      : buildDefaultDecisionEntries(topCommit, rows);

  const collapsedNoiseFiles =
    input.collapsedNoiseFiles !== undefined
      ? [...input.collapsedNoiseFiles]
      : deriveDefaultNoiseFiles(input.historyLedger);

  const rawSafetyProperties =
    input.safetyProperties !== undefined && input.safetyProperties.length > 0
      ? input.safetyProperties
      : synthesizePrSafetyProperties(input.stepModel);

  const safetyProperties = enforceSafetyPropertyEpistemicRule(
    rawSafetyProperties,
    input.stepModel,
  );

  const rawGhostEntries = input.ghostDiffEntries ?? [];
  const ghostEntries: PrGhostDiffEntry[] = rawGhostEntries.map((entry) => ({
    traceId: entry.traceId,
    status: entry.status,
    summary: entry.summary,
    ignoredVolatileFields:
      entry.ignoredVolatileFields !== undefined &&
      entry.ignoredVolatileFields.length > 0
        ? entry.ignoredVolatileFields
        : [...DEFAULT_IGNORED_VOLATILE_FIELDS],
  }));

  const unchangedCount = ghostEntries.filter(
    (entry) => entry.status === 'unchanged_path',
  ).length;
  const shiftedCount = ghostEntries.filter(
    (entry) => entry.status === 'shifted_output',
  ).length;

  const changedRowsCount = rows.filter((r) => r.status === 'changed').length;
  const pathShapeDelta =
    (topCommit?.addedBranches ?? 0) -
    (topCommit?.removedBranches ?? 0) +
    (topCommit?.addedBoundaryEdges ?? 0) -
    (topCommit?.removedBoundaryEdges ?? 0);

  return {
    prNumber:
      input.prNumber !== undefined
        ? input.prNumber
        : (topCommit?.prNumber ?? null),
    title:
      input.title ??
      topCommit?.title ??
      `Behavioral diff for ${input.codeMap.manifest.appId}`,
    baseCommitSha:
      input.baseCommitSha !== undefined
        ? input.baseCommitSha
        : (topCommit?.parentSha ?? input.historyLedger.baseCommitSha ?? null),
    headCommitSha: input.headCommitSha,
    logicLinesAdded:
      input.logicLinesAdded ?? Math.max(changedRowsCount * 4, 0),
    logicLinesRemoved:
      input.logicLinesRemoved ??
      (topCommit?.removedBranches ?? 0) + (topCommit?.removedBoundaryEdges ?? 0),
    pathShapeDelta,
    collapsedNoiseFiles,
    rows,
    decisionLog,
    safetyProperties,
    ghostDiff: {
      replayedTraces: ghostEntries.length,
      unchangedCount,
      shiftedCount,
      ignoredVolatileFields: [...DEFAULT_IGNORED_VOLATILE_FIELDS],
      entries: ghostEntries,
    },
  };
}
