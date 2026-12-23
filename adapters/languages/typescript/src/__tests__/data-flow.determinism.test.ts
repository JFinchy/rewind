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

  /** Each of these once moved a value without saying so. */
  it.each([
    ['an object pattern default', 'const o: { a?: string } = {}; const { a = p } = o; sink(a);'],
    ['an array pattern default', 'const [a = p] = []; sink(a);'],
    ['a second var declaration', "var a = 'x'; var a = p; sink(a);"],
    ['a var over a parameter', 'var q = p; sink(q);'],
    ['a computed key in a literal', 'sink({ [p]: 1 });'],
    ['a computed key in a pattern', 'const t: any = {}; const { [p]: v } = t; sink(v);'],
    ['a computed key never passed on', 'const o = { [p]: 1 }; return o;'],
    ['a for-of binding', 'for (const x of [p]) sink(x);'],
    ['a for-in binding', 'for (const x in { a: p }) sink(x);'],
    ['a catch binding', 'try { sink(p); } catch (e) { sink(e); }'],
    ['the arguments object', 'const all = arguments; sink(all);'],
    ['an assignment pattern', 'let a; [a = p] = []; sink(a);'],
    ['a getter in a literal', 'sink({ get x() { return p; } });'],
    ['a closure', 'const later = () => sink(p); later();'],
    ['an enum built from it', 'enum E { a = p.length } sink(E.a);'],
    ['eval', "eval('sink(p)');"],
  ])('is never complete through %s', async (_name, body) => {
    const { report } = await flows({
      'actions.ts': `'use server';
export async function send(p: string, q: string) { ${body} }
function sink(value: unknown) { return value; }
`,
    });
    const sources = report.sources.filter((s) => s.symbol === 'send');
    expect(sources.length).toBe(2);
    // The pair matters for the redeclared parameter; the first is `p`.
    expect(source(report.sources, 'send', 'p').complete).toBe(false);
  });

  it('is not complete for a parameter a var declares again', async () => {
    const { report } = await flows({
      'actions.ts': `'use server';
export async function send(p: string, q: string) { var p = q; sink(p); }
function sink(value: unknown) { return value; }
`,
    });
    expect(source(report.sources, 'send', 'q').complete).toBe(false);
  });

  it('is not complete through a generator', async () => {
    const { report } = await flows({
      'actions.ts': `'use server';
export async function send(p: string) { sink(make(p)); }
function* make(v: string) { return v; }
function sink(value: unknown) { return value; }
`,
    });
    expect(source(report.sources, 'send', 'p').complete).toBe(false);
  });

  it('does not count a `this` annotation as an argument position', async () => {
    const { report } = await flows({
      'actions.ts': `'use server';
export async function send(p: string) { sink(p); }
function sink(this: unknown, value: string) { last(value); }
function last(v: string) { return v; }
`,
    });
    const got = source(report.sources, 'send', 'p');
    expect(reached(got).sort()).toEqual(['last.v', 'sink.value']);
    expect(got.complete).toBe(true);
  });

  const send = async (body: string) =>
    (
      await flows({
        'actions.ts': `'use server';
export async function send(p: any, q: any) { ${body} }
function sink(value: unknown) { return value; }
function two(a: unknown, b: unknown) { return [a, b]; }
const handlers: any = {};
`,
      })
    ).report.sources;

  it.each([
    ['a non-null method', 'p.save!();'],
    ['a parenthesised method', '(p.save)();'],
    ['a cast method', '(p.save as any)();'],
    ['a satisfies method', '(p.save satisfies unknown)();'],
    ['an angle-cast method', '(<any>p.save)();'],
    ['a comma callee', '(0, p.save)();'],
    ['a conditional callee', '(q ? sink : p.save)();'],
    ['the parameter called', 'p();'],
    ['an alias of it called', 'const f = p; f();'],
    ['a method picked by it', 'handlers[p]();'],
    ['an instantiation callee', '(p.save<string>)();'],
    ['parenthesised eval', "(eval)('sink(p)');"],
    ['non-null eval', "eval!('sink(p)');"],
    ['a cast comma eval', "(<any>(0, eval))('sink(p)');"],
    ['eval on the global object', "globalThis.eval('sink(p)');"],
    ['a meta property', 'sink(import.meta); import.meta.hot(p);'],
    ['a call inside an instantiation expression', 'const f = p.make(p)<string>;'],
    ['an instantiation expression alone', 'p.save<string>;'],
    ['a using declaration', 'using r = p; sink(q);'],
    ['a using declaration of nothing passed on', 'using r = open();'],
    ['an await using declaration', 'await using r = p;'],
  ])('is never complete with %s', async (_name, body) => {
    expect(source(await send(body), 'send', 'p').complete).toBe(false);
  });

  it('records the call inside an instantiation expression', async () => {
    const got = source(await send('const f = two(p, q)<string>;'), 'send', 'p');
    expect(reached(got)).toEqual(['two.a']);
    expect(got.complete).toBe(false);
  });

  it('lists what a wrapped method is called on', async () => {
    const got = source(await send('(p.save!)();'), 'send', 'p');
    expect(got.passedTo).toEqual([expect.objectContaining({ name: 'p.save', arg: -1 })]);
  });

  it('still follows a function called through a cast or parentheses', async () => {
    for (const body of ['(sink)(p);', '(sink as any)(p);', 'sink!(p);']) {
      const got = source(await send(body), 'send', 'p');
      expect(reached(got)).toEqual(['sink.value']);
      expect(got.complete).toBe(true);
    }
  });

  it('invents no parameter for an argument after a spread', async () => {
    const got = source(await send('two(...[], p);'), 'send', 'p');
    expect(reached(got)).toEqual([]);
    expect(got.passedTo).toEqual([expect.objectContaining({ name: 'two' })]);
    expect(got.complete).toBe(false);
  });
});
