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
import {
  extractPrMetadata,
  readCommitFileText,
  readFirstParentHistory,
} from './git-log.js';

const DEFAULT_MAX_COMMITS = 50;
const TSCONFIG_FILE_RE = /(?:^|\/)tsconfig[^/]*\.json$/i;
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|go|rs)$/i;

function stripFileStem(posixPath: string): string {
  return posixPath
    .replace(SCRIPT_EXT_RE, '')
    .replace(/\/index$/, '');
}

function collectLocalImportSpecifiers(sourceText: string): string[] {
  const specifiers: string[] = [];
  const jsImportRe =
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of sourceText.matchAll(jsImportRe)) {
    const spec = match[1] ?? match[2];
    if (spec !== undefined && spec.length > 0) {
      specifiers.push(spec);
    }
  }

  const goSingleImportRe = /^\s*import\s+(?:[A-Za-z0-9_.]+\s+)?["`]([^"`]+)["`]/gm;
  for (const match of sourceText.matchAll(goSingleImportRe)) {
    const spec = match[1];
    if (spec !== undefined && spec.length > 0) {
      specifiers.push(spec);
    }
  }
  const goImportBlockRe = /\bimport\s*\(([\s\S]*?)\)/g;
  for (const blockMatch of sourceText.matchAll(goImportBlockRe)) {
    const body = blockMatch[1] ?? '';
    for (const lineMatch of body.matchAll(/["`]([^"`]+)["`]/g)) {
      const spec = lineMatch[1];
      if (spec !== undefined && spec.length > 0) {
        specifiers.push(spec);
      }
    }
  }

  const rustModRe = /^\s*(?:pub\s+)?mod\s+([A-Za-z0-9_]+)\s*;/gm;
  for (const match of sourceText.matchAll(rustModRe)) {
    const modName = match[1];
    if (modName !== undefined && modName.length > 0) {
      specifiers.push(`./${modName}`);
    }
  }

  return specifiers;
}

function matchesImportSpecifier(
  importerFile: string,
  specifier: string,
  touchedFiles: readonly string[],
): boolean {
  const importerDir = path.posix.dirname(importerFile);
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const joined =
      importerDir === '.'
        ? specifier
        : path.posix.join(importerDir, specifier);
    const resolvedStem = stripFileStem(path.posix.normalize(joined));
    for (const touched of touchedFiles) {
      const touchedStem = stripFileStem(touched);
      if (
        touched === joined ||
        touchedStem === resolvedStem ||
        touched.startsWith(`${resolvedStem}/`)
      ) {
        return true;
      }
    }
    return false;
  }

  const normalizedSpec = stripFileStem(
    specifier.replace(/^(?:@\/|~\/|#\/)/, ''),
  );
  if (normalizedSpec.length === 0) {
    return false;
  }
  for (const touched of touchedFiles) {
    const touchedStem = stripFileStem(touched);
    const touchedDir = path.posix.dirname(touched);
    if (
      touchedStem === normalizedSpec ||
      touchedStem.endsWith(`/${normalizedSpec}`) ||
      (touchedDir !== '.' &&
        (normalizedSpec === touchedDir ||
          normalizedSpec.endsWith(`/${touchedDir}`)))
    ) {
      return true;
    }
  }
  return false;
}

function shouldBypassFastPath(params: {
  readonly repoPath: string;
  readonly commitSha: string;
  readonly afterSlice: EntryPointSlice;
  readonly touchedFiles: readonly string[];
  readonly previouslyReachableFiles: ReadonlySet<string>;
  readonly previouslyReachableDirs: ReadonlySet<string>;
}): boolean {
  const {
    repoPath,
    commitSha,
    afterSlice,
    touchedFiles,
    previouslyReachableFiles,
    previouslyReachableDirs,
  } = params;

  if (touchedFiles.length === 0) {
    return false;
  }

  if (afterSlice.nodes.some((node) => node.kind === 'unresolved')) {
    return true;
  }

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
    if (
      afterSlice.reachableFiles.has(file) ||
      previouslyReachableFiles.has(file)
    ) {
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
    for (const dirPrefix of previouslyReachableDirs) {
      if (file.startsWith(dirPrefix)) {
        return true;
      }
    }
  }

  for (const rf of afterSlice.reachableFiles) {
    const content = readCommitFileText(repoPath, commitSha, rf);
    if (content === null) {
      continue;
    }
    const specifiers = collectLocalImportSpecifiers(content);
    for (const spec of specifiers) {
      if (matchesImportSpecifier(rf, spec, touchedFiles)) {
        return true;
      }
    }
  }

  return false;
}

function recordReachableHistory(
  slice: EntryPointSlice | null,
  reachableFiles: Set<string>,
  reachableDirs: Set<string>,
): void {
  if (slice === null) {
    return;
  }
  for (const rf of slice.reachableFiles) {
    reachableFiles.add(rf);
    const dir = path.posix.dirname(rf);
    if (dir !== '.' && dir.length > 0) {
      reachableDirs.add(`${dir}/`);
    }
  }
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
  const previouslyReachableFiles = new Set<string>();
  const previouslyReachableDirs = new Set<string>();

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
      recordReachableHistory(
        afterSlice,
        previouslyReachableFiles,
        previouslyReachableDirs,
      );
    } else if (
      afterSlice !== null &&
      !shouldBypassFastPath({
        repoPath: options.repoPath,
        commitSha: commit.sha,
        afterSlice,
        touchedFiles: commit.touchedFiles,
        previouslyReachableFiles,
        previouslyReachableDirs,
      })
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
      recordReachableHistory(
        afterSlice,
        previouslyReachableFiles,
        previouslyReachableDirs,
      );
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
      recordReachableHistory(
        afterSlice,
        previouslyReachableFiles,
        previouslyReachableDirs,
      );
      recordReachableHistory(
        beforeSlice,
        previouslyReachableFiles,
        previouslyReachableDirs,
      );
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
