import { validateStepModel } from '@rewind/core-model';
import { stepThrough } from '@rewind/evidence-engine';
import type { RawTelemetryLog, RawTelemetrySpan } from '@rewind/masker';
import {
  ReplayRefusalError,
  type ReadOnlyReplayResult,
  type ReplayRequest,
  type RunReadOnlyReplayInput,
} from './types.js';

const READ_ONLY_HTTP_METHODS = new Set<string>(['GET', 'HEAD', 'OPTIONS']);
const METHOD_OVERRIDE_HEADERS = new Set<string>([
  'x-http-method-override',
  'x-method-override',
  'x-http-method',
]);
const REPLAY_FETCH_TIMEOUT_MS = 15_000;
const MAX_REPLAY_RESPONSE_BYTES = 16 * 1024 * 1024;
const LOOPBACK_HOSTNAMES = new Set<string>([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
]);
const UNSAFE_OBJECT_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeNanoString(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return fallback;
}

function normalizeStatusCode(
  value: unknown,
  fallback: 'ok' | 'error',
): 'unset' | 'ok' | 'error' {
  if (value === 'unset' || value === 'ok' || value === 'error') {
    return value;
  }
  return fallback;
}

function normalizeSeverity(
  value: unknown,
): 'debug' | 'info' | 'warn' | 'error' {
  if (
    value === 'debug' ||
    value === 'info' ||
    value === 'warn' ||
    value === 'error'
  ) {
    return value;
  }
  return 'info';
}

function extractPathname(rawUrl: string): string {
  try {
    return new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return rawUrl;
  }
}

function buildSanitizedHeaders(
  inputHeaders: Readonly<Record<string, string>> | undefined,
  includeJsonContentType: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  let hasContentType = false;

  if (inputHeaders !== undefined) {
    for (const [key, value] of Object.entries(inputHeaders)) {
      const lower = key.trim().toLowerCase();
      if (lower === 'x-rewind-replay') {
        continue;
      }
      if (METHOD_OVERRIDE_HEADERS.has(lower)) {
        throw new ReplayRefusalError(
          'MUTATION_REJECTED',
          `HTTP method override header "${lower}" is rejected in read-only replay`,
        );
      }
      if (lower === 'content-type') {
        hasContentType = true;
      }
      headers[key] = value;
    }
  }

  if (includeJsonContentType && !hasContentType) {
    headers['Content-Type'] = 'application/json';
  }
  headers['X-Rewind-Replay'] = 'read-only';
  return headers;
}

function sanitizeAttributes(
  rawAttrs: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(rawAttrs)) {
    return undefined;
  }
  const clean = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(rawAttrs)) {
    if (!UNSAFE_OBJECT_KEYS.has(key)) {
      clean[key] = rawAttrs[key];
    }
  }
  return clean;
}

function parseRawSpans(
  rawSpans: unknown,
  traceId: string,
  fallbackName: string,
  fallbackStatus: 'ok' | 'error',
): RawTelemetrySpan[] {
  if (!Array.isArray(rawSpans)) {
    return [];
  }
  const spans: RawTelemetrySpan[] = [];
  for (let i = 0; i < rawSpans.length; i += 1) {
    const item: unknown = rawSpans[i];
    if (!isPlainRecord(item)) {
      continue;
    }
    const parentSpanId = asNonEmptyString(item['parentSpanId']);
    const statusMessage = asNonEmptyString(item['statusMessage']);
    const attributes = sanitizeAttributes(item['attributes']);

    spans.push({
      spanId: asNonEmptyString(item['spanId']) ?? `span-inline-${String(i + 1)}`,
      ...(parentSpanId !== undefined ? { parentSpanId } : {}),
      traceId: asNonEmptyString(item['traceId']) ?? traceId,
      name: asNonEmptyString(item['name']) ?? fallbackName,
      startTimeUnixNano: normalizeNanoString(item['startTimeUnixNano'], '0'),
      endTimeUnixNano: normalizeNanoString(item['endTimeUnixNano'], '1000000'),
      ...(attributes !== undefined ? { attributes } : {}),
      statusCode: normalizeStatusCode(item['statusCode'], fallbackStatus),
      ...(statusMessage !== undefined ? { statusMessage } : {}),
    });
  }
  return spans;
}

function parseRawLogs(rawLogs: unknown, traceId: string): RawTelemetryLog[] {
  if (!Array.isArray(rawLogs)) {
    return [];
  }
  const logs: RawTelemetryLog[] = [];
  for (let i = 0; i < rawLogs.length; i += 1) {
    const item: unknown = rawLogs[i];
    if (!isPlainRecord(item)) {
      continue;
    }
    const spanId = asNonEmptyString(item['spanId']);
    const attributes = sanitizeAttributes(item['attributes']);

    logs.push({
      logId: asNonEmptyString(item['logId']) ?? `log-inline-${String(i + 1)}`,
      traceId: asNonEmptyString(item['traceId']) ?? traceId,
      ...(spanId !== undefined ? { spanId } : {}),
      timestampUnixNano: normalizeNanoString(item['timestampUnixNano'], '0'),
      severity: normalizeSeverity(item['severity']),
      body: item['body'] !== undefined ? item['body'] : '',
      ...(attributes !== undefined ? { attributes } : {}),
    });
  }
  return logs;
}

async function readBoundedText(
  response: Response,
  maxBytes = MAX_REPLAY_RESPONSE_BYTES,
): Promise<string> {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(
        `Replay HTTP response (${String(declaredBytes)} bytes) exceeds ${String(maxBytes)} byte limit`,
      );
    }
  }

  if (response.body !== null && response.body !== undefined) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value !== undefined) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(
              `Replay HTTP response exceeded ${String(maxBytes)} byte limit`,
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }

  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new Error(
      `Replay HTTP response exceeded ${String(maxBytes)} byte limit`,
    );
  }
  return text;
}

async function safeParseJsonBody(response: Response): Promise<unknown> {
  const text = await readBoundedText(response, MAX_REPLAY_RESPONSE_BYTES);
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    if (err instanceof SyntaxError) {
      return undefined;
    }
    throw new Error('Failed to parse replay JSON response');
  }
}

type GqlToken =
  | { readonly kind: 'name'; readonly value: string }
  | { readonly kind: 'punct'; readonly value: string }
  | { readonly kind: 'string' };

interface GraphQlAnalysis {
  readonly validSyntax: boolean;
  readonly hasMutationOrSubscription: boolean;
  readonly hasQueryOrShorthand: boolean;
}

function tokenizeGraphQl(operation: string): {
  readonly ok: boolean;
  readonly tokens: readonly GqlToken[];
} {
  const tokens: GqlToken[] = [];
  let i = 0;

  while (i < operation.length) {
    const ch = operation[i] ?? '';

    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === '\uFEFF' ||
      ch === ','
    ) {
      i += 1;
      continue;
    }

    // Comments are skipped ONLY outside strings/block strings.
    if (ch === '#') {
      while (i < operation.length) {
        const c = operation[i];
        if (c === '\r' || c === '\n') {
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      if (operation.startsWith('"""', i)) {
        i += 3;
        let closed = false;
        while (i < operation.length) {
          if (operation.startsWith('\\"""', i)) {
            i += 4;
            continue;
          }
          if (operation.startsWith('"""', i)) {
            i += 3;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) {
          return { ok: false, tokens };
        }
        tokens.push({ kind: 'string' });
        continue;
      }

      i += 1;
      let closed = false;
      while (i < operation.length) {
        const c = operation[i];
        if (c === '\\') {
          if (i + 1 >= operation.length) {
            return { ok: false, tokens };
          }
          i += 2;
          continue;
        }
        if (c === '\r' || c === '\n') {
          return { ok: false, tokens };
        }
        if (c === '"') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { ok: false, tokens };
      }
      tokens.push({ kind: 'string' });
      continue;
    }

    if (operation.startsWith('...', i)) {
      tokens.push({ kind: 'punct', value: '...' });
      i += 3;
      continue;
    }

    if (
      ch === '{' ||
      ch === '}' ||
      ch === '(' ||
      ch === ')' ||
      ch === '[' ||
      ch === ']' ||
      ch === ':' ||
      ch === '=' ||
      ch === '@' ||
      ch === '$' ||
      ch === '&' ||
      ch === '!'
    ) {
      tokens.push({ kind: 'punct', value: ch });
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < operation.length && /[A-Za-z0-9_]/.test(operation[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'name', value: operation.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '-' || /[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < operation.length && /[0-9eE.+_-]/.test(operation[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'punct', value: 'number' });
      i = end;
      continue;
    }

    return { ok: false, tokens };
  }

  return { ok: true, tokens };
}

function analyzeGraphQlDocument(operation: string): GraphQlAnalysis {
  const lexed = tokenizeGraphQl(operation);
  const tokens = lexed.tokens;
  let hasMutationOrSubscription = false;
  let hasQueryOrShorthand = false;
  let validSyntax = lexed.ok;
  let idx = 0;

  function consumeBalanced(openChar: '{' | '(', closeChar: '}' | ')'): boolean {
    const first = tokens[idx];
    if (first === undefined || first.kind !== 'punct' || first.value !== openChar) {
      return false;
    }
    let braceDepth = openChar === '{' ? 1 : 0;
    let parenDepth = openChar === '(' ? 1 : 0;
    idx += 1;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      idx += 1;
      if (tok.kind === 'punct') {
        if (tok.value === '{') {
          braceDepth += 1;
        } else if (tok.value === '}') {
          braceDepth -= 1;
        } else if (tok.value === '(') {
          parenDepth += 1;
        } else if (tok.value === ')') {
          parenDepth -= 1;
        }
        if (braceDepth < 0 || parenDepth < 0) {
          return false;
        }
        if (
          braceDepth === 0 &&
          parenDepth === 0 &&
          tok.value === closeChar
        ) {
          return true;
        }
      }
    }
    return false;
  }

  function isPunct(token: GqlToken | undefined, val: string): boolean {
    return token !== undefined && token.kind === 'punct' && token.value === val;
  }

  function isName(token: GqlToken | undefined, val?: string): boolean {
    if (token === undefined || token.kind !== 'name') {
      return false;
    }
    return val === undefined ? true : token.value === val;
  }

  function consumeDirectives(): boolean {
    while (idx < tokens.length) {
      if (!isPunct(tokens[idx], '@')) {
        break;
      }
      idx += 1;
      if (!isName(tokens[idx])) {
        return false;
      }
      idx += 1;
      if (isPunct(tokens[idx], '(')) {
        if (!consumeBalanced('(', ')')) {
          return false;
        }
      }
    }
    return true;
  }

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok.kind === 'punct' && tok.value === '{') {
      hasQueryOrShorthand = true;
      if (!consumeBalanced('{', '}')) {
        validSyntax = false;
      }
      continue;
    }

    if (tok.kind === 'name') {
      const kw = tok.value.toLowerCase();
      if (kw === 'mutation' || kw === 'subscription') {
        hasMutationOrSubscription = true;
        idx += 1;
        while (idx < tokens.length) {
          const nextTok = tokens[idx]!;
          if (nextTok.kind === 'punct' && nextTok.value === '{') {
            if (!consumeBalanced('{', '}')) {
              validSyntax = false;
            }
            break;
          }
          if (nextTok.kind === 'punct' && nextTok.value === '(') {
            if (!consumeBalanced('(', ')')) {
              validSyntax = false;
              break;
            }
            continue;
          }
          idx += 1;
        }
        continue;
      }

      if (kw === 'query') {
        idx += 1;
        if (isName(tokens[idx])) {
          idx += 1;
        }
        if (isPunct(tokens[idx], '(')) {
          if (!consumeBalanced('(', ')')) {
            validSyntax = false;
            continue;
          }
        }
        if (!consumeDirectives()) {
          validSyntax = false;
          continue;
        }
        if (!isPunct(tokens[idx], '{')) {
          validSyntax = false;
          continue;
        }
        hasQueryOrShorthand = true;
        if (!consumeBalanced('{', '}')) {
          validSyntax = false;
        }
        continue;
      }

      if (kw === 'fragment') {
        idx += 1;
        if (!isName(tokens[idx]) || isName(tokens[idx], 'on')) {
          validSyntax = false;
          continue;
        }
        idx += 1;
        if (!isName(tokens[idx], 'on')) {
          validSyntax = false;
          continue;
        }
        idx += 1;
        if (!isName(tokens[idx])) {
          validSyntax = false;
          continue;
        }
        idx += 1;
        if (!consumeDirectives()) {
          validSyntax = false;
          continue;
        }
        if (!isPunct(tokens[idx], '{')) {
          validSyntax = false;
          continue;
        }
        if (!consumeBalanced('{', '}')) {
          validSyntax = false;
        }
        continue;
      }

      validSyntax = false;
      idx += 1;
      continue;
    }

    validSyntax = false;
    idx += 1;
  }

  return {
    validSyntax,
    hasMutationOrSubscription,
    hasQueryOrShorthand,
  };
}

/**
 * Return `true` when a GraphQL document contains any top-level `mutation` or
 * `subscription` operation keyword outside strings, block strings (including
 * escaped `\"""`), comments, and `{ ... }` selection/argument scopes.
 */
export function isGraphQlMutationOrSubscription(operation: string): boolean {
  return analyzeGraphQlDocument(operation).hasMutationOrSubscription;
}

/**
 * Strict allowlist validator for GraphQL read-only replay documents: permits
 * only syntactically balanced executable `query`, shorthand `{ ... }`, and
 * `fragment` definitions with zero `mutation` or `subscription` operations.
 */
export function isValidReadOnlyGraphQlDocument(operation: string): boolean {
  const analysis = analyzeGraphQlDocument(operation);
  return (
    analysis.validSyntax &&
    !analysis.hasMutationOrSubscription &&
    analysis.hasQueryOrShorthand
  );
}

/**
 * Enforce server-side read-only and zero-PII invariants on a replay request.
 * Throws `ReplayRefusalError` for revealed payloads, `readOnly !== true`,
 * non-http(s) URLs, method override headers, non-read-only HTTP methods,
 * bare `POST`, or non-query/mutating GraphQL operations.
 */
export function assertReadOnlyReplayRequest(request: ReplayRequest): void {
  if (request.revealed !== undefined && request.revealed !== false) {
    throw new ReplayRefusalError(
      'REVEALED_REPLAY_REFUSED',
      'Revealed replay payloads are refused (Zero-PII invariant)',
    );
  }

  if (request.readOnly !== undefined && request.readOnly !== true) {
    throw new ReplayRefusalError(
      'MUTATION_REJECTED',
      'Replay request with non-true readOnly flag is rejected',
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    throw new ReplayRefusalError(
      'MUTATION_REJECTED',
      'Invalid replay URL rejected',
    );
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new ReplayRefusalError(
      'MUTATION_REJECTED',
      `Unsupported replay URL protocol "${parsedUrl.protocol}" rejected`,
    );
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw new ReplayRefusalError(
      'MUTATION_REJECTED',
      'Replay URL with embedded credentials is rejected',
    );
  }
  if (
    parsedUrl.protocol === 'http:' &&
    !LOOPBACK_HOSTNAMES.has(parsedUrl.hostname.toLowerCase())
  ) {
    throw new ReplayRefusalError(
      'MUTATION_REJECTED',
      'Non-loopback replay URL requires https: protocol',
    );
  }

  if (request.headers !== undefined) {
    for (const key of Object.keys(request.headers)) {
      const lower = key.trim().toLowerCase();
      if (METHOD_OVERRIDE_HEADERS.has(lower)) {
        throw new ReplayRefusalError(
          'MUTATION_REJECTED',
          `HTTP method override header "${lower}" is rejected in read-only replay`,
        );
      }
    }
  }

  const method = request.method.trim().toUpperCase();
  if (READ_ONLY_HTTP_METHODS.has(method)) {
    return;
  }

  if (method === 'POST') {
    const operation = request.graphqlOperation?.trim() ?? '';
    if (operation.length === 0) {
      throw new ReplayRefusalError(
        'MUTATION_REJECTED',
        'Bare POST replay without a GraphQL query operation is rejected',
      );
    }
    if (isGraphQlMutationOrSubscription(operation)) {
      throw new ReplayRefusalError(
        'MUTATION_REJECTED',
        'GraphQL mutation and subscription operations are rejected in read-only replay',
      );
    }
    if (!isValidReadOnlyGraphQlDocument(operation)) {
      throw new ReplayRefusalError(
        'MUTATION_REJECTED',
        'POST replay requires a valid read-only GraphQL query document',
      );
    }
    return;
  }

  throw new ReplayRefusalError(
    'MUTATION_REJECTED',
    `HTTP method "${method}" is rejected in read-only replay`,
  );
}

/**
 * Execute a read-only HTTP or GraphQL `query` replay, scrub inline
 * `extensions.rewind` telemetry (or a synthesized HTTP response span) through
 * the session masker, and reconcile a validated `StepModel`.
 */
export async function runReadOnlyReplay(
  input: RunReadOnlyReplayInput,
): Promise<ReadOnlyReplayResult> {
  assertReadOnlyReplayRequest(input.request);

  const method = input.request.method.trim().toUpperCase();
  const route = extractPathname(input.request.url);
  const headers = buildSanitizedHeaders(
    input.request.headers,
    method === 'POST',
  );
  const signal = AbortSignal.timeout(REPLAY_FETCH_TIMEOUT_MS);
  const init: RequestInit =
    method === 'POST'
      ? {
          method,
          headers,
          redirect: 'manual',
          signal,
          body: JSON.stringify({ query: input.request.graphqlOperation }),
        }
      : {
          method,
          headers,
          redirect: 'manual',
          signal,
        };

  const fetchFn = input.fetchImpl ?? fetch;
  const response = await fetchFn(input.request.url, init);
  if (
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw new ReplayRefusalError(
      'MUTATION_REJECTED',
      'HTTP redirects are refused in read-only replay',
    );
  }
  const body = await safeParseJsonBody(response);

  const fallbackStatus: 'ok' | 'error' = response.status >= 500 ? 'error' : 'ok';
  const fallbackTraceId = `replay-${method.toLowerCase()}-${route.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const fallbackSpanName = `${method} ${route}`;

  let traceId = fallbackTraceId;
  let rawSpans: RawTelemetrySpan[] = [];
  let rawLogs: RawTelemetryLog[] = [];

  if (isPlainRecord(body) && isPlainRecord(body['extensions'])) {
    const rewindExt = body['extensions']['rewind'];
    if (isPlainRecord(rewindExt)) {
      traceId = asNonEmptyString(rewindExt['traceId']) ?? fallbackTraceId;
      rawSpans = parseRawSpans(
        rewindExt['spans'],
        traceId,
        fallbackSpanName,
        fallbackStatus,
      );
      rawLogs = parseRawLogs(rewindExt['logs'], traceId);
    }
  }

  if (rawSpans.length === 0) {
    rawSpans = [
      {
        spanId: 'span-replay-http-1',
        traceId,
        name: fallbackSpanName,
        startTimeUnixNano: '0',
        endTimeUnixNano: '1000000',
        statusCode: fallbackStatus,
        attributes: {
          'http.method': method,
          'http.route': route,
          'http.status_code': response.status,
        },
      },
    ];
  }

  const trace = input.masker.maskTrace({
    traceId,
    commitSha: input.codeMap.manifest.commitSha,
    spans: rawSpans,
    logs: rawLogs,
    payloadMeta: {
      revealed: false,
      readOnly: true,
      source: 'replay_capture',
    },
  });

  const stepModel = stepThrough({
    trace,
    logs: trace.logs,
    map: input.codeMap,
    manifest: input.codeMap.manifest,
    entryPointId: input.entryPointId,
  });

  const validation = validateStepModel(stepModel);
  if (!validation.ok) {
    const details = validation.errors
      .map((err) => `${err.path}: ${err.message}`)
      .join('; ');
    throw new Error(`Invalid StepModel produced during replay: ${details}`);
  }

  return {
    status: response.status,
    trace,
    stepModel,
    mode: 'read_only_replay',
  };
}
