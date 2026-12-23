import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { parseOtlpTrace } from '../index.js';

const payload = (kind: unknown) => ({
  batches: [{ resource: { attributes: [] }, scopeSpans: [{ spans: [{
    traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', spanId: 'bbbbbbbbbbbbbbbb', name: 'work',
    startTimeUnixNano: '1', endTimeUnixNano: '2',
    ...(kind === undefined ? {} : { kind }),
  }] }] }],
});
const parse = (kind: unknown) => parseOtlpTrace(payload(kind), createSessionMasker());

describe('Tempo span kind', () => {
  it.each([
    [2, 'server'],
    ['SPAN_KIND_CLIENT', 'client'],
    ['SPAN_KIND_PRODUCER', 'producer'],
    [0, 'unspecified'],
    ['SPAN_KIND_SERVERS', 'unspecified'],
    [99, 'unspecified'],
    [undefined, undefined],
  ])('records kind %s as %s', (raw, kind) => {
    expect(parse(raw).spans[0]!.kind).toBe(kind);
  });
});
