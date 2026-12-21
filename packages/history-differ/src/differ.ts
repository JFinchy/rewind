import path from 'node:path';
import {
  SCHEMA_VERSION,
  validateHistoryLedger,
  type CodeMap,
  type EntryPoint,
  type HistoryCommitEntry,
  type HistoryLedger,
  type HistoryTierCounts,
} from '@rewind/core-model';
import { buildCodeMap, type LanguageAdapter } from '@rewind/map-builder';
import {
  classifyEntryPointDiff,
  classifySlicesDiff,
  extractReachableSlice,
  extractReachableSliceForEntryPoint,
  type EntryPointDiffResult,
  type EntryPointSlice,
} from './classifier.js';
import { extractPrMetadata, readFirstParentHistory } from './git-log.js';

const DEFAULT_MAX_COMMITS = 50;
const TSCONFIG_FILE_RE = /(?:^|\/)tsconfig[^/]*\.json$/i;

function shouldBypassFastPath(
  afterSlice: EntryPointSlice,
  touchedFiles: readonly string[],
): boolean {
  const hasIpcInvoke = afterSlice.boundaryEdges.some(
    (edge) => edge.kind === 'ipc_invoke',
  );
  const reachableDirs = new Set<string>();
  for (const rf of afterSlice.reachableFiles) {
    const dir = path.posix.dirname(rf);
    if (dir !== '.' && dir.length > 0) {
      reachableDirs.add(`${dir}/`);
    }
  }

  for (const file of touchedFiles) {
    if (afterSlice.reachableFiles.has(file)) {
      return true;
    }
    if (TSCONFIG_FILE_RE.test(file)) {
      return true;
    }
    if (hasIpcInvoke && (file.endsWith('.rs') || file.endsWith('.go'))) {
      return true;
    }
    for (const dirPrefix of reachableDirs) {
      if (file.startsWith(dirPrefix)) {
        return true;
      }
    }
  }

  return false;
}

/** Configuration options for building a path-scoped `HistoryLedger`. */
export interface BuildHistoryLedgerOptions {
  readonly repoPath: string;
  readonly ref: string;
  readonly appId: string;
  readonly entryPointId: string;
  readonly adapters: readonly LanguageAdapter[];
  readonly maxCommits?: number;
}

function formatFallbackSelector(entryPoint: EntryPoint): string {
  return `${entryPoint.kind}::${entryPoint.file}::${entryPoint.symbol}`;
}

/**
 * Build and validate a 3-tier `HistoryLedger` along the `--first-parent`
 * commit chain starting at `options.ref` for `options.entryPointId`.
 */
export async function buildHistoryLedger(
  options: BuildHistoryLedgerOptions,
): Promise<HistoryLedger> {
  const maxCommits = options.maxCommits ?? DEFAULT_MAX_COMMITS;
  if (!Number.isInteger(maxCommits) || maxCommits < 1) {
    throw new Error(
      `maxCommits must be a positive integer, got ${String(maxCommits)}`,
    );
  }

  const commits = readFirstParentHistory(
    options.repoPath,
    options.ref,
    maxCommits,
  );
  if (commits.length === 0) {
    throw new Error(
      `No commits found for ref "${options.ref}" in ${options.repoPath}`,
    );
  }

  const headCommitSha = commits[0]!.sha;
  const baseCommitSha = commits[commits.length - 1]?.parentSha ?? null;

  const mapCache = new Map<string, CodeMap>();
  const getMapForCommit = async (commitSha: string): Promise<CodeMap> => {
    const cached = mapCache.get(commitSha);
    if (cached !== undefined) {
      return cached;
    }
    const built = await buildCodeMap({
      repoPath: options.repoPath,
      ref: commitSha,
      appId: options.appId,
      adapters: options.adapters,
    });
    mapCache.set(commitSha, built.map);
    return built.map;
  };

  let currentSelector = options.entryPointId;
  let trackedEntryPoint: EntryPoint | null = null;
  let resolvedHeadEntryPointId: string | null = null;

  const entries: HistoryCommitEntry[] = [];
  let changedPath = 0;
  let editedLogic = 0;
  let outsidePath = 0;

  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    if (commit === undefined) {
      continue;
    }

    const afterMap = await getMapForCommit(commit.sha);
    const afterSlice: EntryPointSlice | null =
      trackedEntryPoint !== null
        ? extractReachableSliceForEntryPoint(afterMap, trackedEntryPoint)
        : extractReachableSlice(afterMap, currentSelector);

    if (i === 0 && afterSlice !== null) {
      resolvedHeadEntryPointId = afterSlice.entryPoint.id;
    }

    if (afterSlice !== null) {
      trackedEntryPoint = afterSlice.entryPoint;
      currentSelector = formatFallbackSelector(afterSlice.entryPoint);
    }

    let diff: EntryPointDiffResult;
    if (commit.parentSha === null) {
      diff = classifySlicesDiff(null, afterSlice, commit.touchedFiles);
    } else if (
      afterSlice !== null &&
      !shouldBypassFastPath(afterSlice, commit.touchedFiles)
    ) {
      // Fast-path pre-filter: zero overlap with reachable files means we can
      // classify as outside_path without rebuilding beforeMap.
      diff = {
        tier: 'outside_path',
        touchedNodeIds: [],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 0,
        removedBoundaryEdges: 0,
      };
    } else {
      const beforeMap = await getMapForCommit(commit.parentSha);
      const selectorForDiff =
        afterSlice !== null ? afterSlice.entryPoint.id : currentSelector;

      diff = classifyEntryPointDiff({
        beforeMap,
        afterMap,
        entryPointId: selectorForDiff,
        touchedFiles: commit.touchedFiles,
      });

      const beforeSlice: EntryPointSlice | null =
        afterSlice !== null
          ? extractReachableSliceForEntryPoint(
              beforeMap,
              afterSlice.entryPoint,
            )
          : extractReachableSlice(beforeMap, currentSelector);
      if (beforeSlice !== null) {
        trackedEntryPoint = beforeSlice.entryPoint;
        currentSelector = formatFallbackSelector(beforeSlice.entryPoint);
      }
    }

    if (diff.tier === 'changed_path') {
      changedPath += 1;
    } else if (diff.tier === 'edited_logic') {
      editedLogic += 1;
    } else {
      outsidePath += 1;
    }

    const prMeta = extractPrMetadata(commit.title, commit.body);
    entries.push({
      commitSha: commit.sha,
      parentSha: commit.parentSha,
      isMergeCommit: commit.isMergeCommit,
      tier: diff.tier,
      title: commit.title,
      authorDateIso: commit.authorDateIso,
      ...(prMeta.prNumber !== undefined ? { prNumber: prMeta.prNumber } : {}),
      ...(prMeta.prWhy !== undefined ? { prWhy: prMeta.prWhy } : {}),
      touchedNodeIds: diff.touchedNodeIds,
      touchedFiles: commit.touchedFiles,
      addedBranches: diff.addedBranches,
      removedBranches: diff.removedBranches,
      addedBoundaryEdges: diff.addedBoundaryEdges,
      removedBoundaryEdges: diff.removedBoundaryEdges,
    });
  }

  const tierCounts: HistoryTierCounts = {
    changedPath,
    editedLogic,
    outsidePath,
  };

  const ledger: HistoryLedger = {
    schemaVersion: SCHEMA_VERSION,
    appId: options.appId,
    entryPointId: resolvedHeadEntryPointId ?? options.entryPointId,
    headCommitSha,
    baseCommitSha,
    entries,
    tierCounts,
  };

  const validation = validateHistoryLedger(ledger);
  if (!validation.ok) {
    const details = validation.errors
      .map((err) => `${err.path}: ${err.message}`)
      .join('; ');
    throw new Error(
      `Invalid HistoryLedger produced for "${options.appId}": ${details}`,
    );
  }

  return ledger;
}
