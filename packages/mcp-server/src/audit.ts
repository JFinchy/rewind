import fs from 'node:fs';
import path from 'node:path';

/** Authorization and policy outcome recorded for every MCP tool invocation. */
export type AuditDecision =
  | 'allowed'
  | 'denied_auth'
  | 'denied_policy'
  | 'error';

/** Zero-PII, zero-token audit record emitted for MCP calls. */
export interface AuditRecord {
  readonly timestampIso: string;
  readonly actorId: string;
  readonly toolName: string;
  readonly decision: AuditDecision;
  readonly targetIdsOnly: Readonly<Record<string, string>>;
  readonly durationMs: number;
  readonly errorCode?: string;
}

/** Audit sink storing sanitized records in memory and optionally as JSONL. */
export interface AuditLogger {
  record(entry: AuditRecord): void;
  getRecords(): readonly AuditRecord[];
}

const BLOCKED_AUDIT_KEYS: ReadonlySet<string> = new Set([
  'token',
  'authtoken',
  'auth_token',
  'authorization',
  'email',
  'actor.email',
  'user.email',
  'message',
  'body',
  'secret',
  'password',
  'credential',
  'credentials',
  'prompt',
  'name',
  'cookie',
  'set-cookie',
  'apikey',
  'api_key',
  'api.key',
  'query',
  'headers',
  'payload',
  'flagoverrides',
  'sandboxflagoverrides',
]);

const SAFE_AUDIT_TARGET_KEYS: ReadonlySet<string> = new Set([
  'caseId',
  'traceId',
  'entryPointId',
  'commitSha',
  'ref',
  'appId',
  'repoPath',
  'queryLength',
  'flagOverridesCount',
  'maxCommits',
  'limit',
  'mode',
  'method',
  'revealedRequested',
  'httpStatus',
  'sandboxHost',
]);

const MAX_AUDIT_VALUE_LENGTH = 128;
const MAX_IN_MEMORY_AUDIT_RECORDS = 10_000;
const REDACTED_INVALID_AUDIT_ID = '[redacted_invalid_id]';
const SAFE_AUDIT_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const UNSAFE_AUDIT_SECRET_RE =
  /(?:bearer|sk_|password|credential|ghp_|gho_|xox[baprs]-|(?:token|secret|api_?key)[:=])/i;
const ALLOWED_AUDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'initialize',
  'tools/list',
  'lookup',
  'step_through',
  'history_digest',
  'http.mcp',
]);

function isSafeAuditIdentifier(value: string): boolean {
  if (value.length === 0 || value.length > MAX_AUDIT_VALUE_LENGTH) {
    return false;
  }
  if (!SAFE_AUDIT_ID_RE.test(value)) {
    return false;
  }
  if (value.includes('..') || value.includes('://')) {
    return false;
  }
  if (UNSAFE_AUDIT_SECRET_RE.test(value)) {
    return false;
  }
  return true;
}

function formatSafeAuditValue(key: string, value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    if (trimmed === REDACTED_INVALID_AUDIT_ID) {
      return REDACTED_INVALID_AUDIT_ID;
    }
    if (key === 'repoPath') {
      const base = path.basename(trimmed);
      if (base.length === 0 || base === '.' || base === '..') {
        return REDACTED_INVALID_AUDIT_ID;
      }
      return isSafeAuditIdentifier(base) ? base : REDACTED_INVALID_AUDIT_ID;
    }
    return isSafeAuditIdentifier(trimmed)
      ? trimmed
      : REDACTED_INVALID_AUDIT_ID;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

/**
 * Strip all PII, token, credential, and free-text keys from audit targets,
 * retaining only allowlisted identifier/path/count strings validated against
 * safe ID rules (and basenaming `repoPath`).
 */
export function sanitizeAuditTargets(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
  const sanitized: Record<string, string> = {};
  const keys = Object.keys(raw).sort();
  for (const key of keys) {
    if (BLOCKED_AUDIT_KEYS.has(key.trim().toLowerCase())) {
      continue;
    }
    if (!SAFE_AUDIT_TARGET_KEYS.has(key)) {
      continue;
    }
    const formatted = formatSafeAuditValue(key, raw[key]);
    if (formatted !== undefined) {
      sanitized[key] = formatted;
    }
  }
  return sanitized;
}

/** Options for constructing an MCP audit logger. */
export interface CreateAuditLoggerOptions {
  readonly logFilePath?: string;
}

/**
 * Create an in-memory + optional append-only JSONL audit logger that enforces
 * target sanitization before storing or writing any `AuditRecord`.
 */
export function createAuditLogger(
  options?: CreateAuditLoggerOptions,
): AuditLogger {
  const records: AuditRecord[] = [];
  const logFilePath = options?.logFilePath;

  if (logFilePath !== undefined && logFilePath.trim().length > 0) {
    fs.mkdirSync(path.dirname(path.resolve(logFilePath)), { recursive: true });
  }

  function record(entry: AuditRecord): void {
    const safeTargets = sanitizeAuditTargets(entry.targetIdsOnly);
    const safeToolName = ALLOWED_AUDIT_TOOL_NAMES.has(entry.toolName)
      ? entry.toolName
      : 'unknown';
    const cleanEntry: AuditRecord = {
      timestampIso: entry.timestampIso,
      actorId: entry.actorId,
      toolName: safeToolName,
      decision: entry.decision,
      targetIdsOnly: safeTargets,
      durationMs: Math.max(0, Math.round(entry.durationMs)),
      ...(entry.errorCode !== undefined ? { errorCode: entry.errorCode } : {}),
    };
    if (records.length >= MAX_IN_MEMORY_AUDIT_RECORDS) {
      records.shift();
    }
    records.push(cleanEntry);

    if (logFilePath !== undefined && logFilePath.trim().length > 0) {
      try {
        fs.appendFileSync(
          logFilePath,
          `${JSON.stringify(cleanEntry)}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
      } catch (err: unknown) {
        const msg =
          err instanceof Error ? err.message : 'Audit file append failed';
        console.error(`[rewind-mcp] Audit log write failed: ${msg}`);
      }
    }
  }

  function getRecords(): readonly AuditRecord[] {
    return [...records];
  }

  return {
    record,
    getRecords,
  };
}
