import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createTauriRustAdapter } from '@rewind/adapter-tauri-rust';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { createLokiAdapter } from '@rewind/adapter-loki';
import { validateStepModel } from '@rewind/core-model';
import { stepThrough } from '@rewind/evidence-engine';
import { buildCodeMap } from '@rewind/map-builder';
import { MaskerRefusalError, createSessionMasker } from '@rewind/masker';
import { createTempoAdapter, parseOtlpTrace } from '../index.js';

const REPO_A = process.env['REWIND_REPO_A'] ?? '';
const REPO_A_REF = '03954ff';

const REPO_B = process.env['REWIND_REPO_B'] ?? '';
const REPO_B_REF = 'effb09f';

const REPO_C = process.env['REWIND_REPO_C'] ?? '';
const REPO_C_REF = 'origin/main';

const TRACE_HEX_1 = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_HEX_1 = '00f067aa0ba902b7';
const SPAN_HEX_2 = 'b7ad6b7169203331';

function hexToBase64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64');
}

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

describe('parseOtlpTrace & TempoAdapter units', () => {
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

  it('decodes base64/hex IDs, OTLP AnyValue types, error status, and masks PII + statusMessage', () => {
    const masker = createSessionMasker();
    const traceBase64 = hexToBase64(TRACE_HEX_1);
    const span1Base64 = hexToBase64(SPAN_HEX_1);
    const span2Base64 = hexToBase64(SPAN_HEX_2);

    const otlpPayload = {
      batches: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'repo-a' } },
              { key: 'commit.sha', value: { stringValue: '03954ff' } },
              { key: 'host.secret', value: { stringValue: 'secret-node-1' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: traceBase64,
                  spanId: span2Base64,
                  parentSpanId: span1Base64,
                  name: 'resend.emails.send',
                  startTimeUnixNano: '1700000000200000000',
                  endTimeUnixNano: '1700000000350000000',
                  attributes: [
                    {
                      key: 'egress.provider',
                      value: { stringValue: 'emails.send' },
                    },
                    {
                      key: 'http.status_code',
                      value: { intValue: '502' },
                    },
                    {
                      key: 'latency.ms',
                      value: { doubleValue: 150.5 },
                    },
                    {
                      key: 'retry.enabled',
                      value: { boolValue: true },
                    },
                    {
                      key: 'email',
                      value: { stringValue: 'alice@example.com' },
                    },
                    {
                      key: 'tags',
                      value: {
                        arrayValue: {
                          values: [{ stringValue: 'pii-tag' }],
                        },
                      },
                    },
                    {
                      key: 'nested',
                      value: {
                        kvlistValue: {
                          values: [
                            {
                              key: 'token',
                              value: { stringValue: 'Bearer tok-123' },
                            },
                          ],
                        },
                      },
                    },
                  ],
                  status: {
                    code: 'STATUS_CODE_ERROR',
                    message: 'Upstream failed for alice@example.com',
                  },
                },
                {
                  traceId: TRACE_HEX_1.toUpperCase(),
                  spanId: SPAN_HEX_1.toUpperCase(),
                  parentSpanId: '0000000000000000',
                  name: 'sendMessage',
                  startTimeUnixNano: '1700000000100000000',
                  endTimeUnixNano: '1700000000400000000',
                  attributes: [
                    {
                      key: 'action.name',
                      value: { stringValue: 'sendMessage' },
                    },
                    {
                      key: 'name',
                      value: { stringValue: 'Alice Secret' },
                    },
                  ],
                  status: { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    };

    const normalized = parseOtlpTrace(otlpPayload, masker);
    expect(normalized.traceId).toBe(TRACE_HEX_1);
    expect(normalized.commitSha).toBe('03954ff');
    expect(normalized.payloadMeta).toEqual({
      revealed: false,
      readOnly: true,
      source: 'live_trace',
    });

    // Sorted deterministically by (startTimeUnixNano, spanId)
    expect(normalized.spans.map((s) => s.spanId)).toEqual([
      SPAN_HEX_1,
      SPAN_HEX_2,
    ]);

    const rootSpan = normalized.spans[0];
    expect(rootSpan?.parentSpanId).toBeUndefined();
    expect(rootSpan?.statusCode).toBe('ok');
    expect(getField(rootSpan?.attributes ?? [], 'service.name')?.display).toBe(
      'repo-a',
    );
    expect(getField(rootSpan?.attributes ?? [], 'action.name')?.display).toBe(
      'sendMessage',
    );
    expect(getField(rootSpan?.attributes ?? [], 'name')?.display).toBe(
      '[masked]',
    );

    const childSpan = normalized.spans[1];
    expect(childSpan?.parentSpanId).toBe(SPAN_HEX_1);
    expect(childSpan?.statusCode).toBe('error');
    expect(childSpan?.statusMessage).toBe('[masked]');
    expect(
      getField(childSpan?.attributes ?? [], 'egress.provider')?.display,
    ).toBe('emails.send');
    expect(
      getField(childSpan?.attributes ?? [], 'http.status_code')?.display,
    ).toBe('502');
    expect(getField(childSpan?.attributes ?? [], 'email')?.display).toBe(
      '[masked]',
    );
    expect(getField(childSpan?.attributes ?? [], 'email')?.fingerprint).toMatch(
      /^hmac-sha256:[0-9a-f]{64}$/,
    );
    expect(getField(childSpan?.attributes ?? [], 'host.secret')?.display).toBe(
      '[masked]',
    );
    expect(getField(childSpan?.attributes ?? [], 'tags')?.display).toBe(
      '[masked]',
    );
    expect(getField(childSpan?.attributes ?? [], 'nested')?.display).toBe(
      '[masked]',
    );

    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('Alice Secret');
    expect(serialized).not.toContain('secret-node-1');
    expect(serialized).not.toContain('tok-123');
    expect(serialized).not.toContain('pii-tag');
  });

  it('refuses revealed: true and non-sandbox readOnly: false payloads', () => {
    const masker = createSessionMasker();
    expect(() =>
      parseOtlpTrace({ batches: [] }, masker, {
        traceId: TRACE_HEX_1,
        payloadMeta: {
          revealed: true,
          readOnly: true,
          source: 'live_trace',
        },
      }),
    ).toThrow(MaskerRefusalError);

    expect(() =>
      parseOtlpTrace({ batches: [] }, masker, {
        traceId: TRACE_HEX_1,
        payloadMeta: {
          revealed: false,
          readOnly: false,
          source: 'live_trace',
        },
      }),
    ).toThrow(MaskerRefusalError);
  });

  it('supports checkReady, searchTraces, fetchTrace, and HTTP error handling', async () => {
    const { baseUrl } = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/ready') {
        res.statusCode = 200;
        res.end('ready');
        return;
      }
      if (url.pathname === '/api/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            traces: [
              {
                traceID: TRACE_HEX_1.toUpperCase(),
                rootServiceName: 'repo-a',
                rootTraceName: 'sendMessage',
                startTimeUnixNano: '1700000000100000000',
                durationMs: 300,
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === `/api/traces/${TRACE_HEX_1}`) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            batches: [
              {
                resource: {
                  attributes: [
                    { key: 'service.name', value: { stringValue: 'repo-a' } },
                  ],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId: TRACE_HEX_1,
                        spanId: SPAN_HEX_1,
                        name: 'sendMessage',
                        startTimeUnixNano: '1700000000100000000',
                        endTimeUnixNano: '1700000000400000000',
                        status: { code: 1 },
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('trace not found');
    });

    const masker = createSessionMasker();
    const tempo = createTempoAdapter({ baseUrl, masker });

    expect(await tempo.checkReady()).toBe(true);

    const summaries = await tempo.searchTraces({
      serviceName: 'repo-a',
      tags: { 'http.route': '/contact' },
      limit: 10,
      startEpochSec: 1700000000,
      endEpochSec: 1700003600,
    });
    expect(summaries).toEqual([
      {
        traceID: TRACE_HEX_1,
        rootServiceName: 'repo-a',
        rootTraceName: 'sendMessage',
        startTimeUnixNano: '1700000000100000000',
        durationMs: 300,
      },
    ]);

    const trace = await tempo.fetchTrace(TRACE_HEX_1);
    expect(trace.traceId).toBe(TRACE_HEX_1);
    expect(trace.spans).toHaveLength(1);

    await expect(
      tempo.fetchTrace('00000000000000000000000000000000'),
    ).rejects.toThrow(/HTTP 404/);
    await expect(tempo.fetchTrace('bad-trace-id!')).rejects.toThrow(
      /Invalid traceId/,
    );
  });

  it('validates baseUrl, bounds HTTP responses, rejects invalid IDs/tags, sorts BigInt nano, omits conflicting commitSha, and prevents prototype pollution', async () => {
    const masker = createSessionMasker();

    expect(() =>
      createTempoAdapter({ baseUrl: 'ftp://127.0.0.1:3200', masker }),
    ).toThrow(/Unsupported Tempo baseUrl protocol/);
    expect(() =>
      createTempoAdapter({ baseUrl: 'http://user:pass@127.0.0.1:3200', masker }),
    ).toThrow(/credentials/);
    expect(() =>
      createTempoAdapter({ baseUrl: 'http://127.0.0.1:3200?foo=bar', masker }),
    ).toThrow(/query strings/);
    expect(() =>
      createTempoAdapter({ baseUrl: 'http://127.0.0.1:3200#frag', masker }),
    ).toThrow(/fragments/);
    expect(() =>
      createTempoAdapter({ baseUrl: 'http://127.0.0.1:3200', timeoutMs: -1, masker }),
    ).toThrow(/timeoutMs/);

    // URL-safe base64 IDs, BigInt numeric sorting, all-zero rejection, proto-pollution guard, and conflicting commit.sha omission
    const traceBase64Url = Buffer.from(TRACE_HEX_1, 'hex').toString('base64url');
    const span1Base64Url = Buffer.from(SPAN_HEX_1, 'hex').toString('base64url');
    const span2Base64Url = Buffer.from(SPAN_HEX_2, 'hex').toString('base64url');
    const zeroBase64 = Buffer.alloc(8).toString('base64');

    const payload = JSON.parse(
      JSON.stringify({
        batches: [
          {
            resource: {
              attributes: [
                { key: 'commit.sha', value: { stringValue: 'commit-aaa' } },
                { key: '__proto__', value: { stringValue: 'bad-proto' } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: traceBase64Url,
                    spanId: span2Base64Url,
                    parentSpanId: zeroBase64,
                    name: 'later',
                    startTimeUnixNano: '1000000000',
                    endTimeUnixNano: '1000000050',
                    attributes: [
                      { key: 'constructor', value: { stringValue: 'bad-ctor' } },
                      {
                        key: 'kv',
                        value: {
                          kvlistValue: {
                            values: [{ key: 'prototype', value: { stringValue: 'x' } }],
                          },
                        },
                      },
                    ],
                  },
                  {
                    traceId: traceBase64Url,
                    spanId: 'not-valid-id',
                    name: 'dropped-invalid-id',
                    startTimeUnixNano: '500',
                    endTimeUnixNano: '600',
                  },
                  {
                    traceId: traceBase64Url,
                    spanId: '0000000000000000',
                    name: 'dropped-zero-id',
                    startTimeUnixNano: '500',
                    endTimeUnixNano: '600',
                  },
                ],
              },
            ],
          },
          {
            resource: {
              attributes: [
                { key: 'commit.sha', value: { stringValue: 'commit-bbb' } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: traceBase64Url,
                    spanId: span1Base64Url,
                    name: 'earlier',
                    startTimeUnixNano: '999999999',
                    endTimeUnixNano: '1000000000',
                  },
                ],
              },
            ],
          },
        ],
      }),
    ) as unknown;

    const parsed = parseOtlpTrace(payload, masker);
    expect(parsed.traceId).toBe(TRACE_HEX_1);
    expect(parsed.commitSha).toBeUndefined();
    expect(parsed.spans.map((s) => s.spanId)).toEqual([SPAN_HEX_1, SPAN_HEX_2]);
    expect(parsed.spans[1]?.parentSpanId).toBeUndefined();
    expect(({} as Record<string, unknown>)['bad-proto']).toBeUndefined();
    for (const sp of parsed.spans) {
      expect(
        sp.attributes.some(
          (a) =>
            a.key === '__proto__' ||
            a.key === 'constructor' ||
            a.key === 'prototype',
        ),
      ).toBe(false);
    }

    // searchTraces input validation
    const validatedTempo = createTempoAdapter({
      baseUrl: 'http://127.0.0.1:3200',
      masker,
      fetchImpl: async () => new Response(JSON.stringify({ traces: [] }), { status: 200 }),
    });
    await expect(
      validatedTempo.searchTraces({ tags: { 'bad key': 'val' } }),
    ).rejects.toThrow(/Invalid Tempo search/);
    await expect(
      validatedTempo.searchTraces({ tags: { key: 'bad=val' } }),
    ).rejects.toThrow(/Invalid Tempo search/);
    await expect(
      validatedTempo.searchTraces({ limit: 0 }),
    ).rejects.toThrow(/positive integer/);
    await expect(
      validatedTempo.searchTraces({ startEpochSec: -10 }),
    ).rejects.toThrow(/finite positive/);

    // Bounded HTTP response enforcement
    const oversizedTempo = createTempoAdapter({
      baseUrl: 'http://127.0.0.1:3200',
      masker,
      fetchImpl: async () =>
        new Response('ok', {
          status: 200,
          headers: { 'content-length': String(17 * 1024 * 1024) },
        }),
    });
    await expect(oversizedTempo.fetchTrace(TRACE_HEX_1)).rejects.toThrow(/byte limit/);

    // Sanitized/truncated error snippet on HTTP failure
    const errTempo = createTempoAdapter({
      baseUrl: 'http://127.0.0.1:3200',
      masker,
      fetchImpl: async () =>
        new Response(`fail\u0007\n${'y'.repeat(500)}`, { status: 502 }),
    });
    await expect(errTempo.fetchTrace(TRACE_HEX_1)).rejects.toThrow(
      /HTTP 502: fail y{195}$/,
    );

    // Non-loopback http:// is refused; https:// and loopback http://[::1] are permitted
    expect(() =>
      createTempoAdapter({ baseUrl: 'http://tempo.prod.example.com:3200', masker }),
    ).toThrow(/loopback hosts/i);
    expect(() =>
      createTempoAdapter({ baseUrl: 'https://tempo.prod.example.com:3200', masker }),
    ).not.toThrow();
    expect(() =>
      createTempoAdapter({ baseUrl: 'http://[::1]:3200', masker }),
    ).not.toThrow();

    // Passes redirect: 'error' and strips raw body snippets from invalid JSON errors
    let seenRedirect: RequestRedirect | undefined;
    const invalidJsonTempo = createTempoAdapter({
      baseUrl: 'https://tempo.prod.example.com:3200',
      masker,
      fetchImpl: async (_input, init) => {
        seenRedirect = init?.redirect;
        return new Response('SECRET_PII_ALICE_NOT_JSON', { status: 200 });
      },
    });
    let invalidJsonErr: unknown;
    try {
      await invalidJsonTempo.fetchTrace(TRACE_HEX_1);
    } catch (err) {
      invalidJsonErr = err;
    }
    expect(seenRedirect).toBe('error');
    expect(invalidJsonErr).toBeInstanceOf(Error);
    expect((invalidJsonErr as Error).message).toBe(
      'Tempo HTTP response contained invalid JSON',
    );
    expect((invalidJsonErr as Error).message).not.toContain('SECRET_PII_ALICE');

    // Deeply nested OTLP kvlistValue/arrayValue terminates safely at MAX_OTLP_DECODE_DEPTH
    let deepOtlpVal: Record<string, unknown> = { stringValue: 'deep-secret' };
    for (let i = 0; i < 120; i += 1) {
      deepOtlpVal = {
        kvlistValue: {
          values: [{ key: 'nested', value: deepOtlpVal }],
        },
      };
    }
    const deepParsed = parseOtlpTrace(
      {
        batches: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: TRACE_HEX_1,
                    spanId: SPAN_HEX_1,
                    name: 'deep-op',
                    startTimeUnixNano: '100',
                    endTimeUnixNano: '200',
                    attributes: [{ key: 'deep', value: deepOtlpVal }],
                  },
                ],
              },
            ],
          },
        ],
      },
      masker,
    );
    expect(deepParsed.spans).toHaveLength(1);
    expect(getField(deepParsed.spans[0]?.attributes ?? [], 'deep')?.display).toBe(
      '[masked]',
    );
  });
});

describe('P2 end-to-end mock Tempo + Loki -> SessionMasker -> stepThrough on real CodeMaps', () => {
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

  async function startMockOtelServers(config: {
    readonly tracesById: Readonly<Record<string, unknown>>;
    readonly lokiByTraceId: Readonly<Record<string, unknown>>;
  }): Promise<{ tempoUrl: string; lokiUrl: string }> {
    const tempoServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/ready') {
        res.statusCode = 200;
        res.end('ready');
        return;
      }
      const match = /^\/api\/traces\/([0-9a-f]+)$/i.exec(url.pathname);
      const traceId = match?.[1]?.toLowerCase();
      if (traceId !== undefined && config.tracesById[traceId] !== undefined) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(config.tracesById[traceId]));
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    const lokiServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/ready') {
        res.statusCode = 200;
        res.end('ready');
        return;
      }
      if (url.pathname === '/loki/api/v1/query_range') {
        const logql = url.searchParams.get('query') ?? '';
        const traceMatch = /\|[=~]\s*"(?:\(\?i\))?([0-9a-f]+)"/i.exec(logql);
        const traceId = traceMatch?.[1]?.toLowerCase();
        const payload =
          traceId !== undefined && config.lokiByTraceId[traceId] !== undefined
            ? config.lokiByTraceId[traceId]
            : { status: 'success', data: { resultType: 'streams', result: [] } };
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(payload));
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    servers.push(tempoServer, lokiServer);
    await Promise.all([
      new Promise<void>((resolve) =>
        tempoServer.listen(0, '127.0.0.1', () => resolve()),
      ),
      new Promise<void>((resolve) =>
        lokiServer.listen(0, '127.0.0.1', () => resolve()),
      ),
    ]);

    const tempoPort = (tempoServer.address() as AddressInfo).port;
    const lokiPort = (lokiServer.address() as AddressInfo).port;
    return {
      tempoUrl: `http://127.0.0.1:${String(tempoPort)}`,
      lokiUrl: `http://127.0.0.1:${String(lokiPort)}`,
    };
  }

  it.skipIf(!fs.existsSync(REPO_A))(
    'repo-a (03954ff): sendMessage evidences entry + Resend egress + Email sent log, leaves validation arm untaken, masks all PII',
    async () => {
      const { map } = await buildCodeMap({
        repoPath: REPO_A,
        ref: REPO_A_REF,
        appId: 'repo-a',
        adapters: [createTypeScriptAdapter()],
      });

      const traceId = '11111111222222223333333344444444';
      const rootSpanId = 'aaaa111122223333';
      const resendSpanId = 'bbbb111122223333';

      const { tempoUrl, lokiUrl } = await startMockOtelServers({
        tracesById: {
          [traceId]: {
            batches: [
              {
                resource: {
                  attributes: [
                    { key: 'service.name', value: { stringValue: 'repo-a' } },
                    {
                      key: 'commit.sha',
                      value: { stringValue: map.manifest.commitSha },
                    },
                  ],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId,
                        spanId: rootSpanId,
                        name: 'sendMessage',
                        startTimeUnixNano: '1700000001000000000',
                        endTimeUnixNano: '1700000001600000000',
                        attributes: [
                          {
                            key: 'action.name',
                            value: { stringValue: 'sendMessage' },
                          },
                          {
                            key: 'validation.ok',
                            value: { boolValue: true },
                          },
                          {
                            key: 'email',
                            value: { stringValue: 'visitor@secret.dev' },
                          },
                          {
                            key: 'name',
                            value: { stringValue: 'Jane Visitor' },
                          },
                          {
                            key: 'message',
                            value: {
                              stringValue:
                                'Confidential project inquiry from Jane',
                            },
                          },
                        ],
                        status: { code: 1 },
                      },
                      {
                        traceId,
                        spanId: resendSpanId,
                        parentSpanId: rootSpanId,
                        name: 'resend.emails.send',
                        startTimeUnixNano: '1700000001100000000',
                        endTimeUnixNano: '1700000001450000000',
                        attributes: [
                          {
                            key: 'egress.provider',
                            value: { stringValue: 'emails.send' },
                          },
                          {
                            key: 'email.sent',
                            value: { boolValue: true },
                          },
                          {
                            key: 'email',
                            value: { stringValue: 'visitor@secret.dev' },
                          },
                        ],
                        status: { code: 1 },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
        lokiByTraceId: {
          [traceId]: {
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
                      '1700000001500000000',
                      JSON.stringify({
                        traceId,
                        spanId: rootSpanId,
                        'log.prefix': 'Email sent successfully:',
                        message:
                          'Email sent successfully: re_secret_99 for visitor@secret.dev',
                        email: 'visitor@secret.dev',
                      }),
                    ],
                  ],
                },
              ],
            },
          },
        },
      });

      const masker = createSessionMasker();
      const tempo = createTempoAdapter({ baseUrl: tempoUrl, masker });
      const loki = createLokiAdapter({ baseUrl: lokiUrl, masker });

      const trace = await tempo.fetchTrace(traceId);
      const logs = await loki.queryLogsByTraceId(traceId);

      const stepModel = stepThrough({
        trace,
        logs,
        map,
        manifest: map.manifest,
      });

      expect(validateStepModel(stepModel).ok).toBe(true);
      expect(stepModel.commitSha).toBe(map.manifest.commitSha);

      const entryStep = stepModel.steps.find(
        (s) => s.kind === 'entry' && s.symbol === 'sendMessage',
      );
      expect(entryStep?.certainty).toBe('Evidenced');

      const resendStep = stepModel.steps.find(
        (s) => s.kind === 'call' && s.symbol === 'resend.emails.send',
      );
      expect(resendStep?.certainty).toBe('Evidenced');
      expect(resendStep?.evidence[0]?.sourceRef).toBe(resendSpanId);

      const successLogStep = stepModel.steps.find(
        (s) =>
          s.kind === 'log' &&
          s.symbol === 'console.log' &&
          s.boundaryEdges.some((e) => e.staticKey === 'Email sent successfully:'),
      );
      expect(successLogStep?.certainty).toBe('Evidenced');

      // Validation failure branch `!validatedFields.success` was NOT taken
      const validationBranch = stepModel.steps.find((s) => {
        const node = map.nodes.find((n) => n.id === s.nodeId);
        return (
          s.kind === 'branch' &&
          node?.condition === '!validatedFields.success'
        );
      });
      expect(validationBranch?.certainty).toBe("Can't tell");

      const validationArmIdx = stepModel.steps.findIndex(
        (s) => s.nodeId === `${validationBranch?.nodeId.split('#')[0] ?? ''}#n3`,
      );
      expect(validationArmIdx).toBeGreaterThan(-1);
      expect(stepModel.steps[validationArmIdx]?.certainty).toBe("Can't tell");

      // Zero raw PII in trace, logs, or StepModel
      const serialized = JSON.stringify({ trace, logs, stepModel });
      expect(serialized).not.toContain('visitor@secret.dev');
      expect(serialized).not.toContain('Jane Visitor');
      expect(serialized).not.toContain('Confidential project inquiry from Jane');
      expect(serialized).not.toContain('re_secret_99');
    },
    30_000,
  );

  it.skipIf(!fs.existsSync(REPO_B))(
    'repo-b (effb09f): GET /api/memory evidences DB query + Loki log correlation + DataTimeline across hops',
    async () => {
      const { map } = await buildCodeMap({
        repoPath: REPO_B,
        ref: REPO_B_REF,
        appId: 'repo-b',
        adapters: [createTypeScriptAdapter()],
      });

      const traceId = '55555555666666667777777788888888';
      const httpSpanId = 'cccc111122223333';
      const dbSpanId = 'dddd111122223333';

      const { tempoUrl, lokiUrl } = await startMockOtelServers({
        tracesById: {
          [traceId]: {
            batches: [
              {
                resource: {
                  attributes: [
                    {
                      key: 'service.name',
                      value: { stringValue: 'repo-b' },
                    },
                    {
                      key: 'commit.sha',
                      value: { stringValue: map.manifest.commitSha },
                    },
                  ],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId,
                        spanId: httpSpanId,
                        name: 'GET /api/memory',
                        startTimeUnixNano: '1700000002000000000',
                        endTimeUnixNano: '1700000002500000000',
                        attributes: [
                          {
                            key: 'http.method',
                            value: { stringValue: 'GET' },
                          },
                          {
                            key: 'http.route',
                            value: { stringValue: '/api/memory' },
                          },
                          {
                            key: 'userId',
                            value: { stringValue: 'usr_real_42' },
                          },
                        ],
                        status: { code: 2 },
                      },
                      {
                        traceId,
                        spanId: dbSpanId,
                        parentSpanId: httpSpanId,
                        name: 'db.prepare',
                        startTimeUnixNano: '1700000002100000000',
                        endTimeUnixNano: '1700000002250000000',
                        attributes: [
                          {
                            key: 'db.system',
                            value: { stringValue: 'sqlite' },
                          },
                          {
                            key: 'db.operation',
                            value: {
                              stringValue:
                                'SELECT * FROM user_memory WHERE userId = ?',
                            },
                          },
                          {
                            key: 'userId',
                            value: { stringValue: 'usr_real_42' },
                          },
                        ],
                        status: { code: 1 },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
        lokiByTraceId: {
          [traceId]: {
            status: 'success',
            data: {
              resultType: 'streams',
              result: [
                {
                  stream: {
                    service_name: 'repo-b',
                    level: 'error',
                  },
                  values: [
                    [
                      '1700000002400000000',
                      JSON.stringify({
                        traceId,
                        spanId: httpSpanId,
                        severity: 'error',
                        'log.prefix': 'Error reading user memory:',
                        message:
                          'Error reading user memory: corrupt JSON for usr_real_42',
                        userId: 'usr_real_42_corrupted',
                      }),
                    ],
                  ],
                },
              ],
            },
          },
        },
      });

      const masker = createSessionMasker();
      const tempo = createTempoAdapter({ baseUrl: tempoUrl, masker });
      const loki = createLokiAdapter({ baseUrl: lokiUrl, masker });

      const trace = await tempo.fetchTrace(traceId);
      const logs = await loki.queryLogsByTraceId(traceId);

      const stepModel = stepThrough({
        trace,
        logs,
        map,
        manifest: map.manifest,
      });

      expect(validateStepModel(stepModel).ok).toBe(true);
      expect(stepModel.entryPointId).toContain('server.ts');

      const entryStep = stepModel.steps.find(
        (s) => s.kind === 'entry' && s.symbol === 'GET /api/memory',
      );
      expect(entryStep?.certainty).toBe('Evidenced');

      const dbStep = stepModel.steps.find(
        (s) => s.kind === 'call' && s.symbol === 'db.prepare',
      );
      expect(dbStep?.certainty).toBe('Evidenced');
      expect(dbStep?.evidence[0]?.sourceRef).toBe(dbSpanId);

      const logStep = stepModel.steps.find(
        (s) => s.kind === 'log' && s.symbol === 'console.error',
      );
      expect(logStep?.certainty).toBe('Evidenced');
      expect(logStep?.evidence[0]?.source).toBe('log');

      const catchArm = stepModel.steps.find(
        (s) => s.kind === 'branch_arm' && s.symbol === 'catch',
      );
      expect(catchArm?.certainty).toBe('Evidenced');

      // DataTimeline correlates fingerprinted `userId` across Tempo spans + Loki log
      const userIdTimeline = stepModel.dataTimeline.find(
        (t) => t.key === 'userId',
      );
      expect(userIdTimeline).toBeDefined();
      expect(userIdTimeline?.hops.map((h) => h.status)).toEqual([
        'introduced',
        'unchanged',
        'changed',
      ]);
      expect(userIdTimeline?.mutatedBetweenHops).toEqual([[1, 2]]);
      for (const hop of userIdTimeline?.hops ?? []) {
        expect(hop.maskedValue.state).toBe('masked');
        expect(hop.maskedValue.display).toBe('[masked]');
        expect(hop.fingerprint).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
      }

      const serialized = JSON.stringify({ trace, logs, stepModel });
      expect(serialized).not.toContain('usr_real_42');
      expect(serialized).not.toContain('usr_real_42_corrupted');
    },
    30_000,
  );

  it.skipIf(!fs.existsSync(REPO_C))(
    'repo-c (origin/main): cross-IPC trace links TS ipc_invoke to Rust ipc_command',
    async () => {
      const { map } = await buildCodeMap({
        repoPath: REPO_C,
        ref: REPO_C_REF,
        appId: 'repo-c',
        adapters: [createTypeScriptAdapter(), createTauriRustAdapter()],
      });

      const uiEntry = map.entryPoints.find(
        (ep) => ep.kind === 'ui_trigger' && ep.symbol === 'App',
      );
      expect(uiEntry).toBeDefined();

      const uiInvokeEdge = map.boundaryEdges.find(
        (edge) =>
          edge.kind === 'ipc_invoke' &&
          edge.staticKey === 'ui_ready' &&
          edge.sourceNodeId.startsWith(uiEntry?.id ?? ''),
      );
      expect(uiInvokeEdge).toBeDefined();
      const rustUiReadyEntry = map.entryPoints.find(
        (ep) =>
          ep.kind === 'ipc_command' &&
          ep.file === 'src-tauri/src/lib.rs' &&
          ep.symbol === 'ui_ready',
      );
      expect(rustUiReadyEntry).toBeDefined();
      const linkedRustEntryId = uiInvokeEdge?.metadata?.['linkedEntryPointId'];
      expect(linkedRustEntryId).toBe(rustUiReadyEntry?.id);
      expect(linkedRustEntryId).toMatch(
        /^ep:ipc_command:src-tauri\/src\/lib\.rs:ui_ready:\d+$/,
      );

      const traceId = '99999999aaaaaaaabbbbbbbbcccccccc';
      const uiSpanId = 'eeee111122223333';
      const ipcSpanId = 'ffff111122223333';

      const { tempoUrl } = await startMockOtelServers({
        tracesById: {
          [traceId]: {
            batches: [
              {
                resource: {
                  attributes: [
                    {
                      key: 'service.name',
                      value: { stringValue: 'repo-c' },
                    },
                    {
                      key: 'commit.sha',
                      value: { stringValue: map.manifest.commitSha },
                    },
                  ],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId,
                        spanId: uiSpanId,
                        name: 'App',
                        startTimeUnixNano: '1700000003000000000',
                        endTimeUnixNano: '1700000003200000000',
                        attributes: [
                          {
                            key: 'code.function',
                            value: { stringValue: 'App' },
                          },
                        ],
                        status: { code: 1 },
                      },
                      {
                        traceId,
                        spanId: ipcSpanId,
                        parentSpanId: uiSpanId,
                        name: 'ipc.ui_ready',
                        startTimeUnixNano: '1700000003050000000',
                        endTimeUnixNano: '1700000003150000000',
                        attributes: [
                          {
                            key: 'command',
                            value: { stringValue: 'ui_ready' },
                          },
                        ],
                        status: { code: 1 },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
        lokiByTraceId: {},
      });

      const masker = createSessionMasker();
      const tempo = createTempoAdapter({ baseUrl: tempoUrl, masker });
      const trace = await tempo.fetchTrace(traceId);

      // 1. Step through the TS UI trigger entry point
      const uiStepModel = stepThrough({
        trace,
        logs: [],
        map,
        manifest: map.manifest,
        ...(uiEntry !== undefined ? { entryPointId: uiEntry.id } : {}),
      });
      expect(validateStepModel(uiStepModel).ok).toBe(true);

      const uiRootStep = uiStepModel.steps.find(
        (s) => s.kind === 'entry' && s.symbol === 'App',
      );
      expect(uiRootStep?.certainty).toBe('Evidenced');

      const invokeStep = uiStepModel.steps.find(
        (s) => s.kind === 'call' && s.symbol === 'invoke:ui_ready',
      );
      expect(invokeStep?.certainty).toBe('Evidenced');
      expect(invokeStep?.evidence[0]?.sourceRef).toBe(ipcSpanId);
      expect(
        invokeStep?.boundaryEdges[0]?.metadata?.['linkedEntryPointId'],
      ).toBe(linkedRustEntryId);

      // 2. Step through the linked Rust ipc_command entry point with the same trace
      const rustStepModel = stepThrough({
        trace,
        logs: [],
        map,
        manifest: map.manifest,
        ...(linkedRustEntryId !== undefined
          ? { entryPointId: linkedRustEntryId }
          : {}),
      });
      expect(validateStepModel(rustStepModel).ok).toBe(true);

      const rustRootStep = rustStepModel.steps.find(
        (s) => s.kind === 'entry' && s.symbol === 'ui_ready',
      );
      expect(rustRootStep?.certainty).toBe('Evidenced');
      expect(rustRootStep?.evidence[0]?.sourceRef).toBe(ipcSpanId);
    },
    60_000,
  );
});

describe.skipIf(process.env.REWIND_LIVE_OTEL_TEST !== '1')(
  'live otel-lgtm smoke test (opt-in)',
  () => {
    it('queries local Tempo (:3200) and Loki (:3100) readiness and search APIs', async () => {
      const masker = createSessionMasker();
      const tempo = createTempoAdapter({
        baseUrl: process.env.TEMPO_URL ?? 'http://127.0.0.1:3200',
        masker,
      });
      const loki = createLokiAdapter({
        baseUrl: process.env.LOKI_URL ?? 'http://127.0.0.1:3100',
        masker,
      });

      expect(await tempo.checkReady()).toBe(true);
      expect(await loki.checkReady()).toBe(true);

      const traces = await tempo.searchTraces({ limit: 5 });
      expect(Array.isArray(traces)).toBe(true);

      const logs = await loki.queryRange('{service_name=~".+"}', { limit: 5 });
      expect(Array.isArray(logs)).toBe(true);
    });
  },
);
