import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { parseDatadogSpans } from '../index.js';

const parse = (more: object) =>
  parseDatadogSpans(
    { data: [{ attributes: {
      trace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', span_id: 'bbbbbbbbbbbbbbbb', resource_name: 'work',
      start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-01-01T00:00:01Z', ...more,
    } }] },
    createSessionMasker(),
  ).spans[0]!.kind;

describe('Datadog span kind', () => {
  it('records the envelope, tag or custom value, and unknown when they disagree', () => {
    expect(parse({ span_kind: 'server' })).toBe('server');
    expect(parse({ tags: ['span.kind:client'] })).toBe('client');
    expect(parse({ custom: { span: { kind: 'producer' } } })).toBe('producer');
    expect(parse({})).toBeUndefined();
    expect(parse({ span_kind: 'sever' })).toBe('unspecified');
    expect(parse({ span_kind: 'server', tags: ['span.kind:client'] })).toBe('unspecified');
  });
});
