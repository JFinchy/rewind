import { describe, expect, it } from 'vitest';
import { MaskerRefusalError, createSessionMasker } from '@rewind/masker';
import { createJaegerAdapter, parseJaegerTrace } from '../index.js';

const TRACE_HEX = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_HEX = '00f067aa0ba902b7';

describe('Jaeger adapter PII & security invariants', () => {
  it('scrubs PII in Jaeger process tags, span tags, status descriptions, and span logs', () => {
    const masker = createSessionMasker();

    const payload = {
      data: [
        {
          traceID: TRACE_HEX,
          processes: {
            p1: {
              serviceName: 'checkout-service',
              tags: [
                { key: 'user.email', type: 'string', value: 'alice@secret.org' },
                { key: 'api.key', type: 'string', value: 'sk_live_987654321' },
              ],
            },
          },
          spans: [
            {
              traceID: TRACE_HEX,
              spanID: SPAN_HEX,
              operationName: 'POST /checkout',
              startTime: 1_700_000_000_000_000,
              duration: 50_000,
              processID: 'p1',
              tags: [
                { key: 'http.method', type: 'string', value: 'POST' },
                { key: 'customer.ssn', type: 'string', value: '123-45-6789' },
                { key: 'error', type: 'bool', value: true },
                {
                  key: 'otel.status_description',
                  type: 'string',
                  value: 'Card declined for alice@secret.org (4111-xxxx)',
                },
              ],
              logs: [
                {
                  timestamp: 1_700_000_000_010_000,
                  fields: [
                    { key: 'level', type: 'string', value: 'error' },
                    {
                      key: 'message',
                      type: 'string',
                      value: 'Payment failed for Bearer secret-jwt-token',
                    },
                    {
                      key: 'authorization',
                      type: 'string',
                      value: 'Bearer secret-jwt-token',
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const normalized = parseJaegerTrace(payload, masker);
    expect(normalized.spans).toHaveLength(1);
    expect(normalized.logs).toHaveLength(1);

    const span = normalized.spans[0];
    expect(span?.statusMessage).toBe('[masked]');
    expect(
      span?.attributes.find((a) => a.key === 'http.method')?.display,
    ).toBe('POST');
    expect(
      span?.attributes.find((a) => a.key === 'customer.ssn')?.state,
    ).toBe('masked');
    expect(
      span?.attributes.find((a) => a.key === 'customer.ssn')?.display,
    ).toBe('[masked]');
    expect(
      span?.attributes.find((a) => a.key === 'customer.ssn')?.fingerprint,
    ).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);

    const log = normalized.logs[0];
    expect(log?.body.state).toBe('masked');
    expect(log?.body.display).toBe('[masked]');
    expect(
      log?.attributes.find((a) => a.key === 'authorization')?.display,
    ).toBe('[masked]');

    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain('alice@secret.org');
    expect(serialized).not.toContain('sk_live_987654321');
    expect(serialized).not.toContain('123-45-6789');
    expect(serialized).not.toContain('4111-xxxx');
    expect(serialized).not.toContain('secret-jwt-token');
  });

  it('refuses revealed: true and non-sandbox readOnly: false payloads', async () => {
    const masker = createSessionMasker();

    expect(() =>
      parseJaegerTrace({ data: [] }, masker, {
        traceId: TRACE_HEX,
        payloadMeta: {
          revealed: true,
          readOnly: true,
          source: 'live_trace',
        },
      }),
    ).toThrow(MaskerRefusalError);

    expect(() =>
      parseJaegerTrace({ data: [] }, masker, {
        traceId: TRACE_HEX,
        payloadMeta: {
          revealed: false,
          readOnly: false,
          source: 'live_trace',
        },
      }),
    ).toThrow(MaskerRefusalError);

    let fetchCalled = false;
    const adapter = createJaegerAdapter({
      baseUrl: 'http://127.0.0.1:16686',
      masker,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      },
    });

    await expect(
      adapter.fetchTrace(TRACE_HEX, {
        payloadMeta: {
          revealed: true,
          readOnly: true,
          source: 'live_trace',
        },
      }),
    ).rejects.toThrow(MaskerRefusalError);
    expect(fetchCalled).toBe(false);
  });

  it('blocks __proto__, constructor, and prototype tag keys from polluting Object.prototype', () => {
    const masker = createSessionMasker();
    const raw = JSON.parse(
      JSON.stringify({
        data: [
          {
            traceID: TRACE_HEX,
            processes: {
              __proto__: {
                serviceName: 'evil-proto',
                tags: [{ key: 'polluted', value: 'yes' }],
              },
              p1: {
                serviceName: 'safe-svc',
                tags: [
                  { key: '__proto__', value: { admin: true } },
                  { key: 'constructor', value: 'ctor-payload' },
                ],
              },
            },
            spans: [
              {
                traceID: TRACE_HEX,
                spanID: SPAN_HEX,
                operationName: 'GET /health',
                startTime: 1_700_000_000_000_000,
                duration: 1_000,
                processID: 'p1',
                tags: [
                  { key: '__proto__', value: 'pollute-span' },
                  { key: 'prototype', value: 'proto-val' },
                ],
                logs: [
                  {
                    timestamp: 1_700_000_000_000_500,
                    fields: [
                      { key: '__proto__', value: 'pollute-log' },
                      { key: 'constructor', value: 'ctor-log' },
                      { key: 'message', value: 'ok' },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ) as unknown;

    const normalized = parseJaegerTrace(raw, masker);
    expect(({} as Record<string, unknown>)['admin']).toBeUndefined();
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    const span = normalized.spans[0];
    expect(
      span?.attributes.some(
        (a) =>
          a.key === '__proto__' ||
          a.key === 'constructor' ||
          a.key === 'prototype',
      ),
    ).toBe(false);

    const log = normalized.logs[0];
    expect(
      log?.attributes.some(
        (a) =>
          a.key === '__proto__' ||
          a.key === 'constructor' ||
          a.key === 'prototype',
      ),
    ).toBe(false);
  });
});
