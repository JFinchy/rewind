import { execFileSync } from 'node:child_process';
import { compareUtf16 } from '@rewind/map-builder';

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const RECORD_SEPARATOR = '\x1e';
const FIELD_SEPARATOR = '\x1f';
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^{}~-]+$/;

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
  return execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
  });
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
  const safeRef = assertSafeGitRef(ref);
  if (!Number.isInteger(maxCommits) || maxCommits < 0) {
    throw new Error(
      `maxCommits must be a non-negative integer, got ${String(maxCommits)}`,
    );
  }
  if (maxCommits === 0) {
    return [];
  }

  const format = `%H${FIELD_SEPARATOR}%P${FIELD_SEPARATOR}%aI${FIELD_SEPARATOR}%s${FIELD_SEPARATOR}%b${RECORD_SEPARATOR}`;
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

  const commits: RawFirstParentCommit[] = [];
  const rawRecords = rawLog.split(RECORD_SEPARATOR);

  for (const rawRecord of rawRecords) {
    const cleaned = rawRecord.replace(/^\r?\n+/, '');
    if (cleaned.trim().length === 0) {
      continue;
    }

    const fields = cleaned.split(FIELD_SEPARATOR);
    if (fields.length < 4) {
      throw new Error(
        `Unexpected git log record format while reading ${repoPath} at ${ref}`,
      );
    }

    const sha = (fields[0] ?? '').trim();
    const parentsField = (fields[1] ?? '').trim();
    const authorDateIso = (fields[2] ?? '').trim();
    const title = (fields[3] ?? '').trim();
    const body = (fields[4] ?? '').trim();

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
