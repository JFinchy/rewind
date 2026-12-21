import type { LinkedUiFramesResult } from '@rewind/adapter-playwright';
import {
  SCHEMA_VERSION,
  VISUAL_STAGE_MODES,
  validateVisualStage,
  type ArchitectureEdge,
  type ArchitectureNode,
  type ArchitectureNodeKind,
  type BoundaryEdge,
  type BoundaryEdgeKind,
  type CodeMap,
  type EntryPoint,
  type ExecutionStep,
  type SafetyProperty,
  type StateMachineTransition,
  type StepModel,
  type VisualStage,
  type VisualStageStep,
} from '@rewind/core-model';

/** Input contract for constructing a synchronized `VisualStage` for a workbench case. */
export interface BuildVisualStageInput {
  readonly codeMap: CodeMap;
  readonly stepModel: StepModel;
  readonly linkedUiFrames?: LinkedUiFramesResult;
  readonly safetyProperties?: readonly SafetyProperty[];
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function slugifyIdPart(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'target';
}

function singleLineText(raw: string): string {
  return raw.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
}

function targetArchKindForBoundary(kind: BoundaryEdgeKind): ArchitectureNodeKind {
  switch (kind) {
    case 'db_query':
      return 'datastore';
    case 'http_egress':
    case 'log_call':
    case 'throw':
      return 'external';
    case 'ipc_invoke':
      return 'ipc_host';
    case 'feature_flag':
      return 'service';
  }
}

function targetArchLabelForBoundary(edge: BoundaryEdge): string {
  const cleanTarget = singleLineText(edge.target);
  if (cleanTarget.length > 0) {
    return cleanTarget;
  }
  switch (edge.kind) {
    case 'db_query':
      return 'Datastore';
    case 'http_egress':
      return 'External HTTP';
    case 'ipc_invoke':
      return 'IPC Host';
    case 'feature_flag':
      return 'Feature Flag';
    case 'log_call':
      return 'Structured Logger';
    case 'throw':
      return 'Error Boundary';
  }
}

function buildArchitectureGraph(
  codeMap: CodeMap,
  entryPoint: EntryPoint | undefined,
): {
  readonly nodes: readonly ArchitectureNode[];
  readonly edges: readonly ArchitectureEdge[];
  readonly serviceArchNodeByCodeNodeId: ReadonlyMap<string, string>;
  readonly boundaryArchTargetByEdgeId: ReadonlyMap<string, string>;
  readonly archEdgeIdByBoundaryEdgeId: ReadonlyMap<string, string>;
} {
  const nodes: ArchitectureNode[] = [];
  const edges: ArchitectureEdge[] = [];
  const seenNodeIds = new Set<string>();
  const serviceArchNodeByCodeNodeId = new Map<string, string>();
  const boundaryArchTargetByEdgeId = new Map<string, string>();
  const archEdgeIdByBoundaryEdgeId = new Map<string, string>();

  const callerNode: ArchitectureNode = {
    id: 'arch:caller',
    kind: 'caller',
    label: 'Client / Caller',
    sublabel: entryPoint?.kind ?? 'trigger',
  };
  nodes.push(callerNode);
  seenNodeIds.add(callerNode.id);

  const entryKind: ArchitectureNodeKind =
    entryPoint?.kind === 'ipc_command' ? 'ipc_host' : 'gateway';
  const entryLabel =
    entryPoint !== undefined && entryPoint.label.trim().length > 0
      ? entryPoint.label
      : codeMap.manifest.appId;
  const entrySublabel =
    entryPoint !== undefined
      ? `${entryPoint.file}:${String(entryPoint.line)}`
      : codeMap.manifest.appId;

  const entryNode: ArchitectureNode = {
    id: 'arch:entry',
    kind: entryKind,
    label: entryLabel,
    sublabel: entrySublabel,
  };
  nodes.push(entryNode);
  seenNodeIds.add(entryNode.id);

  edges.push({
    id: 'arch-edge:caller-entry',
    fromNodeId: 'arch:caller',
    toNodeId: 'arch:entry',
    label: entryPoint?.kind === 'ipc_command' ? 'ipc_invoke' : 'invoke',
    kind: entryPoint?.kind === 'ipc_command' ? 'ipc_invoke' : 'http_egress',
  });

  const serviceNodes = codeMap.nodes
    .filter((node) => node.kind === 'service')
    .sort((a, b) => compareAscii(a.id, b.id));

  for (const node of serviceNodes) {
    const archId = `arch:service:${node.id}`;
    serviceArchNodeByCodeNodeId.set(node.id, archId);
    if (!seenNodeIds.has(archId)) {
      seenNodeIds.add(archId);
      nodes.push({
        id: archId,
        kind: 'service',
        label: node.symbol.trim().length > 0 ? node.symbol : node.id,
        sublabel: `${node.location.file}:${String(node.location.line)}`,
      });
      edges.push({
        id: `arch-edge:entry-${node.id}`,
        fromNodeId: 'arch:entry',
        toNodeId: archId,
        label: 'call',
        kind: entryPoint?.kind === 'ipc_command' ? 'ipc_invoke' : 'http_egress',
      });
    }
  }

  const sortedBoundaryEdges = [...codeMap.boundaryEdges].sort((a, b) =>
    compareAscii(a.id, b.id),
  );

  for (const boundaryEdge of sortedBoundaryEdges) {
    const targetKind = targetArchKindForBoundary(boundaryEdge.kind);
    const targetLabel = targetArchLabelForBoundary(boundaryEdge);
    const targetNodeId = `arch:${targetKind}:${slugifyIdPart(`${boundaryEdge.kind}-${targetLabel}`)}`;

    if (!seenNodeIds.has(targetNodeId)) {
      seenNodeIds.add(targetNodeId);
      nodes.push({
        id: targetNodeId,
        kind: targetKind,
        label: targetLabel,
        sublabel: boundaryEdge.kind,
      });
    }

    const fromNodeId =
      serviceArchNodeByCodeNodeId.get(boundaryEdge.sourceNodeId) ?? 'arch:entry';
    const archEdgeId = `arch-edge:${boundaryEdge.id}`;
    edges.push({
      id: archEdgeId,
      fromNodeId,
      toNodeId: targetNodeId,
      label: boundaryEdge.staticKey ?? boundaryEdge.kind,
      kind: boundaryEdge.kind,
    });

    boundaryArchTargetByEdgeId.set(boundaryEdge.id, targetNodeId);
    archEdgeIdByBoundaryEdgeId.set(boundaryEdge.id, archEdgeId);
  }

  return {
    nodes,
    edges,
    serviceArchNodeByCodeNodeId,
    boundaryArchTargetByEdgeId,
    archEdgeIdByBoundaryEdgeId,
  };
}

function classifyStepState(
  step: ExecutionStep,
  currentState: string,
  isLastStep: boolean,
  totalSteps: number,
): string {
  if (
    step.kind === 'throw' ||
    step.kind === 'catch' ||
    step.boundaryEdges.some((edge) => edge.kind === 'throw')
  ) {
    return 'FAILED';
  }
  if (step.boundaryEdges.some((edge) => edge.kind === 'db_query')) {
    return 'QUERYING';
  }
  if (
    step.boundaryEdges.some(
      (edge) => edge.kind === 'http_egress' || edge.kind === 'ipc_invoke',
    )
  ) {
    return 'EGRESS';
  }
  if (step.kind === 'entry' || step.kind === 'handler') {
    if (step.certainty === "Can't tell" && totalSteps <= 1) {
      return 'INDETERMINATE';
    }
    return 'VALIDATING';
  }
  if (step.kind === 'return') {
    return step.certainty === "Can't tell" ? 'INDETERMINATE' : 'COMPLETED';
  }
  if (step.certainty === "Can't tell") {
    return 'INDETERMINATE';
  }
  if (
    step.kind === 'branch' ||
    step.kind === 'branch_arm' ||
    step.kind === 'flag'
  ) {
    return 'BRANCHING';
  }
  if (step.kind === 'log') {
    return isLastStep || currentState === 'INIT' ? 'COMPLETED' : currentState;
  }
  if (step.kind === 'service' || step.kind === 'call') {
    const lowerSymbol = step.symbol.toLowerCase();
    if (lowerSymbol.includes('query') || lowerSymbol.includes('prepare')) {
      return 'QUERYING';
    }
    if (lowerSymbol.includes('send') || lowerSymbol.includes('fetch')) {
      return 'EGRESS';
    }
    return 'VALIDATING';
  }
  return 'VALIDATING';
}

function deriveTransitionGuard(step: ExecutionStep): string | undefined {
  const firstArm = step.untakenArms[0];
  if (firstArm !== undefined && firstArm.flipCondition.trim().length > 0) {
    return `unless ${singleLineText(firstArm.flipCondition)}`;
  }
  if (step.certainty === "Can't tell") {
    return 'no telemetry';
  }
  if (step.kind === 'flag') {
    return 'flag evaluated';
  }
  return undefined;
}

/**
 * Collect `EvidenceItem.id` sets keyed by `stepNumber` for `'Evidenced'` execution steps only.
 */
export function collectEvidencedItemIdsByStepNumber(
  stepModel: StepModel,
): ReadonlyMap<number, ReadonlySet<string>> {
  const byStep = new Map<number, Set<string>>();
  for (const step of stepModel.steps) {
    if (step.certainty !== 'Evidenced') {
      continue;
    }
    const ids = new Set<string>();
    for (const item of step.evidence) {
      if (item.id.trim().length > 0) {
        ids.add(item.id);
      }
    }
    byStep.set(step.stepNumber, ids);
  }
  return byStep;
}

/**
 * Verify that a `SafetyProperty` satisfies the epistemic invariant: non-empty
 * `evidenceRefs` and `relatedStepNumbers`, every related step exists in `StepModel`,
 * and every ref in `evidenceRefs` belongs to an `'Evidenced'` step among `relatedStepNumbers`.
 */
export function isSafetyPropertyVerifiedEvidenced(
  prop: SafetyProperty,
  stepModel: StepModel,
  evidencedIdsByStepNumber: ReadonlyMap<number, ReadonlySet<string>> = collectEvidencedItemIdsByStepNumber(stepModel),
): boolean {
  if (prop.evidenceRefs.length === 0 || prop.relatedStepNumbers.length === 0) {
    return false;
  }
  const existingStepNumbers = new Set(stepModel.steps.map((s) => s.stepNumber));
  const allowedIdsForRelatedSteps = new Set<string>();
  for (const stepNum of prop.relatedStepNumbers) {
    if (!existingStepNumbers.has(stepNum)) {
      return false;
    }
    const stepEvIds = evidencedIdsByStepNumber.get(stepNum);
    if (stepEvIds !== undefined) {
      for (const id of stepEvIds) {
        allowedIdsForRelatedSteps.add(id);
      }
    }
  }
  return prop.evidenceRefs.every((ref) => allowedIdsForRelatedSteps.has(ref));
}

/**
 * Enforce the epistemic `SafetyProperty` rule: a property may carry `status: 'verified'`
 * only when `evidenceRefs` and `relatedStepNumbers` are non-empty, every related step
 * exists in `StepModel`, and every ref in `evidenceRefs` belongs to an `'Evidenced'` step
 * in `relatedStepNumbers`; otherwise it is downgraded to `"Can't tell"`.
 */
export function enforceSafetyPropertyEpistemicRule(
  properties: readonly SafetyProperty[],
  stepModel: StepModel,
): readonly SafetyProperty[] {
  const evidencedIdsByStepNumber = collectEvidencedItemIdsByStepNumber(stepModel);

  return properties.map((prop) => {
    const hasVerifiedEvidence = isSafetyPropertyVerifiedEvidenced(
      prop,
      stepModel,
      evidencedIdsByStepNumber,
    );
    const status =
      prop.status === 'verified' && !hasVerifiedEvidence
        ? "Can't tell"
        : prop.status;

    return {
      ...prop,
      status,
      relatedStepNumbers:
        prop.relatedStepNumbers.length > 0 ? prop.relatedStepNumbers : [1],
    };
  });
}

function synthesizeDefaultSafetyProperties(
  stepModel: StepModel,
): readonly SafetyProperty[] {
  const sortedSteps = [...stepModel.steps].sort(
    (a, b) => a.stepNumber - b.stepNumber,
  );
  const properties: SafetyProperty[] = [];

  const evidencedBoundaryStep =
    sortedSteps.find(
      (step) =>
        step.certainty === 'Evidenced' &&
        step.boundaryEdges.length > 0 &&
        step.evidence.length > 0,
    ) ??
    sortedSteps.find(
      (step) => step.certainty === 'Evidenced' && step.evidence.length > 0,
    );

  if (evidencedBoundaryStep !== undefined) {
    const firstEvidence = evidencedBoundaryStep.evidence[0];
    if (firstEvidence !== undefined) {
      properties.push({
        id: `sp:verified:${evidencedBoundaryStep.stepId}`,
        statement: `Execution at ${evidencedBoundaryStep.symbol} is backed by masked telemetry evidence.`,
        status: 'verified',
        relatedStepNumbers: [evidencedBoundaryStep.stepNumber],
        evidenceRefs: [firstEvidence.id],
      });
    }
  }

  const cantTellStep =
    sortedSteps.find(
      (step) =>
        step.certainty === "Can't tell" &&
        (step.kind === 'branch' ||
          step.kind === 'service' ||
          step.kind === 'unresolved'),
    ) ?? sortedSteps.find((step) => step.certainty === "Can't tell");

  if (cantTellStep !== undefined) {
    properties.push({
      id: `sp:cant-tell:${cantTellStep.stepId}`,
      statement: `Runtime branch behavior at ${cantTellStep.symbol} cannot be verified without instrumentation.`,
      status: "Can't tell",
      relatedStepNumbers: [cantTellStep.stepNumber],
      evidenceRefs: [],
    });
  }

  if (properties.length === 0) {
    const firstStep = sortedSteps[0];
    properties.push({
      id: `sp:proposed:${stepModel.entryPointId}`,
      statement: `Static entry point ${stepModel.entryPointId} awaits runtime trace verification.`,
      status: 'proposed',
      relatedStepNumbers: [firstStep?.stepNumber ?? 1],
      evidenceRefs: [],
    });
  }

  return properties;
}

function buildStepCaption(step: ExecutionStep): string {
  const reason = singleLineText(step.certaintyReason);
  const symbol = singleLineText(step.symbol);
  if (reason.length > 0) {
    return `${symbol} (${step.certainty}) — ${reason}`;
  }
  return `${symbol} (${step.certainty})`;
}

/**
 * Deterministically build and validate a synchronized `VisualStage` from a
 * `CodeMap`, `StepModel`, optional Playwright `LinkedUiFramesResult`, and
 * epistemically gated `SafetyProperty` records.
 */
export function buildVisualStageForCase(
  input: BuildVisualStageInput,
): VisualStage {
  const { codeMap, stepModel, linkedUiFrames } = input;
  const entryPoint =
    codeMap.entryPoints.find((ep) => ep.id === stepModel.entryPointId) ??
    codeMap.entryPoints[0];

  const {
    nodes,
    edges,
    serviceArchNodeByCodeNodeId,
    boundaryArchTargetByEdgeId,
    archEdgeIdByBoundaryEdgeId,
  } = buildArchitectureGraph(codeMap, entryPoint);

  const sortedSteps = [...stepModel.steps].sort(
    (a, b) => a.stepNumber - b.stepNumber,
  );

  const initialState = 'INIT';
  const stateOrder: string[] = [initialState];
  const seenStates = new Set<string>([initialState]);
  const transitions: StateMachineTransition[] = [];
  const stageSteps: VisualStageStep[] = [];

  let currentState = initialState;

  for (let i = 0; i < sortedSteps.length; i += 1) {
    const step = sortedSteps[i];
    if (step === undefined) {
      continue;
    }
    const isLastStep = i === sortedSteps.length - 1;
    const nextState = classifyStepState(
      step,
      currentState,
      isLastStep,
      sortedSteps.length,
    );

    if (!seenStates.has(nextState)) {
      seenStates.add(nextState);
      stateOrder.push(nextState);
    }

    const transitionId = `tr:step-${String(step.stepNumber)}`;
    const guard = deriveTransitionGuard(step);
    const eventLabel =
      singleLineText(step.symbol).length > 0
        ? singleLineText(step.symbol)
        : step.stepId;

    transitions.push({
      id: transitionId,
      fromState: currentState,
      toState: nextState,
      event: eventLabel,
      ...(guard !== undefined ? { guard } : {}),
    });
    currentState = nextState;

    const activeNodeIds: string[] = [];
    const activeEdgeIds: string[] = [];
    const seenActiveNodes = new Set<string>();
    const seenActiveEdges = new Set<string>();

    const pushActiveNode = (nodeId: string): void => {
      if (!seenActiveNodes.has(nodeId)) {
        seenActiveNodes.add(nodeId);
        activeNodeIds.push(nodeId);
      }
    };
    const pushActiveEdge = (edgeId: string): void => {
      if (!seenActiveEdges.has(edgeId)) {
        seenActiveEdges.add(edgeId);
        activeEdgeIds.push(edgeId);
      }
    };

    if (step.kind === 'entry' || step.kind === 'handler') {
      pushActiveNode('arch:caller');
      pushActiveNode('arch:entry');
      pushActiveEdge('arch-edge:caller-entry');
    }

    const serviceArchId = serviceArchNodeByCodeNodeId.get(step.nodeId);
    if (serviceArchId !== undefined) {
      pushActiveNode(serviceArchId);
      pushActiveEdge(`arch-edge:entry-${step.nodeId}`);
    }

    for (const boundaryEdge of step.boundaryEdges) {
      const sourceArch =
        serviceArchNodeByCodeNodeId.get(boundaryEdge.sourceNodeId) ??
        'arch:entry';
      pushActiveNode(sourceArch);

      const targetArch = boundaryArchTargetByEdgeId.get(boundaryEdge.id);
      if (targetArch !== undefined) {
        pushActiveNode(targetArch);
      }

      const archEdgeId = archEdgeIdByBoundaryEdgeId.get(boundaryEdge.id);
      if (archEdgeId !== undefined) {
        pushActiveEdge(archEdgeId);
      }
    }

    if (activeNodeIds.length === 0) {
      pushActiveNode('arch:entry');
    }

    const frameBinding = linkedUiFrames?.stepFrameBindings[String(step.stepNumber)];

    stageSteps.push({
      stepNumber: step.stepNumber,
      executionStepId: step.stepId,
      caption: buildStepCaption(step),
      activeArchitectureNodeIds: activeNodeIds,
      activeArchitectureEdgeIds: activeEdgeIds,
      ...(frameBinding !== undefined ? { uiFrameId: frameBinding.frameId } : {}),
      activeState: nextState,
      transitionId,
    });
  }

  const rawSafetyProperties =
    input.safetyProperties !== undefined && input.safetyProperties.length > 0
      ? input.safetyProperties
      : synthesizeDefaultSafetyProperties(stepModel);

  const safetyProperties = enforceSafetyPropertyEpistemicRule(
    rawSafetyProperties,
    stepModel,
  );

  const stage: VisualStage = {
    schemaVersion: SCHEMA_VERSION,
    commitSha: stepModel.commitSha,
    entryPointId: stepModel.entryPointId,
    availableModes: [...VISUAL_STAGE_MODES],
    steps: stageSteps,
    architecture: {
      nodes,
      edges,
    },
    uiFrames: linkedUiFrames?.uiFrames ?? [],
    stateMachine: {
      initialState,
      states: stateOrder,
      transitions,
    },
    safetyProperties,
  };

  const validation = validateVisualStage(stage);
  if (!validation.ok) {
    const details = validation.errors
      .map((err) => `${err.path}: ${err.message}`)
      .join('; ');
    throw new Error(`Invalid VisualStage generated: ${details}`);
  }

  return stage;
}
