import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  type CodeMap,
  type MaskedField,
  type NormalizedTrace,
  type TelemetryLog,
  type TelemetrySpan,
} from '@rewind/core-model';
import { verdict } from '../index.js';

const SHA = 'a'.repeat(40);
const TRACE = 'b'.repeat(32);
const ROOT = 'c'.repeat(16);
const CHILD = 'd'.repeat(16);
const BILLING = 'e'.repeat(16);
const at = { file: 'pay.ts', line: 1 };
const map: CodeMap = {
  manifest: {
    schemaVersion: SCHEMA_VERSION,
    appId: 'shop',
    commitSha: SHA,
    compilerVersion: 'ts:5.9.3',
    contentHash: 'sha256:0000',
    languages: ['typescript'],
    sourceFileCount: 1,
  },
  entryPoints: [
    { id: 'ep-pay', kind: 'http_route', symbol: 'root', label: 'POST /pay', ...at, commitSha: SHA, astHash: 'e', language: 'typescript' },
  ],
  nodes: [
    { id: 'root', kind: 'entry', symbol: 'root', location: at, astHash: 'r', parentId: null, childrenIds: ['reject'], resolved: true },
    { id: 'reject', kind: 'throw', symbol: 'reject', location: at, astHash: 't', parentId: 'root', childrenIds: [], resolved: true },
  ],
  boundaryEdges: [
    { id: 'e-throw', kind: 'throw', sourceNodeId: 'reject', target: 'CardDeclined', staticKey: 'CardDeclined', resolved: true, location: at },
  ],
};

const field = (key: string, display: string, state: MaskedField['state'] = 'allowed'): MaskedField => ({ key, state, display });

function span(spanId: string, service: string, parent?: string, more: MaskedField[] = []): TelemetrySpan {
  return {
    spanId,
    traceId: TRACE,
    ...(parent === undefined ? {} : { parentSpanId: parent }),
    name: 'work',
    startTimeUnixNano: '1000',
    endTimeUnixNano: '2000',
    attributes: [field('service.name', service), ...more],
    statusCode: parent === undefined ? 'error' : 'ok',
  };
}

const root = span(ROOT, 'shop', undefined, [field('http.method', 'POST'), field('http.route', '/pay')]);
const alone = [root, span(CHILD, 'shop', ROOT)];
const withBilling = [...alone, span(BILLING, 'billing', ROOT)];

function log(change: Partial<TelemetryLog> = {}): TelemetryLog {
  return {
    logId: 'log-1',
    traceId: TRACE,
    timestampUnixNano: '1500',
    severity: 'error',
    body: field('log.body', 'CardDeclined at checkout'),
    attributes: [],
    ...change,
  };
}

function run(logs: TelemetryLog[], spans = alone) {
  const trace: NormalizedTrace = {
    traceId: TRACE,
    commitSha: SHA,
    spans,
    logs: [],
    payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
  };
  return verdict({ traceId: TRACE, trace, map, logs });
}
const service = (name: string) => [field('service.name', name)];

describe("only the request's own log lines count", () => {
  it('infers a throw from its own line, with or without a span id', () => {
    for (const own of [log(), log({ spanId: CHILD }), log({ spanId: CHILD, attributes: service('shop') })]) {
      expect(run([own])).toMatchObject({ category: 'thrown_error', certainty: 'Inferred' });
    }
  });

  it.each([
    ['another service by span and name', log({ spanId: BILLING, attributes: service('billing') })],
    ["another service's span", log({ spanId: BILLING })],
    ['another service by name', log({ attributes: service('billing') })],
    ['a span that is not in the trace', log({ spanId: 'f'.repeat(16) })],
    ['no span id in a trace of several services', log()],
  ])("is can't tell for %s", (_name, foreign) => {
    expect(run([foreign], withBilling).category).toBe('cant_tell');
  });

  it('still finds its own line behind a foreign one', () => {
    const got = run(
      [log({ spanId: BILLING }), log({ logId: 'log-2', spanId: CHILD })],
      withBilling,
    );
    expect(got.category).toBe('thrown_error');
  });
});

describe('twins of the log-only thrown_error route', () => {
  const byType = log({ body: field('log.body', 'failed'), attributes: [field('error.type', 'CardDeclined')] });

  it('matches by body and by error.type', () => {
    expect(run([log()]).category).toBe('thrown_error');
    expect(run([byType]).category).toBe('thrown_error');
  });

  it.each([
    ['body removed', log({ body: field('log.body', '') })],
    ['body corrupted', log({ body: field('log.body', '[masked]', 'masked') })],
    ['error.type removed', { ...byType, attributes: [] }],
    ['error.type corrupted', { ...byType, attributes: [field('error.type', '[masked]', 'masked')] }],
    ['severity lowered', log({ severity: 'warn' })],
    ['severity corrupted', log({ severity: 'fatal' as TelemetryLog['severity'] })],
  ])("is can't tell with the %s", (_name, broken) => {
    expect(run([broken]).category).toBe('cant_tell');
  });
});
