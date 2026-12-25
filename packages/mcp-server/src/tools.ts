import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createGoAdapter } from '@rewind/adapter-go';
import {
  ReplayRefusalError,
  assertLoopbackSandboxTarget,
  findGoverningBranches,
  isNegatedFlagBranch,
  runSandboxFlagFork,
  type SandboxFlagArmTelemetry,
  type SandboxFlagState,
} from '@rewind/adapter-inline-capture';
import { createTauriRustAdapter } from '@rewind/adapter-tauri-rust';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import {
  validateStepModel,
  type BoundaryEdge,
  type CodeMap,
  type CodeNode,
  type EntryPoint,
  type HistoryCommitEntry,
  type HistoryLedger,
  type HistoryTierCounts,
  type MaskedField,
  type StepModel,
} from '@rewind/core-model';
import { buildHistoryLedger } from '@rewind/history-differ';
import { buildCodeMap, type LanguageAdapter } from '@rewind/map-builder';
import {
  DEFAULT_SAFE_ALLOWLIST,
  type RawTelemetryLog,
  type RawTelemetrySpan,
  type RawTraceInput,
} from '@rewind/masker';
import type { WorkbenchCase } from '@rewind/ui-workbench';
import type { AuditDecision } from './audit.js';

/** Supported MCP tool names exposed by `@rewind/mcp-server`. */
export type McpToolName = 'lookup' | 'step_through' | 'history_digest';

/** MCP `tools/list` schema entry. */
export interface McpToolDefinition {
  readonly name: McpToolName;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** Sandbox base-trace and flag-arm telemetry fixture for a case. */
export interface SandboxCaseConfig {
  readonly baseTrace: RawTraceInput;
  readonly flagArmTelemetry: Readonly<
    Record<string, Readonly<Record<string, SandboxFlagArmTelemetry>>>
  >;
}

/** Execution context supplied to MCP tool handlers. */
export interface McpToolContext {
  readonly cases: ReadonlyMap<string, WorkbenchCase>;
  readonly sandboxConfigs?: ReadonlyMap<string, SandboxCaseConfig>;
  readonly allowedRepoRoots?: readonly string[];
}

/** Structural error thrown by MCP tool handlers with JSON-RPC & audit metadata. */
export class McpToolError extends Error {
  readonly rpcCode: number;
  readonly errorCode: string;
  readonly auditDecision: AuditDecision;

  /** Construct an MCP tool error with JSON-RPC code and audit classification. */
  constructor(
    rpcCode: number,
    errorCode: string,
    auditDecision: AuditDecision,
    message: string,
  ) {
    super(message);
    this.name = 'McpToolError';
    this.rpcCode = rpcCode;
    this.errorCode = errorCode;
    this.auditDecision = auditDecision;
  }
}

/** JSON Schema definitions advertised by `tools/list`. */
export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'lookup',
    description:
      'Search loaded Rewind cases by traceId, traceId prefix, caseId, or entryPoint without exposing raw PII.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description:
            'Trace ID, trace ID prefix, case ID, app ID, or entryPoint id/symbol/label. Omit to list all cases.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Optional maximum number of matches to return.',
        },
      },
    },
  },
  {
    name: 'step_through',
    description:
      'Inspect a masked StepModel for a case, optionally forking feature flags in local sandbox_mock mode. Refuses revealed=true.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['caseId'],
      properties: {
        caseId: {
          type: 'string',
          minLength: 1,
          description: 'Loaded WorkbenchCase identifier.',
        },
        revealed: {
          type: 'boolean',
          description:
            'Must be false or omitted. Passing revealed=true is always refused (Zero-PII invariant).',
        },
        sandboxFlagOverrides: {
          type: 'object',
          description:
            'Optional map of feature-flag keys to boolean or string values for sandbox_mock evaluation.',
          additionalProperties: {
            oneOf: [{ type: 'boolean' }, { type: 'string' }],
          },
        },
        sandboxUrl: {
          type: 'string',
          description:
            'Optional loopback-only sandbox target URL (127.0.0.1, localhost, or ::1).',
        },
      },
    },
  },
  {
    name: 'history_digest',
    description:
      'Return a deterministic, zero-LLM-token 3-tier history digest for a loaded caseId or a read-only local git repoPath.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        caseId: {
          type: 'string',
          minLength: 1,
          description: 'Loaded WorkbenchCase identifier.',
        },
        repoPath: {
          type: 'string',
          minLength: 1,
          description:
            'Local git repository path inspected read-only via git archive and git log.',
        },
        ref: {
          type: 'string',
          minLength: 1,
          description: 'Git ref or commit SHA (defaults to HEAD).',
        },
        appId: {
          type: 'string',
          minLength: 1,
          description: 'Application identifier when reading from repoPath.',
        },
        entryPointId: {
          type: 'string',
          minLength: 1,
          description: 'EntryPoint id, symbol, or label to scope history.',
        },
        maxCommits: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum first-parent commits to analyze (default 20).',
        },
      },
    },
  },
] as const;

/** Safe entry-point summary returned in `lookup` responses. */
export interface LookupEntryPointSummary {
  readonly id: string;
  readonly kind: EntryPoint['kind'];
  readonly label: string;
  readonly symbol: string;
  readonly file: string;
  readonly line: number;
}

/** Safe, zero-PII case match summary returned by `lookup`. */
export interface LookupMatch {
  readonly caseId: string;
  readonly title: string;
  readonly appId: string;
  readonly commitSha: string;
  readonly branchLabel: string;
  readonly source: WorkbenchCase['source'];
  readonly traceId: string;
  readonly statusLabel: string;
  readonly totalDurationMs: number;
  readonly certaintySummary: StepModel['certaintySummary'];
  readonly stepsCount: number;
  readonly entryPoints: readonly LookupEntryPointSummary[];
}

/** Output returned by `executeLookup`. */
export interface LookupResult {
  readonly matches: readonly LookupMatch[];
  readonly total: number;
}

/** Output returned by `executeStepThrough`. */
export interface StepThroughResult {
  readonly caseId: string;
  readonly commitSha: string;
  readonly mode: 'masked_case' | 'sandbox_mock';
  readonly stepModel: StepModel;
  readonly flagStates?: readonly SandboxFlagState[];
  readonly flippedFromBase?: {
    readonly newlyEvidencedStepIds: readonly string[];
    readonly newlyUntakenArms: readonly string[];
  };
}

/** Output returned by `executeHistoryDigest` (zero LLM tokens). */
export interface HistoryDigestResult {
  readonly entryPointId: string;
  readonly headCommitSha: string;
  readonly tierCounts: HistoryTierCounts;
  readonly summaryText: string;
  readonly entries: readonly HistoryCommitEntry[];
}

const FORBIDDEN_PROTOTYPE_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^{}~-]+$/;
const LOOKUP_ALLOWED_KEYS = new Set<string>(['query', 'limit']);
const STEP_THROUGH_ALLOWED_KEYS = new Set<string>([
  'caseId',
  'sandboxFlagOverrides',
  'sandboxUrl',
  'revealed',
]);
const HISTORY_DIGEST_ALLOWED_KEYS = new Set<string>([
  'caseId',
  'repoPath',
  'ref',
  'appId',
  'entryPointId',
  'maxCommits',
]);
const MAX_LOOKUP_LIMIT = 100;
const MAX_HISTORY_COMMITS = 200;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoRevealedOrUnmasked(value: unknown, depth = 0): void {
  if (depth > 10 || value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoRevealedOrUnmasked(item, depth + 1);
    }
    return;
  }
  for (const [key, fieldValue] of Object.entries(value)) {
    const normalized = key.trim().toLowerCase();
    if (normalized === 'revealed' || normalized === 'unmasked') {
      if (fieldValue !== false) {
        throw new McpToolError(
          -32003,
          'REVEALED_REPLAY_REFUSED',
          'denied_policy',
          'Refused: revealed/unmasked payloads are prohibited (Zero-PII invariant)',
        );
      }
    }
    assertNoRevealedOrUnmasked(fieldValue, depth + 1);
  }
}

function assertAllowedKeys(
  args: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  toolName: string,
): void {
  for (const key of Object.keys(args)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key) || !allowedKeys.has(key)) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        `Unexpected argument "${key}" for ${toolName}`,
      );
    }
  }
}

function isPathInsideAllowedRoots(
  resolvedTarget: string,
  allowedRepoRoots: readonly string[],
): boolean {
  for (const rawRoot of allowedRepoRoots) {
    let resolvedRoot: string;
    try {
      resolvedRoot = fs.realpathSync(path.resolve(rawRoot));
    } catch {
      continue;
    }
    const prefix = resolvedRoot.endsWith(path.sep)
      ? resolvedRoot
      : `${resolvedRoot}${path.sep}`;
    if (resolvedTarget === resolvedRoot || resolvedTarget.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function assertPathWithinAllowedRoots(
  repoPath: string,
  allowedRepoRoots: readonly string[],
): void {
  let resolvedRepo: string;
  try {
    resolvedRepo = fs.realpathSync(repoPath);
  } catch {
    throw new McpToolError(
      -32003,
      'REPO_PATH_NOT_ALLOWED',
      'denied_policy',
      'Refused: repoPath could not be resolved against allowedRepoRoots',
    );
  }

  if (!isPathInsideAllowedRoots(resolvedRepo, allowedRepoRoots)) {
    throw new McpToolError(
      -32003,
      'REPO_PATH_NOT_ALLOWED',
      'denied_policy',
      'Refused: repoPath is outside allowedRepoRoots',
    );
  }

  let resolvedToplevel: string;
  try {
    const rawToplevel = execFileSync(
      'git',
      ['-C', resolvedRepo, 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', timeout: 10_000 },
    );
    resolvedToplevel = fs.realpathSync(rawToplevel.trim());
  } catch {
    throw new McpToolError(
      -32003,
      'REPO_PATH_NOT_ALLOWED',
      'denied_policy',
      'Refused: repoPath git repository toplevel could not be verified inside allowedRepoRoots',
    );
  }

  if (!isPathInsideAllowedRoots(resolvedToplevel, allowedRepoRoots)) {
    throw new McpToolError(
      -32003,
      'REPO_PATH_NOT_ALLOWED',
      'denied_policy',
      'Refused: git repository toplevel is outside allowedRepoRoots',
    );
  }
}

function toLookupMatch(item: WorkbenchCase): LookupMatch {
  return {
    caseId: item.id,
    title: item.title,
    appId: item.appId,
    commitSha: item.commitSha,
    branchLabel: item.branchLabel,
    source: item.source,
    traceId: item.traceId,
    statusLabel: item.statusLabel,
    totalDurationMs: item.totalDurationMs,
    certaintySummary: item.stepModel.certaintySummary,
    stepsCount: item.stepModel.steps.length,
    entryPoints: item.codeMap.entryPoints.map((ep) => ({
      id: ep.id,
      kind: ep.kind,
      label: ep.label,
      symbol: ep.symbol,
      file: ep.file,
      line: ep.line,
    })),
  };
}

function scoreCaseMatch(item: WorkbenchCase, qLower: string): number {
  if (item.traceId.toLowerCase() === qLower) {
    return 100;
  }
  if (item.traceId.toLowerCase().startsWith(qLower)) {
    return 90;
  }
  if (item.id.toLowerCase() === qLower) {
    return 85;
  }
  if (item.id.toLowerCase().includes(qLower)) {
    return 70;
  }
  if (item.appId.toLowerCase() === qLower) {
    return 60;
  }
  const exactEp = item.codeMap.entryPoints.some(
    (ep) =>
      ep.id.toLowerCase() === qLower ||
      ep.symbol.toLowerCase() === qLower ||
      ep.label.toLowerCase() === qLower,
  );
  if (exactEp) {
    return 55;
  }
  const partialEp = item.codeMap.entryPoints.some(
    (ep) =>
      ep.id.toLowerCase().includes(qLower) ||
      ep.symbol.toLowerCase().includes(qLower) ||
      ep.label.toLowerCase().includes(qLower),
  );
  if (partialEp) {
    return 40;
  }
  return 0;
}

/**
 * Search loaded cases by `traceId`, prefix, `caseId`, `appId`, or `entryPoint`,
 * returning strictly structural metadata and zero raw PII.
 */
export function executeLookup(
  ctx: McpToolContext,
  rawArgs: unknown,
): LookupResult {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainRecord(args)) {
    throw new McpToolError(
      -32602,
      'INVALID_PARAMS',
      'error',
      'lookup arguments must be a JSON object',
    );
  }
  assertNoRevealedOrUnmasked(args);
  assertAllowedKeys(args, LOOKUP_ALLOWED_KEYS, 'lookup');

  let query = '';
  if (args['query'] !== undefined) {
    if (typeof args['query'] !== 'string') {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        'lookup.query must be a string',
      );
    }
    query = args['query'].trim();
  }

  let limit: number | undefined;
  if (args['limit'] !== undefined) {
    if (
      typeof args['limit'] !== 'number' ||
      !Number.isInteger(args['limit']) ||
      args['limit'] < 1 ||
      args['limit'] > MAX_LOOKUP_LIMIT
    ) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        `lookup.limit must be an integer between 1 and ${String(MAX_LOOKUP_LIMIT)}`,
      );
    }
    limit = args['limit'];
  }

  const allCases = [...ctx.cases.values()];
  let ranked: WorkbenchCase[];

  if (query.length === 0) {
    ranked = allCases;
  } else {
    const qLower = query.toLowerCase();
    ranked = allCases
      .map((item) => ({ item, score: scoreCaseMatch(item, qLower) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        return a.item.id.localeCompare(b.item.id);
      })
      .map((entry) => entry.item);
  }

  const total = ranked.length;
  const sliced = limit !== undefined ? ranked.slice(0, limit) : ranked;
  return {
    matches: sliced.map(toLookupMatch),
    total,
  };
}

function collectSubtreeEdges(
  rootNodeId: string,
  nodeById: ReadonlyMap<string, CodeNode>,
  edgesBySource: ReadonlyMap<string, readonly BoundaryEdge[]>,
): readonly BoundaryEdge[] {
  const result: BoundaryEdge[] = [];
  const visited = new Set<string>();
  const stack: string[] = [rootNodeId];

  while (stack.length > 0) {
    const currentId = stack.pop();
    if (currentId === undefined || visited.has(currentId)) {
      continue;
    }
    visited.add(currentId);

    const edges = edgesBySource.get(currentId);
    if (edges !== undefined) {
      result.push(...edges);
    }

    const node = nodeById.get(currentId);
    if (node !== undefined) {
      for (const childId of node.childrenIds) {
        stack.push(childId);
      }
    }
  }

  return result;
}

function deriveArmTelemetryFromEdges(
  edges: readonly BoundaryEdge[],
): SandboxFlagArmTelemetry | undefined {
  let logPrefix: string | undefined;
  let dbOperation: string | undefined;
  let egressProvider: string | undefined;

  for (const edge of edges) {
    if (
      edge.kind === 'log_call' &&
      edge.staticKey !== null &&
      edge.staticKey.length > 0 &&
      logPrefix === undefined
    ) {
      logPrefix = edge.staticKey;
    } else if (
      edge.kind === 'db_query' &&
      dbOperation === undefined
    ) {
      const candidate = edge.staticKey ?? edge.target;
      if (candidate.length > 0) {
        dbOperation = candidate;
      }
    } else if (
      edge.kind === 'http_egress' &&
      egressProvider === undefined
    ) {
      const candidate = edge.staticKey ?? edge.target;
      if (candidate.length > 0) {
        egressProvider = candidate;
      }
    }
  }

  if (
    logPrefix === undefined &&
    dbOperation === undefined &&
    egressProvider === undefined
  ) {
    return undefined;
  }

  return {
    ...(logPrefix !== undefined ? { logPrefix } : {}),
    ...(dbOperation !== undefined ? { dbOperation } : {}),
    ...(egressProvider !== undefined ? { egressProvider } : {}),
  };
}

function deriveFlagArmTelemetry(
  codeMap: CodeMap,
): Readonly<Record<string, Readonly<Record<string, SandboxFlagArmTelemetry>>>> {
  const nodeById = new Map<string, CodeNode>();
  for (const node of codeMap.nodes) {
    if (!nodeById.has(node.id)) {
      nodeById.set(node.id, node);
    }
  }

  const edgesBySource = new Map<string, BoundaryEdge[]>();
  const flagKeys = new Set<string>();
  for (const edge of codeMap.boundaryEdges) {
    const list = edgesBySource.get(edge.sourceNodeId);
    if (list !== undefined) {
      list.push(edge);
    } else {
      edgesBySource.set(edge.sourceNodeId, [edge]);
    }
    if (
      edge.kind === 'feature_flag' &&
      edge.staticKey !== null &&
      edge.staticKey.length > 0 &&
      !FORBIDDEN_PROTOTYPE_KEYS.has(edge.staticKey)
    ) {
      flagKeys.add(edge.staticKey);
    }
  }

  const result = Object.create(null) as Record<
    string,
    Record<string, SandboxFlagArmTelemetry>
  >;

  for (const flagKey of flagKeys) {
    const governingBranches = findGoverningBranches(
      codeMap,
      nodeById,
      flagKey,
    );

    for (const branch of governingBranches) {
      const negated = isNegatedFlagBranch(branch, flagKey);
      for (const childId of branch.childrenIds) {
        const armNode = nodeById.get(childId);
        if (armNode === undefined || armNode.kind !== 'branch_arm') {
          continue;
        }
        const armValue =
          armNode.armLabel === 'then'
            ? negated
              ? 'false'
              : 'true'
            : armNode.armLabel === 'else'
              ? negated
                ? 'true'
                : 'false'
              : armNode.armLabel;
        if (armValue === undefined || FORBIDDEN_PROTOTYPE_KEYS.has(armValue)) {
          continue;
        }
        const subtreeEdges = collectSubtreeEdges(
          armNode.id,
          nodeById,
          edgesBySource,
        );
        const telemetry = deriveArmTelemetryFromEdges(subtreeEdges);
        if (telemetry !== undefined) {
          let perFlag = result[flagKey];
          if (perFlag === undefined) {
            perFlag = Object.create(null) as Record<
              string,
              SandboxFlagArmTelemetry
            >;
            result[flagKey] = perFlag;
          }
          perFlag[armValue] = telemetry;
        }
      }
    }
  }

  return result;
}

function synthesizeBaseTraceFromCase(foundCase: WorkbenchCase): RawTraceInput {
  const spanAttributesById = new Map<string, Record<string, unknown>>();
  const spanNamesById = new Map<string, string>();
  const spanParentById = new Map<string, string | undefined>();
  const orderedSpanIds: string[] = [];

  for (const step of foundCase.stepModel.steps) {
    if (step.certainty !== 'Evidenced') {
      continue;
    }
    for (const ev of step.evidence) {
      if (ev.source === 'span') {
        const spanId = ev.sourceRef;
        if (!spanAttributesById.has(spanId)) {
          spanAttributesById.set(
            spanId,
            Object.create(null) as Record<string, unknown>,
          );
          spanNamesById.set(spanId, step.symbol);
          orderedSpanIds.push(spanId);
        }
        const attrs = spanAttributesById.get(spanId)!;
        for (const field of ev.matchedFields) {
          if (
            field.state === 'allowed' &&
            !FORBIDDEN_PROTOTYPE_KEYS.has(field.key)
          ) {
            attrs[field.key] = field.display;
          }
        }
      } else if (ev.source === 'flag_evaluation') {
        const targetSpanId =
          ev.sourceRef.startsWith('span-')
            ? ev.sourceRef
            : orderedSpanIds[0] ?? 'span-entry-synthetic';
        if (!spanAttributesById.has(targetSpanId)) {
          spanAttributesById.set(
            targetSpanId,
            Object.create(null) as Record<string, unknown>,
          );
          spanNamesById.set(targetSpanId, step.symbol);
          orderedSpanIds.push(targetSpanId);
        }
        const attrs = spanAttributesById.get(targetSpanId)!;
        for (const field of ev.matchedFields) {
          if (
            field.state === 'allowed' &&
            !FORBIDDEN_PROTOTYPE_KEYS.has(field.key)
          ) {
            attrs[field.key] = field.display;
          }
        }
      }
    }
  }

  if (orderedSpanIds.length === 0) {
    orderedSpanIds.push('span-entry-synthetic');
    spanAttributesById.set('span-entry-synthetic', {
      'code.function': foundCase.stepModel.entryPointId,
    });
    spanNamesById.set('span-entry-synthetic', 'entry');
  }

  const rootSpanId = orderedSpanIds[0]!;
  for (const spanId of orderedSpanIds) {
    spanParentById.set(spanId, spanId === rootSpanId ? undefined : rootSpanId);
  }

  const spans: RawTelemetrySpan[] = orderedSpanIds.map((spanId, idx) => {
    const startNano = BigInt(1700000100000000000) + BigInt(idx * 1000000);
    const endNano = startNano + BigInt(5000000);
    const parentSpanId = spanParentById.get(spanId);
    return {
      spanId,
      ...(parentSpanId !== undefined ? { parentSpanId } : {}),
      traceId: foundCase.traceId,
      name: spanNamesById.get(spanId) ?? 'span',
      startTimeUnixNano: String(startNano),
      endTimeUnixNano: String(endNano),
      statusCode: 'ok',
      attributes: spanAttributesById.get(spanId) ?? {},
    };
  });

  const logs: RawTelemetryLog[] = foundCase.correlatedLogs.map((log) => {
    const safeAttrs = Object.create(null) as Record<string, unknown>;
    for (const attr of log.attributes) {
      if (
        attr.state === 'allowed' &&
        !FORBIDDEN_PROTOTYPE_KEYS.has(attr.key)
      ) {
        safeAttrs[attr.key] = attr.display;
      }
    }
    return {
      logId: log.logId,
      ...(log.traceId !== undefined ? { traceId: log.traceId } : {}),
      ...(log.spanId !== undefined ? { spanId: log.spanId } : {}),
      timestampUnixNano: log.timestampUnixNano,
      severity: log.severity,
      body: log.body.state === 'allowed' ? log.body.display : '[masked]',
      attributes: safeAttrs,
    };
  });

  return {
    traceId: foundCase.traceId,
    commitSha: foundCase.commitSha,
    payloadMeta: {
      revealed: false,
      readOnly: true,
      source: 'sandbox_mock',
    },
    spans,
    logs,
  };
}

/**
 * Derive default sandbox configurations for a collection of `WorkbenchCase`s
 * without introducing any PII or external side effects.
 */
export function getDefaultSandboxConfigs(
  cases: readonly WorkbenchCase[],
): ReadonlyMap<string, SandboxCaseConfig> {
  const map = new Map<string, SandboxCaseConfig>();
  for (const item of cases) {
    map.set(item.id, {
      baseTrace: synthesizeBaseTraceFromCase(item),
      flagArmTelemetry: deriveFlagArmTelemetry(item.codeMap),
    });
  }
  return map;
}

function getSandboxConfigForCase(
  ctx: McpToolContext,
  foundCase: WorkbenchCase,
): SandboxCaseConfig {
  const explicit = ctx.sandboxConfigs?.get(foundCase.id);
  if (explicit !== undefined) {
    return explicit;
  }
  return {
    baseTrace: synthesizeBaseTraceFromCase(foundCase),
    flagArmTelemetry: deriveFlagArmTelemetry(foundCase.codeMap),
  };
}

const SAFE_ALLOWLIST_SET: ReadonlySet<string> = new Set(
  DEFAULT_SAFE_ALLOWLIST.map((key) => key.trim().toLowerCase()),
);
const VALID_MASKED_DISPLAYS: ReadonlySet<string> = new Set([
  '[masked]',
  '[pre-redacted]',
  '[redacted]',
  '[depth]',
]);
const VALID_ABSENT_DISPLAYS: ReadonlySet<string> = new Set(['[absent]', '']);
const PRE_REDACTED_CHARS_RE = /^<\d+\s+chars?>$/i;

function assertMaskedFieldSafe(field: MaskedField, context: string): void {
  if (field.state === 'redacted_refused') {
    throw new McpToolError(
      -32003,
      'PII_POLICY_VIOLATION',
      'denied_policy',
      `Refused: redacted_refused marker present in ${context} (${field.key})`,
    );
  }
  if (field.state === 'allowed') {
    const normalizedKey = field.key.trim().toLowerCase();
    if (!SAFE_ALLOWLIST_SET.has(normalizedKey)) {
      throw new McpToolError(
        -32003,
        'PII_POLICY_VIOLATION',
        'denied_policy',
        `Refused: non-allowlisted field "${field.key}" cannot have state="allowed" in ${context}`,
      );
    }
    return;
  }
  if (field.state === 'masked') {
    const display = field.display.trim();
    if (
      !VALID_MASKED_DISPLAYS.has(display.toLowerCase()) &&
      !PRE_REDACTED_CHARS_RE.test(display)
    ) {
      throw new McpToolError(
        -32003,
        'PII_POLICY_VIOLATION',
        'denied_policy',
        `Refused: masked field "${field.key}" in ${context} has invalid display marker`,
      );
    }
    return;
  }
  if (field.state === 'absent') {
    const display = field.display.trim().toLowerCase();
    if (!VALID_ABSENT_DISPLAYS.has(display)) {
      throw new McpToolError(
        -32003,
        'PII_POLICY_VIOLATION',
        'denied_policy',
        `Refused: absent field "${field.key}" in ${context} has non-empty display marker`,
      );
    }
    return;
  }
  throw new McpToolError(
    -32003,
    'PII_POLICY_VIOLATION',
    'denied_policy',
    `Refused: unsupported mask state on field "${field.key}" in ${context}`,
  );
}

/**
 * Enforce deny-by-default masking invariants (`DEFAULT_SAFE_ALLOWLIST`, refusal of
 * `redacted_refused`, and strict `masked`/`absent` display checks) across a `StepModel`.
 */
export function assertStepModelPiiSafe(
  model: StepModel,
  context: string,
): void {
  for (const step of model.steps) {
    for (const ev of step.evidence) {
      for (const field of ev.matchedFields) {
        assertMaskedFieldSafe(
          field,
          `${context} step "${step.stepId}" evidence "${ev.id}"`,
        );
      }
    }
  }
  for (const timeline of model.dataTimeline) {
    for (const hop of timeline.hops) {
      assertMaskedFieldSafe(
        hop.maskedValue,
        `${context} dataTimeline "${timeline.key}" hop ${String(hop.hopIndex)}`,
      );
    }
  }
}

/**
 * Enforce zero-PII and structural `StepModel` invariants across a registered `WorkbenchCase`.
 */
export function assertWorkbenchCasePiiSafe(workbenchCase: WorkbenchCase): void {
  assertValidStepModelOrThrow(
    workbenchCase.stepModel,
    `case "${workbenchCase.id}"`,
  );
  for (const log of workbenchCase.correlatedLogs) {
    assertMaskedFieldSafe(
      log.body,
      `case "${workbenchCase.id}" log "${log.logId}" body`,
    );
    for (const attr of log.attributes) {
      assertMaskedFieldSafe(
        attr,
        `case "${workbenchCase.id}" log "${log.logId}" attribute`,
      );
    }
  }
}

function assertValidStepModelOrThrow(model: StepModel, context: string): void {
  const check = validateStepModel(model);
  if (!check.ok) {
    const details = check.errors
      .map((err) => `${err.path}: ${err.message}`)
      .join('; ');
    throw new McpToolError(
      -32603,
      'INVALID_STEP_MODEL',
      'error',
      `StepModel validation failed (${context}): ${details}`,
    );
  }
  assertStepModelPiiSafe(model, context);
}

/**
 * Execute `step_through` for a loaded case, optionally running a local
 * `sandbox_mock` feature-flag fork. Always refuses `revealed: true` with
 * JSON-RPC `-32003` (`denied_policy`).
 */
export function executeStepThrough(
  ctx: McpToolContext,
  rawArgs: unknown,
): StepThroughResult {
  if (!isPlainRecord(rawArgs)) {
    throw new McpToolError(
      -32602,
      'INVALID_PARAMS',
      'error',
      'step_through arguments must be a JSON object',
    );
  }

  assertNoRevealedOrUnmasked(rawArgs);
  assertAllowedKeys(rawArgs, STEP_THROUGH_ALLOWED_KEYS, 'step_through');

  const rawCaseId = rawArgs['caseId'];
  if (typeof rawCaseId !== 'string' || rawCaseId.trim().length === 0) {
    throw new McpToolError(
      -32602,
      'INVALID_PARAMS',
      'error',
      'step_through.caseId is required and must be a non-empty string',
    );
  }
  const caseId = rawCaseId.trim();

  const foundCase = ctx.cases.get(caseId);
  if (foundCase === undefined) {
    throw new McpToolError(
      -32004,
      'CASE_NOT_FOUND',
      'error',
      `Case "${caseId}" not found`,
    );
  }

  let sandboxUrl: string | undefined;
  if (rawArgs['sandboxUrl'] !== undefined) {
    if (typeof rawArgs['sandboxUrl'] !== 'string') {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        'step_through.sandboxUrl must be a string',
      );
    }
    sandboxUrl = rawArgs['sandboxUrl'];
    try {
      assertLoopbackSandboxTarget(sandboxUrl);
    } catch (err: unknown) {
      if (err instanceof ReplayRefusalError) {
        throw new McpToolError(
          -32003,
          err.code,
          'denied_policy',
          err.message,
        );
      }
      throw err;
    }
  }

  const rawOverrides = rawArgs['sandboxFlagOverrides'];
  if (rawOverrides !== undefined) {
    if (!isPlainRecord(rawOverrides)) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        'step_through.sandboxFlagOverrides must be a key/value object',
      );
    }

    const sandboxConfig = getSandboxConfigForCase(ctx, foundCase);
    const knownFlagKeys = new Set<string>(
      Object.keys(sandboxConfig.flagArmTelemetry),
    );
    for (const edge of foundCase.codeMap.boundaryEdges) {
      if (
        edge.kind === 'feature_flag' &&
        edge.staticKey !== null &&
        edge.staticKey.length > 0 &&
        !FORBIDDEN_PROTOTYPE_KEYS.has(edge.staticKey)
      ) {
        knownFlagKeys.add(edge.staticKey);
      }
    }

    const flagOverrides = Object.create(null) as Record<
      string,
      boolean | string
    >;
    for (const [flagKey, flagVal] of Object.entries(rawOverrides)) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(flagKey) || !knownFlagKeys.has(flagKey)) {
        throw new McpToolError(
          -32602,
          'INVALID_PARAMS',
          'error',
          `Unknown or forbidden sandbox flag "${flagKey}" for case "${foundCase.id}"`,
        );
      }
      if (typeof flagVal !== 'boolean' && typeof flagVal !== 'string') {
        throw new McpToolError(
          -32602,
          'INVALID_PARAMS',
          'error',
          `sandboxFlagOverrides["${flagKey}"] must be a boolean or string`,
        );
      }
      flagOverrides[flagKey] = flagVal;
    }

    if (Object.keys(flagOverrides).length > 0) {
      try {
        const forked = runSandboxFlagFork({
          codeMap: foundCase.codeMap,
          entryPointId: foundCase.stepModel.entryPointId,
          baseTrace: sandboxConfig.baseTrace,
          flagOverrides,
          revealed: false,
          ...(sandboxUrl !== undefined ? { sandboxUrl } : {}),
          flagArmTelemetry: sandboxConfig.flagArmTelemetry,
        });
        assertValidStepModelOrThrow(forked.stepModel, 'sandbox_mock');
        return {
          caseId: foundCase.id,
          commitSha: foundCase.commitSha,
          mode: forked.mode,
          stepModel: forked.stepModel,
          flagStates: forked.flagStates,
          flippedFromBase: forked.flippedFromBase,
        };
      } catch (err: unknown) {
        if (err instanceof ReplayRefusalError) {
          throw new McpToolError(
            -32003,
            err.code,
            'denied_policy',
            err.message,
          );
        }
        throw err;
      }
    }
  }

  assertValidStepModelOrThrow(foundCase.stepModel, 'masked_case');
  return {
    caseId: foundCase.id,
    commitSha: foundCase.commitSha,
    mode: 'masked_case',
    stepModel: foundCase.stepModel,
  };
}

function buildDeterministicHistorySummary(ledger: HistoryLedger): string {
  const { changedPath, editedLogic, outsidePath } = ledger.tierCounts;
  const total = ledger.entries.length;
  const topHighlight = ledger.entries.find(
    (entry) => entry.tier === 'changed_path' || entry.tier === 'edited_logic',
  );
  const highlightText =
    topHighlight !== undefined
      ? ` Latest relevant commit ${topHighlight.commitSha.slice(0, 7)} (${topHighlight.tier}): ${topHighlight.title}.`
      : '';

  return (
    `History digest for ${ledger.entryPointId} at ${ledger.headCommitSha.slice(0, 7)}: ` +
    `${String(total)} commit(s) inspected (${String(changedPath)} changed_path, ` +
    `${String(editedLogic)} edited_logic, ${String(outsidePath)} outside_path).` +
    highlightText
  );
}

/**
 * Compute a deterministic, zero-LLM-token `HistoryLedger` digest from either a
 * loaded `caseId` or a read-only local git repository (`git archive` + `git log`).
 */
export async function executeHistoryDigest(
  ctx: McpToolContext,
  rawArgs: unknown,
): Promise<HistoryDigestResult> {
  if (!isPlainRecord(rawArgs)) {
    throw new McpToolError(
      -32602,
      'INVALID_PARAMS',
      'error',
      'history_digest arguments must be a JSON object',
    );
  }

  assertNoRevealedOrUnmasked(rawArgs);
  assertAllowedKeys(rawArgs, HISTORY_DIGEST_ALLOWED_KEYS, 'history_digest');

  const rawCaseId = rawArgs['caseId'];
  let caseId: string | undefined;
  if (rawCaseId !== undefined) {
    if (typeof rawCaseId !== 'string' || rawCaseId.trim().length === 0) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        'history_digest.caseId must be a non-empty string',
      );
    }
    caseId = rawCaseId.trim();
  }

  const rawRepoPath = rawArgs['repoPath'];
  let repoPathInput: string | undefined;
  if (rawRepoPath !== undefined) {
    if (typeof rawRepoPath !== 'string' || rawRepoPath.trim().length === 0) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        'history_digest.repoPath must be a non-empty string',
      );
    }
    repoPathInput = rawRepoPath.trim();
  }

  if (caseId !== undefined && repoPathInput !== undefined) {
    throw new McpToolError(
      -32602,
      'INVALID_PARAMS',
      'error',
      'history_digest cannot accept both caseId and repoPath',
    );
  }

  if (caseId === undefined && repoPathInput === undefined) {
    throw new McpToolError(
      -32602,
      'INVALID_PARAMS',
      'error',
      'history_digest requires either caseId or repoPath',
    );
  }

  let ref = 'HEAD';
  if (rawArgs['ref'] !== undefined) {
    if (
      typeof rawArgs['ref'] !== 'string' ||
      rawArgs['ref'].trim().length === 0
    ) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        'history_digest.ref must be a non-empty string',
      );
    }
    const trimmedRef = rawArgs['ref'].trim();
    if (trimmedRef.startsWith('-') || !SAFE_GIT_REF_RE.test(trimmedRef)) {
      throw new McpToolError(
        -32003,
        'INVALID_GIT_REF',
        'denied_policy',
        'Refused: invalid or option-like git ref',
      );
    }
    ref = trimmedRef;
  }

  let explicitAppId: string | undefined;
  if (rawArgs['appId'] !== undefined) {
    if (
      typeof rawArgs['appId'] !== 'string' ||
      rawArgs['appId'].trim().length === 0
    ) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        'history_digest.appId must be a non-empty string',
      );
    }
    explicitAppId = rawArgs['appId'].trim();
  }

  let explicitEntryPointId: string | undefined;
  if (rawArgs['entryPointId'] !== undefined) {
    if (
      typeof rawArgs['entryPointId'] !== 'string' ||
      rawArgs['entryPointId'].trim().length === 0
    ) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        'history_digest.entryPointId must be a non-empty string',
      );
    }
    explicitEntryPointId = rawArgs['entryPointId'].trim();
  }

  let maxCommits = 20;
  if (rawArgs['maxCommits'] !== undefined) {
    if (
      typeof rawArgs['maxCommits'] !== 'number' ||
      !Number.isInteger(rawArgs['maxCommits']) ||
      rawArgs['maxCommits'] < 1 ||
      rawArgs['maxCommits'] > MAX_HISTORY_COMMITS
    ) {
      throw new McpToolError(
        -32602,
        'INVALID_PARAMS',
        'error',
        `history_digest.maxCommits must be an integer between 1 and ${String(MAX_HISTORY_COMMITS)}`,
      );
    }
    maxCommits = rawArgs['maxCommits'];
  }

  let ledger: HistoryLedger;

  if (repoPathInput !== undefined) {
    const repoPath = path.resolve(repoPathInput);
    if (ctx.allowedRepoRoots !== undefined) {
      assertPathWithinAllowedRoots(repoPath, ctx.allowedRepoRoots);
    }

    const appId = explicitAppId ?? (path.basename(repoPath) || 'app');

    const adapters: readonly LanguageAdapter[] = [
      createTypeScriptAdapter(),
      createTauriRustAdapter(),
      createGoAdapter(),
    ];

    let entryPointId: string;
    if (explicitEntryPointId !== undefined) {
      entryPointId = explicitEntryPointId;
    } else {
      const built = await buildCodeMap({
        repoPath,
        ref,
        appId,
        adapters,
      });
      const firstEp = built.map.entryPoints[0];
      if (firstEp === undefined) {
        throw new McpToolError(
          -32004,
          'ENTRY_POINT_NOT_FOUND',
          'error',
          `No entryPoints discovered in "${appId}" at ref "${ref}"`,
        );
      }
      entryPointId = firstEp.id;
    }

    ledger = await buildHistoryLedger({
      repoPath,
      ref,
      appId,
      entryPointId,
      adapters,
      maxCommits,
    });
  } else {
    const foundCase = ctx.cases.get(caseId!);
    if (foundCase === undefined) {
      throw new McpToolError(
        -32004,
        'CASE_NOT_FOUND',
        'error',
        `Case "${caseId!}" not found`,
      );
    }
    ledger = foundCase.historyLedger;
  }

  return {
    entryPointId: ledger.entryPointId,
    headCommitSha: ledger.headCommitSha,
    tierCounts: ledger.tierCounts,
    summaryText: buildDeterministicHistorySummary(ledger),
    entries: ledger.entries,
  };
}
