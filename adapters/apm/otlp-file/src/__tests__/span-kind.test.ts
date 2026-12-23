import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { parseOtlpJsonPayload } from '../index.js';

const payload = (kind: unknown) => ({
  resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ spans: [{
    traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', spanId: 'bbbbbbbbbbbbbbbb', name: 'work',
    startTimeUnixNano: '1', endTimeUnixNano: '2',
    ...(kind === undefined ? {} : { kind }),
  }] }] }],
});
const parse = (kind: unknown) => parseOtlpJsonPayload(payload(kind), createSessionMasker()).traces[0]!;

describe('OTLP file span kind', () => {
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
