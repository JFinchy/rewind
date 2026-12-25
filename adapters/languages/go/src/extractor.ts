import { createRequire } from 'node:module';
import type Parser from 'tree-sitter';
import type {
  BoundaryEdge,
  BoundaryEdgeKind,
  BranchArmLabel,
  CodeNode,
  CodeNodeKind,
  EntryPoint,
  EntryPointKind,
} from '@rewind/core-model';
import type {
  AdapterExtractContext,
  AdapterExtractResult,
  LanguageAdapter,
} from '@rewind/map-builder';
import {
  astHashOf,
  baseTypeName,
  compareUtf16,
  extractGoImports,
  extractGoStringLiteral,
  extractParams,
  extractResultTypes,
  getCallArgs,
  IdAllocator,
  joinRoutePaths,
  normalizeLineEndings,
  normalizeWhitespace,
  posixDirname,
  shouldIncludeGoFile,
  toPosixPath,
  toSourceLocation,
  unwrapParens,
  unwrapTypeName,
} from './ast-utils.js';
import {
  classifyDbQueryCall,
  classifyFeatureFlagCall,
  classifyGrpcInvokeCall,
  classifyHttpEgressCall,
  classifyHttpRouteCall,
  classifyLogCall,
  classifyThrowCall,
  isGqlgenResolverMethod,
  isGrpcUnaryServerMethod,
  resolveGroupPrefix,
  type RouteRegistration,
} from './classifiers.js';

const require = createRequire(import.meta.url);
const TreeSitterParser = require('tree-sitter') as typeof Parser;
const GoLanguage = require('tree-sitter-go') as Parser.Language;

const COMPILER_VERSION = 'tree-sitter@0.25.1+tree-sitter-go@0.25.0';
const MAX_HELPER_DEPTH = 3;

const GO_BUILTINS: ReadonlySet<string> = new Set([
  'append',
  'cap',
  'clear',
  'close',
  'complex',
  'copy',
  'delete',
  'imag',
  'len',
  'make',
  'max',
  'min',
  'new',
  'panic',
  'print',
  'println',
  'real',
  'recover',
]);

const IGNORED_INTERFACE_TYPES: ReadonlySet<string> = new Set([
  'error',
  'ResponseWriter',
  'Context',
  'Reader',
  'Writer',
  'Closer',
  'ReadCloser',
  'WriteCloser',
]);

interface GoCallableTarget {
  readonly kind: 'function' | 'method' | 'literal';
  readonly key: string;
  readonly name: string;
  readonly receiverType: string | null;
  readonly file: string;
  readonly dir: string;
  readonly packageName: string;
  readonly node: Parser.SyntaxNode;
  readonly body: Parser.SyntaxNode;
  readonly returnTypes: readonly string[];
}

interface IndexedGoFile {
  readonly relPath: string;
  readonly dir: string;
  readonly packageName: string;
  readonly rootNode: Parser.SyntaxNode;
  readonly imports: ReadonlyMap<string, string>;
  readonly functions: ReadonlyMap<string, GoCallableTarget>;
  readonly methodsByReceiver: ReadonlyMap<
    string,
    ReadonlyMap<string, GoCallableTarget>
  >;
  readonly interfaces: ReadonlySet<string>;
  readonly structFieldTypes: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

interface RepoIndex {
  readonly filesByPath: ReadonlyMap<string, IndexedGoFile>;
  readonly filesByDir: ReadonlyMap<string, readonly IndexedGoFile[]>;
  readonly methodsByName: ReadonlyMap<string, readonly GoCallableTarget[]>;
  readonly allInterfaceNames: ReadonlySet<string>;
  readonly allStructNames: ReadonlySet<string>;
}

interface MutableCodeNode {
  readonly id: string;
  readonly kind: CodeNodeKind;
  readonly symbol: string;
  readonly location: CodeNode['location'];
  readonly astHash: string;
  readonly parentId: string | null;
  readonly childrenIds: string[];
  readonly condition?: string;
  readonly armLabel?: BranchArmLabel;
  readonly foldable?: boolean;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
}

interface ExtractionSink {
  readonly entryPointId: string;
  readonly ids: IdAllocator;
  readonly nodes: MutableCodeNode[];
  readonly edges: BoundaryEdge[];
}

interface WalkScope {
  readonly file: IndexedGoFile;
  readonly localVarTypes: Map<string, string>;
  readonly localFuncLiterals: Map<string, GoCallableTarget>;
  readonly localFuncTypedVars: Set<string>;
  readonly localReqUrls: Map<string, string | null>;
  readonly localRestyVars: Set<string>;
  readonly visitedFns: ReadonlySet<string>;
  readonly depth: number;
}

function indexGoFile(
  relPath: string,
  content: string,
  parser: Parser,
): IndexedGoFile {
  const normalized = normalizeLineEndings(content);
  const tree = parser.parse(normalized);
  const rootNode = tree.rootNode;
  const dir = posixDirname(relPath);

  let packageName = '';
  for (const child of rootNode.namedChildren) {
    if (child.type === 'package_clause') {
      const pkgIdent = child.namedChildren[0];
      if (pkgIdent !== undefined) {
        packageName = pkgIdent.text;
      }
      break;
    }
  }

  const imports = extractGoImports(rootNode);
  const functions = new Map<string, GoCallableTarget>();
  const methodsByReceiver = new Map<string, Map<string, GoCallableTarget>>();
  const interfaces = new Set<string>();
  const structFieldTypes = new Map<string, Map<string, string>>();

  for (const child of rootNode.namedChildren) {
    if (child.type === 'function_declaration') {
      const nameNode = child.childForFieldName('name');
      const body = child.childForFieldName('body');
      if (nameNode !== null && body !== null) {
        const line = child.startPosition.row + 1;
        functions.set(nameNode.text, {
          kind: 'function',
          key: `${relPath}:${nameNode.text}:${line}`,
          name: nameNode.text,
          receiverType: null,
          file: relPath,
          dir,
          packageName,
          node: child,
          body,
          returnTypes: extractResultTypes(child.childForFieldName('result')),
        });
      }
    } else if (child.type === 'method_declaration') {
      const nameNode = child.childForFieldName('name');
      const body = child.childForFieldName('body');
      const recvParams = extractParams(child.childForFieldName('receiver'));
      const recvBase = baseTypeName(recvParams[0]?.typeText ?? null);
      if (nameNode !== null && body !== null && recvBase !== null) {
        const line = child.startPosition.row + 1;
        let map = methodsByReceiver.get(recvBase);
        if (map === undefined) {
          map = new Map<string, GoCallableTarget>();
          methodsByReceiver.set(recvBase, map);
        }
        map.set(nameNode.text, {
          kind: 'method',
          key: `${relPath}:${recvBase}.${nameNode.text}:${line}`,
          name: nameNode.text,
          receiverType: recvBase,
          file: relPath,
          dir,
          packageName,
          node: child,
          body,
          returnTypes: extractResultTypes(child.childForFieldName('result')),
        });
      }
    } else if (child.type === 'type_declaration') {
      for (const spec of child.namedChildren) {
        if (spec.type !== 'type_spec') {
          continue;
        }
        const typeNameNode = spec.childForFieldName('name');
        const typeValNode = spec.childForFieldName('type');
        if (typeNameNode === null || typeValNode === null) {
          continue;
        }
        const typeName = typeNameNode.text;
        if (typeValNode.type === 'interface_type') {
          interfaces.add(typeName);
        } else if (typeValNode.type === 'struct_type') {
          const fieldMap = new Map<string, string>();
          const fieldList = typeValNode.namedChildren.find(
            (n) => n.type === 'field_declaration_list',
          );
          if (fieldList !== undefined) {
            for (const fieldDecl of fieldList.namedChildren) {
              if (fieldDecl.type !== 'field_declaration') {
                continue;
              }
              const fType = unwrapTypeName(fieldDecl.childForFieldName('type'));
              if (fType === null) {
                continue;
              }
              const fNames = fieldDecl.childrenForFieldName('name');
              if (fNames.length === 0) {
                // Embedded field
                const embeddedBase = baseTypeName(fType);
                if (embeddedBase !== null) {
                  fieldMap.set(embeddedBase, fType);
                }
              } else {
                for (const fn of fNames) {
                  fieldMap.set(fn.text, fType);
                }
              }
            }
          }
          structFieldTypes.set(typeName, fieldMap);
        }
      }
    }
  }

  return {
    relPath,
    dir,
    packageName,
    rootNode,
    imports,
    functions,
    methodsByReceiver,
    interfaces,
    structFieldTypes,
  };
}

function buildRepoIndex(indexedFiles: readonly IndexedGoFile[]): RepoIndex {
  const filesByPath = new Map<string, IndexedGoFile>();
  const filesByDir = new Map<string, IndexedGoFile[]>();
  const methodsByName = new Map<string, GoCallableTarget[]>();
  const allInterfaceNames = new Set<string>();
  const allStructNames = new Set<string>();

  for (const file of indexedFiles) {
    filesByPath.set(file.relPath, file);
    const dirList = filesByDir.get(file.dir);
    if (dirList !== undefined) {
      dirList.push(file);
    } else {
      filesByDir.set(file.dir, [file]);
    }
    for (const iface of file.interfaces) {
      allInterfaceNames.add(iface);
    }
    for (const structName of file.structFieldTypes.keys()) {
      allStructNames.add(structName);
    }
    for (const methodMap of file.methodsByReceiver.values()) {
      for (const target of methodMap.values()) {
        const list = methodsByName.get(target.name);
        if (list !== undefined) {
          list.push(target);
        } else {
          methodsByName.set(target.name, [target]);
        }
      }
    }
  }

  return {
    filesByPath,
    filesByDir,
    methodsByName,
    allInterfaceNames,
    allStructNames,
  };
}

function matchDirsForImportPath(
  importPath: string,
  repo: RepoIndex,
): string[] {
  const candidateDirs: string[] = [];
  for (const dir of repo.filesByDir.keys()) {
    if (
      dir === importPath ||
      (dir !== '.' && importPath.endsWith(`/${dir}`))
    ) {
      candidateDirs.push(dir);
    }
  }
  if (candidateDirs.length === 0) {
    const lastSeg = importPath.split('/').pop() ?? '';
    for (const [dir, files] of repo.filesByDir.entries()) {
      const matchesPkg = files.some((f) => f.packageName === lastSeg);
      if (matchesPkg && (dir === lastSeg || dir.endsWith(`/${lastSeg}`))) {
        candidateDirs.push(dir);
      }
    }
  }
  candidateDirs.sort((a, b) => {
    if (b.length !== a.length) {
      return b.length - a.length;
    }
    return compareUtf16(a, b);
  });
  return candidateDirs;
}

function resolveImportedPackageFiles(
  importer: IndexedGoFile,
  pkgAlias: string,
  repo: RepoIndex,
): readonly IndexedGoFile[] {
  const directImportPath = importer.imports.get(pkgAlias);
  if (directImportPath !== undefined) {
    const dirs = matchDirsForImportPath(directImportPath, repo);
    const bestDir = dirs[0];
    if (bestDir !== undefined) {
      return repo.filesByDir.get(bestDir) ?? [];
    }
  }
  // In Go, an unaliased import uses the target directory's `package <name>`,
  // which can differ from the directory basename (e.g. internal/grpc -> package grpcapi).
  for (const importPath of importer.imports.values()) {
    const dirs = matchDirsForImportPath(importPath, repo);
    for (const dir of dirs) {
      const files = repo.filesByDir.get(dir) ?? [];
      if (files.some((f) => f.packageName === pkgAlias)) {
        return files;
      }
    }
  }
  return [];
}

function findPackageFunction(
  files: readonly IndexedGoFile[],
  fnName: string,
): GoCallableTarget | null {
  for (const f of files) {
    const found = f.functions.get(fnName);
    if (found !== undefined) {
      return found;
    }
  }
  return null;
}

function findReceiverMethod(
  files: readonly IndexedGoFile[],
  typeName: string,
  methodName: string,
): GoCallableTarget | null {
  for (const f of files) {
    const found = f.methodsByReceiver.get(typeName)?.get(methodName);
    if (found !== undefined) {
      return found;
    }
  }
  return null;
}

function resolveExpressionType(
  expr: Parser.SyntaxNode,
  scope: WalkScope,
  repo: RepoIndex,
): string | null {
  const unwrapped = unwrapParens(expr);
  if (unwrapped.type === 'identifier') {
    return scope.localVarTypes.get(unwrapped.text) ?? null;
  }
  if (unwrapped.type === 'unary_expression') {
    const op = unwrapped.children.find((c) => !c.isNamed)?.text;
    const operand = unwrapped.childForFieldName('operand');
    if (op === '&' && operand !== null) {
      return resolveExpressionType(operand, scope, repo);
    }
  }
  if (unwrapped.type === 'composite_literal') {
    return unwrapTypeName(unwrapped.childForFieldName('type'));
  }
  if (unwrapped.type === 'selector_expression') {
    const operand = unwrapped.childForFieldName('operand');
    const field = unwrapped.childForFieldName('field');
    if (operand !== null && field !== null) {
      const parentType = resolveExpressionType(operand, scope, repo);
      const baseParent = baseTypeName(parentType);
      if (baseParent !== null) {
        const samePkgFiles = repo.filesByDir.get(scope.file.dir) ?? [scope.file];
        for (const f of samePkgFiles) {
          const fieldType = f.structFieldTypes.get(baseParent)?.get(field.text);
          if (fieldType !== undefined) {
            return fieldType;
          }
        }
        const candidateFiles = new Map<string, IndexedGoFile>();
        if (parentType !== null && parentType.includes('.')) {
          const pkgAlias = parentType.split('.')[0] ?? '';
          for (const f of resolveImportedPackageFiles(scope.file, pkgAlias, repo)) {
            candidateFiles.set(f.relPath, f);
          }
        } else {
          for (const alias of scope.file.imports.keys()) {
            for (const f of resolveImportedPackageFiles(scope.file, alias, repo)) {
              candidateFiles.set(f.relPath, f);
            }
          }
        }
        const matches: string[] = [];
        for (const f of candidateFiles.values()) {
          const fieldType = f.structFieldTypes.get(baseParent)?.get(field.text);
          if (fieldType !== undefined) {
            matches.push(fieldType);
          }
        }
        if (matches.length === 1) {
          return matches[0] ?? null;
        }
        return null;
      }
    }
  }
  if (unwrapped.type === 'call_expression') {
    const fn = unwrapped.childForFieldName('function');
    if (fn !== null) {
      const target = resolveCallableExpr(fn, scope, repo);
      if (target !== null && target.returnTypes[0] !== undefined) {
        return target.returnTypes[0];
      }
    }
  }
  return null;
}

function resolveCallableExpr(
  expr: Parser.SyntaxNode,
  scope: WalkScope,
  repo: RepoIndex,
): GoCallableTarget | null {
  const unwrapped = unwrapParens(expr);

  // 1. Inline func literal
  if (unwrapped.type === 'func_literal') {
    const body = unwrapped.childForFieldName('body');
    if (body === null) {
      return null;
    }
    const line = unwrapped.startPosition.row + 1;
    return {
      kind: 'literal',
      key: `${scope.file.relPath}:literal:${line}:${unwrapped.startPosition.column + 1}`,
      name: 'anonymous',
      receiverType: null,
      file: scope.file.relPath,
      dir: scope.file.dir,
      packageName: scope.file.packageName,
      node: unwrapped,
      body,
      returnTypes: extractResultTypes(unwrapped.childForFieldName('result')),
    };
  }

  // 2. Local identifier or same-package function
  if (unwrapped.type === 'identifier') {
    const localLit = scope.localFuncLiterals.get(unwrapped.text);
    if (localLit !== undefined) {
      return localLit;
    }
    const samePkgFiles = repo.filesByDir.get(scope.file.dir) ?? [scope.file];
    return findPackageFunction(samePkgFiles, unwrapped.text);
  }

  // 3. Qualified selector: pkg.Func OR recv.Method
  if (unwrapped.type === 'selector_expression') {
    const operand = unwrapped.childForFieldName('operand');
    const field = unwrapped.childForFieldName('field');
    if (operand === null || field === null) {
      return null;
    }
    const memberName = field.text;

    if (operand.type === 'identifier') {
      // 3a. Imported package function: handlers.GetUser
      const pkgFiles = resolveImportedPackageFiles(
        scope.file,
        operand.text,
        repo,
      );
      if (pkgFiles.length > 0) {
        const pkgFn = findPackageFunction(pkgFiles, memberName);
        if (pkgFn !== null) {
          return pkgFn;
        }
      }
    }

    // 3b. Receiver expression with known type (local var, param, struct field, constructor)
    const recvType = resolveExpressionType(operand, scope, repo);
    const recvBase = baseTypeName(recvType);
    if (recvBase !== null) {
      const samePkgFiles = repo.filesByDir.get(scope.file.dir) ?? [scope.file];
      const samePkgMethod = findReceiverMethod(
        samePkgFiles,
        recvBase,
        memberName,
      );
      if (samePkgMethod !== null) {
        return samePkgMethod;
      }
      if (recvType !== null && recvType.includes('.')) {
        const pkgAlias = recvType.split('.')[0] ?? '';
        const importedFiles = resolveImportedPackageFiles(
          scope.file,
          pkgAlias,
          repo,
        );
        const importedMethod = findReceiverMethod(
          importedFiles,
          recvBase,
          memberName,
        );
        if (importedMethod !== null) {
          return importedMethod;
        }
      }
      const allMatches = (repo.methodsByName.get(memberName) ?? []).filter(
        (m) => m.receiverType === recvBase,
      );
      if (allMatches.length === 1) {
        return allMatches[0] ?? null;
      }
      return null;
    }
  }

  return null;
}

function createFunctionScope(
  target: GoCallableTarget,
  repo: RepoIndex,
  visitedFns: ReadonlySet<string>,
  depth: number,
): WalkScope {
  const file =
    repo.filesByPath.get(target.file) ??
    ({
      relPath: target.file,
      dir: target.dir,
      packageName: target.packageName,
      rootNode: target.node,
      imports: new Map<string, string>(),
      functions: new Map<string, GoCallableTarget>(),
      methodsByReceiver: new Map(),
      interfaces: new Set<string>(),
      structFieldTypes: new Map(),
    } satisfies IndexedGoFile);

  const localVarTypes = new Map<string, string>();
  const localFuncTypedVars = new Set<string>();

  const registerBindings = (paramList: Parser.SyntaxNode | null): void => {
    for (const p of extractParams(paramList)) {
      if (p.name !== null && p.typeText !== null) {
        localVarTypes.set(p.name, p.typeText);
        if (p.typeNode?.type === 'function_type') {
          localFuncTypedVars.add(p.name);
        }
      }
    }
  };

  if (target.node.type === 'method_declaration') {
    registerBindings(target.node.childForFieldName('receiver'));
  }
  registerBindings(target.node.childForFieldName('parameters'));

  return {
    file,
    localVarTypes,
    localFuncLiterals: new Map<string, GoCallableTarget>(),
    localFuncTypedVars,
    localReqUrls: new Map<string, string | null>(),
    localRestyVars: new Set<string>(),
    visitedFns,
    depth,
  };
}

function cloneScopeForBlock(parent: WalkScope): WalkScope {
  return {
    file: parent.file,
    localVarTypes: new Map(parent.localVarTypes),
    localFuncLiterals: new Map(parent.localFuncLiterals),
    localFuncTypedVars: new Set(parent.localFuncTypedVars),
    localReqUrls: new Map(parent.localReqUrls),
    localRestyVars: new Set(parent.localRestyVars),
    visitedFns: parent.visitedFns,
    depth: parent.depth,
  };
}

function appendNode(
  sink: ExtractionSink,
  parent: MutableCodeNode | null,
  astNode: Parser.SyntaxNode,
  file: string,
  kind: CodeNodeKind,
  symbol: string,
  options?: {
    readonly condition?: string;
    readonly armLabel?: BranchArmLabel;
    readonly foldable?: boolean;
    readonly resolved?: boolean;
    readonly unresolvedReason?: string;
  },
): MutableCodeNode {
  const line = astNode.startPosition.row + 1;
  const col = astNode.startPosition.column + 1;
  const suffix =
    options?.armLabel !== undefined ? `${kind}:${options.armLabel}` : kind;
  const baseId =
    parent === null
      ? `${sink.entryPointId}#entry`
      : `node:go:${sink.entryPointId}:${file}:${line}:${col}:${suffix}`;
  const id = sink.ids.allocate(baseId);
  const safeSymbol = symbol.length > 0 ? symbol : kind;

  const created: MutableCodeNode = {
    id,
    kind,
    symbol: safeSymbol,
    location: toSourceLocation(file, astNode),
    astHash: astHashOf(astNode),
    parentId: parent !== null ? parent.id : null,
    childrenIds: [],
    resolved: options?.resolved ?? true,
    ...(options?.condition !== undefined && options.condition.length > 0
      ? { condition: options.condition }
      : {}),
    ...(options?.armLabel !== undefined ? { armLabel: options.armLabel } : {}),
    ...(options?.foldable !== undefined ? { foldable: options.foldable } : {}),
    ...(options?.unresolvedReason !== undefined
      ? { unresolvedReason: options.unresolvedReason }
      : {}),
  };

  sink.nodes.push(created);
  if (parent !== null) {
    parent.childrenIds.push(created.id);
  }
  return created;
}

function appendEdge(
  sink: ExtractionSink,
  sourceNodeId: string,
  astNode: Parser.SyntaxNode,
  file: string,
  kind: BoundaryEdgeKind,
  target: string,
  staticKey: string | null,
  resolved: boolean,
  unresolvedReason?: string,
): void {
  const line = astNode.startPosition.row + 1;
  const col = astNode.startPosition.column + 1;
  const id = sink.ids.allocate(
    `edge:go:${sink.entryPointId}:${file}:${line}:${col}:${kind}`,
  );
  sink.edges.push({
    id,
    kind,
    sourceNodeId,
    target,
    staticKey,
    resolved,
    location: toSourceLocation(file, astNode),
    ...(unresolvedReason !== undefined ? { unresolvedReason } : {}),
  });
}

function trackVarAssignment(
  lhsNames: readonly string[],
  rhsExpr: Parser.SyntaxNode | undefined,
  scope: WalkScope,
  repo: RepoIndex,
): void {
  const varName = lhsNames[0];
  if (varName === undefined || varName === '_' || rhsExpr === undefined) {
    return;
  }
  const unwrapped = unwrapParens(rhsExpr);
  if (unwrapped.type === 'func_literal') {
    const target = resolveCallableExpr(unwrapped, scope, repo);
    if (target !== null) {
      scope.localFuncLiterals.set(varName, target);
    }
    return;
  }
  const inferredType = resolveExpressionType(unwrapped, scope, repo);
  if (inferredType !== null) {
    scope.localVarTypes.set(varName, inferredType);
  }
  if (unwrapped.type === 'call_expression') {
    const fn = unwrapped.childForFieldName('function');
    if (fn !== null && fn.type === 'selector_expression') {
      const recv = fn.childForFieldName('operand')?.text ?? '';
      const method = fn.childForFieldName('field')?.text ?? '';
      const args = getCallArgs(unwrapped);
      if (
        recv === 'http' &&
        (method === 'NewRequest' || method === 'NewRequestWithContext')
      ) {
        const urlArg = method === 'NewRequest' ? args[1] : args[2];
        scope.localReqUrls.set(varName, extractGoStringLiteral(urlArg));
      }
      if (
        (recv === 'resty' && method === 'New') ||
        method === 'R' ||
        scope.localRestyVars.has(recv)
      ) {
        scope.localRestyVars.add(varName);
      }
    }
  }
}

function classifyUnresolvedDynamicCall(
  callNode: Parser.SyntaxNode,
  scope: WalkScope,
  repo: RepoIndex,
): string | null {
  const fnNode = callNode.childForFieldName('function');
  if (fnNode === null) {
    return null;
  }
  const unwrappedFn = unwrapParens(fnNode);

  if (
    unwrappedFn.type === 'index_expression' ||
    unwrappedFn.type === 'type_assertion_expression' ||
    unwrappedFn.type === 'call_expression'
  ) {
    return 'Dynamic indirect function call';
  }

  if (
    unwrappedFn.type === 'identifier' &&
    scope.localFuncTypedVars.has(unwrappedFn.text) &&
    !scope.localFuncLiterals.has(unwrappedFn.text)
  ) {
    return 'Dynamic indirect function call';
  }

  if (unwrappedFn.type === 'selector_expression') {
    const operand = unwrappedFn.childForFieldName('operand');
    if (operand !== null) {
      const recvType = resolveExpressionType(operand, scope, repo);
      const base = baseTypeName(recvType);
      if (
        base !== null &&
        !IGNORED_INTERFACE_TYPES.has(base) &&
        (repo.allInterfaceNames.has(base) ||
          base === 'any' ||
          base === 'interface{}')
      ) {
        return 'Dynamic interface method call';
      }
    }
  }

  return null;
}

function walkExpr(
  expr: Parser.SyntaxNode,
  parent: MutableCodeNode,
  scope: WalkScope,
  repo: RepoIndex,
  sink: ExtractionSink,
): void {
  const unwrapped = unwrapParens(expr);

  if (unwrapped.type === 'func_literal') {
    const body = unwrapped.childForFieldName('body');
    if (body !== null) {
      const fnScope = cloneScopeForBlock(scope);
      for (const p of extractParams(unwrapped.childForFieldName('parameters'))) {
        if (p.name !== null && p.typeText !== null) {
          fnScope.localVarTypes.set(p.name, p.typeText);
          if (p.typeNode?.type === 'function_type') {
            fnScope.localFuncTypedVars.add(p.name);
          }
        }
      }
      walkBlock(body, parent, fnScope, repo, sink);
    }
    return;
  }

  if (unwrapped.type === 'call_expression') {
    const fnNode = unwrapped.childForFieldName('function');
    const args = getCallArgs(unwrapped);
    const file = scope.file.relPath;

    // 1. feature_flag
    const flagHit = classifyFeatureFlagCall(unwrapped, scope.localVarTypes);
    if (flagHit !== null) {
      const flagNode = appendNode(sink, parent, unwrapped, file, 'flag', flagHit.target, {
        resolved: flagHit.resolved,
        ...(flagHit.unresolvedReason !== undefined
          ? { unresolvedReason: flagHit.unresolvedReason }
          : {}),
      });
      appendEdge(
        sink,
        flagNode.id,
        unwrapped,
        file,
        'feature_flag',
        flagHit.target,
        flagHit.staticKey,
        flagHit.resolved,
        flagHit.unresolvedReason,
      );
      for (const arg of args) {
        walkExpr(arg, flagNode, scope, repo, sink);
      }
      return;
    }

    // 2. throw (panic / errors.New / fmt.Errorf / status.Error*)
    const throwHit = classifyThrowCall(unwrapped);
    if (throwHit !== null) {
      const throwNode = appendNode(
        sink,
        parent,
        unwrapped,
        file,
        'throw',
        throwHit.target,
      );
      appendEdge(
        sink,
        throwNode.id,
        unwrapped,
        file,
        'throw',
        throwHit.target,
        throwHit.staticKey,
        true,
      );
      for (const arg of args) {
        walkExpr(arg, throwNode, scope, repo, sink);
      }
      return;
    }

    // 3. log_call
    const logHit = classifyLogCall(unwrapped, scope.localVarTypes);
    if (logHit !== null) {
      const logNode = appendNode(
        sink,
        parent,
        unwrapped,
        file,
        'log',
        logHit.target,
      );
      appendEdge(
        sink,
        logNode.id,
        unwrapped,
        file,
        'log_call',
        logHit.target,
        logHit.staticKey,
        true,
      );
      for (const arg of args) {
        walkExpr(arg, logNode, scope, repo, sink);
      }
      return;
    }

    // 4. http_egress
    const httpHit = classifyHttpEgressCall(
      unwrapped,
      scope.localReqUrls,
      scope.localRestyVars,
    );
    if (httpHit !== null) {
      const calleeText =
        fnNode !== null ? normalizeWhitespace(fnNode.text) : httpHit.target;
      const node = appendNode(
        sink,
        parent,
        unwrapped,
        file,
        httpHit.resolved ? 'call' : 'unresolved',
        calleeText,
        {
          resolved: httpHit.resolved,
          ...(httpHit.unresolvedReason !== undefined
            ? { unresolvedReason: httpHit.unresolvedReason }
            : {}),
        },
      );
      appendEdge(
        sink,
        node.id,
        unwrapped,
        file,
        'http_egress',
        httpHit.target,
        httpHit.staticKey,
        httpHit.resolved,
        httpHit.unresolvedReason,
      );
      for (const arg of args) {
        walkExpr(arg, node, scope, repo, sink);
      }
      return;
    }

    // 5. db_query
    const dbHit = classifyDbQueryCall(unwrapped, scope.localVarTypes);
    if (dbHit !== null) {
      const node = appendNode(
        sink,
        parent,
        unwrapped,
        file,
        dbHit.resolved ? 'call' : 'unresolved',
        dbHit.target,
        {
          resolved: dbHit.resolved,
          ...(dbHit.unresolvedReason !== undefined
            ? { unresolvedReason: dbHit.unresolvedReason }
            : {}),
        },
      );
      appendEdge(
        sink,
        node.id,
        unwrapped,
        file,
        'db_query',
        dbHit.target,
        dbHit.staticKey,
        dbHit.resolved,
        dbHit.unresolvedReason,
      );
      for (const arg of args) {
        walkExpr(arg, node, scope, repo, sink);
      }
      return;
    }

    // 6. Intra-repo helper when receiver type resolves to a local repo struct (runs before heuristic gRPC invoke)
    const walkHelperTarget = (target: GoCallableTarget): void => {
      if (
        scope.depth < MAX_HELPER_DEPTH &&
        !scope.visitedFns.has(target.key)
      ) {
        const serviceNode = appendNode(
          sink,
          parent,
          target.node,
          target.file,
          'service',
          target.name,
          { foldable: true, resolved: true },
        );
        const nextVisited = new Set(scope.visitedFns);
        nextVisited.add(target.key);
        const helperScope = createFunctionScope(
          target,
          repo,
          nextVisited,
          scope.depth + 1,
        );
        walkBlock(target.body, serviceNode, helperScope, repo, sink);
      } else {
        appendNode(sink, parent, unwrapped, file, 'call', target.name);
      }
      for (const arg of args) {
        walkExpr(arg, parent, scope, repo, sink);
      }
    };

    if (fnNode !== null && fnNode.type === 'selector_expression') {
      const recvOperand = fnNode.childForFieldName('operand');
      const recvType =
        recvOperand !== null
          ? resolveExpressionType(recvOperand, scope, repo)
          : null;
      const recvBase = baseTypeName(recvType);
      if (recvBase !== null && repo.allStructNames.has(recvBase)) {
        const localStructTarget = resolveCallableExpr(fnNode, scope, repo);
        if (localStructTarget !== null) {
          walkHelperTarget(localStructTarget);
          return;
        }
      }
    }

    // 7. ipc_invoke (gRPC client calls)
    const grpcHit = classifyGrpcInvokeCall(
      unwrapped,
      scope.localVarTypes,
      scope.file.imports,
    );
    if (grpcHit !== null) {
      const callNode = appendNode(
        sink,
        parent,
        unwrapped,
        file,
        'call',
        grpcHit.target,
      );
      appendEdge(
        sink,
        callNode.id,
        unwrapped,
        file,
        'ipc_invoke',
        grpcHit.target,
        grpcHit.staticKey,
        true,
      );
      for (const arg of args) {
        walkExpr(arg, callNode, scope, repo, sink);
      }
      return;
    }

    // 8. Intra-repo helper / service call
    if (
      fnNode !== null &&
      !(fnNode.type === 'identifier' && GO_BUILTINS.has(fnNode.text))
    ) {
      const target = resolveCallableExpr(fnNode, scope, repo);
      if (target !== null) {
        walkHelperTarget(target);
        return;
      }
    }

    // 8. Dynamic indirect or interface call (unresolved)
    const unresolvedReason = classifyUnresolvedDynamicCall(
      unwrapped,
      scope,
      repo,
    );
    if (unresolvedReason !== null && fnNode !== null) {
      const unresNode = appendNode(
        sink,
        parent,
        unwrapped,
        file,
        'unresolved',
        normalizeWhitespace(fnNode.text).slice(0, 120),
        {
          resolved: false,
          unresolvedReason,
        },
      );
      for (const arg of args) {
        walkExpr(arg, unresNode, scope, repo, sink);
      }
      return;
    }

    // 9. Generic / stdlib / third-party call: walk callee operand & arguments
    if (fnNode !== null) {
      walkExpr(fnNode, parent, scope, repo, sink);
    }
    for (const arg of args) {
      walkExpr(arg, parent, scope, repo, sink);
    }
    return;
  }

  for (const child of unwrapped.namedChildren) {
    walkExpr(child, parent, scope, repo, sink);
  }
}

function walkStmt(
  stmt: Parser.SyntaxNode,
  parent: MutableCodeNode,
  scope: WalkScope,
  repo: RepoIndex,
  sink: ExtractionSink,
): void {
  const file = scope.file.relPath;

  switch (stmt.type) {
    case 'block': {
      walkBlock(stmt, parent, cloneScopeForBlock(scope), repo, sink);
      return;
    }

    case 'statement_list': {
      for (const child of stmt.namedChildren) {
        walkStmt(child, parent, scope, repo, sink);
      }
      return;
    }

    case 'if_statement': {
      const initNode = stmt.childForFieldName('initializer');
      const condNode = stmt.childForFieldName('condition');
      const condParts: string[] = [];
      if (initNode !== null) {
        condParts.push(normalizeWhitespace(initNode.text));
      }
      if (condNode !== null) {
        condParts.push(normalizeWhitespace(condNode.text));
      }
      const condText = condParts.join('; ');
      const branchNode = appendNode(sink, parent, stmt, file, 'branch', 'if', {
        condition: condText,
      });

      const ifScope = cloneScopeForBlock(scope);
      if (initNode !== null) {
        walkStmt(initNode, branchNode, ifScope, repo, sink);
      }
      if (condNode !== null) {
        walkExpr(condNode, branchNode, ifScope, repo, sink);
      }

      const consequence = stmt.childForFieldName('consequence');
      if (consequence !== null) {
        const thenArm = appendNode(
          sink,
          branchNode,
          consequence,
          file,
          'branch_arm',
          'then',
          { armLabel: 'then' },
        );
        walkStmt(consequence, thenArm, ifScope, repo, sink);
      }

      const alternative = stmt.childForFieldName('alternative');
      if (alternative !== null) {
        const elseArm = appendNode(
          sink,
          branchNode,
          alternative,
          file,
          'branch_arm',
          'else',
          { armLabel: 'else' },
        );
        walkStmt(alternative, elseArm, ifScope, repo, sink);
      }
      return;
    }

    case 'expression_switch_statement':
    case 'type_switch_statement': {
      const initNode = stmt.childForFieldName('initializer');
      const valNode = stmt.childForFieldName('value');
      const condParts: string[] = [];
      if (initNode !== null) {
        condParts.push(normalizeWhitespace(initNode.text));
      }
      if (valNode !== null) {
        condParts.push(normalizeWhitespace(valNode.text));
      }
      const switchNode = appendNode(
        sink,
        parent,
        stmt,
        file,
        'branch',
        'switch',
        {
          condition: condParts.length > 0 ? condParts.join('; ') : 'switch',
        },
      );
      const switchScope = cloneScopeForBlock(scope);
      if (initNode !== null) {
        walkStmt(initNode, switchNode, switchScope, repo, sink);
      }
      if (valNode !== null) {
        walkExpr(valNode, switchNode, switchScope, repo, sink);
      }

      for (const child of stmt.namedChildren) {
        if (child.type === 'expression_case' || child.type === 'type_case') {
          const caseVal =
            child.type === 'expression_case'
              ? child.childForFieldName('value')
              : child.childForFieldName('type');
          const caseCond =
            caseVal !== null ? normalizeWhitespace(caseVal.text) : 'case';
          const armNode = appendNode(
            sink,
            switchNode,
            child,
            file,
            'branch_arm',
            'case',
            { armLabel: 'case', condition: caseCond },
          );
          for (const sub of child.namedChildren) {
            if (sub === caseVal) {
              continue;
            }
            walkStmt(sub, armNode, cloneScopeForBlock(switchScope), repo, sink);
          }
        } else if (child.type === 'default_case') {
          const armNode = appendNode(
            sink,
            switchNode,
            child,
            file,
            'branch_arm',
            'default',
            { armLabel: 'default' },
          );
          for (const sub of child.namedChildren) {
            walkStmt(sub, armNode, cloneScopeForBlock(switchScope), repo, sink);
          }
        }
      }
      return;
    }

    case 'select_statement': {
      const selectNode = appendNode(
        sink,
        parent,
        stmt,
        file,
        'branch',
        'select',
        { condition: 'select' },
      );
      for (const child of stmt.namedChildren) {
        if (child.type === 'communication_case') {
          const comm = child.childForFieldName('communication');
          const cond = comm !== null ? normalizeWhitespace(comm.text) : 'case';
          const armNode = appendNode(
            sink,
            selectNode,
            child,
            file,
            'branch_arm',
            'case',
            { armLabel: 'case', condition: cond },
          );
          if (comm !== null) {
            walkStmt(comm, armNode, scope, repo, sink);
          }
          for (const sub of child.namedChildren) {
            if (sub === comm) {
              continue;
            }
            walkStmt(sub, armNode, cloneScopeForBlock(scope), repo, sink);
          }
        } else if (child.type === 'default_case') {
          const armNode = appendNode(
            sink,
            selectNode,
            child,
            file,
            'branch_arm',
            'default',
            { armLabel: 'default' },
          );
          for (const sub of child.namedChildren) {
            walkStmt(sub, armNode, cloneScopeForBlock(scope), repo, sink);
          }
        }
      }
      return;
    }

    case 'for_statement': {
      const body = stmt.childForFieldName('body');
      const headerNodes = stmt.namedChildren.filter((c) => c !== body);
      const condText =
        headerNodes.length > 0
          ? headerNodes.map((n) => normalizeWhitespace(n.text)).join(' ')
          : 'for';
      const forNode = appendNode(sink, parent, stmt, file, 'branch', 'for', {
        condition: condText,
      });
      const forScope = cloneScopeForBlock(scope);
      for (const header of headerNodes) {
        if (header.type === 'for_clause' || header.type === 'range_clause') {
          walkStmt(header, forNode, forScope, repo, sink);
        } else {
          walkExpr(header, forNode, forScope, repo, sink);
        }
      }
      if (body !== null) {
        const loopArm = appendNode(
          sink,
          forNode,
          body,
          file,
          'branch_arm',
          'then',
          { armLabel: 'then' },
        );
        walkStmt(body, loopArm, forScope, repo, sink);
      }
      return;
    }

    case 'for_clause': {
      const init = stmt.childForFieldName('initializer');
      const cond = stmt.childForFieldName('condition');
      const update = stmt.childForFieldName('update');
      if (init !== null) {
        walkStmt(init, parent, scope, repo, sink);
      }
      if (cond !== null) {
        walkExpr(cond, parent, scope, repo, sink);
      }
      if (update !== null) {
        walkStmt(update, parent, scope, repo, sink);
      }
      return;
    }

    case 'range_clause': {
      const right = stmt.childForFieldName('right');
      if (right !== null) {
        walkExpr(right, parent, scope, repo, sink);
      }
      return;
    }

    case 'defer_statement': {
      const deferNode = appendNode(sink, parent, stmt, file, 'call', 'defer');
      for (const child of stmt.namedChildren) {
        walkExpr(child, deferNode, scope, repo, sink);
      }
      return;
    }

    case 'go_statement': {
      const goNode = appendNode(sink, parent, stmt, file, 'call', 'go');
      for (const child of stmt.namedChildren) {
        walkExpr(child, goNode, scope, repo, sink);
      }
      return;
    }

    case 'return_statement': {
      const retNode = appendNode(sink, parent, stmt, file, 'return', 'return');
      for (const child of stmt.namedChildren) {
        walkExpr(child, retNode, scope, repo, sink);
      }
      return;
    }

    case 'short_var_declaration':
    case 'assignment_statement': {
      const left = stmt.childForFieldName('left');
      const right = stmt.childForFieldName('right');
      const lhsNames =
        left !== null
          ? left.namedChildren.map((n) => n.text)
          : [];
      const rhsExprs = right !== null ? right.namedChildren : [];
      if (rhsExprs.length === 1) {
        trackVarAssignment(lhsNames, rhsExprs[0], scope, repo);
      } else {
        for (let i = 0; i < lhsNames.length; i += 1) {
          const name = lhsNames[i];
          if (name !== undefined) {
            trackVarAssignment([name], rhsExprs[i], scope, repo);
          }
        }
      }
      for (let i = 0; i < rhsExprs.length; i += 1) {
        const rhs = rhsExprs[i];
        if (rhs === undefined) {
          continue;
        }
        const assignedName = rhsExprs.length === 1 ? lhsNames[0] : lhsNames[i];
        if (
          unwrapParens(rhs).type === 'func_literal' &&
          assignedName !== undefined &&
          assignedName !== '_' &&
          scope.localFuncLiterals.has(assignedName)
        ) {
          continue;
        }
        walkExpr(rhs, parent, scope, repo, sink);
      }
      return;
    }

    case 'var_declaration': {
      for (const spec of collectVarSpecs(stmt)) {
        const typeText = unwrapTypeName(spec.childForFieldName('type'));
        const typeNode = spec.childForFieldName('type');
        const names = spec.childrenForFieldName('name').map((n) => n.text);
        const valueList = spec.childForFieldName('value');
        const values = valueList !== null ? valueList.namedChildren : [];
        for (let i = 0; i < names.length; i += 1) {
          const name = names[i];
          if (name === undefined) {
            continue;
          }
          if (typeText !== null) {
            scope.localVarTypes.set(name, typeText);
            if (typeNode?.type === 'function_type') {
              scope.localFuncTypedVars.add(name);
            }
          }
          trackVarAssignment([name], values[i], scope, repo);
        }
        for (let i = 0; i < values.length; i += 1) {
          const v = values[i];
          if (v === undefined) {
            continue;
          }
          const assignedName = names[i];
          if (
            unwrapParens(v).type === 'func_literal' &&
            assignedName !== undefined &&
            assignedName !== '_' &&
            scope.localFuncLiterals.has(assignedName)
          ) {
            continue;
          }
          walkExpr(v, parent, scope, repo, sink);
        }
      }
      return;
    }

    case 'labeled_statement': {
      for (const child of stmt.namedChildren) {
        if (child.type !== 'label_name') {
          walkStmt(child, parent, scope, repo, sink);
        }
      }
      return;
    }

    case 'expression_statement': {
      for (const child of stmt.namedChildren) {
        walkExpr(child, parent, scope, repo, sink);
      }
      return;
    }

    case 'send_statement':
    case 'receive_statement':
    case 'inc_statement':
    case 'dec_statement': {
      for (const child of stmt.namedChildren) {
        walkExpr(child, parent, scope, repo, sink);
      }
      return;
    }

    default:
      break;
  }
}

function walkBlock(
  blockNode: Parser.SyntaxNode,
  parent: MutableCodeNode,
  scope: WalkScope,
  repo: RepoIndex,
  sink: ExtractionSink,
): void {
  for (const child of blockNode.namedChildren) {
    walkStmt(child, parent, scope, repo, sink);
  }
}

interface DetectedEntrySpec {
  readonly kind: EntryPointKind;
  readonly symbol: string;
  readonly label: string;
  readonly file: string;
  readonly astNode: Parser.SyntaxNode;
  readonly handler: GoCallableTarget | null;
  readonly unresolvedHandlerText?: string;
  readonly extraMiddlewares: readonly Parser.SyntaxNode[];
}

/** Unwrap `var_spec` children from single or grouped `var (...)` declarations. */
function collectVarSpecs(varDeclNode: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const specs: Parser.SyntaxNode[] = [];
  for (const child of varDeclNode.namedChildren) {
    if (child.type === 'var_spec') {
      specs.push(child);
    } else if (child.type === 'var_spec_list') {
      for (const spec of child.namedChildren) {
        if (spec.type === 'var_spec') {
          specs.push(spec);
        }
      }
    }
  }
  return specs;
}

/** Record an accumulated route-group prefix when `rhsExpr` ends with `.Group(...)`. */
function recordRouteGroupPrefix(
  varName: string,
  rhsExpr: Parser.SyntaxNode,
  groupPrefixes: Map<string, string>,
): void {
  const rhs = unwrapParens(rhsExpr);
  if (rhs.type !== 'call_expression') {
    return;
  }
  const fn = rhs.childForFieldName('function');
  if (
    fn === null ||
    fn.type !== 'selector_expression' ||
    fn.childForFieldName('field')?.text !== 'Group'
  ) {
    return;
  }
  const parentObj = fn.childForFieldName('operand');
  const arg0 = getCallArgs(rhs)[0];
  const prefixStr = extractGoStringLiteral(arg0);
  if (prefixStr !== null) {
    const basePrefix =
      parentObj !== null
        ? resolveGroupPrefix(parentObj, groupPrefixes)
        : '';
    groupPrefixes.set(varName, joinRoutePaths(basePrefix, prefixStr));
  }
}

function collectHttpRoutesInFile(
  indexed: IndexedGoFile,
  repo: RepoIndex,
): DetectedEntrySpec[] {
  const specs: DetectedEntrySpec[] = [];
  const consumedCalls = new Set<Parser.SyntaxNode>();

  const scanNode = (
    node: Parser.SyntaxNode,
    scope: WalkScope,
    groupPrefixes: Map<string, string>,
  ): void => {
    if (
      node.type === 'short_var_declaration' ||
      node.type === 'assignment_statement'
    ) {
      const left = node.childForFieldName('left');
      const right = node.childForFieldName('right');
      const lhsNames = left !== null ? left.namedChildren.map((n) => n.text) : [];
      const rhsExprs = right !== null ? right.namedChildren : [];
      if (rhsExprs.length === 1) {
        trackVarAssignment(lhsNames, rhsExprs[0], scope, repo);
        if (lhsNames[0] !== undefined && rhsExprs[0] !== undefined) {
          recordRouteGroupPrefix(lhsNames[0], rhsExprs[0], groupPrefixes);
        }
      } else {
        for (let i = 0; i < lhsNames.length; i += 1) {
          const name = lhsNames[i];
          const rhsExpr = rhsExprs[i];
          if (name !== undefined) {
            trackVarAssignment([name], rhsExpr, scope, repo);
            if (rhsExpr !== undefined) {
              recordRouteGroupPrefix(name, rhsExpr, groupPrefixes);
            }
          }
        }
      }
    } else if (node.type === 'var_declaration') {
      for (const spec of collectVarSpecs(node)) {
        const typeText = unwrapTypeName(spec.childForFieldName('type'));
        const names = spec.childrenForFieldName('name').map((n) => n.text);
        const valueList = spec.childForFieldName('value');
        const values = valueList !== null ? valueList.namedChildren : [];
        for (let i = 0; i < names.length; i += 1) {
          const name = names[i];
          if (name === undefined) {
            continue;
          }
          if (typeText !== null) {
            scope.localVarTypes.set(name, typeText);
          }
          const valueExpr = values[i];
          trackVarAssignment([name], valueExpr, scope, repo);
          if (valueExpr !== undefined) {
            recordRouteGroupPrefix(name, valueExpr, groupPrefixes);
          }
        }
      }
    }

    if (node.type === 'call_expression' && !consumedCalls.has(node)) {
      const registrations: RouteRegistration[] = classifyHttpRouteCall(
        node,
        groupPrefixes,
      );
      for (const reg of registrations) {
        for (const consumed of reg.consumedCallNodes) {
          consumedCalls.add(consumed);
        }
        const resolvedTarget = resolveCallableExpr(reg.handlerExpr, scope, repo);
        const symbol =
          resolvedTarget !== null && resolvedTarget.kind !== 'literal'
            ? resolvedTarget.name
            : reg.label;
        specs.push({
          kind: 'http_route',
          symbol,
          label: reg.label,
          file: indexed.relPath,
          astNode: reg.callNode,
          handler: resolvedTarget,
          ...(resolvedTarget === null
            ? { unresolvedHandlerText: normalizeWhitespace(reg.handlerExpr.text) }
            : {}),
          extraMiddlewares: reg.middlewareExprs,
        });
      }
    }

    for (const child of node.namedChildren) {
      if (
        child.type === 'function_declaration' ||
        child.type === 'method_declaration'
      ) {
        const nameNode = child.childForFieldName('name');
        const body = child.childForFieldName('body');
        if (nameNode !== null && body !== null) {
          const fnScope: WalkScope = {
            file: indexed,
            localVarTypes: new Map<string, string>(),
            localFuncLiterals: new Map<string, GoCallableTarget>(),
            localFuncTypedVars: new Set<string>(),
            localReqUrls: new Map<string, string | null>(),
            localRestyVars: new Set<string>(),
            visitedFns: new Set<string>(),
            depth: 0,
          };
          for (const p of extractParams(child.childForFieldName('receiver'))) {
            if (p.name !== null && p.typeText !== null) {
              fnScope.localVarTypes.set(p.name, p.typeText);
            }
          }
          for (const p of extractParams(child.childForFieldName('parameters'))) {
            if (p.name !== null && p.typeText !== null) {
              fnScope.localVarTypes.set(p.name, p.typeText);
            }
          }
          scanNode(body, fnScope, new Map(groupPrefixes));
          continue;
        }
      }
      scanNode(child, scope, groupPrefixes);
    }
  };

  const fileScope: WalkScope = {
    file: indexed,
    localVarTypes: new Map<string, string>(),
    localFuncLiterals: new Map<string, GoCallableTarget>(),
    localFuncTypedVars: new Set<string>(),
    localReqUrls: new Map<string, string | null>(),
    localRestyVars: new Set<string>(),
    visitedFns: new Set<string>(),
    depth: 0,
  };
  scanNode(indexed.rootNode, fileScope, new Map<string, string>());
  return specs;
}

function collectMethodEntrySpecs(
  indexed: IndexedGoFile,
  repo: RepoIndex,
): DetectedEntrySpec[] {
  const pkgFiles = repo.filesByDir.get(indexed.dir) ?? [indexed];
  const pkgStructFieldTypes = new Map<string, ReadonlyMap<string, string>>();
  for (const pf of pkgFiles) {
    for (const [structName, fieldMap] of pf.structFieldTypes) {
      pkgStructFieldTypes.set(structName, fieldMap);
    }
  }
  const specs: DetectedEntrySpec[] = [];
  for (const methodMap of indexed.methodsByReceiver.values()) {
    for (const target of methodMap.values()) {
      if (isGqlgenResolverMethod(target.node, pkgStructFieldTypes, indexed.imports)) {
        const label =
          target.receiverType !== null
            ? `${target.receiverType}.${target.name}`
            : target.name;
        specs.push({
          kind: 'graphql_resolver',
          symbol: target.name,
          label,
          file: indexed.relPath,
          astNode: target.node,
          handler: target,
          extraMiddlewares: [],
        });
      } else if (
        isGrpcUnaryServerMethod(
          target.node,
          pkgStructFieldTypes,
          indexed.imports,
        )
      ) {
        const label =
          target.receiverType !== null
            ? `${target.receiverType}.${target.name}`
            : target.name;
        specs.push({
          kind: 'ipc_command',
          symbol: target.name,
          label,
          file: indexed.relPath,
          astNode: target.node,
          handler: target,
          extraMiddlewares: [],
        });
      }
    }
  }
  return specs;
}

function extractEntrySpec(
  spec: DetectedEntrySpec,
  commitSha: string,
  ids: IdAllocator,
  repo: RepoIndex,
): {
  readonly entryPoint: EntryPoint;
  readonly nodes: CodeNode[];
  readonly edges: BoundaryEdge[];
} {
  const line = spec.astNode.startPosition.row + 1;
  const rawEndLine = spec.astNode.endPosition.row + 1;
  const endLine = rawEndLine >= line ? rawEndLine : line;
  const entryId = ids.allocate(
    `ep:${spec.kind}:${spec.file}:${spec.symbol}:${line}`,
  );

  const entryPoint: EntryPoint = {
    id: entryId,
    kind: spec.kind,
    symbol: spec.symbol,
    label: spec.label,
    file: spec.file,
    line,
    endLine,
    commitSha,
    astHash: astHashOf(spec.astNode),
    language: 'go',
  };

  const sink: ExtractionSink = {
    entryPointId: entryId,
    ids,
    nodes: [],
    edges: [],
  };

  const rootNode = appendNode(
    sink,
    null,
    spec.astNode,
    spec.file,
    'entry',
    spec.symbol,
  );

  const registrationFile = repo.filesByPath.get(spec.file);
  if (registrationFile !== undefined) {
    const mwScope: WalkScope = {
      file: registrationFile,
      localVarTypes: new Map<string, string>(),
      localFuncLiterals: new Map<string, GoCallableTarget>(),
      localFuncTypedVars: new Set<string>(),
      localReqUrls: new Map<string, string | null>(),
      localRestyVars: new Set<string>(),
      visitedFns: new Set<string>(),
      depth: 0,
    };
    for (const mw of spec.extraMiddlewares) {
      const unwrappedMw = unwrapParens(mw);
      if (
        unwrappedMw.type === 'identifier' ||
        unwrappedMw.type === 'selector_expression' ||
        unwrappedMw.type === 'func_literal'
      ) {
        const mwTarget = resolveCallableExpr(unwrappedMw, mwScope, repo);
        if (mwTarget !== null) {
          if (
            mwScope.depth < MAX_HELPER_DEPTH &&
            !mwScope.visitedFns.has(mwTarget.key)
          ) {
            const serviceNode = appendNode(
              sink,
              rootNode,
              mwTarget.node,
              mwTarget.file,
              'service',
              mwTarget.name,
              { foldable: true, resolved: true },
            );
            const nextVisited = new Set(mwScope.visitedFns);
            nextVisited.add(mwTarget.key);
            const helperScope =
              mwTarget.kind === 'literal'
                ? {
                    ...cloneScopeForBlock(mwScope),
                    visitedFns: nextVisited,
                    depth: mwScope.depth + 1,
                  }
                : createFunctionScope(
                    mwTarget,
                    repo,
                    nextVisited,
                    mwScope.depth + 1,
                  );
            walkBlock(mwTarget.body, serviceNode, helperScope, repo, sink);
          } else {
            appendNode(sink, rootNode, mw, spec.file, 'call', mwTarget.name);
          }
          continue;
        }
      }
      walkExpr(mw, rootNode, mwScope, repo, sink);
    }
  }

  if (spec.handler !== null) {
    const visitedFns = new Set<string>([spec.handler.key]);
    const handlerScope = createFunctionScope(
      spec.handler,
      repo,
      visitedFns,
      0,
    );

    // When handler is a named function/method (possibly in another file),
    // emit a `handler` node pointing to its definition so reachableFiles includes it.
    if (
      spec.kind === 'http_route' &&
      spec.handler.kind !== 'literal'
    ) {
      const handlerNode = appendNode(
        sink,
        rootNode,
        spec.handler.node,
        spec.handler.file,
        'handler',
        spec.handler.name,
      );
      walkBlock(spec.handler.body, handlerNode, handlerScope, repo, sink);
    } else {
      walkBlock(spec.handler.body, rootNode, handlerScope, repo, sink);
    }
  } else if (spec.unresolvedHandlerText !== undefined) {
    appendNode(
      sink,
      rootNode,
      spec.astNode,
      spec.file,
      'unresolved',
      spec.unresolvedHandlerText.slice(0, 120),
      {
        resolved: false,
        unresolvedReason: 'Unresolved route handler reference',
      },
    );
  }

  const frozenNodes: CodeNode[] = sink.nodes.map((n) => ({
    id: n.id,
    kind: n.kind,
    symbol: n.symbol,
    location: n.location,
    astHash: n.astHash,
    parentId: n.parentId,
    childrenIds: [...n.childrenIds],
    resolved: n.resolved,
    ...(n.condition !== undefined ? { condition: n.condition } : {}),
    ...(n.armLabel !== undefined ? { armLabel: n.armLabel } : {}),
    ...(n.foldable !== undefined ? { foldable: n.foldable } : {}),
    ...(n.unresolvedReason !== undefined
      ? { unresolvedReason: n.unresolvedReason }
      : {}),
  }));

  return {
    entryPoint,
    nodes: frozenNodes,
    edges: sink.edges,
  };
}

/**
 * Create the deterministic Go language adapter (`tree-sitter-go`, zero host `go`
 * binary dependency) extracting HTTP routes, gRPC unary servers/clients, gqlgen
 * resolvers, control flow, and external/persistence/log/flag/throw boundaries.
 */
export function createGoAdapter(): LanguageAdapter {
  return {
    language: 'go',
    extract(ctx: AdapterExtractContext): AdapterExtractResult {
      const parser = new TreeSitterParser();
      parser.setLanguage(GoLanguage);

      const goFiles = ctx.files
        .map(toPosixPath)
        .filter(shouldIncludeGoFile)
        .sort(compareUtf16);

      const indexedList: IndexedGoFile[] = [];
      for (const relPath of goFiles) {
        const content = ctx.readFile(relPath);
        indexedList.push(indexGoFile(relPath, content, parser));
      }

      const repo = buildRepoIndex(indexedList);
      const ids = new IdAllocator();
      const entryPoints: EntryPoint[] = [];
      const nodes: CodeNode[] = [];
      const boundaryEdges: BoundaryEdge[] = [];

      for (const indexed of indexedList) {
        const specs = [
          ...collectHttpRoutesInFile(indexed, repo),
          ...collectMethodEntrySpecs(indexed, repo),
        ];
        for (const spec of specs) {
          const extracted = extractEntrySpec(spec, ctx.commitSha, ids, repo);
          entryPoints.push(extracted.entryPoint);
          nodes.push(...extracted.nodes);
          boundaryEdges.push(...extracted.edges);
        }
      }

      entryPoints.sort((a, b) => compareUtf16(a.id, b.id));
      nodes.sort((a, b) => compareUtf16(a.id, b.id));
      boundaryEdges.sort((a, b) => compareUtf16(a.id, b.id));

      return {
        language: 'go',
        compilerVersion: COMPILER_VERSION,
        entryPoints,
        nodes,
        boundaryEdges,
        sourceFileCount: goFiles.length,
      };
    },
  };
}
