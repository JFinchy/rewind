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
  type NormalizedTrace,
  type StepModel,
  type StepThroughInput,
  type TelemetryLog,
  type UntakenArm,
} from '@rewind/core-model';
import { buildDataTimeline } from './data-timeline.js';
import {
  evaluateBoundaryEdgeRule,
  evaluateEntrySpanMatch,
  isUnreadable,
  mergeAndDeduplicateLogs,
  type RuleEvaluationResult,
} from './rules.js';
import { requestConflict, requestRecords } from './ownership.js';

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

interface EntryPointResolution {
  readonly entryPoint: EntryPoint;
  readonly ambiguousMatch: boolean;
}

function resolveEntryPoint(
  input: StepThroughInput,
  commitMismatch: boolean,
  warnings: string[],
): EntryPointResolution {
  const { entryPoints } = input.map;
  const entryOptions = {
    commitMismatch,
    context: input.ancestry ?? input.trace.spans,
    ...(input.services !== undefined ? { services: input.services } : {}),
  };
  /** Say so when a span fits an entry point but sits below another span. */
  const warnBelowRoot = (candidates: readonly EntryPoint[]): void => {
    const unparented: NormalizedTrace = {
      ...input.trace,
      spans: input.trace.spans.map(({ parentSpanId: _parent, kind: _kind, ...span }) => span),
    };
    for (const ep of candidates) {
      if (evaluateEntrySpanMatch(ep, unparented, { commitMismatch }).matched) {
        warnings.push(
          `A span matched entry point "${ep.label}" but is not the trace root or a server span shown to be this app's, so it does not prove the entry`,
        );
      }
    }
  };
  const matching = (trace: NormalizedTrace): EntryPoint[] =>
    entryPoints.filter((ep) => evaluateEntrySpanMatch(ep, trace, entryOptions).matched);

  if (input.entryPointId !== undefined) {
    const found = entryPoints.find((ep) => ep.id === input.entryPointId);
    if (found === undefined) {
      throw new Error(`EntryPoint not found: ${input.entryPointId}`);
    }
    const matched = matching(input.trace);
    // Naming an entry point does not prove it when the trace matches several.
    if (matched.length > 1) {
      warnings.push(
        `Multiple entryPoints (${String(matched.length)}) matched trace spans (${matched.map((e) => e.id).join(', ')}); R1 treated as ambiguous ("Can't tell")`,
      );
    } else if (!matched.includes(found)) {
      warnBelowRoot([found]);
    }
    return { entryPoint: found, ambiguousMatch: matched.length > 1 };
  }

  const firstEntry = entryPoints[0];
  if (firstEntry === undefined) {
    throw new Error('CodeMap contains no entryPoints');
  }

  const matched = matching(input.trace);

  if (matched.length === 1 && matched[0] !== undefined) {
    return { entryPoint: matched[0], ambiguousMatch: false };
  }

  if (matched.length > 1 && matched[0] !== undefined) {
    warnings.push(
      `Multiple entryPoints (${String(matched.length)}) matched trace spans (${matched.map((e) => e.id).join(', ')}); R1 treated as ambiguous ("Can't tell")`,
    );
    return { entryPoint: matched[0], ambiguousMatch: true };
  }

  warnBelowRoot(entryPoints);
  warnings.push(
    `No entryPoint evidenced by R1_ENTRY_SPAN_MATCH; falling back to "${firstEntry.id}"`,
  );
  return { entryPoint: firstEntry, ambiguousMatch: false };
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

const SIMPLE_IDENT = '[A-Za-z_$][A-Za-z0-9_$]*';
const SIMPLE_MEMBER_CHAIN = `${SIMPLE_IDENT}(?:\\.${SIMPLE_IDENT})*`;
const CALL_ARG = `(?:${SIMPLE_MEMBER_CHAIN}|'[^'\\n]*'|"[^"\\n]*"|\\d+)`;
const CALL_SUFFIX = `(?:\\(\\s*(?:${CALL_ARG}(?:\\s*,\\s*${CALL_ARG})*)?\\s*\\))?`;
const SIMPLE_FLAG_EXPR_RE = new RegExp(
  `^${SIMPLE_MEMBER_CHAIN}${CALL_SUFFIX}$`,
);
const NON_FLAG_LITERALS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'NaN',
  'Infinity',
]);
const DISALLOWED_COMPOUND_RE = /(?:&&|\|\||[?><+\-*/;])/;

function stripBalancedParens(raw: string): string {
  let current = raw.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i];
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0 && i < current.length - 1) {
          balanced = false;
          break;
        }
      }
    }
    if (!balanced || depth !== 0) {
      break;
    }
    current = current.slice(1, -1).trim();
  }
  return current;
}

function isSimpleFlagAtom(expr: string): boolean {
  const stripped = stripBalancedParens(expr.replace(/\s+/g, ' ').trim());
  if (stripped.length === 0 || NON_FLAG_LITERALS.has(stripped)) {
    return false;
  }
  return SIMPLE_FLAG_EXPR_RE.test(stripped);
}

/**
 * Classify a branch condition expression as `'positive'`, `'negated'`, or
 * `'unknown'` (failing closed on compound or non-boolean expressions).
 */
export function classifyFlagBranchCondition(
  condition: string | undefined,
): 'positive' | 'negated' | 'unknown' {
  if (condition === undefined) {
    return 'unknown';
  }
  const collapsed = stripBalancedParens(condition.replace(/\s+/g, ' ').trim());
  if (collapsed.length === 0) {
    return 'unknown';
  }

  // Strip quoted call arguments before checking for compound/arithmetic operators.
  const withoutQuotedArgs = collapsed
    .replace(/'(?:\\.|[^'\\])*'/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  if (DISALLOWED_COMPOUND_RE.test(withoutQuotedArgs)) {
    return 'unknown';
  }

  if (collapsed.startsWith('!') && !collapsed.startsWith('!=')) {
    const inner = stripBalancedParens(collapsed.slice(1));
    return isSimpleFlagAtom(inner) ? 'negated' : 'unknown';
  }

  const neqTrueMatch = /^(.+?)\s*(?:!==|!=)\s*true$/.exec(collapsed);
  if (neqTrueMatch?.[1] !== undefined) {
    return isSimpleFlagAtom(neqTrueMatch[1]) ? 'negated' : 'unknown';
  }

  const neqFalseMatch = /^(.+?)\s*(?:!==|!=)\s*false$/.exec(collapsed);
  if (neqFalseMatch?.[1] !== undefined) {
    return isSimpleFlagAtom(neqFalseMatch[1]) ? 'positive' : 'unknown';
  }

  const eqFalseMatch = /^(.+?)\s*(?:===|==)\s*false$/.exec(collapsed);
  if (eqFalseMatch?.[1] !== undefined && !eqFalseMatch[1].endsWith('!')) {
    return isSimpleFlagAtom(eqFalseMatch[1]) ? 'negated' : 'unknown';
  }

  const eqTrueMatch = /^(.+?)\s*(?:===|==)\s*true$/.exec(collapsed);
  if (eqTrueMatch?.[1] !== undefined && !eqTrueMatch[1].endsWith('!')) {
    return isSimpleFlagAtom(eqTrueMatch[1]) ? 'positive' : 'unknown';
  }

  if (isSimpleFlagAtom(collapsed)) {
    return 'positive';
  }

  return 'unknown';
}

function isTryBranchNode(
  branchNode: CodeNode,
  armNodes: readonly CodeNode[],
): boolean {
  if (branchNode.symbol === 'try') {
    return true;
  }
  return (
    armNodes.length > 0 &&
    armNodes.every(
      (arm) => arm.armLabel === 'catch' || arm.armLabel === 'finally',
    )
  );
}

function computeFlipCondition(
  branchNode: CodeNode,
  armNode: CodeNode,
  flagEval: BranchFlagEvaluation | undefined,
): string {
  const polarity = classifyFlagBranchCondition(branchNode.condition);
  if (flagEval !== undefined && polarity !== 'unknown') {
    const negated = polarity === 'negated';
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

  const cond = branchNode.condition?.trim();
  if (cond !== undefined && cond.length > 0) {
    if (
      armNode.armLabel === 'case' &&
      armNode.condition !== undefined &&
      armNode.condition.trim().length > 0
    ) {
      return `${cond} === ${armNode.condition.trim()}`;
    }
    if (armNode.armLabel === 'then') {
      return cond;
    }
    if (armNode.armLabel === 'else') {
      return `!(${cond})`;
    }
    if (armNode.armLabel === 'default') {
      return armNode.symbol;
    }
    return `!(${cond})`;
  }

  if (armNode.armLabel === 'else') {
    return '!(condition)';
  }
  return armNode.symbol;
}

const UNPROVEN_ENTRY =
  "Can't tell which entry point this trace ran, so none of these steps is evidenced";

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

  const mapManifestMismatch =
    input.map.manifest.commitSha !== input.manifest.commitSha;
  const traceManifestMismatch =
    input.trace.commitSha !== undefined &&
    input.trace.commitSha !== input.manifest.commitSha;
  const commitMismatch = mapManifestMismatch || traceManifestMismatch;
  if (mapManifestMismatch) {
    warnings.push(
      `Commit SHA mismatch: map.manifest "${input.map.manifest.commitSha}" vs manifest "${input.manifest.commitSha}"`,
    );
  }
  if (traceManifestMismatch) {
    warnings.push(
      `Commit SHA mismatch: trace "${input.trace.commitSha ?? ''}" vs manifest "${input.manifest.commitSha}"`,
    );
  }

  if (input.logsIncomplete === true) {
    warnings.push(
      'Logs are unavailable or incomplete: flag values and arms a missing log could contradict are "Can\'t tell"',
    );
  }
  const entryResolution = resolveEntryPoint(input, commitMismatch, warnings);
  const { entryPoint, ambiguousMatch } = entryResolution;

  // Only the request's own lines are read. Which request ran is a matter of
  // spans alone, and is settled before any log is looked at.
  const bare: NormalizedTrace = { ...input.trace, logs: [] };
  const entryOptions = {
    context: input.ancestry ?? input.trace.spans,
    ...(input.services !== undefined ? { services: input.services } : {}),
  };
  const matchedEntrySpans = ambiguousMatch
    ? []
    : input.trace.spans.filter(
        (span) => evaluateEntrySpanMatch(entryPoint, { ...bare, spans: [span] }, entryOptions).matched,
      );
  const conflict = requestConflict(input.trace, entryPoint, matchedEntrySpans, input.services);
  if (conflict !== undefined) warnings.push(conflict);
  const entrySpans = conflict === undefined ? matchedEntrySpans : [];
  const records = requestRecords(input.trace, mergedLogs, entrySpans, input.services);
  const ownLogs = records.logs;
  const setAside = records.foreign + records.unattributed;
  if (setAside > 0) {
    warnings.push(
      `${String(setAside)} log line(s) not shown to belong to this request were set aside`,
    );
  }
  const logIds = new Set(ownLogs.map((l) => l.logId));
  // With a proven entry, only its descendants are this request's: other
  // services, and other requests in the same trace, say nothing about its code.
  // With none, every step is withdrawn below, so nothing needs removing.
  const isOwn = (spanId: string) => entrySpans.length === 0 || records.spanIds.has(spanId);
  const ownTrace: NormalizedTrace = { ...bare, spans: bare.spans.filter((s) => isOwn(s.spanId)) };
  const otherSpans = bare.spans.filter((s) => !isOwn(s.spanId));
  if (otherSpans.length > 0) {
    warnings.push(
      `${String(otherSpans.length)} span(s) not under this request's entry span, or of another or unreadable service, were set aside`,
    );
  }
  // A line that may be its own could contradict, as a missing one could.
  const logsIncomplete = input.logsIncomplete === true || records.unattributed > 0;

  const hiddenLogPrefix = ownLogs.some((log) =>
    log.attributes.some((a) => a.key === 'log.prefix' && isUnreadable(a)),
  );
  if (hiddenLogPrefix) {
    warnings.push('A log.prefix cannot be read, so no branch arm is listed as untaken');
  }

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

  const r1Result: RuleEvaluationResult = ambiguousMatch
    ? {
        matched: false,
        ruleId: 'R1_ENTRY_SPAN_MATCH',
        reason: `Multiple entryPoints matched trace spans for "${entryPoint.label}"; entry match is ambiguous ("Can't tell")`,
      }
    : conflict !== undefined
      ? {
          matched: false,
          ruleId: 'R1_ENTRY_SPAN_MATCH',
          reason: `${conflict} ("Can't tell")`,
        }
      : evaluateEntrySpanMatch(entryPoint, bare, { ...entryOptions, commitMismatch });

  const edgeResultById = new Map<string, RuleEvaluationResult>();
  for (const edge of input.map.boundaryEdges) {
    edgeResultById.set(
      edge.id,
      evaluateBoundaryEdgeRule(edge, ownTrace, ownLogs, {
        commitMismatch,
        logsIncomplete,
      }),
    );
  }
  /** Edges a set-aside span records, so it could disagree about which arm ran. */
  const asideEdgeIds = new Set(
    input.map.boundaryEdges
      .filter((edge) =>
        edge.kind === 'feature_flag'
          ? otherSpans.some((s) =>
              s.attributes.some(
                (a) => a.key === 'flag.key' && (isUnreadable(a) || a.display === edge.staticKey),
              ),
            )
          : evaluateBoundaryEdgeRule(edge, { ...bare, spans: otherSpans }, [], { commitMismatch })
              .matched,
      )
      .map((edge) => edge.id),
  );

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
    /** The branch itself and any flag node directly around it. */
    const flagNodeIds = (branchNode: CodeNode): string[] => {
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
      return candidateNodeIds;
    };

    const hasEdge = (nodeId: string, kinds: readonly BoundaryEdge['kind'][]): boolean =>
      (edgesBySourceNodeId.get(nodeId) ?? []).some((e) => kinds.includes(e.kind));

    const subtreeReadsLogs = (nodeId: string, visited: Set<string>): boolean => {
      if (visited.has(nodeId)) return false;
      visited.add(nodeId);
      return (
        hasEdge(nodeId, ['log_call', 'throw', 'feature_flag']) ||
        (nodeById.get(nodeId)?.childrenIds ?? []).some((id) => subtreeReadsLogs(id, visited))
      );
    };

    const subtreeRecordedAside = (nodeId: string, visited: Set<string>): boolean => {
      if (visited.has(nodeId)) return false;
      visited.add(nodeId);
      return (
        (edgesBySourceNodeId.get(nodeId) ?? []).some((e) => asideEdgeIds.has(e.id)) ||
        (nodeById.get(nodeId)?.childrenIds ?? []).some((id) => subtreeRecordedAside(id, visited))
      );
    };

    /** A missing log could report the flag, or show that another arm ran. */
    const missingLogsCouldContradict = (
      branchNode: CodeNode,
      otherArms: readonly CodeNode[],
    ): boolean =>
      logsIncomplete &&
      (flagNodeIds(branchNode).some((id) => hasEdge(id, ['feature_flag'])) ||
        otherArms.some((arm) => subtreeReadsLogs(arm.id, new Set())));

    const findBranchFlagEvaluation = (
      branchNode: CodeNode,
    ): BranchFlagEvaluation | undefined => {
      const candidateNodeIds = flagNodeIds(branchNode);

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

      if (node.kind === 'branch') {
        const nonArmChildIds: string[] = [];
        const armNodes: CodeNode[] = [];
        for (const childId of node.childrenIds) {
          const child = nodeById.get(childId);
          if (child === undefined) {
            continue;
          }
          if (child.kind === 'branch_arm') {
            armNodes.push(child);
          } else {
            nonArmChildIds.push(childId);
          }
        }

        if (isTryBranchNode(node, armNodes)) {
          for (const edge of nodeEdges) {
            if (edgeResultById.get(edge.id)?.matched === true) {
              return true;
            }
          }
          for (const childId of node.childrenIds) {
            if (hasDirectOrDescendantEvidence(childId, new Set(visited))) {
              return true;
            }
          }
          return false;
        }

        for (const edge of nodeEdges) {
          if (
            edge.kind !== 'feature_flag' &&
            edgeResultById.get(edge.id)?.matched === true
          ) {
            return true;
          }
        }
        for (const nonArmId of nonArmChildIds) {
          if (hasDirectOrDescendantEvidence(nonArmId, new Set(visited))) {
            return true;
          }
        }

        const flagEval = findBranchFlagEvaluation(node);
        const polarity = classifyFlagBranchCondition(node.condition);
        const effectiveBranchTruthy =
          flagEval !== undefined && polarity !== 'unknown'
            ? polarity === 'negated'
              ? !flagEval.flagBooleanValue
              : flagEval.flagBooleanValue
            : undefined;

        let evidencedArmCount = 0;
        for (const arm of armNodes) {
          const descendant = hasDirectOrDescendantEvidence(
            arm.id,
            new Set(visited),
          );
          const flagMatch =
            effectiveBranchTruthy !== undefined &&
            ((effectiveBranchTruthy === true && arm.armLabel === 'then') ||
              (effectiveBranchTruthy === false && arm.armLabel === 'else'));
          if (descendant || flagMatch) {
            evidencedArmCount += 1;
          }
        }

        if (evidencedArmCount >= 2) {
          return false;
        }
        return evidencedArmCount === 1;
      }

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

      const matchedSummaries: string[] = [];
      for (const edge of nodeEdges) {
        const res = edgeResultById.get(edge.id);
        if (res?.matched === true) {
          directEvidence.push(...res.evidence);
          matchedSummaries.push(res.summary);
          if (firstDurationMs === undefined && res.durationMs !== undefined) {
            firstDurationMs = res.durationMs;
          }
        }
      }

      if (node.kind === 'branch') {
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

        if (isTryBranchNode(node, armNodes)) {
          const nonArmEvidenced = nonArmChildIds.some((cid) =>
            hasDirectOrDescendantEvidence(cid, new Set([node.id])),
          );
          const tryArmEvaluations = armNodes.map((arm) => ({
            arm,
            descendantEvidenced: hasDirectOrDescendantEvidence(
              arm.id,
              new Set([node.id]),
            ),
          }));
          const evidencedTryArms = tryArmEvaluations.filter(
            (entry) => entry.descendantEvidenced,
          );

          let tryCertainty: Certainty;
          let tryReason: string;
          let tryEvidence: readonly EvidenceItem[];

          if (insideConflictingBranch) {
            tryCertainty = "Can't tell";
            tryReason =
              'Parent branch had conflicting telemetry across multiple arms';
            tryEvidence = [];
          } else if (
            directEvidence.length > 0 ||
            nonArmEvidenced ||
            evidencedTryArms.length > 0
          ) {
            tryCertainty = 'Evidenced';
            tryEvidence = deduplicateEvidence(directEvidence);
            if (evidencedTryArms.length > 0) {
              const armNames = evidencedTryArms
                .map((e) => e.arm.armLabel ?? e.arm.symbol)
                .join(', ');
              tryReason = `Try block arm(s) "${armNames}" evidenced by descendant telemetry`;
            } else if (nonArmEvidenced) {
              tryReason = 'Try block evidenced by descendant telemetry';
            } else {
              tryReason = matchedSummaries.join('; ');
            }
          } else {
            tryCertainty = "Can't tell";
            tryReason = commitMismatch
              ? 'Commit SHA mismatch invalidates branch telemetry evidence'
              : 'No telemetry evidence observed in try/catch/finally block';
            tryEvidence = deduplicateEvidence(directEvidence);
          }

          pushStep({
            node,
            depth,
            certainty: tryCertainty,
            certaintyReason: tryReason,
            evidence: tryEvidence,
            untakenArms: [],
            boundaryEdges: nodeEdges,
            ...(firstDurationMs !== undefined
              ? { durationMs: firstDurationMs }
              : {}),
          });

          for (const nonArmId of nonArmChildIds) {
            visitNode(
              nonArmId,
              depth + 1,
              tryCertainty,
              insideConflictingBranch,
            );
          }

          for (const entry of tryArmEvaluations) {
            const armLabel = entry.arm.armLabel ?? entry.arm.symbol;
            if (!insideConflictingBranch && entry.descendantEvidenced) {
              visitNode(entry.arm.id, depth + 1, 'Evidenced', false, {
                certainty: 'Evidenced',
                reason: `Branch arm "${armLabel}" evidenced by descendant telemetry`,
                evidence: [],
                conflicting: false,
              });
            } else {
              visitNode(
                entry.arm.id,
                depth + 1,
                "Can't tell",
                insideConflictingBranch,
                {
                  certainty: "Can't tell",
                  reason: insideConflictingBranch
                    ? 'Parent branch had conflicting telemetry across multiple arms'
                    : commitMismatch
                      ? 'Commit SHA mismatch invalidates branch arm evidence'
                      : 'Branch arm execution cannot be determined from telemetry',
                  evidence: [],
                  conflicting: insideConflictingBranch,
                },
              );
            }
          }
          return;
        }

        const flagEval = findBranchFlagEvaluation(node);
        const polarity = classifyFlagBranchCondition(node.condition);
        const effectiveBranchTruthy =
          flagEval !== undefined && polarity !== 'unknown'
            ? polarity === 'negated'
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
        const unsettled =
          evidencedArms.length === 1 &&
          missingLogsCouldContradict(
            node,
            armNodes.filter((arm) => arm.id !== evidencedArms[0]?.arm.id),
          );

        if (insideConflictingBranch) {
          branchCertainty = "Can't tell";
          branchReason =
            'Parent branch had conflicting telemetry across multiple arms';
          branchEvidence = [];
        } else if (!unsettled && evidencedArms.length === 1 && evidencedArms[0] !== undefined) {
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

          const contradictable =
            flagNodeIds(node).some((id) =>
              (edgesBySourceNodeId.get(id) ?? []).some(
                (e) => e.kind === 'feature_flag' && asideEdgeIds.has(e.id),
              ),
            ) ||
            armNodes.some(
              (arm) => arm.id !== taken.arm.id && subtreeRecordedAside(arm.id, new Set()),
            );
          untakenArms = (hiddenLogPrefix || contradictable ? [] : armEvaluations)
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
          !unsettled &&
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
        } else {
          // A boundary edge shows that call happened, not that this entry ran
          // it: the root may be a fallback.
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

  // As verdict() does: a throw read only from a log line, beside lines that may
  // be the request's own, is inferred.
  if (records.unattributed > 0) {
    steps.forEach((step, i) => {
      const onlyLogged =
        step.kind === 'throw' && step.evidence.every((item) => item.source === 'error_event' && logIds.has(item.sourceRef));
      if (step.certainty === 'Evidenced' && step.evidence.length > 0 && onlyLogged) {
        steps[i] = {
          ...step,
          certainty: 'Inferred',
          certaintyReason: `${step.certaintyReason}; read from a log line only, with other lines unattributed`,
        };
      }
    });
  }

  // A trace not shown to have run this entry says nothing about its steps. A
  // view with no trace at all makes no claim to withdraw.
  if (!r1Result.matched && (input.trace.spans.length > 0 || mergedLogs.length > 0)) {
    warnings.push(UNPROVEN_ENTRY);
    steps.forEach((step, i) => {
      const { durationMs: _duration, ...rest } = step;
      steps[i] = {
        ...rest,
        certainty: "Can't tell",
        certaintyReason: i === 0 ? step.certaintyReason : UNPROVEN_ENTRY,
        evidence: [],
        untakenArms: [],
      };
    });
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

  const dataTimeline = buildDataTimeline(ownTrace, ownLogs, steps);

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
