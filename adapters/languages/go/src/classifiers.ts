import type Parser from 'tree-sitter';
import {
  baseTypeName,
  extractGoStringLiteral,
  extractGoStringPrefix,
  extractParams,
  getCallArgs,
  joinRoutePaths,
  normalizeWhitespace,
  unwrapParens,
} from './ast-utils.js';

const GO_122_PATTERN_RE =
  /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|CONNECT|TRACE)\s+(\S.*)$/;

const GIN_ECHO_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'Any',
]);

const CHI_FIBER_METHODS: ReadonlySet<string> = new Set([
  'Get',
  'Post',
  'Put',
  'Patch',
  'Delete',
  'Head',
  'Options',
]);

const STDLIB_HTTP_METHODS: ReadonlyMap<string, string> = new Map([
  ['http.MethodGet', 'GET'],
  ['http.MethodPost', 'POST'],
  ['http.MethodPut', 'PUT'],
  ['http.MethodPatch', 'PATCH'],
  ['http.MethodDelete', 'DELETE'],
  ['http.MethodHead', 'HEAD'],
  ['http.MethodOptions', 'OPTIONS'],
]);

const NON_HANDLER_ARG_TYPES: ReadonlySet<string> = new Set([
  'interpreted_string_literal',
  'raw_string_literal',
  'int_literal',
  'float_literal',
  'imaginary_literal',
  'rune_literal',
  'true',
  'false',
  'nil',
  'unary_expression',
  'binary_expression',
]);

const RESTY_HTTP_METHODS: ReadonlySet<string> = new Set([
  'Get',
  'Post',
  'Put',
  'Patch',
  'Delete',
  'Head',
  'Options',
  'Execute',
]);

const SQL_DIRECT_METHODS: ReadonlySet<string> = new Set([
  'Query',
  'QueryContext',
  'QueryRow',
  'QueryRowContext',
  'Exec',
  'ExecContext',
  'Prepare',
  'PrepareContext',
  'SendBatch',
]);

const SQLX_DEST_FIRST_METHODS: ReadonlySet<string> = new Set([
  'Select',
  'SelectContext',
  'Get',
  'GetContext',
]);

const SQLX_SQL_FIRST_METHODS: ReadonlySet<string> = new Set([
  'NamedExec',
  'NamedExecContext',
  'NamedQuery',
  'NamedQueryContext',
  'Queryx',
  'QueryxContext',
  'QueryRowx',
  'QueryRowxContext',
]);

const GORM_TERMINAL_METHODS: ReadonlySet<string> = new Set([
  'Find',
  'Create',
  'First',
  'Last',
  'Take',
]);

const GORM_CHAIN_BUILDERS: ReadonlySet<string> = new Set([
  'Where',
  'Model',
  'Table',
  'WithContext',
  'Preload',
  'Joins',
  'Select',
  'Omit',
  'Order',
  'Limit',
  'Offset',
  'Group',
  'Having',
  'Unscoped',
  'Session',
  'Debug',
]);

const SLOG_METHODS: ReadonlyMap<string, number> = new Map([
  ['Info', 0],
  ['Warn', 0],
  ['Error', 0],
  ['Debug', 0],
  ['InfoContext', 1],
  ['WarnContext', 1],
  ['ErrorContext', 1],
  ['DebugContext', 1],
  ['Log', 2],
  ['LogAttrs', 2],
]);

const STDLIB_LOG_METHODS: ReadonlySet<string> = new Set([
  'Print',
  'Printf',
  'Println',
  'Fatal',
  'Fatalf',
  'Fatalln',
  'Panic',
  'Panicf',
  'Panicln',
]);

const LOGGER_METHODS: ReadonlySet<string> = new Set([
  'Info',
  'Infof',
  'Infoln',
  'Infow',
  'Warn',
  'Warnf',
  'Warnln',
  'Warnw',
  'Error',
  'Errorf',
  'Errorln',
  'Errorw',
  'Debug',
  'Debugf',
  'Debugln',
  'Debugw',
  'Fatal',
  'Fatalf',
  'Fatalln',
  'Fatalw',
  'Panic',
  'Panicf',
  'Panicln',
  'Panicw',
  'DPanic',
  'DPanicf',
  'DPanicw',
  'Trace',
  'Tracef',
  'Print',
  'Printf',
  'Println',
]);

const LAUNCHDARKLY_METHODS: ReadonlySet<string> = new Set([
  'BoolVariation',
  'BoolVariationDetail',
  'StringVariation',
  'IntVariation',
  'Float64Variation',
  'JSONVariation',
]);

const OPENFEATURE_METHODS: ReadonlySet<string> = new Set([
  'BooleanValue',
  'BooleanValueDetails',
  'StringValue',
  'IntValue',
  'FloatValue',
  'ObjectValue',
]);

const UNLEASH_METHODS: ReadonlySet<string> = new Set([
  'IsEnabled',
  'GetVariant',
]);

const FEATURE_ENV_PREFIX_RE = /^(?:ENABLE_|FEATURE_|FF_)/;

const GRPC_OR_PROTO_IMPORT_RE =
  /google\.golang\.org\/(?:grpc|protobuf)|(?:^|\/)(?:pb|proto|protobuf|grpc)(?:v\d+)?(?:$|\/)/i;
const GQLGEN_OR_GRAPHQL_IMPORT_RE =
  /99designs\/gqlgen|gqlgen|graphql|\/generated(?:$|\/)/i;
const NON_GRPC_CLIENT_PREFIX_RE =
  /^(?:redis|s3|stripe|sql|mongo|kafka|http|ld|flag|resty|cache|storage|aws|gcp)/i;
const PROTO_TYPE_QUALIFIER_RE =
  /^(?:[A-Za-z0-9_]*pb|proto[A-Za-z0-9_]*)\./i;

function hasMatchingImport(
  fileImports: ReadonlyMap<string, string> | undefined,
  pattern: RegExp,
): boolean {
  if (fileImports === undefined) {
    return false;
  }
  for (const importPath of fileImports.values()) {
    if (pattern.test(importPath)) {
      return true;
    }
  }
  return false;
}

export interface RouteRegistration {
  readonly label: string;
  readonly method: string;
  readonly path: string;
  readonly handlerExpr: Parser.SyntaxNode;
  readonly middlewareExprs: readonly Parser.SyntaxNode[];
  readonly callNode: Parser.SyntaxNode;
  readonly consumedCallNodes: readonly Parser.SyntaxNode[];
}

export interface HttpEgressMatch {
  readonly target: string;
  readonly staticKey: string | null;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
}

export interface DbQueryMatch {
  readonly target: string;
  readonly staticKey: string | null;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
}

export interface LogCallMatch {
  readonly target: string;
  readonly staticKey: string | null;
}

export interface FeatureFlagMatch {
  readonly target: string;
  readonly staticKey: string | null;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
}

export interface ThrowMatch {
  readonly target: string;
  readonly staticKey: string | null;
}

export interface GrpcInvokeMatch {
  readonly target: string;
  readonly staticKey: string;
}

function isPlausibleHandlerExpr(node: Parser.SyntaxNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  const unwrapped = unwrapParens(node);
  return !NON_HANDLER_ARG_TYPES.has(unwrapped.type);
}

function looksLikeContextExpr(
  node: Parser.SyntaxNode | undefined,
  localVarTypes?: ReadonlyMap<string, string>,
): boolean {
  if (node === undefined) {
    return false;
  }
  const text = normalizeWhitespace(node.text);
  if (
    /^(?:ctx|context|[a-zA-Z0-9_]*Ctx)$/.test(text) ||
    text.startsWith('context.') ||
    text.endsWith('.Context()')
  ) {
    return true;
  }
  const varType = localVarTypes?.get(text);
  return varType !== undefined && /(?:^|\.)Context$/.test(varType);
}

function unwrapHttpHandlerFunc(node: Parser.SyntaxNode): Parser.SyntaxNode {
  const unwrapped = unwrapParens(node);
  if (unwrapped.type !== 'call_expression') {
    return unwrapped;
  }
  const fnNode = unwrapped.childForFieldName('function');
  if (
    fnNode !== null &&
    fnNode.type === 'selector_expression' &&
    fnNode.childForFieldName('operand')?.text === 'http' &&
    fnNode.childForFieldName('field')?.text === 'HandlerFunc'
  ) {
    const args = getCallArgs(unwrapped);
    if (args[0] !== undefined) {
      return unwrapParens(args[0]);
    }
  }
  return unwrapped;
}

/** Resolve any accumulated route-group prefix for a router receiver expression. */
export function resolveGroupPrefix(
  receiverNode: Parser.SyntaxNode,
  groupPrefixes: ReadonlyMap<string, string>,
): string {
  const unwrapped = unwrapParens(receiverNode);
  if (unwrapped.type === 'identifier') {
    return groupPrefixes.get(unwrapped.text) ?? '';
  }
  if (unwrapped.type === 'call_expression') {
    const fn = unwrapped.childForFieldName('function');
    if (
      fn !== null &&
      fn.type === 'selector_expression' &&
      fn.childForFieldName('field')?.text === 'Group'
    ) {
      const parentOperand = fn.childForFieldName('operand');
      const args = getCallArgs(unwrapped);
      const groupArg = args[0] !== undefined ? extractGoStringLiteral(args[0]) : null;
      if (groupArg !== null) {
        const parentPrefix =
          parentOperand !== null
            ? resolveGroupPrefix(parentOperand, groupPrefixes)
            : '';
        return joinRoutePaths(parentPrefix, groupArg);
      }
    }
  }
  return '';
}

function parseNetHttpPattern(pattern: string): {
  readonly method: string;
  readonly path: string;
} {
  const match = GO_122_PATTERN_RE.exec(pattern.trim());
  if (match !== null) {
    const method = match[1] ?? 'ANY';
    const path = (match[2] ?? '/').trim();
    return { method, path };
  }
  return { method: 'ANY', path: pattern };
}

/**
 * Classify Go HTTP route registrations across `net/http` (including Go 1.22
 * `"METHOD /path"` patterns), Gin, Echo, Chi, Fiber, and Gorilla Mux.
 */
export function classifyHttpRouteCall(
  callNode: Parser.SyntaxNode,
  groupPrefixes: ReadonlyMap<string, string>,
): RouteRegistration[] {
  const fnNode = callNode.childForFieldName('function');
  if (fnNode === null || fnNode.type !== 'selector_expression') {
    return [];
  }
  const operand = fnNode.childForFieldName('operand');
  const field = fnNode.childForFieldName('field');
  if (operand === null || field === null) {
    return [];
  }
  const methodName = field.text;
  const args = getCallArgs(callNode);

  // 1. Gorilla Mux chained: r.HandleFunc("/path", h).Methods("GET", "POST")
  if (methodName === 'Methods' && operand.type === 'call_expression') {
    const innerFn = operand.childForFieldName('function');
    if (innerFn !== null && innerFn.type === 'selector_expression') {
      const innerField = innerFn.childForFieldName('field')?.text;
      if (innerField === 'HandleFunc' || innerField === 'Handle') {
        const innerOperand = innerFn.childForFieldName('operand');
        const innerArgs = getCallArgs(operand);
        const pattern = extractGoStringLiteral(innerArgs[0]);
        const handlerArg = innerArgs[1];
        if (pattern !== null && isPlausibleHandlerExpr(handlerArg)) {
          const methods: string[] = [];
          for (const mArg of args) {
            const unwrappedArg = unwrapParens(mArg);
            const mStr = extractGoStringLiteral(unwrappedArg);
            if (mStr !== null && mStr.length > 0) {
              methods.push(mStr.toUpperCase());
            } else {
              const mapped = STDLIB_HTTP_METHODS.get(
                normalizeWhitespace(unwrappedArg.text),
              );
              if (mapped !== undefined) {
                methods.push(mapped);
              }
            }
          }
          const finalMethods = methods.length > 0 ? methods : ['ANY'];
          const prefix =
            innerOperand !== null
              ? resolveGroupPrefix(innerOperand, groupPrefixes)
              : '';
          const fullPath = joinRoutePaths(prefix, pattern);
          const handlerExpr = unwrapHttpHandlerFunc(handlerArg!);
          return finalMethods.map((httpMethod) => ({
            label: `${httpMethod} ${fullPath}`,
            method: httpMethod,
            path: fullPath,
            handlerExpr,
            middlewareExprs: [],
            callNode,
            consumedCallNodes: [operand],
          }));
        }
      }
    }
  }

  // 2. net/http or ServeMux or un-chained Gorilla Mux: HandleFunc / Handle
  if (methodName === 'HandleFunc' || methodName === 'Handle') {
    const pattern = extractGoStringLiteral(args[0]);
    const handlerArg = args[1];
    if (pattern !== null && isPlausibleHandlerExpr(handlerArg)) {
      const parsed = parseNetHttpPattern(pattern);
      const prefix = resolveGroupPrefix(operand, groupPrefixes);
      const fullPath = joinRoutePaths(prefix, parsed.path);
      return [
        {
          label: `${parsed.method} ${fullPath}`,
          method: parsed.method,
          path: fullPath,
          handlerExpr: unwrapHttpHandlerFunc(handlerArg!),
          middlewareExprs: [],
          callNode,
          consumedCallNodes: [],
        },
      ];
    }
  }

  // 3. Gin / Echo / Chi Handle(method, path, ...handlers) / MethodFunc / Method
  if (
    (methodName === 'Handle' ||
      methodName === 'Method' ||
      methodName === 'MethodFunc') &&
    args.length >= 3
  ) {
    const httpMethod = extractGoStringLiteral(args[0]);
    const routePath = extractGoStringLiteral(args[1]);
    const restArgs = args.slice(2);
    const lastArg = restArgs[restArgs.length - 1];
    if (
      httpMethod !== null &&
      routePath !== null &&
      isPlausibleHandlerExpr(lastArg)
    ) {
      const prefix = resolveGroupPrefix(operand, groupPrefixes);
      const fullPath = joinRoutePaths(prefix, routePath);
      const upperMethod = httpMethod.toUpperCase();
      return [
        {
          label: `${upperMethod} ${fullPath}`,
          method: upperMethod,
          path: fullPath,
          handlerExpr: unwrapHttpHandlerFunc(lastArg!),
          middlewareExprs: restArgs.slice(0, -1),
          callNode,
          consumedCallNodes: [],
        },
      ];
    }
  }

  // 4. Gin / Echo (GET/POST/...) & Chi / Fiber (Get/Post/...)
  if (
    (GIN_ECHO_METHODS.has(methodName) || CHI_FIBER_METHODS.has(methodName)) &&
    args.length >= 2
  ) {
    const operandText = normalizeWhitespace(operand.text);
    const { rootText } = collectCallChainMethods(operand);
    if (
      operandText === 'http' ||
      /Client$/i.test(operandText) ||
      /Client$/i.test(rootText)
    ) {
      return [];
    }
    const routePath = extractGoStringLiteral(args[0]);
    const restArgs = args.slice(1);
    const lastArg = restArgs[restArgs.length - 1];
    const prefix = resolveGroupPrefix(operand, groupPrefixes);
    if (
      routePath !== null &&
      (routePath.startsWith('/') || (routePath === '' && prefix.length > 0)) &&
      isPlausibleHandlerExpr(lastArg)
    ) {
      const fullPath = joinRoutePaths(prefix, routePath);
      const upperMethod = methodName.toUpperCase();
      return [
        {
          label: `${upperMethod} ${fullPath}`,
          method: upperMethod,
          path: fullPath,
          handlerExpr: unwrapHttpHandlerFunc(lastArg!),
          middlewareExprs: restArgs.slice(0, -1),
          callNode,
          consumedCallNodes: [],
        },
      ];
    }
  }

  return [];
}

/** Return true if a method declaration is a `gqlgen` GraphQL resolver method. */
export function isGqlgenResolverMethod(
  methodNode: Parser.SyntaxNode,
  structFieldTypes?: ReadonlyMap<string, ReadonlyMap<string, string>>,
  fileImports?: ReadonlyMap<string, string>,
): boolean {
  if (methodNode.type !== 'method_declaration') {
    return false;
  }
  const nameNode = methodNode.childForFieldName('name');
  if (nameNode === null || !/^[A-Z]/.test(nameNode.text)) {
    return false;
  }
  const receiver = methodNode.childForFieldName('receiver');
  const receiverBindings = extractParams(receiver);
  if (receiverBindings.length !== 1) {
    return false;
  }
  const recvBase = baseTypeName(receiverBindings[0]?.typeText ?? null);
  if (recvBase === null || !/resolver$/i.test(recvBase)) {
    return false;
  }
  const params = extractParams(methodNode.childForFieldName('parameters'));
  if (params[0]?.typeText !== 'context.Context') {
    return false;
  }

  const isSpecificResolverRole =
    /^(?:query|mutation|subscription)Resolver$/i.test(recvBase);
  const fieldMap = structFieldTypes?.get(recvBase);
  let embedsResolver = false;
  if (fieldMap !== undefined) {
    for (const [fieldKey, fieldType] of fieldMap) {
      const embeddedBase = baseTypeName(fieldType) ?? fieldKey;
      if (/Resolver$/.test(embeddedBase)) {
        embedsResolver = true;
        break;
      }
    }
  }
  const hasGqlgenImport = hasMatchingImport(
    fileImports,
    GQLGEN_OR_GRAPHQL_IMPORT_RE,
  );
  return isSpecificResolverRole || embedsResolver || hasGqlgenImport;
}

/** Return true if a method declaration matches a gRPC unary server handler. */
export function isGrpcUnaryServerMethod(
  methodNode: Parser.SyntaxNode,
  structFieldTypes?: ReadonlyMap<string, ReadonlyMap<string, string>>,
  fileImports?: ReadonlyMap<string, string>,
): boolean {
  if (methodNode.type !== 'method_declaration') {
    return false;
  }
  const nameNode = methodNode.childForFieldName('name');
  if (nameNode === null || !/^[A-Z]/.test(nameNode.text)) {
    return false;
  }
  const receiverBindings = extractParams(methodNode.childForFieldName('receiver'));
  if (receiverBindings.length !== 1) {
    return false;
  }
  const recvBase = baseTypeName(receiverBindings[0]?.typeText ?? null);
  if (recvBase === null) {
    return false;
  }
  if (
    /(?:Client|Repo|Repository|Store|Mock|Gateway|Adapter)$/i.test(recvBase) ||
    /^Mock(?:[A-Z]|$)/.test(recvBase)
  ) {
    return false;
  }
  const fieldMap = structFieldTypes?.get(recvBase);
  let embedsUnimplementedServer = false;
  if (fieldMap !== undefined) {
    for (const [fieldKey, fieldType] of fieldMap) {
      const embeddedBase = baseTypeName(fieldType) ?? fieldKey;
      if (/^(?:Unimplemented|Unsafe).*Server$/.test(embeddedBase)) {
        embedsUnimplementedServer = true;
        break;
      }
    }
  }
  const hasGrpcImport = hasMatchingImport(fileImports, GRPC_OR_PROTO_IMPORT_RE);
  const isServerOrHandlerReceiver = /(?:Server|Handler)$/.test(recvBase);
  if (
    !embedsUnimplementedServer &&
    !(hasGrpcImport && isServerOrHandlerReceiver)
  ) {
    return false;
  }
  const params = extractParams(methodNode.childForFieldName('parameters'));
  if (params.length !== 2) {
    return false;
  }
  const p0 = params[0];
  const p1 = params[1];
  if (p0 === undefined || p1 === undefined) {
    return false;
  }
  if (p0.typeText !== 'context.Context') {
    return false;
  }
  if (p1.typeNode === null || p1.typeNode.type !== 'pointer_type') {
    return false;
  }
  const resultNode = methodNode.childForFieldName('result');
  if (resultNode === null || resultNode.type !== 'parameter_list') {
    return false;
  }
  const results = extractParams(resultNode);
  if (results.length !== 2) {
    return false;
  }
  const r0 = results[0];
  const r1 = results[1];
  if (r0 === undefined || r1 === undefined) {
    return false;
  }
  return (
    r0.typeNode !== null &&
    r0.typeNode.type === 'pointer_type' &&
    r1.typeText === 'error'
  );
}

/** Collect the selector/call chain for a call expression receiver. */
function collectCallChainMethods(node: Parser.SyntaxNode): {
  readonly rootText: string;
  readonly baseSelectorText: string;
  readonly chainCalls: readonly Parser.SyntaxNode[];
} {
  const chainCalls: Parser.SyntaxNode[] = [];
  let current: Parser.SyntaxNode = unwrapParens(node);
  let baseSelectorNode: Parser.SyntaxNode | null = null;
  while (true) {
    if (current.type === 'call_expression') {
      chainCalls.push(current);
      const fn = current.childForFieldName('function');
      if (fn !== null && fn.type === 'selector_expression') {
        const operand = fn.childForFieldName('operand');
        if (operand !== null) {
          current = unwrapParens(operand);
          continue;
        }
      }
      break;
    }
    if (baseSelectorNode === null) {
      baseSelectorNode = current;
    }
    if (current.type === 'selector_expression') {
      const operand = current.childForFieldName('operand');
      if (operand !== null) {
        current = unwrapParens(operand);
        continue;
      }
    }
    break;
  }
  const rootText = normalizeWhitespace(current.text);
  const baseSelectorText =
    baseSelectorNode !== null
      ? normalizeWhitespace(baseSelectorNode.text)
      : rootText;
  return { rootText, baseSelectorText, chainCalls };
}

/** Classify outbound HTTP client calls (`net/http`, `client.Do`, `resty`). */
export function classifyHttpEgressCall(
  callNode: Parser.SyntaxNode,
  localReqUrls: ReadonlyMap<string, string | null>,
  localRestyVars: ReadonlySet<string>,
): HttpEgressMatch | null {
  const fnNode = callNode.childForFieldName('function');
  if (fnNode === null || fnNode.type !== 'selector_expression') {
    return null;
  }
  const operand = fnNode.childForFieldName('operand');
  const field = fnNode.childForFieldName('field');
  if (operand === null || field === null) {
    return null;
  }
  const method = field.text;
  const recvText = normalizeWhitespace(operand.text);
  const args = getCallArgs(callNode);

  // 1. stdlib http.Get / http.Post / http.PostForm / http.Head
  if (
    recvText === 'http' &&
    (method === 'Get' ||
      method === 'Post' ||
      method === 'PostForm' ||
      method === 'Head') &&
    args.length >= 1
  ) {
    const url = extractGoStringLiteral(args[0]);
    if (url !== null) {
      return { target: url, staticKey: url, resolved: true };
    }
    return {
      target: `http.${method}`,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic HTTP request URL',
    };
  }

  // 2. client.Do(req)
  if (method === 'Do' && args.length === 1) {
    const arg0 = args[0]!;
    const arg0Unwrapped = unwrapParens(arg0);
    if (arg0Unwrapped.type === 'func_literal') {
      return null;
    }
    const argText = normalizeWhitespace(arg0.text);
    const hasTrackedReq = localReqUrls.has(argText);
    const looksLikeHttpClient =
      /client|http/i.test(recvText) ||
      hasTrackedReq ||
      /(?:^|\.)req(?:uest)?$/i.test(argText);
    if (looksLikeHttpClient && !/^once$/i.test(recvText)) {
      const trackedUrl = localReqUrls.get(argText) ?? null;
      if (trackedUrl !== null) {
        return { target: trackedUrl, staticKey: trackedUrl, resolved: true };
      }
      return {
        target: `${recvText}.Do`,
        staticKey: null,
        resolved: false,
        unresolvedReason: 'Dynamic HTTP request URL',
      };
    }
  }

  // 4. resty: resty.New().R().Get(url), r.Get(url), etc.
  if (RESTY_HTTP_METHODS.has(method) && args.length >= 1) {
    const { rootText, chainCalls } = collectCallChainMethods(operand);
    const isRestyChain =
      rootText === 'resty' ||
      localRestyVars.has(rootText) ||
      chainCalls.some((c) => {
        const cFn = c.childForFieldName('function');
        const cField =
          cFn?.type === 'selector_expression'
            ? cFn.childForFieldName('field')?.text
            : null;
        return cField === 'R' || cField === 'NewRequest';
      });
    if (isRestyChain) {
      const urlArg = method === 'Execute' ? args[1] : args[0];
      const url = extractGoStringLiteral(urlArg);
      if (url !== null) {
        return { target: url, staticKey: url, resolved: true };
      }
      return {
        target: `resty.${method}`,
        staticKey: null,
        resolved: false,
        unresolvedReason: 'Dynamic HTTP request URL',
      };
    }
  }

  return null;
}

function inferModelFromArg(
  argNode: Parser.SyntaxNode | undefined,
  localVarTypes: ReadonlyMap<string, string>,
): string | null {
  if (argNode === undefined) {
    return null;
  }
  let current = unwrapParens(argNode);
  if (current.type === 'unary_expression') {
    const op = current.children.find((c) => !c.isNamed)?.text;
    const operand = current.childForFieldName('operand');
    if (op === '&' && operand !== null) {
      current = unwrapParens(operand);
    }
  }
  if (current.type === 'composite_literal') {
    const typeNode = current.childForFieldName('type');
    return typeNode !== null ? normalizeWhitespace(typeNode.text) : null;
  }
  if (current.type === 'identifier') {
    const varType = localVarTypes.get(current.text);
    if (varType !== undefined && varType.length > 0) {
      return baseTypeName(varType);
    }
  }
  return null;
}

/** Classify database query calls (`database/sql`, `pgx`, `sqlx`, `gorm`). */
export function classifyDbQueryCall(
  callNode: Parser.SyntaxNode,
  localVarTypes: ReadonlyMap<string, string>,
): DbQueryMatch | null {
  const fnNode = callNode.childForFieldName('function');
  if (fnNode === null || fnNode.type !== 'selector_expression') {
    return null;
  }
  const operand = fnNode.childForFieldName('operand');
  const field = fnNode.childForFieldName('field');
  if (operand === null || field === null) {
    return null;
  }
  const method = field.text;
  const calleeText = normalizeWhitespace(fnNode.text);
  const args = getCallArgs(callNode);
  const { rootText, baseSelectorText, chainCalls } =
    collectCallChainMethods(operand);
  const recvType =
    localVarTypes.get(baseSelectorText) ?? localVarTypes.get(rootText) ?? '';
  const looksLikeDb =
    /(?:^|[._])(?:db|tx|conn|pool|stmt|gorm|sqlx|sql|pgx|store|repo)$/i.test(
      baseSelectorText,
    ) ||
    /(?:DB|Db|Tx|Conn|Pool|Stmt|Gorm|Sqlx|Sql|Pgx|Store|Repo)$/.test(
      baseSelectorText,
    ) ||
    /(?:db|tx|conn|pool|stmt|gorm|sqlx|sql|pgx)/i.test(recvType) ||
    chainCalls.some((c) => {
      const cFn = c.childForFieldName('function');
      const cField =
        cFn?.type === 'selector_expression'
          ? cFn.childForFieldName('field')?.text
          : null;
      return (
        cField !== undefined &&
        cField !== null &&
        GORM_CHAIN_BUILDERS.has(cField)
      );
    });

  // 1. sqlx dest-first methods: Select(&dest, query) / Get(&dest, query)
  if (looksLikeDb && SQLX_DEST_FIRST_METHODS.has(method)) {
    const isContext = method.endsWith('Context');
    const queryIdx = isContext ? 2 : 1;
    const minArgs = queryIdx + 1;
    if (args.length >= minArgs) {
      const sql = extractGoStringLiteral(args[queryIdx]);
      if (sql !== null) {
        return { target: `${rootText}.${method}`, staticKey: sql, resolved: true };
      }
      return {
        target: `${rootText}.${method}`,
        staticKey: null,
        resolved: false,
        unresolvedReason: 'Dynamic database query',
      };
    }
  }

  // 2. sqlx SQL-first methods: NamedExec / Queryx / etc.
  if (looksLikeDb && SQLX_SQL_FIRST_METHODS.has(method) && args.length >= 1) {
    const queryIdx = method.endsWith('Context') ? 1 : 0;
    const sql = extractGoStringLiteral(args[queryIdx]);
    if (sql !== null) {
      return { target: `${rootText}.${method}`, staticKey: sql, resolved: true };
    }
    return {
      target: `${rootText}.${method}`,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic database query',
    };
  }

  // 3. database/sql & pgx direct SQL methods
  if (looksLikeDb && SQL_DIRECT_METHODS.has(method) && args.length >= 1) {
    const isCtxFirst =
      method.endsWith('Context') ||
      (args.length >= 2 && looksLikeContextExpr(args[0], localVarTypes));
    const queryIdx = isCtxFirst ? 1 : 0;
    const sql = extractGoStringLiteral(args[queryIdx]);
    if (sql !== null) {
      return { target: `${rootText}.${method}`, staticKey: sql, resolved: true };
    }
    return {
      target: `${rootText}.${method}`,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic database query',
    };
  }

  // 4. gorm: Raw("SQL")
  if (method === 'Raw' && args.length >= 1 && looksLikeDb) {
    const sql = extractGoStringLiteral(args[0]);
    if (sql !== null) {
      return { target: `${rootText}.Raw`, staticKey: sql, resolved: true };
    }
    return {
      target: `${rootText}.Raw`,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic database query',
    };
  }

  // 5. gorm: Table("table_name") standalone
  if (method === 'Table' && args.length >= 1 && looksLikeDb) {
    const table = extractGoStringLiteral(args[0]);
    if (table !== null) {
      return { target: `${rootText}.Table`, staticKey: table, resolved: true };
    }
    return {
      target: `${rootText}.Table`,
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic database table',
    };
  }

  // 6. gorm terminal CRUD methods: Find / Create / First / Last / Take
  if (GORM_TERMINAL_METHODS.has(method) && args.length >= 1 && looksLikeDb) {
    for (const c of chainCalls) {
      const cFn = c.childForFieldName('function');
      if (cFn?.type === 'selector_expression') {
        const cField = cFn.childForFieldName('field')?.text;
        const cArgs = getCallArgs(c);
        if (cField === 'Table') {
          const table = extractGoStringLiteral(cArgs[0]);
          if (table !== null) {
            return {
              target: `${rootText}.${method}`,
              staticKey: table,
              resolved: true,
            };
          }
          return {
            target: `${rootText}.${method}`,
            staticKey: null,
            resolved: false,
            unresolvedReason: 'Dynamic database table',
          };
        }
        if (cField === 'Model') {
          const model = inferModelFromArg(cArgs[0], localVarTypes);
          if (model !== null) {
            return {
              target: `${rootText}.${method}`,
              staticKey: model,
              resolved: true,
            };
          }
        }
      }
    }
    const model = inferModelFromArg(args[0], localVarTypes);
    if (model !== null) {
      return {
        target: `${rootText}.${method}`,
        staticKey: model,
        resolved: true,
      };
    }
    return {
      target: calleeText.slice(0, 120),
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic database target',
    };
  }

  return null;
}

/** Classify structured and stdlib logging calls (`slog`, `log`, `zap`, `zerolog`, `logrus`). */
export function classifyLogCall(
  callNode: Parser.SyntaxNode,
  localVarTypes: ReadonlyMap<string, string>,
): LogCallMatch | null {
  const fnNode = callNode.childForFieldName('function');
  if (fnNode === null || fnNode.type !== 'selector_expression') {
    return null;
  }
  const operand = fnNode.childForFieldName('operand');
  const field = fnNode.childForFieldName('field');
  if (operand === null || field === null) {
    return null;
  }
  const method = field.text;
  const recvText = normalizeWhitespace(operand.text);
  const args = getCallArgs(callNode);
  const { rootText, chainCalls } = collectCallChainMethods(operand);
  const recvType = localVarTypes.get(rootText) ?? '';

  // 1. zerolog: ...Msg("...") / ...Msgf("...", ...)
  if ((method === 'Msg' || method === 'Msgf') && args.length >= 1) {
    const isZerologChain =
      /log|zerolog/i.test(rootText) ||
      /zerolog/i.test(recvType) ||
      chainCalls.length > 0;
    if (isZerologChain) {
      return {
        target: `zerolog.${method}`,
        staticKey: extractGoStringPrefix(args[0]),
      };
    }
  }

  // 2. slog.*
  if (recvText === 'slog') {
    const msgIdx = SLOG_METHODS.get(method);
    if (msgIdx !== undefined && args.length > msgIdx) {
      return {
        target: `slog.${method}`,
        staticKey: extractGoStringPrefix(args[msgIdx]),
      };
    }
  }

  // 3. stdlib log.Print* / log.Fatal* / log.Panic*
  if (recvText === 'log' && STDLIB_LOG_METHODS.has(method) && args.length >= 1) {
    return {
      target: `log.${method}`,
      staticKey: extractGoStringPrefix(args[0]),
    };
  }

  // 4. zap (zap.L().Info / zap.S().Infof / sugar.Info) & logrus & slog/logger vars
  if (LOGGER_METHODS.has(method) && args.length >= 1) {
    const isLoggerChain =
      rootText === 'zap' ||
      rootText === 'logrus' ||
      /(?:^|\.)(?:log|logger|zlog|sugar|entry)$/i.test(rootText) ||
      /logger$/i.test(rootText) ||
      /zap|logrus|slog|zerolog|logger/i.test(recvType);
    if (isLoggerChain) {
      const msgIdx = method.endsWith('Context') ? 1 : 0;
      const targetPrefix =
        rootText === 'zap' || /zap/i.test(recvType)
          ? 'zap'
          : rootText === 'logrus' || /logrus/i.test(recvType)
            ? 'logrus'
            : rootText;
      return {
        target: `${targetPrefix}.${method}`,
        staticKey: extractGoStringPrefix(args[msgIdx]),
      };
    }
  }

  return null;
}

/** Classify feature-flag checks (LaunchDarkly, OpenFeature, Unleash, `os.Getenv`). */
export function classifyFeatureFlagCall(
  callNode: Parser.SyntaxNode,
  localVarTypes: ReadonlyMap<string, string> = new Map(),
): FeatureFlagMatch | null {
  const fnNode = callNode.childForFieldName('function');
  if (fnNode === null || fnNode.type !== 'selector_expression') {
    return null;
  }
  const operand = fnNode.childForFieldName('operand');
  const field = fnNode.childForFieldName('field');
  if (operand === null || field === null) {
    return null;
  }
  const method = field.text;
  const recvText = normalizeWhitespace(operand.text);
  const args = getCallArgs(callNode);
  const { rootText } = collectCallChainMethods(operand);
  const recvType =
    localVarTypes.get(recvText) ?? localVarTypes.get(rootText) ?? '';
  const isFlagClient =
    /(?:ofClient|openfeature|unleash|flag|feature)/i.test(recvText) ||
    /(?:ofClient|openfeature|unleash|flag|feature)/i.test(recvType) ||
    /(?:^|[._])(?:ff|FF)(?:$|[A-Z0-9_])/.test(recvText) ||
    /(?:^|[._])(?:ff|FF)(?:$|[A-Z0-9_])/.test(recvType);

  // 1. os.Getenv("ENABLE_..." | "FEATURE_..." | "FF_...")
  if (
    recvText === 'os' &&
    (method === 'Getenv' || method === 'LookupEnv') &&
    args.length >= 1
  ) {
    const key = extractGoStringLiteral(args[0]);
    if (key !== null && FEATURE_ENV_PREFIX_RE.test(key)) {
      return {
        target: `os.${method}:${key}`,
        staticKey: key,
        resolved: true,
      };
    }
    return null;
  }

  // 2. LaunchDarkly
  if (LAUNCHDARKLY_METHODS.has(method) && args.length >= 1) {
    const key = extractGoStringLiteral(args[0]);
    return key !== null
      ? { target: `${method}:${key}`, staticKey: key, resolved: true }
      : {
          target: method,
          staticKey: null,
          resolved: false,
          unresolvedReason: 'Dynamic feature flag key',
        };
  }

  // 3. OpenFeature
  if (isFlagClient && OPENFEATURE_METHODS.has(method) && args.length >= 2) {
    const keyArg =
      extractGoStringLiteral(args[0]) !== null ? args[0] : args[1];
    const key = extractGoStringLiteral(keyArg);
    return key !== null
      ? { target: `${method}:${key}`, staticKey: key, resolved: true }
      : {
          target: method,
          staticKey: null,
          resolved: false,
          unresolvedReason: 'Dynamic feature flag key',
        };
  }

  // 4. Unleash
  if (isFlagClient && UNLEASH_METHODS.has(method) && args.length >= 1) {
    const key = extractGoStringLiteral(args[0]);
    return key !== null
      ? { target: `${method}:${key}`, staticKey: key, resolved: true }
      : {
          target: method,
          staticKey: null,
          resolved: false,
          unresolvedReason: 'Dynamic feature flag key',
        };
  }

  return null;
}

/** Classify error/panic emissions (`panic`, `errors.New`, `fmt.Errorf`, `status.Error*`). */
export function classifyThrowCall(callNode: Parser.SyntaxNode): ThrowMatch | null {
  const fnNode = callNode.childForFieldName('function');
  if (fnNode === null) {
    return null;
  }
  const args = getCallArgs(callNode);
  if (fnNode.type === 'identifier' && fnNode.text === 'panic') {
    return {
      target: 'panic',
      staticKey: extractGoStringPrefix(args[0]),
    };
  }
  if (fnNode.type === 'selector_expression') {
    const recv = fnNode.childForFieldName('operand')?.text ?? '';
    const field = fnNode.childForFieldName('field')?.text ?? '';
    if (recv === 'errors' && field === 'New') {
      return {
        target: 'errors.New',
        staticKey: extractGoStringPrefix(args[0]),
      };
    }
    if (recv === 'fmt' && field === 'Errorf') {
      return {
        target: 'fmt.Errorf',
        staticKey: extractGoStringPrefix(args[0]),
      };
    }
    if (recv === 'status' && (field === 'Error' || field === 'Errorf')) {
      return {
        target: `status.${field}`,
        staticKey: extractGoStringPrefix(args[1]),
      };
    }
  }
  return null;
}

/** Classify outbound gRPC client unary calls (`*Client.Method(ctx, ...)`). */
export function classifyGrpcInvokeCall(
  callNode: Parser.SyntaxNode,
  localVarTypes: ReadonlyMap<string, string>,
  fileImports?: ReadonlyMap<string, string>,
): GrpcInvokeMatch | null {
  const fnNode = callNode.childForFieldName('function');
  if (fnNode === null || fnNode.type !== 'selector_expression') {
    return null;
  }
  const operand = fnNode.childForFieldName('operand');
  const field = fnNode.childForFieldName('field');
  if (operand === null || field === null) {
    return null;
  }
  const args = getCallArgs(callNode);
  if (args.length < 1) {
    return null;
  }

  const method = field.text;
  const recvText = normalizeWhitespace(operand.text);
  const varType = localVarTypes.get(recvText) ?? '';
  const { baseSelectorText } = collectCallChainMethods(operand);
  const tailName = baseSelectorText.split('.').pop() ?? baseSelectorText;
  const varTypeBase = baseTypeName(varType) ?? '';

  const isClientExpr =
    /Client$/.test(recvText) ||
    /Client$/.test(varType) ||
    (operand.type === 'call_expression' &&
      /New.*Client$/.test(
        operand.childForFieldName('function')?.text ?? '',
      ));
  if (!isClientExpr) {
    return null;
  }

  // Exclude non-gRPC clients (redis*, s3*, stripe*, sql*, mongo*, kafka*, http*, ld*, flag*, resty*, cache*, storage*, aws*, gcp*)
  if (
    NON_GRPC_CLIENT_PREFIX_RE.test(tailName) ||
    NON_GRPC_CLIENT_PREFIX_RE.test(varTypeBase)
  ) {
    return null;
  }

  const hasExplicitGrpcReceiver =
    /(?:GRPC|Grpc)Client$/.test(recvText) ||
    /(?:GRPC|Grpc)Client$/.test(varType);
  const hasGrpcImport = hasMatchingImport(fileImports, GRPC_OR_PROTO_IMPORT_RE);
  const typePkgAlias = varType.includes('.') ? (varType.split('.')[0] ?? '') : '';
  const typePkgPath = typePkgAlias ? fileImports?.get(typePkgAlias) : undefined;
  const hasProtoVarType =
    PROTO_TYPE_QUALIFIER_RE.test(varType) ||
    (typePkgPath !== undefined && GRPC_OR_PROTO_IMPORT_RE.test(typePkgPath));

  if (!hasExplicitGrpcReceiver && !hasGrpcImport && !hasProtoVarType) {
    return null;
  }

  if (!looksLikeContextExpr(args[0], localVarTypes)) {
    return null;
  }

  return {
    target: `${recvText}.${method}`,
    staticKey: method,
  };
}
