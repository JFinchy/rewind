import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { createLokiAdapter, parseLokiQueryRange } from '../index.js';

const TRACE_HEX = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_HEX = '00f067aa0ba902b7';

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

describe('parseLokiQueryRange', () => {
  it('parses JSON and plain log lines, maps stream labels, and masks PII at ingestion', () => {
    const masker = createSessionMasker();
    const rawResponse = {
      status: 'success',
      data: {
        resultType: 'streams',
        result: [
          {
            stream: {
              service_name: 'repo-a',
              detected_level: 'info',
              custom_secret: 'internal-host-secret',
            },
            values: [
              [
                '1700000000200000000',
                JSON.stringify({
                  message: 'Email sent successfully: re_12345 for alice@example.com',
                  email: 'alice@example.com',
                  authorization: 'Bearer super-secret-token',
                  traceId: TRACE_HEX.toUpperCase(),
                  span_id: SPAN_HEX,
                  'log.prefix': 'Email sent successfully',
                }),
              ],
              [
                '1700000000100000000',
                'plain line contacting bob@example.com with Bearer xyz',
              ],
              [
                '1700000000100000000',
                'plain line contacting bob@example.com with Bearer xyz',
              ],
            ],
          },
          {
            stream: {
              service_name: 'repo-b',
              level: 'WARN',
              trace_id: TRACE_HEX,
            },
            values: [
              [
                '1700000000300000000',
                JSON.stringify({
                  msg: 'User secret note for carol@example.com',
                  'logging.googleapis.com/trace': `projects/demo/traces/${TRACE_HEX}`,
                  severity: 'ERROR',
                  email: 'carol@example.com',
                }),
              ],
            ],
          },
        ],
      },
    };

    const logs = parseLokiQueryRange(rawResponse, masker);
    // Identical duplicate plain line deduplicated -> 3 logs sorted by timestampUnixNano
    expect(logs).toHaveLength(3);
    expect(logs.map((l) => l.timestampUnixNano)).toEqual([
      '1700000000100000000',
      '1700000000200000000',
      '1700000000300000000',
    ]);

    const plainLog = logs[0];
    expect(plainLog?.severity).toBe('info');
    expect(plainLog?.body.state).toBe('masked');
    expect(plainLog?.body.display).toBe('[masked]');
    expect(getField(plainLog?.attributes ?? [], 'service.name')?.state).toBe(
      'allowed',
    );
    expect(getField(plainLog?.attributes ?? [], 'service.name')?.display).toBe(
      'repo-a',
    );
    expect(getField(plainLog?.attributes ?? [], 'custom_secret')?.state).toBe(
      'masked',
    );
    expect(getField(plainLog?.attributes ?? [], 'log.prefix')).toBeUndefined();

    const jsonLog = logs[1];
    expect(jsonLog?.traceId).toBe(TRACE_HEX);
    expect(jsonLog?.spanId).toBe(SPAN_HEX);
    expect(jsonLog?.severity).toBe('info');
    expect(jsonLog?.body.state).toBe('masked');
    expect(jsonLog?.body.display).toBe('[masked]');
    expect(getField(jsonLog?.attributes ?? [], 'log.prefix')?.state).toBe(
      'allowed',
    );
    expect(getField(jsonLog?.attributes ?? [], 'log.prefix')?.display).toBe(
      'Email sent successfully',
    );
    const emailAttr = getField(jsonLog?.attributes ?? [], 'email');
    expect(emailAttr?.state).toBe('masked');
    expect(emailAttr?.display).toBe('[masked]');
    expect(emailAttr?.fingerprint).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    const authAttr = getField(jsonLog?.attributes ?? [], 'authorization');
    expect(authAttr?.state).toBe('masked');
    expect(authAttr?.display).toBe('[masked]');

    const gcpLog = logs[2];
    expect(gcpLog?.traceId).toBe(TRACE_HEX);
    expect(gcpLog?.severity).toBe('error');
    // Without explicit log.prefix/log_prefix, message PII must NEVER leak into log.prefix
    expect(getField(gcpLog?.attributes ?? [], 'log.prefix')).toBeUndefined();

    // Ensure zero raw PII appears anywhere in serialized TelemetryLog[]
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('bob@example.com');
    expect(serialized).not.toContain('carol@example.com');
    expect(serialized).not.toContain('super-secret-token');
    expect(serialized).not.toContain('internal-host-secret');
    expect(serialized).not.toContain('re_12345');
  });

  it('produces deterministic ordering for logs at the same timestamp', () => {
    const masker = createSessionMasker();
    const raw = {
      status: 'success',
      data: {
        result: [
          {
            stream: { service_name: 'svc' },
            values: [
              ['1700000000000000000', '{"msg":"alpha"}'],
              ['1700000000000000000', '{"msg":"beta"}'],
            ],
          },
        ],
      },
    };
    const first = parseLokiQueryRange(raw, masker);
    const second = parseLokiQueryRange(
      {
        status: 'success',
        data: {
          result: [
            {
              stream: { service_name: 'svc' },
              values: [
                ['1700000000000000000', '{"msg":"beta"}'],
                ['1700000000000000000', '{"msg":"alpha"}'],
              ],
            },
          ],
        },
      },
      masker,
    );
    expect(first).toEqual(second);
    expect(first[0]?.logId.localeCompare(first[1]?.logId ?? '')).toBeLessThan(
      0,
    );
  });
});

describe('createLokiAdapter HTTP client', () => {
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

  async function startServer(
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

  it('checks readiness and queries logs by traceId via HTTP while rejecting LogQL injection', async () => {
    const recordedUrls: string[] = [];
    let readyOk = true;

    const { baseUrl } = await startServer((req, res) => {
      const url = req.url ?? '/';
      recordedUrls.push(url);
      if (url === '/ready') {
        res.statusCode = readyOk ? 200 : 503;
        res.end(readyOk ? 'ready' : 'not ready');
        return;
      }
      if (url.startsWith('/loki/api/v1/query_range')) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'streams',
              result: [
                {
                  stream: {
                    service_name: 'repo-a',
                    severity_text: 'INFO',
                  },
                  values: [
                    [
                      '1700000000500000000',
                      JSON.stringify({
                        traceId: TRACE_HEX,
                        spanId: SPAN_HEX,
                        log_prefix: 'Email sent successfully',
                        message: 'Email sent successfully: user@secret.test',
                        email: 'user@secret.test',
                      }),
                    ],
                  ],
                },
              ],
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    const masker = createSessionMasker();
    const adapter = createLokiAdapter({
      baseUrl: `${baseUrl}/`,
      masker,
    });

    expect(await adapter.checkReady()).toBe(true);
    readyOk = false;
    expect(await adapter.checkReady()).toBe(false);

    const logs = await adapter.queryLogsByTraceId(TRACE_HEX.toUpperCase(), {
      limit: 50,
      direction: 'forward',
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]?.traceId).toBe(TRACE_HEX);
    expect(getField(logs[0]?.attributes ?? [], 'log.prefix')?.display).toBe(
      'Email sent successfully',
    );
    expect(getField(logs[0]?.attributes ?? [], 'email')?.display).toBe(
      '[masked]',
    );
    expect(JSON.stringify(logs)).not.toContain('user@secret.test');

    const queryUrl = new URL(recordedUrls[2] ?? '', baseUrl);
    expect(queryUrl.pathname).toBe('/loki/api/v1/query_range');
    expect(queryUrl.searchParams.get('query')).toBe(
      `{service_name=~".+"} |~ "(?i)${TRACE_HEX}"`,
    );
    expect(queryUrl.searchParams.get('limit')).toBe('50');
    expect(queryUrl.searchParams.get('direction')).toBe('forward');

    // Reject LogQL injection attempts
    await expect(
      adapter.queryLogsByTraceId(`${TRACE_HEX}" |= "secret`),
    ).rejects.toThrow(/Invalid traceId/);
    await expect(adapter.queryLogsByTraceId('not-hex')).rejects.toThrow(
      /Invalid traceId/,
    );
    await expect(adapter.queryLogsByTraceId('1234')).rejects.toThrow(
      /Invalid traceId/,
    );
  });

  it('validates baseUrl, bounds HTTP responses, prevents prototype pollution, sorts by BigInt nano, and post-filters queryLogsByTraceId', async () => {
    const masker = createSessionMasker();

    expect(() =>
      createLokiAdapter({ baseUrl: 'file:///etc/passwd', masker }),
    ).toThrow(/Unsupported Loki baseUrl protocol/);
    expect(() =>
      createLokiAdapter({ baseUrl: 'http://user:pass@127.0.0.1:3100', masker }),
    ).toThrow(/credentials/);
    expect(() =>
      createLokiAdapter({ baseUrl: 'http://127.0.0.1:3100?q=1', masker }),
    ).toThrow(/query strings/);
    expect(() =>
      createLokiAdapter({ baseUrl: 'http://127.0.0.1:3100#frag', masker }),
    ).toThrow(/fragments/);

    // BigInt numeric nanosecond sorting + prototype pollution protection
    const protoPayload = JSON.parse(
      `{
        "status": "success",
        "data": {
          "result": [
            {
              "stream": { "service_name": "svc", "__proto__": "polluted", "constructor": "bad" },
              "values": [
                ["1000000000", "{\\"msg\\":\\"later\\"}"],
                ["999999999", "{\\"msg\\":\\"earlier\\", \\"__proto__\\": {\\"polluted\\": true}}"],
                ["not-a-ts", "{\\"msg\\":\\"invalid-ts\\"}"]
              ]
            }
          ]
        }
      }`,
    ) as unknown;
    const logs = parseLokiQueryRange(protoPayload, masker);
    expect(logs.map((l) => l.timestampUnixNano)).toEqual([
      '0',
      '999999999',
      '1000000000',
    ]);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    for (const log of logs) {
      expect(
        log.attributes.some(
          (a) =>
            a.key === '__proto__' ||
            a.key === 'constructor' ||
            a.key === 'prototype',
        ),
      ).toBe(false);
    }

    // Oversized response rejected by MAX_RESPONSE_BYTES (16 MiB)
    const oversizedAdapter = createLokiAdapter({
      baseUrl: 'http://127.0.0.1:3100',
      masker,
      fetchImpl: async () =>
        new Response('ok', {
          status: 200,
          headers: { 'content-length': String(17 * 1024 * 1024) },
        }),
    });
    await expect(
      oversizedAdapter.queryRange('{service_name=~".+"}'),
    ).rejects.toThrow(/byte limit/);

    // Sanitized/truncated error snippet on HTTP 500
    const longErrAdapter = createLokiAdapter({
      baseUrl: 'http://127.0.0.1:3100',
      masker,
      fetchImpl: async () =>
        new Response(`err:\u0007\n${'x'.repeat(500)}`, { status: 500 }),
    });
    await expect(
      longErrAdapter.queryRange('{service_name=~".+"}'),
    ).rejects.toThrow(/HTTP 500: err: x{195}$/);

    // Post-filtering in queryLogsByTraceId drops logs with a different extracted traceId
    const otherTrace = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const postFilterAdapter = createLokiAdapter({
      baseUrl: 'http://127.0.0.1:3100',
      masker,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: 'success',
            data: {
              result: [
                {
                  stream: { service_name: 'svc' },
                  values: [
                    [
                      '1700000000100000000',
                      JSON.stringify({
                        traceId: TRACE_HEX.toUpperCase(),
                        message: 'matching trace',
                      }),
                    ],
                    [
                      '1700000000200000000',
                      JSON.stringify({
                        traceId: otherTrace,
                        message: `mentioned ${TRACE_HEX} in body`,
                      }),
                    ],
                    [
                      '1700000000300000000',
                      `plain log mentioning ${TRACE_HEX} without structured traceId`,
                    ],
                  ],
                },
              ],
            },
          }),
          { status: 200 },
        ),
    });

    const filtered = await postFilterAdapter.queryLogsByTraceId(TRACE_HEX);
    expect(filtered).toHaveLength(2);
    expect(filtered.map((l) => l.traceId)).toEqual([TRACE_HEX, undefined]);

    // Enforces https: for non-loopback hosts, passes redirect: 'error', and omits raw body on invalid JSON
    expect(() =>
      createLokiAdapter({ baseUrl: 'http://loki.prod.example.com:3100', masker }),
    ).toThrow(/loopback hosts/i);
    expect(() =>
      createLokiAdapter({
        baseUrl: 'https://loki.prod.example.com:3100',
        masker,
      }),
    ).not.toThrow();
    expect(() =>
      createLokiAdapter({ baseUrl: 'http://[::1]:3100', masker }),
    ).not.toThrow();

    let seenRedirect: RequestRedirect | undefined;
    const badJsonAdapter = createLokiAdapter({
      baseUrl: 'https://loki.prod.example.com:3100',
      masker,
      fetchImpl: async (_input, init) => {
        seenRedirect = init?.redirect;
        return new Response('SECRET_LOKI_BODY_NOT_JSON', { status: 200 });
      },
    });
    let jsonErr: unknown;
    try {
      await badJsonAdapter.queryRange('{service_name=~".+"}');
    } catch (err) {
      jsonErr = err;
    }
    expect(seenRedirect).toBe('error');
    expect(jsonErr).toBeInstanceOf(Error);
    expect((jsonErr as Error).message).toBe(
      'Loki HTTP response contained invalid JSON',
    );
    expect((jsonErr as Error).message).not.toContain('SECRET_LOKI_BODY');
  });
});
