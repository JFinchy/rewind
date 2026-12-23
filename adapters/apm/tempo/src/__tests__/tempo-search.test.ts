import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { createTempoAdapter } from '../index.js';

const query = {
  attribute: 'shop.customer_id',
  value: 'CUS-0001',
  service: 'shop',
  startEpochMs: 1000,
  endEpochMs: 2000,
  limit: 5,
};

function adapter(body: unknown, status = 200, urls: string[] = []) {
  return createTempoAdapter({
    masker: createSessionMasker(),
    fetchImpl: (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch,
  });
}

describe('Tempo search', () => {
  it('searches by the attribute and restores trimmed trace ids', async () => {
    const urls: string[] = [];
    const result = await adapter({ traces: [{ traceID: 'abc', rootTraceName: 'GET /x' }] }, 200, urls).search(query);
    expect(result).toMatchObject({
      status: 'ok',
      traces: [{ traceId: 'abc'.padStart(32, '0'), entryName: 'GET /x' }],
    });
    expect(decodeURIComponent(urls[0]!)).toContain('CUS-0001');
  });

  it('reads a well-formed empty answer as empty', async () => {
    expect(await adapter({ metrics: {} }).search(query)).toEqual({ status: 'ok', traces: [] });
  });

  it('throws rather than reading an unclear answer as empty', async () => {
    for (const body of [{}, { traces: 'x' }, { traces: [{ traceID: 'zz' }] }, null]) {
      await expect(adapter(body).search(query)).rejects.toThrow();
    }
  });

  it('does not echo the backend body in errors', async () => {
    await expect(adapter('CUS-0001', 500).search(query)).rejects.toThrow(/HTTP 500$/);
  });
});
