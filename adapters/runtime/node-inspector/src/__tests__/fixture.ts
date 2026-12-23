/** Throwaway loopback sandboxes for the runtime tests. Every one is killed. */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import type { CodeMap } from '@rewind/core-model';
import { buildCodeMap } from '@rewind/map-builder';

export const APP = `'use server';
export function pick(order: { total: number }) {
  if (order.total > 10) {
    console.log('[pick] big');
    return 'big';
  } else {
    console.log('[pick] small');
    return 'small';
  }
}
export function route(kind: string) {
  switch (kind) {
    case 'a':
      console.log('[route] a');
      return 1;
    case 'b':
      console.log('[route] b');
      return 2;
    default:
      console.log('[route] other');
      return 3;
  }
}
export function guard(fail: boolean) {
  try {
    boom(fail);
    if (fail) {
      console.log('[guard] after');
    }
  } catch {
    console.log('[guard] caught');
  }
}
export function boom(fail: boolean) {
  if (fail) {
    throw new Error('boom');
  }
}
export function halt() {
  debugger;
  console.log('[halt]');
}
export function early() {
  console.log('[early]');
}
export function unused() {
  console.log('[unused]');
}
export function* gen() {
  console.log('[gen]');
}
export const short = (n: number) => (n > 0 ? console.log('[short] yes') : console.log('[short] no'));
export function watched(secretEmail: string) {
  let reads = 0;
  const box = {
    email: secretEmail,
    count: 2,
    get trap() {
      reads += 1;
      return 1;
    },
    proxy: new Proxy({ x: 1 }, { get: () => (reads += 1) }),
  };
  console.log('[watched]', reads);
  return () => reads + box.count;
}
`;

const MAIN = `import { pick, route, guard, early, gen, short, watched, halt } from './app.ts';
early();
let last: () => number = () => 0;
process.stdin.on('data', (data) => {
  if (String(data).startsWith('halt')) {
    halt();
    process.stdout.write('done\\n');
    return;
  }
  if (String(data).startsWith('reads')) {
    process.stdout.write('reads=' + last() + '\\n');
    return;
  }
  pick({ total: 50 });
  route('b');
  guard(true);
  gen();
  short(1);
  last = watched('jane@example.com');
  last = watched('jane@example.com');
  process.stdout.write('done\\n');
});
process.stdout.write('ready\\n');
`;

export interface Repo {
  readonly dir: string;
  readonly map: CodeMap;
  readonly line: (text: string) => number;
}

/** A committed repository holding {@link APP}. */
export async function makeRepo(): Promise<Repo> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-runtime-')));
  fs.writeFileSync(path.join(dir, 'app.ts'), APP);
  fs.writeFileSync(path.join(dir, 'main.ts'), MAIN);
  // In the code map, but no process loads it.
  fs.writeFileSync(path.join(dir, 'other.ts'), "'use server';\nexport async function other() {\n  return 1;\n}\n");
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      stdio: 'pipe',
    });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'app');
  const { map } = await buildCodeMap({
    repoPath: dir,
    ref: 'HEAD',
    appId: 'shop',
    adapters: [createTypeScriptAdapter()],
  });
  return { dir, map, line: (text) => APP.split('\n').findIndex((l) => l.includes(text)) + 1 };
}

export interface Sandbox {
  readonly inspector: string;
  /** Send a line and wait for the reply that starts with `expect`. */
  ask(line: string, expect: string): Promise<string>;
  kill(): void;
}

export async function startSandbox(dir: string, env: Record<string, string>): Promise<Sandbox> {
  const child: ChildProcess = spawn(process.execPath, ['--inspect=127.0.0.1:0', 'main.ts'], {
    cwd: dir,
    env: { PATH: process.env['PATH'] ?? '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  const waiting = new Set<() => void>();
  const until = <T>(find: () => T | undefined) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`sandbox did not answer: ${err}`)), 10_000);
      const check = () => {
        const found = find();
        if (found === undefined) return;
        clearTimeout(timer);
        waiting.delete(check);
        resolve(found);
      };
      waiting.add(check);
      check();
    });
  child.stdout!.on('data', (d) => {
    out += String(d);
    waiting.forEach((w) => w());
  });
  child.stderr!.on('data', (d) => {
    err += String(d);
    waiting.forEach((w) => w());
  });
  const port = await until(() => /ws:\/\/127\.0\.0\.1:(\d+)\//.exec(err)?.[1]);
  await until(() => (out.includes('ready\n') ? true : undefined));
  return {
    inspector: `http://127.0.0.1:${port}`,
    async ask(line, expect) {
      out = '';
      child.stdin!.write(`${line}\n`);
      return until(() => out.split('\n').slice(0, -1).find((l) => l.startsWith(expect)));
    },
    kill: () => void child.kill('SIGKILL'),
  };
}
