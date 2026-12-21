import type {
  BoundaryEdge,
  CodeMap,
  CodeNode,
  HistoryCommitEntry,
  HistoryLedger,
} from '@rewind/core-model';
import type { CodeOnlyExplanation, ExplainResult } from './types.js';

/**
 * Create an in-memory cache for static code-only explanations keyed by
 * `${nodeId}:${astHash}:${commitSha}`.
 */
export function createExplainCache(): Map<string, CodeOnlyExplanation> {
  return new Map<string, CodeOnlyExplanation>();
}

function collectSubtreeNodeIds(
  rootNodeId: string,
  nodeById: ReadonlyMap<string, CodeNode>,
): Set<string> {
  const collected = new Set<string>();
  const queue: string[] = [rootNodeId];
  while (queue.length > 0) {
    const currentId = queue.shift();
    if (currentId === undefined || collected.has(currentId)) {
      continue;
    }
    collected.add(currentId);
    const currentNode = nodeById.get(currentId);
    if (currentNode !== undefined) {
      for (const childId of currentNode.childrenIds) {
        if (!collected.has(childId)) {
          queue.push(childId);
        }
      }
    }
  }
  return collected;
}

function formatLocation(node: CodeNode): string {
  const { file, line, endLine } = node.location;
  if (endLine !== undefined && endLine > line) {
    return `${file}:${String(line)}-${String(endLine)}`;
  }
  return `${file}:${String(line)}`;
}

function summarizeNodeSemantics(
  node: CodeNode,
  parentNode: CodeNode | undefined,
  childNodes: readonly CodeNode[],
): string {
  const parts: string[] = [
    `Static AST ${node.kind} node "${node.symbol}" at ${formatLocation(node)}`,
  ];

  if (parentNode !== undefined) {
    parts.push(`inside ${parentNode.kind} "${parentNode.symbol}"`);
  }
  if (node.armLabel !== undefined) {
    parts.push(`on the "${node.armLabel}" control-flow arm`);
  }
  if (node.condition !== undefined && node.condition.length > 0) {
    parts.push(`guarded by condition (${node.condition})`);
  }
  if (!node.resolved) {
    parts.push(
      `unresolved statically (${node.unresolvedReason ?? 'dynamic target'})`,
    );
  } else if (childNodes.length > 0) {
    parts.push(
      `with ${String(childNodes.length)} static child AST ${childNodes.length === 1 ? 'node' : 'nodes'}`,
    );
  }

  return `${parts.join(' ')}.`;
}

function summarizeBranches(
  node: CodeNode,
  subtreeNodes: readonly CodeNode[],
): string {
  const branchNodes = subtreeNodes.filter(
    (item) => item.kind === 'branch' || item.kind === 'branch_arm',
  );
  if (branchNodes.length === 0) {
    return 'No conditional branches in static AST subtree.';
  }

  const branchDescriptions: string[] = [];
  for (const item of branchNodes) {
    if (item.kind === 'branch') {
      const condText =
        item.condition !== undefined && item.condition.length > 0
          ? item.condition
          : item.symbol;
      branchDescriptions.push(`branch (${condText})`);
    } else if (item.id === node.id || item.parentId === node.id) {
      const armText = item.armLabel ?? item.symbol;
      branchDescriptions.push(`arm "${armText}"`);
    }
  }

  if (branchDescriptions.length === 0) {
    return `${String(branchNodes.length)} control-flow branch nodes in static AST subtree.`;
  }

  return `Static control flow: ${branchDescriptions.slice(0, 6).join('; ')}.`;
}

function summarizeBoundaries(edges: readonly BoundaryEdge[]): string {
  if (edges.length === 0) {
    return 'No external or side-effect boundaries in static AST subtree.';
  }

  const descriptions = edges.slice(0, 6).map((edge) => {
    const keyPart =
      edge.staticKey !== null && edge.staticKey.length > 0
        ? ` [key: ${edge.staticKey}]`
        : '';
    const statusPart = edge.resolved
      ? ''
      : ` (unresolved: ${edge.unresolvedReason ?? 'dynamic'})`;
    return `${edge.kind} -> ${edge.target}${keyPart}${statusPart}`;
  });

  const suffix =
    edges.length > 6 ? ` (+${String(edges.length - 6)} more)` : '';
  return `Static boundaries (${String(edges.length)}): ${descriptions.join('; ')}${suffix}.`;
}

function findHistoryWhy(
  node: CodeNode,
  historyLedger: HistoryLedger,
): string | null {
  const relevantEntry: HistoryCommitEntry | undefined =
    historyLedger.entries.find(
      (entry) =>
        (entry.tier === 'changed_path' || entry.tier === 'edited_logic') &&
        (entry.touchedNodeIds.includes(node.id) ||
          entry.touchedFiles.includes(node.location.file)),
    );

  if (relevantEntry === undefined) {
    return null;
  }

  const shortSha = relevantEntry.commitSha.slice(0, 7);
  const prPrefix =
    relevantEntry.prNumber !== undefined
      ? `PR #${String(relevantEntry.prNumber)}: `
      : '';
  const reason =
    relevantEntry.prWhy !== undefined && relevantEntry.prWhy.length > 0
      ? relevantEntry.prWhy
      : relevantEntry.title;

  return `${prPrefix}${reason} (${relevantEntry.tier}, ${shortSha})`;
}

/**
 * Generate a deterministic, code-only static AST explanation for `nodeId`
 * using exclusively `CodeMap` and `HistoryLedger` (zero trace or telemetry
 * bytes read). Cached by `${node.astHash}:${codeMap.manifest.commitSha}`.
 */
export function buildCodeOnlyExplanation(
  codeMap: CodeMap,
  historyLedger: HistoryLedger,
  nodeId: string,
  stepId: string,
  cache: Map<string, CodeOnlyExplanation>,
): ExplainResult {
  const nodeById = new Map<string, CodeNode>();
  for (const item of codeMap.nodes) {
    if (!nodeById.has(item.id)) {
      nodeById.set(item.id, item);
    }
  }

  const node = nodeById.get(nodeId);
  if (node === undefined) {
    throw new Error(
      `CodeNode "${nodeId}" not found in CodeMap for "${codeMap.manifest.appId}"`,
    );
  }

  const cacheKey = `${node.astHash}:${codeMap.manifest.commitSha}`;
  const mapKey = `${node.id}:${cacheKey}`;
  const existing = cache.get(mapKey);
  if (existing !== undefined) {
    const explanation: CodeOnlyExplanation =
      existing.stepId === stepId ? existing : { ...existing, stepId };
    return { explanation, cached: true };
  }

  const parentNode =
    node.parentId !== null ? nodeById.get(node.parentId) : undefined;
  const childNodes: CodeNode[] = [];
  for (const childId of node.childrenIds) {
    const child = nodeById.get(childId);
    if (child !== undefined) {
      childNodes.push(child);
    }
  }

  const subtreeIds = collectSubtreeNodeIds(node.id, nodeById);
  const subtreeNodes: CodeNode[] = [];
  for (const id of subtreeIds) {
    const found = nodeById.get(id);
    if (found !== undefined) {
      subtreeNodes.push(found);
    }
  }

  const subtreeEdges = codeMap.boundaryEdges.filter((edge) =>
    subtreeIds.has(edge.sourceNodeId),
  );

  const explanation: CodeOnlyExplanation = {
    cacheKey,
    astHash: node.astHash,
    commitSha: codeMap.manifest.commitSha,
    stepId,
    symbol: node.symbol,
    location: formatLocation(node),
    summary: summarizeNodeSemantics(node, parentNode, childNodes),
    branchesSummary: summarizeBranches(node, subtreeNodes),
    boundariesSummary: summarizeBoundaries(subtreeEdges),
    historyWhy: findHistoryWhy(node, historyLedger),
    provenance: 'code_only_static_ast',
    traceBytesRead: 0,
  };

  cache.set(mapKey, explanation);
  return { explanation, cached: false };
}
