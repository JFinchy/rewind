import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { createJaegerAdapter } from '../index.js';

const query = {
  attribute: 'shop.customer_id',
  value: 'CUS-0001',
  service: 'shop',
  startEpochMs: 1000,
  endEpochMs: 2000,
  limit: 5,
};

function adapter(body: unknown, status = 200, urls: string[] = []) {
  return createJaegerAdapter({
    masker: createSessionMasker(),
    fetchImpl: (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch,
  });
}

describe('Jaeger search', () => {
  it('searches by the attribute and restores trimmed trace ids', async () => {
    const urls: string[] = [];
    const result = await adapter({ data: [{ traceID: 'abc', spans: [{ spanID: 'a1b2c3d4e5f60718', operationName: 'GET /x', startTime: 1 }] }] }, 200, urls).search(query);
    expect(result).toMatchObject({
      status: 'ok',
      traces: [{ traceId: 'abc'.padStart(32, '0'), entryName: 'GET /x' }],
    });
    expect(decodeURIComponent(urls[0]!)).toContain('CUS-0001');
  });

  it('reads a well-formed empty answer as empty', async () => {
    expect(await adapter({ data: [], errors: null }).search(query)).toEqual({ status: 'ok', traces: [] });
  });

  it('throws rather than reading an unclear answer as empty', async () => {
    for (const body of [{}, { data: null }, { data: [{ traceID: 'zz' }] }, { data: [], errors: [{}] }]) {
      await expect(adapter(body).search(query)).rejects.toThrow();
    }
  });

  it('does not echo the backend body in errors', async () => {
    await expect(adapter('CUS-0001', 500).search(query)).rejects.toThrow(/HTTP 500$/);
  });

  it('is unsupported, without a request, when no service is declared', async () => {
    const urls: string[] = [];
    const { service: _omitted, ...without } = query;
    const result = await adapter({}, 200, urls).search(without);
    expect(result.status).toBe('unsupported');
    expect(urls).toEqual([]);
  });
});

it('searches a whole service without a service.name tag', async () => {
  const urls: string[] = [];
  await adapter({ data: [] }, 200, urls).search({
    ...query,
    attribute: 'service.name',
    value: 'shop',
  });
  expect(urls[0]).toContain('service=shop');
  expect(urls[0]).not.toContain('tags=');
});
