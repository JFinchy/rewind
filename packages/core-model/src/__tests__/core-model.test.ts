import { describe, expect, it } from 'vitest';
import {
  BOUNDARY_EDGE_KINDS,
  ENTRY_POINT_KINDS,
  JSON_SCHEMAS,
  SCHEMA_VERSION,
  validateBoundaryEdge,
  validateCodeMap,
  validateEntryPoint,
  validateHistoryLedger,
  validateStepModel,
  validateVisualStage,
  type BoundaryEdge,
  type CodeMap,
  type EntryPoint,
  type HistoryLedger,
  type StepModel,
  type VisualStage,
} from '../index.js';

function buildEntryPointsFixture(): readonly EntryPoint[] {
  return [
    {
      id: 'ep-http',
      kind: 'http_route',
      symbol: 'handleOrderPost',
      label: 'POST /api/orders',
      file: 'src/routes/orders.ts',
      line: 12,
      endLine: 48,
      commitSha: 'abc123def456',
      astHash: 'ast-ep-http',
      language: 'typescript',
      metadata: { method: 'POST', route: '/api/orders' },
    },
    {
      id: 'ep-action',
      kind: 'server_action',
      symbol: 'submitOrderAction',
      label: 'submitOrderAction',
      file: 'src/actions/submit-order.ts',
      line: 8,
      commitSha: 'abc123def456',
      astHash: 'ast-ep-action',
      language: 'typescript',
    },
    {
      id: 'ep-gql',
      kind: 'graphql_resolver',
      symbol: 'Mutation.createOrder',
      label: 'Mutation.createOrder',
      file: 'src/schema/order-resolvers.ts',
      line: 25,
      commitSha: 'abc123def456',
      astHash: 'ast-ep-gql',
      language: 'typescript',
    },
    {
      id: 'ep-ipc',
      kind: 'ipc_command',
      symbol: 'dispatch_order_job',
      label: 'ipc://dispatch_order_job',
      file: 'native/src/commands.rs',
      line: 40,
      commitSha: 'abc123def456',
      astHash: 'ast-ep-ipc',
      language: 'rust',
    },
    {
      id: 'ep-ui',
      kind: 'ui_trigger',
      symbol: 'onCheckoutClick',
      label: 'CheckoutSubmitButton.onClick',
      file: 'src/views/checkout-panel.ts',
      line: 63,
      commitSha: 'abc123def456',
      astHash: 'ast-ep-ui',
      language: 'typescript',
    },
  ];
}

function buildBoundaryEdgesFixture(): readonly BoundaryEdge[] {
  return [
    {
      id: 'edge-http',
      kind: 'http_egress',
      sourceNodeId: 'node-call-billing',
      target: 'https://billing.internal/charge',
      staticKey: 'billing.charge',
      resolved: true,
      location: { file: 'src/services/billing.ts', line: 19, column: 11 },
      metadata: { method: 'POST' },
    },
    {
      id: 'edge-db',
      kind: 'db_query',
      sourceNodeId: 'node-db-insert',
      target: 'orders.insert',
      staticKey: 'orders.insert',
      resolved: true,
      location: { file: 'src/repositories/orders.ts', line: 34 },
    },
    {
      id: 'edge-ipc',
      kind: 'ipc_invoke',
      sourceNodeId: 'node-ipc-worker',
      target: 'dispatch_order_job',
      staticKey: 'dispatch_order_job',
      resolved: true,
      location: { file: 'src/views/checkout-panel.ts', line: 70 },
    },
    {
      id: 'edge-flag',
      kind: 'feature_flag',
      sourceNodeId: 'node-flag-fast-path',
      target: 'flags.evaluate',
      staticKey: 'fast_checkout_v2',
      resolved: true,
      location: { file: 'src/routes/orders.ts', line: 22 },
    },
    {
      id: 'edge-log',
      kind: 'log_call',
      sourceNodeId: 'node-log-accepted',
      target: 'logger.info',
      staticKey: 'order.accepted',
      resolved: true,
      location: { file: 'src/routes/orders.ts', line: 41 },
    },
    {
      id: 'edge-throw',
      kind: 'throw',
      sourceNodeId: 'node-throw-invalid',
      target: 'ValidationError',
      staticKey: null,
      resolved: false,
      unresolvedReason: 'Dynamic error message constructor',
      location: { file: 'src/routes/orders.ts', line: 28 },
    },
  ];
}

function buildCodeMapFixture(): CodeMap {
  const entryPoints = buildEntryPointsFixture();
  const boundaryEdges = buildBoundaryEdgesFixture();
  return {
    manifest: {
      schemaVersion: SCHEMA_VERSION,
      appId: 'commerce-core',
      commitSha: 'abc123def456',
      compilerVersion: '5.9.3',
      contentHash: 'sha256-code-map-fixture',
      languages: ['typescript', 'rust'],
      sourceFileCount: 6,
    },
    entryPoints,
    nodes: [
      {
        id: 'node-entry',
        kind: 'entry',
        symbol: 'handleOrderPost',
        location: { file: 'src/routes/orders.ts', line: 12, endLine: 48 },
        astHash: 'ast-node-entry',
        parentId: null,
        childrenIds: ['node-flag-fast-path', 'node-db-insert'],
        resolved: true,
      },
      {
        id: 'node-flag-fast-path',
        kind: 'flag',
        symbol: 'isFastCheckoutEnabled',
        location: { file: 'src/routes/orders.ts', line: 22 },
        astHash: 'ast-node-flag',
        parentId: 'node-entry',
        childrenIds: ['node-arm-then', 'node-arm-else'],
        condition: 'flags.get("fast_checkout_v2") === true',
        resolved: true,
      },
      {
        id: 'node-arm-then',
        kind: 'branch_arm',
        symbol: 'thenArm',
        location: { file: 'src/routes/orders.ts', line: 23, endLine: 30 },
        astHash: 'ast-arm-then',
        parentId: 'node-flag-fast-path',
        childrenIds: ['node-call-billing'],
        armLabel: 'then',
        foldable: true,
        resolved: true,
      },
      {
        id: 'node-arm-else',
        kind: 'branch_arm',
        symbol: 'elseArm',
        location: { file: 'src/routes/orders.ts', line: 31, endLine: 36 },
        astHash: 'ast-arm-else',
        parentId: 'node-flag-fast-path',
        childrenIds: ['node-throw-invalid'],
        armLabel: 'else',
        resolved: true,
      },
      {
        id: 'node-call-billing',
        kind: 'call',
        symbol: 'chargeCustomer',
        location: { file: 'src/services/billing.ts', line: 19 },
        astHash: 'ast-call-billing',
        parentId: 'node-arm-then',
        childrenIds: [],
        resolved: true,
      },
      {
        id: 'node-db-insert',
        kind: 'call',
        symbol: 'insertOrderRecord',
        location: { file: 'src/repositories/orders.ts', line: 34 },
        astHash: 'ast-db-insert',
        parentId: 'node-entry',
        childrenIds: [],
        resolved: true,
      },
      {
        id: 'node-throw-invalid',
        kind: 'throw',
        symbol: 'throwValidationError',
        location: { file: 'src/routes/orders.ts', line: 28 },
        astHash: 'ast-throw-invalid',
        parentId: 'node-arm-else',
        childrenIds: [],
        resolved: false,
        unresolvedReason: 'Dynamic error construction',
      },
    ],
    boundaryEdges,
  };
}

function buildStepModelFixture(): StepModel {
  const edges = buildBoundaryEdgesFixture();
  return {
    schemaVersion: SCHEMA_VERSION,
    traceId: 'trace-001',
    commitSha: 'abc123def456',
    entryPointId: 'ep-http',
    certaintySummary: {
      evidenced: 1,
      inferred: 1,
      cantTell: 1,
    },
    steps: [
      {
        stepId: 'step-1',
        stepNumber: 1,
        nodeId: 'node-entry',
        kind: 'entry',
        symbol: 'handleOrderPost',
        location: { file: 'src/routes/orders.ts', line: 12 },
        depth: 0,
        certainty: 'Evidenced',
        certaintyReason: 'Matched root HTTP span and structured entry log',
        evidence: [
          {
            id: 'ev-1',
            source: 'span',
            sourceRef: 'span-root-1',
            summary: 'HTTP POST /api/orders span completed with status ok',
            matchedFields: [
              {
                key: 'http.method',
                state: 'allowed',
                display: 'POST',
              },
              {
                key: 'customer.email',
                state: 'masked',
                display: '[masked:string:len=19]',
                fingerprint: 'hmac-v1-a1b2c3',
              },
            ],
          },
        ],
        untakenArms: [],
        boundaryEdges: [edges[1]!],
        durationMs: 14.2,
      },
      {
        stepId: 'step-2',
        stepNumber: 2,
        nodeId: 'node-flag-fast-path',
        kind: 'flag',
        symbol: 'isFastCheckoutEnabled',
        location: { file: 'src/routes/orders.ts', line: 22 },
        depth: 1,
        certainty: 'Inferred',
        certaintyReason: 'Downstream billing span observed inside then-arm',
        evidence: [
          {
            id: 'ev-2',
            source: 'flag_evaluation',
            sourceRef: 'span-flag-1',
            summary: 'Flag fast_checkout_v2 evaluated',
            matchedFields: [
              {
                key: 'flag.key',
                state: 'allowed',
                display: 'fast_checkout_v2',
              },
            ],
          },
        ],
        untakenArms: [
          {
            nodeId: 'node-arm-else',
            label: 'else',
            location: { file: 'src/routes/orders.ts', line: 31 },
            flipCondition: 'fast_checkout_v2 === false',
            flagKey: 'fast_checkout_v2',
            reason: 'Flag evaluated true in trace',
          },
        ],
        boundaryEdges: [edges[3]!],
        foldedPseudocode: 'evaluate fast_checkout_v2 and route to billing',
      },
      {
        stepId: 'step-3',
        stepNumber: 3,
        nodeId: 'node-throw-invalid',
        kind: 'throw',
        symbol: 'throwValidationError',
        location: { file: 'src/routes/orders.ts', line: 28 },
        depth: 2,
        certainty: "Can't tell",
        certaintyReason: 'No span or log recorded for internal guard evaluation',
        evidence: [],
        untakenArms: [],
        boundaryEdges: [],
      },
    ],
    dataTimeline: [
      {
        key: 'order.total_cents',
        hops: [
          {
            hopIndex: 0,
            stepId: 'step-1',
            label: 'Ingress',
            fingerprint: 'fp-1000',
            status: 'introduced',
            maskedValue: {
              key: 'order.total_cents',
              state: 'masked',
              display: '[masked:number]',
              fingerprint: 'fp-1000',
            },
          },
          {
            hopIndex: 1,
            stepId: 'step-2',
            label: 'Billing',
            fingerprint: 'fp-1200',
            status: 'changed',
            maskedValue: {
              key: 'order.total_cents',
              state: 'masked',
              display: '[masked:number]',
              fingerprint: 'fp-1200',
            },
          },
        ],
        mutatedBetweenHops: [[0, 1]],
      },
    ],
    warnings: [],
  };
}

function buildHistoryLedgerFixture(): HistoryLedger {
  return {
    schemaVersion: SCHEMA_VERSION,
    appId: 'commerce-core',
    entryPointId: 'ep-http',
    headCommitSha: 'abc123def456',
    baseCommitSha: '000111222333',
    entries: [
      {
        commitSha: 'abc123def456',
        parentSha: '999888777666',
        isMergeCommit: true,
        tier: 'changed_path',
        title: 'Merge pull request #42: enable fast checkout billing branch',
        authorDateIso: '2026-11-10T14:22:00Z',
        prNumber: 42,
        prWhy: 'Reduce checkout latency for eligible orders',
        touchedNodeIds: ['node-flag-fast-path', 'node-call-billing'],
        touchedFiles: ['src/routes/orders.ts', 'src/services/billing.ts'],
        addedBranches: 2,
        removedBranches: 0,
        addedBoundaryEdges: 1,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '999888777666',
        parentSha: '444555666777',
        isMergeCommit: false,
        tier: 'edited_logic',
        title: 'Normalize currency rounding inside order handler',
        authorDateIso: '2026-11-09T11:05:00Z',
        touchedNodeIds: ['node-entry'],
        touchedFiles: ['src/routes/orders.ts'],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 0,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '444555666777',
        parentSha: '000111222333',
        isMergeCommit: false,
        tier: 'outside_path',
        title: 'Update README setup instructions',
        authorDateIso: '2026-11-08T09:00:00Z',
        touchedNodeIds: [],
        touchedFiles: ['README.md'],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 0,
        removedBoundaryEdges: 0,
      },
    ],
    tierCounts: {
      changedPath: 1,
      editedLogic: 1,
      outsidePath: 1,
    },
  };
}

function buildVisualStageFixture(): VisualStage {
  return {
    schemaVersion: SCHEMA_VERSION,
    commitSha: 'abc123def456',
    entryPointId: 'ep-http',
    availableModes: ['architecture', 'ui_verification', 'state_machine'],
    steps: [
      {
        stepNumber: 1,
        executionStepId: 'step-1',
        caption: 'Client submits order payload to HTTP gateway',
        activeArchitectureNodeIds: ['arch-caller', 'arch-gateway'],
        activeArchitectureEdgeIds: ['arch-edge-submit'],
        uiFrameId: 'frame-1',
        activeState: 'validating',
        transitionId: 'tr-submit',
      },
    ],
    architecture: {
      nodes: [
        { id: 'arch-caller', kind: 'caller', label: 'Web Client' },
        {
          id: 'arch-gateway',
          kind: 'gateway',
          label: 'Orders API',
          sublabel: 'POST /api/orders',
        },
        { id: 'arch-db', kind: 'datastore', label: 'Orders DB' },
      ],
      edges: [
        {
          id: 'arch-edge-submit',
          fromNodeId: 'arch-caller',
          toNodeId: 'arch-gateway',
          label: 'POST /api/orders',
          kind: 'http_egress',
        },
        {
          id: 'arch-edge-persist',
          fromNodeId: 'arch-gateway',
          toNodeId: 'arch-db',
          label: 'orders.insert',
          kind: 'db_query',
        },
      ],
    },
    uiFrames: [
      {
        frameId: 'frame-1',
        timestampOffsetMs: 120,
        label: 'Checkout submitted',
        screenshotRef: 'frames/frame-1.png',
        viewport: { width: 1280, height: 800 },
        webVitals: { lcpMs: 850, inpMs: 42, cls: 0.01, ttfbMs: 95 },
      },
    ],
    stateMachine: {
      initialState: 'idle',
      states: ['idle', 'validating', 'accepted'],
      transitions: [
        {
          id: 'tr-submit',
          fromState: 'idle',
          toState: 'validating',
          event: 'SUBMIT_ORDER',
          guard: 'cart.items.length > 0',
        },
      ],
    },
    safetyProperties: [
      {
        id: 'prop-1',
        statement: 'Order insert happens only after billing check succeeds',
        status: 'verified',
        relatedStepNumbers: [1, 2],
        evidenceRefs: ['ev-1', 'ev-2'],
      },
      {
        id: 'prop-2',
        statement: 'Internal guard throw branch remained unexecuted',
        status: "Can't tell",
        relatedStepNumbers: [3],
        evidenceRefs: [],
      },
    ],
  };
}

describe('core-model contracts and validators', () => {
  it('validates all 5 EntryPointKind fixtures', () => {
    const entries = buildEntryPointsFixture();
    expect(entries.map((e) => e.kind)).toEqual([...ENTRY_POINT_KINDS]);
    for (const entry of entries) {
      const result = validateEntryPoint(entry);
      expect(result.ok).toBe(true);
    }
  });

  it('validates all 6 BoundaryEdgeKind fixtures', () => {
    const edges = buildBoundaryEdgesFixture();
    expect(edges.map((e) => e.kind)).toEqual([...BOUNDARY_EDGE_KINDS]);
    for (const edge of edges) {
      const result = validateBoundaryEdge(edge);
      expect(result.ok).toBe(true);
    }
  });

  it('validates complete CodeMap, StepModel, HistoryLedger, and VisualStage fixtures', () => {
    expect(validateCodeMap(buildCodeMapFixture()).ok).toBe(true);
    expect(validateStepModel(buildStepModelFixture()).ok).toBe(true);
    expect(validateHistoryLedger(buildHistoryLedgerFixture()).ok).toBe(true);
    expect(validateVisualStage(buildVisualStageFixture()).ok).toBe(true);
  });

  it('rejects invalid EntryPointKind and BoundaryEdgeKind', () => {
    const badEntry = { ...buildEntryPointsFixture()[0]!, kind: 'cron_job' };
    const entryRes = validateEntryPoint(badEntry);
    expect(entryRes.ok).toBe(false);

    const badEdge = { ...buildBoundaryEdgesFixture()[0]!, kind: 'ws_push' };
    const edgeRes = validateBoundaryEdge(badEdge);
    expect(edgeRes.ok).toBe(false);
  });

  it('rejects invalid Certainty, missing fields, and mismatched certaintySummary', () => {
    const valid = buildStepModelFixture();

    const invalidCertainty = {
      ...valid,
      steps: [
        { ...valid.steps[0]!, certainty: 'Guessed' },
        valid.steps[1]!,
        valid.steps[2]!,
      ],
    };
    expect(validateStepModel(invalidCertainty).ok).toBe(false);

    const mismatchedSummary = {
      ...valid,
      certaintySummary: { evidenced: 2, inferred: 1, cantTell: 0 },
    };
    const mismatchRes = validateStepModel(mismatchedSummary);
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.errors.some((e) => e.path.includes('certaintySummary'))).toBe(
        true,
      );
    }

    const { traceId: _removed, ...missingTraceId } = valid;
    expect(validateStepModel(missingTraceId).ok).toBe(false);
  });

  it('rejects invalid HistoryTier and mismatched tierCounts', () => {
    const valid = buildHistoryLedgerFixture();

    const invalidTier = {
      ...valid,
      entries: [
        { ...valid.entries[0]!, tier: 'unrelated' },
        valid.entries[1]!,
        valid.entries[2]!,
      ],
    };
    expect(validateHistoryLedger(invalidTier).ok).toBe(false);

    const mismatchedCounts = {
      ...valid,
      tierCounts: { changedPath: 3, editedLogic: 0, outsidePath: 0 },
    };
    const mismatchRes = validateHistoryLedger(mismatchedCounts);
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.errors.some((e) => e.path.includes('tierCounts'))).toBe(
        true,
      );
    }
  });

  it('exposes all 6 Draft 2020-12 JSON Schemas in JSON_SCHEMAS', () => {
    const schemaKeys = Object.keys(JSON_SCHEMAS).sort();
    expect(schemaKeys).toEqual([
      'BoundaryEdge',
      'CodeMap',
      'EntryPoint',
      'HistoryLedger',
      'StepModel',
      'VisualStage',
    ]);

    for (const schema of Object.values(JSON_SCHEMAS)) {
      expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(schema.type).toBe('object');
      expect(schema.required.length).toBeGreaterThan(0);
    }
  });

  it('rejects unknown keys on MaskedField (rawValue) and CodeMap (buildTime)', () => {
    const stepModel = buildStepModelFixture();
    const leakedStepModel = {
      ...stepModel,
      steps: [
        {
          ...stepModel.steps[0]!,
          evidence: [
            {
              ...stepModel.steps[0]!.evidence[0]!,
              matchedFields: [
                {
                  key: 'customer.email',
                  state: 'masked',
                  display: '[masked:string:len=19]',
                  rawValue: 'alice@example.com',
                },
              ],
            },
          ],
        },
        stepModel.steps[1]!,
        stepModel.steps[2]!,
      ],
    };
    const leakedRes = validateStepModel(leakedStepModel);
    expect(leakedRes.ok).toBe(false);
    if (!leakedRes.ok) {
      expect(
        leakedRes.errors.some((e) => e.path.endsWith('.rawValue')),
      ).toBe(true);
    }

    const codeMapWithExtra = {
      ...buildCodeMapFixture(),
      buildTime: '12ms',
    };
    const codeMapRes = validateCodeMap(codeMapWithExtra);
    expect(codeMapRes.ok).toBe(false);
    if (!codeMapRes.ok) {
      expect(
        codeMapRes.errors.some((e) => e.path === '$.buildTime'),
      ).toBe(true);
    }
  });

  it('rejects SourceLocation with endLine < line and invalid nullable parent references', () => {
    const badLocationEdge = {
      ...buildBoundaryEdgesFixture()[0]!,
      location: { file: 'src/services/billing.ts', line: 25, endLine: 10 },
    };
    const locRes = validateBoundaryEdge(badLocationEdge);
    expect(locRes.ok).toBe(false);
    if (!locRes.ok) {
      expect(locRes.errors.some((e) => e.path.endsWith('.endLine'))).toBe(true);
    }

    const codeMap = buildCodeMapFixture();
    const badParentIdMap = {
      ...codeMap,
      nodes: [
        { ...codeMap.nodes[0]!, parentId: '' },
        ...codeMap.nodes.slice(1),
      ],
    };
    expect(validateCodeMap(badParentIdMap).ok).toBe(false);

    const ledger = buildHistoryLedgerFixture();
    const badMergeLedger = {
      ...ledger,
      entries: [
        { ...ledger.entries[0]!, parentSha: null, isMergeCommit: true },
        ...ledger.entries.slice(1),
      ],
    };
    expect(validateHistoryLedger(badMergeLedger).ok).toBe(false);

    const emptyParentLedger = {
      ...ledger,
      entries: [
        { ...ledger.entries[0]!, parentSha: '' },
        ...ledger.entries.slice(1),
      ],
    };
    expect(validateHistoryLedger(emptyParentLedger).ok).toBe(false);

    const badEndLineEntry = {
      ...buildEntryPointsFixture()[0]!,
      line: 20,
      endLine: 10,
    };
    const epRes = validateEntryPoint(badEndLineEntry);
    expect(epRes.ok).toBe(false);
    if (!epRes.ok) {
      expect(epRes.errors.some((e) => e.path === '$.endLine')).toBe(true);
    }

    expect(
      (JSON_SCHEMAS.CodeMap.$defs?.['CodeNode'] as { properties: Record<string, unknown> })
        .properties['parentId'],
    ).toEqual({ anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] });
    expect(JSON_SCHEMAS.HistoryLedger.properties['baseCommitSha']).toEqual({
      anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
    });
    const entrySchemaProps = (
      JSON_SCHEMAS.HistoryLedger.properties['entries'] as {
        items: { properties: Record<string, unknown> };
      }
    ).items.properties;
    expect(entrySchemaProps['parentSha']).toEqual({
      anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
    });
  });
});
