import { describe, expect, it } from 'vitest';
import type { ApmSearch, NormalizedTrace } from '@rewind/core-model';
import { createSessionMasker, type RawTelemetrySpan } from '@rewind/masker';
import {
  classifyReplayability,
  createApmHistoryAdapter,
  createImportedHistoryAdapter,
} from '../index.js';

const query = { attribute: 'shop.customer_id', value: 'CUS-0001' };
const known = () => new Set(['GET /orders']);
const masker = createSessionMasker();

function trace(traceId: string, ...spans: Partial<RawTelemetrySpan>[]): NormalizedTrace {
  return masker.maskTrace({
    traceId,
    logs: [],
    payloadMeta: { revealed: false, readOnly: true, source: 'replay_capture' },
    spans: spans.map((span, i) => ({
      spanId: `s${String(i)}`,
      ...(i > 0 ? { parentSpanId: 's0' } : {}),
      traceId,
      name: 'GET /orders',
      startTimeUnixNano: '1000',
      endTimeUnixNano: '2000',
      statusCode: 'ok',
      ...span,
    })),
  });
}

const get = { 'http.method': 'GET', 'shop.customer_id': 'CUS-0001' };

describe('replayability', () => {
  const of = (...attributes: Record<string, unknown>[]) =>
    classifyReplayability(trace('t', ...attributes.map((a) => ({ attributes: a }))));

  it('is read only for a recorded GET with read calls', () => {
    expect(of(get, { 'db.system': 'sql', 'db.operation': 'SELECT' })).toBe('read_only');
  });

  it('cannot tell when the deciding method is removed or corrupted', () => {
    expect(of({ 'shop.customer_id': 'CUS-0001' })).toBe('cant_tell');
    expect(of({ 'http.method': 'G?T' })).toBe('cant_tell');
    expect(of(get, { 'db.system': 'sql' })).toBe('cant_tell');
    expect(of(get, { 'db.operation': '???' })).toBe('cant_tell');
  });

  it('refuses a recorded write anywhere in the trace', () => {
    expect(of({ 'http.method': 'POST' })).toBe('not_replayable');
    expect(of(get, { 'db.operation': 'UPDATE' })).toBe('not_replayable');
    expect(of(get, { 'http.request.method': 'DELETE' })).toBe('not_replayable');
  });
});

describe('imported history', () => {
  const history = (...traces: NormalizedTrace[]) =>
    createImportedHistoryAdapter({ traces, masker, knownEntryNames: known }).listRequests(query);

  it('matches by fingerprint and masks names that are not known code', async () => {
    const result = await history(
      trace('a', { attributes: get }),
      trace('b', { attributes: get, name: 'GET /users/ada@example.com' }),
      trace('c', { attributes: { 'shop.customer_id': 'CUS-0002' } }),
    );
    expect(result.status).toBe('found');
    expect(result.rows.map((r) => [r.traceId, r.entry.state])).toEqual([
      ['a', 'allowed'],
      ['b', 'masked'],
    ]);
    expect(JSON.stringify(result)).not.toMatch(/ada@|CUS-0001/);
  });

  it('separates a capture that cannot answer from one with no match', async () => {
    expect((await history(trace('a', { attributes: {} }))).status).toBe('unsupported');
    const other = await history(
      trace('c', { attributes: { 'shop.customer_id': 'CUS-0002' } }),
      trace('d', { attributes: {} }),
    );
    expect(other.status).toBe('not_found');
    expect(other.warnings.join(' ')).toContain('1 imported trace(s)');
  });
});

describe('backend history', () => {
  const empty: ApmSearch = { search: async () => ({ status: 'ok', traces: [] }) };
  const broken: ApmSearch = { search: async (q) => Promise.reject(new Error(q.value)) };
  const run = (backends: ApmSearch[], mayPutInUrl = () => true) =>
    createApmHistoryAdapter({ backends, knownEntryNames: known, mayPutInUrl }).listRequests(query);

  it("reports a failed backend as can't tell, never as empty", async () => {
    expect((await run([empty])).status).toBe('not_found');
    const failed = await run([empty, broken]);
    expect(failed.status).toBe('error');
    expect(JSON.stringify(failed)).not.toContain('CUS-0001');
  });

  it('keeps rows from the backend that answered, with a warning', async () => {
    const one: ApmSearch = {
      search: async () => ({ status: 'ok', traces: [{ traceId: 'a', entryName: 'x@y.z' }] }),
    };
    const result = await run([one, broken]);
    expect(result.status).toBe('found');
    expect(result.warnings.join(' ')).toContain('did not answer');
    expect(result.rows[0]?.entry.display).toBe('[masked]');
  });

  it('does not ask any backend with a value that may not go into a URL', async () => {
    let calls = 0;
    const counting: ApmSearch = {
      search: async () => {
        calls += 1;
        return { status: 'ok', traces: [] };
      },
    };
    expect((await run([counting], () => false)).status).toBe('unsupported');
    expect(calls).toBe(0);
  });
});
