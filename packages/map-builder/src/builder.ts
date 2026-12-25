import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalizeJson,
  SCHEMA_VERSION,
  validateCodeMap,
  type BoundaryEdge,
  type CodeMap,
  type CodeNode,
  type EntryPoint,
} from '@rewind/core-model';
import {
  compareUtf16,
  extractCommitArchive,
  listRepoFiles,
  resolveCommitSha,
} from './git-archive.js';
import { linkCrossLanguageIpc } from './ipc-linker.js';
import type {
  AdapterExtractResult,
  BuildCodeMapFromDirOptions,
  BuildCodeMapOptions,
  BuildCodeMapResult,
} from './types.js';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function deduplicateAndSortById<T extends { readonly id: string }>(
  items: readonly T[],
): T[] {
  const sorted = [...items].sort((a, b) => compareUtf16(a.id, b.id));
  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const item of sorted) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      deduped.push(item);
    }
  }
  return deduped;
}

/**
 * Create a safe file reader scoped strictly to `rootDir`, canonicalizing both
 * `rootDir` and resolved target paths so symlinks escaping `rootDir` are refused.
 */
export function createSafeFileReader(rootDir: string): (relPath: string) => string {
  const realRoot = fs.realpathSync(path.resolve(rootDir));
  const realRootPrefix = realRoot.endsWith(path.sep)
    ? realRoot
    : `${realRoot}${path.sep}`;

  return (relPath: string): string => {
    const normalized = relPath.split('/').join(path.sep);
    const resolved = path.resolve(realRoot, normalized);
    if (resolved !== realRoot && !resolved.startsWith(realRootPrefix)) {
      throw new Error(`Refusing to read path outside rootDir: ${relPath}`);
    }
    const realFile = fs.realpathSync(resolved);
    if (realFile !== realRoot && !realFile.startsWith(realRootPrefix)) {
      throw new Error(`Refusing to read symlink outside rootDir: ${relPath}`);
    }
    return fs.readFileSync(realFile, 'utf8');
  };
}

function sanitizeCacheSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Build a deterministic, validated `CodeMap` from an already-extracted
 * directory tree at `commitSha`.
 */
export async function buildCodeMapFromDirectory(
  options: BuildCodeMapFromDirOptions,
): Promise<BuildCodeMapResult> {
  const files = listRepoFiles(options.rootDir);
  const readFile = createSafeFileReader(options.rootDir);
  const sortedAdapters = [...options.adapters].sort((a, b) =>
    compareUtf16(a.language, b.language),
  );

  const results: AdapterExtractResult[] = [];
  for (const adapter of sortedAdapters) {
    const extracted = await adapter.extract({
      rootDir: options.rootDir,
      commitSha: options.commitSha,
      files,
      readFile,
    });
    results.push(extracted);
  }

  const languageSet = new Set<string>();
  const compilerVersionEntries = new Set<string>();
  let sourceFileCount = 0;

  const rawEntryPoints: EntryPoint[] = [];
  const rawNodes: CodeNode[] = [];
  const rawBoundaryEdges: BoundaryEdge[] = [];

  for (const result of results) {
    languageSet.add(result.language);
    compilerVersionEntries.add(`${result.language}:${result.compilerVersion}`);
    sourceFileCount += result.sourceFileCount;
    rawEntryPoints.push(...result.entryPoints);
    rawNodes.push(...result.nodes);
    rawBoundaryEdges.push(...result.boundaryEdges);
  }

  const languages = [...languageSet].sort(compareUtf16);
  const compilerVersion = [...compilerVersionEntries]
    .sort(compareUtf16)
    .join(', ');

  const entryPoints = deduplicateAndSortById(rawEntryPoints);
  const sortedNodes = deduplicateAndSortById(rawNodes);
  const dedupedEdges = deduplicateAndSortById(rawBoundaryEdges);
  const boundaryEdges = deduplicateAndSortById(
    linkCrossLanguageIpc(entryPoints, dedupedEdges),
  );

  const unresolvedIpcReasons = new Map<string, string>();
  for (const edge of boundaryEdges) {
    if (
      edge.kind === 'ipc_invoke' &&
      !edge.resolved &&
      !unresolvedIpcReasons.has(edge.sourceNodeId)
    ) {
      unresolvedIpcReasons.set(
        edge.sourceNodeId,
        edge.unresolvedReason ?? 'No matching ipc_command handler found',
      );
    }
  }

  const nodes = sortedNodes.map((node) => {
    const reason = unresolvedIpcReasons.get(node.id);
    if (reason === undefined) {
      return node;
    }
    return {
      ...node,
      resolved: false,
      unresolvedReason: node.unresolvedReason ?? reason,
    };
  });

  const contentPayload = {
    appId: options.appId,
    commitSha: options.commitSha,
    compilerVersion,
    languages,
    sourceFileCount,
    entryPoints,
    nodes,
    boundaryEdges,
  };
  const contentHash = `sha256:${sha256Hex(canonicalizeJson(contentPayload))}`;

  const map: CodeMap = {
    manifest: {
      schemaVersion: SCHEMA_VERSION,
      appId: options.appId,
      commitSha: options.commitSha,
      compilerVersion,
      contentHash,
      languages,
      sourceFileCount,
    },
    entryPoints,
    nodes,
    boundaryEdges,
  };

  const validation = validateCodeMap(map);
  if (!validation.ok) {
    const details = validation.errors
      .map((err) => `${err.path}: ${err.message}`)
      .join('; ');
    throw new Error(`Invalid CodeMap produced for "${options.appId}": ${details}`);
  }

  const canonicalJson = canonicalizeJson(map, { pretty: true });

  if (options.cacheDir !== undefined) {
    fs.mkdirSync(options.cacheDir, { recursive: true });
    const shortHash = contentHash.replace(/^sha256:/, '').slice(0, 12);
    const fileName = `${sanitizeCacheSegment(options.appId)}.${shortHash}.json`;
    const cachePath = path.join(options.cacheDir, fileName);
    fs.writeFileSync(cachePath, canonicalJson, 'utf8');
    return { map, canonicalJson, cachePath };
  }

  return { map, canonicalJson };
}

/**
 * Resolve `ref` in `repoPath`, extract a read-only commit archive into a
 * temporary directory, build the deterministic `CodeMap`, and clean up.
 */
export async function buildCodeMap(
  options: BuildCodeMapOptions,
): Promise<BuildCodeMapResult> {
  const commitSha = resolveCommitSha(options.repoPath, options.ref);
  const archive = extractCommitArchive(options.repoPath, commitSha);
  try {
    return await buildCodeMapFromDirectory({
      rootDir: archive.dir,
      commitSha,
      appId: options.appId,
      adapters: options.adapters,
      ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    });
  } finally {
    archive.cleanup();
  }
}
