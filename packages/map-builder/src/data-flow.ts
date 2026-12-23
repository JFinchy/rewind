/**
 * Where an entry point's parameters may go, followed across resolved calls.
 *
 * A static "may" answer. A listed flow exists in the source; nothing says it
 * ran, and a flow that is not listed is ruled out only when the source is
 * `complete`. Anything that could not be followed is listed as unresolved.
 */

import { canonicalizeJson, SCHEMA_VERSION, type EntryPoint } from '@rewind/core-model';
import { compareUtf16, listRepoFiles } from './git-archive.js';
import { createSafeFileReader } from './builder.js';
import type { LanguageAdapter } from './types.js';

/** What a value may derive from, within one function. */
export interface FlowValue {
  readonly params: readonly number[];
  /** Indexes into the function's `calls` whose results it may derive from. */
  readonly calls: readonly number[];
  /** Why this may derive from something not listed. */
  readonly unresolved: readonly string[];
}

export interface FlowCall {
  readonly line: number;
  readonly column: number;
  /** The id of the one function called, or null when that is not certain. */
  readonly callee: string | null;
  /** The source text of the callee, or `<expression>`. */
  readonly name: string;
  readonly args: readonly FlowValue[];
  /** The object a method is called on. */
  readonly receiver?: FlowValue;
}

export interface FlowFunction {
  readonly id: string;
  readonly symbol: string;
  readonly file: string;
  readonly line: number;
  readonly params: readonly string[];
  /** The last parameter takes all further arguments. */
  readonly rest: boolean;
  readonly calls: readonly FlowCall[];
  readonly returns: FlowValue;
  /** Constructs that can move a value in ways the pass does not follow. */
  readonly unresolved: readonly { readonly line: number; readonly reason: string }[];
}

export interface FlowUnresolved {
  readonly file: string;
  readonly line: number;
  readonly reason: string;
}

export interface DataFlowSource {
  readonly entryPointId: string;
  readonly symbol: string;
  readonly param: string;
  readonly paramIndex: number;
  /** Parameters of other functions the value may reach. */
  readonly reaches: readonly {
    readonly file: string;
    readonly line: number;
    readonly symbol: string;
    readonly param: string;
  }[];
  /** Calls that were not followed and that may receive the value. -1 is the receiver. */
  readonly passedTo: readonly {
    readonly file: string;
    readonly line: number;
    readonly name: string;
    readonly arg: number;
  }[];
  readonly unresolved: readonly FlowUnresolved[];
  /** True only when nothing was left unfollowed. */
  readonly complete: boolean;
}

export interface DataFlowReport {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly appId: string;
  readonly commitSha: string;
  readonly sources: readonly DataFlowSource[];
  readonly unresolvedEntryPoints: readonly { readonly entryPointId: string; readonly reason: string }[];
}

interface Summary {
  readonly params: Set<number>;
  readonly unresolved: Set<string>;
}

/** The parameter an argument position fills, if the callee names one. */
function parameterFor(callee: FlowFunction, arg: number): number | undefined {
  if (arg < callee.params.length) return arg;
  return callee.rest ? callee.params.length - 1 : undefined;
}

/** Which of its function's parameters `value` may derive from. */
function expand(
  fn: FlowFunction,
  value: FlowValue,
  functions: ReadonlyMap<string, FlowFunction>,
  returns: ReadonlyMap<string, Summary>,
  seen: Set<number> = new Set(),
): Summary {
  const out: Summary = { params: new Set(value.params), unresolved: new Set(value.unresolved) };
  for (const index of value.calls) {
    if (seen.has(index)) continue;
    seen.add(index);
    const call = fn.calls[index]!;
    const callee = call.callee === null ? undefined : functions.get(call.callee);
    if (callee === undefined) {
      out.unresolved.add(`the result of ${call.name} is not followed`);
      continue;
    }
    const summary = returns.get(callee.id)!;
    for (const reason of summary.unresolved) out.unresolved.add(reason);
    call.args.forEach((arg, position) => {
      const param = parameterFor(callee, position);
      if (param === undefined || !summary.params.has(param)) return;
      const inner = expand(fn, arg, functions, returns, seen);
      inner.params.forEach((p) => out.params.add(p));
      inner.unresolved.forEach((r) => out.unresolved.add(r));
    });
  }
  return out;
}

/** What each function returns, iterated until it stops growing (recursion). */
function returnSummaries(functions: ReadonlyMap<string, FlowFunction>): Map<string, Summary> {
  const returns = new Map<string, Summary>(
    [...functions.keys()].map((id) => [id, { params: new Set(), unresolved: new Set() }]),
  );
  for (let changed = true; changed; ) {
    changed = false;
    for (const fn of functions.values()) {
      const now = expand(fn, fn.returns, functions, returns);
      const held = returns.get(fn.id)!;
      for (const [from, to] of [[now.params, held.params], [now.unresolved, held.unresolved]] as const) {
        for (const item of from as Set<never>) {
          if (!(to as Set<unknown>).has(item)) {
            (to as Set<unknown>).add(item);
            changed = true;
          }
        }
      }
    }
  }
  return returns;
}

const byText = <T>(items: Iterable<T>): T[] => {
  const unique = new Map([...items].map((item) => [canonicalizeJson(item), item]));
  return [...unique].sort(([a], [b]) => compareUtf16(a, b)).map(([, item]) => item);
};

function follow(
  entryPointId: string,
  entry: FlowFunction,
  paramIndex: number,
  functions: ReadonlyMap<string, FlowFunction>,
  returns: ReadonlyMap<string, Summary>,
): DataFlowSource {
  const reaches: DataFlowSource['reaches'][number][] = [];
  const passedTo: DataFlowSource['passedTo'][number][] = [];
  const unresolved: FlowUnresolved[] = [];
  const visited = new Set<string>();
  const queue: [FlowFunction, number][] = [[entry, paramIndex]];

  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const [fn, tainted] = next;
    const key = `${fn.id}#${String(tainted)}`;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const u of fn.unresolved) unresolved.push({ file: fn.file, line: u.line, reason: u.reason });

    for (const call of fn.calls) {
      const callee = call.callee === null ? undefined : functions.get(call.callee);
      const values = [
        ...call.args.map((value, arg) => [value, arg] as const),
        ...(call.receiver === undefined ? [] : [[call.receiver, -1] as const]),
      ];
      for (const [value, arg] of values) {
        const from = expand(fn, value, functions, returns);
        for (const reason of from.unresolved) {
          unresolved.push({ file: fn.file, line: call.line, reason });
        }
        if (!from.params.has(tainted)) continue;
        const param = callee === undefined || arg < 0 ? undefined : parameterFor(callee, arg);
        if (callee === undefined || param === undefined) {
          passedTo.push({ file: fn.file, line: call.line, name: call.name, arg });
          unresolved.push({ file: fn.file, line: call.line, reason: `what ${call.name} does is not followed` });
          continue;
        }
        reaches.push({ file: callee.file, line: callee.line, symbol: callee.symbol, param: callee.params[param]! });
        queue.push([callee, param]);
      }
    }
  }

  return {
    entryPointId,
    symbol: entry.symbol,
    param: entry.params[paramIndex]!,
    paramIndex,
    reaches: byText(reaches),
    passedTo: byText(passedTo),
    unresolved: byText(unresolved),
    complete: unresolved.length === 0,
  };
}

export interface BuildDataFlowInput {
  /** An extracted archive of the commit. */
  readonly rootDir: string;
  readonly commitSha: string;
  readonly appId: string;
  readonly adapters: readonly LanguageAdapter[];
  readonly entryPoints: readonly EntryPoint[];
}

export interface BuildDataFlowResult {
  readonly report: DataFlowReport;
  readonly canonicalJson: string;
}

export async function buildDataFlow(input: BuildDataFlowInput): Promise<BuildDataFlowResult> {
  const files = listRepoFiles(input.rootDir);
  const readFile = createSafeFileReader(input.rootDir);
  const functions = new Map<string, FlowFunction>();
  const followed = new Set<string>();
  for (const adapter of [...input.adapters].sort((a, b) => compareUtf16(a.language, b.language))) {
    if (adapter.extractFlows === undefined) continue;
    followed.add(adapter.language);
    for (const fn of await adapter.extractFlows({
      rootDir: input.rootDir,
      commitSha: input.commitSha,
      files,
      readFile,
    })) {
      functions.set(fn.id, fn);
    }
  }

  const returns = returnSummaries(functions);
  const sources: DataFlowSource[] = [];
  const unresolvedEntryPoints: DataFlowReport['unresolvedEntryPoints'][number][] = [];
  for (const entry of [...input.entryPoints].sort((a, b) => compareUtf16(a.id, b.id))) {
    const matches = [...functions.values()].filter(
      (f) => f.file === entry.file && f.line === entry.line && f.symbol === entry.symbol,
    );
    const [only] = matches;
    if (only === undefined || matches.length > 1) {
      unresolvedEntryPoints.push({
        entryPointId: entry.id,
        reason: followed.has(entry.language)
          ? 'no single function is the entry point'
          : `data flow is not followed for ${entry.language}`,
      });
      continue;
    }
    only.params.forEach((_, index) => sources.push(follow(entry.id, only, index, functions, returns)));
  }

  const report: DataFlowReport = {
    schemaVersion: SCHEMA_VERSION,
    appId: input.appId,
    commitSha: input.commitSha,
    sources,
    unresolvedEntryPoints,
  };
  return { report, canonicalJson: canonicalizeJson(report, { pretty: true }) };
}
