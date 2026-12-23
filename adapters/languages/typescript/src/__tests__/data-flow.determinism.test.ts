import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildCodeMapFromDirectory, buildDataFlow, type DataFlowSource } from '@rewind/map-builder';
import { createTypeScriptAdapter } from '../index.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

async function flows(files: Record<string, string>) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-flow-'));
  dirs.push(rootDir);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(rootDir, name), content);
  const input = { rootDir, commitSha: 'a'.repeat(40), appId: 'shop', adapters: [createTypeScriptAdapter()] };
  const { map } = await buildCodeMapFromDirectory(input);
  return buildDataFlow({ ...input, entryPoints: map.entryPoints });
}

const source = (sources: readonly DataFlowSource[], symbol: string, param: string) =>
  sources.find((s) => s.symbol === symbol && s.param === param)!;
const reached = (s: DataFlowSource) => s.reaches.map((r) => `${r.symbol}.${r.param}`);

const ACTIONS = `'use server';
import { save, clean } from './store';
import * as audit from './audit';

export async function createOrder(userId: string, note: string) {
  const { key } = { key: clean(userId) };
  await save(key, 1);
  audit.record(\`note \${note}\`);
}
export async function ping(userId: string) {
  return echo(userId, 3);
}
function echo(value: string, times: number): string {
  return times > 0 ? echo(value, times - 1) : value;
}
export async function risky(input: string, other: string) {
  let held = 'x';
  held = input;
  save(held, other);
}
export async function dynamic(input: string, repo: { put(v: string): void }) {
  repo.put(input);
}
export async function implicit(input: string) {
  save(arguments[0], 1);
}
export async function looped(input: string[]) {
  let item = '';
  for (item of input) {}
  save(item, 1);
}
export async function nested(input: string) {
  [1].forEach(() => save(input, 2));
}
`;
const FILES = {
  'actions.ts': ACTIONS,
  'store.ts': `import { db } from './db';
export function clean(raw: string) { return 'c-' + raw; }
export function trim(raw: string) { return raw.trim(); }
export const save = async (id: string, n: number) => { await db.insert(id); };
`,
  'audit.ts': `export function record(line: string) { write(line); }
function write(text: string) { return text; }
`,
};

describe('interprocedural data flow', () => {
  it('is byte-identical for the same source', async () => {
    const [first, second] = [await flows(FILES), await flows(FILES)];
    expect(second.canonicalJson).toBe(first.canonicalJson);
  });

  it('follows a parameter across files, returns, namespaces and recursion', async () => {
    const { report } = await flows(FILES);
    const userId = source(report.sources, 'createOrder', 'userId');
    expect(reached(userId)).toEqual(expect.arrayContaining(['clean.raw', 'save.id']));
    expect(userId.passedTo.map((p) => p.name)).toContain('db.insert');
    // What `db.insert` and `raw.trim` do is unknown, so the answer is not whole.
    expect(userId.complete).toBe(false);
    const note = source(report.sources, 'createOrder', 'note');
    expect(reached(note)).toEqual(expect.arrayContaining(['record.line', 'write.text']));
    expect(reached(note)).not.toContain('save.id');
    expect(note.complete).toBe(true);
    expect(source(report.sources, 'ping', 'userId')).toMatchObject({ complete: true });
  });

  it('does not carry a value through the result of a call it cannot follow', async () => {
    const { report } = await flows({
      ...FILES,
      'actions.ts': `'use server';
import { save, trim } from './store';
export async function send(id: string) { await save(trim(id), 1); }
`,
    });
    const got = source(report.sources, 'send', 'id');
    expect(reached(got)).toEqual(['trim.raw']);
    expect(got.unresolved.map((u) => u.reason).join(' ')).toContain('raw.trim');
    expect(got.complete).toBe(false);
  });

  it.each([
    ['risky', 'input', 'reassigned'],
    ['dynamic', 'input', 'repo.put'],
    ['nested', 'input', 'nested function'],
    ['implicit', 'input', 'arguments'],
    ['looped', 'input', 'assignment'],
  ])('says %s is unresolved rather than guessing', async (symbol, param, reason) => {
    const { report } = await flows(FILES);
    const got = source(report.sources, symbol, param);
    expect(got.complete).toBe(false);
    expect(got.unresolved.map((u) => u.reason).join(' ')).toContain(reason);
    expect(reached(got)).toEqual([]);
  });

  it('does not name a callee that something assigns to', async () => {
    const { report } = await flows({
      'actions.ts': `'use server';
export async function send(v: string) { hook(v); }
export function swap() { hook = () => 1; }
function hook(value: string) { return value; }
`,
    });
    const got = source(report.sources, 'send', 'v');
    expect(reached(got)).toEqual([]);
    expect(got.passedTo).toEqual([expect.objectContaining({ name: 'hook', arg: 0 })]);
    expect(got.complete).toBe(false);
  });
});
