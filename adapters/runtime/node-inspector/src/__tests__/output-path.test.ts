import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { outputPath } from '../cli.js';

let base: string;
let main: string;
let linked: string;

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-out-')));
  main = path.join(base, 'main');
  linked = path.join(base, 'linked');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(main, 'worktree', 'add', '-q', '--detach', linked);
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe('--out from a linked worktree', () => {
  it('is refused in the worktree, the main checkout and the shared git directory', () => {
    for (const dir of [linked, main, path.join(main, '.git')]) {
      expect(() => outputPath(path.join(dir, 'run.json'), [linked]), dir).toThrow('read-only');
    }
  });

  it('is allowed outside all of them', () => {
    expect(outputPath(path.join(base, 'run.json'), [linked])).toBe(path.join(base, 'run.json'));
  });
});
