import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { parseJaegerTrace } from '../index.js';

const parse = (...values: string[]) =>
  parseJaegerTrace(
    { data: [{ traceID: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', spans: [{
      traceID: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', spanID: 'bbbbbbbbbbbbbbbb', operationName: 'work', startTime: 1, duration: 1,
      tags: values.map((value) => ({ key: 'span.kind', type: 'string', value })),
    }], processes: {} }] },
    createSessionMasker(),
  ).spans[0]!.kind;

describe('Jaeger span kind', () => {
  it('records the tag, and unknown for a bad or contradicted one', () => {
    expect(parse('server')).toBe('server');
    expect(parse('client')).toBe('client');
    expect(parse()).toBeUndefined();
    expect(parse('servr')).toBe('unspecified');
    expect(parse('server', 'client')).toBe('unspecified');
  });
});
