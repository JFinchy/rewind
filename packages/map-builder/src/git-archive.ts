import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ARCHIVE_MAX_BUFFER = 128 * 1024 * 1024;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^{}~-]+$/;

function assertSafeGitRef(ref: string): string {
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

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  'target',
]);

/** Compare two strings using UTF-16 code-unit order (never locale-dependent). */
export function compareUtf16(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** Handle returned after extracting a commit archive to a temporary directory. */
export interface CommitArchiveHandle {
  readonly dir: string;
  readonly cleanup: () => void;
}

/**
 * Resolve a git ref (branch, tag, or SHA) in `repoPath` to its full commit SHA
 * without mutating the target repository.
 */
export function resolveCommitSha(repoPath: string, ref: string): string {
  const safeRef = assertSafeGitRef(ref);
  const output = execFileSync(
    'git',
    [
      '-C',
      repoPath,
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${safeRef}^{commit}`,
    ],
    { encoding: 'utf8' },
  );
  const sha = output.trim();
  if (sha.length === 0) {
    throw new Error(`Failed to resolve commit SHA for ref "${ref}" in ${repoPath}`);
  }
  return sha;
}

/**
 * Extract a read-only snapshot of `commitSha` from `repoPath` into a temporary
 * directory via `git archive`. Callers must invoke `cleanup()` in a `finally` block.
 */
export function extractCommitArchive(
  repoPath: string,
  commitSha: string,
): CommitArchiveHandle {
  const safeCommitSha = assertSafeGitRef(commitSha);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-archive-'));
  const cleanup = (): void => {
    fs.rmSync(dir, { recursive: true, force: true });
  };

  try {
    const archiveResult = spawnSync(
      'git',
      ['-C', repoPath, 'archive', '--format=tar', '--end-of-options', safeCommitSha],
      { maxBuffer: ARCHIVE_MAX_BUFFER },
    );

    if (archiveResult.error) {
      throw archiveResult.error;
    }
    if (archiveResult.status !== 0) {
      const stderr = archiveResult.stderr
        ? archiveResult.stderr.toString('utf8').trim()
        : 'unknown error';
      throw new Error(
        `git archive failed (exit ${String(archiveResult.status)}): ${stderr}`,
      );
    }

    const tarResult = spawnSync('tar', ['-xf', '-', '-C', dir], {
      input: archiveResult.stdout,
      maxBuffer: ARCHIVE_MAX_BUFFER,
    });

    if (tarResult.error) {
      throw tarResult.error;
    }
    if (tarResult.status !== 0) {
      const stderr = tarResult.stderr
        ? tarResult.stderr.toString('utf8').trim()
        : 'unknown error';
      throw new Error(
        `tar extraction failed (exit ${String(tarResult.status)}): ${stderr}`,
      );
    }

    return { dir, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Recursively list repository files under `rootDir` as UTF-16 sorted POSIX
 * relative paths, skipping build/VCS artifact directories.
 */
export function listRepoFiles(rootDir: string): string[] {
  const results: string[] = [];

  const walk = (currentDir: string, relPrefix: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => compareUtf16(a.name, b.name));

    for (const entry of entries) {
      if (SKIPPED_DIRS.has(entry.name)) {
        continue;
      }
      const relPosix = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile()) {
        results.push(relPosix);
      }
    }
  };

  walk(rootDir, '');
  results.sort(compareUtf16);
  return results;
}
