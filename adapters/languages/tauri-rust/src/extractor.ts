import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type Parser from 'tree-sitter';
import type {
  BoundaryEdge,
  BranchArmLabel,
  CodeNode,
  CodeNodeKind,
  EntryPoint,
  SourceLocation,
} from '@rewind/core-model';
import type {
  AdapterExtractContext,
  AdapterExtractResult,
  LanguageAdapter,
} from '@rewind/map-builder';

const require = createRequire(import.meta.url);
const TreeSitterParser = require('tree-sitter') as typeof Parser;
const RustLanguage = require('tree-sitter-rust') as Parser.Language;

const COMPILER_VERSION = 'tree-sitter@0.25.1+tree-sitter-rust@0.24.0';

const LOG_MACRO_NAMES: ReadonlySet<string> = new Set([
  'tracing::info',
  'tracing::warn',
  'tracing::error',
  'tracing::debug',
  'tracing::trace',
  'applog',
]);

const PANIC_MACRO_NAMES: ReadonlySet<string> = new Set([
  'panic',
  'std::panic',
  'core::panic',
]);

interface MutableCodeNode {
  readonly id: string;
  readonly kind: CodeNodeKind;
  readonly symbol: string;
  readonly location: SourceLocation;
  readonly astHash: string;
  readonly parentId: string | null;
  readonly childrenIds: string[];
  readonly condition?: string;
  readonly armLabel?: BranchArmLabel;
  readonly resolved: boolean;
}

/** Compare two strings using deterministic UTF-16 code-unit order. */
function compareUtf16(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function normalizeWhitespace(text: string): string {
  return normalizeLineEndings(text).replace(/\s+/g, ' ').trim();
}

function sha256Hex(text: string): string {
  return createHash('sha256')
    .update(normalizeLineEndings(text), 'utf8')
    .digest('hex');
}

function astHashOf(node: Parser.SyntaxNode): string {
  return `sha256:${sha256Hex(node.text)}`;
}

function toPosixPath(relPath: string): string {
  return relPath.replace(/\\/g, '/');
}

function shouldIncludeRustFile(relPath: string): boolean {
  const posixPath = toPosixPath(relPath);
  if (!posixPath.endsWith('.rs')) {
    return false;
  }
  const segments = posixPath.split('/');
  const dirSegments = segments.slice(0, -1);
  return !dirSegments.some((seg) => seg === 'target' || seg === 'tests');
}

function toSourceLocation(
  file: string,
  node: Parser.SyntaxNode,
): SourceLocation {
  return {
    file,
    line: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    column: node.startPosition.column + 1,
    endColumn: node.endPosition.column + 1,
  };
}

function isAttrOrComment(node: Parser.SyntaxNode): boolean {
  return (
    node.type === 'attribute_item' ||
    node.type === 'line_comment' ||
    node.type === 'block_comment'
  );
}

function isTauriCommandAttribute(attrNode: Parser.SyntaxNode): boolean {
  const attribute = attrNode.firstNamedChild;
  if (attribute === null || attribute.type !== 'attribute') {
    return false;
  }
  const pathNode = attribute.firstNamedChild;
  if (pathNode === null) {
    return false;
  }
  const normalizedPath = pathNode.text.replace(/\s+/g, '');
  return (
    normalizedPath === 'tauri::command' ||
    normalizedPath === '::tauri::command'
  );
}

function hasTauriCommandAttribute(
  siblings: readonly Parser.SyntaxNode[],
  fnIndex: number,
): boolean {
  for (let i = fnIndex - 1; i >= 0; i -= 1) {
    const sibling = siblings[i];
    if (sibling === undefined || !isAttrOrComment(sibling)) {
      break;
    }
    if (sibling.type === 'attribute_item' && isTauriCommandAttribute(sibling)) {
      return true;
    }
  }
  return false;
}

function unquoteRustString(node: Parser.SyntaxNode): string | null {
  const normalized = normalizeLineEndings(node.text);
  if (node.type === 'string_literal') {
    const match = /^b?"([\s\S]*)"$/.exec(normalized);
    return match !== null ? (match[1] ?? '') : normalized;
  }
  if (node.type === 'raw_string_literal') {
    const match = /^b?r(#*)"([\s\S]*)"\1$/.exec(normalized);
    return match !== null ? (match[2] ?? '') : normalized;
  }
  return null;
}

function extractFirstStringLiteral(node: Parser.SyntaxNode): string | null {
  if (node.type === 'string_literal' || node.type === 'raw_string_literal') {
    return unquoteRustString(node);
  }
  for (const child of node.namedChildren) {
    const found = extractFirstStringLiteral(child);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function extractMacroMessageLiteral(macroInvocation: Parser.SyntaxNode): string | null {
  const tokenTree = macroInvocation.children.find(
    (child) => child.type === 'token_tree',
  );
  if (tokenTree === undefined) {
    return extractFirstStringLiteral(macroInvocation);
  }
  const children = tokenTree.children;
  const segments: Parser.SyntaxNode[][] = [];
  let current: Parser.SyntaxNode[] = [];

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child === undefined) {
      continue;
    }
    if (
      i === 0 &&
      (child.type === '(' || child.type === '[' || child.type === '{')
    ) {
      continue;
    }
    if (
      i === children.length - 1 &&
      (child.type === ')' || child.type === ']' || child.type === '}')
    ) {
      continue;
    }
    if (child.type === ',') {
      segments.push(current);
      current = [];
    } else {
      current.push(child);
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }

  for (const seg of segments) {
    // Skip key-value/metadata fields like `user = "val"`, `field.path = "val"`, or `target: "x"`.
    if (seg.some((tok) => tok.type === '=' || tok.type === ':')) {
      continue;
    }
    for (const tok of seg) {
      const lit = extractFirstStringLiteral(tok);
      if (lit !== null) {
        return lit;
      }
    }
  }
  return null;
}

type MacroClassification =
  | { readonly kind: 'log'; readonly target: string }
  | { readonly kind: 'throw'; readonly target: 'panic!' };

function classifyMacroInvocation(
  macroNode: Parser.SyntaxNode | null,
): MacroClassification | null {
  if (macroNode === null) {
    return null;
  }
  const normalized = normalizeLineEndings(macroNode.text)
    .replace(/\s+/g, '')
    .replace(/^::/, '');

  if (PANIC_MACRO_NAMES.has(normalized)) {
    return { kind: 'throw', target: 'panic!' };
  }

  if (LOG_MACRO_NAMES.has(normalized) || normalized.endsWith('::applog')) {
    return { kind: 'log', target: `${normalized}!` };
  }

  return null;
}

function isReturnErrExpression(returnNode: Parser.SyntaxNode): boolean {
  const expr = returnNode.namedChildren[0];
  if (expr === undefined || expr.type !== 'call_expression') {
    return false;
  }
  const fnNode = expr.childForFieldName('function');
  if (fnNode === null) {
    return false;
  }
  const normalizedFn = normalizeLineEndings(fnNode.text).replace(/\s+/g, '');
  return normalizedFn === 'Err' || normalizedFn.endsWith('::Err');
}

class IdAllocator {
  private readonly counts = new Map<string, number>();

  allocate(baseId: string): string {
    const prev = this.counts.get(baseId) ?? 0;
    this.counts.set(baseId, prev + 1);
    return prev === 0 ? baseId : `${baseId}#${prev}`;
  }
}

interface CommandExtractionSink {
  readonly relPath: string;
  readonly fnName: string;
  readonly ids: IdAllocator;
  readonly nodes: MutableCodeNode[];
  readonly edges: BoundaryEdge[];
}

function appendChildNode(
  sink: CommandExtractionSink,
  parent: MutableCodeNode | null,
  node: Parser.SyntaxNode,
  kind: CodeNodeKind,
  symbol: string,
  options?: {
    readonly condition?: string;
    readonly armLabel?: BranchArmLabel;
  },
): MutableCodeNode {
  const line = node.startPosition.row + 1;
  const col = node.startPosition.column + 1;
  const suffix =
    options?.armLabel !== undefined ? `${kind}:${options.armLabel}` : kind;
  const baseId =
    parent === null
      ? `node:rust:${sink.relPath}:${sink.fnName}:${line}:entry`
      : `node:rust:${sink.relPath}:${sink.fnName}:${line}:${col}:${suffix}`;
  const id = sink.ids.allocate(baseId);
  const safeSymbol = symbol.length > 0 ? symbol : kind;

  const created: MutableCodeNode = {
    id,
    kind,
    symbol: safeSymbol,
    location: toSourceLocation(sink.relPath, node),
    astHash: astHashOf(node),
    parentId: parent !== null ? parent.id : null,
    childrenIds: [],
    resolved: true,
    ...(options?.condition !== undefined
      ? { condition: options.condition }
      : {}),
    ...(options?.armLabel !== undefined ? { armLabel: options.armLabel } : {}),
  };

  sink.nodes.push(created);
  if (parent !== null) {
    parent.childrenIds.push(created.id);
  }
  return created;
}

function appendEdge(
  sink: CommandExtractionSink,
  sourceNodeId: string,
  node: Parser.SyntaxNode,
  kind: 'log_call' | 'throw',
  target: string,
  staticKey: string | null,
): void {
  const line = node.startPosition.row + 1;
  const col = node.startPosition.column + 1;
  const id = sink.ids.allocate(
    `edge:rust:${sink.relPath}:${sink.fnName}:${line}:${col}:${kind}`,
  );
  sink.edges.push({
    id,
    kind,
    sourceNodeId,
    target,
    staticKey,
    resolved: true,
    location: toSourceLocation(sink.relPath, node),
  });
}

function visitCommandBodyNode(
  node: Parser.SyntaxNode,
  parent: MutableCodeNode,
  sink: CommandExtractionSink,
): void {
  switch (node.type) {
    case 'if_expression': {
      const conditionNode = node.childForFieldName('condition');
      const conditionText =
        conditionNode !== null
          ? normalizeWhitespace(conditionNode.text)
          : undefined;
      const branchNode = appendChildNode(
        sink,
        parent,
        node,
        'branch',
        'if',
        conditionText !== undefined && conditionText.length > 0
          ? { condition: conditionText }
          : undefined,
      );

      if (conditionNode !== null) {
        visitCommandBodyNode(conditionNode, branchNode, sink);
      }

      const consequence = node.childForFieldName('consequence');
      if (consequence !== null) {
        const thenArm = appendChildNode(
          sink,
          branchNode,
          consequence,
          'branch_arm',
          'then',
          { armLabel: 'then' },
        );
        for (const child of consequence.namedChildren) {
          visitCommandBodyNode(child, thenArm, sink);
        }
      }

      const alternative = node.childForFieldName('alternative');
      if (alternative !== null) {
        const elseArm = appendChildNode(
          sink,
          branchNode,
          alternative,
          'branch_arm',
          'else',
          { armLabel: 'else' },
        );
        for (const child of alternative.namedChildren) {
          visitCommandBodyNode(child, elseArm, sink);
        }
      }
      return;
    }

    case 'match_expression': {
      const valueNode = node.childForFieldName('value');
      const valueText =
        valueNode !== null ? normalizeWhitespace(valueNode.text) : undefined;
      const matchNode = appendChildNode(
        sink,
        parent,
        node,
        'branch',
        'match',
        valueText !== undefined && valueText.length > 0
          ? { condition: valueText }
          : undefined,
      );

      if (valueNode !== null) {
        visitCommandBodyNode(valueNode, matchNode, sink);
      }

      const matchBody = node.childForFieldName('body');
      if (matchBody !== null) {
        for (const arm of matchBody.namedChildren) {
          if (arm.type !== 'match_arm') {
            continue;
          }
          const patternNode = arm.childForFieldName('pattern');
          const patternText =
            patternNode !== null ? normalizeWhitespace(patternNode.text) : '';
          const armLabel: BranchArmLabel =
            patternText === '_' ? 'default' : 'case';
          const armSymbol = patternText.length > 0 ? patternText : armLabel;
          const armNode = appendChildNode(
            sink,
            matchNode,
            arm,
            'branch_arm',
            armSymbol,
            {
              armLabel,
              ...(patternText.length > 0 ? { condition: patternText } : {}),
            },
          );
          const armValue = arm.childForFieldName('value');
          if (armValue !== null) {
            visitCommandBodyNode(armValue, armNode, sink);
          }
        }
      }
      return;
    }

    case 'macro_invocation': {
      const macroNode = node.childForFieldName('macro');
      const classified = classifyMacroInvocation(macroNode);
      if (classified !== null) {
        const staticKey = extractMacroMessageLiteral(node);
        const macroCodeNode = appendChildNode(
          sink,
          parent,
          node,
          classified.kind,
          classified.target,
        );
        appendEdge(
          sink,
          macroCodeNode.id,
          node,
          classified.kind === 'log' ? 'log_call' : 'throw',
          classified.target,
          staticKey,
        );
        return;
      }
      break;
    }

    case 'return_expression': {
      if (isReturnErrExpression(node)) {
        const throwNode = appendChildNode(sink, parent, node, 'throw', 'Err');
        appendEdge(sink, throwNode.id, node, 'throw', 'Err', null);
      }
      break;
    }

    case 'function_item':
    case 'closure_expression':
      return;

    default:
      break;
  }

  for (const child of node.namedChildren) {
    visitCommandBodyNode(child, parent, sink);
  }
}

function extractFileCommands(
  relPath: string,
  content: string,
  commitSha: string,
  parser: Parser,
  ids: IdAllocator,
  entryPoints: EntryPoint[],
  nodes: CodeNode[],
  boundaryEdges: BoundaryEdge[],
): void {
  const normalizedSource = normalizeLineEndings(content);
  const tree = parser.parse(normalizedSource);

  const walkContainers = (container: Parser.SyntaxNode): void => {
    const children = container.namedChildren;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child === undefined) {
        continue;
      }

      if (
        child.type === 'function_item' &&
        hasTauriCommandAttribute(children, i)
      ) {
        const nameNode = child.childForFieldName('name');
        const fnName = nameNode !== null ? nameNode.text : 'anonymous';
        const line = child.startPosition.row + 1;
        const endLine = child.endPosition.row + 1;
        const entryId = `ep:ipc_command:${relPath}:${fnName}:${line}`;

        entryPoints.push({
          id: entryId,
          kind: 'ipc_command',
          symbol: fnName,
          label: fnName,
          file: relPath,
          line,
          endLine,
          commitSha,
          astHash: astHashOf(child),
          language: 'rust',
        });

        const sink: CommandExtractionSink = {
          relPath,
          fnName,
          ids,
          nodes: [],
          edges: [],
        };

        const rootNode = appendChildNode(sink, null, child, 'entry', fnName);
        const body = child.childForFieldName('body');
        if (body !== null) {
          for (const stmt of body.namedChildren) {
            visitCommandBodyNode(stmt, rootNode, sink);
          }
        }

        nodes.push(...sink.nodes);
        boundaryEdges.push(...sink.edges);
        continue;
      }

      walkContainers(child);
    }
  };

  walkContainers(tree.rootNode);
}

/**
 * Create the deterministic Rust IPC-boundary language adapter (`tree-sitter-rust`)
 * scoped to `#[tauri::command]` entry points, branches, log macros, panics, and `Err` returns.
 */
export function createTauriRustAdapter(): LanguageAdapter {
  return {
    language: 'rust',
    extract(ctx: AdapterExtractContext): AdapterExtractResult {
      const parser = new TreeSitterParser();
      parser.setLanguage(RustLanguage);

      const rustFiles = ctx.files
        .map(toPosixPath)
        .filter(shouldIncludeRustFile)
        .sort(compareUtf16);

      const ids = new IdAllocator();
      const entryPoints: EntryPoint[] = [];
      const nodes: CodeNode[] = [];
      const boundaryEdges: BoundaryEdge[] = [];

      for (const relPath of rustFiles) {
        const content = ctx.readFile(relPath);
        extractFileCommands(
          relPath,
          content,
          ctx.commitSha,
          parser,
          ids,
          entryPoints,
          nodes,
          boundaryEdges,
        );
      }

      entryPoints.sort((a, b) => compareUtf16(a.id, b.id));
      nodes.sort((a, b) => compareUtf16(a.id, b.id));
      boundaryEdges.sort((a, b) => compareUtf16(a.id, b.id));

      return {
        language: 'rust',
        compilerVersion: COMPILER_VERSION,
        entryPoints,
        nodes,
        boundaryEdges,
        sourceFileCount: rustFiles.length,
      };
    },
  };
}
