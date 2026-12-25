import {
  validateStepModel,
  type BoundaryEdge,
  type CodeMap,
  type CodeNode,
  type StepModel,
} from '@rewind/core-model';
import {
  classifyFlagBranchCondition,
  stepThrough,
} from '@rewind/evidence-engine';
import {
  MaskerRefusalError,
  createSessionMasker,
  type RawTelemetryLog,
  type RawTelemetrySpan,
  type RawTraceInput,
} from '@rewind/masker';
import {
  ReplayRefusalError,
  type SandboxFlagState,
  type SandboxForkInput,
  type SandboxForkResult,
} from './types.js';

const LOOPBACK_HOSTNAMES = new Set<string>([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
]);

const FORBIDDEN_FLAG_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Return `true` when `branch` tests the negated boolean polarity of `flagKey`
 * (e.g., `!flagKey`, `!isEnabled('flagKey')`, `flagKey === false`, or `flagKey !== true`).
 */
export function isNegatedFlagBranch(branch: CodeNode, flagKey: string): boolean {
  void flagKey;
  return classifyFlagBranchCondition(branch.condition) === 'negated';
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

interface MutableSpan {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceId: string;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  attributes?: Record<string, unknown>;
  readonly statusCode: 'unset' | 'ok' | 'error';
  readonly statusMessage?: string;
}

interface MutableLog {
  readonly logId: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly timestampUnixNano: string;
  readonly severity: 'debug' | 'info' | 'warn' | 'error';
  readonly body: unknown;
  attributes?: Record<string, unknown>;
}

function cloneSpan(span: RawTelemetrySpan): MutableSpan {
  return {
    spanId: span.spanId,
    ...(span.parentSpanId !== undefined
      ? { parentSpanId: span.parentSpanId }
      : {}),
    traceId: span.traceId,
    name: span.name,
    startTimeUnixNano: span.startTimeUnixNano,
    endTimeUnixNano: span.endTimeUnixNano,
    ...(span.attributes !== undefined
      ? { attributes: { ...span.attributes } }
      : {}),
    statusCode: span.statusCode,
    ...(span.statusMessage !== undefined
      ? { statusMessage: span.statusMessage }
      : {}),
  };
}

function cloneLog(log: RawTelemetryLog): MutableLog {
  return {
    logId: log.logId,
    ...(log.traceId !== undefined ? { traceId: log.traceId } : {}),
    ...(log.spanId !== undefined ? { spanId: log.spanId } : {}),
    timestampUnixNano: log.timestampUnixNano,
    severity: log.severity,
    body: log.body,
    ...(log.attributes !== undefined
      ? { attributes: { ...log.attributes } }
      : {}),
  };
}

function findBaseFlagValue(
  baseTrace: RawTraceInput,
  flagKey: string,
): string {
  for (const span of baseTrace.spans) {
    const attrs = span.attributes;
    if (attrs !== undefined && attrs['flag.key'] === flagKey) {
      const val = attrs['flag.value'];
      if (val !== undefined && val !== null) {
        return String(val);
      }
    }
  }
  for (const log of baseTrace.logs) {
    const attrs = log.attributes;
    if (attrs !== undefined && attrs['flag.key'] === flagKey) {
      const val = attrs['flag.value'];
      if (val !== undefined && val !== null) {
        return String(val);
      }
    }
  }
  return 'unset';
}

/**
 * Collect all `branch` nodes in `codeMap` that govern the given `flagKey`.
 */
export function findGoverningBranches(
  codeMap: CodeMap,
  nodeById: ReadonlyMap<string, CodeNode>,
  flagKey: string,
): readonly CodeNode[] {
  const branches = new Map<string, CodeNode>();

  for (const edge of codeMap.boundaryEdges) {
    if (edge.kind !== 'feature_flag' || edge.staticKey !== flagKey) {
      continue;
    }
    const sourceNode = nodeById.get(edge.sourceNodeId);
    if (sourceNode === undefined) {
      continue;
    }
    if (sourceNode.kind === 'branch') {
      branches.set(sourceNode.id, sourceNode);
      continue;
    }
    if (sourceNode.parentId !== null) {
      const parent = nodeById.get(sourceNode.parentId);
      if (parent !== undefined && parent.kind === 'branch') {
        branches.set(parent.id, parent);
      }
    }
    for (const node of codeMap.nodes) {
      if (
        node.kind === 'branch' &&
        node.childrenIds.includes(edge.sourceNodeId)
      ) {
        branches.set(node.id, node);
      }
    }
  }

  return [...branches.values()];
}

function collectSubtreeEdges(
  rootNodeId: string,
  nodeById: ReadonlyMap<string, CodeNode>,
  edgesBySourceNodeId: ReadonlyMap<string, readonly BoundaryEdge[]>,
): readonly BoundaryEdge[] {
  const collected: BoundaryEdge[] = [];
  const visited = new Set<string>();
  const stack: string[] = [rootNodeId];

  while (stack.length > 0) {
    const currentId = stack.pop();
    if (currentId === undefined || visited.has(currentId)) {
      continue;
    }
    visited.add(currentId);

    const nodeEdges = edgesBySourceNodeId.get(currentId);
    if (nodeEdges !== undefined) {
      collected.push(...nodeEdges);
    }

    const node = nodeById.get(currentId);
    if (node !== undefined) {
      for (const childId of node.childrenIds) {
        stack.push(childId);
      }
    }
  }

  return collected;
}

function logMatchesEdge(log: MutableLog, edge: BoundaryEdge): boolean {
  if (edge.kind === 'log_call') {
    if (edge.staticKey === null || edge.staticKey.length === 0) {
      return false;
    }
    const prefix = log.attributes?.['log.prefix'];
    const prefixMatches =
      typeof prefix === 'string' &&
      (prefix === edge.staticKey || prefix.startsWith(edge.staticKey));
    const bodyMatches =
      typeof log.body === 'string' && log.body.includes(edge.staticKey);
    return prefixMatches || bodyMatches;
  }

  if (edge.kind === 'throw' && log.severity === 'error') {
    if (edge.staticKey === null || edge.staticKey.length === 0) {
      return false;
    }
    const errorType = log.attributes?.['error.type'];
    if (errorType !== undefined && errorType !== edge.staticKey) {
      return false;
    }
    return (
      errorType === edge.staticKey ||
      (typeof log.body === 'string' && log.body.includes(edge.staticKey))
    );
  }

  return false;
}

function spanMatchesEdge(
  span: MutableSpan,
  edge: BoundaryEdge,
  rootSpanId: string | undefined,
): boolean {
  if (span.spanId === rootSpanId) {
    return false;
  }

  if (edge.kind === 'db_query') {
    const expected = edge.staticKey !== null ? edge.staticKey : edge.target;
    if (expected.length === 0) {
      return false;
    }
    const op = span.attributes?.['db.operation'];
    const sys = span.attributes?.['db.system'];
    return op === expected || sys === expected || span.name === expected;
  }

  if (edge.kind === 'http_egress') {
    const expected = edge.staticKey !== null ? edge.staticKey : edge.target;
    if (expected.length === 0) {
      return false;
    }
    const provider = span.attributes?.['egress.provider'];
    const route = span.attributes?.['http.route'];
    const url = span.attributes?.['http.url'];
    return (
      provider === expected ||
      route === expected ||
      url === expected ||
      span.name === expected
    );
  }

  if (edge.kind === 'ipc_invoke') {
    if (edge.staticKey === null || edge.staticKey.length === 0) {
      return false;
    }
    const cmd = span.attributes?.['command'];
    return (
      cmd === edge.staticKey ||
      span.name === edge.staticKey ||
      span.name.endsWith(`.${edge.staticKey}`)
    );
  }

  if (edge.kind === 'throw' && span.statusCode === 'error') {
    if (edge.staticKey === null || edge.staticKey.length === 0) {
      return false;
    }
    const errorType = span.attributes?.['error.type'];
    if (errorType !== undefined && errorType !== edge.staticKey) {
      return false;
    }
    return (
      errorType === edge.staticKey ||
      (span.statusMessage !== undefined &&
        span.statusMessage.includes(edge.staticKey))
    );
  }

  return false;
}

function validateModelOrThrow(model: StepModel, context: string): void {
  const validation = validateStepModel(model);
  if (!validation.ok) {
    const details = validation.errors
      .map((err) => `${err.path}: ${err.message}`)
      .join('; ');
    throw new Error(`Invalid StepModel (${context}): ${details}`);
  }
}

/**
 * Enforce sandbox loopback isolation: when a `sandboxUrl` is supplied, its
 * scheme must be `http:`/`https:`, it must not embed credentials, and its
 * hostname must resolve to `127.0.0.1`, `localhost`, or `::1`.
 */
export function assertLoopbackSandboxTarget(url?: string): void {
  if (url === undefined) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ReplayRefusalError(
      'NON_LOOPBACK_SANDBOX_REFUSED',
      'Invalid sandbox URL refused (http/https loopback required)',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ReplayRefusalError(
      'NON_LOOPBACK_SANDBOX_REFUSED',
      `Unsupported sandbox URL protocol "${parsed.protocol}" refused (http/https loopback required)`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new ReplayRefusalError(
      'NON_LOOPBACK_SANDBOX_REFUSED',
      'Sandbox URL with embedded credentials refused (loopback required)',
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new ReplayRefusalError(
      'NON_LOOPBACK_SANDBOX_REFUSED',
      `Non-loopback sandbox target "${parsed.hostname}" refused`,
    );
  }
}

/**
 * Fork a trace against local sandbox feature-flag overrides without mutating
 * production state, scrubbing both base and forked traces through a fresh
 * `createSessionMasker()` and computing flipped branch/step evidence.
 */
export function runSandboxFlagFork(
  input: SandboxForkInput,
): SandboxForkResult {
  if (
    (input.revealed !== undefined && input.revealed !== false) ||
    input.baseTrace.payloadMeta.revealed !== false
  ) {
    throw new ReplayRefusalError(
      'REVEALED_REPLAY_REFUSED',
      'Revealed sandbox replay payloads are refused (Zero-PII invariant)',
    );
  }

  const masker = createSessionMasker();
  try {
    masker.assertSafePayloadMeta(input.baseTrace.payloadMeta);
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Unsafe baseTrace payloadMeta refused';
    const isRevealed =
      err instanceof MaskerRefusalError &&
      err.code === 'REVEALED_PAYLOAD_REFUSED';
    throw new ReplayRefusalError(
      isRevealed ? 'REVEALED_REPLAY_REFUSED' : 'MUTATION_REJECTED',
      message,
    );
  }

  assertLoopbackSandboxTarget(input.sandboxUrl);

  for (const key of Object.keys(input.flagOverrides)) {
    if (FORBIDDEN_FLAG_KEYS.has(key)) {
      throw new ReplayRefusalError(
        'MUTATION_REJECTED',
        `Forbidden sandbox flag key "${key}" rejected`,
      );
    }
  }

  const flagKeySet = new Set<string>();
  for (const edge of input.codeMap.boundaryEdges) {
    if (
      edge.kind === 'feature_flag' &&
      edge.staticKey !== null &&
      edge.staticKey.length > 0 &&
      !FORBIDDEN_FLAG_KEYS.has(edge.staticKey)
    ) {
      flagKeySet.add(edge.staticKey);
    }
  }
  const flagKeys = [...flagKeySet].sort(compareUtf16);

  const flagStates: SandboxFlagState[] = flagKeys.map((flagKey) => {
    const defaultValue = findBaseFlagValue(input.baseTrace, flagKey);
    const hasOverride = Object.hasOwn(input.flagOverrides, flagKey);
    const override = hasOverride ? input.flagOverrides[flagKey] : undefined;
    if (override !== undefined) {
      const value = String(override);
      return {
        flagKey,
        value,
        defaultValue,
        overridden: value !== defaultValue,
      };
    }
    return {
      flagKey,
      value: defaultValue,
      defaultValue,
      overridden: false,
    };
  });

  const nodeById = new Map<string, CodeNode>();
  for (const node of input.codeMap.nodes) {
    if (!nodeById.has(node.id)) {
      nodeById.set(node.id, node);
    }
  }

  const edgesBySourceNodeId = new Map<string, BoundaryEdge[]>();
  for (const edge of input.codeMap.boundaryEdges) {
    const list = edgesBySourceNodeId.get(edge.sourceNodeId);
    if (list !== undefined) {
      list.push(edge);
    } else {
      edgesBySourceNodeId.set(edge.sourceNodeId, [edge]);
    }
  }

  let clonedSpans = input.baseTrace.spans.map(cloneSpan);
  let clonedLogs = input.baseTrace.logs.map(cloneLog);
  const rootSpanId =
    clonedSpans.find((s) => s.parentSpanId === undefined)?.spanId ??
    clonedSpans[0]?.spanId;

  const sortedOverrides = Object.entries(input.flagOverrides).sort(([a], [b]) =>
    compareUtf16(a, b),
  );

  for (const [flagKey, overrideRaw] of sortedOverrides) {
    const overrideStr = String(overrideRaw);
    let updatedExistingSpan = false;

    for (const span of clonedSpans) {
      if (span.attributes !== undefined && span.attributes['flag.key'] === flagKey) {
        span.attributes['flag.value'] = overrideStr;
        updatedExistingSpan = true;
      }
    }

    for (const log of clonedLogs) {
      if (log.attributes !== undefined && log.attributes['flag.key'] === flagKey) {
        log.attributes['flag.value'] = overrideStr;
      }
    }

    if (!updatedExistingSpan) {
      clonedSpans.push({
        spanId: `span-sandbox-flag-${flagKey}`,
        ...(rootSpanId !== undefined ? { parentSpanId: rootSpanId } : {}),
        traceId: input.baseTrace.traceId,
        name: `flag.${flagKey}`,
        startTimeUnixNano: '1700000100001000000',
        endTimeUnixNano: '1700000100002000000',
        statusCode: 'ok',
        attributes: {
          'flag.key': flagKey,
          'flag.value': overrideStr,
        },
      });
    }

    if (overrideStr === 'true' || overrideStr === 'false') {
      const branches = findGoverningBranches(input.codeMap, nodeById, flagKey);
      const untakenArmEdges: BoundaryEdge[] = [];

      for (const branch of branches) {
        const polarity = classifyFlagBranchCondition(branch.condition);
        if (polarity === 'unknown') {
          continue;
        }
        const negated = polarity === 'negated';
        const takenArmLabel = negated
          ? overrideStr === 'true'
            ? 'else'
            : 'then'
          : overrideStr === 'true'
            ? 'then'
            : 'else';

        for (const childId of branch.childrenIds) {
          const child = nodeById.get(childId);
          if (
            child !== undefined &&
            child.kind === 'branch_arm' &&
            child.armLabel !== undefined &&
            child.armLabel !== takenArmLabel
          ) {
            untakenArmEdges.push(
              ...collectSubtreeEdges(child.id, nodeById, edgesBySourceNodeId),
            );
          }
        }
      }

      if (untakenArmEdges.length > 0) {
        clonedLogs = clonedLogs.filter(
          (log) => !untakenArmEdges.some((edge) => logMatchesEdge(log, edge)),
        );
        clonedSpans = clonedSpans.filter(
          (span) =>
            !untakenArmEdges.some((edge) =>
              spanMatchesEdge(span, edge, rootSpanId),
            ),
        );
      }
    }

    const perFlagTelemetry =
      input.flagArmTelemetry !== undefined &&
      Object.hasOwn(input.flagArmTelemetry, flagKey)
        ? input.flagArmTelemetry[flagKey]
        : undefined;
    const armTelemetry =
      perFlagTelemetry !== undefined && Object.hasOwn(perFlagTelemetry, overrideStr)
        ? perFlagTelemetry[overrideStr]
        : undefined;
    if (armTelemetry !== undefined) {
      if (armTelemetry.logPrefix !== undefined) {
        const alreadyPresent = clonedLogs.some(
          (log) => log.attributes?.['log.prefix'] === armTelemetry.logPrefix,
        );
        if (!alreadyPresent) {
          clonedLogs.push({
            logId: `log-sandbox-${flagKey}-${overrideStr}`,
            traceId: input.baseTrace.traceId,
            ...(rootSpanId !== undefined ? { spanId: rootSpanId } : {}),
            timestampUnixNano: '1700000100039000000',
            severity: 'info',
            body: armTelemetry.logPrefix,
            attributes: {
              'log.prefix': armTelemetry.logPrefix,
              'flag.key': flagKey,
              'flag.value': overrideStr,
            },
          });
        }
      }

      if (armTelemetry.dbOperation !== undefined) {
        const alreadyPresent = clonedSpans.some(
          (span) => span.attributes?.['db.operation'] === armTelemetry.dbOperation,
        );
        if (!alreadyPresent) {
          clonedSpans.push({
            spanId: `span-sandbox-db-${flagKey}-${overrideStr}`,
            ...(rootSpanId !== undefined ? { parentSpanId: rootSpanId } : {}),
            traceId: input.baseTrace.traceId,
            name: 'sandbox.db',
            startTimeUnixNano: '1700000100007000000',
            endTimeUnixNano: '1700000100015000000',
            statusCode: 'ok',
            attributes: {
              'db.operation': armTelemetry.dbOperation,
            },
          });
        }
      }

      if (armTelemetry.egressProvider !== undefined) {
        const alreadyPresent = clonedSpans.some(
          (span) =>
            span.attributes?.['egress.provider'] === armTelemetry.egressProvider,
        );
        if (!alreadyPresent) {
          clonedSpans.push({
            spanId: `span-sandbox-egress-${flagKey}-${overrideStr}`,
            ...(rootSpanId !== undefined ? { parentSpanId: rootSpanId } : {}),
            traceId: input.baseTrace.traceId,
            name: 'sandbox.egress',
            startTimeUnixNano: '1700000100016000000',
            endTimeUnixNano: '1700000100025000000',
            statusCode: 'ok',
            attributes: {
              'egress.provider': armTelemetry.egressProvider,
            },
          });
        }
      }
    }
  }

  const maskedBaseTrace = masker.maskTrace({
    traceId: input.baseTrace.traceId,
    ...(input.baseTrace.commitSha !== undefined
      ? { commitSha: input.baseTrace.commitSha }
      : {}),
    spans: input.baseTrace.spans,
    logs: input.baseTrace.logs,
    payloadMeta: {
      revealed: false,
      readOnly: true,
      source: 'sandbox_mock',
    },
  });

  const baseStepModel = stepThrough({
    trace: maskedBaseTrace,
    logs: maskedBaseTrace.logs,
    map: input.codeMap,
    manifest: input.codeMap.manifest,
    entryPointId: input.entryPointId,
  });
  validateModelOrThrow(baseStepModel, 'sandbox base');

  const forkedRawTrace: RawTraceInput = {
    traceId: input.baseTrace.traceId,
    ...(input.baseTrace.commitSha !== undefined
      ? { commitSha: input.baseTrace.commitSha }
      : {}),
    spans: clonedSpans,
    logs: clonedLogs,
    payloadMeta: {
      revealed: false,
      readOnly: false,
      source: 'sandbox_mock',
    },
  };

  const forkedTrace = masker.maskTrace(forkedRawTrace);
  const rawForkedStepModel = stepThrough({
    trace: forkedTrace,
    logs: forkedTrace.logs,
    map: input.codeMap,
    manifest: input.codeMap.manifest,
    entryPointId: input.entryPointId,
  });

  const forkedStepModel: StepModel = {
    ...rawForkedStepModel,
    steps: rawForkedStepModel.steps.map((step) => {
      if (step.certainty !== 'Evidenced') {
        return step;
      }
      const usesSimulatedTelemetry = step.evidence.some(
        (ev) =>
          ev.sourceRef.startsWith('span-sandbox-') ||
          ev.sourceRef.startsWith('log-sandbox-'),
      );
      if (!usesSimulatedTelemetry && sortedOverrides.length === 0) {
        return step;
      }
      const tag = usesSimulatedTelemetry
        ? '[sandbox_mock simulated telemetry]'
        : '[sandbox_mock]';
      return {
        ...step,
        certaintyReason: step.certaintyReason.includes('[sandbox_mock')
          ? step.certaintyReason
          : `${step.certaintyReason} ${tag}`,
      };
    }),
  };
  validateModelOrThrow(forkedStepModel, 'sandbox fork');

  const baseEvidencedNodeIds = new Set<string>(
    baseStepModel.steps
      .filter((step) => step.certainty === 'Evidenced')
      .map((step) => step.nodeId),
  );
  const newlyEvidencedStepIds = forkedStepModel.steps
    .filter(
      (step) =>
        step.certainty === 'Evidenced' && !baseEvidencedNodeIds.has(step.nodeId),
    )
    .map((step) => step.stepId);

  const baseUntakenNodeIds = new Set<string>();
  for (const step of baseStepModel.steps) {
    for (const arm of step.untakenArms) {
      baseUntakenNodeIds.add(arm.nodeId);
    }
  }

  const newlyUntakenArms: string[] = [];
  const seenUntaken = new Set<string>();
  for (const step of forkedStepModel.steps) {
    for (const arm of step.untakenArms) {
      if (
        !baseUntakenNodeIds.has(arm.nodeId) &&
        !seenUntaken.has(arm.nodeId)
      ) {
        seenUntaken.add(arm.nodeId);
        newlyUntakenArms.push(arm.nodeId);
      }
    }
  }

  return {
    mode: 'sandbox_mock',
    trace: forkedTrace,
    stepModel: forkedStepModel,
    flagStates,
    flippedFromBase: {
      newlyEvidencedStepIds,
      newlyUntakenArms,
    },
  };
}
