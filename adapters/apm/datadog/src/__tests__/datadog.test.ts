import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  assertStepThroughPayloadSafe,
  validateStepModel,
  type CodeMap,
} from '@rewind/core-model';
import { stepThrough } from '@rewind/evidence-engine';
import { createSessionMasker } from '@rewind/masker';
import {
  ALLOWED_DATADOG_SITES,
  createDatadogAdapter,
  parseDatadogSpans,
  type DatadogSite,
} from '../index.js';

const TRACE_HEX_1 = '65f1a2b3c4d5e6f708192a3b4c5d6e7f';
const TRACE_DEC_1 = '4611686018427387904';
const SPAN_HEX_1 = '00f067aa0ba902b7';
const SPAN_HEX_2 = 'b7ad6b7169203331';
const SPAN_HEX_3 = 'c9ef781245678901';

const TEST_API_KEY = 'dd-api-key-unit-test-1234';
const TEST_APP_KEY = 'dd-app-key-unit-test-5678';

function getField(
  fields: readonly {
    readonly key: string;
    readonly state: string;
    readonly display: string;
    readonly fingerprint?: string;
  }[],
  key: string,
) {
  return fields.find((f) => f.key === key);
}

describe('DatadogAdapter & parseDatadogSpans', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
    servers.length = 0;
  });

  async function startHttpServer(
    handler: http.RequestListener,
  ): Promise<{ baseUrl: string }> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    return { baseUrl: `http://127.0.0.1:${String(addr.port)}` };
  }

  it('enforces ALLOWED_DATADOG_SITES and fail-closed config validation', async () => {
    const masker = createSessionMasker();

    expect(Array.from(ALLOWED_DATADOG_SITES).sort()).toEqual([
      'ap1.datadoghq.com',
      'datadoghq.com',
      'datadoghq.eu',
      'ddog-gov.com',
      'us3.datadoghq.com',
      'us5.datadoghq.com',
    ]);

    for (const site of ALLOWED_DATADOG_SITES) {
      let requestedUrl = '';
      const adapter = createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        site: site as DatadogSite,
        masker,
        fetchImpl: async (input) => {
          requestedUrl = String(input);
          return new Response(JSON.stringify({ valid: true }), { status: 200 });
        },
      });
      await expect(adapter.checkReady()).resolves.toBe(true);
      expect(requestedUrl).toBe(`https://api.${site}/api/v1/validate`);
    }

    const invalidSites = [
      'evil.example.com',
      'datadoghq.com.evil.com',
      '127.0.0.1',
      'https://api.datadoghq.com',
      '',
    ];
    for (const badSite of invalidSites) {
      expect(() =>
        createDatadogAdapter({
          apiKey: TEST_API_KEY,
          appKey: TEST_APP_KEY,
          site: badSite as DatadogSite,
          masker,
        }),
      ).toThrow(/Invalid Datadog site/);
    }

    expect(() =>
      createDatadogAdapter({ apiKey: '', appKey: TEST_APP_KEY, masker }),
    ).toThrow(/apiKey/);
    expect(() =>
      createDatadogAdapter({ apiKey: '   \t ', appKey: TEST_APP_KEY, masker }),
    ).toThrow(/apiKey/);
    expect(() =>
      createDatadogAdapter({ apiKey: TEST_API_KEY, appKey: '', masker }),
    ).toThrow(/appKey/);
    expect(() =>
      createDatadogAdapter({ apiKey: TEST_API_KEY, appKey: '  ', masker }),
    ).toThrow(/appKey/);

    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        baseUrl: 'ftp://example.com',
        masker,
      }),
    ).toThrow(/Unsupported Datadog baseUrl protocol/);
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        baseUrl: 'https://user:pass@127.0.0.1:8080',
        masker,
      }),
    ).toThrow(/credentials, query strings, and fragments/);
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        baseUrl: 'http://127.0.0.1:8080?foo=bar',
        masker,
      }),
    ).toThrow(/credentials, query strings, and fragments/);
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        baseUrl: 'http://127.0.0.1:8080#frag',
        masker,
      }),
    ).toThrow(/credentials, query strings, and fragments/);
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        baseUrl: 'http://api.datadoghq.com',
        masker,
      }),
    ).toThrow(/loopback hosts/i);
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        baseUrl: 'https://api.datadoghq.com',
        masker,
      }),
    ).not.toThrow();
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        baseUrl: 'http://localhost:8126',
        masker,
      }),
    ).not.toThrow();
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        baseUrl: 'http://[::1]:8126',
        masker,
      }),
    ).not.toThrow();
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        timeoutMs: 0,
        masker,
      }),
    ).toThrow(/timeoutMs/);
    expect(() =>
      createDatadogAdapter({
        apiKey: TEST_API_KEY,
        appKey: TEST_APP_KEY,
        timeoutMs: Number.NaN,
        masker,
      }),
    ).toThrow(/timeoutMs/);
  });

  it('supports checkReady, fetchTrace (ISO-8601 ns timestamps, custom attrs, parent_id), and searchTraces against mock HTTP server', async () => {
    const masker = createSessionMasker();
    const capturedRequests: {
      method: string;
      path: string;
      apiKey: string | undefined;
      appKey: string | undefined;
      body: string;
    }[] = [];

    const { baseUrl } = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        capturedRequests.push({
          method: req.method ?? '',
          path: url.pathname,
          apiKey: req.headers['dd-api-key'] as string | undefined,
          appKey: req.headers['dd-application-key'] as string | undefined,
          body,
        });

        if (req.method === 'GET' && url.pathname === '/api/v1/validate') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ valid: true }));
          return;
        }

        if (
          req.method === 'POST' &&
          url.pathname === '/api/v2/spans/events/search'
        ) {
          const parsedBody = JSON.parse(body) as {
            data?: {
              attributes?: {
                filter?: { query?: string };
              };
            };
          };
          const query = parsedBody.data?.attributes?.filter?.query ?? '';

          if (query === `trace_id:${TRACE_HEX_1}`) {
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json');
            res.end(
              JSON.stringify({
                data: [
                  {
                    id: 'ev-2',
                    type: 'spans',
                    attributes: {
                      trace_id: TRACE_HEX_1.toUpperCase(),
                      span_id: SPAN_HEX_2,
                      parent_id: SPAN_HEX_1,
                      resource_name: 'resend.emails.send',
                      operation_name: 'http.client',
                      service: 'repo-c',
                      start_timestamp: '2024-03-14T14:00:00.200000500+02:00',
                      end_timestamp: '2024-03-14T12:00:00.350000750Z',
                      status: 'error',
                      error: 1,
                      tags: ['commit.sha:abc1234', 'env:prod'],
                      custom: {
                        egress: { provider: 'emails.send' },
                        http: { status_code: 502 },
                        error: { type: 'UpstreamError' },
                        user: { email: 'alice@example.com' },
                      },
                    },
                  },
                  {
                    id: 'ev-1',
                    type: 'spans',
                    attributes: {
                      trace_id: TRACE_HEX_1,
                      span_id: SPAN_HEX_1,
                      parent_id: '0000000000000000',
                      resource_name: 'POST /api/send',
                      operation_name: 'http.server',
                      service: 'repo-c',
                      start_timestamp: '2024-03-14T12:00:00.100000123Z',
                      end_timestamp: '2024-03-14T12:00:00.400000999Z',
                      status: 'ok',
                      custom: {
                        'commit.sha': 'abc1234',
                        http: {
                          method: 'POST',
                          route: '/api/send',
                          status_code: 200,
                        },
                        action: { name: 'sendMessage' },
                      },
                    },
                  },
                ],
              }),
            );
            return;
          }

          if (query === `trace_id:${TRACE_DEC_1}`) {
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json');
            res.end(
              JSON.stringify({
                data: [
                  {
                    id: 'ev-dec-1',
                    type: 'spans',
                    attributes: {
                      trace_id: TRACE_DEC_1,
                      span_id: '9876543210987654',
                      parent_id: '0',
                      resource_name: 'GET /health',
                      service: 'health-svc',
                      start_timestamp: '1700000000100000000',
                      end_timestamp: '1700000000150000000',
                      status: 'ok',
                    },
                  },
                ],
              }),
            );
            return;
          }

          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              data: [
                {
                  id: 'ev-search-child',
                  type: 'spans',
                  attributes: {
                    trace_id: TRACE_HEX_1,
                    span_id: SPAN_HEX_2,
                    parent_id: SPAN_HEX_1,
                    resource_name: 'db.query',
                    service: 'repo-c',
                    start_timestamp: '2024-03-14T12:00:00.200000000Z',
                    end_timestamp: '2024-03-14T12:00:00.250000000Z',
                    status: 'ok',
                    custom: { secret: 'should-not-appear' },
                  },
                },
                {
                  id: 'ev-search-root',
                  type: 'spans',
                  attributes: {
                    trace_id: TRACE_HEX_1,
                    span_id: SPAN_HEX_1,
                    parent_id: '0',
                    resource_name: 'POST /api/send',
                    service: 'repo-c',
                    start_timestamp: '2024-03-14T12:00:00.100000000Z',
                    end_timestamp: '2024-03-14T12:00:00.400000000Z',
                    status: 'ok',
                    tags: ['email:alice@example.com'],
                  },
                },
              ],
            }),
          );
          return;
        }

        res.statusCode = 404;
        res.end('not found');
      });
    });

    const adapter = createDatadogAdapter({
      apiKey: TEST_API_KEY,
      appKey: TEST_APP_KEY,
      baseUrl,
      masker,
    });

    await expect(adapter.checkReady()).resolves.toBe(true);

    const trace = await adapter.fetchTrace(TRACE_HEX_1);
    expect(trace.traceId).toBe(TRACE_HEX_1);
    expect(trace.commitSha).toBe('abc1234');
    expect(trace.spans.map((s) => s.spanId)).toEqual([SPAN_HEX_1, SPAN_HEX_2]);

    const rootSpan = trace.spans[0];
    expect(rootSpan?.parentSpanId).toBeUndefined();
    expect(rootSpan?.name).toBe('POST /api/send');
    expect(rootSpan?.startTimeUnixNano).toBe('1710417600100000123');
    expect(rootSpan?.endTimeUnixNano).toBe('1710417600400000999');
    expect(rootSpan?.statusCode).toBe('ok');
    expect(getField(rootSpan?.attributes ?? [], 'service.name')?.display).toBe(
      'repo-c',
    );
    expect(getField(rootSpan?.attributes ?? [], 'http.method')?.display).toBe(
      'POST',
    );
    expect(getField(rootSpan?.attributes ?? [], 'http.route')?.display).toBe(
      '/api/send',
    );
    expect(getField(rootSpan?.attributes ?? [], 'action.name')?.display).toBe(
      'sendMessage',
    );

    const childSpan = trace.spans[1];
    expect(childSpan?.parentSpanId).toBe(SPAN_HEX_1);
    // 2024-03-14T14:00:00.200000500+02:00 === 2024-03-14T12:00:00.200000500Z
    expect(childSpan?.startTimeUnixNano).toBe('1710417600200000500');
    expect(childSpan?.endTimeUnixNano).toBe('1710417600350000750');
    expect(childSpan?.statusCode).toBe('error');
    expect(
      getField(childSpan?.attributes ?? [], 'egress.provider')?.display,
    ).toBe('emails.send');
    expect(
      getField(childSpan?.attributes ?? [], 'http.status_code')?.display,
    ).toBe('502');
    expect(getField(childSpan?.attributes ?? [], 'error.type')?.display).toBe(
      'UpstreamError',
    );
    expect(getField(childSpan?.attributes ?? [], 'user.email')?.display).toBe(
      '[masked]',
    );

    // Decimal Datadog trace ID support
    const decTrace = await adapter.fetchTrace(TRACE_DEC_1);
    expect(decTrace.traceId).toBe(TRACE_DEC_1);
    expect(decTrace.spans[0]?.parentSpanId).toBeUndefined();

    // searchTraces returns sanitized summary preferring root span
    const summaries = await adapter.searchTraces({
      service: 'repo-c',
      limit: 25,
      from: 'now-1h',
      to: 'now',
    });
    expect(summaries).toEqual([
      {
        traceId: TRACE_HEX_1,
        service: 'repo-c',
        resourceName: 'POST /api/send',
        spanName: 'POST /api/send',
        startTimeUnixNano: '1710417600100000000',
        durationMs: 300,
        status: 'ok',
      },
    ]);

    // Verify exact read-only endpoints and auth headers
    expect(capturedRequests[0]?.method).toBe('GET');
    expect(capturedRequests[0]?.path).toBe('/api/v1/validate');
    expect(capturedRequests[0]?.apiKey).toBe(TEST_API_KEY);
    expect(capturedRequests[0]?.appKey).toBe(TEST_APP_KEY);

    const fetchBody = JSON.parse(capturedRequests[1]?.body ?? '{}') as {
      data?: {
        type?: string;
        attributes?: {
          filter?: { query?: string; from?: string; to?: string };
          page?: { limit?: number };
          sort?: string;
        };
      };
    };
    expect(fetchBody.data?.type).toBe('search_request');
    expect(fetchBody.data?.attributes?.filter?.query).toBe(
      `trace_id:${TRACE_HEX_1}`,
    );
    expect(fetchBody.data?.attributes?.page?.limit).toBe(1000);
    expect(fetchBody.data?.attributes?.sort).toBe('timestamp');

    // Invalid traceIds & searchTraces validation
    await expect(adapter.fetchTrace('bad-id')).rejects.toThrow(
      /Invalid traceId/,
    );
    await expect(
      adapter.fetchTrace('0000000000000000'),
    ).rejects.toThrow(/Invalid traceId/);
    await expect(adapter.searchTraces({ limit: 0 })).rejects.toThrow(/limit/);
    await expect(adapter.searchTraces({ limit: 201 })).rejects.toThrow(/limit/);
    await expect(adapter.searchTraces({ limit: 1.5 })).rejects.toThrow(/limit/);
    await expect(
      adapter.searchTraces({ service: 'repo-c OR *' }),
    ).rejects.toThrow(/service token/);
  });

  it('enforces 16 MiB MAX_RESPONSE_BYTES cap and omits conflicting commit.sha deterministically', async () => {
    const masker = createSessionMasker();

    const oversizedHeaderAdapter = createDatadogAdapter({
      apiKey: TEST_API_KEY,
      appKey: TEST_APP_KEY,
      baseUrl: 'http://127.0.0.1:8126',
      masker,
      fetchImpl: async () =>
        new Response('ok', {
          status: 200,
          headers: { 'content-length': String(16 * 1024 * 1024 + 1) },
        }),
    });
    await expect(
      oversizedHeaderAdapter.fetchTrace(TRACE_HEX_1),
    ).rejects.toThrow(/byte limit/);

    const oversizedStreamAdapter = createDatadogAdapter({
      apiKey: TEST_API_KEY,
      appKey: TEST_APP_KEY,
      baseUrl: 'http://127.0.0.1:8126',
      masker,
      fetchImpl: async () => {
        const chunk = new Uint8Array(1024 * 1024);
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 17) {
              controller.close();
              return;
            }
            sent += 1;
            controller.enqueue(chunk);
          },
        });
        return new Response(stream, { status: 200 });
      },
    });
    await expect(
      oversizedStreamAdapter.fetchTrace(TRACE_HEX_1),
    ).rejects.toThrow(/byte limit/);

    expect(() =>
      parseDatadogSpans('x'.repeat(16 * 1024 * 1024 + 1), masker),
    ).toThrow(/byte limit/);

    // Conflicting commit.sha across spans omits commitSha deterministically
    const conflictingTrace = parseDatadogSpans(
      {
        data: [
          {
            id: '1',
            type: 'spans',
            attributes: {
              trace_id: TRACE_HEX_1,
              span_id: SPAN_HEX_2,
              resource_name: 'step-2',
              start_timestamp: '2024-03-14T12:00:00.200000000Z',
              end_timestamp: '2024-03-14T12:00:00.300000000Z',
              custom: { 'commit.sha': 'sha-bbb' },
            },
          },
          {
            id: '2',
            type: 'spans',
            attributes: {
              trace_id: TRACE_HEX_1,
              span_id: SPAN_HEX_1,
              resource_name: 'step-1',
              start_timestamp: '2024-03-14T12:00:00.100000000Z',
              end_timestamp: '2024-03-14T12:00:00.150000000Z',
              tags: ['commit.sha:sha-aaa'],
            },
          },
        ],
      },
      masker,
    );
    expect(conflictingTrace.commitSha).toBeUndefined();
    expect(conflictingTrace.spans.map((s) => s.spanId)).toEqual([
      SPAN_HEX_1,
      SPAN_HEX_2,
    ]);
  });

  it('produces NormalizedTrace payloads that pass safety validation and stepThrough() + validateStepModel()', async () => {
    const masker = createSessionMasker();
    const { baseUrl } = await startHttpServer((req, res) => {
      if (req.url === '/api/v2/spans/events/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'root',
                type: 'spans',
                attributes: {
                  trace_id: TRACE_HEX_1,
                  span_id: SPAN_HEX_1,
                  parent_id: '0',
                  resource_name: 'POST /api/send',
                  service: 'repo-c',
                  start_timestamp: '2024-03-14T12:00:00.100000000Z',
                  end_timestamp: '2024-03-14T12:00:00.400000000Z',
                  status: 'ok',
                  custom: {
                    'commit.sha': 'deadbeef1234',
                    http: { method: 'POST', route: '/api/send' },
                  },
                },
              },
              {
                id: 'egress',
                type: 'spans',
                attributes: {
                  trace_id: TRACE_HEX_1,
                  span_id: SPAN_HEX_3,
                  parent_id: SPAN_HEX_1,
                  resource_name: 'emails.send',
                  service: 'repo-c',
                  start_timestamp: '2024-03-14T12:00:00.200000000Z',
                  end_timestamp: '2024-03-14T12:00:00.300000000Z',
                  status: 'ok',
                  custom: {
                    'commit.sha': 'deadbeef1234',
                    egress: { provider: 'emails.send' },
                    http: { status_code: 200 },
                  },
                },
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    const adapter = createDatadogAdapter({
      apiKey: TEST_API_KEY,
      appKey: TEST_APP_KEY,
      baseUrl,
      masker,
    });

    const trace = await adapter.fetchTrace(TRACE_HEX_1);
    expect(assertStepThroughPayloadSafe(trace.payloadMeta).ok).toBe(true);

    const map: CodeMap = {
      manifest: {
        schemaVersion: SCHEMA_VERSION,
        appId: 'repo-c',
        commitSha: 'deadbeef1234',
        compilerVersion: 'ts:5.9.3',
        contentHash: 'sha256:dd-test',
        languages: ['typescript'],
        sourceFileCount: 1,
      },
      entryPoints: [
        {
          id: 'ep-send',
          kind: 'http_route',
          symbol: 'handleSend',
          label: 'POST /api/send',
          file: 'src/routes/send.ts',
          line: 10,
          commitSha: 'deadbeef1234',
          astHash: 'ast-ep-send',
          language: 'typescript',
        },
      ],
      nodes: [
        {
          id: 'ep-send',
          kind: 'entry',
          symbol: 'handleSend',
          location: { file: 'src/routes/send.ts', line: 10 },
          astHash: 'ast-ep-send',
          parentId: null,
          childrenIds: ['call-email'],
          resolved: true,
        },
        {
          id: 'call-email',
          kind: 'call',
          symbol: 'sendEmail',
          location: { file: 'src/routes/send.ts', line: 22 },
          astHash: 'ast-call-email',
          parentId: 'ep-send',
          childrenIds: [],
          resolved: true,
        },
      ],
      boundaryEdges: [
        {
          id: 'edge-email',
          kind: 'http_egress',
          sourceNodeId: 'call-email',
          target: 'emails.send',
          staticKey: 'emails.send',
          resolved: true,
          location: { file: 'src/routes/send.ts', line: 22 },
        },
      ],
    };

    const stepModel = stepThrough({
      map,
      manifest: map.manifest,
      trace,
      logs: trace.logs,
    });
    expect(validateStepModel(stepModel).ok).toBe(true);
    expect(stepModel.commitSha).toBe('deadbeef1234');
    expect(stepModel.certaintySummary.evidenced).toBe(2);
    expect(stepModel.steps[0]?.certainty).toBe('Evidenced');
    expect(stepModel.steps[1]?.certainty).toBe('Evidenced');
  });

  it('passes redirect: "error" in safeFetch, accepts short trace IDs, and handles explicitEnd=0 vs null cleanly', async () => {
    const masker = createSessionMasker();
    const seenRedirects: Array<RequestRedirect | undefined> = [];

    const adapter = createDatadogAdapter({
      apiKey: TEST_API_KEY,
      appKey: TEST_APP_KEY,
      baseUrl: 'https://api.datadoghq.com',
      masker,
      fetchImpl: async (_input, init) => {
        seenRedirects.push(init?.redirect);
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'short-1',
                type: 'spans',
                attributes: {
                  trace_id: 'ABC123',
                  span_id: '1234',
                  resource_name: 'GET /short',
                  start_timestamp: '1000',
                  end_timestamp: 0,
                  duration: 500,
                  status: 'ok',
                },
              },
              {
                id: 'null-end-2',
                type: 'spans',
                attributes: {
                  trace_id: 'ABC123',
                  span_id: '5678',
                  resource_name: 'GET /null-end',
                  start_timestamp: '1000',
                  end_timestamp: null,
                  duration: 500,
                  status: 'ok',
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const trace = await adapter.fetchTrace('ABC123');
    expect(seenRedirects).toEqual(['error']);
    expect(trace.traceId).toBe('abc123');
    expect(trace.spans).toHaveLength(2);
    // explicitEnd === 0 is preserved as '0' rather than falling back to duration
    expect(trace.spans[0]?.spanId).toBe('1234');
    expect(trace.spans[0]?.endTimeUnixNano).toBe('0');
    // explicitEnd === null falls back to start + duration
    expect(trace.spans[1]?.spanId).toBe('5678');
    expect(trace.spans[1]?.endTimeUnixNano).toBe('1500');

    // All-zero short trace ID is still rejected
    await expect(adapter.fetchTrace('0')).rejects.toThrow(/Invalid traceId/);

    // Invalid JSON responses must not leak raw body snippets or secrets
    const badJsonAdapter = createDatadogAdapter({
      apiKey: TEST_API_KEY,
      appKey: TEST_APP_KEY,
      baseUrl: 'https://api.datadoghq.com',
      masker,
      fetchImpl: async () =>
        new Response(`RAW_DD_BODY_${TEST_API_KEY}_INVALID`, { status: 200 }),
    });
    let ddErr: unknown;
    try {
      await badJsonAdapter.fetchTrace(TRACE_HEX_1);
    } catch (err) {
      ddErr = err;
    }
    expect(ddErr).toBeInstanceOf(Error);
    expect((ddErr as Error).message).toBe(
      'Datadog HTTP response contained invalid JSON',
    );
    expect((ddErr as Error).message).not.toContain('RAW_DD_BODY');
    expect((ddErr as Error).message).not.toContain(TEST_API_KEY);
  });
});
