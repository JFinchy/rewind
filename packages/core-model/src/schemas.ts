import { FACT_DISCLOSURES } from './investigate.js';
import {
  BRANCH_ARM_LABELS,
  CODE_NODE_KINDS,
} from './code-map.js';
import { HISTORY_TIERS } from './history-ledger.js';
import { MASK_STATES } from './masking.js';
import {
  BOUNDARY_EDGE_KINDS,
  ENTRY_POINT_KINDS,
  SCHEMA_VERSION,
} from './primitives.js';
import {
  CERTAINTY_VALUES,
  DATA_MUTATION_STATUSES,
  EVIDENCE_SOURCES,
} from './step-model.js';
import {
  ARCHITECTURE_NODE_KINDS,
  SAFETY_PROPERTY_STATUSES,
  VISUAL_STAGE_MODES,
} from './visual-stage.js';

/** Draft 2020-12 JSON Schema document contract. */
export interface JsonSchemaDocument {
  readonly $schema: 'https://json-schema.org/draft/2020-12/schema';
  readonly $id: string;
  readonly title: string;
  readonly type: 'object';
  readonly additionalProperties: boolean;
  readonly required: readonly string[];
  readonly properties: Readonly<Record<string, unknown>>;
  readonly $defs?: Readonly<Record<string, unknown>>;
}

const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema' as const;

const SOURCE_LOCATION_DEF = {
  type: 'object',
  additionalProperties: false,
  required: ['file', 'line'],
  properties: {
    file: { type: 'string', minLength: 1 },
    line: { type: 'integer', minimum: 1 },
    endLine: { type: 'integer', minimum: 1 },
    column: { type: 'integer', minimum: 1 },
    endColumn: { type: 'integer', minimum: 1 },
  },
} as const;

const STRING_RECORD_DEF = {
  type: 'object',
  additionalProperties: { type: 'string' },
} as const;

const MASKED_FIELD_DEF = {
  type: 'object',
  additionalProperties: false,
  required: ['key', 'state', 'display'],
  properties: {
    key: { type: 'string', minLength: 1 },
    state: { type: 'string', enum: [...MASK_STATES] },
    display: { type: 'string' },
    fingerprint: { type: 'string' },
  },
} as const;

const ENTRY_POINT_DEF = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'kind',
    'symbol',
    'label',
    'file',
    'line',
    'commitSha',
    'astHash',
    'language',
  ],
  properties: {
    id: { type: 'string', minLength: 1 },
    kind: { type: 'string', enum: [...ENTRY_POINT_KINDS] },
    symbol: { type: 'string', minLength: 1 },
    label: { type: 'string', minLength: 1 },
    file: { type: 'string', minLength: 1 },
    line: { type: 'integer', minimum: 1 },
    endLine: { type: 'integer', minimum: 1 },
    commitSha: { type: 'string', minLength: 1 },
    astHash: { type: 'string', minLength: 1 },
    language: { type: 'string', minLength: 1 },
    metadata: { $ref: '#/$defs/StringRecord' },
  },
} as const;

const BOUNDARY_EDGE_DEF = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'kind',
    'sourceNodeId',
    'target',
    'staticKey',
    'resolved',
    'location',
  ],
  properties: {
    id: { type: 'string', minLength: 1 },
    kind: { type: 'string', enum: [...BOUNDARY_EDGE_KINDS] },
    sourceNodeId: { type: 'string', minLength: 1 },
    target: { type: 'string' },
    staticKey: { type: ['string', 'null'] },
    resolved: { type: 'boolean' },
    unresolvedReason: { type: 'string' },
    location: { $ref: '#/$defs/SourceLocation' },
    metadata: { $ref: '#/$defs/StringRecord' },
  },
} as const;

const CODE_NODE_DEF = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'kind',
    'symbol',
    'location',
    'astHash',
    'parentId',
    'childrenIds',
    'resolved',
  ],
  properties: {
    id: { type: 'string', minLength: 1 },
    kind: { type: 'string', enum: [...CODE_NODE_KINDS] },
    symbol: { type: 'string', minLength: 1 },
    location: { $ref: '#/$defs/SourceLocation' },
    astHash: { type: 'string', minLength: 1 },
    parentId: { type: ['string', 'null'] },
    childrenIds: { type: 'array', items: { type: 'string', minLength: 1 } },
    condition: { type: 'string' },
    armLabel: { type: 'string', enum: [...BRANCH_ARM_LABELS] },
    foldable: { type: 'boolean' },
    resolved: { type: 'boolean' },
    unresolvedReason: { type: 'string' },
  },
} as const;

/** Draft 2020-12 JSON Schema for `EntryPoint`. */
export const ENTRY_POINT_SCHEMA: JsonSchemaDocument = {
  $schema: DRAFT_2020_12,
  $id: 'https://rewind.local/schemas/entry-point.schema.json',
  title: 'EntryPoint',
  type: 'object',
  additionalProperties: false,
  required: ENTRY_POINT_DEF.required,
  properties: ENTRY_POINT_DEF.properties,
  $defs: {
    StringRecord: STRING_RECORD_DEF,
  },
};

/** Draft 2020-12 JSON Schema for `BoundaryEdge`. */
export const BOUNDARY_EDGE_SCHEMA: JsonSchemaDocument = {
  $schema: DRAFT_2020_12,
  $id: 'https://rewind.local/schemas/boundary-edge.schema.json',
  title: 'BoundaryEdge',
  type: 'object',
  additionalProperties: false,
  required: BOUNDARY_EDGE_DEF.required,
  properties: BOUNDARY_EDGE_DEF.properties,
  $defs: {
    SourceLocation: SOURCE_LOCATION_DEF,
    StringRecord: STRING_RECORD_DEF,
  },
};

/** Draft 2020-12 JSON Schema for `CodeMap`. */
export const CODE_MAP_SCHEMA: JsonSchemaDocument = {
  $schema: DRAFT_2020_12,
  $id: 'https://rewind.local/schemas/code-map.schema.json',
  title: 'CodeMap',
  type: 'object',
  additionalProperties: false,
  required: ['manifest', 'entryPoints', 'nodes', 'boundaryEdges'],
  properties: {
    manifest: {
      type: 'object',
      additionalProperties: false,
      required: [
        'schemaVersion',
        'appId',
        'commitSha',
        'compilerVersion',
        'contentHash',
        'languages',
        'sourceFileCount',
      ],
      properties: {
        schemaVersion: { type: 'string', const: SCHEMA_VERSION },
        appId: { type: 'string', minLength: 1 },
        commitSha: { type: 'string', minLength: 1 },
        compilerVersion: { type: 'string', minLength: 1 },
        contentHash: { type: 'string', minLength: 1 },
        languages: { type: 'array', items: { type: 'string', minLength: 1 } },
        sourceFileCount: { type: 'integer', minimum: 0 },
      },
    },
    entryPoints: { type: 'array', items: { $ref: '#/$defs/EntryPoint' } },
    nodes: { type: 'array', items: { $ref: '#/$defs/CodeNode' } },
    boundaryEdges: { type: 'array', items: { $ref: '#/$defs/BoundaryEdge' } },
  },
  $defs: {
    SourceLocation: SOURCE_LOCATION_DEF,
    StringRecord: STRING_RECORD_DEF,
    EntryPoint: ENTRY_POINT_DEF,
    CodeNode: CODE_NODE_DEF,
    BoundaryEdge: BOUNDARY_EDGE_DEF,
  },
};

/** Draft 2020-12 JSON Schema for `StepModel`. */
export const STEP_MODEL_SCHEMA: JsonSchemaDocument = {
  $schema: DRAFT_2020_12,
  $id: 'https://rewind.local/schemas/step-model.schema.json',
  title: 'StepModel',
  type: 'object',
  additionalProperties: false,
  required: [
    'schemaVersion',
    'traceId',
    'commitSha',
    'entryPointId',
    'certaintySummary',
    'steps',
    'dataTimeline',
    'warnings',
  ],
  properties: {
    schemaVersion: { type: 'string', const: SCHEMA_VERSION },
    traceId: { type: 'string', minLength: 1 },
    commitSha: { type: 'string', minLength: 1 },
    entryPointId: { type: 'string', minLength: 1 },
    certaintySummary: {
      type: 'object',
      additionalProperties: false,
      required: ['evidenced', 'inferred', 'cantTell'],
      properties: {
        evidenced: { type: 'integer', minimum: 0 },
        inferred: { type: 'integer', minimum: 0 },
        cantTell: { type: 'integer', minimum: 0 },
      },
    },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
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
        ],
        properties: {
          stepId: { type: 'string', minLength: 1 },
          stepNumber: { type: 'integer', minimum: 1 },
          nodeId: { type: 'string', minLength: 1 },
          kind: { type: 'string', enum: [...CODE_NODE_KINDS] },
          symbol: { type: 'string', minLength: 1 },
          location: { $ref: '#/$defs/SourceLocation' },
          depth: { type: 'integer', minimum: 0 },
          certainty: { type: 'string', enum: [...CERTAINTY_VALUES] },
          certaintyReason: { type: 'string', minLength: 1 },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: [
                'id',
                'source',
                'sourceRef',
                'summary',
                'matchedFields',
              ],
              properties: {
                id: { type: 'string', minLength: 1 },
                source: { type: 'string', enum: [...EVIDENCE_SOURCES] },
                sourceRef: { type: 'string', minLength: 1 },
                summary: { type: 'string' },
                matchedFields: {
                  type: 'array',
                  items: { $ref: '#/$defs/MaskedField' },
                },
              },
            },
          },
          untakenArms: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: [
                'nodeId',
                'label',
                'location',
                'flipCondition',
                'reason',
              ],
              properties: {
                nodeId: { type: 'string', minLength: 1 },
                label: { type: 'string', minLength: 1 },
                location: { $ref: '#/$defs/SourceLocation' },
                flipCondition: { type: 'string' },
                flagKey: { type: 'string' },
                reason: { type: 'string' },
              },
            },
          },
          boundaryEdges: {
            type: 'array',
            items: { $ref: '#/$defs/BoundaryEdge' },
          },
          foldedPseudocode: { type: 'string' },
          durationMs: { type: 'number', minimum: 0 },
        },
      },
    },
    dataTimeline: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'hops', 'mutatedBetweenHops'],
        properties: {
          key: { type: 'string', minLength: 1 },
          hops: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: [
                'hopIndex',
                'stepId',
                'label',
                'fingerprint',
                'status',
                'maskedValue',
              ],
              properties: {
                hopIndex: { type: 'integer', minimum: 0 },
                stepId: { type: 'string', minLength: 1 },
                label: { type: 'string', minLength: 1 },
                fingerprint: { type: ['string', 'null'] },
                status: { type: 'string', enum: [...DATA_MUTATION_STATUSES] },
                maskedValue: { $ref: '#/$defs/MaskedField' },
              },
            },
          },
          mutatedBetweenHops: {
            type: 'array',
            items: {
              type: 'array',
              prefixItems: [
                { type: 'integer', minimum: 0 },
                { type: 'integer', minimum: 0 },
              ],
              minItems: 2,
              maxItems: 2,
            },
          },
        },
      },
    },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  $defs: {
    SourceLocation: SOURCE_LOCATION_DEF,
    StringRecord: STRING_RECORD_DEF,
    MaskedField: MASKED_FIELD_DEF,
    BoundaryEdge: BOUNDARY_EDGE_DEF,
  },
};

/** Draft 2020-12 JSON Schema for `HistoryLedger`. */
export const HISTORY_LEDGER_SCHEMA: JsonSchemaDocument = {
  $schema: DRAFT_2020_12,
  $id: 'https://rewind.local/schemas/history-ledger.schema.json',
  title: 'HistoryLedger',
  type: 'object',
  additionalProperties: false,
  required: [
    'schemaVersion',
    'appId',
    'entryPointId',
    'headCommitSha',
    'baseCommitSha',
    'entries',
    'tierCounts',
  ],
  properties: {
    schemaVersion: { type: 'string', const: SCHEMA_VERSION },
    appId: { type: 'string', minLength: 1 },
    entryPointId: { type: 'string', minLength: 1 },
    headCommitSha: { type: 'string', minLength: 1 },
    baseCommitSha: { type: ['string', 'null'] },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'commitSha',
          'parentSha',
          'isMergeCommit',
          'tier',
          'title',
          'authorDateIso',
          'touchedNodeIds',
          'touchedFiles',
          'addedBranches',
          'removedBranches',
          'addedBoundaryEdges',
          'removedBoundaryEdges',
        ],
        properties: {
          commitSha: { type: 'string', minLength: 1 },
          parentSha: { type: ['string', 'null'] },
          isMergeCommit: { type: 'boolean' },
          tier: { type: 'string', enum: [...HISTORY_TIERS] },
          title: { type: 'string', minLength: 1 },
          authorDateIso: { type: 'string', minLength: 1 },
          prNumber: { type: 'integer', minimum: 1 },
          prWhy: { type: 'string' },
          touchedNodeIds: { type: 'array', items: { type: 'string' } },
          touchedFiles: { type: 'array', items: { type: 'string' } },
          addedBranches: { type: 'integer', minimum: 0 },
          removedBranches: { type: 'integer', minimum: 0 },
          addedBoundaryEdges: { type: 'integer', minimum: 0 },
          removedBoundaryEdges: { type: 'integer', minimum: 0 },
        },
      },
    },
    tierCounts: {
      type: 'object',
      additionalProperties: false,
      required: ['changedPath', 'editedLogic', 'outsidePath'],
      properties: {
        changedPath: { type: 'integer', minimum: 0 },
        editedLogic: { type: 'integer', minimum: 0 },
        outsidePath: { type: 'integer', minimum: 0 },
      },
    },
  },
};

/** Draft 2020-12 JSON Schema for `VisualStage`. */
export const VISUAL_STAGE_SCHEMA: JsonSchemaDocument = {
  $schema: DRAFT_2020_12,
  $id: 'https://rewind.local/schemas/visual-stage.schema.json',
  title: 'VisualStage',
  type: 'object',
  additionalProperties: false,
  required: [
    'schemaVersion',
    'commitSha',
    'entryPointId',
    'availableModes',
    'steps',
    'architecture',
    'uiFrames',
    'stateMachine',
    'safetyProperties',
  ],
  properties: {
    schemaVersion: { type: 'string', const: SCHEMA_VERSION },
    commitSha: { type: 'string', minLength: 1 },
    entryPointId: { type: 'string', minLength: 1 },
    availableModes: {
      type: 'array',
      items: { type: 'string', enum: [...VISUAL_STAGE_MODES] },
    },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'stepNumber',
          'executionStepId',
          'caption',
          'activeArchitectureNodeIds',
          'activeArchitectureEdgeIds',
        ],
        properties: {
          stepNumber: { type: 'integer', minimum: 1 },
          executionStepId: { type: 'string', minLength: 1 },
          caption: { type: 'string' },
          activeArchitectureNodeIds: {
            type: 'array',
            items: { type: 'string' },
          },
          activeArchitectureEdgeIds: {
            type: 'array',
            items: { type: 'string' },
          },
          uiFrameId: { type: 'string' },
          activeState: { type: 'string' },
          transitionId: { type: 'string' },
        },
      },
    },
    architecture: {
      type: 'object',
      additionalProperties: false,
      required: ['nodes', 'edges'],
      properties: {
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'kind', 'label'],
            properties: {
              id: { type: 'string', minLength: 1 },
              kind: { type: 'string', enum: [...ARCHITECTURE_NODE_KINDS] },
              label: { type: 'string', minLength: 1 },
              sublabel: { type: 'string' },
            },
          },
        },
        edges: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'fromNodeId', 'toNodeId', 'label', 'kind'],
            properties: {
              id: { type: 'string', minLength: 1 },
              fromNodeId: { type: 'string', minLength: 1 },
              toNodeId: { type: 'string', minLength: 1 },
              label: { type: 'string' },
              kind: { type: 'string', enum: [...BOUNDARY_EDGE_KINDS] },
            },
          },
        },
      },
    },
    uiFrames: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['frameId', 'timestampOffsetMs', 'label'],
        properties: {
          frameId: { type: 'string', minLength: 1 },
          timestampOffsetMs: { type: 'number', minimum: 0 },
          label: { type: 'string', minLength: 1 },
          screenshotRef: { type: 'string' },
          viewport: {
            type: 'object',
            additionalProperties: false,
            required: ['width', 'height'],
            properties: {
              width: { type: 'integer', minimum: 1 },
              height: { type: 'integer', minimum: 1 },
            },
          },
          webVitals: {
            type: 'object',
            additionalProperties: false,
            properties: {
              lcpMs: { type: 'number', minimum: 0 },
              inpMs: { type: 'number', minimum: 0 },
              cls: { type: 'number', minimum: 0 },
              ttfbMs: { type: 'number', minimum: 0 },
            },
          },
        },
      },
    },
    stateMachine: {
      type: 'object',
      additionalProperties: false,
      required: ['initialState', 'states', 'transitions'],
      properties: {
        initialState: { type: 'string' },
        states: { type: 'array', items: { type: 'string' } },
        transitions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'fromState', 'toState', 'event'],
            properties: {
              id: { type: 'string', minLength: 1 },
              fromState: { type: 'string', minLength: 1 },
              toState: { type: 'string', minLength: 1 },
              event: { type: 'string', minLength: 1 },
              guard: { type: 'string' },
            },
          },
        },
      },
    },
    safetyProperties: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'statement',
          'status',
          'relatedStepNumbers',
          'evidenceRefs',
        ],
        properties: {
          id: { type: 'string', minLength: 1 },
          statement: { type: 'string', minLength: 1 },
          status: { type: 'string', enum: [...SAFETY_PROPERTY_STATUSES] },
          relatedStepNumbers: {
            type: 'array',
            items: { type: 'integer', minimum: 1 },
          },
          evidenceRefs: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
};

const ANCHORED_PATTERN_DEF = {
  type: 'string',
  pattern: '^\\^.*\\$$',
} as const;

const DOMAIN_PACK_MANIFEST_SCHEMA: JsonSchemaDocument = {
  $schema: DRAFT_2020_12,
  $id: 'https://rewind.dev/schemas/domain-pack-manifest.json',
  title: 'DomainPackManifest',
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'packId', 'subjectType', 'identifierKinds'],
  properties: {
    schemaVersion: { type: 'string', const: SCHEMA_VERSION },
    packId: { type: 'string', minLength: 1 },
    subjectType: { type: 'string', minLength: 1 },
    identifierKinds: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'label', 'sensitive'],
        anyOf: [
          { required: ['exactPattern'] },
          { required: ['likelyPattern'] },
        ],
        properties: {
          kind: { type: 'string', minLength: 1 },
          label: { type: 'string', minLength: 1 },
          sensitive: { type: 'boolean' },
          exactPattern: ANCHORED_PATTERN_DEF,
          likelyPattern: ANCHORED_PATTERN_DEF,
        },
      },
    },
    cardFacts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'label', 'disclosure'],
        properties: {
          key: { type: 'string', minLength: 1 },
          label: { type: 'string', minLength: 1 },
          disclosure: { type: 'string', enum: [...FACT_DISCLOSURES] },
          values: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$' },
          },
        },
      },
    },
    history: {
      type: 'object',
      additionalProperties: false,
      required: ['attribute', 'identifierKind'],
      properties: {
        attribute: { type: 'string', pattern: '^[A-Za-z0-9_.-]+$' },
        identifierKind: { type: 'string', minLength: 1 },
        service: { type: 'string', minLength: 1 },
      },
    },
    journeys: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label', 'steps', 'maxGapMs'],
        properties: {
          id: { type: 'string', minLength: 1 },
          label: { type: 'string', minLength: 1 },
          appId: { type: 'string', minLength: 1 },
          maxGapMs: { type: 'integer', minimum: 1 },
          correlationAttribute: { type: 'string', pattern: '^[A-Za-z0-9_.-]+$' },
          steps: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'label', 'entryKind', 'entry'],
              properties: {
                id: { type: 'string', minLength: 1 },
                label: { type: 'string', minLength: 1 },
                entryKind: { type: 'string', enum: [...ENTRY_POINT_KINDS] },
                entry: { type: 'string', minLength: 1 },
              },
            },
          },
        },
      },
    },
    appServices: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['appId', 'services'],
        properties: {
          appId: { type: 'string', minLength: 1 },
          services: {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: { type: 'string', pattern: '^[A-Za-z0-9_.-]+$' },
          },
        },
      },
    },
    incidentServices: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['incidentServiceId', 'service'],
        properties: {
          incidentServiceId: { type: 'string', pattern: '^[A-Za-z0-9_.-]+$' },
          service: { type: 'string', pattern: '^[A-Za-z0-9_.-]+$' },
          repository: {
            type: 'string',
            pattern: '^[A-Za-z0-9_-][A-Za-z0-9_.-]*/[A-Za-z0-9_-][A-Za-z0-9_.-]*$',
          },
          environment: { type: 'string', pattern: '^[A-Za-z0-9_.-]+$' },
        },
      },
    },
  },
};

const SUBJECT_REF_SCHEMA: JsonSchemaDocument = {
  $schema: DRAFT_2020_12,
  $id: 'https://rewind.dev/schemas/subject-ref.json',
  title: 'SubjectRef',
  type: 'object',
  additionalProperties: false,
  required: ['subjectType', 'ref'],
  properties: {
    subjectType: { type: 'string', minLength: 1 },
    ref: { type: 'string', pattern: '^hmac-sha256:[0-9a-f]{64}$' },
  },
};

/** Registry of all Draft 2020-12 JSON Schemas for core Rewind model artifacts. */
export const JSON_SCHEMAS: Readonly<{
  EntryPoint: JsonSchemaDocument;
  BoundaryEdge: JsonSchemaDocument;
  CodeMap: JsonSchemaDocument;
  StepModel: JsonSchemaDocument;
  HistoryLedger: JsonSchemaDocument;
  VisualStage: JsonSchemaDocument;
  DomainPackManifest: JsonSchemaDocument;
  SubjectRef: JsonSchemaDocument;
}> = {
  EntryPoint: ENTRY_POINT_SCHEMA,
  BoundaryEdge: BOUNDARY_EDGE_SCHEMA,
  CodeMap: CODE_MAP_SCHEMA,
  StepModel: STEP_MODEL_SCHEMA,
  HistoryLedger: HISTORY_LEDGER_SCHEMA,
  VisualStage: VISUAL_STAGE_SCHEMA,
  DomainPackManifest: DOMAIN_PACK_MANIFEST_SCHEMA,
  SubjectRef: SUBJECT_REF_SCHEMA,
};
