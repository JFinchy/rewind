import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  type BoundaryEdge,
  type CodeMap,
  type CodeMapManifest,
  type CodeNode,
  type EntryPoint,
  type MaskedField,
  type NormalizedTrace,
  type StepThroughInput,
  type TelemetryLog,
  type TelemetrySpan,
} from '@rewind/core-model';
import {
  buildDataTimeline,
  classifyFlagBranchCondition,
  stepThrough,
} from '../index.js';

const COMMIT_SHA = 'deadbeef12345678';
const TRACE_ID = 'trace-p2-reg';

function makeManifest(commitSha = COMMIT_SHA): CodeMapManifest {
  return {
    schemaVersion: SCHEMA_VERSION,
    appId: 'regression-app',
    commitSha,
    compilerVersion: 'ts:5.9.3',
    contentHash: 'sha256:0000',
    languages: ['typescript'],
    sourceFileCount: 1,
  };
}

function makeEntryPoint(overrides?: Partial<EntryPoint>): EntryPoint {
  return {
    id: 'ep-1',
    kind: 'http_route',
    symbol: 'handleJobs',
    label: 'GET /api/jobs',
    file: 'src/routes/jobs.ts',
    line: 10,
    commitSha: COMMIT_SHA,
    astHash: 'ast-ep-1',
    language: 'typescript',
    ...overrides,
  };
}

function makeNode(
  id: string,
  kind: CodeNode['kind'],
  symbol: string,
  childrenIds: readonly string[] = [],
  overrides?: Partial<CodeNode>,
): CodeNode {
  return {
    id,
    kind,
    symbol,
    location: { file: 'src/routes/jobs.ts', line: 10 },
    astHash: `ast-${id}`,
    parentId: null,
    childrenIds,
    resolved: true,
    ...overrides,
  };
}

function makeEdge(
  id: string,
  kind: BoundaryEdge['kind'],
  sourceNodeId: string,
  target: string,
  staticKey: string | null,
  resolved = true,
): BoundaryEdge {
  return {
    id,
    kind,
    sourceNodeId,
    target,
    staticKey,
    resolved,
    location: { file: 'src/routes/jobs.ts', line: 20 },
  };
}

function makeSpan(
  spanId: string,
  name: string,
  attributes: readonly MaskedField[] = [],
  overrides?: Partial<TelemetrySpan>,
): TelemetrySpan {
  return {
    spanId,
    traceId: TRACE_ID,
    name,
    startTimeUnixNano: '1000000000',
    endTimeUnixNano: '1025000000',
    attributes,
    statusCode: 'ok',
    ...overrides,
  };
}

function makeLog(
  logId: string,
  body: MaskedField,
  attributes: readonly MaskedField[] = [],
  overrides?: Partial<TelemetryLog>,
): TelemetryLog {
  return {
    logId,
    traceId: TRACE_ID,
    timestampUnixNano: '1010000000',
    severity: 'info',
    body,
    attributes,
    ...overrides,
  };
}

function allowed(key: string, display: string, fingerprint?: string): MaskedField {
  return {
    key,
    state: 'allowed',
    display,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
  };
}

function masked(key: string, display = '[masked]', fingerprint?: string): MaskedField {
  return {
    key,
    state: 'masked',
    display,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
  };
}

function makeInput(params: {
  readonly entryPoints?: readonly EntryPoint[];
  readonly nodes: readonly CodeNode[];
  readonly boundaryEdges?: readonly BoundaryEdge[];
  readonly spans?: readonly TelemetrySpan[];
  readonly inputLogs?: readonly TelemetryLog[];
  readonly mapManifestCommitSha?: string;
  readonly manifestCommitSha?: string;
  readonly traceCommitSha?: string;
  readonly entryPointId?: string;
}): StepThroughInput {
  const mapManifest = makeManifest(params.mapManifestCommitSha ?? COMMIT_SHA);
  const manifest = makeManifest(params.manifestCommitSha ?? COMMIT_SHA);
  const map: CodeMap = {
    manifest: mapManifest,
    entryPoints: params.entryPoints ?? [makeEntryPoint()],
    nodes: params.nodes,
    boundaryEdges: params.boundaryEdges ?? [],
  };
  const trace: NormalizedTrace = {
    traceId: TRACE_ID,
    ...(params.traceCommitSha !== undefined
      ? { commitSha: params.traceCommitSha }
      : {}),
    spans: params.spans ?? [],
    logs: [],
    payloadMeta: {
      revealed: false,
      readOnly: true,
      source: 'live_trace',
    },
  };
  return {
    trace,
    logs: params.inputLogs ?? [],
    map,
    manifest,
    ...(params.entryPointId !== undefined
      ? { entryPointId: params.entryPointId }
      : {}),
  };
}

describe('P2 Evidence Engine Regression & Twin Tests', () => {
  describe('P2-C1: R6 compound/negated branch classification fail-closed', () => {
    it('classifies positive, negated, and compound/unknown branch conditions strictly', () => {
      expect(classifyFlagBranchCondition('localModeOnly')).toBe('positive');
      expect(classifyFlagBranchCondition('((flags.newPipeline))')).toBe('positive');
      expect(classifyFlagBranchCondition("isEnabled('new_pipeline')")).toBe('positive');
      expect(classifyFlagBranchCondition('localModeOnly === true')).toBe('positive');
      expect(classifyFlagBranchCondition('flags.newPipeline !== false')).toBe('positive');

      expect(classifyFlagBranchCondition('!localModeOnly')).toBe('negated');
      expect(classifyFlagBranchCondition('!flags.newPipeline')).toBe('negated');
      expect(classifyFlagBranchCondition("!(isEnabled('new_pipeline'))")).toBe('negated');
      expect(classifyFlagBranchCondition('localModeOnly === false')).toBe('negated');
      expect(classifyFlagBranchCondition('flags.newPipeline != true')).toBe('negated');

      expect(classifyFlagBranchCondition('flags.newPipeline && isAdmin')).toBe('unknown');
      expect(classifyFlagBranchCondition('!localModeOnly || hasOverride')).toBe('unknown');
      expect(classifyFlagBranchCondition('flagA ? flagB : flagC')).toBe('unknown');
      expect(classifyFlagBranchCondition('score > 10')).toBe('unknown');
      expect(classifyFlagBranchCondition('score <= 5')).toBe('unknown');
      expect(classifyFlagBranchCondition('a + b')).toBe('unknown');
      expect(classifyFlagBranchCondition('a - 1')).toBe('unknown');
      expect(classifyFlagBranchCondition('a * b')).toBe('unknown');
      expect(classifyFlagBranchCondition('a / b')).toBe('unknown');
      expect(classifyFlagBranchCondition('!!localModeOnly')).toBe('unknown');
      expect(classifyFlagBranchCondition("mode === 'fast'")).toBe('unknown');
      expect(classifyFlagBranchCondition('true')).toBe('unknown');
      expect(classifyFlagBranchCondition(undefined)).toBe('unknown');
      expect(classifyFlagBranchCondition('')).toBe('unknown');
    });

    it('evaluates negated flag branch (!flags.newPipeline) and flips untakenArms expectation', () => {
      const nodes = [
        makeNode('node-entry', 'entry', 'handleJobs', ['node-branch']),
        makeNode('node-branch', 'branch', 'if (!flags.newPipeline)', ['arm-then', 'arm-else'], {
          parentId: 'node-entry',
          condition: '!flags.newPipeline',
        }),
        makeNode('arm-then', 'branch_arm', 'then', [], {
          parentId: 'node-branch',
          armLabel: 'then',
        }),
        makeNode('arm-else', 'branch_arm', 'else', [], {
          parentId: 'node-branch',
          armLabel: 'else',
        }),
      ];
      const edges = [
        makeEdge('edge-flag', 'feature_flag', 'node-branch', 'flag.eval', 'new_pipeline', true),
      ];

      const modelFalse = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-flag', 'flag.eval', [
              allowed('flag.key', 'new_pipeline'),
              allowed('flag.value', 'false'),
            ]),
          ],
        }),
      );
      const branchStep = modelFalse.steps.find((s) => s.nodeId === 'node-branch');
      expect(branchStep?.certainty).toBe('Evidenced');
      expect(modelFalse.steps.find((s) => s.nodeId === 'arm-then')?.certainty).toBe('Evidenced');
      expect(branchStep?.untakenArms[0]?.nodeId).toBe('arm-else');
      expect(branchStep?.untakenArms[0]?.flipCondition).toBe('new_pipeline === true');

      // Removal twin: remove flag.value -> Can't tell
      const removed = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-flag', 'flag.eval', [allowed('flag.key', 'new_pipeline')]),
          ],
        }),
      );
      expect(removed.steps.find((s) => s.nodeId === 'node-branch')?.certainty).toBe("Can't tell");

      // Corruption twin: mask flag.value -> Can't tell
      const corrupted = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-flag', 'flag.eval', [
              allowed('flag.key', 'new_pipeline'),
              masked('flag.value'),
            ]),
          ],
        }),
      );
      expect(corrupted.steps.find((s) => s.nodeId === 'node-branch')?.certainty).toBe("Can't tell");
    });

    it('fails closed to "Can\'t tell" on compound flag conditions unless descendant telemetry proves an arm', () => {
      const nodes = [
        makeNode('node-entry', 'entry', 'handleJobs', ['node-branch']),
        makeNode(
          'node-branch',
          'branch',
          'if (flags.newPipeline && user.isAdmin)',
          ['arm-then', 'arm-else'],
          {
            parentId: 'node-entry',
            condition: 'flags.newPipeline && user.isAdmin',
          },
        ),
        makeNode('arm-then', 'branch_arm', 'then', ['node-log'], {
          parentId: 'node-branch',
          armLabel: 'then',
        }),
        makeNode('arm-else', 'branch_arm', 'else', [], {
          parentId: 'node-branch',
          armLabel: 'else',
        }),
        makeNode('node-log', 'log', 'log("[admin]")', [], {
          parentId: 'arm-then',
        }),
      ];
      const edges = [
        makeEdge('edge-flag', 'feature_flag', 'node-branch', 'flag.eval', 'new_pipeline', true),
        makeEdge('edge-log', 'log_call', 'node-log', 'logger.info', '[admin]', true),
      ];

      // Flag alone is NOT enough for a compound condition -> Can't tell
      const compoundOnlyFlag = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-flag', 'flag.eval', [
              allowed('flag.key', 'new_pipeline'),
              allowed('flag.value', 'true'),
            ]),
          ],
        }),
      );
      expect(
        compoundOnlyFlag.steps.find((s) => s.nodeId === 'node-branch')?.certainty,
      ).toBe("Can't tell");
      expect(
        compoundOnlyFlag.steps.find((s) => s.nodeId === 'arm-then')?.certainty,
      ).toBe("Can't tell");

      // Descendant log telemetry proves arm-then and emits compound flipCondition
      const compoundWithLog = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
          inputLogs: [makeLog('l-1', allowed('log.body', '[admin] ok'))],
        }),
      );
      const branchStep = compoundWithLog.steps.find((s) => s.nodeId === 'node-branch');
      expect(branchStep?.certainty).toBe('Evidenced');
      expect(branchStep?.untakenArms[0]?.flipCondition).toBe(
        '!(flags.newPipeline && user.isAdmin)',
      );
    });

    it('formats switch case untakenArm flipCondition as `${branch.condition} === ${arm.condition}`', () => {
      const nodes = [
        makeNode('node-entry', 'entry', 'handleJobs', ['node-switch']),
        makeNode('node-switch', 'branch', 'switch (mode)', ['case-fast', 'case-safe'], {
          parentId: 'node-entry',
          condition: 'mode',
        }),
        makeNode('case-fast', 'branch_arm', "case 'fast'", ['log-fast'], {
          parentId: 'node-switch',
          armLabel: 'case',
          condition: "'fast'",
        }),
        makeNode('case-safe', 'branch_arm', "case 'safe'", [], {
          parentId: 'node-switch',
          armLabel: 'case',
          condition: "'safe'",
        }),
        makeNode('log-fast', 'log', 'log("[fast]")', [], {
          parentId: 'case-fast',
        }),
      ];
      const edges = [
        makeEdge('edge-log', 'log_call', 'log-fast', 'logger.info', '[fast]', true),
      ];
      const model = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
          inputLogs: [makeLog('l-1', allowed('log.body', '[fast] path'))],
        }),
      );
      const switchStep = model.steps.find((s) => s.nodeId === 'node-switch');
      expect(switchStep?.certainty).toBe('Evidenced');
      expect(switchStep?.untakenArms[0]?.flipCondition).toBe("mode === 'safe'");
    });
  });

  describe('P2-C2: R7_THROW_ERROR_EVENT rejects null staticKey, unresolved edge, and masked status sentinels', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-throw']),
      makeNode('node-throw', 'throw', 'throw dynamicErr', [], {
        parentId: 'node-entry',
      }),
    ];

    it('returns "Can\'t tell" when staticKey is null even if error span/log exists', () => {
      const model = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: [
            makeEdge('edge-throw', 'throw', 'node-throw', 'dynamicErr', null, true),
          ],
          spans: [
            makeSpan('sp-err', 'handleJobs', [allowed('error.type', 'TypeError')], {
              statusCode: 'error',
              statusMessage: 'TypeError: boom',
            }),
          ],
          inputLogs: [
            makeLog('l-err', allowed('log.body', 'TypeError: boom'), [], {
              severity: 'error',
            }),
          ],
        }),
      );
      expect(model.steps.find((s) => s.nodeId === 'node-throw')?.certainty).toBe(
        "Can't tell",
      );
    });

    it('returns "Can\'t tell" when throw edge is unresolved', () => {
      const model = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: [
            makeEdge(
              'edge-throw',
              'throw',
              'node-throw',
              'ValidationError',
              'ValidationError',
              false,
            ),
          ],
          spans: [
            makeSpan(
              'sp-err',
              'handleJobs',
              [allowed('error.type', 'ValidationError')],
              { statusCode: 'error' },
            ),
          ],
        }),
      );
      expect(model.steps.find((s) => s.nodeId === 'node-throw')?.certainty).toBe(
        "Can't tell",
      );
    });

    it('ignores masked sentinel statusMessage values ([masked], [pre-redacted], [redacted_refused])', () => {
      for (const sentinel of ['[masked]', '[pre-redacted]', '[redacted_refused]']) {
        const key = sentinel.slice(1, -1);
        const model = stepThrough(
          makeInput({
            nodes,
            boundaryEdges: [
              makeEdge('edge-throw', 'throw', 'node-throw', key, key, true),
            ],
            spans: [
              makeSpan('sp-err', 'handleJobs', [], {
                statusCode: 'error',
                statusMessage: sentinel,
              }),
            ],
          }),
        );
        expect(model.steps.find((s) => s.nodeId === 'node-throw')?.certainty).toBe(
          "Can't tell",
        );
      }
    });
  });

  describe('P2-C3: try / catch / finally non-mutual-exclusivity', () => {
    const tryNodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-try']),
      makeNode('node-try', 'branch', 'try', ['node-db', 'arm-catch', 'arm-finally'], {
        parentId: 'node-entry',
      }),
      makeNode('node-db', 'call', 'runQuery', [], {
        parentId: 'node-try',
      }),
      makeNode('arm-catch', 'branch_arm', 'catch', ['node-catch-log'], {
        parentId: 'node-try',
        armLabel: 'catch',
      }),
      makeNode('node-catch-log', 'log', 'log("[catch]")', [], {
        parentId: 'arm-catch',
      }),
      makeNode('arm-finally', 'branch_arm', 'finally', ['node-finally-log'], {
        parentId: 'node-try',
        armLabel: 'finally',
      }),
      makeNode('node-finally-log', 'log', 'log("[finally]")', [], {
        parentId: 'arm-finally',
      }),
    ];
    const tryEdges = [
      makeEdge('e-db', 'db_query', 'node-db', 'db', 'SELECT 1', true),
      makeEdge('e-catch', 'log_call', 'node-catch-log', 'logger', '[catch]', true),
      makeEdge('e-finally', 'log_call', 'node-finally-log', 'logger', '[finally]', true),
    ];

    it('evidences both catch and finally simultaneously without false conflict or untakenArms', () => {
      const model = stepThrough(
        makeInput({
          nodes: tryNodes,
          boundaryEdges: tryEdges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
          inputLogs: [
            makeLog('l-catch', allowed('log.body', '[catch] handled')),
            makeLog('l-finally', allowed('log.body', '[finally] cleanup')),
          ],
        }),
      );

      const tryStep = model.steps.find((s) => s.nodeId === 'node-try');
      expect(tryStep?.certainty).toBe('Evidenced');
      expect(tryStep?.untakenArms).toEqual([]);
      expect(model.steps.find((s) => s.nodeId === 'arm-catch')?.certainty).toBe('Evidenced');
      expect(model.steps.find((s) => s.nodeId === 'arm-finally')?.certainty).toBe('Evidenced');
    });

    it('evaluates catch and finally independently without adding sibling to untakenArms', () => {
      const onlyCatch = stepThrough(
        makeInput({
          nodes: tryNodes,
          boundaryEdges: tryEdges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
          inputLogs: [makeLog('l-catch', allowed('log.body', '[catch] handled'))],
        }),
      );
      const tryStepCatch = onlyCatch.steps.find((s) => s.nodeId === 'node-try');
      expect(tryStepCatch?.certainty).toBe('Evidenced');
      expect(tryStepCatch?.untakenArms).toEqual([]);
      expect(onlyCatch.steps.find((s) => s.nodeId === 'arm-catch')?.certainty).toBe('Evidenced');
      expect(onlyCatch.steps.find((s) => s.nodeId === 'arm-finally')?.certainty).toBe("Can't tell");

      const onlyFinally = stepThrough(
        makeInput({
          nodes: tryNodes,
          boundaryEdges: tryEdges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
          inputLogs: [makeLog('l-finally', allowed('log.body', '[finally] cleanup'))],
        }),
      );
      const tryStepFinally = onlyFinally.steps.find((s) => s.nodeId === 'node-try');
      expect(tryStepFinally?.certainty).toBe('Evidenced');
      expect(tryStepFinally?.untakenArms).toEqual([]);
      expect(onlyFinally.steps.find((s) => s.nodeId === 'arm-catch')?.certainty).toBe("Can't tell");
      expect(onlyFinally.steps.find((s) => s.nodeId === 'arm-finally')?.certainty).toBe('Evidenced');
    });
  });

  describe('P2-H1: R1_ENTRY_SPAN_MATCH strictness & multi-match ambiguity', () => {
    it('rejects http.route span missing http.method when label specifies method', () => {
      const model = stepThrough(
        makeInput({
          nodes: [makeNode('n-entry', 'entry', 'handleJobs')],
          spans: [
            makeSpan('sp-1', 'http.server', [allowed('http.route', '/api/jobs')]),
          ],
        }),
      );
      expect(model.steps[0]?.certainty).toBe("Can't tell");
    });

    it('rejects http_route fallback to bare generic ep.symbol when ep.symbol !== ep.label', () => {
      const model = stepThrough(
        makeInput({
          nodes: [makeNode('n-entry', 'entry', 'handleJobs')],
          spans: [makeSpan('sp-1', 'handleJobs')],
        }),
      );
      expect(model.steps[0]?.certainty).toBe("Can't tell");
    });

    it('rejects server_action when action.name contradicts ep.symbol even if span.name matches', () => {
      const ep = makeEntryPoint({
        kind: 'server_action',
        symbol: 'submitOrder',
        label: 'submitOrder',
      });
      const model = stepThrough(
        makeInput({
          entryPoints: [ep],
          nodes: [makeNode('n-entry', 'entry', 'submitOrder')],
          spans: [
            makeSpan('sp-1', 'submitOrder', [allowed('action.name', 'cancelOrder')]),
          ],
        }),
      );
      expect(model.steps[0]?.certainty).toBe("Can't tell");
    });

    it('treats R1 as ambiguous ("Can\'t tell") when entryPointId is omitted and multiple entryPoints match', () => {
      const epA = makeEntryPoint({
        id: 'ep-a',
        symbol: 'handlerA',
        label: 'GET /api/jobs',
        line: 10,
      });
      const epB = makeEntryPoint({
        id: 'ep-b',
        symbol: 'handlerB',
        label: 'GET /api/jobs',
        line: 40,
      });
      const model = stepThrough(
        makeInput({
          entryPoints: [epA, epB],
          nodes: [
            makeNode('n-a', 'entry', 'handlerA', [], {
              location: { file: 'src/routes/jobs.ts', line: 10 },
            }),
            makeNode('n-b', 'entry', 'handlerB', [], {
              location: { file: 'src/routes/jobs.ts', line: 40 },
            }),
          ],
          spans: [
            makeSpan('sp-1', 'http.server', [
              allowed('http.method', 'GET'),
              allowed('http.route', '/api/jobs'),
            ]),
          ],
        }),
      );
      expect(model.steps[0]?.certainty).toBe("Can't tell");
      expect(model.steps[0]?.certaintyReason).toContain('ambiguous');
      expect(model.warnings.some((w) => w.includes('ambiguous'))).toBe(true);
    });
  });

  describe('P2-H2: edge.resolved guards, R2 boundary, nested conflict, map.manifest.commitSha', () => {
    it('enforces edge.resolved === true for R2, R5, R6, and R7', () => {
      const nodes = [
        makeNode('n-entry', 'entry', 'handleJobs', ['n-log', 'n-ipc', 'n-flag', 'n-throw']),
        makeNode('n-log', 'log', 'log', [], { parentId: 'n-entry' }),
        makeNode('n-ipc', 'call', 'ipc', [], { parentId: 'n-entry' }),
        makeNode('n-flag', 'flag', 'flag', [], { parentId: 'n-entry' }),
        makeNode('n-throw', 'throw', 'throw', [], { parentId: 'n-entry' }),
      ];
      const edges = [
        makeEdge('e-log', 'log_call', 'n-log', 'logger', '[auth]', false),
        makeEdge('e-ipc', 'ipc_invoke', 'n-ipc', 'bridge', 'save_config', false),
        makeEdge('e-flag', 'feature_flag', 'n-flag', 'flags', 'new_pipeline', false),
        makeEdge('e-throw', 'throw', 'n-throw', 'BadInput', 'BadInput', false),
      ];

      const model = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-ipc', 'ipc.save_config', [allowed('command', 'save_config')]),
            makeSpan('sp-flag', 'flag.eval', [
              allowed('flag.key', 'new_pipeline'),
              allowed('flag.value', 'true'),
            ]),
            makeSpan('sp-err', 'err', [allowed('error.type', 'BadInput')], {
              statusCode: 'error',
            }),
          ],
          inputLogs: [makeLog('l-1', allowed('log.body', '[auth] ok'))],
        }),
      );

      for (const id of ['n-log', 'n-ipc', 'n-flag', 'n-throw']) {
        expect(model.steps.find((s) => s.nodeId === id)?.certainty).toBe("Can't tell");
      }
    });

    it('enforces word/delimiter boundary matching on R2 log prefixes', () => {
      const nodes = [
        makeNode('n-entry', 'entry', 'handleJobs', ['n-log']),
        makeNode('n-log', 'log', 'log("auth")', [], { parentId: 'n-entry' }),
      ];
      const edges = [
        makeEdge('e-log', 'log_call', 'n-log', 'logger', 'auth', true),
      ];

      // Must NOT match substring/prefix without boundary
      const falsePositiveBody = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [makeLog('l-1', allowed('log.body', 'authorized user'))],
        }),
      );
      expect(falsePositiveBody.steps.find((s) => s.nodeId === 'n-log')?.certainty).toBe("Can't tell");

      const falsePositiveMiddle = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [makeLog('l-2', allowed('log.body', 'unauthorized attempt'))],
        }),
      );
      expect(falsePositiveMiddle.steps.find((s) => s.nodeId === 'n-log')?.certainty).toBe("Can't tell");

      // Must match with delimiter
      const validBoundary = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [makeLog('l-3', allowed('log.body', 'auth: token accepted'))],
        }),
      );
      expect(validBoundary.steps.find((s) => s.nodeId === 'n-log')?.certainty).toBe('Evidenced');
    });

    it('propagates nested branch conflict upward so outer branch does not falsely evidence', () => {
      const nodes = [
        makeNode('n-entry', 'entry', 'handleJobs', ['outer-if']),
        makeNode('outer-if', 'branch', 'if (outerCond)', ['outer-then', 'outer-else'], {
          parentId: 'n-entry',
          condition: 'outerCond',
        }),
        makeNode('outer-then', 'branch_arm', 'then', ['inner-if'], {
          parentId: 'outer-if',
          armLabel: 'then',
        }),
        makeNode('outer-else', 'branch_arm', 'else', [], {
          parentId: 'outer-if',
          armLabel: 'else',
        }),
        makeNode('inner-if', 'branch', 'if (innerCond)', ['inner-then', 'inner-else'], {
          parentId: 'outer-then',
          condition: 'innerCond',
        }),
        makeNode('inner-then', 'branch_arm', 'then', ['log-a'], {
          parentId: 'inner-if',
          armLabel: 'then',
        }),
        makeNode('inner-else', 'branch_arm', 'else', ['log-b'], {
          parentId: 'inner-if',
          armLabel: 'else',
        }),
        makeNode('log-a', 'log', 'log("[a]")', [], { parentId: 'inner-then' }),
        makeNode('log-b', 'log', 'log("[b]")', [], { parentId: 'inner-else' }),
      ];
      const edges = [
        makeEdge('e-a', 'log_call', 'log-a', 'logger', '[a]', true),
        makeEdge('e-b', 'log_call', 'log-b', 'logger', '[b]', true),
      ];

      const model = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: edges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
          inputLogs: [
            makeLog('l-a', allowed('log.body', '[a] ran')),
            makeLog('l-b', allowed('log.body', '[b] ran')),
          ],
        }),
      );

      expect(model.steps.find((s) => s.nodeId === 'outer-if')?.certainty).toBe("Can't tell");
      expect(model.steps.find((s) => s.nodeId === 'inner-if')?.certainty).toBe("Can't tell");
    });

    it('treats map.manifest.commitSha !== manifest.commitSha as commitMismatch', () => {
      const model = stepThrough(
        makeInput({
          nodes: [makeNode('n-entry', 'entry', 'handleJobs')],
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
          mapManifestCommitSha: '1111111122222222',
          manifestCommitSha: COMMIT_SHA,
        }),
      );
      expect(model.steps[0]?.certainty).toBe("Can't tell");
      expect(model.warnings.some((w) => w.includes('map.manifest'))).toBe(true);
    });
  });

  describe('P2-M1: DataTimeline span deduplication and pre-redacted vs dropped transitions', () => {
    it('deduplicates spans by spanId, emits unobserved for present non-absent fields without fingerprint, and resets dropped state', () => {
      const trace: NormalizedTrace = {
        traceId: TRACE_ID,
        spans: [
          makeSpan(
            'sp-1',
            'hop-1',
            [masked('user.email', '[masked]', 'fp-1')],
            { startTimeUnixNano: '1000' },
          ),
          // Duplicate spanId should be ignored
          makeSpan(
            'sp-1',
            'hop-1-dup',
            [masked('user.email', '[masked]', 'fp-dup')],
            { startTimeUnixNano: '1000' },
          ),
          // Present but pre-redacted (no fingerprint) -> unobserved (NOT dropped)
          makeSpan(
            'sp-2',
            'hop-2',
            [masked('user.email', '[pre-redacted]')],
            { startTimeUnixNano: '2000' },
          ),
          // Absent -> dropped (first transition)
          makeSpan('sp-3', 'hop-3', [], { startTimeUnixNano: '3000' }),
          // Still absent -> unobserved (lastFingerprint reset after dropped)
          makeSpan('sp-4', 'hop-4', [], { startTimeUnixNano: '4000' }),
          // Re-introduced -> introduced
          makeSpan(
            'sp-5',
            'hop-5',
            [masked('user.email', '[masked]', 'fp-2')],
            { startTimeUnixNano: '5000' },
          ),
        ],
        logs: [],
        payloadMeta: {
          revealed: false,
          readOnly: true,
          source: 'live_trace',
        },
      };

      const timeline = buildDataTimeline(trace, [], []);
      const email = timeline.find((t) => t.key === 'user.email');
      expect(email?.hops).toHaveLength(5);
      expect(email?.hops.map((h) => h.status)).toEqual([
        'introduced',
        'unobserved',
        'dropped',
        'unobserved',
        'introduced',
      ]);
      expect(email?.mutatedBetweenHops).toEqual([]);
    });
  });

  describe('Audit Fixes: R7 strict error.type & identifier boundary, branch conflict ordering, R1/R4/R5 contradicting attrs', () => {
    it('HIGH-1: rejects contradicting error.type even when statusMessage/log.body matches staticKey, and enforces identifier boundaries', () => {
      const nodes = [
        makeNode('n-entry', 'entry', 'handleJobs', ['n-throw']),
        makeNode('n-throw', 'throw', 'throw Error', [], { parentId: 'n-entry' }),
      ];

      // Contradicting error.type on span & log must reject even if message/body contains "Error"
      const contradictingSpanAndLog = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: [
            makeEdge('e-throw', 'throw', 'n-throw', 'Error', 'Error', true),
          ],
          spans: [
            makeSpan(
              'sp-err',
              'handleJobs',
              [allowed('error.type', 'ValidationError')],
              { statusCode: 'error', statusMessage: 'Error: bad input' },
            ),
          ],
          inputLogs: [
            makeLog(
              'l-err',
              allowed('log.body', 'Error: bad input'),
              [allowed('error.type', 'ValidationError')],
              { severity: 'error' },
            ),
          ],
        }),
      );
      expect(
        contradictingSpanAndLog.steps.find((s) => s.nodeId === 'n-throw')
          ?.certainty,
      ).toBe("Can't tell");

      // Substring without identifier boundary: "ValidationError: invalid" must NOT match "Error"
      const substringOnly = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: [
            makeEdge('e-throw', 'throw', 'n-throw', 'Error', 'Error', true),
          ],
          spans: [
            makeSpan('sp-err', 'handleJobs', [], {
              statusCode: 'error',
              statusMessage: 'ValidationError: invalid',
            }),
          ],
          inputLogs: [
            makeLog('l-err', allowed('log.body', 'ValidationError: invalid'), [], {
              severity: 'error',
            }),
          ],
        }),
      );
      expect(
        substringOnly.steps.find((s) => s.nodeId === 'n-throw')?.certainty,
      ).toBe("Can't tell");

      // Exact identifier boundary matches
      const exactBoundary = stepThrough(
        makeInput({
          nodes,
          boundaryEdges: [
            makeEdge('e-throw', 'throw', 'n-throw', 'Error', 'Error', true),
          ],
          spans: [
            makeSpan('sp-err', 'handleJobs', [], {
              statusCode: 'error',
              statusMessage: 'Error: invalid',
            }),
          ],
        }),
      );
      expect(
        exactBoundary.steps.find((s) => s.nodeId === 'n-throw')?.certainty,
      ).toBe('Evidenced');
    });

    it('MEDIUM-2: returns false in hasDirectOrDescendantEvidence when nested branch has >= 2 evidenced arms even with non-arm child evidence, and ignores child flag shortcut', () => {
      // Nested branch has a direct log edge AND two conflicting arms -> outer branch must NOT evidence
      const nodesWithConflict = [
        makeNode('n-entry', 'entry', 'handleJobs', ['outer-if']),
        makeNode('outer-if', 'branch', 'if (outerCond)', ['outer-then', 'outer-else'], {
          parentId: 'n-entry',
          condition: 'outerCond',
        }),
        makeNode('outer-then', 'branch_arm', 'then', ['inner-if'], {
          parentId: 'outer-if',
          armLabel: 'then',
        }),
        makeNode('outer-else', 'branch_arm', 'else', [], {
          parentId: 'outer-if',
          armLabel: 'else',
        }),
        makeNode(
          'inner-if',
          'branch',
          'if (innerCond)',
          ['inner-nonarm', 'inner-then', 'inner-else'],
          {
            parentId: 'outer-then',
            condition: 'innerCond',
          },
        ),
        makeNode('inner-nonarm', 'call', 'auditCall', [], {
          parentId: 'inner-if',
        }),
        makeNode('inner-then', 'branch_arm', 'then', ['log-a'], {
          parentId: 'inner-if',
          armLabel: 'then',
        }),
        makeNode('inner-else', 'branch_arm', 'else', ['log-b'], {
          parentId: 'inner-if',
          armLabel: 'else',
        }),
        makeNode('log-a', 'log', 'log("[a]")', [], { parentId: 'inner-then' }),
        makeNode('log-b', 'log', 'log("[b]")', [], { parentId: 'inner-else' }),
      ];
      const edgesWithConflict = [
        makeEdge('e-nonarm', 'db_query', 'inner-nonarm', 'db', 'SELECT 1', true),
        makeEdge('e-a', 'log_call', 'log-a', 'logger', '[a]', true),
        makeEdge('e-b', 'log_call', 'log-b', 'logger', '[b]', true),
      ];
      const conflictModel = stepThrough(
        makeInput({
          nodes: nodesWithConflict,
          boundaryEdges: edgesWithConflict,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-db', 'db.query', [allowed('db.operation', 'SELECT 1')]),
          ],
          inputLogs: [
            makeLog('l-a', allowed('log.body', '[a] ok')),
            makeLog('l-b', allowed('log.body', '[b] ok')),
          ],
        }),
      );
      expect(
        conflictModel.steps.find((s) => s.nodeId === 'outer-if')?.certainty,
      ).toBe("Can't tell");
      expect(
        conflictModel.steps.find((s) => s.nodeId === 'inner-if')?.certainty,
      ).toBe("Can't tell");

      // Branch with a child node of kind 'flag' and compound condition must NOT evidence via nonArmChildIds shortcut
      const nodesWithFlagChild = [
        makeNode('n-entry', 'entry', 'handleJobs', ['b-compound']),
        makeNode(
          'b-compound',
          'branch',
          'if (flags.a && flags.b)',
          ['flag-child', 'arm-then', 'arm-else'],
          {
            parentId: 'n-entry',
            condition: 'flags.a && flags.b',
          },
        ),
        makeNode('flag-child', 'flag', 'flags.a', [], { parentId: 'b-compound' }),
        makeNode('arm-then', 'branch_arm', 'then', [], {
          parentId: 'b-compound',
          armLabel: 'then',
        }),
        makeNode('arm-else', 'branch_arm', 'else', [], {
          parentId: 'b-compound',
          armLabel: 'else',
        }),
      ];
      const flagChildModel = stepThrough(
        makeInput({
          nodes: nodesWithFlagChild,
          boundaryEdges: [
            makeEdge('e-flag', 'feature_flag', 'flag-child', 'flag.eval', 'a', true),
          ],
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-flag', 'flag.eval', [
              allowed('flag.key', 'a'),
              allowed('flag.value', 'true'),
            ]),
          ],
        }),
      );
      expect(
        flagChildModel.steps.find((s) => s.nodeId === 'b-compound')?.certainty,
      ).toBe("Can't tell");
    });

    it('LOW-1: rejects R1/R4/R5 spans when explicit code.function, command, or db.operation contradicts edge target', () => {
      // R1 server_action contradicting code.function even if span.name matches
      const actionEp = makeEntryPoint({
        kind: 'server_action',
        symbol: 'submitOrder',
        label: 'submitOrder',
      });
      const r1FnMismatch = stepThrough(
        makeInput({
          entryPoints: [actionEp],
          nodes: [makeNode('n-entry', 'entry', 'submitOrder')],
          spans: [
            makeSpan('sp-1', 'submitOrder', [
              allowed('code.function', 'otherAction'),
            ]),
          ],
        }),
      );
      expect(r1FnMismatch.steps[0]?.certainty).toBe("Can't tell");

      // R1 ipc_command contradicting command even if span.name matches
      const ipcEp = makeEntryPoint({
        kind: 'ipc_command',
        symbol: 'save_profile',
        label: 'save_profile',
      });
      const r1CmdMismatch = stepThrough(
        makeInput({
          entryPoints: [ipcEp],
          nodes: [makeNode('n-entry', 'entry', 'save_profile')],
          spans: [
            makeSpan('sp-1', 'ipc.save_profile', [
              allowed('command', 'delete_profile'),
            ]),
          ],
        }),
      );
      expect(r1CmdMismatch.steps[0]?.certainty).toBe("Can't tell");

      // R4 db_query contradicting db.operation even if db.system & span.name match
      const r4Mismatch = stepThrough(
        makeInput({
          nodes: [
            makeNode('n-entry', 'entry', 'handleJobs', ['n-db']),
            makeNode('n-db', 'call', 'queryDb', [], { parentId: 'n-entry' }),
          ],
          boundaryEdges: [
            makeEdge('e-db', 'db_query', 'n-db', 'sqlite', 'sqlite', true),
          ],
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-db', 'sqlite', [
              allowed('db.system', 'sqlite'),
              allowed('db.operation', 'DROP TABLE users'),
            ]),
          ],
        }),
      );
      expect(
        r4Mismatch.steps.find((s) => s.nodeId === 'n-db')?.certainty,
      ).toBe("Can't tell");

      // R5 ipc_invoke contradicting command even if span.name matches
      const r5Mismatch = stepThrough(
        makeInput({
          nodes: [
            makeNode('n-entry', 'entry', 'handleJobs', ['n-ipc']),
            makeNode('n-ipc', 'call', 'invokeSave', [], { parentId: 'n-entry' }),
          ],
          boundaryEdges: [
            makeEdge('e-ipc', 'ipc_invoke', 'n-ipc', 'bridge', 'save_config', true),
          ],
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-ipc', 'ipc.save_config', [
              allowed('command', 'reset_config'),
            ]),
          ],
        }),
      );
      expect(
        r5Mismatch.steps.find((s) => s.nodeId === 'n-ipc')?.certainty,
      ).toBe("Can't tell");
    });
  });
});
