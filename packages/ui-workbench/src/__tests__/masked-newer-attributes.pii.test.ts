import { describe, expect, it } from 'vitest';
import type { BoundaryEdge } from '@rewind/core-model';
import { evaluateBoundaryEdgeRule, evaluateEntrySpanMatch } from '@rewind/evidence-engine';
import { createSessionMasker } from '@rewind/masker';

const masker = createSessionMasker();
const trace = (name: string, attributes: Record<string, unknown>, statusMessage?: string) =>
  masker.maskTrace({
    traceId: 'b'.repeat(32),
    spans: [
      {
        spanId: 'c'.repeat(16),
        traceId: 'b'.repeat(32),
        name,
        startTimeUnixNano: '1',
        endTimeUnixNano: '2',
        statusCode: 'error',
        attributes,
        ...(statusMessage === undefined ? {} : { statusMessage }),
      },
    ],
    logs: [],
    payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
  });
const shown = (key: string, value: string) =>
  trace('x', { [key]: value }).spans[0]!.attributes[0]!;
const edge = (kind: BoundaryEdge['kind'], staticKey: string): BoundaryEdge => ({
  id: 'e',
  kind,
  sourceNodeId: 'n',
  target: staticKey,
  staticKey,
  resolved: true,
  location: { file: 'a.ts', line: 1 },
});
const matched = (kind: BoundaryEdge['kind'], key: string, t: ReturnType<typeof trace>) =>
  evaluateBoundaryEdgeRule(edge(kind, key), t, []).matched;

describe('newer attribute names through the real masker', () => {
  it('do not block values that agree', () => {
    expect(matched('db_query', 'select', trace('select', { 'db.operation.name': 'SELECT' }))).toBe(true);
    expect(matched('throw', 'CardDeclined', trace('x', { 'error.type': 'CardDeclined', 'exception.type': 'shop.CardDeclined' }))).toBe(true);
    const ep = { id: 'save', kind: 'server_action' as const, symbol: 'save', label: 'save', file: 'a.ts', line: 1, commitSha: 'a'.repeat(40), astHash: 'e', language: 'typescript' as const };
    expect(evaluateEntrySpanMatch(ep, trace('save', { 'code.function.name': 'orders.save' })).matched).toBe(true);
  });

  it.each(['db.operation.name', 'code.function.name', 'exception.type'])(
    'keep %s masked unless it is plainly structural',
    (key) => {
      expect(shown(key, 'ada@example.com').state).toBe('masked');
      expect(shown(key, 'orders.ada@example.com').state).toBe('masked');
      const lax = createSessionMasker({ textScrub: 'patterns' });
      expect(lax.maskField(key, 'order 1234567 for Ada').state).toBe('masked');
    },
  );

  it('never shows a full URL', () => {
    expect(shown('url.full', 'https://api.example/pay').state).toBe('masked');
    const url = 'https://api.example/pay';
    expect(matched('http_egress', url, trace(url, { 'url.full': url }))).toBe(false);
  });
});
