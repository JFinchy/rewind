import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  assertStepThroughPayloadSafe,
  validateStepModel,
  type CodeMap,
  type CodeMapManifest,
} from '@rewind/core-model';
import { stepThrough } from '@rewind/evidence-engine';
import { createSessionMasker } from '@rewind/masker';
import { createJaegerAdapter, parseJaegerTrace } from '../index.js';

const TRACE_HEX_1 = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_HEX_ROOT = '00f067aa0ba902b7';
const SPAN_HEX_CHILD = 'b7ad6b7169203331';
const SPAN_HEX_LATE = 'c8be7c827a314442';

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

function buildSyntheticCodeMap(commitSha: string): CodeMap {
  const manifest: CodeMapManifest = {
    schemaVersion: SCHEMA_VERSION,
    appId: 'orders-app',
    commitSha,
    compilerVersion: 'ts:5.9.3',
    contentHash: 'sha256:synthetic-jaeger-test',
    languages: ['typescript'],
    sourceFileCount: 1,
  };

  return {
    manifest,
    entryPoints: [
      {
        id: 'ep-orders',
        kind: 'http_route',
        symbol: 'createOrder',
        label: 'POST /api/orders',
        file: 'src/routes/orders.ts',
        line: 10,
        commitSha,
        astHash: 'ast-ep-orders',
        language: 'typescript',
      },
    ],
    nodes: [
      {
        id: 'n-entry',
        kind: 'entry',
        symbol: 'createOrder',
        location: { file: 'src/routes/orders.ts', line: 10 },
        astHash: 'ast-n-entry',
        parentId: null,
        childrenIds: ['n-egress', 'n-log', 'n-throw'],
        resolved: true,
      },
      {
        id: 'n-egress',
        kind: 'call',
        symbol: 'chargeCard',
        location: { file: 'src/routes/orders.ts', line: 20 },
        astHash: 'ast-n-egress',
        parentId: 'n-entry',
        childrenIds: [],
        resolved: true,
      },
      {
        id: 'n-log',
        kind: 'log',
        symbol: 'console.info',
        location: { file: 'src/routes/orders.ts', line: 25 },
        astHash: 'ast-n-log',
        parentId: 'n-entry',
        childrenIds: [],
        resolved: true,
      },
      {
        id: 'n-throw',
        kind: 'throw',
        symbol: 'throw PaymentDeclinedError',
        location: { file: 'src/routes/orders.ts', line: 30 },
        astHash: 'ast-n-throw',
        parentId: 'n-entry',
        childrenIds: [],
        resolved: true,
      },
    ],
    boundaryEdges: [
      {
        id: 'edge-egress',
        kind: 'http_egress',
        sourceNodeId: 'n-egress',
        target: 'stripe.charges.create',
        staticKey: 'stripe',
        resolved: true,
        location: { file: 'src/routes/orders.ts', line: 20 },
      },
      {
        id: 'edge-log',
        kind: 'log_call',
        sourceNodeId: 'n-log',
        target: 'console.info',
        staticKey: '[orders] payment attempt',
        resolved: true,
        location: { file: 'src/routes/orders.ts', line: 25 },
      },
      {
        id: 'edge-throw',
        kind: 'throw',
        sourceNodeId: 'n-throw',
        target: 'PaymentDeclinedError',
        staticKey: 'PaymentDeclinedError',
        resolved: true,
        location: { file: 'src/routes/orders.ts', line: 30 },
      },
    ],
  };
}

describe('JaegerAdapter & parseJaegerTrace', () => {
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

  it('supports checkReady, searchTraces, fetchTrace, CHILD_OF refs, error=true, logs, and end-to-end stepThrough', async () => {
    const commitSha = 'a1b2c3d4e5f6';
    const capturedQueries: string[] = [];

    const jaegerTrace = {
      traceID: TRACE_HEX_1.toUpperCase(),
      processes: {
        p1: {
          serviceName: 'orders-api',
          tags: [
            { key: 'commit.sha', type: 'string', value: commitSha },
            { key: 'host.ip', type: 'string', value: '10.0.0.42' },
          ],
        },
        p2: {
          serviceName: 'billing-client',
          tags: [{ key: 'commit.sha', type: 'string', value: commitSha }],
        },
      },
      spans: [
        {
          traceID: TRACE_HEX_1,
          spanID: SPAN_HEX_CHILD,
          operationName: 'stripe.charges.create',
          references: [
            {
              refType: 'FOLLOWS_FROM',
              traceID: TRACE_HEX_1,
              spanID: SPAN_HEX_LATE,
            },
            {
              refType: 'CHILD_OF',
              traceID: TRACE_HEX_1,
              spanID: SPAN_HEX_ROOT,
            },
          ],
          startTime: 1_700_000_000_200_000,
          duration: 150_000,
          processID: 'p2',
          tags: [
            { key: 'egress.provider', type: 'string', value: 'stripe' },
            { key: 'error', type: 'bool', value: true },
            {
              key: 'error.type',
              type: 'string',
              value: 'PaymentDeclinedError',
            },
          ],
          logs: [
            {
              timestamp: 1_700_000_000_250_000,
              fields: [
                { key: 'level', type: 'string', value: 'info' },
                {
                  key: 'log.prefix',
                  type: 'string',
                  value: '[orders] payment attempt',
                },
                {
                  key: 'message',
                  type: 'string',
                  value: '[orders] payment attempt for user@secret.dev',
                },
              ],
            },
          ],
        },
        {
          traceID: TRACE_HEX_1,
          spanID: SPAN_HEX_ROOT,
          operationName: 'POST /api/orders',
          references: [],
          startTime: 1_700_000_000_100_000,
          duration: 400_000,
          processID: 'p1',
          tags: [
            { key: 'http.route', type: 'string', value: '/api/orders' },
            { key: 'http.method', type: 'string', value: 'POST' },
            { key: 'otel.status_code', type: 'string', value: 'OK' },
          ],
          logs: [],
        },
      ],
    };

    const { baseUrl } = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/services') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: ['orders-api'] }));
        return;
      }
      if (url.pathname === '/api/traces') {
        capturedQueries.push(url.search);
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [jaegerTrace] }));
        return;
      }
      if (url.pathname === `/api/traces/${TRACE_HEX_1}`) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [jaegerTrace] }));
        return;
      }
      res.statusCode = 404;
      res.end('trace not found');
    });

    const masker = createSessionMasker();
    const jaeger = createJaegerAdapter({ baseUrl, masker });

    expect(await jaeger.checkReady()).toBe(true);

    const summaries = await jaeger.searchTraces({
      service: 'orders-api',
      limit: 5,
      startUs: 1_700_000_000_000_000,
      endUs: 1_700_000_001_000_000,
    });
    expect(capturedQueries[0]).toContain('service=orders-api');
    expect(capturedQueries[0]).toContain('limit=5');
    expect(capturedQueries[0]).toContain('start=1700000000000000');
    expect(capturedQueries[0]).toContain('end=1700000001000000');
    expect(summaries).toEqual([
      {
        traceId: TRACE_HEX_1,
        serviceName: 'orders-api',
        rootSpanName: 'POST /api/orders',
        startTimeUnixNano: '1700000000100000000',
        durationMs: 400,
      },
    ]);

    const trace = await jaeger.fetchTrace(TRACE_HEX_1);
    expect(assertStepThroughPayloadSafe(trace.payloadMeta).ok).toBe(true);
    expect(trace.traceId).toBe(TRACE_HEX_1);
    expect(trace.commitSha).toBe(commitSha);
    expect(trace.spans.map((s) => s.spanId)).toEqual([
      SPAN_HEX_ROOT,
      SPAN_HEX_CHILD,
    ]);

    const rootSpan = trace.spans[0];
    expect(rootSpan?.parentSpanId).toBeUndefined();
    expect(rootSpan?.statusCode).toBe('ok');
    expect(rootSpan?.startTimeUnixNano).toBe('1700000000100000000');
    expect(rootSpan?.endTimeUnixNano).toBe('1700000000500000000');
    expect(getField(rootSpan?.attributes ?? [], 'service.name')?.display).toBe(
      'orders-api',
    );
    expect(getField(rootSpan?.attributes ?? [], 'host.ip')?.display).toBe(
      '[masked]',
    );

    const childSpan = trace.spans[1];
    expect(childSpan?.parentSpanId).toBe(SPAN_HEX_ROOT);
    expect(childSpan?.statusCode).toBe('error');
    expect(getField(childSpan?.attributes ?? [], 'service.name')?.display).toBe(
      'billing-client',
    );
    expect(getField(childSpan?.attributes ?? [], 'error.type')?.display).toBe(
      'PaymentDeclinedError',
    );

    expect(trace.logs).toHaveLength(1);
    expect(trace.logs[0]?.spanId).toBe(SPAN_HEX_CHILD);
    expect(trace.logs[0]?.timestampUnixNano).toBe('1700000000250000000');
    expect(trace.logs[0]?.body.display).toBe('[masked]');
    expect(
      getField(trace.logs[0]?.attributes ?? [], 'log.prefix')?.display,
    ).toBe('[orders] payment attempt');

    const map = buildSyntheticCodeMap(commitSha);
    const stepModel = stepThrough({
      trace,
      logs: [],
      map,
      manifest: map.manifest,
    });
    expect(validateStepModel(stepModel).ok).toBe(true);
    expect(
      stepModel.steps.find((s) => s.nodeId === 'n-entry')?.certainty,
    ).toBe('Evidenced');
    expect(
      stepModel.steps.find((s) => s.nodeId === 'n-egress')?.certainty,
    ).toBe('Evidenced');
    expect(stepModel.steps.find((s) => s.nodeId === 'n-log')?.certainty).toBe(
      'Evidenced',
    );
    expect(
      stepModel.steps.find((s) => s.nodeId === 'n-throw')?.certainty,
    ).toBe('Evidenced');

    await expect(
      jaeger.fetchTrace('ffffffffffffffffffffffffffffffff'),
    ).rejects.toThrow(/HTTP 404/);
  });

  it('converts microseconds to nanoseconds via exact BigInt arithmetic, sorts numerically, and omits conflicting commitSha', () => {
    const masker = createSessionMasker();
    const payload = {
      data: [
        {
          traceID: TRACE_HEX_1,
          processes: {
            p1: {
              serviceName: 'svc-a',
              tags: [{ key: 'commit.sha', type: 'string', value: 'sha-111' }],
            },
            p2: {
              serviceName: 'svc-b',
              tags: [{ key: 'commit.sha', type: 'string', value: 'sha-222' }],
            },
          },
          spans: [
            {
              traceID: TRACE_HEX_1,
              spanID: SPAN_HEX_LATE,
              operationName: 'later-big-ts',
              // 1_000_000_000 us -> 1_000_000_000_000 ns (lexicographically < '999...')
              startTime: 1_000_000_000,
              duration: 50,
              processID: 'p2',
              tags: [],
              logs: [],
            },
            {
              traceID: TRACE_HEX_1,
              spanID: SPAN_HEX_ROOT,
              operationName: 'earlier-small-ts',
              // 999_999_999 us -> 999_999_999_000 ns
              startTime: 999_999_999,
              duration: 10,
              processID: 'p1',
              tags: [],
              logs: [],
            },
          ],
        },
      ],
    };

    const parsed = parseJaegerTrace(payload, masker);
    expect(parsed.commitSha).toBeUndefined();
    expect(parsed.spans.map((s) => s.spanId)).toEqual([
      SPAN_HEX_ROOT,
      SPAN_HEX_LATE,
    ]);
    expect(parsed.spans[0]?.startTimeUnixNano).toBe('999999999000');
    expect(parsed.spans[0]?.endTimeUnixNano).toBe('1000000009000');
    expect(parsed.spans[1]?.startTimeUnixNano).toBe('1000000000000');
    expect(parsed.spans[1]?.endTimeUnixNano).toBe('1000000050000');
  });

  it('validates baseUrl, traceId, search params, bounds HTTP responses to 16 MiB, and sanitizes error snippets', async () => {
    const masker = createSessionMasker();

    expect(() =>
      createJaegerAdapter({ baseUrl: 'ftp://127.0.0.1:16686', masker }),
    ).toThrow(/Unsupported Jaeger baseUrl protocol/);
    expect(() =>
      createJaegerAdapter({
        baseUrl: 'http://user:pass@127.0.0.1:16686',
        masker,
      }),
    ).toThrow(/credentials/);
    expect(() =>
      createJaegerAdapter({ baseUrl: 'http://127.0.0.1:16686?a=1', masker }),
    ).toThrow(/query strings/);
    expect(() =>
      createJaegerAdapter({ baseUrl: 'http://127.0.0.1:16686#hash', masker }),
    ).toThrow(/fragments/);
    expect(() =>
      createJaegerAdapter({
        baseUrl: 'http://127.0.0.1:16686',
        timeoutMs: 0,
        masker,
      }),
    ).toThrow(/timeoutMs/);

    const adapter = createJaegerAdapter({
      baseUrl: 'http://127.0.0.1:16686',
      masker,
      fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    });

    await expect(adapter.fetchTrace('not-hex!')).rejects.toThrow(
      /Invalid traceId/,
    );
    await expect(
      adapter.fetchTrace('00000000000000000000000000000000'),
    ).rejects.toThrow(/Invalid traceId/);
    await expect(
      adapter.searchTraces({ limit: -1 }),
    ).rejects.toThrow(/positive integer/);
    await expect(
      adapter.searchTraces({ startUs: 200, endUs: 100 }),
    ).rejects.toThrow(/endUs must be >= startUs/);

    const oversizedHeaderAdapter = createJaegerAdapter({
      baseUrl: 'http://127.0.0.1:16686',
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

    const oversizedStreamAdapter = createJaegerAdapter({
      baseUrl: 'http://127.0.0.1:16686',
      masker,
      fetchImpl: async () => {
        const chunk = new Uint8Array(1024 * 1024);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < 17; i += 1) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      },
    });
    await expect(
      oversizedStreamAdapter.fetchTrace(TRACE_HEX_1),
    ).rejects.toThrow(/byte limit/);

    const errAdapter = createJaegerAdapter({
      baseUrl: 'http://127.0.0.1:16686',
      masker,
      fetchImpl: async () =>
        new Response(`boom\u0007\n${'z'.repeat(400)}`, { status: 500 }),
    });
    await expect(errAdapter.fetchTrace(TRACE_HEX_1)).rejects.toThrow(
      /^Jaeger fetchTrace\([0-9a-f]+\) failed with HTTP 500: boom z{195}$/,
    );
    expect(await errAdapter.checkReady()).toBe(false);

    // Enforces https: for non-loopback hosts, passes redirect: 'error', and omits raw body on invalid JSON
    expect(() =>
      createJaegerAdapter({
        baseUrl: 'http://jaeger.prod.example.com:16686',
        masker,
      }),
    ).toThrow(/loopback hosts/i);
    expect(() =>
      createJaegerAdapter({
        baseUrl: 'https://jaeger.prod.example.com:16686',
        masker,
      }),
    ).not.toThrow();
    expect(() =>
      createJaegerAdapter({ baseUrl: 'http://[::1]:16686', masker }),
    ).not.toThrow();

    let seenRedirect: RequestRedirect | undefined;
    const badJsonAdapter = createJaegerAdapter({
      baseUrl: 'https://jaeger.prod.example.com:16686',
      masker,
      fetchImpl: async (_input, init) => {
        seenRedirect = init?.redirect;
        return new Response('SECRET_JAEGER_TOKEN_INVALID_JSON', { status: 200 });
      },
    });
    let jsonErr: unknown;
    try {
      await badJsonAdapter.fetchTrace(TRACE_HEX_1);
    } catch (err) {
      jsonErr = err;
    }
    expect(seenRedirect).toBe('error');
    expect(jsonErr).toBeInstanceOf(Error);
    expect((jsonErr as Error).message).toBe(
      'Jaeger HTTP response contained invalid JSON',
    );
    expect((jsonErr as Error).message).not.toContain('SECRET_JAEGER_TOKEN');
  });
});
