import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  type CodeMap,
  type EntryPointKind,
  type MaskedField,
  type NormalizedTrace,
  type TelemetrySpan,
} from '@rewind/core-model';
import { observeRequest, stepThrough, verdict } from '../index.js';

const SHA = 'a'.repeat(40);
const TRACE = 'b'.repeat(32);
const [A, B, C, GATE] = ['1', '2', '3', '4'].map((c) => c.repeat(16)) as [string, string, string, string];
const at = { file: 'order.ts', line: 1 };
const manifest = {
  schemaVersion: SCHEMA_VERSION,
  appId: 'shop',
  commitSha: SHA,
  compilerVersion: 'ts:5.9.3',
  contentHash: 'sha256:0000',
  languages: ['typescript' as const],
  sourceFileCount: 1,
};
const mapOf = (kind: EntryPointKind, label: string): CodeMap => ({
  manifest,
  entryPoints: [{ id: 'ep', kind, symbol: 'createOrder', label, ...at, commitSha: SHA, astHash: 'e', language: 'typescript' }],
  nodes: [{ id: 'createOrder', kind: 'entry', symbol: 'createOrder', location: at, astHash: 'n', parentId: null, childrenIds: [], resolved: true }],
  boundaryEdges: [],
});
const field = (key: string, display: string): MaskedField => ({ key, state: 'allowed', display });
const span = (spanId: string, parent: string | undefined, attributes: MaskedField[]): TelemetrySpan => ({
  spanId,
  traceId: TRACE,
  ...(parent === undefined ? {} : { parentSpanId: parent }),
  name: 'work',
  startTimeUnixNano: '1000',
  endTimeUnixNano: '2000',
  attributes: [field('service.name', 'shop'), ...attributes],
  statusCode: 'error',
});
const action = [field('action.name', 'createOrder')];
const traceOf = (spans: TelemetrySpan[]): NormalizedTrace => ({
  traceId: TRACE,
  commitSha: SHA,
  spans,
  logs: [],
  payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
});

/** What Step-Through, verdict() and the journey observer each make of a trace. */
function read(spans: TelemetrySpan[], map = mapOf('server_action', 'createOrder')) {
  const trace = traceOf(spans);
  const model = stepThrough({ trace, logs: [], map, manifest });
  return {
    step: model.steps[0]!.certainty,
    warned: model.warnings.some((w) => w.includes('more than one request')),
    verdict: verdict({ traceId: TRACE, trace, map }),
    journey: observeRequest({ trace, map, correlationAttributes: [], replay: 'cant_tell' }).entry,
  };
}

const one = (got: ReturnType<typeof read>) => {
  expect(got.step).toBe('Evidenced');
  expect(got.warned).toBe(false);
  expect(got.verdict.entryPointId).toBe('ep');
  expect(got.journey?.label).toBeDefined();
};
const none = (got: ReturnType<typeof read>) => {
  expect(got.step).toBe("Can't tell");
  expect(got.warned).toBe(true);
  expect(got.verdict.category).toBe('cant_tell');
  expect(got.verdict.warnings.join(' ')).toContain('more than one request');
  expect(got.journey).toBeUndefined();
};

const nested = [span(A, undefined, action), span(B, A, []), span(C, B, action)];

describe('one request, or several', () => {
  it('resolves one entry span, and nested instrumentation of it', () => {
    one(read([span(A, undefined, action)]));
    one(read(nested));
    one(read([span(A, undefined, action), span(B, A, action)]));
    one(read([span(GATE, undefined, []), span(A, GATE, action), span(B, A, action)]));
  });

  it('resolves a server route span with a framework span below it', () => {
    const route = [field('http.method', 'POST'), field('http.route', '/orders')];
    one(read([span(A, undefined, route), span(B, A, route)], mapOf('http_route', 'POST /orders')));
  });

  it.each([
    ['two roots', [span(A, undefined, action), span(B, undefined, action)]],
    ['two siblings', [span(GATE, undefined, []), span(A, GATE, action), span(B, GATE, action)]],
    ['one whose parent is missing', [span(A, undefined, action), span(B, C, action)]],
    ['two that name each other', [span(A, B, action), span(B, A, action)]],
  ])("is can't tell for %s", (_name, spans) => {
    none(read(spans));
  });

  it("is can't tell for two root requests of a route", () => {
    const route = [field('http.method', 'POST'), field('http.route', '/orders')];
    none(read([span(A, undefined, route), span(B, undefined, route)], mapOf('http_route', 'POST /orders')));
  });

  it.each([
    ['removed', undefined],
    ['corrupted', '9'.repeat(16)],
  ])("is can't tell once the nested span's parent link is %s", (_name, parent) => {
    const [root, mid] = nested as [TelemetrySpan, TelemetrySpan];
    none(read([root, mid, span(C, parent, action)]));
  });

  it("is can't tell once the span between them is removed or names another service", () => {
    const [root, mid, leaf] = nested as [TelemetrySpan, TelemetrySpan, TelemetrySpan];
    none(read([root, leaf]));
    none(read([root, { ...mid, attributes: [field('service.name', 'billing')] }, leaf]));
  });

  it('counts two records under one span id as two', () => {
    none(read([span(A, undefined, action), span(A, undefined, action)]));
    const billing = { ...span(A, undefined, action), attributes: [field('service.name', 'billing'), ...action] };
    const model = stepThrough({
      trace: traceOf([span(A, undefined, action), billing]),
      logs: [],
      map: mapOf('server_action', 'createOrder'),
      manifest,
    });
    expect(model.warnings.join(' ')).toContain('more than one service');
    expect(model.steps[0]!.certainty).toBe("Can't tell");
  });

  const hidden = (key: string): MaskedField => ({ key, state: 'masked', display: '[masked]' });

  it.each([
    ['shares the span name', [hidden('code.function.name')]],
    ['names the same action', [...action, hidden('code.function.name')]],
  ])("counts a sibling whose function name is hidden and %s", (_name, attributes) => {
    none(read([span(A, undefined, action), span(B, undefined, attributes)]));
  });

  it('does not count a hidden function that nothing points at the entry', () => {
    const other = { ...span(B, undefined, [hidden('code.function.name')]), name: 'query' };
    one(read([span(A, undefined, action), other]));
    one(read([span(A, undefined, action), span(B, A, [hidden('code.function.name')])]));
  });
});
