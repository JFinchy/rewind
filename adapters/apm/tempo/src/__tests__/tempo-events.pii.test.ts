import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { classifyReplayability } from '../../../../history/request-history/src/index.js';
import { parseOtlpJsonPayload } from '../../../otlp-file/src/index.js';
import { parseOtlpTrace } from '../index.js';

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
const payload = {
  batches: [
    {
      resource: { attributes: [str('service.name', 'shop')] },
      scopeSpans: [
        {
          spans: [
            {
              traceId: 'a1'.repeat(16),
              spanId: 'b2'.repeat(8),
              name: 'GET /items',
              startTimeUnixNano: '1000',
              endTimeUnixNano: '2000',
              attributes: [str('http.method', 'GET')],
              events: [
                {
                  name: 'query ran for ada@example.com',
                  timeUnixNano: '1500',
                  attributes: [str('db.operation', 'DELETE')],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

describe('span events', () => {
  it('are kept as masked logs by the Tempo and OTLP file parsers', () => {
    const traces = [
      parseOtlpTrace(payload, createSessionMasker()),
      parseOtlpJsonPayload({ resourceSpans: payload.batches }, createSessionMasker())
        .traces[0]!,
    ];
    for (const trace of traces) {
      expect(trace.logs).toHaveLength(1);
      expect(classifyReplayability(trace)).toBe('not_replayable');
      expect(JSON.stringify(trace)).not.toContain('ada@example.com');
    }
  });
});

describe('duplicate OTLP attributes', () => {
  const copies = structuredClone(payload);
  copies.batches[0]!.scopeSpans[0]!.spans[0]!.attributes = [
    str('http.method', 'DELETE'),
    str('http.method', 'GET'),
    str('http.route', '/items'),
    str('http.route', '/items'),
  ];

  it('are unreadable when they disagree, in the Tempo and OTLP file parsers', () => {
    for (const trace of [
      parseOtlpTrace(copies, createSessionMasker()),
      parseOtlpJsonPayload({ resourceSpans: copies.batches }, createSessionMasker()).traces[0]!,
    ]) {
      const byKey = new Map(trace.spans[0]!.attributes.map((a) => [a.key, a]));
      expect(byKey.get('http.method')?.state).toBe('masked');
      expect(byKey.get('http.method')).not.toHaveProperty('fingerprint');
      expect(byKey.get('http.route')?.display).toBe('/items');
    }
  });
});
