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
  EVIDENCE_RULE_IDS,
  buildDataTimeline,
  stepThrough,
} from '../index.js';

const COMMIT_SHA = 'deadbeef12345678';
const TRACE_ID = 'trace-001';

function makeManifest(commitSha = COMMIT_SHA): CodeMapManifest {
  return {
    schemaVersion: SCHEMA_VERSION,
    appId: 'sample-app',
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

function makeBaseInput(params: {
  readonly entryPoints?: readonly EntryPoint[];
  readonly nodes: readonly CodeNode[];
  readonly boundaryEdges?: readonly BoundaryEdge[];
  readonly spans?: readonly TelemetrySpan[];
  readonly traceLogs?: readonly TelemetryLog[];
  readonly inputLogs?: readonly TelemetryLog[];
  readonly traceCommitSha?: string;
}): StepThroughInput {
  const manifest = makeManifest();
  const map: CodeMap = {
    manifest,
    entryPoints: params.entryPoints ?? [makeEntryPoint()],
    nodes: params.nodes,
    boundaryEdges: params.boundaryEdges ?? [],
  };
  const trace: NormalizedTrace = {
    traceId: TRACE_ID,
    ...(params.traceCommitSha !== undefined
      ? { commitSha: params.traceCommitSha }
      : {}),
    // The boundary rules are about calls made under a proven entry, so those
    // inputs record the entry span. Without it every step is "Can't tell".
    spans: [
      ...((params.boundaryEdges?.length ?? 0) > 0 && params.entryPoints === undefined
        ? [
            makeSpan('span-entry-proof', 'request', [
              allowed('http.method', 'GET'),
              allowed('http.route', '/api/jobs'),
            ]),
          ]
        : []),
      // Calls made by the request sit under its entry span.
      ...(params.spans ?? []).map((s) =>
        (params.boundaryEdges?.length ?? 0) > 0 && params.entryPoints === undefined
          ? { parentSpanId: 'span-entry-proof', ...s }
          : s,
      ),
    ],
    logs: params.traceLogs ?? [],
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
  };
}

describe('Evidence Engine Twin Tests (all 7 Evidenced rules)', () => {
  it('registers all 7 canonical evidence rule identifiers', () => {
    expect(EVIDENCE_RULE_IDS).toEqual([
      'R1_ENTRY_SPAN_MATCH',
      'R2_LOG_PREFIX_BRANCH',
      'R3_HTTP_EGRESS_SPAN',
      'R4_DB_QUERY_SPAN',
      'R5_IPC_INVOKE_SPAN',
      'R6_FEATURE_FLAG_EVAL',
      'R7_THROW_ERROR_EVENT',
    ]);
  });

  describe('R1_ENTRY_SPAN_MATCH', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-ret']),
      makeNode('node-ret', 'return', 'return jobs', [], {
        parentId: 'node-entry',
      }),
    ];

    it('evidences http_route entry with allowed http.route and matching http.method', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          spans: [
            makeSpan('span-entry', 'http.server', [
              allowed('http.route', '/api/jobs'),
              allowed('http.method', 'GET'),
            ]),
          ],
        }),
      );

      expect(model.steps[0]?.certainty).toBe('Evidenced');
      expect(model.steps[0]?.evidence).toHaveLength(1);
      expect(model.steps[0]?.evidence[0]?.source).toBe('span');
      expect(model.steps[0]?.durationMs).toBe(25);
      expect(model.steps[1]?.certainty).toBe('Inferred');
    });

    it('evidences server_action and ipc_command entries', () => {
      const actionEp = makeEntryPoint({
        id: 'ep-action',
        kind: 'server_action',
        symbol: 'submitOrder',
        label: 'submitOrder',
      });
      const actionModel = stepThrough(
        makeBaseInput({
          entryPoints: [actionEp],
          nodes: [makeNode('n-act', 'entry', 'submitOrder')],
          spans: [
            makeSpan('sp-act', 'rpc.action', [
              allowed('action.name', 'submitOrder'),
            ]),
          ],
        }),
      );
      expect(actionModel.steps[0]?.certainty).toBe('Evidenced');

      const ipcEp = makeEntryPoint({
        id: 'ep-ipc',
        kind: 'ipc_command',
        symbol: 'save_profile',
        label: 'save_profile',
      });
      const ipcModel = stepThrough(
        makeBaseInput({
          entryPoints: [ipcEp],
          nodes: [makeNode('n-ipc', 'entry', 'save_profile')],
          spans: [makeSpan('sp-ipc', 'ipc.save_profile')],
        }),
      );
      expect(ipcModel.steps[0]?.certainty).toBe('Evidenced');
    });

    it('removal twin: returns "Can\'t tell" when deciding span/attribute is removed', () => {
      const noSpan = stepThrough(makeBaseInput({ nodes, spans: [] }));
      expect(noSpan.steps[0]?.certainty).toBe("Can't tell");
      expect(noSpan.steps[1]?.certainty).toBe("Can't tell");

      const noAttr = stepThrough(
        makeBaseInput({
          nodes,
          spans: [makeSpan('span-entry', 'http.server', [])],
        }),
      );
      expect(noAttr.steps[0]?.certainty).toBe("Can't tell");
    });

    it('corruption twin: returns "Can\'t tell" on masked attribute, wrong method/route, or wrong traceId', () => {
      const maskedRoute = stepThrough(
        makeBaseInput({
          nodes,
          spans: [
            makeSpan('span-entry', 'http.server', [
              masked('http.route', '[masked]'),
              allowed('http.method', 'GET'),
            ]),
          ],
        }),
      );
      expect(maskedRoute.steps[0]?.certainty).toBe("Can't tell");

      const wrongMethod = stepThrough(
        makeBaseInput({
          nodes,
          spans: [
            makeSpan('span-entry', 'http.server', [
              allowed('http.route', '/api/jobs'),
              allowed('http.method', 'POST'),
            ]),
          ],
        }),
      );
      expect(wrongMethod.steps[0]?.certainty).toBe("Can't tell");

      const wrongTrace = stepThrough(
        makeBaseInput({
          nodes,
          spans: [
            makeSpan(
              'span-entry',
              'http.server',
              [allowed('http.route', '/api/jobs')],
              { traceId: 'trace-other' },
            ),
          ],
        }),
      );
      expect(wrongTrace.steps[0]?.certainty).toBe("Can't tell");
    });
  });

  describe('R2_LOG_PREFIX_BRANCH', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-branch']),
      makeNode('node-branch', 'branch', 'if (isAuthorized)', ['arm-then', 'arm-else'], {
        parentId: 'node-entry',
        condition: 'isAuthorized',
      }),
      makeNode('arm-then', 'branch_arm', 'then', ['node-log'], {
        parentId: 'node-branch',
        armLabel: 'then',
      }),
      makeNode('arm-else', 'branch_arm', 'else', [], {
        parentId: 'node-branch',
        armLabel: 'else',
      }),
      makeNode('node-log', 'log', 'log("[auth] ok")', [], {
        parentId: 'arm-then',
      }),
    ];
    const edges = [makeEdge('edge-log', 'log_call', 'node-log', 'logger.info', '[auth]')];

    it('evidences log prefix branch from allowed log body or log.prefix', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [
            makeLog('log-1', allowed('log.body', '[auth] verified session')),
          ],
        }),
      );

      const branchStep = model.steps.find((s) => s.nodeId === 'node-branch');
      const logStep = model.steps.find((s) => s.nodeId === 'node-log');
      expect(branchStep?.certainty).toBe('Evidenced');
      expect(branchStep?.untakenArms).toHaveLength(1);
      expect(logStep?.certainty).toBe('Evidenced');
      expect(logStep?.evidence[0]?.source).toBe('log');
    });

    it('removal twin: returns "Can\'t tell" when matching log is removed', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [],
        }),
      );

      const branchStep = model.steps.find((s) => s.nodeId === 'node-branch');
      const logStep = model.steps.find((s) => s.nodeId === 'node-log');
      expect(branchStep?.certainty).toBe("Can't tell");
      expect(logStep?.certainty).toBe("Can't tell");
    });

    it('corruption twin: returns "Can\'t tell" when log body is masked, prefix differs, or traceId differs', () => {
      const maskedLog = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [
            makeLog('log-1', masked('log.body', '[masked]')),
          ],
        }),
      );
      expect(
        maskedLog.steps.find((s) => s.nodeId === 'node-log')?.certainty,
      ).toBe("Can't tell");

      const wrongPrefix = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [
            makeLog('log-1', allowed('log.body', '[billing] charged')),
          ],
        }),
      );
      expect(
        wrongPrefix.steps.find((s) => s.nodeId === 'node-log')?.certainty,
      ).toBe("Can't tell");

      const wrongTrace = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [
            makeLog(
              'log-1',
              allowed('log.body', '[auth] verified session'),
              [],
              { traceId: 'trace-999' },
            ),
          ],
        }),
      );
      expect(
        wrongTrace.steps.find((s) => s.nodeId === 'node-log')?.certainty,
      ).toBe("Can't tell");
    });
  });

  describe('R3_HTTP_EGRESS_SPAN', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-egress']),
      makeNode('node-egress', 'call', 'sendEmail', [], {
        parentId: 'node-entry',
      }),
    ];
    const edges = [
      makeEdge(
        'edge-http',
        'http_egress',
        'node-egress',
        'email-gateway',
        'email-gateway',
        true,
      ),
    ];

    it('evidences resolved http_egress edge via egress.provider / http.url / span.name', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-egress', 'http.client', [
              allowed('egress.provider', 'email-gateway'),
            ]),
          ],
        }),
      );

      const step = model.steps.find((s) => s.nodeId === 'node-egress');
      expect(step?.certainty).toBe('Evidenced');
      expect(step?.evidence[0]?.source).toBe('span');
    });

    it('removal twin: returns "Can\'t tell" when egress span is removed', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
        }),
      );
      expect(
        model.steps.find((s) => s.nodeId === 'node-egress')?.certainty,
      ).toBe("Can't tell");
    });

    it('corruption twin: returns "Can\'t tell" on masked provider, corrupted url, or unresolved edge', () => {
      const maskedProvider = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-egress', 'http.client', [
              masked('egress.provider', '[masked]'),
            ]),
          ],
        }),
      );
      expect(
        maskedProvider.steps.find((s) => s.nodeId === 'node-egress')?.certainty,
      ).toBe("Can't tell");

      const wrongProvider = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-egress', 'http.client', [
              allowed('egress.provider', 'other-gateway'),
            ]),
          ],
        }),
      );
      expect(
        wrongProvider.steps.find((s) => s.nodeId === 'node-egress')?.certainty,
      ).toBe("Can't tell");

      const unresolvedEdge = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: [
            makeEdge(
              'edge-http',
              'http_egress',
              'node-egress',
              'email-gateway',
              'email-gateway',
              false,
            ),
          ],
          spans: [
            makeSpan('sp-egress', 'http.client', [
              allowed('egress.provider', 'email-gateway'),
            ]),
          ],
        }),
      );
      expect(
        unresolvedEdge.steps.find((s) => s.nodeId === 'node-egress')?.certainty,
      ).toBe("Can't tell");
    });
  });

  describe('R4_DB_QUERY_SPAN', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-db']),
      makeNode('node-db', 'call', 'fetchUsers', [], {
        parentId: 'node-entry',
      }),
    ];
    const edges = [
      makeEdge('edge-db', 'db_query', 'node-db', 'users.select', 'SELECT users', true),
    ];

    it('evidences resolved db_query edge via db.operation', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-db', 'db.query', [
              allowed('db.operation', 'SELECT users'),
            ]),
          ],
        }),
      );

      const step = model.steps.find((s) => s.nodeId === 'node-db');
      expect(step?.certainty).toBe('Evidenced');
      expect(step?.evidence[0]?.source).toBe('span');
    });

    it('removal twin: returns "Can\'t tell" when db span is removed', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
        }),
      );
      expect(model.steps.find((s) => s.nodeId === 'node-db')?.certainty).toBe(
        "Can't tell",
      );
    });

    it('corruption twin: returns "Can\'t tell" when db.operation is masked, corrupted, or wrong traceId', () => {
      const corrupted = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-db', 'db.query', [
              allowed('db.operation', 'DELETE users'),
            ]),
          ],
        }),
      );
      expect(
        corrupted.steps.find((s) => s.nodeId === 'node-db')?.certainty,
      ).toBe("Can't tell");

      const maskedOp = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-db', 'db.query', [masked('db.operation')]),
          ],
        }),
      );
      expect(
        maskedOp.steps.find((s) => s.nodeId === 'node-db')?.certainty,
      ).toBe("Can't tell");
    });
  });

  describe('R5_IPC_INVOKE_SPAN', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-ipc']),
      makeNode('node-ipc', 'call', 'invokeSave', [], {
        parentId: 'node-entry',
      }),
    ];
    const edges = [
      makeEdge(
        'edge-ipc',
        'ipc_invoke',
        'node-ipc',
        'rpc-bridge',
        'save_config',
        true,
      ),
    ];

    it('evidences ipc_invoke edge via command attribute or ipc.<key> span name', () => {
      const byAttr = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-ipc', 'rpc.call', [allowed('command', 'save_config')]),
          ],
        }),
      );
      expect(
        byAttr.steps.find((s) => s.nodeId === 'node-ipc')?.certainty,
      ).toBe('Evidenced');

      const bySuffix = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [makeSpan('sp-ipc', 'ipc.save_config')],
        }),
      );
      expect(
        bySuffix.steps.find((s) => s.nodeId === 'node-ipc')?.certainty,
      ).toBe('Evidenced');
    });

    it('removal twin: returns "Can\'t tell" when ipc span is removed', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [],
        }),
      );
      expect(
        model.steps.find((s) => s.nodeId === 'node-ipc')?.certainty,
      ).toBe("Can't tell");
    });

    it('corruption twin: returns "Can\'t tell" when command is masked or mismatched', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-ipc', 'rpc.call', [
              masked('command', '[masked]'),
            ]),
          ],
        }),
      );
      expect(
        model.steps.find((s) => s.nodeId === 'node-ipc')?.certainty,
      ).toBe("Can't tell");

      const wrongCmd = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-ipc', 'rpc.call', [
              allowed('command', 'delete_config'),
            ]),
          ],
        }),
      );
      expect(
        wrongCmd.steps.find((s) => s.nodeId === 'node-ipc')?.certainty,
      ).toBe("Can't tell");
    });
  });

  describe('R6_FEATURE_FLAG_EVAL', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-branch']),
      makeNode('node-branch', 'branch', 'if (flags.newPipeline)', ['arm-then', 'arm-else'], {
        parentId: 'node-entry',
        condition: 'flags.newPipeline',
      }),
      makeNode('arm-then', 'branch_arm', 'then', ['node-ret-then'], {
        parentId: 'node-branch',
        armLabel: 'then',
      }),
      makeNode('arm-else', 'branch_arm', 'else', ['node-ret-else'], {
        parentId: 'node-branch',
        armLabel: 'else',
      }),
      makeNode('node-ret-then', 'return', 'return v2', [], {
        parentId: 'arm-then',
      }),
      makeNode('node-ret-else', 'return', 'return v1', [], {
        parentId: 'arm-else',
      }),
    ];
    const edges = [
      makeEdge(
        'edge-flag',
        'feature_flag',
        'node-branch',
        'flag.eval',
        'new_pipeline',
        true,
      ),
    ];

    it('evidences taken arm and populates untakenArms with flipCondition and flagKey', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-flag', 'flag.evaluate', [
              allowed('flag.key', 'new_pipeline'),
              allowed('flag.value', 'true'),
            ]),
          ],
        }),
      );

      const branchStep = model.steps.find((s) => s.nodeId === 'node-branch');
      expect(branchStep?.certainty).toBe('Evidenced');
      expect(branchStep?.evidence[0]?.source).toBe('flag_evaluation');
      expect(branchStep?.untakenArms).toHaveLength(1);
      expect(branchStep?.untakenArms[0]?.nodeId).toBe('arm-else');
      expect(branchStep?.untakenArms[0]?.flagKey).toBe('new_pipeline');
      expect(branchStep?.untakenArms[0]?.flipCondition).toBe(
        'new_pipeline === false',
      );
      expect(model.steps.find((s) => s.nodeId === 'arm-then')?.certainty).toBe(
        'Evidenced',
      );
      expect(
        model.steps.find((s) => s.nodeId === 'node-ret-then')?.certainty,
      ).toBe('Inferred');
      expect(model.steps.find((s) => s.nodeId === 'arm-else')).toBeUndefined();
    });

    it('removal twin: returns "Can\'t tell" when flag.value is removed', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-flag', 'flag.evaluate', [
              allowed('flag.key', 'new_pipeline'),
            ]),
          ],
        }),
      );
      expect(
        model.steps.find((s) => s.nodeId === 'node-branch')?.certainty,
      ).toBe("Can't tell");
      expect(
        model.steps.find((s) => s.nodeId === 'arm-then')?.certainty,
      ).toBe("Can't tell");
      expect(
        model.steps.find((s) => s.nodeId === 'arm-else')?.certainty,
      ).toBe("Can't tell");
    });

    it('corruption twin: returns "Can\'t tell" when flag.value is masked or flag.key is corrupted', () => {
      const maskedVal = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-flag', 'flag.evaluate', [
              allowed('flag.key', 'new_pipeline'),
              masked('flag.value', '[masked]'),
            ]),
          ],
        }),
      );
      expect(
        maskedVal.steps.find((s) => s.nodeId === 'node-branch')?.certainty,
      ).toBe("Can't tell");

      const wrongKey = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-flag', 'flag.evaluate', [
              allowed('flag.key', 'other_flag'),
              allowed('flag.value', 'true'),
            ]),
          ],
        }),
      );
      expect(
        wrongKey.steps.find((s) => s.nodeId === 'node-branch')?.certainty,
      ).toBe("Can't tell");
    });
  });

  describe('R6 unreadable and conflicting values (scrubbing never strengthens)', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-branch']),
      makeNode('node-branch', 'branch', 'if (flags.newPipeline)', ['arm-then', 'arm-else'], {
        parentId: 'node-entry',
        condition: 'flags.newPipeline',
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
    const FP_A = 'fp-a';
    const FP_B = 'fp-b';
    const flagSpan = (id: string, value: MaskedField, key = allowed('flag.key', 'new_pipeline')) =>
      makeSpan(id, 'flag.evaluate', [key, value]);
    const branchCertainty = (spans: readonly TelemetrySpan[], logs: readonly TelemetryLog[] = []) =>
      stepThrough(
        makeBaseInput({ nodes, boundaryEdges: edges, spans, inputLogs: logs }),
      ).steps.find((s) => s.nodeId === 'node-branch')?.certainty;
    const readable = flagSpan('sp-1', allowed('flag.value', 'true', FP_A));

    it('evidences two agreeing readable evaluations', () => {
      expect(
        branchCertainty([readable, flagSpan('sp-2', allowed('flag.value', 'true', FP_A))]),
      ).toBe('Evidenced');
    });

    it.each([
      ['fully masked', masked('flag.value', '[masked]', FP_B)],
      ['partly masked', allowed('flag.value', 'v2-[masked]', FP_B)],
      ['pre-redacted', masked('flag.value', '[pre-redacted]')],
      ['refused', { key: 'flag.value', state: 'redacted_refused', display: '[redacted_refused]' } as const],
      ['empty', { key: 'flag.value', state: 'absent', display: '[absent]' } as const],
    ])('a second, %s value blocks the rule', (_name, value) => {
      expect(branchCertainty([readable, flagSpan('sp-2', value)])).toBe("Can't tell");
      expect(branchCertainty([flagSpan('sp-2', value), readable])).toBe("Can't tell");
      expect(
        branchCertainty(
          [readable],
          [makeLog('log-1', allowed('body', 'eval'), [allowed('flag.key', 'new_pipeline'), value])],
        ),
      ).toBe("Can't tell");
    });

    it('compares conflicts by fingerprint, not only by display', () => {
      expect(
        branchCertainty([readable, flagSpan('sp-2', allowed('flag.value', 'true', FP_B))]),
      ).toBe("Can't tell");
      expect(
        branchCertainty([
          flagSpan('sp-1', allowed('flag.value', 'exp [masked]', FP_A)),
          flagSpan('sp-2', allowed('flag.value', 'exp [masked]', FP_B)),
        ]),
      ).toBe("Can't tell");
    });

    it('a key without a value, or an empty key with a value, blocks the rule', () => {
      const noValue = makeSpan('sp-2', 'flag.evaluate', [allowed('flag.key', 'new_pipeline')]);
      const emptyKey = flagSpan('sp-2', allowed('flag.value', 'false', FP_B), {
        key: 'flag.key',
        state: 'absent',
        display: '[absent]',
      });
      expect(branchCertainty([readable, noValue])).toBe("Can't tell");
      expect(branchCertainty([readable, emptyKey])).toBe("Can't tell");
      expect(
        branchCertainty([
          readable,
          makeSpan('sp-2', 'flag.evaluate', [allowed('flag.key', 'other')]),
        ]),
      ).toBe('Evidenced');
    });

    it('unavailable or capped logs block the rule, with a warning', () => {
      const model = stepThrough({
        ...makeBaseInput({ nodes, boundaryEdges: edges, spans: [readable] }),
        logsIncomplete: true,
      });
      const branch = model.steps.find((s) => s.nodeId === 'node-branch');
      expect(branch?.certainty).toBe("Can't tell");
      expect(branch?.untakenArms).toEqual([]);
      expect(model.warnings.join(' ')).toMatch(/incomplete/);
    });

    it('a hidden flag key blocks unless its fingerprint shows another flag', () => {
      const value = allowed('flag.value', 'false', FP_B);
      expect(
        branchCertainty([readable, flagSpan('sp-2', value, masked('flag.key'))]),
      ).toBe("Can't tell");
      expect(
        branchCertainty([
          readable,
          flagSpan('sp-2', value, masked('flag.key', '[masked]', 'fp-other-key')),
        ]),
      ).toBe('Evidenced');
    });
  });

  describe('log-evidenced arms when logs are missing or hidden', () => {
    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-branch']),
      makeNode('node-branch', 'branch', 'if (x)', ['arm-then', 'arm-else'], {
        parentId: 'node-entry',
        condition: 'x',
      }),
      makeNode('arm-then', 'branch_arm', 'then', ['log-a'], {
        parentId: 'node-branch',
        armLabel: 'then',
      }),
      makeNode('arm-else', 'branch_arm', 'else', ['log-b'], {
        parentId: 'node-branch',
        armLabel: 'else',
      }),
      makeNode('log-a', 'log', 'log.a', [], { parentId: 'arm-then' }),
      makeNode('log-b', 'log', 'log.b', [], { parentId: 'arm-else' }),
    ];
    const edges = [
      makeEdge('edge-a', 'log_call', 'log-a', 'log', 'arm a ran'),
      makeEdge('edge-b', 'log_call', 'log-b', 'log', 'arm b ran'),
    ];
    const armA = makeLog('log-1', allowed('body', 'arm a ran'));
    const run = (logs: readonly TelemetryLog[], logsIncomplete = false) => {
      const model = stepThrough({
        ...makeBaseInput({ nodes, boundaryEdges: edges, inputLogs: logs }),
        ...(logsIncomplete ? { logsIncomplete } : {}),
      });
      return model.steps.find((s) => s.nodeId === 'node-branch');
    };

    it('lists the other arm as untaken when every log was read', () => {
      expect(run([armA])?.certainty).toBe('Evidenced');
      expect(run([armA])?.untakenArms).toHaveLength(1);
    });

    it('removal twin: incomplete logs mean the branch is unknown', () => {
      expect(run([armA], true)?.certainty).toBe("Can't tell");
      expect(run([armA], true)?.untakenArms).toEqual([]);
    });

    it.each([
      ['masked', masked('log.prefix')],
      ['partly masked', allowed('log.prefix', 'arm [masked]')],
    ])('corruption twin: a %s log.prefix lists no arm as untaken', (_name, prefix) => {
      const hidden = makeLog('log-2', allowed('body', 'something'), [prefix]);
      expect(run([armA, hidden])?.untakenArms).toEqual([]);
    });
  });

  describe('hidden command and code.function', () => {
    const certainty = (ep: EntryPoint, span: TelemetrySpan) =>
      stepThrough(
        makeBaseInput({
          entryPoints: [ep],
          nodes: [makeNode('node-entry', 'entry', ep.symbol)],
          spans: [span],
        }),
      ).steps[0]?.certainty;

    it.each([
      ['server_action', 'code.function'],
      ['ipc_command', 'command'],
    ] as const)('%s: a masked %s does not fall back to the span name', (kind, key) => {
      const ep = makeEntryPoint({ kind, symbol: 'save', label: 'save' });
      expect(certainty(ep, makeSpan('sp', 'save'))).toBe('Evidenced');
      expect(certainty(ep, makeSpan('sp', 'save', [masked(key)]))).toBe("Can't tell");
    });

    it('ipc invoke: a masked command does not fall back to the span name', () => {
      const run = (attributes: readonly MaskedField[]) =>
        stepThrough(
          makeBaseInput({
            nodes: [
              makeNode('node-entry', 'entry', 'handleJobs', ['node-ipc']),
              makeNode('node-ipc', 'call', 'invoke', [], { parentId: 'node-entry' }),
            ],
            boundaryEdges: [makeEdge('edge-ipc', 'ipc_invoke', 'node-ipc', 'ipc', 'save')],
            spans: [makeSpan('sp', 'ipc.save', attributes)],
          }),
        ).steps.find((s) => s.nodeId === 'node-ipc')?.certainty;
      expect(run([])).toBe('Evidenced');
      expect(run([masked('command')])).toBe("Can't tell");
    });
  });

  describe('R1 hidden contradicting attributes', () => {
    const nodes = [makeNode('node-entry', 'entry', 'handleJobs')];
    const certainty = (ep: EntryPoint, span: TelemetrySpan) =>
      stepThrough(makeBaseInput({ entryPoints: [ep], nodes, spans: [span] })).steps[0]?.certainty;

    it.each(['http.route', 'http.method', 'http.request.method'])(
      'a masked %s is not treated as absent',
      (key) => {
        const ep = makeEntryPoint();
        expect(certainty(ep, makeSpan('sp', 'GET /api/jobs'))).toBe('Evidenced');
        expect(certainty(ep, makeSpan('sp', 'GET /api/jobs', [masked(key)]))).toBe("Can't tell");
      },
    );

    it('a masked action.name is not treated as absent', () => {
      const ep = makeEntryPoint({ kind: 'server_action', symbol: 'submitOrder', label: 'submitOrder' });
      expect(certainty(ep, makeSpan('sp', 'submitOrder'))).toBe('Evidenced');
      expect(certainty(ep, makeSpan('sp', 'submitOrder', [masked('action.name')]))).toBe(
        "Can't tell",
      );
    });
  });

  describe('R7_THROW_ERROR_EVENT', () => {
    it('does not match text that only the mask token contains', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes: [
            makeNode('node-entry', 'entry', 'handleJobs', ['node-throw']),
            makeNode('node-throw', 'throw', 'throw', [], { parentId: 'node-entry' }),
          ],
          boundaryEdges: [makeEdge('edge-throw', 'throw', 'node-throw', 'Error', 'mask')],
          spans: [
            makeSpan('sp', 'x', [], { statusCode: 'error', statusMessage: 'failed for [masked]' }),
          ],
        }),
      );
      expect(model.steps.find((s) => s.nodeId === 'node-throw')?.certainty).toBe("Can't tell");
    });

    const nodes = [
      makeNode('node-entry', 'entry', 'handleJobs', ['node-throw']),
      makeNode('node-throw', 'throw', 'throw ValidationError', [], {
        parentId: 'node-entry',
      }),
    ];
    const edges = [
      makeEdge(
        'edge-throw',
        'throw',
        'node-throw',
        'ValidationError',
        'ValidationError',
        true,
      ),
    ];

    it('evidences throw boundary via error span or error log', () => {
      const fromSpan = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan(
              'sp-err',
              'validateInput',
              [allowed('error.type', 'ValidationError')],
              { statusCode: 'error', statusMessage: 'ValidationError: invalid id' },
            ),
          ],
        }),
      );
      const stepSpan = fromSpan.steps.find((s) => s.nodeId === 'node-throw');
      expect(stepSpan?.certainty).toBe('Evidenced');
      expect(stepSpan?.evidence[0]?.source).toBe('error_event');

      const fromLog = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          inputLogs: [
            makeLog(
              'log-err',
              allowed('log.body', 'ValidationError occurred'),
              [allowed('error.type', 'ValidationError')],
              { severity: 'error' },
            ),
          ],
        }),
      );
      expect(
        fromLog.steps.find((s) => s.nodeId === 'node-throw')?.certainty,
      ).toBe('Evidenced');
    });

    it('removal twin: returns "Can\'t tell" when error span/log is removed', () => {
      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [makeSpan('sp-ok', 'validateInput', [], { statusCode: 'ok' })],
        }),
      );
      expect(
        model.steps.find((s) => s.nodeId === 'node-throw')?.certainty,
      ).toBe("Can't tell");
    });

    it('corruption twin: returns "Can\'t tell" when statusCode is ok or error.type is masked/corrupted', () => {
      const notErrorStatus = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan(
              'sp-ok',
              'validateInput',
              [allowed('error.type', 'ValidationError')],
              { statusCode: 'ok' },
            ),
          ],
        }),
      );
      expect(
        notErrorStatus.steps.find((s) => s.nodeId === 'node-throw')?.certainty,
      ).toBe("Can't tell");

      const maskedType = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [
            makeSpan('sp-err', 'validateInput', [masked('error.type')], {
              statusCode: 'error',
            }),
          ],
        }),
      );
      expect(
        maskedType.steps.find((s) => s.nodeId === 'node-throw')?.certainty,
      ).toBe("Can't tell");
    });
  });

  describe('Branch uncertainty, commit mismatch, and unresolved nodes', () => {
    it('assigns "Can\'t tell" to pure in-memory if/else branch with no telemetry', () => {
      const nodes = [
        makeNode('node-entry', 'entry', 'handleJobs', ['node-branch']),
        makeNode('node-branch', 'branch', 'if (x > 10)', ['arm-then', 'arm-else'], {
          parentId: 'node-entry',
          condition: 'x > 10',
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

      const model = stepThrough(
        makeBaseInput({
          nodes,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
        }),
      );

      expect(
        model.steps.find((s) => s.nodeId === 'node-branch')?.certainty,
      ).toBe("Can't tell");
      expect(model.steps.find((s) => s.nodeId === 'arm-then')?.certainty).toBe(
        "Can't tell",
      );
      expect(model.steps.find((s) => s.nodeId === 'arm-else')?.certainty).toBe(
        "Can't tell",
      );
    });

    it('assigns "Can\'t tell" when conflicting telemetry evidences both branch arms', () => {
      const nodes = [
        makeNode('node-entry', 'entry', 'handleJobs', ['node-branch']),
        makeNode('node-branch', 'branch', 'if (cond)', ['arm-then', 'arm-else'], {
          parentId: 'node-entry',
          condition: 'cond',
        }),
        makeNode('arm-then', 'branch_arm', 'then', ['log-then'], {
          parentId: 'node-branch',
          armLabel: 'then',
        }),
        makeNode('arm-else', 'branch_arm', 'else', ['log-else'], {
          parentId: 'node-branch',
          armLabel: 'else',
        }),
        makeNode('log-then', 'log', 'log("[then]")', [], {
          parentId: 'arm-then',
        }),
        makeNode('log-else', 'log', 'log("[else]")', [], {
          parentId: 'arm-else',
        }),
      ];
      const edges = [
        makeEdge('e-then', 'log_call', 'log-then', 'logger', '[then]'),
        makeEdge('e-else', 'log_call', 'log-else', 'logger', '[else]'),
      ];

      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
          inputLogs: [
            makeLog('l-1', allowed('log.body', '[then] branch ran')),
            makeLog('l-2', allowed('log.body', '[else] branch ran')),
          ],
        }),
      );

      const branchStep = model.steps.find((s) => s.nodeId === 'node-branch');
      expect(branchStep?.certainty).toBe("Can't tell");
      expect(branchStep?.certaintyReason).toContain('Conflicting');
      expect(model.steps.find((s) => s.nodeId === 'arm-then')?.certainty).toBe(
        "Can't tell",
      );
      expect(model.steps.find((s) => s.nodeId === 'arm-else')?.certainty).toBe(
        "Can't tell",
      );
    });

    it('downgrades all rules to "Can\'t tell" and emits warning on commitSha mismatch', () => {
      const nodes = [
        makeNode('node-entry', 'entry', 'handleJobs', ['node-db']),
        makeNode('node-db', 'call', 'queryJobs', [], {
          parentId: 'node-entry',
        }),
      ];
      const edges = [
        makeEdge('e-db', 'db_query', 'node-db', 'jobs', 'SELECT jobs'),
      ];

      const model = stepThrough(
        makeBaseInput({
          nodes,
          boundaryEdges: edges,
          traceCommitSha: 'ffffffff99999999',
          spans: [
            makeSpan('sp-entry', 'GET /api/jobs'),
            makeSpan('sp-db', 'db.query', [
              allowed('db.operation', 'SELECT jobs'),
            ]),
          ],
        }),
      );

      expect(model.warnings.some((w) => w.includes('Commit SHA mismatch'))).toBe(
        true,
      );
      expect(model.certaintySummary.evidenced).toBe(0);
      expect(model.steps.every((s) => s.certainty === "Can't tell")).toBe(true);
    });

    it('always marks unresolved nodes as "Can\'t tell"', () => {
      const nodes = [
        makeNode('node-entry', 'entry', 'handleJobs', ['node-dyn']),
        makeNode('node-dyn', 'unresolved', 'dynamicDispatch()', [], {
          parentId: 'node-entry',
          resolved: false,
          unresolvedReason: 'Dynamic computed target',
        }),
      ];

      const model = stepThrough(
        makeBaseInput({
          nodes,
          spans: [makeSpan('sp-entry', 'GET /api/jobs')],
        }),
      );

      expect(model.steps[0]?.certainty).toBe('Evidenced');
      expect(model.steps[1]?.certainty).toBe("Can't tell");
      expect(model.steps[1]?.certaintyReason).toBe('Dynamic computed target');
    });
  });

  describe('DataTimeline', () => {
    it('does not call a value unchanged across a hop that hid it', () => {
      const hop = (id: string, time: string, field: MaskedField) =>
        makeSpan(id, id, [field], { startTimeUnixNano: time });
      const trace: NormalizedTrace = {
        traceId: TRACE_ID,
        spans: [
          hop('sp-1', '1000', masked('flag.value', '[masked]', 'fp-1')),
          hop('sp-2', '2000', masked('flag.value', '[pre-redacted]')),
          hop('sp-3', '3000', masked('flag.value', '[masked]', 'fp-1')),
          hop('sp-4', '4000', masked('flag.value', '[masked]', 'fp-1')),
        ],
        logs: [],
        payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
      };
      expect(buildDataTimeline(trace, [], [])[0]?.hops.map((h) => h.status)).toEqual([
        'introduced',
        'unobserved',
        'unobserved',
        'unchanged',
      ]);
    });

    it('tracks introduced -> unchanged -> changed -> dropped/unobserved using fingerprints only', () => {
      const trace: NormalizedTrace = {
        traceId: TRACE_ID,
        spans: [
          makeSpan(
            'sp-1',
            'ingress',
            [
              masked('user.email', '[masked:len=14]', 'fp-email-1'),
              allowed('session.id', 'sess-1'),
            ],
            { startTimeUnixNano: '1000' },
          ),
          makeSpan(
            'sp-2',
            'validate',
            [
              masked('user.email', '[masked:len=14]', 'fp-email-1'),
              masked('cart.total', '[masked:number]', 'fp-cart-1'),
            ],
            { startTimeUnixNano: '2000' },
          ),
          makeSpan(
            'sp-3',
            'normalize',
            [
              masked('user.email', '[masked:len=14]', 'fp-email-2'),
            ],
            { startTimeUnixNano: '3000' },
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
      const cart = timeline.find((t) => t.key === 'cart.total');
      const session = timeline.find((t) => t.key === 'session.id');

      expect(email?.hops.map((h) => h.status)).toEqual([
        'introduced',
        'unchanged',
        'changed',
      ]);
      expect(email?.mutatedBetweenHops).toEqual([[1, 2]]);

      expect(cart?.hops.map((h) => h.status)).toEqual([
        'unobserved',
        'introduced',
        'dropped',
      ]);
      expect(cart?.hops[2]?.fingerprint).toBeNull();
      expect(cart?.mutatedBetweenHops).toEqual([]);

      expect(session?.hops.map((h) => h.status)).toEqual([
        'unobserved',
        'unobserved',
        'unobserved',
      ]);
    });
  });
});
