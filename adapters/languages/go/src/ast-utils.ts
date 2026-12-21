import { createHash } from 'node:crypto';
import type Parser from 'tree-sitter';
import type { SourceLocation } from '@rewind/core-model';

/** Compare two strings using deterministic UTF-16 code-unit order. */
export function compareUtf16(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** Normalize CRLF line endings to LF for deterministic hashing and parsing. */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** Normalize line endings and collapse internal whitespace into single spaces. */
export function normalizeWhitespace(text: string): string {
  return normalizeLineEndings(text).replace(/\s+/g, ' ').trim();
}

/** Compute canonical `sha256:...` digest of a syntax node's normalized source text. */
export function astHashOf(node: Parser.SyntaxNode): string {
  const hash = createHash('sha256')
    .update(normalizeLineEndings(node.text), 'utf8')
    .digest('hex');
  return `sha256:${hash}`;
}

/** Convert OS path separators to POSIX forward slashes. */
export function toPosixPath(relPath: string): string {
  return relPath.replace(/\\/g, '/');
}

/** Return the POSIX parent directory for a repo-relative path (`'.'` for root). */
export function posixDirname(posixPath: string): string {
  const idx = posixPath.lastIndexOf('/');
  return idx === -1 ? '.' : posixPath.slice(0, idx);
}

/** Return true when `relPath` is an analyzable non-test Go source file. */
export function shouldIncludeGoFile(relPath: string): boolean {
  const posixPath = toPosixPath(relPath);
  if (!posixPath.endsWith('.go') || posixPath.endsWith('_test.go')) {
    return false;
  }
  const segments = posixPath.split('/');
  const dirSegments = segments.slice(0, -1);
  return !dirSegments.some(
    (seg) => seg === 'vendor' || seg === 'testdata' || seg === '.git',
  );
}

/** Convert a tree-sitter syntax node span into a 1-based `SourceLocation`. */
export function toSourceLocation(
  file: string,
  node: Parser.SyntaxNode,
): SourceLocation {
  const startLine = node.startPosition.row + 1;
  const rawEndLine = node.endPosition.row + 1;
  return {
    file,
    line: startLine,
    endLine: rawEndLine >= startLine ? rawEndLine : startLine,
    column: node.startPosition.column + 1,
    endColumn: node.endPosition.column + 1,
  };
}

/** Deterministic allocator guaranteeing globally unique IDs within a CodeMap. */
export class IdAllocator {
  private readonly counts = new Map<string, number>();

  /** Return `baseId` on first call, or `${baseId}#n` on subsequent collisions. */
  allocate(baseId: string): string {
    const prev = this.counts.get(baseId) ?? 0;
    this.counts.set(baseId, prev + 1);
    return prev === 0 ? baseId : `${baseId}#${prev}`;
  }
}

function unescapeGoInterpretedString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch ?? '';
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      out += '\\';
      break;
    }
    i += 1;
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case '\\':
        out += '\\';
        break;
      case '"':
        out += '"';
        break;
      case 'a':
        out += '\x07';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'v':
        out += '\v';
        break;
      default:
        out += next;
        break;
    }
  }
  return out;
}

/** Unwrap parenthesized expressions in Go ASTs. */
export function unwrapParens(node: Parser.SyntaxNode): Parser.SyntaxNode {
  let current = node;
  while (current.type === 'parenthesized_expression') {
    const inner = current.namedChildren[0];
    if (inner === undefined) {
      break;
    }
    current = inner;
  }
  return current;
}

/**
 * Extract a static Go string literal (or pure literal `+` concatenation).
 * Returns `null` for dynamic expressions.
 */
export function extractGoStringLiteral(
  node: Parser.SyntaxNode | null | undefined,
): string | null {
  if (node === null || node === undefined) {
    return null;
  }
  const unwrapped = unwrapParens(node);
  if (unwrapped.type === 'interpreted_string_literal') {
    const normalized = normalizeLineEndings(unwrapped.text);
    const inner =
      normalized.startsWith('"') && normalized.endsWith('"')
        ? normalized.slice(1, -1)
        : normalized;
    return unescapeGoInterpretedString(inner);
  }
  if (unwrapped.type === 'raw_string_literal') {
    const normalized = normalizeLineEndings(unwrapped.text);
    return normalized.startsWith('`') && normalized.endsWith('`')
      ? normalized.slice(1, -1)
      : normalized;
  }
  if (unwrapped.type === 'binary_expression') {
    const left = unwrapped.childForFieldName('left');
    const right = unwrapped.childForFieldName('right');
    const op = unwrapped.children.find((c) => !c.isNamed)?.text;
    if (op === '+') {
      const lVal = extractGoStringLiteral(left);
      const rVal = extractGoStringLiteral(right);
      if (lVal !== null && rVal !== null) {
        return `${lVal}${rVal}`;
      }
    }
  }
  return null;
}

/**
 * Extract a static string literal or leading literal prefix from a string
 * concatenation expression (useful for log message prefixes).
 */
export function extractGoStringPrefix(
  node: Parser.SyntaxNode | null | undefined,
): string | null {
  if (node === null || node === undefined) {
    return null;
  }
  const full = extractGoStringLiteral(node);
  if (full !== null) {
    return full;
  }
  const unwrapped = unwrapParens(node);
  if (unwrapped.type === 'binary_expression') {
    const left = unwrapped.childForFieldName('left');
    const op = unwrapped.children.find((c) => !c.isNamed)?.text;
    if (op === '+') {
      const prefix = extractGoStringPrefix(left);
      if (prefix !== null && prefix.length > 0) {
        return prefix;
      }
    }
  }
  return null;
}

/** Return the arguments list of a `call_expression` node. */
export function getCallArgs(callNode: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const argList = callNode.childForFieldName('arguments');
  if (argList === null) {
    return [];
  }
  return argList.namedChildren;
}

/** Strip pointer prefixes and generic type arguments from a Go type syntax node. */
export function unwrapTypeName(typeNode: Parser.SyntaxNode | null): string | null {
  if (typeNode === null) {
    return null;
  }
  let current = typeNode;
  while (
    current.type === 'pointer_type' ||
    current.type === 'parenthesized_type'
  ) {
    const inner = current.namedChildren[0];
    if (inner === undefined) {
      return null;
    }
    current = inner;
  }
  if (current.type === 'generic_type') {
    const base = current.childForFieldName('type');
    return base !== null ? unwrapTypeName(base) : null;
  }
  if (
    current.type === 'type_identifier' ||
    current.type === 'identifier' ||
    current.type === 'qualified_type'
  ) {
    return normalizeWhitespace(current.text);
  }
  return normalizeWhitespace(current.text);
}

/** Return the base identifier name of a type (dropping any `pkg.` qualifier). */
export function baseTypeName(typeName: string | null): string | null {
  if (typeName === null) {
    return null;
  }
  const stripped = typeName.replace(/^\*+/, '').replace(/\[.*$/, '').trim();
  const dotIdx = stripped.lastIndexOf('.');
  return dotIdx === -1 ? stripped : stripped.slice(dotIdx + 1);
}

export interface ParamBinding {
  readonly name: string | null;
  readonly typeText: string | null;
  readonly typeNode: Parser.SyntaxNode | null;
}

/** Extract parameter bindings from a Go `parameter_list` node. */
export function extractParams(
  paramList: Parser.SyntaxNode | null,
): ParamBinding[] {
  if (paramList === null || paramList.type !== 'parameter_list') {
    return [];
  }
  const bindings: ParamBinding[] = [];
  for (const child of paramList.namedChildren) {
    if (
      child.type !== 'parameter_declaration' &&
      child.type !== 'variadic_parameter_declaration'
    ) {
      continue;
    }
    const typeNode = child.childForFieldName('type');
    const typeText = unwrapTypeName(typeNode);
    const nameNodes = child.childrenForFieldName('name');
    if (nameNodes.length === 0) {
      bindings.push({ name: null, typeText, typeNode });
    } else {
      for (const nameNode of nameNodes) {
        bindings.push({ name: nameNode.text, typeText, typeNode });
      }
    }
  }
  return bindings;
}

/** Extract return type texts from a function/method `result` field. */
export function extractResultTypes(
  resultNode: Parser.SyntaxNode | null,
): string[] {
  if (resultNode === null) {
    return [];
  }
  if (resultNode.type === 'parameter_list') {
    return extractParams(resultNode).map((p) => p.typeText ?? '');
  }
  const single = unwrapTypeName(resultNode);
  return single !== null ? [single] : [];
}

/** Extract Go import alias -> import path mappings from a parsed `source_file`. */
export function extractGoImports(
  rootNode: Parser.SyntaxNode,
): Map<string, string> {
  const imports = new Map<string, string>();
  const visitImportSpec = (spec: Parser.SyntaxNode): void => {
    const pathNode = spec.childForFieldName('path');
    const importPath = extractGoStringLiteral(pathNode);
    if (importPath === null || importPath.length === 0) {
      return;
    }
    const nameNode = spec.childForFieldName('name');
    let alias: string;
    if (nameNode !== null) {
      alias = nameNode.text;
    } else {
      const segments = importPath.split('/');
      alias = segments[segments.length - 1] ?? importPath;
    }
    if (alias !== '_' && alias !== '.') {
      imports.set(alias, importPath);
    }
  };

  for (const child of rootNode.namedChildren) {
    if (child.type !== 'import_declaration') {
      continue;
    }
    for (const sub of child.namedChildren) {
      if (sub.type === 'import_spec') {
        visitImportSpec(sub);
      } else if (sub.type === 'import_spec_list') {
        for (const spec of sub.namedChildren) {
          if (spec.type === 'import_spec') {
            visitImportSpec(spec);
          }
        }
      }
    }
  }
  return imports;
}

/** Join an optional route group prefix with a sub-route path cleanly. */
export function joinRoutePaths(prefix: string, routePath: string): string {
  if (prefix.length === 0) {
    return routePath.length === 0 ? '/' : routePath;
  }
  const cleanPrefix = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  if (routePath.length === 0 || routePath === '/') {
    return cleanPrefix.length === 0 ? '/' : cleanPrefix;
  }
  const cleanPath = routePath.startsWith('/') ? routePath : `/${routePath}`;
  return `${cleanPrefix}${cleanPath}`;
}
