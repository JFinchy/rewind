import { createHash } from 'node:crypto';
import ts from 'typescript';
import type {
  BoundaryEdge,
  BranchArmLabel,
  CodeNode,
  CodeNodeKind,
  EntryPoint,
  EntryPointKind,
  SourceLocation,
} from '@rewind/core-model';
import type {
  AdapterExtractContext,
  AdapterExtractResult,
  LanguageAdapter,
} from '@rewind/map-builder';
import { hashAstText } from './hash.js';
import { createImportResolver, type ImportResolver } from './paths.js';

const MAX_HELPER_DEPTH = 3;

const SKIPPED_SEGMENTS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  '.next',
  'build',
  'coverage',
  '__tests__',
  'tests',
  'e2e',
]);

const HTTP_ROUTER_METHODS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'all',
  'use',
]);

const NEXT_ROUTE_HTTP_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

const LOG_SINK_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['console', new Set(['log', 'warn', 'error', 'info', 'debug'])],
  ['logger', new Set(['info', 'warn', 'error', 'debug'])],
]);

const FLAG_FN_NAMES: ReadonlySet<string> = new Set([
  'getFlag',
  'isFeatureEnabled',
  'useFeatureFlag',
  'isEnabled',
  'featureFlag',
]);

const FIRESTORE_CALL_NAMES: ReadonlySet<string> = new Set([
  'collection',
  'doc',
  'getDocs',
  'getDoc',
  'setDoc',
  'addDoc',
  'updateDoc',
  'deleteDoc',
]);

const AXIOS_METHODS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'request',
]);

const NON_HTTP_SEND_RECEIVERS: ReadonlySet<string> = new Set([
  'res',
  'response',
  'reply',
  'ws',
  'websocket',
  'socket',
  'actor',
  'worker',
  'port',
  'channel',
  'stream',
  'process',
  'ipc',
  'event',
  'machine',
  'service',
]);

const OUTBOUND_SEND_RECEIVERS: ReadonlySet<string> = new Set([
  'resend',
  'emails',
  'mail',
  'mailer',
  'sendgrid',
  'postmark',
  'ses',
  'sns',
  'http',
  'https',
  'client',
  'api',
  'sdk',
  'webhook',
  'transport',
  'axios',
  'got',
]);

const KNOWN_IPC_RECEIVERS: ReadonlySet<string> = new Set([
  'ipcRenderer',
  'tauri',
  'ipc',
  '__TAURI__',
  'core',
]);

const NON_IPC_INVOKE_RECEIVERS: ReadonlySet<string> = new Set([
  'lambda',
  'chain',
  'fn',
  'func',
  'callback',
  'handler',
  'agent',
  'graph',
  'workflow',
  'model',
  'tool',
  'validator',
  'schema',
  'parser',
]);

const FLAG_LIKE_ENV_RE =
  /^(?:NEXT_PUBLIC_|VITE_|REACT_APP_|PUBLIC_)?(?:ENABLE_|FEATURE_|FF_|FLAG_|USE_|ALLOW_|DISABLE_|IS_|LOCAL_MODE|EXPERIMENTAL_|BETA_)|(?:_ENABLED|_FLAG|_MODE|_TOGGLE)$/i;

const FIRESTORE_IMPORT_RE = /firebase|firestore/i;
const BARE_IPC_IMPORT_RE = /@tauri-apps|tauri|(?:^|\/)ipc(?:$|\/)/i;
const MEMBER_IPC_IMPORT_RE = /@tauri-apps|electron/i;

const APP_ROUTER_PAGE_RE = /(?:^|\/)app\/.*\/page\.tsx$/;
const APP_ROUTER_ROOT_PAGE_RE = /^(?:src\/)?app\/page\.tsx$/;
const APP_ROUTER_ROUTE_RE = /(?:^|\/)app\/.*\/route\.ts$/;

type FunctionLikeNode =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration;

interface FunctionTarget {
  readonly file: string;
  readonly name: string;
  readonly node: FunctionLikeNode;
  readonly body: ts.ConciseBody;
  readonly key: string;
}

interface ImportRef {
  readonly targetFile: string;
  readonly importedName: string;
}

interface IndexedFile {
  readonly relPath: string;
  readonly sourceFile: ts.SourceFile;
  readonly localFunctions: ReadonlyMap<string, FunctionTarget>;
  readonly exportedFunctions: ReadonlyMap<string, FunctionTarget>;
  readonly namedImports: ReadonlyMap<string, ImportRef>;
  readonly namespaceImports: ReadonlyMap<string, string>;
  readonly hasFirestoreImport: boolean;
  readonly hasBareIpcImport: boolean;
  readonly hasMemberIpcImport: boolean;
}

interface DetectedEntrySpec {
  readonly kind: EntryPointKind;
  readonly symbol: string;
  readonly label: string;
  readonly astNode: ts.Node;
  readonly handler: FunctionTarget | null;
  readonly extraMiddlewares: readonly ts.Expression[];
  readonly unresolvedReason?: string;
}

interface MutableNodeRecord {
  readonly id: string;
  readonly kind: CodeNodeKind;
  readonly symbol: string;
  readonly location: SourceLocation;
  readonly astHash: string;
  readonly parentId: string | null;
  readonly childrenIds: string[];
  readonly condition?: string;
  readonly armLabel?: BranchArmLabel;
  readonly foldable?: boolean;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
}

function compareUtf16(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function shortIdHash(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 10);
}

function normalizeConditionText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

/** Return true when `relPath` is an analyzable TypeScript source file. */
export function isIncludedTypeScriptFile(relPath: string): boolean {
  if (!/\.(?:ts|tsx|mts|cts)$/.test(relPath)) {
    return false;
  }
  if (/\.d\.(?:ts|mts|cts)$/.test(relPath)) {
    return false;
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (SKIPPED_SEGMENTS.has(seg)) {
      return false;
    }
  }
  const baseName = segments[segments.length - 1] ?? '';
  if (/\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/.test(baseName)) {
    return false;
  }
  return true;
}

function getLocation(
  node: ts.Node,
  file: string,
  sf: ts.SourceFile,
): SourceLocation {
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const end = sf.getLineAndCharacterOfPosition(node.getEnd());
  return {
    file,
    line: start.line + 1,
    endLine: end.line + 1,
    column: start.character + 1,
    endColumn: end.character + 1,
  };
}

function hasModifier(
  node: ts.Node,
  kind: ts.SyntaxKind,
): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = ts.getModifiers(node);
  if (modifiers === undefined) {
    return false;
  }
  return modifiers.some((mod) => mod.kind === kind);
}

function isFunctionLikeWithBody(
  node: ts.Node,
): node is FunctionLikeNode & { readonly body: ts.ConciseBody } {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node)
  ) {
    return node.body !== undefined;
  }
  return ts.isArrowFunction(node);
}

function unwrapParensAndAs(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function makeFunctionTarget(
  relPath: string,
  sf: ts.SourceFile,
  name: string,
  node: FunctionLikeNode & { readonly body: ts.ConciseBody },
): FunctionTarget {
  return {
    file: relPath,
    name,
    node,
    body: node.body,
    key: `${relPath}:${node.getStart(sf)}:${node.getEnd()}`,
  };
}

function hasUseServerDirective(statements: ts.NodeArray<ts.Statement>): boolean {
  for (const stmt of statements) {
    if (!ts.isExpressionStatement(stmt)) {
      break;
    }
    if (!ts.isStringLiteralLike(stmt.expression)) {
      break;
    }
    if (stmt.expression.text === 'use server') {
      return true;
    }
  }
  return false;
}

function indexTypeScriptFile(
  relPath: string,
  content: string,
  resolver: ImportResolver,
): IndexedFile {
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const localFunctions = new Map<string, FunctionTarget>();
  const exportedFunctions = new Map<string, FunctionTarget>();
  const namedImports = new Map<string, ImportRef>();
  const namespaceImports = new Map<string, string>();
  let hasFirestoreImport = false;
  let hasBareIpcImport = false;
  let hasMemberIpcImport = false;

  const registerLocal = (
    name: string,
    node: FunctionLikeNode & { readonly body: ts.ConciseBody },
    isExported: boolean,
    isDefault: boolean,
  ): void => {
    const target = makeFunctionTarget(relPath, sf, name, node);
    if (!localFunctions.has(name)) {
      localFunctions.set(name, target);
    }
    if (isDefault) {
      exportedFunctions.set('default', target);
    } else if (isExported) {
      exportedFunctions.set(name, target);
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) {
        continue;
      }
      const specText = stmt.moduleSpecifier.text;
      if (FIRESTORE_IMPORT_RE.test(specText)) {
        hasFirestoreImport = true;
      }
      if (BARE_IPC_IMPORT_RE.test(specText)) {
        hasBareIpcImport = true;
      }
      if (MEMBER_IPC_IMPORT_RE.test(specText)) {
        hasMemberIpcImport = true;
      }
      const targetFile = resolver.resolve(relPath, specText);
      if (targetFile === null) {
        continue;
      }
      const clause = stmt.importClause;
      if (clause === undefined) {
        continue;
      }
      if (clause.name !== undefined) {
        namedImports.set(clause.name.text, {
          targetFile,
          importedName: 'default',
        });
      }
      const bindings = clause.namedBindings;
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) {
          namespaceImports.set(bindings.name.text, targetFile);
        } else if (ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            const localName = spec.name.text;
            const importedName =
              spec.propertyName !== undefined ? spec.propertyName.text : localName;
            namedImports.set(localName, { targetFile, importedName });
          }
        }
      }
      continue;
    }

    const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (ts.isFunctionDeclaration(stmt) && stmt.body !== undefined) {
      const fnName = stmt.name?.text ?? (isDefault ? 'default' : 'anonymous');
      registerLocal(
        fnName,
        stmt as FunctionLikeNode & { readonly body: ts.ConciseBody },
        isExported,
        isDefault,
      );
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
          continue;
        }
        const init = unwrapParensAndAs(decl.initializer);
        if (isFunctionLikeWithBody(init)) {
          registerLocal(decl.name.text, init, isExported, false);
        }
      }
      continue;
    }

    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expr = unwrapParensAndAs(stmt.expression);
      if (isFunctionLikeWithBody(expr)) {
        const name =
          ts.isFunctionExpression(expr) && expr.name !== undefined
            ? expr.name.text
            : 'default';
        registerLocal(name, expr, true, true);
      } else if (ts.isIdentifier(expr)) {
        const found = localFunctions.get(expr.text);
        if (found !== undefined) {
          exportedFunctions.set('default', found);
        }
      }
      continue;
    }

    if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier === undefined &&
      stmt.exportClause !== undefined &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        const localName =
          spec.propertyName !== undefined ? spec.propertyName.text : spec.name.text;
        const exportedName = spec.name.text;
        const found = localFunctions.get(localName);
        if (found !== undefined) {
          exportedFunctions.set(exportedName, found);
        }
      }
    }
  }

  return {
    relPath,
    sourceFile: sf,
    localFunctions,
    exportedFunctions,
    namedImports,
    namespaceImports,
    hasFirestoreImport,
    hasBareIpcImport,
    hasMemberIpcImport,
  };
}

function getTailIdentifierName(expr: ts.Expression): string | null {
  const unwrapped = unwrapParensAndAs(expr);
  if (ts.isIdentifier(unwrapped)) {
    return unwrapped.text;
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return unwrapped.name.text;
  }
  return null;
}

function hasLocalInvokeDeclaration(node: ts.Node): boolean {
  let found = false;
  const visit = (current: ts.Node): void => {
    if (found) {
      return;
    }
    if (
      ts.isFunctionDeclaration(current) &&
      current.body !== undefined &&
      current.name?.text === 'invoke'
    ) {
      found = true;
      return;
    }
    if (
      ts.isVariableDeclaration(current) &&
      ts.isIdentifier(current.name) &&
      current.name.text === 'invoke' &&
      current.initializer !== undefined &&
      isFunctionLikeWithBody(unwrapParensAndAs(current.initializer))
    ) {
      found = true;
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return found;
}

function isIpcInvokeCall(
  call: ts.CallExpression,
  indexedFile: IndexedFile,
  hasLocalInvoke: boolean,
): boolean {
  const callee = unwrapParensAndAs(call.expression);
  if (ts.isIdentifier(callee) && callee.text === 'invoke') {
    if (indexedFile.hasBareIpcImport) {
      return true;
    }
    if (!hasLocalInvoke) {
      const arg0 = call.arguments[0];
      return arg0 !== undefined && getStringLiteralValue(arg0) !== null;
    }
    return false;
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === 'invoke'
  ) {
    const tailName = getTailIdentifierName(callee.expression);
    if (tailName !== null && KNOWN_IPC_RECEIVERS.has(tailName)) {
      return true;
    }
    if (indexedFile.hasMemberIpcImport) {
      if (
        tailName !== null &&
        NON_IPC_INVOKE_RECEIVERS.has(tailName.toLowerCase())
      ) {
        return false;
      }
      return true;
    }
    return false;
  }
  return false;
}

function containsInvokeCall(
  node: ts.Node,
  indexedFile: IndexedFile,
  indexedFiles: ReadonlyMap<string, IndexedFile>,
): boolean {
  const imp = indexedFile.namedImports.get('invoke');
  const importedLocalHelper =
    imp !== undefined &&
    indexedFiles.get(imp.targetFile)?.exportedFunctions.get(imp.importedName) !==
      undefined;
  const hasLocalInvoke =
    indexedFile.localFunctions.has('invoke') ||
    importedLocalHelper ||
    hasLocalInvokeDeclaration(node);

  let found = false;
  const visit = (current: ts.Node): void => {
    if (found) {
      return;
    }
    if (
      ts.isCallExpression(current) &&
      isIpcInvokeCall(current, indexedFile, hasLocalInvoke)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return found;
}

function deriveAppRouterPath(relPath: string, suffixPattern: RegExp): string {
  const withoutSrcApp = relPath.replace(/^(?:.*?\/)?app(?=\/)/, '');
  const stripped = withoutSrcApp.replace(suffixPattern, '');
  if (stripped.length === 0 || stripped === '/') {
    return '/';
  }
  return stripped.startsWith('/') ? stripped : `/${stripped}`;
}

function isRouterReceiver(expr: ts.Expression): boolean {
  const unwrapped = unwrapParensAndAs(expr);
  if (ts.isIdentifier(unwrapped)) {
    return (
      unwrapped.text === 'app' ||
      unwrapped.text === 'router' ||
      /router$/i.test(unwrapped.text)
    );
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const name = unwrapped.name.text;
    return name === 'app' || name === 'router' || /router$/i.test(name);
  }
  return false;
}

function extractRoutePaths(arg: ts.Expression): string[] {
  const unwrapped = unwrapParensAndAs(arg);
  if (ts.isStringLiteralLike(unwrapped)) {
    return [unwrapped.text];
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    const paths: string[] = [];
    for (const el of unwrapped.elements) {
      const elUnwrapped = unwrapParensAndAs(el);
      if (ts.isStringLiteralLike(elUnwrapped)) {
        paths.push(elUnwrapped.text);
      }
    }
    return paths;
  }
  return [];
}

function resolveEntryTarget(
  expr: ts.Expression,
  indexed: IndexedFile,
  indexedFiles: ReadonlyMap<string, IndexedFile>,
): FunctionTarget | null {
  const unwrapped = unwrapParensAndAs(expr);
  if (ts.isIdentifier(unwrapped)) {
    const localHit = indexed.localFunctions.get(unwrapped.text);
    if (localHit !== undefined) {
      return localHit;
    }
    const imp = indexed.namedImports.get(unwrapped.text);
    if (imp !== undefined) {
      return (
        indexedFiles
          .get(imp.targetFile)
          ?.exportedFunctions.get(imp.importedName) ?? null
      );
    }
    return null;
  }
  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression)
  ) {
    const nsFile = indexed.namespaceImports.get(unwrapped.expression.text);
    if (nsFile !== undefined) {
      return (
        indexedFiles.get(nsFile)?.exportedFunctions.get(unwrapped.name.text) ??
        null
      );
    }
  }
  return null;
}

function detectEntryPointsForFile(
  indexed: IndexedFile,
  indexedFiles: ReadonlyMap<string, IndexedFile>,
): DetectedEntrySpec[] {
  const { relPath, sourceFile, exportedFunctions } = indexed;
  const specs: DetectedEntrySpec[] = [];
  const registeredNodes = new Set<ts.Node>();

  const registerSpec = (spec: DetectedEntrySpec): void => {
    specs.push(spec);
    if (spec.handler !== null) {
      registeredNodes.add(spec.handler.node);
    }
    registeredNodes.add(spec.astNode);
  };

  // 1. Server actions ('use server' file directive or inline function directive)
  const fileUseServer = hasUseServerDirective(sourceFile.statements);
  if (fileUseServer) {
    const seenTargets = new Set<ts.Node>();
    for (const [expName, target] of exportedFunctions.entries()) {
      if (seenTargets.has(target.node)) {
        continue;
      }
      seenTargets.add(target.node);
      const symbol = target.name !== 'default' ? target.name : expName;
      registerSpec({
        kind: 'server_action',
        symbol,
        label: symbol,
        astNode: target.node,
        handler: target,
        extraMiddlewares: [],
      });
    }
  } else {
    for (const [expName, target] of exportedFunctions.entries()) {
      if (
        ts.isBlock(target.body) &&
        hasUseServerDirective(target.body.statements) &&
        !registeredNodes.has(target.node)
      ) {
        const symbol = target.name !== 'default' ? target.name : expName;
        registerSpec({
          kind: 'server_action',
          symbol,
          label: symbol,
          astNode: target.node,
          handler: target,
          extraMiddlewares: [],
        });
      }
    }
  }

  // 2a. App Router page.tsx / route.ts
  if (APP_ROUTER_ROOT_PAGE_RE.test(relPath) || APP_ROUTER_PAGE_RE.test(relPath)) {
    const pageTarget =
      exportedFunctions.get('default') ??
      [...exportedFunctions.values()][0] ??
      null;
    if (pageTarget !== null && !registeredNodes.has(pageTarget.node)) {
      const routePath = deriveAppRouterPath(relPath, /\/page\.tsx$/);
      registerSpec({
        kind: 'http_route',
        symbol: pageTarget.name,
        label: `GET ${routePath}`,
        astNode: pageTarget.node,
        handler: pageTarget,
        extraMiddlewares: [],
      });
    }
  } else if (APP_ROUTER_ROUTE_RE.test(relPath)) {
    const routePath = deriveAppRouterPath(relPath, /\/route\.ts$/);
    for (const [expName, target] of exportedFunctions.entries()) {
      if (
        NEXT_ROUTE_HTTP_METHODS.has(expName) &&
        !registeredNodes.has(target.node)
      ) {
        registerSpec({
          kind: 'http_route',
          symbol: expName,
          label: `${expName} ${routePath}`,
          astNode: target.node,
          handler: target,
          extraMiddlewares: [],
        });
      }
    }
  }

  // 2b. HTTP router calls (app.get/post/... & router.get/post/...)
  const visitForRouterCalls = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const method = node.expression.name.text;
      if (
        HTTP_ROUTER_METHODS.has(method) &&
        isRouterReceiver(node.expression.expression) &&
        node.arguments.length >= 2
      ) {
        const arg0 = node.arguments[0];
        if (arg0 !== undefined) {
          const routePaths = extractRoutePaths(arg0);
          if (routePaths.length > 0) {
            const restArgs = node.arguments.slice(1);
            let inlineHandlerIndex = -1;
            for (let i = restArgs.length - 1; i >= 0; i -= 1) {
              const candidate = restArgs[i];
              if (candidate === undefined) {
                continue;
              }
              const unwrapped = unwrapParensAndAs(candidate);
              if (
                ts.isArrowFunction(unwrapped) ||
                ts.isFunctionExpression(unwrapped)
              ) {
                inlineHandlerIndex = i;
                break;
              }
            }

            let handlerTarget: FunctionTarget | null = null;
            let extraMiddlewares: ts.Expression[] = [];

            if (inlineHandlerIndex !== -1) {
              const handlerExpr = unwrapParensAndAs(
                restArgs[inlineHandlerIndex] as ts.Expression,
              ) as ts.ArrowFunction | ts.FunctionExpression;
              const fnName =
                ts.isFunctionExpression(handlerExpr) &&
                handlerExpr.name !== undefined
                  ? handlerExpr.name.text
                  : null;
              extraMiddlewares = restArgs.slice(0, inlineHandlerIndex);
              for (const routePath of routePaths) {
                const methodUpper = method.toUpperCase();
                const label = `${methodUpper} ${routePath}`;
                const target = makeFunctionTarget(
                  relPath,
                  sourceFile,
                  fnName ?? label,
                  handlerExpr,
                );
                registerSpec({
                  kind: 'http_route',
                  symbol: fnName ?? label,
                  label,
                  astNode: node,
                  handler: target,
                  extraMiddlewares,
                });
              }
            } else if (method !== 'use') {
              const lastArg = restArgs[restArgs.length - 1];
              if (lastArg !== undefined) {
                handlerTarget = resolveEntryTarget(
                  lastArg,
                  indexed,
                  indexedFiles,
                );
                extraMiddlewares = restArgs.slice(0, -1);
                const unwrappedLast = unwrapParensAndAs(lastArg);
                const fallbackSymbol = ts.isIdentifier(unwrappedLast)
                  ? unwrappedLast.text
                  : ts.isPropertyAccessExpression(unwrappedLast)
                    ? unwrappedLast.name.text
                    : null;
                for (const routePath of routePaths) {
                  const methodUpper = method.toUpperCase();
                  const label = `${methodUpper} ${routePath}`;
                  if (handlerTarget !== null) {
                    registerSpec({
                      kind: 'http_route',
                      symbol: handlerTarget.name,
                      label,
                      astNode: node,
                      handler: handlerTarget,
                      extraMiddlewares,
                    });
                  } else {
                    registerSpec({
                      kind: 'http_route',
                      symbol: fallbackSymbol ?? label,
                      label,
                      astNode: node,
                      handler: null,
                      extraMiddlewares,
                      unresolvedReason: 'Unresolved route handler reference',
                    });
                  }
                }
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visitForRouterCalls);
  };
  visitForRouterCalls(sourceFile);

  // 3. GraphQL resolvers
  const inspectResolverObject = (obj: ts.ObjectLiteralExpression): void => {
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        continue;
      }
      const parentKey = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteralLike(prop.name)
          ? prop.name.text
          : null;
      if (parentKey !== 'Query' && parentKey !== 'Mutation') {
        continue;
      }
      const nested = unwrapParensAndAs(prop.initializer);
      if (!ts.isObjectLiteralExpression(nested)) {
        continue;
      }
      for (const fieldProp of nested.properties) {
        if (ts.isMethodDeclaration(fieldProp) && fieldProp.body !== undefined) {
          const fieldName = fieldProp.name.getText(sourceFile);
          const symbol = `${parentKey}.${fieldName}`;
          const target = makeFunctionTarget(
            relPath,
            sourceFile,
            symbol,
            fieldProp as FunctionLikeNode & { readonly body: ts.ConciseBody },
          );
          registerSpec({
            kind: 'graphql_resolver',
            symbol,
            label: symbol,
            astNode: fieldProp,
            handler: target,
            extraMiddlewares: [],
          });
        } else if (ts.isPropertyAssignment(fieldProp)) {
          const fieldName = ts.isIdentifier(fieldProp.name)
            ? fieldProp.name.text
            : ts.isStringLiteralLike(fieldProp.name)
              ? fieldProp.name.text
              : fieldProp.name.getText(sourceFile);
          const init = unwrapParensAndAs(fieldProp.initializer);
          let target: FunctionTarget | null = null;
          if (isFunctionLikeWithBody(init)) {
            target = makeFunctionTarget(
              relPath,
              sourceFile,
              `${parentKey}.${fieldName}`,
              init,
            );
          } else {
            target = resolveEntryTarget(init, indexed, indexedFiles);
          }
          const symbol = `${parentKey}.${fieldName}`;
          registerSpec({
            kind: 'graphql_resolver',
            symbol,
            label: symbol,
            astNode: fieldProp,
            handler: target,
            extraMiddlewares: [],
            ...(target === null
              ? { unresolvedReason: 'Unresolved GraphQL resolver reference' }
              : {}),
          });
        } else if (ts.isShorthandPropertyAssignment(fieldProp)) {
          const fieldName = fieldProp.name.text;
          const target = resolveEntryTarget(
            fieldProp.name,
            indexed,
            indexedFiles,
          );
          const symbol = `${parentKey}.${fieldName}`;
          registerSpec({
            kind: 'graphql_resolver',
            symbol,
            label: symbol,
            astNode: fieldProp,
            handler: target,
            extraMiddlewares: [],
            ...(target === null
              ? { unresolvedReason: 'Unresolved GraphQL resolver reference' }
              : {}),
          });
        }
      }
    }
  };

  for (const stmt of sourceFile.statements) {
    if (ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
          continue;
        }
        if (!/resolver/i.test(decl.name.text)) {
          continue;
        }
        const init = unwrapParensAndAs(decl.initializer);
        if (ts.isObjectLiteralExpression(init)) {
          inspectResolverObject(init);
        }
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expr = unwrapParensAndAs(stmt.expression);
      if (ts.isObjectLiteralExpression(expr)) {
        inspectResolverObject(expr);
      }
    }
  }

  // 4. UI triggers (exported functions / components containing `invoke(...)`)
  const seenUiTargets = new Set<ts.Node>();
  const exportedOrdered = [...exportedFunctions.entries()].sort(([, a], [, b]) => {
    return a.node.getStart(sourceFile) - b.node.getStart(sourceFile);
  });
  for (const [expName, target] of exportedOrdered) {
    if (registeredNodes.has(target.node) || seenUiTargets.has(target.node)) {
      continue;
    }
    if (containsInvokeCall(target.body, indexed, indexedFiles)) {
      seenUiTargets.add(target.node);
      const symbol = target.name !== 'default' ? target.name : expName;
      registerSpec({
        kind: 'ui_trigger',
        symbol,
        label: symbol,
        astNode: target.node,
        handler: target,
        extraMiddlewares: [],
      });
    }
  }

  return specs;
}

function getStringLiteralValue(expr: ts.Expression): string | null {
  const unwrapped = unwrapParensAndAs(expr);
  if (ts.isStringLiteralLike(unwrapped)) {
    return unwrapped.text;
  }
  return null;
}

function getObjectStringProp(
  obj: ts.ObjectLiteralExpression,
  propName: string,
): string | null {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) {
      continue;
    }
    const key = ts.isIdentifier(prop.name)
      ? prop.name.text
      : ts.isStringLiteralLike(prop.name)
        ? prop.name.text
        : null;
    if (key === propName) {
      return getStringLiteralValue(prop.initializer);
    }
  }
  return null;
}

function isDbReceiverName(name: string): boolean {
  return /(?:db|sqlite|conn|client|pool|database)$/i.test(name);
}

interface ExtractGraphState {
  readonly entryPointId: string;
  readonly nodes: MutableNodeRecord[];
  readonly edges: BoundaryEdge[];
  readonly indexedFiles: ReadonlyMap<string, IndexedFile>;
  readonly resolver: ImportResolver;
  nextNodeIdx: number;
  nextEdgeIdx: number;
}

interface LexicalScopeFrame {
  readonly start: number;
  readonly end: number;
  readonly bindings: Map<string, FunctionTarget>;
}

interface ScopeContext {
  readonly file: string;
  readonly sourceFile: ts.SourceFile;
  readonly lexicalStack: LexicalScopeFrame[];
  readonly visitedFns: ReadonlySet<string>;
  readonly depth: number;
}

function resolveLocalFromScopes(
  name: string,
  ctx: ScopeContext,
  indexedFile: IndexedFile,
): FunctionTarget | null {
  for (let i = ctx.lexicalStack.length - 1; i >= 0; i -= 1) {
    const scope = ctx.lexicalStack[i];
    const hit = scope?.bindings.get(name);
    if (hit !== undefined) {
      return hit;
    }
  }
  return indexedFile.localFunctions.get(name) ?? null;
}

function resolveHelperCallTarget(
  callee: ts.Expression,
  ctx: ScopeContext,
  state: ExtractGraphState,
): FunctionTarget | null {
  const indexedFile = state.indexedFiles.get(ctx.file);
  if (indexedFile === undefined) {
    return null;
  }

  const unwrapped = unwrapParensAndAs(callee);
  if (ts.isIdentifier(unwrapped)) {
    const localHit = resolveLocalFromScopes(unwrapped.text, ctx, indexedFile);
    if (localHit !== null) {
      return localHit;
    }
    const imp = indexedFile.namedImports.get(unwrapped.text);
    if (imp !== undefined) {
      const targetFile = state.indexedFiles.get(imp.targetFile);
      return targetFile?.exportedFunctions.get(imp.importedName) ?? null;
    }
    return null;
  }

  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression)
  ) {
    const nsFile = indexedFile.namespaceImports.get(unwrapped.expression.text);
    if (nsFile !== undefined) {
      const targetFile = state.indexedFiles.get(nsFile);
      return targetFile?.exportedFunctions.get(unwrapped.name.text) ?? null;
    }
  }

  return null;
}

function emitNode(
  state: ExtractGraphState,
  params: {
    readonly kind: CodeNodeKind;
    readonly symbol: string;
    readonly astNode: ts.Node;
    readonly file: string;
    readonly sf: ts.SourceFile;
    readonly parent: MutableNodeRecord | null;
    readonly resolved: boolean;
    readonly condition?: string;
    readonly armLabel?: BranchArmLabel;
    readonly foldable?: boolean;
    readonly unresolvedReason?: string;
  },
): MutableNodeRecord {
  const id = `${state.entryPointId}#n${state.nextNodeIdx}`;
  state.nextNodeIdx += 1;

  const nodeText = params.astNode.getText(params.sf);
  const record: MutableNodeRecord = {
    id,
    kind: params.kind,
    symbol: params.symbol,
    location: getLocation(params.astNode, params.file, params.sf),
    astHash: hashAstText(nodeText),
    parentId: params.parent?.id ?? null,
    childrenIds: [],
    resolved: params.resolved,
    ...(params.condition !== undefined
      ? { condition: normalizeConditionText(params.condition) }
      : {}),
    ...(params.armLabel !== undefined ? { armLabel: params.armLabel } : {}),
    ...(params.foldable !== undefined ? { foldable: params.foldable } : {}),
    ...(params.unresolvedReason !== undefined
      ? { unresolvedReason: params.unresolvedReason }
      : {}),
  };

  state.nodes.push(record);
  if (params.parent !== null) {
    params.parent.childrenIds.push(id);
  }
  return record;
}

function emitEdge(
  state: ExtractGraphState,
  edge: Omit<BoundaryEdge, 'id'>,
): void {
  const id = `${edge.sourceNodeId}#e${state.nextEdgeIdx}`;
  state.nextEdgeIdx += 1;
  state.edges.push({ id, ...edge });
}

function registerBlockFunctions(
  statements: readonly ts.Statement[],
  ctx: ScopeContext,
  scope: Map<string, FunctionTarget>,
): void {
  for (const stmt of statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
      scope.set(
        stmt.name.text,
        makeFunctionTarget(
          ctx.file,
          ctx.sourceFile,
          stmt.name.text,
          stmt as FunctionLikeNode & { readonly body: ts.ConciseBody },
        ),
      );
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
          continue;
        }
        const init = unwrapParensAndAs(decl.initializer);
        if (isFunctionLikeWithBody(init)) {
          scope.set(
            decl.name.text,
            makeFunctionTarget(ctx.file, ctx.sourceFile, decl.name.text, init),
          );
        }
      }
    }
  }
}

function walkConciseBody(
  body: ts.ConciseBody,
  parent: MutableNodeRecord,
  ctx: ScopeContext,
  state: ExtractGraphState,
): void {
  if (ts.isBlock(body)) {
    const scope = new Map<string, FunctionTarget>();
    registerBlockFunctions(body.statements, ctx, scope);
    const frame: LexicalScopeFrame = {
      start: body.getStart(ctx.sourceFile),
      end: body.getEnd(),
      bindings: scope,
    };
    const nextCtx: ScopeContext = {
      ...ctx,
      lexicalStack: [...ctx.lexicalStack, frame],
    };
    for (const stmt of body.statements) {
      walkStatement(stmt, parent, nextCtx, state);
    }
  } else {
    walkExpression(body, parent, ctx, state);
  }
}

function walkStatement(
  stmt: ts.Statement,
  parent: MutableNodeRecord,
  ctx: ScopeContext,
  state: ExtractGraphState,
): void {
  const { file, sourceFile: sf } = ctx;

  if (ts.isBlock(stmt)) {
    const scope = new Map<string, FunctionTarget>();
    registerBlockFunctions(stmt.statements, ctx, scope);
    const frame: LexicalScopeFrame = {
      start: stmt.getStart(sf),
      end: stmt.getEnd(),
      bindings: scope,
    };
    const nextCtx: ScopeContext = {
      ...ctx,
      lexicalStack: [...ctx.lexicalStack, frame],
    };
    for (const child of stmt.statements) {
      walkStatement(child, parent, nextCtx, state);
    }
    return;
  }

  if (ts.isIfStatement(stmt)) {
    const branchNode = emitNode(state, {
      kind: 'branch',
      symbol: 'if',
      condition: stmt.expression.getText(sf),
      astNode: stmt,
      file,
      sf,
      parent,
      resolved: true,
    });
    walkExpression(stmt.expression, branchNode, ctx, state);

    const thenArm = emitNode(state, {
      kind: 'branch_arm',
      symbol: 'then',
      armLabel: 'then',
      astNode: stmt.thenStatement,
      file,
      sf,
      parent: branchNode,
      resolved: true,
    });
    walkStatement(stmt.thenStatement, thenArm, ctx, state);

    if (stmt.elseStatement !== undefined) {
      const elseArm = emitNode(state, {
        kind: 'branch_arm',
        symbol: 'else',
        armLabel: 'else',
        astNode: stmt.elseStatement,
        file,
        sf,
        parent: branchNode,
        resolved: true,
      });
      walkStatement(stmt.elseStatement, elseArm, ctx, state);
    }
    return;
  }

  if (ts.isSwitchStatement(stmt)) {
    const branchNode = emitNode(state, {
      kind: 'branch',
      symbol: 'switch',
      condition: stmt.expression.getText(sf),
      astNode: stmt,
      file,
      sf,
      parent,
      resolved: true,
    });
    walkExpression(stmt.expression, branchNode, ctx, state);

    for (const clause of stmt.caseBlock.clauses) {
      if (ts.isCaseClause(clause)) {
        const armNode = emitNode(state, {
          kind: 'branch_arm',
          symbol: 'case',
          armLabel: 'case',
          condition: clause.expression.getText(sf),
          astNode: clause,
          file,
          sf,
          parent: branchNode,
          resolved: true,
        });
        walkExpression(clause.expression, armNode, ctx, state);
        for (const s of clause.statements) {
          walkStatement(s, armNode, ctx, state);
        }
      } else {
        const armNode = emitNode(state, {
          kind: 'branch_arm',
          symbol: 'default',
          armLabel: 'default',
          astNode: clause,
          file,
          sf,
          parent: branchNode,
          resolved: true,
        });
        for (const s of clause.statements) {
          walkStatement(s, armNode, ctx, state);
        }
      }
    }
    return;
  }

  if (ts.isTryStatement(stmt)) {
    const tryBranch = emitNode(state, {
      kind: 'branch',
      symbol: 'try',
      astNode: stmt,
      file,
      sf,
      parent,
      resolved: true,
    });
    walkStatement(stmt.tryBlock, tryBranch, ctx, state);

    if (stmt.catchClause !== undefined) {
      const catchArm = emitNode(state, {
        kind: 'branch_arm',
        symbol: 'catch',
        armLabel: 'catch',
        astNode: stmt.catchClause,
        file,
        sf,
        parent: tryBranch,
        resolved: true,
      });
      walkStatement(stmt.catchClause.block, catchArm, ctx, state);
    }

    if (stmt.finallyBlock !== undefined) {
      const finallyArm = emitNode(state, {
        kind: 'branch_arm',
        symbol: 'finally',
        armLabel: 'finally',
        astNode: stmt.finallyBlock,
        file,
        sf,
        parent: tryBranch,
        resolved: true,
      });
      walkStatement(stmt.finallyBlock, finallyArm, ctx, state);
    }
    return;
  }

  if (ts.isThrowStatement(stmt)) {
    const throwNode = emitNode(state, {
      kind: 'throw',
      symbol: 'throw',
      astNode: stmt,
      file,
      sf,
      parent,
      resolved: true,
    });

    const thrownExpr = unwrapParensAndAs(stmt.expression);
    let target: string;
    let staticKey: string | null = null;
    if (ts.isNewExpression(thrownExpr)) {
      const className = thrownExpr.expression.getText(sf);
      target = className;
      staticKey = className;
    } else if (ts.isIdentifier(thrownExpr)) {
      target = thrownExpr.text;
    } else {
      target = thrownExpr.getText(sf).slice(0, 120) || 'error';
    }

    emitEdge(state, {
      kind: 'throw',
      sourceNodeId: throwNode.id,
      target,
      staticKey,
      resolved: true,
      location: getLocation(stmt, file, sf),
    });

    walkExpression(stmt.expression, throwNode, ctx, state);
    return;
  }

  if (ts.isReturnStatement(stmt)) {
    const returnNode = emitNode(state, {
      kind: 'return',
      symbol: 'return',
      astNode: stmt,
      file,
      sf,
      parent,
      resolved: true,
    });
    if (stmt.expression !== undefined) {
      walkExpression(stmt.expression, returnNode, ctx, state);
    }
    return;
  }

  if (ts.isExpressionStatement(stmt)) {
    walkExpression(stmt.expression, parent, ctx, state);
    return;
  }

  if (ts.isVariableStatement(stmt)) {
    const currentScope = ctx.lexicalStack[ctx.lexicalStack.length - 1];
    for (const decl of stmt.declarationList.declarations) {
      if (decl.initializer === undefined) {
        continue;
      }
      const unwrapped = unwrapParensAndAs(decl.initializer);
      if (isFunctionLikeWithBody(unwrapped)) {
        if (ts.isIdentifier(decl.name) && currentScope !== undefined) {
          currentScope.bindings.set(
            decl.name.text,
            makeFunctionTarget(file, sf, decl.name.text, unwrapped),
          );
        }
        continue;
      }
      walkExpression(decl.initializer, parent, ctx, state);
    }
    return;
  }

  if (
    ts.isForStatement(stmt) ||
    ts.isForOfStatement(stmt) ||
    ts.isForInStatement(stmt) ||
    ts.isWhileStatement(stmt) ||
    ts.isDoStatement(stmt)
  ) {
    if (ts.isForStatement(stmt)) {
      if (stmt.initializer !== undefined) {
        if (ts.isVariableDeclarationList(stmt.initializer)) {
          for (const decl of stmt.initializer.declarations) {
            if (decl.initializer !== undefined) {
              walkExpression(decl.initializer, parent, ctx, state);
            }
          }
        } else {
          walkExpression(stmt.initializer, parent, ctx, state);
        }
      }
      if (stmt.condition !== undefined) {
        walkExpression(stmt.condition, parent, ctx, state);
      }
      if (stmt.incrementor !== undefined) {
        walkExpression(stmt.incrementor, parent, ctx, state);
      }
    } else if (ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
      walkExpression(stmt.expression, parent, ctx, state);
    } else {
      walkExpression(stmt.expression, parent, ctx, state);
    }
    walkStatement(stmt.statement, parent, ctx, state);
    return;
  }

  if (ts.isLabeledStatement(stmt)) {
    walkStatement(stmt.statement, parent, ctx, state);
  }
}

function classifyLogCall(callee: ts.Expression): string | null {
  const unwrapped = unwrapParensAndAs(callee);
  if (!ts.isPropertyAccessExpression(unwrapped)) {
    return null;
  }
  const recv = unwrapParensAndAs(unwrapped.expression);
  if (!ts.isIdentifier(recv)) {
    return null;
  }
  const allowed = LOG_SINK_METHODS.get(recv.text);
  if (allowed !== undefined && allowed.has(unwrapped.name.text)) {
    return `${recv.text}.${unwrapped.name.text}`;
  }
  return null;
}

function extractLogStaticKey(firstArg: ts.Expression | undefined): string | null {
  if (firstArg === undefined) {
    return null;
  }
  const unwrapped = unwrapParensAndAs(firstArg);
  if (ts.isStringLiteralLike(unwrapped)) {
    return unwrapped.text;
  }
  if (ts.isTemplateExpression(unwrapped) && unwrapped.head.text.trim().length > 0) {
    return unwrapped.head.text;
  }
  return null;
}

function classifyFeatureFlagCall(
  callee: ts.Expression,
  sf: ts.SourceFile,
): string | null {
  const unwrapped = unwrapParensAndAs(callee);
  if (ts.isIdentifier(unwrapped) && FLAG_FN_NAMES.has(unwrapped.text)) {
    return unwrapped.text;
  }
  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    FLAG_FN_NAMES.has(unwrapped.name.text)
  ) {
    return unwrapped.getText(sf);
  }
  return null;
}

function splitIdentifierWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[_\s-]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 0);
}

function isAllowedOutboundSendReceiver(expr: ts.Expression): boolean {
  const tailName = getTailIdentifierName(expr);
  if (tailName === null || tailName.length === 0) {
    return false;
  }
  const lower = tailName.toLowerCase();
  const words = splitIdentifierWords(tailName);
  if (
    NON_HTTP_SEND_RECEIVERS.has(lower) ||
    words.some((w) => NON_HTTP_SEND_RECEIVERS.has(w))
  ) {
    return false;
  }
  return (
    OUTBOUND_SEND_RECEIVERS.has(lower) ||
    words.some((w) => OUTBOUND_SEND_RECEIVERS.has(w))
  );
}

function classifyHttpEgress(
  call: ts.CallExpression,
  sf: ts.SourceFile,
): {
  readonly target: string;
  readonly staticKey: string | null;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
} | null {
  const callee = unwrapParensAndAs(call.expression);
  const arg0 = call.arguments[0];

  // fetch(url, ...)
  if (
    (ts.isIdentifier(callee) && callee.text === 'fetch') ||
    (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fetch')
  ) {
    const literalUrl = arg0 !== undefined ? getStringLiteralValue(arg0) : null;
    if (literalUrl !== null) {
      return { target: literalUrl, staticKey: literalUrl, resolved: true };
    }
    const targetText =
      arg0 !== undefined ? arg0.getText(sf).slice(0, 120) : 'fetch';
    return {
      target: targetText,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic HTTP request URL',
    };
  }

  // axios(config) or axios.get|post|...(url, ...)
  if (ts.isIdentifier(callee) && callee.text === 'axios') {
    if (arg0 !== undefined) {
      const lit = getStringLiteralValue(arg0);
      if (lit !== null) {
        return { target: lit, staticKey: lit, resolved: true };
      }
      const unwrappedArg = unwrapParensAndAs(arg0);
      if (ts.isObjectLiteralExpression(unwrappedArg)) {
        const urlProp = getObjectStringProp(unwrappedArg, 'url');
        if (urlProp !== null) {
          return { target: urlProp, staticKey: urlProp, resolved: true };
        }
      }
    }
    return {
      target: 'axios',
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic HTTP request URL',
    };
  }

  if (ts.isPropertyAccessExpression(callee)) {
    const recv = unwrapParensAndAs(callee.expression);
    const method = callee.name.text;

    if (
      ts.isIdentifier(recv) &&
      recv.text === 'axios' &&
      AXIOS_METHODS.has(method)
    ) {
      const lit = arg0 !== undefined ? getStringLiteralValue(arg0) : null;
      if (lit !== null) {
        return { target: lit, staticKey: lit, resolved: true };
      }
      if (arg0 !== undefined) {
        const unwrappedArg = unwrapParensAndAs(arg0);
        if (ts.isObjectLiteralExpression(unwrappedArg)) {
          const urlProp = getObjectStringProp(unwrappedArg, 'url');
          if (urlProp !== null) {
            return { target: urlProp, staticKey: urlProp, resolved: true };
          }
        }
      }
      return {
        target: `axios.${method}`,
        staticKey: null,
        resolved: false,
        unresolvedReason: 'Dynamic HTTP request URL',
      };
    }

    // *.emails.send(...)
    if (
      method === 'send' &&
      ts.isPropertyAccessExpression(recv) &&
      recv.name.text === 'emails'
    ) {
      const calleeText = callee.getText(sf);
      if (arg0 !== undefined) {
        const lit = getStringLiteralValue(arg0);
        if (lit !== null) {
          return { target: calleeText, staticKey: lit, resolved: true };
        }
        const unwrappedArg = unwrapParensAndAs(arg0);
        if (ts.isObjectLiteralExpression(unwrappedArg)) {
          const urlProp =
            getObjectStringProp(unwrappedArg, 'url') ??
            getObjectStringProp(unwrappedArg, 'to') ??
            'emails.send';
          return { target: calleeText, staticKey: urlProp, resolved: true };
        }
      }
      return {
        target: calleeText,
        staticKey: 'emails.send',
        resolved: true,
      };
    }

    // *.send(...) restricted to known outbound HTTP/email/webhook/API receivers
    if (method === 'send' && isAllowedOutboundSendReceiver(recv)) {
      const calleeText = callee.getText(sf);
      const lit = arg0 !== undefined ? getStringLiteralValue(arg0) : null;
      if (lit !== null) {
        return { target: calleeText, staticKey: lit, resolved: true };
      }
      if (arg0 !== undefined) {
        const unwrappedArg = unwrapParensAndAs(arg0);
        if (ts.isObjectLiteralExpression(unwrappedArg)) {
          const urlProp = getObjectStringProp(unwrappedArg, 'url');
          if (urlProp !== null) {
            return { target: calleeText, staticKey: urlProp, resolved: true };
          }
        }
      }
      return {
        target: calleeText,
        staticKey: null,
        resolved: false,
        unresolvedReason: 'Dynamic HTTP egress target',
      };
    }
  }

  return null;
}

function isFirestoreDbArg(arg: ts.Expression | undefined): boolean {
  if (arg === undefined) {
    return false;
  }
  const tailName = getTailIdentifierName(arg);
  return tailName !== null && /^(?:db|firestore)$/i.test(tailName);
}

function extractNestedFirestorePath(
  arg: ts.Expression | undefined,
): string | null {
  if (arg === undefined) {
    return null;
  }
  const unwrapped = unwrapParensAndAs(arg);
  if (!ts.isCallExpression(unwrapped)) {
    return null;
  }
  const innerCallee = unwrapParensAndAs(unwrapped.expression);
  const innerName = ts.isIdentifier(innerCallee)
    ? innerCallee.text
    : ts.isPropertyAccessExpression(innerCallee)
      ? innerCallee.name.text
      : null;
  if (innerName === 'collection' || innerName === 'doc') {
    const innerArg0 = unwrapped.arguments[0];
    const innerArg1 = unwrapped.arguments[1];
    return (
      (innerArg1 !== undefined ? getStringLiteralValue(innerArg1) : null) ??
      (innerArg0 !== undefined ? getStringLiteralValue(innerArg0) : null)
    );
  }
  return null;
}

function classifyDbQuery(
  call: ts.CallExpression,
  sf: ts.SourceFile,
  hasFirestoreImport: boolean,
): {
  readonly target: string;
  readonly staticKey: string | null;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
} | null {
  const callee = unwrapParensAndAs(call.expression);
  const arg0 = call.arguments[0];
  const arg1 = call.arguments[1];

  if (
    ts.isIdentifier(callee) &&
    FIRESTORE_CALL_NAMES.has(callee.text) &&
    (hasFirestoreImport || isFirestoreDbArg(arg0))
  ) {
    const colLiteral =
      (arg1 !== undefined ? getStringLiteralValue(arg1) : null) ??
      (arg0 !== undefined ? getStringLiteralValue(arg0) : null) ??
      extractNestedFirestorePath(arg0);
    if (colLiteral !== null) {
      return {
        target: callee.text,
        staticKey: colLiteral,
        resolved: true,
      };
    }
    return {
      target: callee.text,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic database target',
    };
  }

  if (!ts.isPropertyAccessExpression(callee)) {
    return null;
  }

  const calleeText = callee.getText(sf);
  const method = callee.name.text;
  const recv = unwrapParensAndAs(callee.expression);

  if (method === 'prepare') {
    const recvName = ts.isIdentifier(recv)
      ? recv.text
      : ts.isPropertyAccessExpression(recv)
        ? recv.name.text
        : '';
    if (isDbReceiverName(recvName)) {
      const sql = arg0 !== undefined ? getStringLiteralValue(arg0) : null;
      if (sql !== null) {
        return { target: calleeText, staticKey: sql, resolved: true };
      }
      return {
        target: calleeText,
        staticKey: null,
        resolved: false,
        unresolvedReason: 'Dynamic SQL query',
      };
    }
  }

  if (calleeText.startsWith('sqlite.')) {
    const sql = arg0 !== undefined ? getStringLiteralValue(arg0) : null;
    if (sql !== null) {
      return { target: calleeText, staticKey: sql, resolved: true };
    }
    return {
      target: calleeText,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic database target',
    };
  }

  if (calleeText.startsWith('prisma.')) {
    const staticKey = calleeText.slice('prisma.'.length);
    return {
      target: calleeText,
      staticKey: staticKey.length > 0 ? staticKey : calleeText,
      resolved: true,
    };
  }

  if (calleeText.startsWith('firestore.')) {
    const colLiteral =
      (arg0 !== undefined ? getStringLiteralValue(arg0) : null) ??
      extractNestedFirestorePath(arg0);
    if (colLiteral !== null) {
      return {
        target: calleeText,
        staticKey: colLiteral,
        resolved: true,
      };
    }
    return {
      target: calleeText,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic database target',
    };
  }

  return null;
}

function classifyEnvProperty(
  expr: ts.PropertyAccessExpression,
  sf: ts.SourceFile,
): { readonly target: string; readonly staticKey: string } | null {
  const base = unwrapParensAndAs(expr.expression);
  if (!ts.isPropertyAccessExpression(base) || base.name.text !== 'env') {
    return null;
  }
  const root = unwrapParensAndAs(base.expression);
  if (ts.isIdentifier(root) && root.text === 'process') {
    const name = expr.name.text;
    if (!FLAG_LIKE_ENV_RE.test(name)) {
      return null;
    }
    return { target: `process.env.${name}`, staticKey: name };
  }
  if (
    (ts.isMetaProperty(root) &&
      root.keywordToken === ts.SyntaxKind.ImportKeyword &&
      root.name.text === 'meta') ||
    (ts.isPropertyAccessExpression(root) &&
      root.name.text === 'meta' &&
      root.expression.kind === ts.SyntaxKind.ImportKeyword)
  ) {
    const name = expr.name.text;
    if (!FLAG_LIKE_ENV_RE.test(name)) {
      return null;
    }
    return { target: `import.meta.env.${name}`, staticKey: name };
  }
  void sf;
  return null;
}

function isLocalModeOnlyDeclarationOrLhs(ident: ts.Identifier): boolean {
  const p = ident.parent;
  if (ts.isPropertyAssignment(p) && p.name === ident) {
    return true;
  }
  if (ts.isShorthandPropertyAssignment(p) && p.name === ident) {
    return true;
  }
  if (ts.isVariableDeclaration(p) && p.name === ident) {
    return true;
  }
  if (ts.isParameter(p) && p.name === ident) {
    return true;
  }
  if (ts.isBindingElement(p) && (p.name === ident || p.propertyName === ident)) {
    return true;
  }
  if (
    ts.isBinaryExpression(p) &&
    p.left === ident &&
    p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return true;
  }
  return false;
}

function walkExpression(
  expr: ts.Node,
  parent: MutableNodeRecord,
  ctx: ScopeContext,
  state: ExtractGraphState,
): void {
  const { file, sourceFile: sf } = ctx;

  if (ts.isConditionalExpression(expr)) {
    const branchNode = emitNode(state, {
      kind: 'branch',
      symbol: '?:',
      condition: expr.condition.getText(sf),
      astNode: expr,
      file,
      sf,
      parent,
      resolved: true,
    });
    walkExpression(expr.condition, branchNode, ctx, state);

    const thenArm = emitNode(state, {
      kind: 'branch_arm',
      symbol: 'then',
      armLabel: 'then',
      astNode: expr.whenTrue,
      file,
      sf,
      parent: branchNode,
      resolved: true,
    });
    walkExpression(expr.whenTrue, thenArm, ctx, state);

    const elseArm = emitNode(state, {
      kind: 'branch_arm',
      symbol: 'else',
      armLabel: 'else',
      astNode: expr.whenFalse,
      file,
      sf,
      parent: branchNode,
      resolved: true,
    });
    walkExpression(expr.whenFalse, elseArm, ctx, state);
    return;
  }

  if (ts.isPropertyAccessExpression(expr)) {
    const envHit = classifyEnvProperty(expr, sf);
    if (envHit !== null) {
      const flagNode = emitNode(state, {
        kind: 'flag',
        symbol: envHit.target,
        condition: envHit.target,
        astNode: expr,
        file,
        sf,
        parent,
        resolved: true,
      });
      emitEdge(state, {
        kind: 'feature_flag',
        sourceNodeId: flagNode.id,
        target: envHit.target,
        staticKey: envHit.staticKey,
        resolved: true,
        location: getLocation(expr, file, sf),
      });
      return;
    }
    walkExpression(expr.expression, parent, ctx, state);
    return;
  }

  if (
    ts.isIdentifier(expr) &&
    expr.text === 'localModeOnly' &&
    !isLocalModeOnlyDeclarationOrLhs(expr)
  ) {
    const flagNode = emitNode(state, {
      kind: 'flag',
      symbol: 'localModeOnly',
      condition: 'localModeOnly',
      astNode: expr,
      file,
      sf,
      parent,
      resolved: true,
    });
    emitEdge(state, {
      kind: 'feature_flag',
      sourceNodeId: flagNode.id,
      target: 'localModeOnly',
      staticKey: 'localModeOnly',
      resolved: true,
      location: getLocation(expr, file, sf),
    });
    return;
  }

  if (ts.isCallExpression(expr)) {
    const callee = expr.expression;
    const loc = getLocation(expr, file, sf);

    // Dynamic import(expr)
    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      const arg0 = expr.arguments[0];
      if (arg0 !== undefined && getStringLiteralValue(arg0) === null) {
        emitNode(state, {
          kind: 'unresolved',
          symbol: expr.getText(sf).slice(0, 80),
          astNode: expr,
          file,
          sf,
          parent,
          resolved: false,
          unresolvedReason: 'Dynamic module import',
        });
      }
      for (const arg of expr.arguments) {
        walkExpression(arg, parent, ctx, state);
      }
      return;
    }

    // 1. feature_flag calls
    const flagFn = classifyFeatureFlagCall(callee, sf);
    if (flagFn !== null) {
      const arg0 = expr.arguments[0];
      const key = arg0 !== undefined ? getStringLiteralValue(arg0) : null;
      const flagNode = emitNode(state, {
        kind: 'flag',
        symbol: key !== null ? `${flagFn}:${key}` : flagFn,
        astNode: expr,
        file,
        sf,
        parent,
        resolved: key !== null,
        ...(key === null ? { unresolvedReason: 'Dynamic feature flag key' } : {}),
      });
      emitEdge(state, {
        kind: 'feature_flag',
        sourceNodeId: flagNode.id,
        target: key !== null ? `${flagFn}:${key}` : flagFn,
        staticKey: key,
        resolved: key !== null,
        ...(key === null ? { unresolvedReason: 'Dynamic feature flag key' } : {}),
        location: loc,
      });
      for (const arg of expr.arguments) {
        walkExpression(arg, flagNode, ctx, state);
      }
      return;
    }

    // 2. log_call
    const logSink = classifyLogCall(callee);
    if (logSink !== null) {
      const staticKey = extractLogStaticKey(expr.arguments[0]);
      const logNode = emitNode(state, {
        kind: 'log',
        symbol: logSink,
        astNode: expr,
        file,
        sf,
        parent,
        resolved: true,
      });
      emitEdge(state, {
        kind: 'log_call',
        sourceNodeId: logNode.id,
        target: logSink,
        staticKey,
        resolved: true,
        location: loc,
      });
      for (const arg of expr.arguments) {
        walkExpression(arg, logNode, ctx, state);
      }
      return;
    }

    // 3. ipc_invoke
    const indexedFile = state.indexedFiles.get(file);
    const unwrappedCallee = unwrapParensAndAs(callee);
    const isBareInvoke =
      ts.isIdentifier(unwrappedCallee) && unwrappedCallee.text === 'invoke';
    const invokeHelper = isBareInvoke
      ? resolveHelperCallTarget(callee, ctx, state)
      : null;
    if (
      indexedFile !== undefined &&
      isIpcInvokeCall(expr, indexedFile, invokeHelper !== null)
    ) {
      const arg0 = expr.arguments[0];
      const cmdName = arg0 !== undefined ? getStringLiteralValue(arg0) : null;
      const resolved = cmdName !== null;
      const node = emitNode(state, {
        kind: resolved ? 'call' : 'unresolved',
        symbol: cmdName !== null ? `invoke:${cmdName}` : 'invoke',
        astNode: expr,
        file,
        sf,
        parent,
        resolved,
        ...(!resolved
          ? { unresolvedReason: 'Dynamic IPC command name' }
          : {}),
      });
      emitEdge(state, {
        kind: 'ipc_invoke',
        sourceNodeId: node.id,
        target:
          cmdName ??
          (arg0 !== undefined ? arg0.getText(sf).slice(0, 120) : 'dynamic'),
        staticKey: cmdName,
        resolved,
        ...(!resolved
          ? { unresolvedReason: 'Dynamic IPC command name' }
          : {}),
        location: loc,
      });
      for (const arg of expr.arguments) {
        walkExpression(arg, node, ctx, state);
      }
      return;
    }

    // 4. Intra-repo helper function call (checked before http_egress/db_query so helpers like mailer.send walk into bodies)
    const helper = resolveHelperCallTarget(callee, ctx, state);
    if (helper !== null) {
      const helperIndexed = state.indexedFiles.get(helper.file);
      if (helperIndexed !== undefined) {
        if (
          ctx.depth < MAX_HELPER_DEPTH &&
          !ctx.visitedFns.has(helper.key)
        ) {
          const serviceNode = emitNode(state, {
            kind: 'service',
            symbol: helper.name,
            astNode: helper.node,
            file: helper.file,
            sf: helperIndexed.sourceFile,
            parent,
            foldable: true,
            resolved: true,
          });
          const nextVisited = new Set(ctx.visitedFns);
          nextVisited.add(helper.key);
          const helperStart = helper.node.getStart(helperIndexed.sourceFile);
          const helperEnd = helper.node.getEnd();
          const preservedStack =
            helper.file === ctx.file
              ? ctx.lexicalStack.filter(
                  (frame) =>
                    helperStart >= frame.start && helperEnd <= frame.end,
                )
              : [];
          const helperCtx: ScopeContext = {
            file: helper.file,
            sourceFile: helperIndexed.sourceFile,
            lexicalStack: preservedStack,
            visitedFns: nextVisited,
            depth: ctx.depth + 1,
          };
          walkConciseBody(helper.body, serviceNode, helperCtx, state);
        } else {
          emitNode(state, {
            kind: 'call',
            symbol: helper.name,
            astNode: expr,
            file,
            sf,
            parent,
            resolved: true,
          });
        }
        for (const arg of expr.arguments) {
          walkExpression(arg, parent, ctx, state);
        }
        return;
      }
    }

    // 5. http_egress
    const httpHit = classifyHttpEgress(expr, sf);
    if (httpHit !== null) {
      const node = emitNode(state, {
        kind: httpHit.resolved ? 'call' : 'unresolved',
        symbol: callee.getText(sf),
        astNode: expr,
        file,
        sf,
        parent,
        resolved: httpHit.resolved,
        ...(httpHit.unresolvedReason !== undefined
          ? { unresolvedReason: httpHit.unresolvedReason }
          : {}),
      });
      emitEdge(state, {
        kind: 'http_egress',
        sourceNodeId: node.id,
        target: httpHit.target,
        staticKey: httpHit.staticKey,
        resolved: httpHit.resolved,
        ...(httpHit.unresolvedReason !== undefined
          ? { unresolvedReason: httpHit.unresolvedReason }
          : {}),
        location: loc,
      });
      walkExpression(callee, node, ctx, state);
      for (const arg of expr.arguments) {
        walkExpression(arg, node, ctx, state);
      }
      return;
    }

    // 6. db_query
    const dbHit = classifyDbQuery(
      expr,
      sf,
      indexedFile?.hasFirestoreImport ?? false,
    );
    if (dbHit !== null) {
      const node = emitNode(state, {
        kind: dbHit.resolved ? 'call' : 'unresolved',
        symbol: dbHit.target,
        astNode: expr,
        file,
        sf,
        parent,
        resolved: dbHit.resolved,
        ...(dbHit.unresolvedReason !== undefined
          ? { unresolvedReason: dbHit.unresolvedReason }
          : {}),
      });
      emitEdge(state, {
        kind: 'db_query',
        sourceNodeId: node.id,
        target: dbHit.target,
        staticKey: dbHit.staticKey,
        resolved: dbHit.resolved,
        ...(dbHit.unresolvedReason !== undefined
          ? { unresolvedReason: dbHit.unresolvedReason }
          : {}),
        location: loc,
      });
      walkExpression(callee, node, ctx, state);
      for (const arg of expr.arguments) {
        walkExpression(arg, node, ctx, state);
      }
      return;
    }

    // 7. Generic call: walk receiver/callee and arguments (including inline callbacks)
    walkExpression(callee, parent, ctx, state);
    for (const arg of expr.arguments) {
      const unwrappedArg = unwrapParensAndAs(arg);
      if (isFunctionLikeWithBody(unwrappedArg)) {
        walkConciseBody(unwrappedArg.body, parent, ctx, state);
      } else {
        walkExpression(arg, parent, ctx, state);
      }
    }
    return;
  }

  // Walk inline JSX event handlers / render callbacks (e.g. onClick={() => invoke(...)})
  if (ts.isJsxExpression(expr) && expr.expression !== undefined) {
    const inner = unwrapParensAndAs(expr.expression);
    if (isFunctionLikeWithBody(inner)) {
      walkConciseBody(inner.body, parent, ctx, state);
      return;
    }
    if (ts.isIdentifier(inner)) {
      const indexedFile = state.indexedFiles.get(file);
      if (indexedFile !== undefined) {
        const localHandler = resolveLocalFromScopes(
          inner.text,
          ctx,
          indexedFile,
        );
        if (
          localHandler !== null &&
          ctx.depth < MAX_HELPER_DEPTH &&
          !ctx.visitedFns.has(localHandler.key)
        ) {
          const nextVisited = new Set(ctx.visitedFns);
          nextVisited.add(localHandler.key);
          walkConciseBody(
            localHandler.body,
            parent,
            { ...ctx, visitedFns: nextVisited, depth: ctx.depth + 1 },
            state,
          );
          return;
        }
      }
    }
    walkExpression(expr.expression, parent, ctx, state);
    return;
  }

  // Stop at nested function definitions unless walked via callback/helper
  if (
    ts.isArrowFunction(expr) ||
    ts.isFunctionExpression(expr) ||
    ts.isFunctionDeclaration(expr)
  ) {
    return;
  }

  ts.forEachChild(expr, (child) => {
    walkExpression(child, parent, ctx, state);
  });
}

function walkMiddlewareExpression(
  mw: ts.Expression,
  rootNode: MutableNodeRecord,
  baseCtx: ScopeContext,
  state: ExtractGraphState,
): void {
  const unwrapped = unwrapParensAndAs(mw);
  if (isFunctionLikeWithBody(unwrapped)) {
    const mwName =
      ts.isFunctionExpression(unwrapped) && unwrapped.name !== undefined
        ? unwrapped.name.text
        : 'middleware';
    const serviceNode = emitNode(state, {
      kind: 'service',
      symbol: mwName,
      astNode: unwrapped,
      file: baseCtx.file,
      sf: baseCtx.sourceFile,
      parent: rootNode,
      foldable: true,
      resolved: true,
    });
    walkConciseBody(
      unwrapped.body,
      serviceNode,
      { ...baseCtx, depth: baseCtx.depth + 1 },
      state,
    );
    return;
  }

  if (ts.isIdentifier(unwrapped) || ts.isPropertyAccessExpression(unwrapped)) {
    const mwTarget = resolveHelperCallTarget(unwrapped, baseCtx, state);
    if (mwTarget !== null) {
      const mwIndexed = state.indexedFiles.get(mwTarget.file);
      if (mwIndexed !== undefined && !baseCtx.visitedFns.has(mwTarget.key)) {
        const serviceNode = emitNode(state, {
          kind: 'service',
          symbol: mwTarget.name,
          astNode: mwTarget.node,
          file: mwTarget.file,
          sf: mwIndexed.sourceFile,
          parent: rootNode,
          foldable: true,
          resolved: true,
        });
        const nextVisited = new Set(baseCtx.visitedFns);
        nextVisited.add(mwTarget.key);
        const mwStart = mwTarget.node.getStart(mwIndexed.sourceFile);
        const mwEnd = mwTarget.node.getEnd();
        const preservedStack =
          mwTarget.file === baseCtx.file
            ? baseCtx.lexicalStack.filter(
                (frame) => mwStart >= frame.start && mwEnd <= frame.end,
              )
            : [];
        walkConciseBody(
          mwTarget.body,
          serviceNode,
          {
            file: mwTarget.file,
            sourceFile: mwIndexed.sourceFile,
            lexicalStack: preservedStack,
            visitedFns: nextVisited,
            depth: baseCtx.depth + 1,
          },
          state,
        );
        return;
      }
    }
  }

  walkExpression(mw, rootNode, baseCtx, state);
}

function buildEntryPointGraph(
  spec: DetectedEntrySpec,
  indexed: IndexedFile,
  commitSha: string,
  indexedFiles: ReadonlyMap<string, IndexedFile>,
  resolver: ImportResolver,
): {
  readonly entryPoint: EntryPoint;
  readonly nodes: readonly CodeNode[];
  readonly edges: readonly BoundaryEdge[];
} {
  const { relPath, sourceFile } = indexed;
  const loc = getLocation(spec.astNode, relPath, sourceFile);
  const idHash = shortIdHash(
    `${spec.kind}|${relPath}|${loc.line}|${loc.column ?? 1}|${spec.symbol}|${spec.label}`,
  );
  const entryId = `ep:${spec.kind}:${relPath}:${loc.line}:${idHash}`;

  const entryPoint: EntryPoint = {
    id: entryId,
    kind: spec.kind,
    symbol: spec.symbol,
    label: spec.label,
    file: relPath,
    line: loc.line,
    ...(loc.endLine !== undefined ? { endLine: loc.endLine } : {}),
    commitSha,
    astHash: hashAstText(spec.astNode.getText(sourceFile)),
    language: 'typescript',
  };

  const state: ExtractGraphState = {
    entryPointId: entryId,
    nodes: [],
    edges: [],
    indexedFiles,
    resolver,
    nextNodeIdx: 0,
    nextEdgeIdx: 0,
  };

  const rootNode = emitNode(state, {
    kind: 'entry',
    symbol: spec.symbol,
    astNode: spec.astNode,
    file: relPath,
    sf: sourceFile,
    parent: null,
    resolved: spec.handler !== null,
    ...(spec.handler === null && spec.unresolvedReason !== undefined
      ? { unresolvedReason: spec.unresolvedReason }
      : {}),
  });

  const baseCtx: ScopeContext = {
    file: relPath,
    sourceFile,
    lexicalStack: [],
    visitedFns: new Set<string>(
      spec.handler !== null ? [spec.handler.key] : [],
    ),
    depth: 0,
  };

  for (const mw of spec.extraMiddlewares) {
    walkMiddlewareExpression(mw, rootNode, baseCtx, state);
  }

  if (spec.handler !== null) {
    const handlerIndexed = state.indexedFiles.get(spec.handler.file);
    const handlerSf = handlerIndexed?.sourceFile ?? sourceFile;
    walkConciseBody(
      spec.handler.body,
      rootNode,
      {
        ...baseCtx,
        file: spec.handler.file,
        sourceFile: handlerSf,
      },
      state,
    );
  }

  const frozenNodes: CodeNode[] = state.nodes.map((n) => ({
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
    edges: state.edges,
  };
}

/**
 * Create the deterministic TypeScript / TSX static extraction adapter
 * (`language: 'typescript'`).
 */
export function createTypeScriptAdapter(): LanguageAdapter {
  return {
    language: 'typescript',
    extract(ctx: AdapterExtractContext): AdapterExtractResult {
      const tsFiles = ctx.files
        .filter(isIncludedTypeScriptFile)
        .sort(compareUtf16);

      const resolver = createImportResolver(ctx.files, ctx.readFile);
      const indexedFiles = new Map<string, IndexedFile>();

      for (const relPath of tsFiles) {
        const content = ctx.readFile(relPath);
        indexedFiles.set(relPath, indexTypeScriptFile(relPath, content, resolver));
      }

      const entryPoints: EntryPoint[] = [];
      const nodes: CodeNode[] = [];
      const boundaryEdges: BoundaryEdge[] = [];

      for (const relPath of tsFiles) {
        const indexed = indexedFiles.get(relPath);
        if (indexed === undefined) {
          continue;
        }
        const specs = detectEntryPointsForFile(indexed, indexedFiles);
        for (const spec of specs) {
          const graph = buildEntryPointGraph(
            spec,
            indexed,
            ctx.commitSha,
            indexedFiles,
            resolver,
          );
          entryPoints.push(graph.entryPoint);
          nodes.push(...graph.nodes);
          boundaryEdges.push(...graph.edges);
        }
      }

      return {
        language: 'typescript',
        compilerVersion: ts.version,
        entryPoints,
        nodes,
        boundaryEdges,
        sourceFileCount: tsFiles.length,
      };
    },
  };
}
