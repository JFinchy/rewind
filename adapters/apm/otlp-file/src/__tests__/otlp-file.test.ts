import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
import {
  createOtlpFileAdapter,
  loadOtlpFile,
  parseOtlpJsonPayload,
  parseOtlpJsonl,
} from '../index.js';

const TRACE_1 = '11111111222222223333333344444444';
const TRACE_2 = '55555555666666667777777788888888';
const TRACE_3_16HEX = 'abcdef0123456789';
const SPAN_1 = 'aaaa111122223333';
const SPAN_2 = 'bbbb111122223333';
const SPAN_3 = 'cccc111122223333';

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
    appId: 'checkout-app',
    commitSha,
    compilerVersion: 'ts:5.9.3',
    contentHash: 'sha256:synthetic-otlp-test',
    languages: ['typescript'],
    sourceFileCount: 1,
  };

  return {
    manifest,
    entryPoints: [
      {
        id: 'ep-checkout',
        kind: 'http_route',
        symbol: 'handleCheckout',
        label: 'POST /api/checkout',
        file: 'src/routes/checkout.ts',
        line: 5,
        commitSha,
        astHash: 'ast-ep-checkout',
        language: 'typescript',
      },
    ],
    nodes: [
      {
        id: 'n-entry',
        kind: 'entry',
        symbol: 'handleCheckout',
        location: { file: 'src/routes/checkout.ts', line: 5 },
        astHash: 'ast-n-entry',
        parentId: null,
        childrenIds: ['n-throw', 'n-log'],
        resolved: true,
      },
      {
        id: 'n-throw',
        kind: 'throw',
        symbol: 'throw InsufficientFundsError',
        location: { file: 'src/routes/checkout.ts', line: 18 },
        astHash: 'ast-n-throw',
        parentId: 'n-entry',
        childrenIds: [],
        resolved: true,
      },
      {
        id: 'n-log',
        kind: 'log',
        symbol: 'console.error',
        location: { file: 'src/routes/checkout.ts', line: 22 },
        astHash: 'ast-n-log',
        parentId: 'n-entry',
        childrenIds: [],
        resolved: true,
      },
    ],
    boundaryEdges: [
      {
        id: 'edge-throw',
        kind: 'throw',
        sourceNodeId: 'n-throw',
        target: 'InsufficientFundsError',
        staticKey: 'InsufficientFundsError',
        resolved: true,
        location: { file: 'src/routes/checkout.ts', line: 18 },
      },
      {
        id: 'edge-log',
        kind: 'log_call',
        sourceNodeId: 'n-log',
        target: 'console.error',
        staticKey: '[checkout] aborted',
        resolved: true,
        location: { file: 'src/routes/checkout.ts', line: 22 },
      },
    ],
  };
}

describe('OTLP File Adapter (JSON + JSONL + exception promotion)', () => {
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
      path.join(os.tmpdir(), 'rewind-otlp-test-'),
    );
    tempDirs.push(dir);
    return dir;
  }

  it('parses merged OTLP JSON, promotes span.events exception -> error.type, and evidences R7_THROW_ERROR_EVENT in stepThrough()', () => {
    const masker = createSessionMasker();
    const commitSha = 'f00dbabe1234';

    const otlpMerged = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'checkout-api' } },
              { key: 'commit.sha', value: { stringValue: commitSha } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: TRACE_1,
                  spanId: SPAN_1,
                  name: 'POST /api/checkout',
                  startTimeUnixNano: '1700000000100000000',
                  endTimeUnixNano: '1700000000300000000',
                  attributes: [
                    {
                      key: 'http.route',
                      value: { stringValue: '/api/checkout' },
                    },
                    {
                      key: 'http.method',
                      value: { stringValue: 'POST' },
                    },
                  ],
                  // Simulates span.recordException(err) without explicit setStatus
                  events: [
                    {
                      timeUnixNano: '1700000000200000000',
                      name: 'exception',
                      attributes: [
                        {
                          key: 'exception.type',
                          value: { stringValue: 'InsufficientFundsError' },
                        },
                        {
                          key: 'exception.message',
                          value: {
                            stringValue:
                              'Balance too low for customer alice@secret.io',
                          },
                        },
                        {
                          key: 'exception.stacktrace',
                          value: { stringValue: 'Error: secret trace' },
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
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'checkout-api' } },
              { key: 'commit.sha', value: { stringValue: commitSha } },
            ],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1700000000210000000',
                  severityNumber: 17,
                  severityText: 'ERROR',
                  traceId: TRACE_1,
                  spanId: SPAN_1,
                  body: {
                    stringValue:
                      '[checkout] aborted for alice@secret.io',
                  },
                  attributes: [
                    {
                      key: 'log.prefix',
                      value: { stringValue: '[checkout] aborted' },
                    },
                    {
                      key: 'email',
                      value: { stringValue: 'alice@secret.io' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const result = parseOtlpJsonPayload(otlpMerged, masker);
    expect(result.traces).toHaveLength(1);
    expect(result.orphanLogs).toHaveLength(0);
    expect(result.spanCount).toBe(1);
    expect(result.logCount).toBe(1);

    const trace = result.traces[0];
    expect(trace).toBeDefined();
    if (!trace) {
      return;
    }

    expect(assertStepThroughPayloadSafe(trace.payloadMeta).ok).toBe(true);
    expect(trace.traceId).toBe(TRACE_1);
    expect(trace.commitSha).toBe(commitSha);
    expect(trace.spans[0]?.statusCode).toBe('error');
    expect(trace.spans[0]?.statusMessage).toBe('[masked]');
    expect(
      getField(trace.spans[0]?.attributes ?? [], 'error.type')?.display,
    ).toBe('InsufficientFundsError');
    expect(trace.logs[0]?.severity).toBe('error');
    expect(trace.logs[0]?.body.display).toBe('[masked]');

    const map = buildSyntheticCodeMap(commitSha);
    const stepModel = stepThrough({
      trace,
      logs: [],
      map,
      manifest: map.manifest,
    });
    expect(validateStepModel(stepModel).ok).toBe(true);

    const throwStep = stepModel.steps.find((s) => s.nodeId === 'n-throw');
    expect(throwStep?.certainty).toBe('Evidenced');
    expect(throwStep?.evidence[0]?.source).toBe('error_event');

    const logStep = stepModel.steps.find((s) => s.nodeId === 'n-log');
    expect(logStep?.certainty).toBe('Evidenced');
  });

  it('parses multi-trace JSONL from otelcol fileexporter, normalizes base64/base64url IDs, sorts BigInt nano, and tracks orphan logs', () => {
    const masker = createSessionMasker();
    const trace1B64 = Buffer.from(TRACE_1, 'hex').toString('base64');
    const trace2B64Url = Buffer.from(TRACE_2, 'hex').toString('base64url');
    const trace3B64Url = Buffer.from(TRACE_3_16HEX, 'hex').toString(
      'base64url',
    );
    const span1B64 = Buffer.from(SPAN_1, 'hex').toString('base64');
    const span2B64Url = Buffer.from(SPAN_2, 'hex').toString('base64url');
    const span3B64 = Buffer.from(SPAN_3, 'hex').toString('base64');
    const zeroTraceB64 = Buffer.alloc(16).toString('base64');

    const line1 = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'commit.sha', value: { stringValue: 'sha-t1' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: trace1B64,
                  spanId: span2B64Url,
                  parentSpanId: span1B64,
                  name: 'later-span',
                  startTimeUnixNano: '1000000000',
                  endTimeUnixNano: '1000000050',
                  status: { code: 'STATUS_CODE_OK' },
                },
                {
                  traceId: trace1B64,
                  spanId: span1B64,
                  parentSpanId: '0000000000000000',
                  name: 'earlier-span',
                  startTimeUnixNano: '999999999',
                  endTimeUnixNano: '1000000000',
                  status: { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    });

    const line2 = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'commit.sha', value: { stringValue: 'sha-t2-a' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: trace2B64Url,
                  spanId: span3B64,
                  name: 't2-span',
                  startTimeUnixNano: '2000',
                  endTimeUnixNano: '3000',
                  attributes: [
                    { key: 'commit.sha', value: { stringValue: 'sha-t2-b' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const line3 = JSON.stringify({
      resourceLogs: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'worker' } },
            ],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1000000010',
                  severityNumber: 9,
                  traceId: trace1B64,
                  spanId: span1B64,
                  body: { stringValue: 'correlated log' },
                  attributes: [
                    { key: 'log.prefix', value: { stringValue: '[t1]' } },
                  ],
                },
                {
                  timeUnixNano: '500',
                  severityText: 'WARN',
                  traceId: zeroTraceB64,
                  body: { stringValue: 'orphan zero trace log' },
                },
                {
                  timeUnixNano: '700',
                  severityNumber: 5,
                  traceId: trace3B64Url,
                  body: { stringValue: '16-hex trace log' },
                },
              ],
            },
          ],
        },
      ],
    });

    const jsonl = `${line1}\n\n${line2}\r\n${line3}\n`;
    const parsed = parseOtlpJsonl(jsonl, masker);

    expect(parsed.traces.map((t) => t.traceId)).toEqual(
      [TRACE_1, TRACE_2, TRACE_3_16HEX].sort(),
    );
    expect(parsed.spanCount).toBe(3);
    expect(parsed.logCount).toBe(3);
    expect(parsed.orphanLogs).toHaveLength(1);
    expect(parsed.orphanLogs[0]?.severity).toBe('warn');

    const trace1 = parsed.traces.find((t) => t.traceId === TRACE_1);
    expect(trace1?.commitSha).toBe('sha-t1');
    expect(trace1?.spans.map((s) => s.spanId)).toEqual([SPAN_1, SPAN_2]);
    expect(trace1?.spans[0]?.parentSpanId).toBeUndefined();
    expect(trace1?.spans[1]?.parentSpanId).toBe(SPAN_1);
    expect(trace1?.logs).toHaveLength(1);
    expect(trace1?.logs[0]?.spanId).toBe(SPAN_1);

    // Conflicting commit.sha on trace 2 omits commitSha deterministically
    const trace2 = parsed.traces.find((t) => t.traceId === TRACE_2);
    expect(trace2?.commitSha).toBeUndefined();

    const trace3 = parsed.traces.find((t) => t.traceId === TRACE_3_16HEX);
    expect(trace3?.logs[0]?.severity).toBe('debug');
  });

  it('loads JSON and JSONL files from disk via loadOtlpFile and createOtlpFileAdapter', async () => {
    const dir = await makeTempDir();
    const jsonPath = path.join(dir, 'trace.json');
    const jsonlPath = path.join(dir, 'export.jsonl');

    const singleTrace = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: TRACE_1,
                  spanId: SPAN_1,
                  name: 'disk-span',
                  startTimeUnixNano: '1000',
                  endTimeUnixNano: '2000',
                  status: { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    };

    await fsPromises.writeFile(jsonPath, JSON.stringify(singleTrace), 'utf8');
    await fsPromises.writeFile(
      jsonlPath,
      `${JSON.stringify(singleTrace)}\n${JSON.stringify({
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: '1500',
                    severityNumber: 13,
                    traceId: TRACE_1,
                    spanId: SPAN_1,
                    body: { stringValue: 'disk log' },
                  },
                ],
              },
            ],
          },
        ],
      })}\n`,
      'utf8',
    );

    const masker = createSessionMasker();
    const fromJson = await loadOtlpFile(jsonPath, masker);
    expect(fromJson.spanCount).toBe(1);
    expect(fromJson.logCount).toBe(0);

    const adapter = createOtlpFileAdapter({ masker });
    const fromJsonl = await adapter.loadFile(jsonlPath);
    expect(fromJsonl.traces).toHaveLength(1);
    expect(fromJsonl.spanCount).toBe(1);
    expect(fromJsonl.logCount).toBe(1);
    expect(fromJsonl.traces[0]?.logs[0]?.severity).toBe('warn');
  });

  it('treats timeUnixNano "0" or 0 as unset in resourceLogs and falls back to observedTimeUnixNano', () => {
    const masker = createSessionMasker();
    const parsed = parseOtlpJsonPayload(
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: '0',
                    observedTimeUnixNano: '1700000000999000111',
                    severityNumber: 9,
                    traceId: TRACE_1,
                    spanId: SPAN_1,
                    body: { stringValue: 'observed fallback string zero' },
                  },
                  {
                    timeUnixNano: 0,
                    observedTimeUnixNano: '1700000000999000222',
                    severityNumber: 9,
                    traceId: TRACE_1,
                    spanId: SPAN_1,
                    body: { stringValue: 'observed fallback numeric zero' },
                  },
                ],
              },
            ],
          },
        ],
      },
      masker,
    );

    expect(parsed.traces).toHaveLength(1);
    expect(parsed.traces[0]?.logs).toHaveLength(2);
    expect(parsed.traces[0]?.logs[0]?.timestampUnixNano).toBe(
      '1700000000999000111',
    );
    expect(parsed.traces[0]?.logs[1]?.timestampUnixNano).toBe(
      '1700000000999000222',
    );
  });

  it('caps OTLP AnyValue recursion depth and enforces bounded chunked file reading without TOCTOU', async () => {
    const masker = createSessionMasker();

    let deepVal: Record<string, unknown> = { stringValue: 'nested-secret' };
    for (let i = 0; i < 120; i += 1) {
      deepVal = {
        arrayValue: {
          values: [deepVal],
        },
      };
    }

    const parsed = parseOtlpJsonPayload(
      {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: TRACE_1,
                    spanId: SPAN_1,
                    name: 'deep-span',
                    startTimeUnixNano: '1000',
                    endTimeUnixNano: '2000',
                    attributes: [{ key: 'deep', value: deepVal }],
                  },
                ],
              },
            ],
          },
        ],
      },
      masker,
    );
    expect(parsed.spanCount).toBe(1);
    expect(
      getField(parsed.traces[0]?.spans[0]?.attributes ?? [], 'deep')?.display,
    ).toBe('[masked]');

    const dir = await makeTempDir();
    const oversizedPath = path.join(dir, 'oversized.json');
    await fsPromises.writeFile(oversizedPath, 'a'.repeat(512), 'utf8');
    await expect(
      loadOtlpFile(oversizedPath, masker, undefined, 256),
    ).rejects.toThrow(/byte limit/);
  });
});
