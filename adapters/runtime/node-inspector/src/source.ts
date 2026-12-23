/**
 * Whether the running source is the commit's own, and where a code map node
 * sits in it.
 */

import * as nodeModule from 'node:module';
import ts from 'typescript';
import type { CodeNode } from '@rewind/core-model';
import type { ExecutionSite } from '@rewind/evidence-engine';

/** Type stripping as the runtime does it, if it keeps every other character in place. */
function strippedInPlace(content: string): string | undefined {
  const strip = (nodeModule as { stripTypeScriptTypes?: (code: string) => string })
    .stripTypeScriptTypes;
  let stripped: string | undefined;
  try {
    stripped = strip?.(content);
  } catch {
    return undefined;
  }
  if (stripped === undefined || stripped.length !== content.length) return undefined;
  for (let i = 0; i < content.length; i += 1) {
    if (stripped[i] !== content[i] && !/\s/.test(stripped[i]!)) return undefined;
  }
  return stripped;
}

/**
 * True when `scriptSource`, as the runtime holds it, is `content`: byte for
 * byte, or for TypeScript with its types blanked and the trailer the runtime
 * appends. Anything built, bundled or edited is not.
 */
export function isSameSource(scriptSource: string, content: string, url: string): boolean {
  if (scriptSource === content) return true;
  if (!/\.(?:ts|mts|cts)$/.test(url.split(/[?#]/)[0]!)) return false;
  const stripped = strippedInPlace(content);
  return stripped !== undefined && scriptSource === `${stripped}\n\n//# sourceURL=${url}`;
}

type FunctionWithBody = ts.FunctionLikeDeclaration & { body: ts.Node };

function isFunctionWithBody(node: ts.Node): node is FunctionWithBody {
  return ts.isFunctionLike(node) && (node as { body?: unknown }).body !== undefined;
}

/** A node the runtime does not count on its own, such as a default value. */
function isUncounted(node: ts.Node): boolean {
  return (
    ts.isPropertyDeclaration(node) ||
    ts.isParameter(node) ||
    ts.isDecorator(node) ||
    ts.isClassStaticBlockDeclaration(node)
  );
}

export interface SourceSites {
  /** `scriptLength` is that of the source the runtime holds. */
  siteFor(node: CodeNode, scriptLength: number): ExecutionSite | undefined;
}

export function analyzeSource(fileName: string, content: string): SourceSites {
  const file = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const bySpan = new Map<string, ts.Node[]>();
  const functionEnds = new Map<number, number>();
  const spanOf = (node: ts.Node) => {
    const start = file.getLineAndCharacterOfPosition(node.getStart(file));
    const end = file.getLineAndCharacterOfPosition(node.getEnd());
    return [start.line + 1, start.character + 1, end.line + 1, end.character + 1].join(':');
  };
  const visit = (node: ts.Node) => {
    const key = spanOf(node);
    bySpan.set(key, [...(bySpan.get(key) ?? []), node]);
    if (isFunctionWithBody(node)) {
      functionEnds.set(node.end, (functionEnds.get(node.end) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);

  /** The function a declaration's node stands for. */
  const functionOf = (node: ts.Node): FunctionWithBody | undefined => {
    if (isFunctionWithBody(node)) return node;
    if (ts.isVariableStatement(node)) {
      const [only, ...rest] = node.declarationList.declarations;
      return only !== undefined && rest.length === 0 ? functionOf(only) : undefined;
    }
    const value = ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)
      ? node.initializer
      : ts.isExportAssignment(node)
        ? node.expression
        : undefined;
    return value !== undefined && isFunctionWithBody(value) ? value : undefined;
  };

  /** Where the arm starts, if `node` is the arm the label names. */
  const armStart = (node: ts.Node, label: CodeNode['armLabel']): number | undefined => {
    const parent = node.parent;
    if (label === 'then' || label === 'else') {
      const arm = ts.isIfStatement(parent)
        ? label === 'then' ? parent.thenStatement : parent.elseStatement
        : ts.isConditionalExpression(parent)
          ? label === 'then' ? parent.whenTrue : parent.whenFalse
          : undefined;
      return arm === node ? node.getStart(file) : undefined;
    }
    if ((label === 'case' && ts.isCaseClause(node)) || (label === 'default' && ts.isDefaultClause(node))) {
      return node.statements[0]?.getStart(file);
    }
    if (label === 'catch' && ts.isCatchClause(node)) return node.block.getStart(file);
    // `finally` has no count of its own.
    return undefined;
  };

  const siteOf = (
    kind: 'function' | 'arm',
    position: number,
    holder: FunctionWithBody | undefined,
    scriptLength: number,
  ): ExecutionSite | undefined => {
    // A generator is counted when called, which runs none of it.
    if (holder !== undefined && 'asteriskToken' in holder && holder.asteriskToken !== undefined) {
      return undefined;
    }
    const functionEnd = holder?.end ?? scriptLength;
    const functionsAtEnd =
      (functionEnds.get(functionEnd) ?? 0) + (functionEnd === scriptLength ? 1 : 0);
    return { kind, position, functionEnd, functionsAtEnd };
  };

  return {
    siteFor(node, scriptLength) {
      const { line, column, endLine, endColumn } = node.location;
      const candidates = bySpan.get([line, column, endLine, endColumn].join(':')) ?? [];
      if (node.kind === 'entry' || node.kind === 'handler' || node.kind === 'service') {
        const functions = new Set(candidates.flatMap((c) => functionOf(c) ?? []));
        const [only] = functions;
        return functions.size === 1 && only !== undefined
          ? siteOf('function', only.getStart(file), only, scriptLength)
          : undefined;
      }
      if (node.kind !== 'branch_arm') return undefined;
      const arms = candidates.flatMap((c) => {
        const start = armStart(c, node.armLabel);
        return start === undefined ? [] : [[c, start] as const];
      });
      const [arm, ...others] = arms;
      if (arm === undefined || others.length > 0) return undefined;
      let around: ts.Node = arm[0].parent;
      while (!ts.isSourceFile(around) && !isFunctionWithBody(around)) {
        if (isUncounted(around)) return undefined;
        around = around.parent;
      }
      return siteOf('arm', arm[1], ts.isSourceFile(around) ? undefined : around, scriptLength);
    },
  };
}
