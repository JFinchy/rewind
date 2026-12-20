import {
  SCHEMA_VERSION,
  assertStepThroughPayloadSafe,
  validateStepModel,
  type BoundaryEdge,
  type Certainty,
  type CertaintySummary,
  type CodeNode,
  type EntryPoint,
  type EvidenceItem,
  type ExecutionStep,
  type StepModel,
  type StepThroughInput,
  type TelemetryLog,
  type UntakenArm,
} from '@rewind/core-model';
import { buildDataTimeline } from './data-timeline.js';
import {
  evaluateBoundaryEdgeRule,
  evaluateEntrySpanMatch,
  mergeAndDeduplicateLogs,
  type RuleEvaluationResult,
} from './rules.js';

interface BranchArmContext {
  readonly certainty: Certainty;
  readonly reason: string;
  readonly evidence: readonly EvidenceItem[];
  readonly conflicting: boolean;
}

interface BranchFlagEvaluation {
  readonly flagKey: string;
  readonly flagBooleanValue: boolean;
  readonly evidence: readonly EvidenceItem[];
}

function deduplicateEvidence(
  items: readonly EvidenceItem[],
): readonly EvidenceItem[] {
  const seen = new Set<string>();
  const result: EvidenceItem[] = [];
  for (const item of items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      result.push(item);
    }
  }
  return result;
}

function resolveEntryPoint(
  input: StepThroughInput,
  commitMismatch: boolean,
  warnings: string[],
): EntryPoint {
  const { entryPoints } = input.map;
  if (input.entryPointId !== undefined) {
    const found = entryPoints.find((ep) => ep.id === input.entryPointId);
    if (found === undefined) {
      throw new Error(`EntryPoint not found: ${input.entryPointId}`);
    }
    return found;
  }

  const firstEntry = entryPoints[0];
  if (firstEntry === undefined) {
    throw new Error('CodeMap contains no entryPoints');
  }

  const matched: EntryPoint[] = [];
  for (const ep of entryPoints) {
    const res = evaluateEntrySpanMatch(ep, input.trace, { commitMismatch });
    if (res.matched) {
      matched.push(ep);
    }
  }

  if (matched.length === 1 && matched[0] !== undefined) {
    return matched[0];
  }

  if (matched.length > 1 && matched[0] !== undefined) {
    warnings.push(
      `Multiple entryPoints (${String(matched.length)}) matched trace spans; selected "${matched[0].id}"`,
    );
    return matched[0];
  }

  warnings.push(
    `No entryPoint evidenced by R1_ENTRY_SPAN_MATCH; falling back to "${firstEntry.id}"`,
  );
  return firstEntry;
}

function findRootCodeNode(
  nodes: readonly CodeNode[],
  entryPoint: EntryPoint,
): CodeNode | undefined {
  return (
    nodes.find(
      (n) =>
        n.kind === 'entry' &&
        n.location.file === entryPoint.file &&
        n.location.line === entryPoint.line,
    ) ??
    nodes.find(
      (n) => n.kind === 'entry' && n.symbol === entryPoint.symbol,
    ) ??
    nodes.find(
      (n) =>
        n.location.file === entryPoint.file &&
        n.location.line === entryPoint.line,
    ) ??
    nodes.find((n) => n.symbol === entryPoint.symbol)
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isNegatedFlagCondition(
  condition: string | undefined,
  flagKey: string,
): boolean {
  if (condition === undefined) {
    return false;
  }
  const expr = condition.trim();
  if (expr.length === 0 || expr.includes('&&') || expr.includes('||')) {
    return false;
  }
  const escaped = escapeRegExp(flagKey);
  if (
    new RegExp(`^!\\s*\\(?\\s*(?:[A-Za-z0-9_$.]+\\.)?${escaped}\\s*\\)?$`).test(
      expr,
    )
  ) {
    return true;
  }
  if (
    new RegExp(
      `^(?:[A-Za-z0-9_$.]+\\.)?${escaped}\\s*(?:===?\\s*false|!==?\\s*true)$`,
    ).test(expr)
  ) {
    return true;
  }
  return false;
}

function computeFlipCondition(
  branchNode: CodeNode,
  armNode: CodeNode,
  flagEval: BranchFlagEvaluation | undefined,
): string {
  if (flagEval !== undefined) {
    const negated = isNegatedFlagCondition(branchNode.condition, flagEval.flagKey);
    if (armNode.armLabel === 'then') {
      return negated
        ? `${flagEval.flagKey} === false`
        : `${flagEval.flagKey} === true`;
    }
    if (armNode.armLabel === 'else') {
      return negated
        ? `${flagEval.flagKey} === true`
        : `${flagEval.flagKey} === false`;
    }
  }

  const cond = branchNode.condition;
  if (cond !== undefined && cond.length > 0) {
    if (armNode.armLabel === 'then') {
      return cond;
    }
    if (armNode.armLabel === 'else') {
      return `!(${cond})`;
    }
    return `!(${cond})`;
  }

  if (armNode.armLabel === 'else') {
    return '!(condition)';
  }
  return armNode.symbol;
}

/**
 * Reconcile a masked, read-only `NormalizedTrace` + `TelemetryLog[]` against a
 * deterministic `CodeMap` to produce a validated `StepModel`.
 *
 * Enforces Zero-PII & Read-Only safety invariants before inspecting telemetry,
 * downgrades certainty to `"Can't tell"` on commit SHA mismatch or missing/
 * masked/corrupted deciding datums, and proves branch arms bottom-up.
 */
export function stepThrough(input: StepThroughInput): StepModel {
  const safety = assertStepThroughPayloadSafe(input.trace.payloadMeta);
  if (!safety.ok) {
    const details = safety.errors.map((e) => e.message).join('; ');
    throw new Error(`Unsafe Step-Through payload refused: ${details}`);
  }

  const warnings: string[] = [];
  const mergedLogs: TelemetryLog[] = mergeAndDeduplicateLogs(
    input.trace.logs,
    input.logs,
  );

  const commitMismatch =
    input.trace.commitSha !== undefined &&
    input.trace.commitSha !== input.manifest.commitSha;
  if (commitMismatch) {
    warnings.push(
      `Commit SHA mismatch: trace "${input.trace.commitSha ?? ''}" vs manifest "${input.manifest.commitSha}"`,
    );
  }

  const entryPoint = resolveEntryPoint(input, commitMismatch, warnings);

  const nodeById = new Map<string, CodeNode>();
  for (const node of input.map.nodes) {
    if (!nodeById.has(node.id)) {
      nodeById.set(node.id, node);
    }
  }

  const edgesBySourceNodeId = new Map<string, BoundaryEdge[]>();
  for (const edge of input.map.boundaryEdges) {
    const existing = edgesBySourceNodeId.get(edge.sourceNodeId);
    if (existing !== undefined) {
      existing.push(edge);
    } else {
      edgesBySourceNodeId.set(edge.sourceNodeId, [edge]);
    }
  }

  const r1Result = evaluateEntrySpanMatch(entryPoint, input.trace, {
    commitMismatch,
  });

  const edgeResultById = new Map<string, RuleEvaluationResult>();
  for (const edge of input.map.boundaryEdges) {
    edgeResultById.set(
      edge.id,
      evaluateBoundaryEdgeRule(edge, input.trace, mergedLogs, {
        commitMismatch,
      }),
    );
  }

  const rootNode = findRootCodeNode(input.map.nodes, entryPoint);
  const steps: ExecutionStep[] = [];

  if (rootNode === undefined) {
    warnings.push(
      `No root CodeNode found for entryPoint "${entryPoint.id}"; synthesized entry step`,
    );
    const certainty: Certainty = r1Result.matched ? 'Evidenced' : "Can't tell";
    steps.push({
      stepId: 'step-1',
      stepNumber: 1,
      nodeId: entryPoint.id,
      kind: 'entry',
      symbol: entryPoint.symbol,
      location: {
        file: entryPoint.file,
        line: entryPoint.line,
        ...(entryPoint.endLine !== undefined
          ? { endLine: entryPoint.endLine }
          : {}),
      },
      depth: 0,
      certainty,
      certaintyReason: r1Result.matched ? r1Result.summary : r1Result.reason,
      evidence: r1Result.matched ? r1Result.evidence : [],
      untakenArms: [],
      boundaryEdges: [],
      ...(r1Result.matched && r1Result.durationMs !== undefined
        ? { durationMs: r1Result.durationMs }
        : {}),
    });
  } else {
    const hasDirectOrDescendantEvidence = (
      nodeId: string,
      visited: Set<string>,
    ): boolean => {
      if (visited.has(nodeId)) {
        return false;
      }
      visited.add(nodeId);

      if (nodeId === rootNode.id && r1Result.matched) {
        return true;
      }

      const node = nodeById.get(nodeId);
      if (node === undefined || node.kind === 'unresolved' || !node.resolved) {
        return false;
      }

      const nodeEdges = edgesBySourceNodeId.get(nodeId) ?? [];
      for (const edge of nodeEdges) {
        const res = edgeResultById.get(edge.id);
        if (res?.matched === true) {
          return true;
        }
      }

      for (const childId of node.childrenIds) {
        if (hasDirectOrDescendantEvidence(childId, visited)) {
          return true;
        }
      }

      return false;
    };

    const findBranchFlagEvaluation = (
      branchNode: CodeNode,
    ): BranchFlagEvaluation | undefined => {
      const candidateNodeIds: string[] = [branchNode.id];
      for (const childId of branchNode.childrenIds) {
        const child = nodeById.get(childId);
        if (child !== undefined && child.kind === 'flag') {
          candidateNodeIds.push(child.id);
        }
      }
      if (branchNode.parentId !== null) {
        const parent = nodeById.get(branchNode.parentId);
        if (parent !== undefined && parent.kind === 'flag') {
          candidateNodeIds.push(parent.id);
        }
      }

      const matchedFlags: BranchFlagEvaluation[] = [];
      for (const cid of candidateNodeIds) {
        const edges = edgesBySourceNodeId.get(cid) ?? [];
        for (const edge of edges) {
          if (edge.kind !== 'feature_flag') {
            continue;
          }
          const res = edgeResultById.get(edge.id);
          if (
            res?.matched === true &&
            res.flagKey !== undefined &&
            res.flagBooleanValue !== undefined
          ) {
            matchedFlags.push({
              flagKey: res.flagKey,
              flagBooleanValue: res.flagBooleanValue,
              evidence: res.evidence,
            });
          }
        }
      }

      const first = matchedFlags[0];
      if (first === undefined) {
        return undefined;
      }
      for (const candidate of matchedFlags) {
        if (
          candidate.flagKey !== first.flagKey ||
          candidate.flagBooleanValue !== first.flagBooleanValue
        ) {
          return undefined;
        }
      }
      return first;
    };

    const walkVisited = new Set<string>();

    const pushStep = (params: {
      readonly node: CodeNode;
      readonly depth: number;
      readonly certainty: Certainty;
      readonly certaintyReason: string;
      readonly evidence: readonly EvidenceItem[];
      readonly untakenArms: readonly UntakenArm[];
      readonly boundaryEdges: readonly BoundaryEdge[];
      readonly durationMs?: number;
    }): void => {
      const stepNumber = steps.length + 1;
      steps.push({
        stepId: `step-${String(stepNumber)}`,
        stepNumber,
        nodeId: params.node.id,
        kind: params.node.kind,
        symbol: params.node.symbol,
        location: params.node.location,
        depth: params.depth,
        certainty: params.certainty,
        certaintyReason: params.certaintyReason,
        evidence: params.evidence,
        untakenArms: params.untakenArms,
        boundaryEdges: params.boundaryEdges,
        ...(params.durationMs !== undefined
          ? { durationMs: params.durationMs }
          : {}),
      });
    };

    const visitNode = (
      nodeId: string,
      depth: number,
      parentCertainty: Certainty,
      insideConflictingBranch: boolean,
      armContext?: BranchArmContext,
    ): void => {
      if (walkVisited.has(nodeId)) {
        return;
      }
      walkVisited.add(nodeId);

      const node = nodeById.get(nodeId);
      if (node === undefined) {
        warnings.push(`Missing CodeNode "${nodeId}" referenced in childrenIds`);
        return;
      }

      const nodeEdges = edgesBySourceNodeId.get(node.id) ?? [];
      const directEvidence: EvidenceItem[] = [];
      let firstDurationMs: number | undefined;

      if (node.id === rootNode.id && r1Result.matched) {
        directEvidence.push(...r1Result.evidence);
        if (r1Result.durationMs !== undefined) {
          firstDurationMs = r1Result.durationMs;
        }
      }

      let matchedEdgeCount = 0;
      const matchedSummaries: string[] = [];
      for (const edge of nodeEdges) {
        const res = edgeResultById.get(edge.id);
        if (res?.matched === true) {
          matchedEdgeCount += 1;
          directEvidence.push(...res.evidence);
          matchedSummaries.push(res.summary);
          if (firstDurationMs === undefined && res.durationMs !== undefined) {
            firstDurationMs = res.durationMs;
          }
        }
      }

      if (node.kind === 'branch') {
        const flagEval = findBranchFlagEvaluation(node);
        const nonArmChildIds: string[] = [];
        const armNodes: CodeNode[] = [];

        for (const childId of node.childrenIds) {
          const child = nodeById.get(childId);
          if (child === undefined) {
            warnings.push(
              `Missing CodeNode "${childId}" referenced in childrenIds`,
            );
            continue;
          }
          if (child.kind === 'branch_arm') {
            armNodes.push(child);
          } else {
            nonArmChildIds.push(childId);
          }
        }

        const flagNegated =
          flagEval !== undefined &&
          isNegatedFlagCondition(node.condition, flagEval.flagKey);
        const effectiveBranchTruthy =
          flagEval !== undefined
            ? flagNegated
              ? !flagEval.flagBooleanValue
              : flagEval.flagBooleanValue
            : undefined;

        const armEvaluations = armNodes.map((arm) => {
          const descendantEvidenced = hasDirectOrDescendantEvidence(
            arm.id,
            new Set([node.id]),
          );
          const flagMatchesArm =
            effectiveBranchTruthy !== undefined &&
            ((effectiveBranchTruthy === true && arm.armLabel === 'then') ||
              (effectiveBranchTruthy === false && arm.armLabel === 'else'));
          const evidenced = descendantEvidenced || flagMatchesArm;
          const armEvidence = flagMatchesArm && flagEval !== undefined ? flagEval.evidence : [];
          return {
            arm,
            evidenced,
            descendantEvidenced,
            flagMatchesArm,
            armEvidence,
          };
        });

        const evidencedArms = armEvaluations.filter((entry) => entry.evidenced);

        let branchCertainty: Certainty;
        let branchReason: string;
        let branchEvidence: readonly EvidenceItem[];
        let untakenArms: UntakenArm[] = [];
        const conflicting = evidencedArms.length >= 2;

        if (insideConflictingBranch) {
          branchCertainty = "Can't tell";
          branchReason =
            'Parent branch had conflicting telemetry across multiple arms';
          branchEvidence = [];
        } else if (evidencedArms.length === 1 && evidencedArms[0] !== undefined) {
          const taken = evidencedArms[0];
          branchCertainty = 'Evidenced';
          branchEvidence = deduplicateEvidence([
            ...directEvidence,
            ...taken.armEvidence,
          ]);
          const takenLabel = taken.arm.armLabel ?? taken.arm.symbol;
          branchReason = taken.flagMatchesArm && flagEval !== undefined
            ? `Branch arm "${takenLabel}" evidenced by feature flag "${flagEval.flagKey}" = ${String(flagEval.flagBooleanValue)}`
            : `Branch arm "${takenLabel}" evidenced by descendant telemetry`;

          untakenArms = armEvaluations
            .filter((entry) => entry.arm.id !== taken.arm.id)
            .map((entry) => ({
              nodeId: entry.arm.id,
              label: entry.arm.armLabel ?? entry.arm.symbol,
              location: entry.arm.location,
              flipCondition: computeFlipCondition(node, entry.arm, flagEval),
              ...(flagEval !== undefined ? { flagKey: flagEval.flagKey } : {}),
              reason:
                taken.flagMatchesArm && flagEval !== undefined
                  ? `Feature flag "${flagEval.flagKey}" evaluated to ${String(flagEval.flagBooleanValue)}`
                  : `Telemetry evidenced sibling arm "${takenLabel}"`,
            }));
        } else if (conflicting) {
          branchCertainty = "Can't tell";
          branchReason =
            'Conflicting telemetry evidence matched multiple branch arms';
          branchEvidence = deduplicateEvidence(directEvidence);
        } else {
          branchCertainty = "Can't tell";
          branchReason = commitMismatch
            ? 'Commit SHA mismatch invalidates branch telemetry evidence'
            : 'No telemetry evidence distinguishes which branch arm executed';
          branchEvidence = deduplicateEvidence(directEvidence);
        }

        pushStep({
          node,
          depth,
          certainty: branchCertainty,
          certaintyReason: branchReason,
          evidence: branchEvidence,
          untakenArms,
          boundaryEdges: nodeEdges,
          ...(firstDurationMs !== undefined
            ? { durationMs: firstDurationMs }
            : {}),
        });

        for (const nonArmId of nonArmChildIds) {
          visitNode(
            nonArmId,
            depth + 1,
            branchCertainty,
            insideConflictingBranch || conflicting,
          );
        }

        if (
          !insideConflictingBranch &&
          evidencedArms.length === 1 &&
          evidencedArms[0] !== undefined
        ) {
          const taken = evidencedArms[0];
          const takenLabel = taken.arm.armLabel ?? taken.arm.symbol;
          const reason =
            taken.flagMatchesArm && flagEval !== undefined
              ? `Branch arm "${takenLabel}" evidenced by feature flag "${flagEval.flagKey}" = ${String(flagEval.flagBooleanValue)}`
              : `Branch arm "${takenLabel}" evidenced by descendant telemetry`;
          visitNode(taken.arm.id, depth + 1, branchCertainty, false, {
            certainty: 'Evidenced',
            reason,
            evidence: taken.armEvidence,
            conflicting: false,
          });
        } else {
          const armReason = conflicting
            ? 'Conflicting telemetry evidence matched multiple branch arms'
            : commitMismatch
              ? 'Commit SHA mismatch invalidates branch arm evidence'
              : 'Branch arm execution cannot be determined from telemetry';
          for (const entry of armEvaluations) {
            visitNode(
              entry.arm.id,
              depth + 1,
              "Can't tell",
              insideConflictingBranch || conflicting,
              {
                certainty: "Can't tell",
                reason: armReason,
                evidence: [],
                conflicting: insideConflictingBranch || conflicting,
              },
            );
          }
        }
        return;
      }

      if (node.kind === 'branch_arm') {
        let armCertainty: Certainty;
        let armReason: string;
        let armEvidence: readonly EvidenceItem[];
        let armConflicting = insideConflictingBranch;

        if (armContext !== undefined) {
          armCertainty = armContext.certainty;
          armReason = armContext.reason;
          armEvidence = deduplicateEvidence([
            ...directEvidence,
            ...armContext.evidence,
          ]);
          armConflicting = armContext.conflicting;
        } else if (
          !insideConflictingBranch &&
          hasDirectOrDescendantEvidence(node.id, new Set())
        ) {
          armCertainty = 'Evidenced';
          armReason = 'Branch arm evidenced by descendant telemetry';
          armEvidence = deduplicateEvidence(directEvidence);
        } else {
          armCertainty = "Can't tell";
          armReason =
            'Branch arm execution cannot be determined from telemetry';
          armEvidence = [];
        }

        pushStep({
          node,
          depth,
          certainty: armCertainty,
          certaintyReason: armReason,
          evidence: armEvidence,
          untakenArms: [],
          boundaryEdges: nodeEdges,
          ...(firstDurationMs !== undefined
            ? { durationMs: firstDurationMs }
            : {}),
        });

        for (const childId of node.childrenIds) {
          visitNode(childId, depth + 1, armCertainty, armConflicting);
        }
        return;
      }

      if (node.kind === 'unresolved' || !node.resolved) {
        pushStep({
          node,
          depth,
          certainty: "Can't tell",
          certaintyReason:
            node.unresolvedReason ?? 'Node could not be statically resolved',
          evidence: [],
          untakenArms: [],
          boundaryEdges: nodeEdges,
        });
        for (const childId of node.childrenIds) {
          visitNode(
            childId,
            depth + 1,
            "Can't tell",
            insideConflictingBranch,
          );
        }
        return;
      }

      let certainty: Certainty;
      let certaintyReason: string;
      let evidence: readonly EvidenceItem[] = deduplicateEvidence(directEvidence);

      if (insideConflictingBranch) {
        certainty = "Can't tell";
        certaintyReason =
          'Parent branch had conflicting telemetry across multiple arms';
        evidence = [];
      } else if (node.id === rootNode.id) {
        if (r1Result.matched) {
          certainty = 'Evidenced';
          certaintyReason = r1Result.summary;
        } else if (matchedEdgeCount > 0) {
          certainty = 'Evidenced';
          certaintyReason = matchedSummaries.join('; ');
        } else {
          certainty = "Can't tell";
          certaintyReason = commitMismatch
            ? 'Commit SHA mismatch invalidates entry evidence'
            : r1Result.reason;
        }
      } else if (evidence.length > 0) {
        certainty = 'Evidenced';
        certaintyReason =
          matchedSummaries.length > 0
            ? matchedSummaries.join('; ')
            : 'Matched telemetry evidence';
      } else if (
        nodeEdges.length > 0 ||
        node.kind === 'log' ||
        node.kind === 'flag' ||
        node.kind === 'throw'
      ) {
        certainty = "Can't tell";
        if (commitMismatch) {
          certaintyReason = 'Commit SHA mismatch invalidates boundary evidence';
        } else {
          const firstEdge = nodeEdges[0];
          const firstRes =
            firstEdge !== undefined ? edgeResultById.get(firstEdge.id) : undefined;
          certaintyReason =
            firstRes !== undefined && !firstRes.matched
              ? firstRes.reason
              : `No telemetry evidence matched ${node.kind} boundary`;
        }
      } else if (
        parentCertainty === 'Evidenced' ||
        parentCertainty === 'Inferred'
      ) {
        certainty = 'Inferred';
        certaintyReason = 'Reachable within evidenced execution block';
      } else {
        certainty = "Can't tell";
        certaintyReason = 'Parent execution block is not evidenced';
      }

      pushStep({
        node,
        depth,
        certainty,
        certaintyReason,
        evidence,
        untakenArms: [],
        boundaryEdges: nodeEdges,
        ...(certainty === 'Evidenced' && firstDurationMs !== undefined
          ? { durationMs: firstDurationMs }
          : {}),
      });

      for (const childId of node.childrenIds) {
        visitNode(childId, depth + 1, certainty, insideConflictingBranch);
      }
    };

    visitNode(rootNode.id, 0, "Can't tell", false);
  }

  let evidenced = 0;
  let inferred = 0;
  let cantTell = 0;
  for (const step of steps) {
    if (step.certainty === 'Evidenced') {
      evidenced += 1;
    } else if (step.certainty === 'Inferred') {
      inferred += 1;
    } else {
      cantTell += 1;
    }
  }

  const certaintySummary: CertaintySummary = {
    evidenced,
    inferred,
    cantTell,
  };

  const dataTimeline = buildDataTimeline(input.trace, mergedLogs, steps);

  const model: StepModel = {
    schemaVersion: SCHEMA_VERSION,
    traceId: input.trace.traceId,
    commitSha: input.manifest.commitSha,
    entryPointId: entryPoint.id,
    certaintySummary,
    steps,
    dataTimeline,
    warnings,
  };

  const validated = validateStepModel(model);
  if (!validated.ok) {
    const details = validated.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join('; ');
    throw new Error(`Invalid StepModel produced by stepThrough: ${details}`);
  }

  return model;
}
