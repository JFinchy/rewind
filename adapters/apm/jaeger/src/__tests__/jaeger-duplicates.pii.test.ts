import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { parseJaegerTrace } from '../index.js';

describe('duplicate Jaeger tags', () => {
  it('hides a tag whose copies disagree instead of keeping the last', () => {
    const trace = parseJaegerTrace(
      {
        data: [
          {
            traceID: 'a1'.repeat(16),
            processes: {},
            spans: [
              {
                traceID: 'a1'.repeat(16),
                spanID: 'b2'.repeat(8),
                operationName: 'GET /items',
                startTime: 1,
                duration: 1,
                tags: [
                  { key: 'http.method', value: 'DELETE' },
                  { key: 'http.method', value: 'GET' },
                  { key: 'db.operation', value: 'select' },
                  { key: 'db.operation', value: 'select' },
                ],
              },
            ],
          },
        ],
      },
      createSessionMasker(),
    );
    const byKey = new Map(trace.spans[0]!.attributes.map((a) => [a.key, a]));
    expect(byKey.get('http.method')?.state).toBe('masked');
    expect(byKey.get('db.operation')?.display).toBe('select');
  });
});
