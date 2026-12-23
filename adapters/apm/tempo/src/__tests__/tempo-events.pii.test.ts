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
