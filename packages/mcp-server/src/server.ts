import http from 'node:http';
import readline from 'node:readline';
import { createBuiltinCases, type WorkbenchCase } from '@rewind/ui-workbench';
import {
  createAuditLogger,
  sanitizeAuditTargets,
  type AuditRecord,
} from './audit.js';
import { createTokenAuthenticator } from './auth.js';
import {
  MCP_TOOL_DEFINITIONS,
  McpToolError,
  assertWorkbenchCasePiiSafe,
  executeHistoryDigest,
  executeLookup,
  executeStepThrough,
  getDefaultSandboxConfigs,
  type McpToolContext,
  type SandboxCaseConfig,
} from './tools.js';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
]);

const MAX_HTTP_BODY_BYTES = 1024 * 1024;

/** Authentication context passed to JSON-RPC or stdio handlers. */
export interface McpAuthContext {
  readonly token?: string;
  readonly authorizationHeader?: string;
}

/** Configuration options for creating a `@rewind/mcp-server` instance. */
export interface McpServerOptions {
  readonly authToken: string;
  readonly cases?: readonly WorkbenchCase[];
  readonly sandboxConfigs?: ReadonlyMap<string, SandboxCaseConfig>;
  readonly auditLogPath?: string;
  readonly allowedRepoRoots?: readonly string[];
}

/** Options for starting the loopback-only HTTP MCP transport. */
export interface McpHttpStartOptions {
  readonly host?: string;
  readonly port?: number;
}

/** Active HTTP transport metadata returned by `startHttpServer`. */
export interface McpHttpStartResult {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

/** JSON-RPC 2.0 identifier type. */
export type JsonRpcId = string | number | null;

/** Parsed JSON-RPC 2.0 request envelope. */
export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

/** JSON-RPC 2.0 error payload. */
export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

/** JSON-RPC 2.0 response envelope. */
export type JsonRpcResponse =
  | {
      readonly jsonrpc: '2.0';
      readonly id: JsonRpcId;
      readonly result: unknown;
    }
  | {
      readonly jsonrpc: '2.0';
      readonly id: JsonRpcId;
      readonly error: JsonRpcErrorObject;
    };

/** Running or ready Rewind MCP server instance. */
export interface McpServer {
  handleJsonRpc(
    rawMsg: unknown,
    authContext?: McpAuthContext,
  ): Promise<JsonRpcResponse | null>;
  startHttpServer(options?: McpHttpStartOptions): Promise<McpHttpStartResult>;
  startStdio(
    input: NodeJS.ReadableStream,
    output: NodeJS.WritableStream,
    authContext?: McpAuthContext,
  ): void;
  getAuditRecords(): readonly AuditRecord[];
  stop(): Promise<void>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function isValidLoopbackHostHeader(
  hostHeader: string | string[] | undefined,
  boundPort: number,
): boolean {
  if (typeof hostHeader !== 'string') {
    return false;
  }
  const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d*))?$/i.exec(
    hostHeader.trim(),
  );
  if (match === null) {
    return false;
  }
  if (match[2] === undefined) {
    return boundPort === 80;
  }
  const port = Number(match[2]);
  return Number.isInteger(port) && port === boundPort;
}

function isValidLoopbackOrigin(
  originHeader: string | string[] | undefined,
): boolean {
  if (originHeader === undefined) {
    return true;
  }
  if (typeof originHeader !== 'string') {
    return false;
  }
  const trimmed = originHeader.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return false;
  }
  if (parsed.origin !== trimmed) {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(hostname) || hostname === '[::1]';
}

function isJsonContentType(
  contentTypeHeader: string | string[] | undefined,
): boolean {
  if (typeof contentTypeHeader !== 'string') {
    return false;
  }
  const mediaType =
    contentTypeHeader.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
}

function isValidJsonRpcId(id: unknown): id is JsonRpcId {
  return (
    id === null ||
    typeof id === 'string' ||
    (typeof id === 'number' && Number.isFinite(id))
  );
}

function hasNonFalseRevealedOrUnmasked(value: unknown, depth = 0): boolean {
  if (depth > 10 || value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasNonFalseRevealedOrUnmasked(item, depth + 1));
  }
  for (const [key, fieldValue] of Object.entries(value)) {
    const normalized = key.trim().toLowerCase();
    if (
      (normalized === 'revealed' || normalized === 'unmasked') &&
      fieldValue !== false
    ) {
      return true;
    }
    if (hasNonFalseRevealedOrUnmasked(fieldValue, depth + 1)) {
      return true;
    }
  }
  return false;
}

function extractAuditTargets(rawArgs: unknown): Readonly<Record<string, string>> {
  if (!isPlainRecord(rawArgs)) {
    return {};
  }
  const candidate: Record<string, unknown> = {
    ...(rawArgs['caseId'] !== undefined ? { caseId: rawArgs['caseId'] } : {}),
    ...(rawArgs['traceId'] !== undefined
      ? { traceId: rawArgs['traceId'] }
      : {}),
    ...(rawArgs['entryPointId'] !== undefined
      ? { entryPointId: rawArgs['entryPointId'] }
      : {}),
    ...(rawArgs['commitSha'] !== undefined
      ? { commitSha: rawArgs['commitSha'] }
      : {}),
    ...(rawArgs['ref'] !== undefined ? { ref: rawArgs['ref'] } : {}),
    ...(rawArgs['appId'] !== undefined ? { appId: rawArgs['appId'] } : {}),
    ...(rawArgs['repoPath'] !== undefined
      ? { repoPath: rawArgs['repoPath'] }
      : {}),
    ...(rawArgs['maxCommits'] !== undefined
      ? { maxCommits: rawArgs['maxCommits'] }
      : {}),
    ...(rawArgs['limit'] !== undefined ? { limit: rawArgs['limit'] } : {}),
  };

  if (typeof rawArgs['query'] === 'string') {
    candidate['queryLength'] = rawArgs['query'].length;
  }
  if (isPlainRecord(rawArgs['sandboxFlagOverrides'])) {
    candidate['flagOverridesCount'] = Object.keys(
      rawArgs['sandboxFlagOverrides'],
    ).length;
  }
  if (hasNonFalseRevealedOrUnmasked(rawArgs)) {
    candidate['revealedRequested'] = true;
  }

  return sanitizeAuditTargets(candidate);
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const onData = (chunk: Buffer): void => {
      if (settled) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        settled = true;
        req.pause();
        req.off('data', onData);
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    };

    req.on('data', onData);

    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.on('close', () => {
      if (!settled && !req.complete) {
        settled = true;
        reject(new Error('REQUEST_ABORTED'));
      }
    });
  });
}

function sendHttpJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
  onEnd?: () => void,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(body, onEnd);
}

/**
 * Create an authenticated, loopback-only, zero-PII Rewind MCP server.
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  const authenticator = createTokenAuthenticator(options.authToken);
  const auditLogger = createAuditLogger(
    options.auditLogPath !== undefined
      ? { logFilePath: options.auditLogPath }
      : undefined,
  );

  const casesMap = new Map<string, WorkbenchCase>();
  let sandboxConfigsMap: ReadonlyMap<string, SandboxCaseConfig> | undefined =
    options.sandboxConfigs;

  let initialized = false;
  let initPromise: Promise<void> | undefined;

  if (options.cases !== undefined) {
    for (const item of options.cases) {
      assertWorkbenchCasePiiSafe(item);
      casesMap.set(item.id, item);
    }
    if (sandboxConfigsMap === undefined) {
      sandboxConfigsMap = getDefaultSandboxConfigs(options.cases);
    }
    initialized = true;
  }

  async function ensureCasesInitialized(): Promise<McpToolContext> {
    if (!initialized) {
      if (initPromise === undefined) {
        initPromise = createBuiltinCases()
          .then((builtin) => {
            for (const item of builtin) {
              assertWorkbenchCasePiiSafe(item);
              casesMap.set(item.id, item);
            }
            if (sandboxConfigsMap === undefined) {
              sandboxConfigsMap = getDefaultSandboxConfigs(builtin);
            }
            initialized = true;
          })
          .catch((err: unknown) => {
            initPromise = undefined;
            throw err;
          });
      }
      await initPromise;
    }

    return {
      cases: casesMap,
      ...(sandboxConfigsMap !== undefined
        ? { sandboxConfigs: sandboxConfigsMap }
        : {}),
      ...(options.allowedRepoRoots !== undefined
        ? { allowedRepoRoots: options.allowedRepoRoots }
        : {}),
    };
  }

  function authenticate(authContext?: McpAuthContext) {
    if (authContext?.authorizationHeader !== undefined) {
      return authenticator.verifyAuthorizationHeader(
        authContext.authorizationHeader,
      );
    }
    return authenticator.verify(authContext?.token);
  }

  function requireJsonRpcAuth(
    authContext: McpAuthContext | undefined,
    toolName: string,
    startedAt: number,
    responseId: JsonRpcId,
  ):
    | { readonly ok: true; readonly actorId: string }
    | { readonly ok: false; readonly response: JsonRpcResponse } {
    const authResult = authenticate(authContext);
    if (!authResult.ok) {
      auditLogger.record({
        timestampIso: new Date().toISOString(),
        actorId: 'anonymous',
        toolName,
        decision: 'denied_auth',
        targetIdsOnly: {},
        durationMs: Date.now() - startedAt,
        errorCode: 'UNAUTHORIZED',
      });
      return {
        ok: false,
        response: {
          jsonrpc: '2.0',
          id: responseId,
          error: {
            code: -32001,
            message: 'Unauthorized: valid authentication token required',
          },
        },
      };
    }
    return { ok: true, actorId: authResult.actorId };
  }

  async function handleJsonRpc(
    rawMsg: unknown,
    authContext?: McpAuthContext,
  ): Promise<JsonRpcResponse | null> {
    let parsed: unknown = rawMsg;
    if (typeof rawMsg === 'string') {
      try {
        parsed = JSON.parse(rawMsg);
      } catch {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        };
      }
    }

    if (!isPlainRecord(parsed)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: JSON object expected' },
      };
    }

    const rawId = parsed['id'];
    const isNotification = !('id' in parsed) || rawId === undefined;
    if (!isNotification && !isValidJsonRpcId(rawId)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: 'Invalid Request: id must be a string, number, or null',
        },
      };
    }
    const responseId: JsonRpcId = isValidJsonRpcId(rawId) ? rawId : null;

    if (
      parsed['jsonrpc'] !== '2.0' ||
      typeof parsed['method'] !== 'string' ||
      parsed['method'].length === 0
    ) {
      return {
        jsonrpc: '2.0',
        id: responseId,
        error: {
          code: -32600,
          message: 'Invalid Request: jsonrpc "2.0" and method required',
        },
      };
    }

    const method = parsed['method'];
    const params = parsed['params'];

    if (method === 'notifications/initialized' || isNotification) {
      return null;
    }

    if (method === 'initialize') {
      const startedAt = Date.now();
      const gate = requireJsonRpcAuth(
        authContext,
        'initialize',
        startedAt,
        responseId,
      );
      if (!gate.ok) {
        return gate.response;
      }
      return {
        jsonrpc: '2.0',
        id: responseId,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'rewind-mcp-server',
            version: '0.1.0',
          },
        },
      };
    }

    if (method === 'tools/list') {
      const startedAt = Date.now();
      const gate = requireJsonRpcAuth(
        authContext,
        'tools/list',
        startedAt,
        responseId,
      );
      if (!gate.ok) {
        return gate.response;
      }
      return {
        jsonrpc: '2.0',
        id: responseId,
        result: {
          tools: MCP_TOOL_DEFINITIONS,
        },
      };
    }

    if (method === 'tools/call') {
      const startedAt = Date.now();
      const paramsObj = isPlainRecord(params) ? params : {};
      const toolName =
        typeof paramsObj['name'] === 'string' && paramsObj['name'].length > 0
          ? paramsObj['name']
          : 'unknown';

      const gate = requireJsonRpcAuth(
        authContext,
        toolName,
        startedAt,
        responseId,
      );
      if (!gate.ok) {
        return gate.response;
      }

      const rawArgs = paramsObj['arguments'];
      const targetIdsOnly = extractAuditTargets(rawArgs);

      try {
        const ctx = await ensureCasesInitialized();
        let toolOutput: unknown;

        if (toolName === 'lookup') {
          toolOutput = executeLookup(ctx, rawArgs);
        } else if (toolName === 'step_through') {
          toolOutput = executeStepThrough(ctx, rawArgs);
        } else if (toolName === 'history_digest') {
          toolOutput = await executeHistoryDigest(ctx, rawArgs);
        } else {
          throw new McpToolError(
            -32601,
            'UNKNOWN_TOOL',
            'error',
            `Unknown MCP tool: "${toolName}"`,
          );
        }

        auditLogger.record({
          timestampIso: new Date().toISOString(),
          actorId: gate.actorId,
          toolName,
          decision: 'allowed',
          targetIdsOnly,
          durationMs: Date.now() - startedAt,
        });

        return {
          jsonrpc: '2.0',
          id: responseId,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(toolOutput),
              },
            ],
          },
        };
      } catch (err: unknown) {
        if (err instanceof McpToolError) {
          auditLogger.record({
            timestampIso: new Date().toISOString(),
            actorId: gate.actorId,
            toolName,
            decision: err.auditDecision,
            targetIdsOnly,
            durationMs: Date.now() - startedAt,
            errorCode: err.errorCode,
          });
          return {
            jsonrpc: '2.0',
            id: responseId,
            error: {
              code: err.rpcCode,
              message: err.message,
            },
          };
        }

        auditLogger.record({
          timestampIso: new Date().toISOString(),
          actorId: gate.actorId,
          toolName,
          decision: 'error',
          targetIdsOnly,
          durationMs: Date.now() - startedAt,
          errorCode: 'INTERNAL_ERROR',
        });
        return {
          jsonrpc: '2.0',
          id: responseId,
          error: {
            code: -32603,
            message: 'Internal server error',
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id: responseId,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  }

  let httpServer: http.Server | undefined;
  let stdioReader: readline.Interface | undefined;

  async function startHttpServer(
    httpOptions?: McpHttpStartOptions,
  ): Promise<McpHttpStartResult> {
    const host = httpOptions?.host ?? '127.0.0.1';
    const port = httpOptions?.port ?? 0;

    if (!isLoopbackHost(host)) {
      throw new Error(
        `Refused non-loopback host "${host}": Rewind MCP server must bind strictly to loopback (127.0.0.1, localhost, or ::1)`,
      );
    }

    if (httpServer !== undefined) {
      throw new Error('MCP HTTP server is already running');
    }

    let boundPort = 0;

    const srv = http.createServer((req, res) => {
      void (async () => {
        const method = req.method ?? 'GET';
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(
            req.url ?? '/',
            `http://${host === '::1' ? '[::1]' : host}`,
          );
        } catch {
          sendHttpJson(res, 400, { error: 'Invalid request URL' });
          return;
        }

        if (!isValidLoopbackHostHeader(req.headers.host, boundPort)) {
          sendHttpJson(res, 403, {
            error: 'Forbidden: invalid or non-loopback Host header',
          });
          return;
        }

        if (!isValidLoopbackOrigin(req.headers.origin)) {
          sendHttpJson(res, 403, {
            error: 'Forbidden: non-loopback Origin header rejected',
          });
          return;
        }

        if (parsedUrl.pathname === '/health') {
          if (method !== 'GET') {
            sendHttpJson(res, 405, { error: 'Method not allowed' });
            return;
          }
          sendHttpJson(res, 200, {
            ok: true,
            tools: MCP_TOOL_DEFINITIONS.map((t) => t.name),
          });
          return;
        }

        if (parsedUrl.pathname === '/mcp') {
          if (method !== 'POST') {
            sendHttpJson(res, 405, { error: 'Method not allowed' });
            return;
          }

          if (!isJsonContentType(req.headers['content-type'])) {
            sendHttpJson(res, 415, {
              error:
                'Unsupported Media Type: Content-Type application/json required',
            });
            return;
          }

          const startedAt = Date.now();
          const authHeader = req.headers.authorization;
          const authResult = authenticator.verifyAuthorizationHeader(authHeader);
          if (!authResult.ok) {
            auditLogger.record({
              timestampIso: new Date().toISOString(),
              actorId: 'anonymous',
              toolName: 'http.mcp',
              decision: 'denied_auth',
              targetIdsOnly: {},
              durationMs: Date.now() - startedAt,
              errorCode: 'HTTP_401_UNAUTHORIZED',
            });
            sendHttpJson(res, 401, {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32001,
                message: 'Unauthorized: valid Bearer token required',
              },
            });
            return;
          }

          let rawBody: string;
          try {
            rawBody = await readRequestBody(req);
          } catch (err: unknown) {
            if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
              sendHttpJson(
                res,
                413,
                { error: 'Request payload too large' },
                { Connection: 'close' },
                () => {
                  req.socket.destroy();
                },
              );
              return;
            }
            sendHttpJson(res, 400, { error: 'Failed to read request body' });
            return;
          }
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawBody);
          } catch {
            sendHttpJson(res, 400, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error: invalid JSON' },
            });
            return;
          }

          const rpcResponse = await handleJsonRpc(parsedJson, {
            ...(authHeader !== undefined
              ? { authorizationHeader: authHeader }
              : {}),
          });

          if (rpcResponse === null) {
            res.writeHead(204);
            res.end();
            return;
          }

          sendHttpJson(res, 200, rpcResponse);
          return;
        }

        sendHttpJson(res, 404, { error: 'Not found' });
      })().catch(() => {
        if (!res.headersSent) {
          sendHttpJson(res, 500, {
            error: 'Internal server error',
          });
        }
      });
    });

    httpServer = srv;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        srv.off('listening', onListening);
        httpServer = undefined;
        reject(err);
      };
      const onListening = (): void => {
        srv.off('error', onError);
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(port, host);
    });

    const address = srv.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Failed to resolve bound HTTP address');
    }
    boundPort = address.port;

    const formattedHost = host === '::1' ? '[::1]' : host;
    return {
      host,
      port: address.port,
      url: `http://${formattedHost}:${String(address.port)}`,
    };
  }

  function startStdio(
    input: NodeJS.ReadableStream,
    output: NodeJS.WritableStream,
    authContext?: McpAuthContext,
  ): void {
    if (stdioReader !== undefined) {
      stdioReader.close();
    }

    const rl = readline.createInterface({
      input,
      crlfDelay: Infinity,
    });
    stdioReader = rl;

    let queue: Promise<void> = Promise.resolve();

    rl.on('line', (line: string) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        return;
      }
      queue = queue
        .then(async () => {
          const response = await handleJsonRpc(trimmed, authContext);
          if (response !== null) {
            output.write(`${JSON.stringify(response)}\n`);
          }
        })
        .catch(() => {
          // Keep stdio queue alive after transient errors on individual lines.
        });
    });
  }

  async function stop(): Promise<void> {
    if (stdioReader !== undefined) {
      stdioReader.close();
      stdioReader = undefined;
    }
    if (httpServer !== undefined) {
      const srv = httpServer;
      httpServer = undefined;
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    }
  }

  return {
    handleJsonRpc,
    startHttpServer,
    startStdio,
    getAuditRecords: () => auditLogger.getRecords(),
    stop,
  };
}
