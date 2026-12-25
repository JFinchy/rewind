import { execFileSync } from 'node:child_process';
import { compareUtf16 } from '@rewind/map-builder';

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^{}~-]+$/;

function assertNonEmptyRepoPath(repoPath: string): string {
  if (repoPath.trim().length === 0) {
    throw new Error('repoPath must be a non-empty path');
  }
  return repoPath;
}

/**
 * Validate a git ref / revision expression to block option injection (e.g.
 * `-` prefixes such as `--output=...`), whitespace, and control characters.
 */
export function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith('-') ||
    !SAFE_GIT_REF_RE.test(trimmed)
  ) {
    throw new Error(`Invalid or unsafe git ref rejected: "${ref}"`);
  }
  return trimmed;
}

/** Raw commit record extracted from `git log --first-parent`. */
export interface RawFirstParentCommit {
  readonly sha: string;
  readonly parentShas: readonly string[];
  readonly parentSha: string | null;
  readonly isMergeCommit: boolean;
  readonly title: string;
  readonly body: string;
  readonly authorDateIso: string;
  readonly touchedFiles: readonly string[];
}

/** Optional pull-request metadata parsed from a commit title and body. */
export interface PrMetadata {
  readonly prNumber?: number;
  readonly prWhy?: string;
}

function runGit(repoPath: string, args: readonly string[]): string {
  const validRepoPath = assertNonEmptyRepoPath(repoPath);
  return execFileSync('git', ['-C', validRepoPath, ...args], {
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
  });
}

/**
 * Read a repository file at `commitSha` without mutating the working tree.
 * Returns `null` when the file does not exist at `commitSha` or cannot be read.
 */
export function readCommitFileText(
  repoPath: string,
  commitSha: string,
  relPath: string,
): string | null {
  assertNonEmptyRepoPath(repoPath);
  const safeSha = assertSafeGitRef(commitSha);
  const cleanRel = normalizePosixPath(relPath.trim());
  if (cleanRel.length === 0) {
    return null;
  }
  try {
    return runGit(repoPath, ['show', '--end-of-options', `${safeSha}:${cleanRel}`]);
  } catch {
    return null;
  }
}

function normalizePosixPath(filePath: string): string {
  return filePath.split('\\').join('/').replace(/^\.\//, '');
}

function parseTouchedFiles(rawOutput: string): string[] {
  const unique = new Set<string>();
  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    unique.add(normalizePosixPath(trimmed));
  }
  return [...unique].sort(compareUtf16);
}

function readTouchedFiles(
  repoPath: string,
  sha: string,
  parentSha: string | null,
): string[] {
  if (parentSha !== null) {
    const output = runGit(repoPath, [
      '-c',
      'core.quotepath=false',
      'diff',
      '--no-renames',
      '--name-only',
      '--end-of-options',
      parentSha,
      sha,
      '--',
    ]);
    return parseTouchedFiles(output);
  }

  const output = runGit(repoPath, [
    '-c',
    'core.quotepath=false',
    'diff-tree',
    '--no-commit-id',
    '--no-renames',
    '--name-only',
    '-r',
    '--root',
    '--end-of-options',
    sha,
    '--',
  ]);
  return parseTouchedFiles(output);
}

/**
 * Read up to `maxCommits` commits along the `--first-parent` chain starting at
 * `ref`, capturing full merge-parent diffs and POSIX-normalized touched files.
 */
export function readFirstParentHistory(
  repoPath: string,
  ref: string,
  maxCommits: number,
): RawFirstParentCommit[] {
  assertNonEmptyRepoPath(repoPath);
  const safeRef = assertSafeGitRef(ref);
  if (!Number.isInteger(maxCommits) || maxCommits < 0) {
    throw new Error(
      `maxCommits must be a non-negative integer, got ${String(maxCommits)}`,
    );
  }
  if (maxCommits === 0) {
    return [];
  }

  const format = '%H%x00%P%x00%aI%x00%s%x00%b%x00';
  const rawLog = runGit(repoPath, [
    'log',
    '--first-parent',
    '-n',
    String(maxCommits),
    `--format=${format}`,
    '--end-of-options',
    safeRef,
    '--',
  ]);

  if (rawLog.trim().length === 0) {
    return [];
  }

  const tokens = rawLog.split('\0');
  if (tokens.length > 0 && (tokens[tokens.length - 1] ?? '').trim().length === 0) {
    tokens.pop();
  }
  if (tokens.length % 5 !== 0) {
    throw new Error(
      `Unexpected git log record format while reading ${repoPath} at ${ref}`,
    );
  }

  const commits: RawFirstParentCommit[] = [];
  for (let i = 0; i < tokens.length; i += 5) {
    const sha = (tokens[i] ?? '').trim();
    const parentsField = (tokens[i + 1] ?? '').trim();
    const authorDateIso = (tokens[i + 2] ?? '').trim();
    const rawTitle = (tokens[i + 3] ?? '').trim();
    const title = rawTitle.length > 0 ? rawTitle : '(no commit message)';
    const body = (tokens[i + 4] ?? '').trim();

    if (sha.length === 0) {
      continue;
    }

    const parentShas =
      parentsField.length > 0 ? parentsField.split(/\s+/) : [];
    const parentSha = parentShas[0] ?? null;
    const isMergeCommit = parentShas.length > 1;
    const touchedFiles = readTouchedFiles(repoPath, sha, parentSha);

    commits.push({
      sha,
      parentShas,
      parentSha,
      isMergeCommit,
      title,
      body,
      authorDateIso,
      touchedFiles,
    });
  }

  return commits;
}

/**
 * Extract optional pull request number and rationale text from a commit's
 * title and body without emitting `undefined` optional properties.
 */
export function extractPrMetadata(title: string, body: string): PrMetadata {
  const trimmedTitle = title.trim();
  const mergeMatch = /Merge pull request #(\d+)/.exec(trimmedTitle);
  const squashMatch = /\(#(\d+)\)$/.exec(trimmedTitle);
  const rawNum = mergeMatch?.[1] ?? squashMatch?.[1];

  let prNumber: number | undefined;
  if (rawNum !== undefined) {
    const parsed = Number.parseInt(rawNum, 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      prNumber = parsed;
    }
  }

  const trimmedBody = body.trim();

  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(trimmedBody.length > 0 ? { prWhy: trimmedBody } : {}),
  };
}
