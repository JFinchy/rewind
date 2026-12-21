import { describe, expect, it } from 'vitest';
import { MaskerRefusalError, createSessionMasker } from '@rewind/masker';
import { createDatadogAdapter, parseDatadogSpans } from '../index.js';

const TRACE_HEX_1 = '65f1a2b3c4d5e6f708192a3b4c5d6e7f';
const SPAN_HEX_1 = '00f067aa0ba902b7';

const SECRET_API_KEY = 'dd-secret-api-key-999988887777';
const SECRET_APP_KEY = 'dd-secret-app-key-111122223333';

describe('DatadogAdapter zero-PII & zero-credential invariants', () => {
  it('never leaks raw PII, apiKey, or appKey in fetchTrace or searchTraces outputs', async () => {
    const masker = createSessionMasker();

    const adapter = createDatadogAdapter({
      apiKey: SECRET_API_KEY,
      appKey: SECRET_APP_KEY,
      baseUrl: 'http://127.0.0.1:8126',
      masker,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: 'span-1',
                type: 'spans',
                attributes: {
                  trace_id: TRACE_HEX_1,
                  span_id: SPAN_HEX_1,
                  parent_id: '0',
                  resource_name: `POST /login ${SECRET_API_KEY}`,
                  operation_name: 'http.server',
                  service: `auth-${SECRET_APP_KEY}`,
                  start_timestamp: '2024-03-14T12:00:00.100000000Z',
                  end_timestamp: '2024-03-14T12:00:00.200000000Z',
                  status: 'error',
                  status_message: 'Invalid token Bearer super-secret-jwt for bob@example.com',
                  tags: [
                    'email:bob@example.com',
                    `leaked_api:${SECRET_API_KEY}`,
                    `leaked_app:${SECRET_APP_KEY}`,
                  ],
                  custom: {
                    user: {
                      email: 'bob@example.com',
                      fullName: 'Bob Sensitive',
                      ssn: '123-45-6789',
                    },
                    auth: {
                      apiKeyEcho: SECRET_API_KEY,
                      appKeyEcho: SECRET_APP_KEY,
                      token: 'Bearer super-secret-jwt',
                    },
                  },
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });

    const trace = await adapter.fetchTrace(TRACE_HEX_1);
    const traceJson = JSON.stringify(trace);

    expect(traceJson).not.toContain(SECRET_API_KEY);
    expect(traceJson).not.toContain(SECRET_APP_KEY);
    expect(traceJson).not.toContain('bob@example.com');
    expect(traceJson).not.toContain('Bob Sensitive');
    expect(traceJson).not.toContain('123-45-6789');
    expect(traceJson).not.toContain('super-secret-jwt');

    const span = trace.spans[0];
    expect(span?.statusMessage).toBe('[masked]');
    const emailAttr = span?.attributes.find((a) => a.key === 'user.email');
    expect(emailAttr?.state).toBe('masked');
    expect(emailAttr?.display).toBe('[masked]');
    expect(emailAttr?.fingerprint).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);

    const summaries = await adapter.searchTraces({ service: 'auth' });
    const summariesJson = JSON.stringify(summaries);
    expect(summariesJson).not.toContain(SECRET_API_KEY);
    expect(summariesJson).not.toContain(SECRET_APP_KEY);
    expect(summariesJson).not.toContain('bob@example.com');
    expect(summariesJson).not.toContain('super-secret-jwt');
    expect(summariesJson).not.toContain('123-45-6789');
  });

  it('never leaks apiKey or appKey in thrown HTTP error messages or fetch error messages', async () => {
    const masker = createSessionMasker();

    const httpErrAdapter = createDatadogAdapter({
      apiKey: SECRET_API_KEY,
      appKey: SECRET_APP_KEY,
      baseUrl: 'http://127.0.0.1:8126',
      masker,
      fetchImpl: async () =>
        new Response(
          `Unauthorized: DD-API-KEY=${SECRET_API_KEY} DD-APPLICATION-KEY=${SECRET_APP_KEY} encoded=${encodeURIComponent(SECRET_API_KEY)}\u0007\n${'z'.repeat(400)}`,
          { status: 403 },
        ),
    });

    let fetchTraceError: unknown;
    try {
      await httpErrAdapter.fetchTrace(TRACE_HEX_1);
    } catch (err) {
      fetchTraceError = err;
    }
    expect(fetchTraceError).toBeInstanceOf(Error);
    const fetchErrMsg = (fetchTraceError as Error).message;
    expect(fetchErrMsg).toContain('HTTP 403');
    expect(fetchErrMsg).not.toContain(SECRET_API_KEY);
    expect(fetchErrMsg).not.toContain(SECRET_APP_KEY);
    expect(fetchErrMsg).not.toContain(encodeURIComponent(SECRET_API_KEY));

    let searchTraceError: unknown;
    try {
      await httpErrAdapter.searchTraces({ service: 'auth' });
    } catch (err) {
      searchTraceError = err;
    }
    expect(searchTraceError).toBeInstanceOf(Error);
    const searchErrMsg = (searchTraceError as Error).message;
    expect(searchErrMsg).toContain('HTTP 403');
    expect(searchErrMsg).not.toContain(SECRET_API_KEY);
    expect(searchErrMsg).not.toContain(SECRET_APP_KEY);

    const transportErrAdapter = createDatadogAdapter({
      apiKey: SECRET_API_KEY,
      appKey: SECRET_APP_KEY,
      baseUrl: 'http://127.0.0.1:8126',
      masker,
      fetchImpl: async () => {
        throw new Error(
          `Socket failed with headers apiKey=${SECRET_API_KEY} appKey=${SECRET_APP_KEY}`,
        );
      },
    });

    let transportErr: unknown;
    try {
      await transportErrAdapter.fetchTrace(TRACE_HEX_1);
    } catch (err) {
      transportErr = err;
    }
    expect(transportErr).toBeInstanceOf(Error);
    expect((transportErr as Error).message).not.toContain(SECRET_API_KEY);
    expect((transportErr as Error).message).not.toContain(SECRET_APP_KEY);
  });

  it('refuses revealed: true and non-sandbox readOnly: false before making network calls', async () => {
    const masker = createSessionMasker();

    expect(() =>
      parseDatadogSpans({ data: [] }, masker, {
        traceId: TRACE_HEX_1,
        payloadMeta: {
          revealed: true,
          readOnly: true,
          source: 'live_trace',
        },
      }),
    ).toThrow(MaskerRefusalError);

    expect(() =>
      parseDatadogSpans({ data: [] }, masker, {
        traceId: TRACE_HEX_1,
        payloadMeta: {
          revealed: false,
          readOnly: false,
          source: 'live_trace',
        },
      }),
    ).toThrow(MaskerRefusalError);

    let fetchCalled = false;
    const adapter = createDatadogAdapter({
      apiKey: SECRET_API_KEY,
      appKey: SECRET_APP_KEY,
      baseUrl: 'http://127.0.0.1:8126',
      masker,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      },
    });

    await expect(
      adapter.fetchTrace(TRACE_HEX_1, {
        payloadMeta: {
          revealed: true,
          readOnly: true,
          source: 'live_trace',
        },
      }),
    ).rejects.toThrow(MaskerRefusalError);
    expect(fetchCalled).toBe(false);
  });

  it('ignores __proto__, constructor, and prototype attributes without polluting Object.prototype', () => {
    const masker = createSessionMasker();

    const maliciousJson = `{
      "data": [
        {
          "id": "evil-1",
          "type": "spans",
          "attributes": {
            "trace_id": "${TRACE_HEX_1}",
            "span_id": "${SPAN_HEX_1}",
            "resource_name": "safe-op",
            "start_timestamp": "2024-03-14T12:00:00.000000000Z",
            "end_timestamp": "2024-03-14T12:00:00.100000000Z",
            "tags": [
              "__proto__:polluted",
              "constructor:evil",
              "prototype:bad",
              "safe.tag:ok"
            ],
            "custom": {
              "__proto__": { "polluted": true },
              "constructor": { "prototype": { "polluted2": true } },
              "prototype": "bad",
              "nested": {
                "__proto__": { "polluted3": true },
                "safe_key": "masked-value"
              },
              "dotted.__proto__.key": "ignored"
            }
          }
        }
      ]
    }`;

    const parsed = parseDatadogSpans(maliciousJson, masker);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(({} as Record<string, unknown>)['polluted2']).toBeUndefined();
    expect(({} as Record<string, unknown>)['polluted3']).toBeUndefined();

    const attrs = parsed.spans[0]?.attributes ?? [];
    for (const attr of attrs) {
      expect(attr.key).not.toContain('__proto__');
      expect(attr.key).not.toContain('constructor');
      expect(attr.key).not.toContain('prototype');
    }
    expect(attrs.some((a) => a.key === 'safe.tag')).toBe(true);
    expect(attrs.some((a) => a.key === 'nested.safe_key')).toBe(true);
  });
});
