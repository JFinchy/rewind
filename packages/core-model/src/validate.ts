import {
  BRANCH_ARM_LABELS,
  CODE_NODE_KINDS,
  type CodeMap,
} from './code-map.js';
import {
  RUNTIME_RECORDING_FORMAT,
  WATCH_STATUSES,
  WATCH_VALUE_TYPES,
  type RuntimeRecording,
} from './runtime.js';
import {
  HISTORY_TIERS,
  type HistoryLedger,
} from './history-ledger.js';
import {
  FACT_DISCLOSURES,
  isNeverAllowedFactKey,
  type DomainPackManifest,
  type SubjectRef,
} from './investigate.js';
import {
  MASK_STATES,
  REPLAY_SOURCES,
  type ReplayPayloadMeta,
} from './masking.js';
import {
  BOUNDARY_EDGE_KINDS,
  ENTRY_POINT_KINDS,
  SCHEMA_VERSION,
  type BoundaryEdge,
  type EntryPoint,
} from './primitives.js';
import {
  CERTAINTY_VALUES,
  DATA_MUTATION_STATUSES,
  EVIDENCE_SOURCES,
  type StepModel,
} from './step-model.js';
import {
  ARCHITECTURE_NODE_KINDS,
  SAFETY_PROPERTY_STATUSES,
  VISUAL_STAGE_MODES,
  type VisualStage,
} from './visual-stage.js';

/** Structured validation failure entry pinpointing path and reason. */
export interface ValidationError {
  readonly path: string;
  readonly message: string;
}

/** Discriminated validation outcome returned by all core model validators. */
export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** Keys strictly forbidden anywhere inside a deterministic `CodeMap`. */
export const FORBIDDEN_MAP_TIMESTAMP_KEYS = [
  'timestamp',
  'createdAt',
  'updatedAt',
  'builtAt',
  'generatedAt',
  'built_at',
  'created_at',
  'generated_at',
] as const;

const FORBIDDEN_TIMESTAMP_KEY_SET: ReadonlySet<string> = new Set(
  FORBIDDEN_MAP_TIMESTAMP_KEYS,
);

const SOURCE_LOCATION_KEYS: ReadonlySet<string> = new Set([
  'file',
  'line',
  'endLine',
  'column',
  'endColumn',
]);

const MASKED_FIELD_KEYS: ReadonlySet<string> = new Set([
  'key',
  'state',
  'display',
  'fingerprint',
]);

const ENTRY_POINT_KEYS: ReadonlySet<string> = new Set([
  'id',
  'kind',
  'symbol',
  'label',
  'file',
  'line',
  'endLine',
  'commitSha',
  'astHash',
  'language',
  'metadata',
]);

const BOUNDARY_EDGE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'kind',
  'sourceNodeId',
  'target',
  'staticKey',
  'resolved',
  'unresolvedReason',
  'location',
  'metadata',
]);

const CODE_NODE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'kind',
  'symbol',
  'location',
  'astHash',
  'parentId',
  'childrenIds',
  'condition',
  'armLabel',
  'foldable',
  'resolved',
  'unresolvedReason',
]);

const CODE_MAP_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'appId',
  'commitSha',
  'compilerVersion',
  'contentHash',
  'languages',
  'sourceFileCount',
]);

const CODE_MAP_KEYS: ReadonlySet<string> = new Set([
  'manifest',
  'entryPoints',
  'nodes',
  'boundaryEdges',
]);

const EVIDENCE_ITEM_KEYS: ReadonlySet<string> = new Set([
  'id',
  'source',
  'sourceRef',
  'summary',
  'matchedFields',
]);

const UNTAKEN_ARM_KEYS: ReadonlySet<string> = new Set([
  'nodeId',
  'label',
  'location',
  'flipCondition',
  'flagKey',
  'reason',
]);

const EXECUTION_STEP_KEYS: ReadonlySet<string> = new Set([
  'stepId',
  'stepNumber',
  'nodeId',
  'kind',
  'symbol',
  'location',
  'depth',
  'certainty',
  'certaintyReason',
  'evidence',
  'untakenArms',
  'boundaryEdges',
  'foldedPseudocode',
  'durationMs',
]);

const DATA_TIMELINE_HOP_KEYS: ReadonlySet<string> = new Set([
  'hopIndex',
  'stepId',
  'label',
  'fingerprint',
  'status',
  'maskedValue',
]);

const DATA_TIMELINE_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'key',
  'hops',
  'mutatedBetweenHops',
]);

const CERTAINTY_SUMMARY_KEYS: ReadonlySet<string> = new Set([
  'evidenced',
  'inferred',
  'cantTell',
]);

const STEP_MODEL_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'traceId',
  'commitSha',
  'entryPointId',
  'certaintySummary',
  'steps',
  'dataTimeline',
  'warnings',
]);

const HISTORY_COMMIT_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'commitSha',
  'parentSha',
  'isMergeCommit',
  'tier',
  'title',
  'authorDateIso',
  'prNumber',
  'prWhy',
  'touchedNodeIds',
  'touchedFiles',
  'addedBranches',
  'removedBranches',
  'addedBoundaryEdges',
  'removedBoundaryEdges',
]);

const HISTORY_TIER_COUNTS_KEYS: ReadonlySet<string> = new Set([
  'changedPath',
  'editedLogic',
  'outsidePath',
]);

const HISTORY_LEDGER_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'appId',
  'entryPointId',
  'headCommitSha',
  'baseCommitSha',
  'entries',
  'tierCounts',
]);

const ARCHITECTURE_NODE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'kind',
  'label',
  'sublabel',
]);

const ARCHITECTURE_EDGE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'fromNodeId',
  'toNodeId',
  'label',
  'kind',
]);

const ARCHITECTURE_GRAPH_KEYS: ReadonlySet<string> = new Set([
  'nodes',
  'edges',
]);

const WEB_VITALS_SNAPSHOT_KEYS: ReadonlySet<string> = new Set([
  'lcpMs',
  'inpMs',
  'cls',
  'ttfbMs',
]);

const VIEWPORT_KEYS: ReadonlySet<string> = new Set(['width', 'height']);

const UI_VERIFICATION_FRAME_KEYS: ReadonlySet<string> = new Set([
  'frameId',
  'timestampOffsetMs',
  'label',
  'screenshotRef',
  'viewport',
  'webVitals',
]);

const STATE_MACHINE_TRANSITION_KEYS: ReadonlySet<string> = new Set([
  'id',
  'fromState',
  'toState',
  'event',
  'guard',
]);

const STATE_MACHINE_MODEL_KEYS: ReadonlySet<string> = new Set([
  'initialState',
  'states',
  'transitions',
]);

const SAFETY_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  'id',
  'statement',
  'status',
  'relatedStepNumbers',
  'evidenceRefs',
]);

const VISUAL_STAGE_STEP_KEYS: ReadonlySet<string> = new Set([
  'stepNumber',
  'executionStepId',
  'caption',
  'activeArchitectureNodeIds',
  'activeArchitectureEdgeIds',
  'uiFrameId',
  'activeState',
  'transitionId',
]);

const VISUAL_STAGE_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'commitSha',
  'entryPointId',
  'availableModes',
  'steps',
  'architecture',
  'uiFrames',
  'stateMachine',
  'safetyProperties',
]);

const REPLAY_PAYLOAD_META_KEYS: ReadonlySet<string> = new Set([
  'revealed',
  'readOnly',
  'source',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkNoUnknownKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  path: string,
  errors: ValidationError[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      pushError(errors, `${path}.${key}`, `Unknown property "${key}"`);
    }
  }
}

function pushError(
  errors: ValidationError[],
  path: string,
  message: string,
): void {
  errors.push({ path, message });
}

function checkNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): string | undefined {
  const val = obj[key];
  if (typeof val !== 'string' || val.length === 0) {
    pushError(errors, `${path}.${key}`, 'Must be a non-empty string');
    return undefined;
  }
  return val;
}

function checkString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): string | undefined {
  const val = obj[key];
  if (typeof val !== 'string') {
    pushError(errors, `${path}.${key}`, 'Must be a string');
    return undefined;
  }
  return val;
}

function checkOptionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): void {
  const val = obj[key];
  if (val !== undefined && typeof val !== 'string') {
    pushError(errors, `${path}.${key}`, 'Must be a string when provided');
  }
}

function checkBoolean(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): boolean | undefined {
  const val = obj[key];
  if (typeof val !== 'boolean') {
    pushError(errors, `${path}.${key}`, 'Must be a boolean');
    return undefined;
  }
  return val;
}

function checkOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): void {
  const val = obj[key];
  if (val !== undefined && typeof val !== 'boolean') {
    pushError(errors, `${path}.${key}`, 'Must be a boolean when provided');
  }
}

function checkInteger(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
  min: number,
): number | undefined {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min) {
    pushError(
      errors,
      `${path}.${key}`,
      `Must be an integer >= ${String(min)}`,
    );
    return undefined;
  }
  return val;
}

function checkOptionalInteger(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
  min: number,
): number | undefined {
  const val = obj[key];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min) {
    pushError(
      errors,
      `${path}.${key}`,
      `Must be an integer >= ${String(min)} when provided`,
    );
    return undefined;
  }
  return val;
}

function checkNonNegativeNumber(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): number | undefined {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    pushError(errors, `${path}.${key}`, 'Must be a finite number >= 0');
    return undefined;
  }
  return val;
}

function checkOptionalNonNegativeNumber(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): void {
  const val = obj[key];
  if (
    val !== undefined &&
    (typeof val !== 'number' || !Number.isFinite(val) || val < 0)
  ) {
    pushError(
      errors,
      `${path}.${key}`,
      'Must be a finite number >= 0 when provided',
    );
  }
}

function checkEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  path: string,
  errors: ValidationError[],
): T | undefined {
  const val = obj[key];
  if (typeof val !== 'string' || !allowed.includes(val as T)) {
    pushError(
      errors,
      `${path}.${key}`,
      `Must be one of: ${allowed.join(', ')}`,
    );
    return undefined;
  }
  return val as T;
}

function checkStringArray(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
  requireNonEmptyItems = false,
): readonly string[] | undefined {
  const val = obj[key];
  if (!Array.isArray(val)) {
    pushError(errors, `${path}.${key}`, 'Must be an array');
    return undefined;
  }
  for (let i = 0; i < val.length; i += 1) {
    const item: unknown = val[i];
    if (
      typeof item !== 'string' ||
      (requireNonEmptyItems && item.length === 0)
    ) {
      pushError(
        errors,
        `${path}.${key}[${i}]`,
        requireNonEmptyItems ? 'Must be a non-empty string' : 'Must be a string',
      );
    }
  }
  return val as readonly string[];
}

function checkOptionalStringRecord(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): void {
  const val = obj[key];
  if (val === undefined) {
    return;
  }
  if (!isPlainRecord(val)) {
    pushError(errors, `${path}.${key}`, 'Must be a string dictionary');
    return;
  }
  for (const [entryKey, entryValue] of Object.entries(val)) {
    if (typeof entryValue !== 'string') {
      pushError(
        errors,
        `${path}.${key}.${entryKey}`,
        'Metadata values must be strings',
      );
    }
  }
}

function checkSchemaVersion(
  obj: Record<string, unknown>,
  path: string,
  errors: ValidationError[],
): void {
  const val = obj['schemaVersion'];
  if (val !== SCHEMA_VERSION) {
    pushError(
      errors,
      `${path}.schemaVersion`,
      `Must equal "${SCHEMA_VERSION}"`,
    );
  }
}

function validateSourceLocationInternal(
  value: unknown,
  path: string,
  errors: ValidationError[],
): void {
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'Must be an object');
    return;
  }
  checkNoUnknownKeys(value, SOURCE_LOCATION_KEYS, path, errors);
  checkNonEmptyString(value, 'file', path, errors);
  const line = checkInteger(value, 'line', path, errors, 1);
  const endLine = checkOptionalInteger(value, 'endLine', path, errors, 1);
  if (line !== undefined && endLine !== undefined && endLine < line) {
    pushError(errors, `${path}.endLine`, 'Must be >= line');
  }
  checkOptionalInteger(value, 'column', path, errors, 1);
  checkOptionalInteger(value, 'endColumn', path, errors, 1);
}

function validateMaskedFieldInternal(
  value: unknown,
  path: string,
  errors: ValidationError[],
): void {
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'MaskedField must be an object');
    return;
  }
  checkNoUnknownKeys(value, MASKED_FIELD_KEYS, path, errors);
  checkNonEmptyString(value, 'key', path, errors);
  checkEnum(value, 'state', MASK_STATES, path, errors);
  checkString(value, 'display', path, errors);
  checkOptionalString(value, 'fingerprint', path, errors);
}

function validateEntryPointInternal(
  value: unknown,
  path: string,
  errors: ValidationError[],
): void {
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'EntryPoint must be an object');
    return;
  }
  checkNoUnknownKeys(value, ENTRY_POINT_KEYS, path, errors);
  checkNonEmptyString(value, 'id', path, errors);
  checkEnum(value, 'kind', ENTRY_POINT_KINDS, path, errors);
  checkNonEmptyString(value, 'symbol', path, errors);
  checkNonEmptyString(value, 'label', path, errors);
  checkNonEmptyString(value, 'file', path, errors);
  checkInteger(value, 'line', path, errors, 1);
  checkOptionalInteger(value, 'endLine', path, errors, 1);
  checkNonEmptyString(value, 'commitSha', path, errors);
  checkNonEmptyString(value, 'astHash', path, errors);
  checkNonEmptyString(value, 'language', path, errors);
  checkOptionalStringRecord(value, 'metadata', path, errors);
}

function validateBoundaryEdgeInternal(
  value: unknown,
  path: string,
  errors: ValidationError[],
): void {
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'BoundaryEdge must be an object');
    return;
  }
  checkNoUnknownKeys(value, BOUNDARY_EDGE_KEYS, path, errors);
  checkNonEmptyString(value, 'id', path, errors);
  checkEnum(value, 'kind', BOUNDARY_EDGE_KINDS, path, errors);
  checkNonEmptyString(value, 'sourceNodeId', path, errors);
  checkString(value, 'target', path, errors);
  const staticKey = value['staticKey'];
  if (staticKey !== null && typeof staticKey !== 'string') {
    pushError(errors, `${path}.staticKey`, 'Must be a string or null');
  }
  checkBoolean(value, 'resolved', path, errors);
  checkOptionalString(value, 'unresolvedReason', path, errors);
  validateSourceLocationInternal(
    value['location'],
    `${path}.location`,
    errors,
  );
  checkOptionalStringRecord(value, 'metadata', path, errors);
}

function validateCodeNodeInternal(
  value: unknown,
  path: string,
  errors: ValidationError[],
): void {
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'CodeNode must be an object');
    return;
  }
  checkNoUnknownKeys(value, CODE_NODE_KEYS, path, errors);
  checkNonEmptyString(value, 'id', path, errors);
  checkEnum(value, 'kind', CODE_NODE_KINDS, path, errors);
  checkNonEmptyString(value, 'symbol', path, errors);
  validateSourceLocationInternal(
    value['location'],
    `${path}.location`,
    errors,
  );
  checkNonEmptyString(value, 'astHash', path, errors);
  const parentId = value['parentId'];
  if (
    parentId !== null &&
    (typeof parentId !== 'string' || parentId.length === 0)
  ) {
    pushError(errors, `${path}.parentId`, 'Must be a non-empty string or null');
  }
  checkStringArray(value, 'childrenIds', path, errors, true);
  checkOptionalString(value, 'condition', path, errors);
  if (value['armLabel'] !== undefined) {
    checkEnum(value, 'armLabel', BRANCH_ARM_LABELS, path, errors);
  }
  checkOptionalBoolean(value, 'foldable', path, errors);
  checkBoolean(value, 'resolved', path, errors);
  checkOptionalString(value, 'unresolvedReason', path, errors);
}

function makeResult<T>(
  value: unknown,
  errors: readonly ValidationError[],
): ValidationResult<T> {
  if (errors.length === 0) {
    return { ok: true, value: value as T };
  }
  return { ok: false, errors };
}

/**
 * Recursively scan a candidate `CodeMap` structure for forbidden timestamp keys
 * that would violate deterministic byte-identity across builds.
 */
export function assertNoTimestampsInCodeMap(
  value: unknown,
): readonly ValidationError[] {
  const errors: ValidationError[] = [];
  const ancestors = new Set<object>();

  const visit = (current: unknown, path: string): void => {
    if (typeof current !== 'object' || current === null) {
      return;
    }
    if (ancestors.has(current)) {
      pushError(errors, path, 'Circular reference detected inside CodeMap');
      return;
    }
    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        for (let i = 0; i < current.length; i += 1) {
          visit(current[i], `${path}[${i}]`);
        }
        return;
      }
      if (!isPlainRecord(current)) {
        return;
      }
      for (const [key, propValue] of Object.entries(current)) {
        const propPath = `${path}.${key}`;
        if (FORBIDDEN_TIMESTAMP_KEY_SET.has(key)) {
          pushError(
            errors,
            propPath,
            `Forbidden timestamp key "${key}" inside CodeMap`,
          );
        }
        visit(propValue, propPath);
      }
    } finally {
      ancestors.delete(current);
    }
  };

  visit(value, '$');
  return errors;
}

/**
 * Enforce Step-Through zero-PII and read-only replay invariants on a payload header:
 * - Refuses any payload with `revealed === true` (Invariant 3).
 * - Refuses `readOnly === false` unless `source === 'sandbox_mock'` (Invariant 5).
 */
export function assertStepThroughPayloadSafe(
  meta: ReplayPayloadMeta,
): ValidationResult<ReplayPayloadMeta> {
  const errors: ValidationError[] = [];
  const path = '$';
  if (!isPlainRecord(meta)) {
    pushError(errors, path, 'ReplayPayloadMeta must be an object');
    return makeResult<ReplayPayloadMeta>(meta, errors);
  }
  checkNoUnknownKeys(meta, REPLAY_PAYLOAD_META_KEYS, path, errors);
  const revealed = checkBoolean(meta, 'revealed', path, errors);
  const readOnly = checkBoolean(meta, 'readOnly', path, errors);
  const source = checkEnum(meta, 'source', REPLAY_SOURCES, path, errors);

  if (revealed === true) {
    pushError(
      errors,
      `${path}.revealed`,
      'Revealed payloads are refused in Step-Through (zero-PII invariant)',
    );
  }
  if (
    readOnly === false &&
    source !== undefined &&
    source !== 'sandbox_mock'
  ) {
    pushError(
      errors,
      `${path}.readOnly`,
      'Non-read-only replay is refused outside sandbox_mock',
    );
  }

  return makeResult<ReplayPayloadMeta>(meta, errors);
}

/** Validate an unknown value against the `EntryPoint` contract. */
export function validateEntryPoint(value: unknown): ValidationResult<EntryPoint> {
  const errors: ValidationError[] = [];
  validateEntryPointInternal(value, '$', errors);
  return makeResult<EntryPoint>(value, errors);
}

/** Validate an unknown value against the `BoundaryEdge` contract. */
export function validateBoundaryEdge(
  value: unknown,
): ValidationResult<BoundaryEdge> {
  const errors: ValidationError[] = [];
  validateBoundaryEdgeInternal(value, '$', errors);
  return makeResult<BoundaryEdge>(value, errors);
}

/** Validate an unknown value against `CodeMap`, including timestamp prohibition. */
export function validateCodeMap(value: unknown): ValidationResult<CodeMap> {
  const errors: ValidationError[] = [];
  const path = '$';
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'CodeMap must be an object');
    return makeResult<CodeMap>(value, errors);
  }
  checkNoUnknownKeys(value, CODE_MAP_KEYS, path, errors);

  const manifest = value['manifest'];
  if (!isPlainRecord(manifest)) {
    pushError(errors, `${path}.manifest`, 'Must be an object');
  } else {
    const mPath = `${path}.manifest`;
    checkNoUnknownKeys(manifest, CODE_MAP_MANIFEST_KEYS, mPath, errors);
    checkSchemaVersion(manifest, mPath, errors);
    checkNonEmptyString(manifest, 'appId', mPath, errors);
    checkNonEmptyString(manifest, 'commitSha', mPath, errors);
    checkNonEmptyString(manifest, 'compilerVersion', mPath, errors);
    checkNonEmptyString(manifest, 'contentHash', mPath, errors);
    checkStringArray(manifest, 'languages', mPath, errors, true);
    checkInteger(manifest, 'sourceFileCount', mPath, errors, 0);
  }

  const entryPoints = value['entryPoints'];
  if (!Array.isArray(entryPoints)) {
    pushError(errors, `${path}.entryPoints`, 'Must be an array');
  } else {
    for (let i = 0; i < entryPoints.length; i += 1) {
      validateEntryPointInternal(
        entryPoints[i],
        `${path}.entryPoints[${i}]`,
        errors,
      );
    }
  }

  const nodes = value['nodes'];
  if (!Array.isArray(nodes)) {
    pushError(errors, `${path}.nodes`, 'Must be an array');
  } else {
    for (let i = 0; i < nodes.length; i += 1) {
      validateCodeNodeInternal(nodes[i], `${path}.nodes[${i}]`, errors);
    }
  }

  const boundaryEdges = value['boundaryEdges'];
  if (!Array.isArray(boundaryEdges)) {
    pushError(errors, `${path}.boundaryEdges`, 'Must be an array');
  } else {
    for (let i = 0; i < boundaryEdges.length; i += 1) {
      validateBoundaryEdgeInternal(
        boundaryEdges[i],
        `${path}.boundaryEdges[${i}]`,
        errors,
      );
    }
  }

  errors.push(...assertNoTimestampsInCodeMap(value));
  return makeResult<CodeMap>(value, errors);
}

/**
 * Validate an unknown value against `StepModel`, checking every `MaskedField`
 * and verifying `certaintySummary` equals the exact step counts.
 */
export function validateStepModel(value: unknown): ValidationResult<StepModel> {
  const errors: ValidationError[] = [];
  const path = '$';
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'StepModel must be an object');
    return makeResult<StepModel>(value, errors);
  }
  checkNoUnknownKeys(value, STEP_MODEL_KEYS, path, errors);

  checkSchemaVersion(value, path, errors);
  checkNonEmptyString(value, 'traceId', path, errors);
  checkNonEmptyString(value, 'commitSha', path, errors);
  checkNonEmptyString(value, 'entryPointId', path, errors);
  checkStringArray(value, 'warnings', path, errors);

  let actualEvidenced = 0;
  let actualInferred = 0;
  let actualCantTell = 0;

  const steps = value['steps'];
  if (!Array.isArray(steps)) {
    pushError(errors, `${path}.steps`, 'Must be an array');
  } else {
    for (let i = 0; i < steps.length; i += 1) {
      const sPath = `${path}.steps[${i}]`;
      const step: unknown = steps[i];
      if (!isPlainRecord(step)) {
        pushError(errors, sPath, 'ExecutionStep must be an object');
        continue;
      }
      checkNoUnknownKeys(step, EXECUTION_STEP_KEYS, sPath, errors);
      checkNonEmptyString(step, 'stepId', sPath, errors);
      checkInteger(step, 'stepNumber', sPath, errors, 1);
      checkNonEmptyString(step, 'nodeId', sPath, errors);
      checkEnum(step, 'kind', CODE_NODE_KINDS, sPath, errors);
      checkNonEmptyString(step, 'symbol', sPath, errors);
      validateSourceLocationInternal(
        step['location'],
        `${sPath}.location`,
        errors,
      );
      checkInteger(step, 'depth', sPath, errors, 0);
      const certainty = checkEnum(
        step,
        'certainty',
        CERTAINTY_VALUES,
        sPath,
        errors,
      );
      if (certainty === 'Evidenced') {
        actualEvidenced += 1;
      } else if (certainty === 'Inferred') {
        actualInferred += 1;
      } else if (certainty === "Can't tell") {
        actualCantTell += 1;
      }
      checkNonEmptyString(step, 'certaintyReason', sPath, errors);
      checkOptionalString(step, 'foldedPseudocode', sPath, errors);
      checkOptionalNonNegativeNumber(step, 'durationMs', sPath, errors);

      const evidence = step['evidence'];
      if (!Array.isArray(evidence)) {
        pushError(errors, `${sPath}.evidence`, 'Must be an array');
      } else {
        for (let j = 0; j < evidence.length; j += 1) {
          const ePath = `${sPath}.evidence[${j}]`;
          const ev: unknown = evidence[j];
          if (!isPlainRecord(ev)) {
            pushError(errors, ePath, 'EvidenceItem must be an object');
            continue;
          }
          checkNoUnknownKeys(ev, EVIDENCE_ITEM_KEYS, ePath, errors);
          checkNonEmptyString(ev, 'id', ePath, errors);
          checkEnum(ev, 'source', EVIDENCE_SOURCES, ePath, errors);
          checkNonEmptyString(ev, 'sourceRef', ePath, errors);
          checkString(ev, 'summary', ePath, errors);
          const matchedFields = ev['matchedFields'];
          if (!Array.isArray(matchedFields)) {
            pushError(errors, `${ePath}.matchedFields`, 'Must be an array');
          } else {
            for (let k = 0; k < matchedFields.length; k += 1) {
              validateMaskedFieldInternal(
                matchedFields[k],
                `${ePath}.matchedFields[${k}]`,
                errors,
              );
            }
          }
        }
      }

      const untakenArms = step['untakenArms'];
      if (!Array.isArray(untakenArms)) {
        pushError(errors, `${sPath}.untakenArms`, 'Must be an array');
      } else {
        for (let j = 0; j < untakenArms.length; j += 1) {
          const uPath = `${sPath}.untakenArms[${j}]`;
          const arm: unknown = untakenArms[j];
          if (!isPlainRecord(arm)) {
            pushError(errors, uPath, 'UntakenArm must be an object');
            continue;
          }
          checkNoUnknownKeys(arm, UNTAKEN_ARM_KEYS, uPath, errors);
          checkNonEmptyString(arm, 'nodeId', uPath, errors);
          checkNonEmptyString(arm, 'label', uPath, errors);
          validateSourceLocationInternal(
            arm['location'],
            `${uPath}.location`,
            errors,
          );
          checkString(arm, 'flipCondition', uPath, errors);
          checkOptionalString(arm, 'flagKey', uPath, errors);
          checkString(arm, 'reason', uPath, errors);
        }
      }

      const boundaryEdges = step['boundaryEdges'];
      if (!Array.isArray(boundaryEdges)) {
        pushError(errors, `${sPath}.boundaryEdges`, 'Must be an array');
      } else {
        for (let j = 0; j < boundaryEdges.length; j += 1) {
          validateBoundaryEdgeInternal(
            boundaryEdges[j],
            `${sPath}.boundaryEdges[${j}]`,
            errors,
          );
        }
      }
    }
  }

  const summary = value['certaintySummary'];
  if (!isPlainRecord(summary)) {
    pushError(errors, `${path}.certaintySummary`, 'Must be an object');
  } else {
    const cPath = `${path}.certaintySummary`;
    checkNoUnknownKeys(summary, CERTAINTY_SUMMARY_KEYS, cPath, errors);
    const evidenced = checkInteger(summary, 'evidenced', cPath, errors, 0);
    const inferred = checkInteger(summary, 'inferred', cPath, errors, 0);
    const cantTell = checkInteger(summary, 'cantTell', cPath, errors, 0);
    if (Array.isArray(steps)) {
      if (evidenced !== undefined && evidenced !== actualEvidenced) {
        pushError(
          errors,
          `${cPath}.evidenced`,
          `Expected ${String(actualEvidenced)} to match steps, got ${String(evidenced)}`,
        );
      }
      if (inferred !== undefined && inferred !== actualInferred) {
        pushError(
          errors,
          `${cPath}.inferred`,
          `Expected ${String(actualInferred)} to match steps, got ${String(inferred)}`,
        );
      }
      if (cantTell !== undefined && cantTell !== actualCantTell) {
        pushError(
          errors,
          `${cPath}.cantTell`,
          `Expected ${String(actualCantTell)} to match steps, got ${String(cantTell)}`,
        );
      }
    }
  }

  const dataTimeline = value['dataTimeline'];
  if (!Array.isArray(dataTimeline)) {
    pushError(errors, `${path}.dataTimeline`, 'Must be an array');
  } else {
    for (let i = 0; i < dataTimeline.length; i += 1) {
      const dPath = `${path}.dataTimeline[${i}]`;
      const timeline: unknown = dataTimeline[i];
      if (!isPlainRecord(timeline)) {
        pushError(errors, dPath, 'DataTimeline must be an object');
        continue;
      }
      checkNoUnknownKeys(timeline, DATA_TIMELINE_ENTRY_KEYS, dPath, errors);
      checkNonEmptyString(timeline, 'key', dPath, errors);
      const hops = timeline['hops'];
      if (!Array.isArray(hops)) {
        pushError(errors, `${dPath}.hops`, 'Must be an array');
      } else {
        for (let j = 0; j < hops.length; j += 1) {
          const hPath = `${dPath}.hops[${j}]`;
          const hop: unknown = hops[j];
          if (!isPlainRecord(hop)) {
            pushError(errors, hPath, 'DataTimelineHop must be an object');
            continue;
          }
          checkNoUnknownKeys(hop, DATA_TIMELINE_HOP_KEYS, hPath, errors);
          checkInteger(hop, 'hopIndex', hPath, errors, 0);
          checkNonEmptyString(hop, 'stepId', hPath, errors);
          checkNonEmptyString(hop, 'label', hPath, errors);
          const fp = hop['fingerprint'];
          if (fp !== null && typeof fp !== 'string') {
            pushError(
              errors,
              `${hPath}.fingerprint`,
              'Must be a string or null',
            );
          }
          checkEnum(hop, 'status', DATA_MUTATION_STATUSES, hPath, errors);
          validateMaskedFieldInternal(
            hop['maskedValue'],
            `${hPath}.maskedValue`,
            errors,
          );
        }
      }

      const mutated = timeline['mutatedBetweenHops'];
      if (!Array.isArray(mutated)) {
        pushError(errors, `${dPath}.mutatedBetweenHops`, 'Must be an array');
      } else {
        for (let j = 0; j < mutated.length; j += 1) {
          const pair: unknown = mutated[j];
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            typeof pair[0] !== 'number' ||
            !Number.isInteger(pair[0]) ||
            pair[0] < 0 ||
            typeof pair[1] !== 'number' ||
            !Number.isInteger(pair[1]) ||
            pair[1] < 0
          ) {
            pushError(
              errors,
              `${dPath}.mutatedBetweenHops[${j}]`,
              'Must be a [fromHop, toHop] tuple of non-negative integers',
            );
          }
        }
      }
    }
  }

  return makeResult<StepModel>(value, errors);
}

/**
 * Validate an unknown value against `HistoryLedger` and verify `tierCounts`
 * equals the exact counts of `entries`.
 */
export function validateHistoryLedger(
  value: unknown,
): ValidationResult<HistoryLedger> {
  const errors: ValidationError[] = [];
  const path = '$';
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'HistoryLedger must be an object');
    return makeResult<HistoryLedger>(value, errors);
  }
  checkNoUnknownKeys(value, HISTORY_LEDGER_KEYS, path, errors);

  checkSchemaVersion(value, path, errors);
  checkNonEmptyString(value, 'appId', path, errors);
  checkNonEmptyString(value, 'entryPointId', path, errors);
  checkNonEmptyString(value, 'headCommitSha', path, errors);

  const baseCommitSha = value['baseCommitSha'];
  if (
    baseCommitSha !== null &&
    (typeof baseCommitSha !== 'string' || baseCommitSha.length === 0)
  ) {
    pushError(
      errors,
      `${path}.baseCommitSha`,
      'Must be a non-empty string or null',
    );
  }

  let actualChangedPath = 0;
  let actualEditedLogic = 0;
  let actualOutsidePath = 0;

  const entries = value['entries'];
  if (!Array.isArray(entries)) {
    pushError(errors, `${path}.entries`, 'Must be an array');
  } else {
    for (let i = 0; i < entries.length; i += 1) {
      const ePath = `${path}.entries[${i}]`;
      const entry: unknown = entries[i];
      if (!isPlainRecord(entry)) {
        pushError(errors, ePath, 'HistoryCommitEntry must be an object');
        continue;
      }
      checkNoUnknownKeys(entry, HISTORY_COMMIT_ENTRY_KEYS, ePath, errors);
      checkNonEmptyString(entry, 'commitSha', ePath, errors);
      const parentSha = entry['parentSha'];
      if (
        parentSha !== null &&
        (typeof parentSha !== 'string' || parentSha.length === 0)
      ) {
        pushError(
          errors,
          `${ePath}.parentSha`,
          'Must be a non-empty string or null',
        );
      }
      const isMergeCommit = checkBoolean(entry, 'isMergeCommit', ePath, errors);
      if (isMergeCommit === true && parentSha === null) {
        pushError(
          errors,
          `${ePath}.parentSha`,
          'Merge commit must have a non-null parentSha',
        );
      }
      const tier = checkEnum(entry, 'tier', HISTORY_TIERS, ePath, errors);
      if (tier === 'changed_path') {
        actualChangedPath += 1;
      } else if (tier === 'edited_logic') {
        actualEditedLogic += 1;
      } else if (tier === 'outside_path') {
        actualOutsidePath += 1;
      }
      checkNonEmptyString(entry, 'title', ePath, errors);
      checkNonEmptyString(entry, 'authorDateIso', ePath, errors);
      checkOptionalInteger(entry, 'prNumber', ePath, errors, 1);
      checkOptionalString(entry, 'prWhy', ePath, errors);
      checkStringArray(entry, 'touchedNodeIds', ePath, errors);
      checkStringArray(entry, 'touchedFiles', ePath, errors);
      checkInteger(entry, 'addedBranches', ePath, errors, 0);
      checkInteger(entry, 'removedBranches', ePath, errors, 0);
      checkInteger(entry, 'addedBoundaryEdges', ePath, errors, 0);
      checkInteger(entry, 'removedBoundaryEdges', ePath, errors, 0);
    }
  }

  const tierCounts = value['tierCounts'];
  if (!isPlainRecord(tierCounts)) {
    pushError(errors, `${path}.tierCounts`, 'Must be an object');
  } else {
    const tPath = `${path}.tierCounts`;
    checkNoUnknownKeys(tierCounts, HISTORY_TIER_COUNTS_KEYS, tPath, errors);
    const changedPath = checkInteger(tierCounts, 'changedPath', tPath, errors, 0);
    const editedLogic = checkInteger(tierCounts, 'editedLogic', tPath, errors, 0);
    const outsidePath = checkInteger(tierCounts, 'outsidePath', tPath, errors, 0);
    if (Array.isArray(entries)) {
      if (changedPath !== undefined && changedPath !== actualChangedPath) {
        pushError(
          errors,
          `${tPath}.changedPath`,
          `Expected ${String(actualChangedPath)} to match entries, got ${String(changedPath)}`,
        );
      }
      if (editedLogic !== undefined && editedLogic !== actualEditedLogic) {
        pushError(
          errors,
          `${tPath}.editedLogic`,
          `Expected ${String(actualEditedLogic)} to match entries, got ${String(editedLogic)}`,
        );
      }
      if (outsidePath !== undefined && outsidePath !== actualOutsidePath) {
        pushError(
          errors,
          `${tPath}.outsidePath`,
          `Expected ${String(actualOutsidePath)} to match entries, got ${String(outsidePath)}`,
        );
      }
    }
  }

  return makeResult<HistoryLedger>(value, errors);
}

/** Validate an unknown value against the `VisualStage` contract. */
export function validateVisualStage(
  value: unknown,
): ValidationResult<VisualStage> {
  const errors: ValidationError[] = [];
  const path = '$';
  if (!isPlainRecord(value)) {
    pushError(errors, path, 'VisualStage must be an object');
    return makeResult<VisualStage>(value, errors);
  }
  checkNoUnknownKeys(value, VISUAL_STAGE_KEYS, path, errors);

  checkSchemaVersion(value, path, errors);
  checkNonEmptyString(value, 'commitSha', path, errors);
  checkNonEmptyString(value, 'entryPointId', path, errors);

  const modes = value['availableModes'];
  if (!Array.isArray(modes)) {
    pushError(errors, `${path}.availableModes`, 'Must be an array');
  } else {
    for (let i = 0; i < modes.length; i += 1) {
      const mode: unknown = modes[i];
      if (
        typeof mode !== 'string' ||
        !VISUAL_STAGE_MODES.includes(mode as (typeof VISUAL_STAGE_MODES)[number])
      ) {
        pushError(
          errors,
          `${path}.availableModes[${i}]`,
          `Must be one of: ${VISUAL_STAGE_MODES.join(', ')}`,
        );
      }
    }
  }

  const steps = value['steps'];
  if (!Array.isArray(steps)) {
    pushError(errors, `${path}.steps`, 'Must be an array');
  } else {
    for (let i = 0; i < steps.length; i += 1) {
      const sPath = `${path}.steps[${i}]`;
      const step: unknown = steps[i];
      if (!isPlainRecord(step)) {
        pushError(errors, sPath, 'VisualStageStep must be an object');
        continue;
      }
      checkNoUnknownKeys(step, VISUAL_STAGE_STEP_KEYS, sPath, errors);
      checkInteger(step, 'stepNumber', sPath, errors, 1);
      checkNonEmptyString(step, 'executionStepId', sPath, errors);
      checkString(step, 'caption', sPath, errors);
      checkStringArray(step, 'activeArchitectureNodeIds', sPath, errors);
      checkStringArray(step, 'activeArchitectureEdgeIds', sPath, errors);
      checkOptionalString(step, 'uiFrameId', sPath, errors);
      checkOptionalString(step, 'activeState', sPath, errors);
      checkOptionalString(step, 'transitionId', sPath, errors);
    }
  }

  const arch = value['architecture'];
  if (!isPlainRecord(arch)) {
    pushError(errors, `${path}.architecture`, 'Must be an object');
  } else {
    const aPath = `${path}.architecture`;
    checkNoUnknownKeys(arch, ARCHITECTURE_GRAPH_KEYS, aPath, errors);
    const nodes = arch['nodes'];
    if (!Array.isArray(nodes)) {
      pushError(errors, `${aPath}.nodes`, 'Must be an array');
    } else {
      for (let i = 0; i < nodes.length; i += 1) {
        const nPath = `${aPath}.nodes[${i}]`;
        const node: unknown = nodes[i];
        if (!isPlainRecord(node)) {
          pushError(errors, nPath, 'ArchitectureNode must be an object');
          continue;
        }
        checkNoUnknownKeys(node, ARCHITECTURE_NODE_KEYS, nPath, errors);
        checkNonEmptyString(node, 'id', nPath, errors);
        checkEnum(node, 'kind', ARCHITECTURE_NODE_KINDS, nPath, errors);
        checkNonEmptyString(node, 'label', nPath, errors);
        checkOptionalString(node, 'sublabel', nPath, errors);
      }
    }

    const edges = arch['edges'];
    if (!Array.isArray(edges)) {
      pushError(errors, `${aPath}.edges`, 'Must be an array');
    } else {
      for (let i = 0; i < edges.length; i += 1) {
        const ePath = `${aPath}.edges[${i}]`;
        const edge: unknown = edges[i];
        if (!isPlainRecord(edge)) {
          pushError(errors, ePath, 'ArchitectureEdge must be an object');
          continue;
        }
        checkNoUnknownKeys(edge, ARCHITECTURE_EDGE_KEYS, ePath, errors);
        checkNonEmptyString(edge, 'id', ePath, errors);
        checkNonEmptyString(edge, 'fromNodeId', ePath, errors);
        checkNonEmptyString(edge, 'toNodeId', ePath, errors);
        checkString(edge, 'label', ePath, errors);
        checkEnum(edge, 'kind', BOUNDARY_EDGE_KINDS, ePath, errors);
      }
    }
  }

  const uiFrames = value['uiFrames'];
  if (!Array.isArray(uiFrames)) {
    pushError(errors, `${path}.uiFrames`, 'Must be an array');
  } else {
    for (let i = 0; i < uiFrames.length; i += 1) {
      const fPath = `${path}.uiFrames[${i}]`;
      const frame: unknown = uiFrames[i];
      if (!isPlainRecord(frame)) {
        pushError(errors, fPath, 'UiVerificationFrame must be an object');
        continue;
      }
      checkNoUnknownKeys(frame, UI_VERIFICATION_FRAME_KEYS, fPath, errors);
      checkNonEmptyString(frame, 'frameId', fPath, errors);
      checkNonNegativeNumber(frame, 'timestampOffsetMs', fPath, errors);
      checkNonEmptyString(frame, 'label', fPath, errors);
      checkOptionalString(frame, 'screenshotRef', fPath, errors);

      const viewport = frame['viewport'];
      if (viewport !== undefined) {
        if (!isPlainRecord(viewport)) {
          pushError(errors, `${fPath}.viewport`, 'Must be an object');
        } else {
          checkNoUnknownKeys(viewport, VIEWPORT_KEYS, `${fPath}.viewport`, errors);
          checkInteger(viewport, 'width', `${fPath}.viewport`, errors, 1);
          checkInteger(viewport, 'height', `${fPath}.viewport`, errors, 1);
        }
      }

      const webVitals = frame['webVitals'];
      if (webVitals !== undefined) {
        if (!isPlainRecord(webVitals)) {
          pushError(errors, `${fPath}.webVitals`, 'Must be an object');
        } else {
          const wPath = `${fPath}.webVitals`;
          checkNoUnknownKeys(webVitals, WEB_VITALS_SNAPSHOT_KEYS, wPath, errors);
          checkOptionalNonNegativeNumber(webVitals, 'lcpMs', wPath, errors);
          checkOptionalNonNegativeNumber(webVitals, 'inpMs', wPath, errors);
          checkOptionalNonNegativeNumber(webVitals, 'cls', wPath, errors);
          checkOptionalNonNegativeNumber(webVitals, 'ttfbMs', wPath, errors);
        }
      }
    }
  }

  const stateMachine = value['stateMachine'];
  if (!isPlainRecord(stateMachine)) {
    pushError(errors, `${path}.stateMachine`, 'Must be an object');
  } else {
    const smPath = `${path}.stateMachine`;
    checkNoUnknownKeys(stateMachine, STATE_MACHINE_MODEL_KEYS, smPath, errors);
    checkString(stateMachine, 'initialState', smPath, errors);
    checkStringArray(stateMachine, 'states', smPath, errors);
    const transitions = stateMachine['transitions'];
    if (!Array.isArray(transitions)) {
      pushError(errors, `${smPath}.transitions`, 'Must be an array');
    } else {
      for (let i = 0; i < transitions.length; i += 1) {
        const tPath = `${smPath}.transitions[${i}]`;
        const tr: unknown = transitions[i];
        if (!isPlainRecord(tr)) {
          pushError(errors, tPath, 'StateMachineTransition must be an object');
          continue;
        }
        checkNoUnknownKeys(tr, STATE_MACHINE_TRANSITION_KEYS, tPath, errors);
        checkNonEmptyString(tr, 'id', tPath, errors);
        checkNonEmptyString(tr, 'fromState', tPath, errors);
        checkNonEmptyString(tr, 'toState', tPath, errors);
        checkNonEmptyString(tr, 'event', tPath, errors);
        checkOptionalString(tr, 'guard', tPath, errors);
      }
    }
  }

  const safetyProps = value['safetyProperties'];
  if (!Array.isArray(safetyProps)) {
    pushError(errors, `${path}.safetyProperties`, 'Must be an array');
  } else {
    for (let i = 0; i < safetyProps.length; i += 1) {
      const spPath = `${path}.safetyProperties[${i}]`;
      const sp: unknown = safetyProps[i];
      if (!isPlainRecord(sp)) {
        pushError(errors, spPath, 'SafetyProperty must be an object');
        continue;
      }
      checkNoUnknownKeys(sp, SAFETY_PROPERTY_KEYS, spPath, errors);
      checkNonEmptyString(sp, 'id', spPath, errors);
      checkNonEmptyString(sp, 'statement', spPath, errors);
      checkEnum(sp, 'status', SAFETY_PROPERTY_STATUSES, spPath, errors);
      const stepNums = sp['relatedStepNumbers'];
      if (!Array.isArray(stepNums)) {
        pushError(errors, `${spPath}.relatedStepNumbers`, 'Must be an array');
      } else {
        for (let j = 0; j < stepNums.length; j += 1) {
          const n: unknown = stepNums[j];
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
            pushError(
              errors,
              `${spPath}.relatedStepNumbers[${j}]`,
              'Must be an integer >= 1',
            );
          }
        }
      }
      checkStringArray(sp, 'evidenceRefs', spPath, errors);
    }
  }

  return makeResult<VisualStage>(value, errors);
}

const DOMAIN_PACK_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'packId',
  'subjectType',
  'identifierKinds',
  'cardFacts',
  'history',
  'journeys',
  'incidentServices',
  'appServices',
]);

const JOURNEY_KEYS: ReadonlySet<string> = new Set([
  'id',
  'label',
  'appId',
  'steps',
  'maxGapMs',
  'correlationAttribute',
]);

const JOURNEY_STEP_KEYS: ReadonlySet<string> = new Set(['id', 'label', 'entryKind', 'entry']);

const CARD_FACT_KEYS: ReadonlySet<string> = new Set(['key', 'label', 'disclosure', 'values']);
const FACT_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/;

const HISTORY_KEYS: ReadonlySet<string> = new Set([
  'attribute',
  'identifierKind',
  'service',
]);

const ATTRIBUTE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** These values go into backend URLs, so only plain names are accepted. */
const INCIDENT_SERVICE_FIELDS: readonly (readonly [string, RegExp, boolean])[] = [
  ['incidentServiceId', ATTRIBUTE_NAME_RE, true],
  ['service', ATTRIBUTE_NAME_RE, true],
  ['repository', /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/, false],
  ['environment', ATTRIBUTE_NAME_RE, false],
];

function checkIncidentServices(value: unknown, errors: ValidationError[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    pushError(errors, '$.incidentServices', 'Must be an array');
    return;
  }
  const seen = new Set<unknown>();
  value.forEach((item: unknown, i) => {
    const path = `$.incidentServices[${String(i)}]`;
    if (!isPlainRecord(item)) {
      pushError(errors, path, 'Must be an object');
      return;
    }
    checkNoUnknownKeys(item, new Set(INCIDENT_SERVICE_FIELDS.map(([k]) => k)), path, errors);
    for (const [key, pattern, required] of INCIDENT_SERVICE_FIELDS) {
      const field = item[key];
      if (field === undefined && !required) continue;
      if (typeof field !== 'string' || !pattern.test(field)) {
        pushError(errors, `${path}.${key}`, 'Must be a plain name');
      }
    }
    if (seen.has(item['incidentServiceId'])) {
      pushError(errors, `${path}.incidentServiceId`, 'Duplicate service');
    }
    seen.add(item['incidentServiceId']);
  });
}

/** A name can be in one app only, or two apps' records would be one. */
function checkAppServices(value: unknown, errors: ValidationError[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    pushError(errors, '$.appServices', 'Must be an array');
    return;
  }
  const apps = new Set<unknown>();
  const names = new Set<unknown>();
  value.forEach((item: unknown, i) => {
    const path = `$.appServices[${String(i)}]`;
    if (!isPlainRecord(item)) {
      pushError(errors, path, 'Must be an object');
      return;
    }
    checkNoUnknownKeys(item, new Set(['appId', 'services']), path, errors);
    const appId = checkNonEmptyString(item, 'appId', path, errors);
    if (apps.has(appId)) pushError(errors, `${path}.appId`, 'Duplicate app');
    apps.add(appId);
    const services = item['services'];
    if (!Array.isArray(services) || services.length === 0) {
      pushError(errors, `${path}.services`, 'Must be a non-empty array');
      return;
    }
    services.forEach((name: unknown, j) => {
      const at = `${path}.services[${String(j)}]`;
      // Plain names only, so none can equal a masked or partly masked value.
      if (typeof name !== 'string' || !ATTRIBUTE_NAME_RE.test(name)) {
        pushError(errors, at, 'Must be a plain name');
        return;
      }
      if (names.has(name)) pushError(errors, at, 'A service is declared once');
      names.add(name);
    });
  });
}

const IDENTIFIER_KIND_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'label',
  'sensitive',
  'exactPattern',
  'likelyPattern',
]);

const SUBJECT_REF_KEYS: ReadonlySet<string> = new Set(['subjectType', 'ref']);

const SUBJECT_REF_RE = /^hmac-sha256:[0-9a-f]{64}$/;

function checkAnchoredPattern(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): void {
  const val = obj[key];
  if (val === undefined) {
    return;
  }
  if (typeof val !== 'string' || !val.startsWith('^') || !val.endsWith('$')) {
    pushError(errors, `${path}.${key}`, 'Must be a pattern anchored with ^ and $');
    return;
  }
  try {
    new RegExp(val);
  } catch {
    pushError(errors, `${path}.${key}`, 'Must be a valid regular expression');
  }
}

/** Validate a domain pack manifest before its patterns are compiled. */
export function validateDomainPackManifest(
  value: unknown,
): ValidationResult<DomainPackManifest> {
  const errors: ValidationError[] = [];
  if (!isPlainRecord(value)) {
    pushError(errors, '$', 'DomainPackManifest must be an object');
    return makeResult(value, errors);
  }
  checkNoUnknownKeys(value, DOMAIN_PACK_KEYS, '$', errors);
  checkSchemaVersion(value, '$', errors);
  checkNonEmptyString(value, 'packId', '$', errors);
  checkNonEmptyString(value, 'subjectType', '$', errors);
  const kinds = value['identifierKinds'];
  if (!Array.isArray(kinds) || kinds.length === 0) {
    pushError(errors, '$.identifierKinds', 'Must be a non-empty array');
    return makeResult(value, errors);
  }
  const seen = new Set<string>();
  for (let i = 0; i < kinds.length; i += 1) {
    const path = `$.identifierKinds[${String(i)}]`;
    const item: unknown = kinds[i];
    if (!isPlainRecord(item)) {
      pushError(errors, path, 'Must be an object');
      continue;
    }
    checkNoUnknownKeys(item, IDENTIFIER_KIND_KEYS, path, errors);
    const kind = checkNonEmptyString(item, 'kind', path, errors);
    if (kind !== undefined) {
      if (seen.has(kind)) {
        pushError(errors, `${path}.kind`, `Duplicate identifier kind "${kind}"`);
      }
      seen.add(kind);
    }
    checkNonEmptyString(item, 'label', path, errors);
    checkBoolean(item, 'sensitive', path, errors);
    checkAnchoredPattern(item, 'exactPattern', path, errors);
    checkAnchoredPattern(item, 'likelyPattern', path, errors);
    if (item['exactPattern'] === undefined && item['likelyPattern'] === undefined) {
      pushError(errors, path, 'Needs exactPattern or likelyPattern');
    }
  }
  checkCardFacts(value['cardFacts'], errors);
  checkHistory(value['history'], kinds, errors);
  checkJourneys(value['journeys'], errors);
  checkIncidentServices(value['incidentServices'], errors);
  checkAppServices(value['appServices'], errors);
  return makeResult(value, errors);
}

function checkCardFacts(value: unknown, errors: ValidationError[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    pushError(errors, '$.cardFacts', 'Must be an array');
    return;
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const path = `$.cardFacts[${String(i)}]`;
    const item: unknown = value[i];
    if (!isPlainRecord(item)) {
      pushError(errors, path, 'Must be an object');
      continue;
    }
    checkNoUnknownKeys(item, CARD_FACT_KEYS, path, errors);
    const key = checkNonEmptyString(item, 'key', path, errors);
    checkNonEmptyString(item, 'label', path, errors);
    const disclosure = item['disclosure'];
    if (!(FACT_DISCLOSURES as readonly unknown[]).includes(disclosure)) {
      pushError(errors, `${path}.disclosure`, 'Must be "allowed" or "masked"');
    }
    const values = item['values'];
    if (
      values !== undefined &&
      (!Array.isArray(values) ||
        values.length === 0 ||
        !values.every((v: unknown) => typeof v === 'string' && FACT_VALUE_RE.test(v)))
    ) {
      pushError(errors, `${path}.values`, 'Must be a non-empty list of plain words');
    }
    if (key === undefined) continue;
    if (seen.has(key)) pushError(errors, `${path}.key`, `Duplicate fact "${key}"`);
    seen.add(key);
    if (disclosure === 'allowed' && isNeverAllowedFactKey(key)) {
      pushError(errors, `${path}.disclosure`, `Fact "${key}" can never be allowed`);
    }
  }
}

function checkHistory(
  value: unknown,
  kinds: readonly unknown[],
  errors: ValidationError[],
): void {
  if (value === undefined) return;
  if (!isPlainRecord(value)) {
    pushError(errors, '$.history', 'Must be an object');
    return;
  }
  checkNoUnknownKeys(value, HISTORY_KEYS, '$.history', errors);
  const attribute = checkNonEmptyString(value, 'attribute', '$.history', errors);
  if (attribute !== undefined && !ATTRIBUTE_NAME_RE.test(attribute)) {
    pushError(errors, '$.history.attribute', 'Must be a plain attribute name');
  }
  if (value['service'] !== undefined) {
    checkNonEmptyString(value, 'service', '$.history', errors);
  }
  const wanted = checkNonEmptyString(value, 'identifierKind', '$.history', errors);
  if (wanted === undefined) return;
  const kind = kinds.find((k) => isPlainRecord(k) && k['kind'] === wanted);
  if (
    !isPlainRecord(kind) ||
    kind['sensitive'] !== false ||
    kind['exactPattern'] === undefined
  ) {
    pushError(
      errors,
      '$.history.identifierKind',
      'Must name a declared, non-sensitive kind with an exactPattern',
    );
  }
}

function checkJourneys(value: unknown, errors: ValidationError[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    pushError(errors, '$.journeys', 'Must be an array');
    return;
  }
  const journeyIds = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const path = `$.journeys[${String(i)}]`;
    const item: unknown = value[i];
    if (!isPlainRecord(item)) {
      pushError(errors, path, 'Must be an object');
      continue;
    }
    checkNoUnknownKeys(item, JOURNEY_KEYS, path, errors);
    const id = checkNonEmptyString(item, 'id', path, errors);
    if (id !== undefined) {
      if (journeyIds.has(id)) pushError(errors, `${path}.id`, `Duplicate journey "${id}"`);
      journeyIds.add(id);
    }
    checkNonEmptyString(item, 'label', path, errors);
    if (item['appId'] !== undefined) checkNonEmptyString(item, 'appId', path, errors);
    const gap = item['maxGapMs'];
    if (typeof gap !== 'number' || !Number.isSafeInteger(gap) || gap <= 0) {
      pushError(errors, `${path}.maxGapMs`, 'Must be a positive integer');
    }
    const key = item['correlationAttribute'];
    if (key !== undefined && (typeof key !== 'string' || !ATTRIBUTE_NAME_RE.test(key))) {
      pushError(errors, `${path}.correlationAttribute`, 'Must be a plain attribute name');
    }
    const steps = item['steps'];
    if (!Array.isArray(steps) || steps.length === 0) {
      pushError(errors, `${path}.steps`, 'Must be a non-empty array');
      continue;
    }
    const stepIds = new Set<string>();
    const entries = new Set<string>();
    for (let j = 0; j < steps.length; j += 1) {
      const stepPath = `${path}.steps[${String(j)}]`;
      const step: unknown = steps[j];
      if (!isPlainRecord(step)) {
        pushError(errors, stepPath, 'Must be an object');
        continue;
      }
      checkNoUnknownKeys(step, JOURNEY_STEP_KEYS, stepPath, errors);
      const stepId = checkNonEmptyString(step, 'id', stepPath, errors);
      if (stepId !== undefined) {
        if (stepIds.has(stepId)) pushError(errors, `${stepPath}.id`, `Duplicate step "${stepId}"`);
        stepIds.add(stepId);
      }
      checkNonEmptyString(step, 'label', stepPath, errors);
      const kind = step['entryKind'];
      if (!(ENTRY_POINT_KINDS as readonly unknown[]).includes(kind)) {
        pushError(errors, `${stepPath}.entryKind`, 'Must be a known entry point kind');
      }
      const entry = checkNonEmptyString(step, 'entry', stepPath, errors);
      if (entry === undefined) continue;
      // One request could not be told apart from another step's.
      const signature = JSON.stringify([kind, entry]);
      if (entries.has(signature)) {
        pushError(errors, `${stepPath}.entry`, 'Two steps cannot share an entry point');
      }
      entries.add(signature);
    }
  }
}

/** Validate that a subject reference is opaque and carries no native id. */
export function validateSubjectRef(value: unknown): ValidationResult<SubjectRef> {
  const errors: ValidationError[] = [];
  if (!isPlainRecord(value)) {
    pushError(errors, '$', 'SubjectRef must be an object');
    return makeResult(value, errors);
  }
  checkNoUnknownKeys(value, SUBJECT_REF_KEYS, '$', errors);
  checkNonEmptyString(value, 'subjectType', '$', errors);
  const ref = value['ref'];
  if (typeof ref !== 'string' || !SUBJECT_REF_RE.test(ref)) {
    pushError(errors, '$.ref', 'Must be a session HMAC');
  }
  return makeResult(value, errors);
}

/**
 * A recording is read from disk, where anything may have edited it, so only the
 * exact shape is accepted and every value must still be masked or absent.
 */
export function validateRuntimeRecording(value: unknown): ValidationResult<RuntimeRecording> {
  const errors: ValidationError[] = [];
  const record = (
    item: unknown,
    path: string,
    keys: readonly string[],
  ): Record<string, unknown> | undefined => {
    if (!isPlainRecord(item)) {
      pushError(errors, path, 'must be an object');
      return undefined;
    }
    for (const key of Object.keys(item)) {
      if (!keys.includes(key)) pushError(errors, path, 'has an unknown key');
    }
    return item;
  };
  const check = (ok: boolean, path: string) => {
    if (!ok) pushError(errors, path, 'is not valid');
  };
  const text = (v: unknown, pattern: RegExp) => typeof v === 'string' && pattern.test(v);
  const list = (v: unknown, path: string): readonly unknown[] => {
    check(Array.isArray(v), path);
    return Array.isArray(v) ? v : [];
  };
  const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 1;
  /** Printable. Function names and watch paths also hold no `@`, as an address would. */
  const PLAIN = /^[^\u0000-\u001f]{1,400}$/;
  const NAME = /^[^\u0000-\u001f@]{1,400}$/;

  const top = record(value, '$', [
    'format', 'version', 'source', 'appId', 'commitSha', 'mapContentHash',
    'enteredNodeIds', 'frames', 'warnings',
  ]);
  if (top === undefined) return makeResult<RuntimeRecording>(value, errors);
  check(top['format'] === RUNTIME_RECORDING_FORMAT, '$.format');
  check(top['version'] === 1, '$.version');
  check(top['source'] === 'sandbox_mock', '$.source');
  check(text(top['appId'], PLAIN), '$.appId');
  check(text(top['commitSha'], /^[0-9a-f]{40}$/), '$.commitSha');
  check(text(top['mapContentHash'], /^sha256:[0-9a-f]{64}$/), '$.mapContentHash');
  list(top['enteredNodeIds'], '$.enteredNodeIds').forEach((id, i) =>
    check(text(id, PLAIN), `$.enteredNodeIds[${String(i)}]`),
  );
  list(top['warnings'], '$.warnings').forEach((w, i) =>
    check(text(w, PLAIN), `$.warnings[${String(i)}]`),
  );
  list(top['frames'], '$.frames').forEach((item, i) => {
    const path = `$.frames[${String(i)}]`;
    const frame = record(item, path, ['seq', 'file', 'line', 'column', 'functionName', 'watches']);
    if (frame === undefined) return;
    check(frame['seq'] === i + 1, `${path}.seq`);
    check(text(frame['file'], PLAIN), `${path}.file`);
    check(count(frame['line']), `${path}.line`);
    check(count(frame['column']), `${path}.column`);
    check(text(frame['functionName'], NAME), `${path}.functionName`);
    list(frame['watches'], `${path}.watches`).forEach((entry, j) => {
      const at = `${path}.watches[${String(j)}]`;
      const watch = record(entry, at, ['path', 'status', 'type', 'value', 'sameValueGroup']);
      if (watch === undefined) return;
      check(text(watch['path'], NAME), `${at}.path`);
      check(WATCH_STATUSES.includes(watch['status'] as never), `${at}.status`);
      if (watch['type'] !== undefined) {
        check(WATCH_VALUE_TYPES.includes(watch['type'] as never), `${at}.type`);
      }
      if (watch['sameValueGroup'] !== undefined) {
        check(count(watch['sameValueGroup']), `${at}.sameValueGroup`);
      }
      if (watch['value'] === undefined) return;
      const shown = record(watch['value'], `${at}.value`, ['key', 'state', 'display']);
      if (shown === undefined) return;
      check(text(shown['key'], NAME), `${at}.value.key`);
      check(
        (shown['state'] === 'masked' && shown['display'] === '[masked]') ||
          (shown['state'] === 'absent' && shown['display'] === '[absent]'),
        `${at}.value`,
      );
    });
  });
  return makeResult<RuntimeRecording>(value, errors);
}
