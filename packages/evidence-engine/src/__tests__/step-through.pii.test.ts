import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  type CodeMap,
  type CodeMapManifest,
  type ReplayPayloadMeta,
  type StepThroughInput,
} from '@rewind/core-model';
import { stepThrough } from '../index.js';

const COMMIT_SHA = '1122334455667788';

function createInput(payloadMeta: ReplayPayloadMeta): StepThroughInput {
  const manifest: CodeMapManifest = {
    schemaVersion: SCHEMA_VERSION,
    appId: 'pii-check-app',
    commitSha: COMMIT_SHA,
    compilerVersion: 'ts:5.9.3',
    contentHash: 'sha256:abcd',
    languages: ['typescript'],
    sourceFileCount: 1,
  };

  const map: CodeMap = {
    manifest,
    entryPoints: [
      {
        id: 'ep-1',
        kind: 'http_route',
        symbol: 'handleCheck',
        label: 'GET /api/check',
        file: 'src/check.ts',
        line: 1,
        commitSha: COMMIT_SHA,
        astHash: 'ast-1',
        language: 'typescript',
      },
    ],
    nodes: [
      {
        id: 'n-entry',
        kind: 'entry',
        symbol: 'handleCheck',
        location: { file: 'src/check.ts', line: 1 },
        astHash: 'ast-1',
        parentId: null,
        childrenIds: [],
        resolved: true,
      },
    ],
    boundaryEdges: [],
  };

  return {
    trace: {
      traceId: 'trace-pii-test',
      spans: [
        {
          spanId: 'sp-1',
          traceId: 'trace-pii-test',
          name: 'GET /api/check',
          startTimeUnixNano: '1000',
          endTimeUnixNano: '2000',
          attributes: [],
          statusCode: 'ok',
        },
      ],
      logs: [],
      payloadMeta,
    },
    logs: [],
    map,
    manifest,
  };
}

describe('stepThrough Zero-PII and Read-Only safety gate', () => {
  it('refuses revealed: true payloads across every source', () => {
    const sources: readonly ReplayPayloadMeta['source'][] = [
      'live_trace',
      'replay_capture',
      'sandbox_mock',
    ];

    for (const source of sources) {
      expect(() =>
        stepThrough(
          createInput({
            revealed: true,
            readOnly: true,
            source,
          }),
        ),
      ).toThrow(/Revealed payloads are refused/);
    }
  });

  it('refuses readOnly: false payloads for live_trace and replay_capture', () => {
    expect(() =>
      stepThrough(
        createInput({
          revealed: false,
          readOnly: false,
          source: 'live_trace',
        }),
      ),
    ).toThrow(/Non-read-only replay is refused/);

    expect(() =>
      stepThrough(
        createInput({
          revealed: false,
          readOnly: false,
          source: 'replay_capture',
        }),
      ),
    ).toThrow(/Non-read-only replay is refused/);
  });

  it('permits masked read-only live_trace and masked sandbox_mock payloads', () => {
    const live = stepThrough(
      createInput({
        revealed: false,
        readOnly: true,
        source: 'live_trace',
      }),
    );
    expect(live.steps[0]?.certainty).toBe('Evidenced');

    const sandbox = stepThrough(
      createInput({
        revealed: false,
        readOnly: false,
        source: 'sandbox_mock',
      }),
    );
    expect(sandbox.steps[0]?.certainty).toBe('Evidenced');
  });
});
