#!/usr/bin/env node
/**
 * Capture a run of a local mock sandbox into a file the workbench reads.
 * The user drives the sandbox; this only watches.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createGoAdapter } from '@rewind/adapter-go';
import { createTauriRustAdapter } from '@rewind/adapter-tauri-rust';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { canonicalizeJson } from '@rewind/core-model';
import { buildCodeMapFromDirectory, extractCommitArchive, resolveCommitSha } from '@rewind/map-builder';
import { captureRun, type BreakpointRequest } from './capture.js';
import { canonical, isInside } from './paths.js';

const HELP = [
  'Usage: node cli.js --inspector http://127.0.0.1:<port> --repo <path> --out <file> [options]',
  '',
  'Records what a local mock sandbox runs while you use it. Start the sandbox with',
  '`REWIND_SANDBOX=sandbox_mock node --inspect=127.0.0.1:<port> ...`.',
  '',
  '  --ref <git-ref>      Commit the sandbox runs (default: HEAD)',
  '  --app <appId>        Application id, as given to the workbench (default: repo name)',
  '  --app-root <dir>     Where the process loads the repository from (default: --repo)',
  '  --break <file:line>  Pause there, record the watches, resume (repeatable)',
  '  --watch <path>       Dotted identifier read at each pause, masked (repeatable)',
  '  --seconds <n>        Length of the capture (default: 30; Ctrl-C ends it early)',
].join('\n');

function parseBreakpoint(text: string): BreakpointRequest {
  const match = /^(.+):(\d+)$/.exec(text);
  return { file: match?.[1] ?? '', line: Number(match?.[2] ?? 0) };
}

/**
 * Every directory of the repository holding `dir`: its checkouts, the main one
 * included when `dir` is in a linked worktree, and the git directory they share.
 */
function repositoryDirs(dir: string): readonly string[] {
  // Inherited variables would answer for some other repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (...args: string[]): string[] => {
    try {
      return execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).split('\n');
    } catch {
      return [];
    }
  };
  return [
    ...git('rev-parse', '--show-toplevel'),
    ...git('rev-parse', '--path-format=absolute', '--git-common-dir'),
    ...git('worktree', 'list', '--porcelain')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length)),
  ].filter((line) => line !== '');
}

/** Where the recording goes: never inside the code being read. */
export function outputPath(out: string, forbidden: readonly string[]): string {
  const target = path.join(canonical(path.dirname(path.resolve(out))), path.basename(out));
  const roots = forbidden.flatMap((dir) => [dir, ...repositoryDirs(dir)]);
  if (roots.some((dir) => isInside(dir, target))) {
    throw new Error('--out is inside the target repository, which is read-only');
  }
  return target;
}

export async function runCapture(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      inspector: { type: 'string' },
      repo: { type: 'string' },
      ref: { type: 'string' },
      app: { type: 'string' },
      'app-root': { type: 'string' },
      break: { type: 'string', multiple: true },
      watch: { type: 'string', multiple: true },
      seconds: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help === true) {
    console.log(HELP);
    return;
  }
  const { inspector, repo, out } = values;
  if (inspector === undefined || repo === undefined || out === undefined) throw new Error(HELP);
  const seconds = Number(values.seconds ?? '30');
  if (!(seconds > 0 && seconds <= 3600)) throw new Error('--seconds must be from 1 to 3600');
  const repoPath = path.resolve(repo);
  const appRoot = values['app-root'] ?? repoPath;
  const target = outputPath(out, [repoPath, appRoot]);
  if (fs.existsSync(target)) throw new Error('--out already exists');

  const commitSha = resolveCommitSha(repoPath, values.ref ?? 'HEAD');
  const archive = extractCommitArchive(repoPath, commitSha);
  try {
    const { map } = await buildCodeMapFromDirectory({
      rootDir: archive.dir,
      commitSha,
      appId: values.app ?? path.basename(repoPath),
      adapters: [createTypeScriptAdapter(), createTauriRustAdapter(), createGoAdapter()],
    });
    const recording = await captureRun({
      inspector,
      map,
      commitDir: archive.dir,
      appRoot,
      breakpoints: (values.break ?? []).map(parseBreakpoint),
      watches: values.watch ?? [],
      window: () =>
        new Promise((resolve) => {
          console.error(`Recording for ${String(seconds)}s. Use the sandbox now; Ctrl-C ends early.`);
          const end = () => {
            clearTimeout(timer);
            process.removeListener('SIGINT', end);
            resolve();
          };
          const timer = setTimeout(end, seconds * 1000);
          process.once('SIGINT', end);
        }),
    });
    fs.writeFileSync(target, canonicalizeJson(recording, { pretty: true }), { flag: 'wx' });
    console.log(
      `Recorded ${String(recording.enteredNodeIds.length)} entered node(s) and ${String(recording.frames.length)} pause(s).`,
    );
    for (const warning of recording.warnings) console.log(`Warning: ${warning}`);
  } finally {
    archive.cleanup();
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(entry))).href) {
  void runCapture(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
