import type {
  BoundaryEdge,
  CodeMap,
  CodeNode,
  EntryPoint,
  HistoryTier,
} from '@rewind/core-model';
import { compareUtf16 } from '@rewind/map-builder';

/** Reachable execution slice extracted for a single entry point in a `CodeMap`. */
export interface EntryPointSlice {
  readonly entryPoint: EntryPoint;
  readonly nodes: readonly CodeNode[];
  readonly boundaryEdges: readonly BoundaryEdge[];
  readonly reachableFiles: Set<string>;
  readonly branchSignatures: ReadonlyMap<string, number>;
  readonly boundarySignatures: ReadonlyMap<string, number>;
  readonly nodeHashes: ReadonlyMap<string, string>;
}

/** Input parameters for comparing an entry point slice across two revisions. */
export interface ClassifyEntryPointDiffInput {
  readonly beforeMap: CodeMap;
  readonly afterMap: CodeMap;
  readonly entryPointId: string;
  readonly touchedFiles: readonly string[];
}

/** Structural and AST classification result for one commit's entry-point diff. */
export interface EntryPointDiffResult {
  readonly tier: HistoryTier;
  readonly touchedNodeIds: string[];
  readonly addedBranches: number;
  readonly removedBranches: number;
  readonly addedBoundaryEdges: number;
  readonly removedBoundaryEdges: number;
}

function pickBestCandidate(
  candidates: readonly EntryPoint[],
  referenceLine?: number,
): EntryPoint | null {
  if (candidates.length === 0) {
    return null;
  }
  const sorted = [...candidates].sort((a, b) => {
    if (referenceLine !== undefined) {
      const distA = Math.abs(a.line - referenceLine);
      const distB = Math.abs(b.line - referenceLine);
      if (distA !== distB) {
        return distA - distB;
      }
    }
    return compareUtf16(a.id, b.id);
  });
  return sorted[0] ?? null;
}

function findEntryPointBySelector(
  map: CodeMap,
  selector: string,
): EntryPoint | null {
  const exactIdMatch = map.entryPoints.find((ep) => ep.id === selector);
  if (exactIdMatch !== undefined) {
    return exactIdMatch;
  }

  const compositeMatch = map.entryPoints.filter(
    (ep) =>
      `ep:${ep.kind}:${ep.file}:${ep.symbol}` === selector ||
      `${ep.kind}::${ep.file}::${ep.symbol}` === selector ||
      `${ep.kind}|${ep.file}|${ep.symbol}` === selector,
  );
  if (compositeMatch.length === 1) {
    return compositeMatch[0] ?? null;
  }
  if (compositeMatch.length > 1) {
    return null;
  }

  if (selector.startsWith('ep:')) {
    const tsEpMatch = /^ep:([^:]+):(.+):(\d+):([^:]+)$/.exec(selector);
    if (tsEpMatch !== null) {
      const selKind = tsEpMatch[1];
      const selFile = tsEpMatch[2];
      const selIdHash = tsEpMatch[4];
      if (
        selKind !== undefined &&
        selFile !== undefined &&
        selIdHash !== undefined
      ) {
        const hashMatches = map.entryPoints.filter(
          (ep) =>
            ep.kind === selKind &&
            ep.file === selFile &&
            ep.id.endsWith(`:${selIdHash}`),
        );
        if (hashMatches.length === 1) {
          return hashMatches[0] ?? null;
        }
        if (hashMatches.length > 1) {
          return null;
        }
      }
    }

    const kindFileSymbolMatches = map.entryPoints.filter((ep) =>
      selector.startsWith(`ep:${ep.kind}:${ep.file}:${ep.symbol}:`),
    );
    if (kindFileSymbolMatches.length === 1) {
      return kindFileSymbolMatches[0] ?? null;
    }
    if (kindFileSymbolMatches.length > 1) {
      return null;
    }
  }

  const symbolMatches = map.entryPoints.filter((ep) => ep.symbol === selector);
  if (symbolMatches.length === 1) {
    return symbolMatches[0] ?? null;
  }
  if (symbolMatches.length > 1) {
    return null;
  }

  const labelMatches = map.entryPoints.filter((ep) => ep.label === selector);
  if (labelMatches.length === 1) {
    return labelMatches[0] ?? null;
  }
  if (labelMatches.length > 1) {
    return null;
  }

  return null;
}

function findMatchingEntryPoint(
  map: CodeMap,
  reference: EntryPoint,
): EntryPoint | null {
  const exactIdMatch = map.entryPoints.find((ep) => ep.id === reference.id);
  if (exactIdMatch !== undefined) {
    return exactIdMatch;
  }

  const kindFileSymbolLabel = map.entryPoints.filter(
    (ep) =>
      ep.kind === reference.kind &&
      ep.file === reference.file &&
      ep.symbol === reference.symbol &&
      ep.label === reference.label,
  );
  if (kindFileSymbolLabel.length > 0) {
    return pickBestCandidate(kindFileSymbolLabel, reference.line);
  }

  const kindFileSymbol = map.entryPoints.filter(
    (ep) =>
      ep.kind === reference.kind &&
      ep.file === reference.file &&
      ep.symbol === reference.symbol,
  );
  if (kindFileSymbol.length > 0) {
    return pickBestCandidate(kindFileSymbol, reference.line);
  }

  const kindLabel = map.entryPoints.filter(
    (ep) => ep.kind === reference.kind && ep.label === reference.label,
  );
  if (kindLabel.length > 0) {
    return pickBestCandidate(kindLabel, reference.line);
  }

  return null;
}

function findRootEntryNode(
  nodes: readonly CodeNode[],
  entryPoint: EntryPoint,
): CodeNode | undefined {
  const idPrefix = `${entryPoint.id}#`;
  const byIdPrefix = nodes.find(
    (n) => n.id.startsWith(idPrefix) && n.kind === 'entry',
  );
  if (byIdPrefix !== undefined) {
    return byIdPrefix;
  }

  const byExactEntry = nodes.find(
    (n) =>
      n.kind === 'entry' &&
      n.location.file === entryPoint.file &&
      n.location.line === entryPoint.line &&
      n.symbol === entryPoint.symbol,
  );
  if (byExactEntry !== undefined) {
    return byExactEntry;
  }

  const byLocationEntry = nodes.find(
    (n) =>
      n.kind === 'entry' &&
      n.location.file === entryPoint.file &&
      n.location.line === entryPoint.line,
  );
  if (byLocationEntry !== undefined) {
    return byLocationEntry;
  }

  const bySymbolEntry = nodes.find(
    (n) =>
      n.kind === 'entry' &&
      n.location.file === entryPoint.file &&
      n.symbol === entryPoint.symbol,
  );
  if (bySymbolEntry !== undefined) {
    return bySymbolEntry;
  }

  return nodes.find(
    (n) =>
      n.location.file === entryPoint.file &&
      n.location.line === entryPoint.line &&
      n.parentId === null,
  );
}

function incrementSignature(
  counts: Map<string, number>,
  signature: string,
): void {
  counts.set(signature, (counts.get(signature) ?? 0) + 1);
}

function buildSliceFromEntryPoint(
  map: CodeMap,
  entryPoint: EntryPoint,
): EntryPointSlice {
  const nodeById = new Map<string, CodeNode>();
  for (const node of map.nodes) {
    nodeById.set(node.id, node);
  }

  const entryPointById = new Map<string, EntryPoint>();
  for (const ep of map.entryPoints) {
    entryPointById.set(ep.id, ep);
  }

  const edgesBySourceNodeId = new Map<string, BoundaryEdge[]>();
  for (const edge of map.boundaryEdges) {
    const list = edgesBySourceNodeId.get(edge.sourceNodeId);
    if (list !== undefined) {
      list.push(edge);
    } else {
      edgesBySourceNodeId.set(edge.sourceNodeId, [edge]);
    }
  }

  const rootNode = findRootEntryNode(map.nodes, entryPoint);
  const visitedIds = new Set<string>();
  const queue: CodeNode[] = [];
  const linkedFiles = new Set<string>();

  if (rootNode !== undefined) {
    visitedIds.add(rootNode.id);
    queue.push(rootNode);
  }

  const reachableNodes: CodeNode[] = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) {
      continue;
    }
    reachableNodes.push(current);

    for (const childId of current.childrenIds) {
      if (visitedIds.has(childId)) {
        continue;
      }
      const child = nodeById.get(childId);
      if (child !== undefined) {
        visitedIds.add(childId);
        queue.push(child);
      }
    }

    for (const edge of edgesBySourceNodeId.get(current.id) ?? []) {
      if (edge.kind !== 'ipc_invoke') {
        continue;
      }
      const linkedEpId = edge.metadata?.['linkedEntryPointId'];
      if (typeof linkedEpId !== 'string' || linkedEpId.length === 0) {
        continue;
      }
      const linkedEp = entryPointById.get(linkedEpId);
      if (linkedEp === undefined) {
        continue;
      }
      linkedFiles.add(linkedEp.file);
      const linkedRoot = findRootEntryNode(map.nodes, linkedEp);
      if (linkedRoot !== undefined && !visitedIds.has(linkedRoot.id)) {
        visitedIds.add(linkedRoot.id);
        queue.push(linkedRoot);
      }
    }
  }

  reachableNodes.sort((a, b) => compareUtf16(a.id, b.id));

  const boundaryEdges = map.boundaryEdges
    .filter((edge) => visitedIds.has(edge.sourceNodeId))
    .sort((a, b) => compareUtf16(a.id, b.id));

  const reachableFiles = new Set<string>([entryPoint.file, ...linkedFiles]);
  const branchSignatures = new Map<string, number>();
  const nodeHashes = new Map<string, string>();

  for (const node of reachableNodes) {
    reachableFiles.add(node.location.file);
    nodeHashes.set(node.id, node.astHash);
    if (node.kind === 'branch' || node.kind === 'branch_arm') {
      const signature = JSON.stringify([
        node.kind,
        node.symbol,
        node.condition ?? null,
        node.armLabel ?? null,
        node.location.file,
      ]);
      incrementSignature(branchSignatures, signature);
    }
  }

  const boundarySignatures = new Map<string, number>();
  for (const edge of boundaryEdges) {
    reachableFiles.add(edge.location.file);
    const linkedFile = edge.metadata?.['linkedFile'];
    if (linkedFile !== undefined && linkedFile.length > 0) {
      reachableFiles.add(linkedFile);
    }
    const signature = JSON.stringify([
      edge.kind,
      edge.target,
      edge.staticKey,
      edge.resolved,
      edge.location.file,
    ]);
    incrementSignature(boundarySignatures, signature);
  }

  return {
    entryPoint,
    nodes: reachableNodes,
    boundaryEdges,
    reachableFiles,
    branchSignatures,
    boundarySignatures,
    nodeHashes,
  };
}

/**
 * Extract the reachable `EntryPointSlice` for an `EntryPoint` matching
 * `entryPointSelector` (by exact `id`, structured `(kind, file, symbol)`,
 * `symbol`, or `label`). Returns `null` when no matching entry point exists.
 */
export function extractReachableSlice(
  map: CodeMap,
  entryPointSelector: string,
): EntryPointSlice | null {
  const entryPoint = findEntryPointBySelector(map, entryPointSelector);
  if (entryPoint === null) {
    return null;
  }
  return buildSliceFromEntryPoint(map, entryPoint);
}

/**
 * Extract the reachable `EntryPointSlice` in `map` corresponding to a
 * reference `EntryPoint`, matching exact `id` first and falling back to
 * `(kind, file, symbol)` and `(kind, label)` to tolerate line shifts.
 */
export function extractReachableSliceForEntryPoint(
  map: CodeMap,
  reference: EntryPoint,
): EntryPointSlice | null {
  const matched = findMatchingEntryPoint(map, reference);
  if (matched === null) {
    return null;
  }
  return buildSliceFromEntryPoint(map, matched);
}

/** Sum all multiset counts in a signature map. */
export function sumSignatureCounts(
  signatures: ReadonlyMap<string, number>,
): number {
  let total = 0;
  for (const count of signatures.values()) {
    total += count;
  }
  return total;
}

function diffMultisets(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
): { readonly added: number; readonly removed: number } {
  const keys = new Set<string>([...before.keys(), ...after.keys()]);
  let added = 0;
  let removed = 0;
  for (const key of keys) {
    const beforeCount = before.get(key) ?? 0;
    const afterCount = after.get(key) ?? 0;
    if (afterCount > beforeCount) {
      added += afterCount - beforeCount;
    } else if (beforeCount > afterCount) {
      removed += beforeCount - afterCount;
    }
  }
  return { added, removed };
}

function nodeExactKey(node: CodeNode): string {
  return JSON.stringify([
    node.kind,
    node.symbol,
    node.condition ?? null,
    node.armLabel ?? null,
    node.location.file,
    node.astHash,
  ]);
}

function nodeStructuralKey(node: CodeNode): string {
  return JSON.stringify([
    node.kind,
    node.symbol,
    node.condition ?? null,
    node.armLabel ?? null,
    node.location.file,
  ]);
}

function diffNodes(
  beforeNodes: readonly CodeNode[],
  afterNodes: readonly CodeNode[],
  touchedFileSet: ReadonlySet<string>,
): { readonly hasChanged: boolean; readonly touchedNodeIds: string[] } {
  const exactBuckets = new Map<string, CodeNode[]>();
  for (const node of beforeNodes) {
    const key = nodeExactKey(node);
    const list = exactBuckets.get(key);
    if (list !== undefined) {
      list.push(node);
    } else {
      exactBuckets.set(key, [node]);
    }
  }

  const unmatchedAfter: CodeNode[] = [];
  for (const node of afterNodes) {
    const key = nodeExactKey(node);
    const bucket = exactBuckets.get(key);
    if (bucket !== undefined && bucket.length > 0) {
      bucket.shift();
    } else {
      unmatchedAfter.push(node);
    }
  }

  const unmatchedBefore: CodeNode[] = [];
  for (const bucket of exactBuckets.values()) {
    for (const node of bucket) {
      unmatchedBefore.push(node);
    }
  }

  const hasChanged = unmatchedAfter.length > 0 || unmatchedBefore.length > 0;
  if (!hasChanged) {
    return { hasChanged: false, touchedNodeIds: [] };
  }

  const structuralBuckets = new Map<string, CodeNode[]>();
  for (const node of unmatchedBefore) {
    const key = nodeStructuralKey(node);
    const list = structuralBuckets.get(key);
    if (list !== undefined) {
      list.push(node);
    } else {
      structuralBuckets.set(key, [node]);
    }
  }

  const touchedIdSet = new Set<string>();
  for (const node of unmatchedAfter) {
    const key = nodeStructuralKey(node);
    const bucket = structuralBuckets.get(key);
    if (bucket !== undefined && bucket.length > 0) {
      bucket.shift();
    }
    if (touchedFileSet.has(node.location.file)) {
      touchedIdSet.add(node.id);
    }
  }

  for (const bucket of structuralBuckets.values()) {
    for (const removedNode of bucket) {
      if (touchedFileSet.has(removedNode.location.file)) {
        touchedIdSet.add(removedNode.id);
      }
    }
  }

  return {
    hasChanged: true,
    touchedNodeIds: [...touchedIdSet].sort(compareUtf16),
  };
}

/**
 * Classify two slices (`beforeSlice` vs `afterSlice`) into a 3-tier
 * `HistoryTier` with branch/edge deltas and touched node IDs.
 */
export function classifySlicesDiff(
  beforeSlice: EntryPointSlice | null,
  afterSlice: EntryPointSlice | null,
  touchedFiles: readonly string[],
): EntryPointDiffResult {
  const touchedFileSet = new Set<string>(touchedFiles);

  if (beforeSlice === null && afterSlice === null) {
    return {
      tier: 'outside_path',
      touchedNodeIds: [],
      addedBranches: 0,
      removedBranches: 0,
      addedBoundaryEdges: 0,
      removedBoundaryEdges: 0,
    };
  }

  if (beforeSlice === null && afterSlice !== null) {
    return {
      tier: 'changed_path',
      touchedNodeIds: afterSlice.nodes
        .filter((node) => touchedFileSet.has(node.location.file))
        .map((node) => node.id),
      addedBranches: sumSignatureCounts(afterSlice.branchSignatures),
      removedBranches: 0,
      addedBoundaryEdges: sumSignatureCounts(afterSlice.boundarySignatures),
      removedBoundaryEdges: 0,
    };
  }

  if (beforeSlice !== null && afterSlice === null) {
    return {
      tier: 'changed_path',
      touchedNodeIds: beforeSlice.nodes
        .filter((node) => touchedFileSet.has(node.location.file))
        .map((node) => node.id),
      addedBranches: 0,
      removedBranches: sumSignatureCounts(beforeSlice.branchSignatures),
      addedBoundaryEdges: 0,
      removedBoundaryEdges: sumSignatureCounts(beforeSlice.boundarySignatures),
    };
  }

  // Both slices are non-null here.
  const before = beforeSlice!;
  const after = afterSlice!;

  const branchDelta = diffMultisets(
    before.branchSignatures,
    after.branchSignatures,
  );
  const edgeDelta = diffMultisets(
    before.boundarySignatures,
    after.boundarySignatures,
  );
  const topologyDelta =
    branchDelta.added +
    branchDelta.removed +
    edgeDelta.added +
    edgeDelta.removed;

  const nodeDiff = diffNodes(before.nodes, after.nodes, touchedFileSet);

  if (topologyDelta > 0) {
    return {
      tier: 'changed_path',
      touchedNodeIds: nodeDiff.touchedNodeIds,
      addedBranches: branchDelta.added,
      removedBranches: branchDelta.removed,
      addedBoundaryEdges: edgeDelta.added,
      removedBoundaryEdges: edgeDelta.removed,
    };
  }

  if (
    before.entryPoint.astHash !== after.entryPoint.astHash ||
    nodeDiff.hasChanged
  ) {
    return {
      tier: 'edited_logic',
      touchedNodeIds: nodeDiff.touchedNodeIds,
      addedBranches: 0,
      removedBranches: 0,
      addedBoundaryEdges: 0,
      removedBoundaryEdges: 0,
    };
  }

  return {
    tier: 'outside_path',
    touchedNodeIds: [],
    addedBranches: 0,
    removedBranches: 0,
    addedBoundaryEdges: 0,
    removedBoundaryEdges: 0,
  };
}

/**
 * Classify a single commit diff between `beforeMap` and `afterMap` for
 * `entryPointId`, using `id`-first matching with `(kind, file, symbol)` and
 * `(kind, label)` fallbacks.
 */
export function classifyEntryPointDiff(
  input: ClassifyEntryPointDiffInput,
): EntryPointDiffResult {
  const afterSlice = extractReachableSlice(input.afterMap, input.entryPointId);
  const beforeSlice =
    afterSlice !== null
      ? extractReachableSliceForEntryPoint(
          input.beforeMap,
          afterSlice.entryPoint,
        )
      : extractReachableSlice(input.beforeMap, input.entryPointId);

  return classifySlicesDiff(beforeSlice, afterSlice, input.touchedFiles);
}
