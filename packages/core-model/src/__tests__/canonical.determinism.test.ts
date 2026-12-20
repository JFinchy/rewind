import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_MAP_TIMESTAMP_KEYS,
  SCHEMA_VERSION,
  canonicalizeJson,
  validateCodeMap,
  type CodeMap,
} from '../index.js';

function createCodeMapForwardOrder(): CodeMap {
  return {
    manifest: {
      schemaVersion: SCHEMA_VERSION,
      appId: 'deterministic-app',
      commitSha: 'deadbeef1234',
      compilerVersion: '5.9.3',
      contentHash: 'hash-1',
      languages: ['typescript'],
      sourceFileCount: 2,
    },
    entryPoints: [
      {
        id: 'ep-1',
        kind: 'http_route',
        symbol: 'handleHealth',
        label: 'GET /health',
        file: 'src/health.ts',
        line: 5,
        commitSha: 'deadbeef1234',
        astHash: 'ast-ep-1',
        language: 'typescript',
        metadata: { alpha: '1', beta: '2' },
      },
    ],
    nodes: [
      {
        id: 'node-1',
        kind: 'entry',
        symbol: 'handleHealth',
        location: { file: 'src/health.ts', line: 5, endLine: 9, column: 1 },
        astHash: 'ast-node-1',
        parentId: null,
        childrenIds: [],
        resolved: true,
      },
    ],
    boundaryEdges: [
      {
        id: 'edge-1',
        kind: 'log_call',
        sourceNodeId: 'node-1',
        target: 'logger.info',
        staticKey: 'health.ok',
        resolved: true,
        location: { file: 'src/health.ts', line: 7, column: 3 },
        metadata: { zebra: 'last', apple: 'first' },
      },
    ],
  };
}

function createCodeMapReversedOrder(): CodeMap {
  return {
    boundaryEdges: [
      {
        metadata: { apple: 'first', zebra: 'last' },
        location: { column: 3, line: 7, file: 'src/health.ts' },
        resolved: true,
        staticKey: 'health.ok',
        target: 'logger.info',
        sourceNodeId: 'node-1',
        kind: 'log_call',
        id: 'edge-1',
      },
    ],
    nodes: [
      {
        resolved: true,
        childrenIds: [],
        parentId: null,
        astHash: 'ast-node-1',
        location: { column: 1, endLine: 9, line: 5, file: 'src/health.ts' },
        symbol: 'handleHealth',
        kind: 'entry',
        id: 'node-1',
      },
    ],
    entryPoints: [
      {
        metadata: { beta: '2', alpha: '1' },
        language: 'typescript',
        astHash: 'ast-ep-1',
        commitSha: 'deadbeef1234',
        line: 5,
        file: 'src/health.ts',
        label: 'GET /health',
        symbol: 'handleHealth',
        kind: 'http_route',
        id: 'ep-1',
      },
    ],
    manifest: {
      sourceFileCount: 2,
      languages: ['typescript'],
      contentHash: 'hash-1',
      compilerVersion: '5.9.3',
      commitSha: 'deadbeef1234',
      appId: 'deterministic-app',
      schemaVersion: SCHEMA_VERSION,
    },
  };
}

describe('canonical JSON determinism and CodeMap timestamp prohibition', () => {
  it('produces byte-identical canonical JSON regardless of object key insertion order', () => {
    const first = canonicalizeJson(createCodeMapForwardOrder());
    const second = canonicalizeJson(createCodeMapReversedOrder());
    expect(first).toBe(second);

    const prettyFirst = canonicalizeJson(createCodeMapForwardOrder(), {
      pretty: true,
    });
    const prettySecond = canonicalizeJson(createCodeMapReversedOrder(), {
      pretty: true,
    });
    expect(prettyFirst).toBe(prettySecond);
  });

  it('sorts numeric-like string keys by UTF-16 code units, omits undefined properties, and preserves array order', () => {
    const input = {
      '2': 'two',
      '10': 'ten',
      a: [3, 1, 2],
      omitted: undefined,
      nested: { b: 1, a: 2, skip: undefined },
    };
    expect(canonicalizeJson(input)).toBe(
      '{"10":"ten","2":"two","a":[3,1,2],"nested":{"a":2,"b":1}}',
    );
  });

  it('rejects forbidden timestamp keys nested anywhere inside a CodeMap', () => {
    for (const badKey of FORBIDDEN_MAP_TIMESTAMP_KEYS) {
      const base = createCodeMapForwardOrder();
      const mapWithManifestTs = {
        ...base,
        manifest: { ...base.manifest, [badKey]: '2026-01-01T00:00:00Z' },
      };
      const manifestResult = validateCodeMap(mapWithManifestTs);
      expect(manifestResult.ok).toBe(false);

      const mapWithMetadataTs = {
        ...base,
        boundaryEdges: [
          {
            ...base.boundaryEdges[0]!,
            metadata: {
              ...base.boundaryEdges[0]!.metadata,
              [badKey]: '2026-01-01T00:00:00Z',
            },
          },
        ],
      };
      const metadataResult = validateCodeMap(mapWithMetadataTs);
      expect(metadataResult.ok).toBe(false);
    }
  });

  it('throws explicit Errors on NaN, Infinity, circular references, bigint, functions, and symbols', () => {
    expect(() => canonicalizeJson({ value: Number.NaN })).toThrow(Error);
    expect(() => canonicalizeJson({ value: Number.POSITIVE_INFINITY })).toThrow(
      Error,
    );
    expect(() => canonicalizeJson({ value: Number.NEGATIVE_INFINITY })).toThrow(
      Error,
    );
    expect(() => canonicalizeJson({ value: BigInt(42) })).toThrow(Error);
    expect(() => canonicalizeJson({ value: () => 'nope' })).toThrow(Error);
    expect(() => canonicalizeJson({ value: Symbol('s') })).toThrow(Error);

    const circular: Record<string, unknown> = { name: 'loop' };
    circular['self'] = circular;
    expect(() => canonicalizeJson(circular)).toThrow(/circular/i);
  });
});
