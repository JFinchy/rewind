import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const setup = path.join(root, 'vitest.setup.ts');

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const QUIET = [
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@example.com',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgsign=false',
];

/** What a fixture does, written as a test file for a second vitest run. */
const PROBE = `
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
it('builds a fixture repository', () => {
  const cwd = __dirname + '/fixture';
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync('git', [...${JSON.stringify(QUIET)}, ...args], { cwd });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'fixture');
});
`;

/** Run the probe with `GIT_DIR` pointing at a scratch "real" repository. */
function runWithInheritedGitDir(setupFiles: string[]) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-gitenv-')));
  scratch.push(dir);
  const victim = path.join(dir, 'victim');
  fs.mkdirSync(victim);
  const git = (...args: string[]) =>
    execFileSync('git', [...QUIET, ...args], { cwd: victim, encoding: 'utf8' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'original');
  const log = () => git('log', '--all', '--format=%H %s');
  const before = log();

  fs.writeFileSync(path.join(dir, 'probe.test.js'), PROBE);
  fs.writeFileSync(
    path.join(dir, 'vitest.config.mjs'),
    `export default { test: { globals: true, include: ['probe.test.js'], setupFiles: ${JSON.stringify(setupFiles)} } };`,
  );
  const run = spawnSync(
    process.execPath,
    [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--root', dir],
    {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_DIR: path.join(victim, '.git'), GIT_WORK_TREE: victim },
    },
  );
  return {
    run,
    before,
    after: log(),
    fixtureHasRepo: fs.existsSync(path.join(dir, 'fixture', '.git')),
  };
}

describe('git variables inherited by a test run', () => {
  it('do not reach fixtures, which leave the other repository alone', () => {
    const { run, before, after, fixtureHasRepo } = runWithInheritedGitDir([setup]);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(after).toBe(before);
    expect(fixtureHasRepo).toBe(true);
  }, 30_000);

  it('would write into the other repository without the setup file', () => {
    const { before, after, fixtureHasRepo } = runWithInheritedGitDir([]);
    expect(after).not.toBe(before);
    expect(fixtureHasRepo).toBe(false);
  }, 30_000);

  it('are removed for every test file of this repository', () => {
    expect(fs.readFileSync(path.join(root, 'vitest.config.ts'), 'utf8')).toContain(
      "setupFiles: ['./vitest.setup.ts']",
    );
  });
});
