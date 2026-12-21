import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MaskerRefusalError, createSessionMasker } from '@rewind/masker';
import {
  MAX_FILE_BYTES,
  createOtlpFileAdapter,
  loadOtlpFile,
  parseOtlpJsonPayload,
  parseOtlpJsonl,
} from '../index.js';

const TRACE_HEX = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_HEX = '00f067aa0ba902b7';

describe('OTLP File adapter PII & security invariants', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.map((dir) =>
        fsPromises.rm(dir, { recursive: true, force: true }),
      ),
    );
    tempDirs.length = 0;
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'rewind-otlp-pii-'),
    );
    tempDirs.push(dir);
    return dir;
  }

  it('refuses revealed: true and non-sandbox readOnly: false across all entry points', async () => {
    const masker = createSessionMasker();
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'empty.json');
    await fsPromises.writeFile(filePath, '{}', 'utf8');

    expect(() =>
      parseOtlpJsonPayload({}, masker, {
        payloadMeta: { revealed: true, readOnly: true, source: 'live_trace' },
      }),
    ).toThrow(MaskerRefusalError);

    expect(() =>
      parseOtlpJsonl('', masker, {
        payloadMeta: { revealed: false, readOnly: false, source: 'live_trace' },
      }),
    ).toThrow(MaskerRefusalError);

    await expect(
      loadOtlpFile(filePath, masker, {
        payloadMeta: { revealed: true, readOnly: true, source: 'live_trace' },
      }),
    ).rejects.toThrow(MaskerRefusalError);

    const adapter = createOtlpFileAdapter({ masker });
    expect(() =>
      adapter.parseJson({}, {
        payloadMeta: { revealed: false, readOnly: false, source: 'replay_capture' },
      }),
    ).toThrow(MaskerRefusalError);
  });

  it('scrubs PII in spans, exception events, and logs and blocks prototype-polluting keys', () => {
    const masker = createSessionMasker();

    const payload = JSON.parse(
      JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'payments' } },
                { key: '__proto__', value: { stringValue: 'evil-proto' } },
                { key: 'secret.token', value: { stringValue: 'tok-abc-999' } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: TRACE_HEX,
                    spanId: SPAN_HEX,
                    name: 'charge',
                    startTimeUnixNano: '1000',
                    endTimeUnixNano: '2000',
                    attributes: [
                      {
                        key: 'constructor',
                        value: { stringValue: 'evil-ctor' },
                      },
                      {
                        key: 'prototype',
                        value: { stringValue: 'evil-prototype' },
                      },
                      {
                        key: 'user.email',
                        value: { stringValue: 'bob@private.dev' },
                      },
                    ],
                    events: [
                      {
                        name: 'exception',
                        attributes: [
                          {
                            key: 'exception.type',
                            value: { stringValue: 'ChargeError' },
                          },
                          {
                            key: 'exception.message',
                            value: {
                              stringValue:
                                'Failed card for bob@private.dev (4242-secret)',
                            },
                          },
                          {
                            key: 'exception.stacktrace',
                            value: {
                              stringValue:
                                'stacktrace with secret-api-key-xyz',
                            },
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: '1500',
                    severityNumber: 17,
                    traceId: TRACE_HEX,
                    spanId: SPAN_HEX,
                    body: {
                      stringValue: 'Authorization: Bearer secret-bearer-123',
                    },
                    attributes: [
                      { key: '__proto__', value: { stringValue: 'evil-log' } },
                      {
                        key: 'password',
                        value: { stringValue: 'hunter2-secret' },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ) as unknown;

    const result = parseOtlpJsonPayload(payload, masker);
    expect(({} as Record<string, unknown>)['evil-proto']).toBeUndefined();

    const trace = result.traces[0];
    expect(trace?.spans[0]?.statusMessage).toBe('[masked]');
    expect(
      trace?.spans[0]?.attributes.some(
        (a) =>
          a.key === '__proto__' ||
          a.key === 'constructor' ||
          a.key === 'prototype',
      ),
    ).toBe(false);
    expect(
      trace?.logs[0]?.attributes.some(
        (a) =>
          a.key === '__proto__' ||
          a.key === 'constructor' ||
          a.key === 'prototype',
      ),
    ).toBe(false);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('tok-abc-999');
    expect(serialized).not.toContain('bob@private.dev');
    expect(serialized).not.toContain('4242-secret');
    expect(serialized).not.toContain('secret-api-key-xyz');
    expect(serialized).not.toContain('secret-bearer-123');
    expect(serialized).not.toContain('hunter2-secret');
  });

  it('refuses oversized files (> 16 MiB) and malformed JSONL without leaking secrets in error messages', async () => {
    const masker = createSessionMasker();
    const dir = await makeTempDir();

    const oversizedPath = path.join(dir, 'too-big.jsonl');
    const handle = await fsPromises.open(oversizedPath, 'w');
    try {
      await handle.truncate(MAX_FILE_BYTES + 1);
    } finally {
      await handle.close();
    }

    await expect(loadOtlpFile(oversizedPath, masker)).rejects.toThrow(
      /byte limit/,
    );

    expect(() =>
      parseOtlpJsonl('{"a":1}\n', masker, undefined, 4),
    ).toThrow(/byte limit/);

    const secretToken = 'SECRET_PII_TOKEN_XYZ_987654';
    const malformedJsonl = `${JSON.stringify({ resourceSpans: [] })}\n{ "broken": "${secretToken}" `;
    let caughtTextError: Error | undefined;
    try {
      parseOtlpJsonl(malformedJsonl, masker);
    } catch (err) {
      caughtTextError = err as Error;
    }
    expect(caughtTextError).toBeInstanceOf(Error);
    expect(caughtTextError?.message).toMatch(/line 2/i);
    expect(caughtTextError?.message).not.toContain(secretToken);

    const malformedFilePath = path.join(dir, 'malformed.jsonl');
    await fsPromises.writeFile(malformedFilePath, malformedJsonl, 'utf8');
    let caughtFileError: Error | undefined;
    try {
      await loadOtlpFile(malformedFilePath, masker);
    } catch (err) {
      caughtFileError = err as Error;
    }
    expect(caughtFileError).toBeInstanceOf(Error);
    expect(caughtFileError?.message).toMatch(/line 2/i);
    expect(caughtFileError?.message).not.toContain(secretToken);
  });
});
