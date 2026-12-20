import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  assertStepThroughPayloadSafe,
  validateStepModel,
  type MaskPolicy,
  type ReplayPayloadMeta,
  type StepModel,
} from '../index.js';

function createMinimalValidStepModel(): StepModel {
  return {
    schemaVersion: SCHEMA_VERSION,
    traceId: 'trace-pii-01',
    commitSha: '1234567890ab',
    entryPointId: 'ep-1',
    certaintySummary: { evidenced: 1, inferred: 0, cantTell: 0 },
    steps: [
      {
        stepId: 'step-1',
        stepNumber: 1,
        nodeId: 'node-1',
        kind: 'entry',
        symbol: 'handleSubmit',
        location: { file: 'src/handler.ts', line: 10 },
        depth: 0,
        certainty: 'Evidenced',
        certaintyReason: 'Matched ingress span with masked attributes',
        evidence: [
          {
            id: 'ev-1',
            source: 'span',
            sourceRef: 'span-1',
            summary: 'Ingress span observed',
            matchedFields: [
              {
                key: 'user.email',
                state: 'masked',
                display: '[masked:string:len=18]',
                fingerprint: 'fp-user-email',
              },
            ],
          },
        ],
        untakenArms: [],
        boundaryEdges: [],
      },
    ],
    dataTimeline: [
      {
        key: 'user.email',
        hops: [
          {
            hopIndex: 0,
            stepId: 'step-1',
            label: 'Ingress',
            fingerprint: 'fp-user-email',
            status: 'introduced',
            maskedValue: {
              key: 'user.email',
              state: 'masked',
              display: '[masked:string:len=18]',
              fingerprint: 'fp-user-email',
            },
          },
        ],
        mutatedBetweenHops: [],
      },
    ],
    warnings: [],
  };
}

describe('PII masking and Step-Through replay safety contracts', () => {
  it('enforces denyByDefault: true on MaskPolicy', () => {
    const policy: MaskPolicy = {
      allowlist: ['http.method', 'http.status_code', 'feature_flag.key'],
      denyByDefault: true,
    };
    expect(policy.denyByDefault).toBe(true);
    expect(policy.allowlist).toHaveLength(3);
  });

  it('refuses revealed: true payloads across all sources including sandbox_mock', () => {
    const sources: readonly ReplayPayloadMeta['source'][] = [
      'live_trace',
      'replay_capture',
      'sandbox_mock',
    ];
    for (const source of sources) {
      const result = assertStepThroughPayloadSafe({
        revealed: true,
        readOnly: true,
        source,
      });
      expect(result.ok).toBe(false);
    }
  });

  it('refuses readOnly: false on live_trace and replay_capture while allowing masked sandbox_mock', () => {
    const liveWritable = assertStepThroughPayloadSafe({
      revealed: false,
      readOnly: false,
      source: 'live_trace',
    });
    expect(liveWritable.ok).toBe(false);

    const replayWritable = assertStepThroughPayloadSafe({
      revealed: false,
      readOnly: false,
      source: 'replay_capture',
    });
    expect(replayWritable.ok).toBe(false);

    const sandboxWritable = assertStepThroughPayloadSafe({
      revealed: false,
      readOnly: false,
      source: 'sandbox_mock',
    });
    expect(sandboxWritable.ok).toBe(true);

    const liveReadOnly = assertStepThroughPayloadSafe({
      revealed: false,
      readOnly: true,
      source: 'live_trace',
    });
    expect(liveReadOnly.ok).toBe(true);
  });

  it('rejects MaskedField objects missing { key, state, display } or having invalid state in StepModel', () => {
    const base = createMinimalValidStepModel();
    expect(validateStepModel(base).ok).toBe(true);

    const missingDisplay = {
      ...base,
      steps: [
        {
          ...base.steps[0]!,
          evidence: [
            {
              ...base.steps[0]!.evidence[0]!,
              matchedFields: [{ key: 'user.email', state: 'masked' }],
            },
          ],
        },
      ],
    };
    expect(validateStepModel(missingDisplay).ok).toBe(false);

    const invalidState = {
      ...base,
      dataTimeline: [
        {
          ...base.dataTimeline[0]!,
          hops: [
            {
              ...base.dataTimeline[0]!.hops[0]!,
              maskedValue: {
                key: 'user.email',
                state: 'revealed',
                display: 'alice@example.org',
              },
            },
          ],
        },
      ],
    };
    expect(validateStepModel(invalidState).ok).toBe(false);
  });
});
