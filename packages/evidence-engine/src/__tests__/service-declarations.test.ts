import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  type BoundaryEdge,
  type CodeMap,
  type CodeNode,
  type MaskedField,
  type NormalizedTrace,
  type TelemetryLog,
  type TelemetrySpan,
} from '@rewind/core-model';
import { stepThrough, verdict } from '../index.js';

const SHA = 'a'.repeat(40);
const TRACE = 'b'.repeat(32);
const ROOT = 'c'.repeat(16);
const CHILD = 'd'.repeat(16);
const BILLING = 'e'.repeat(16);
const UNDER = 'f'.repeat(16);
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
const node = (id: string, kind: CodeNode['kind'], parentId: string | null, childrenIds: string[] = [], more: Partial<CodeNode> = {}): CodeNode => ({
  id,
  kind,
  symbol: id,
  location: at,
  astHash: id,
  parentId,
  childrenIds,
  resolved: true,
  ...more,
});
const edge = (id: string, kind: BoundaryEdge['kind'], sourceNodeId: string, staticKey: string): BoundaryEdge => ({
  id,
  kind,
  sourceNodeId,
  target: staticKey,
  staticKey,
  resolved: true,
  location: at,
});
const map: CodeMap = {
  manifest,
  entryPoints: [
    { id: 'ep', kind: 'server_action', symbol: 'createOrder', label: 'createOrder', ...at, commitSha: SHA, astHash: 'e', language: 'typescript' },
  ],
  nodes: [
    node('createOrder', 'entry', null, ['pick', 'reject', 'save']),
    node('pick', 'branch', 'createOrder', ['yes', 'no'], { condition: 'newPay' }),
    node('yes', 'branch_arm', 'pick', [], { armLabel: 'then' }),
    node('no', 'branch_arm', 'pick', ['refund'], { armLabel: 'else' }),
    node('refund', 'call', 'no'),
    node('reject', 'throw', 'createOrder'),
    node('save', 'call', 'createOrder'),
  ],
  boundaryEdges: [
    edge('e-flag', 'feature_flag', 'pick', 'newPay'),
    edge('e-refund', 'db_query', 'refund', 'delete'),
    edge('e-throw', 'throw', 'reject', 'CardDeclined'),
    edge('e-save', 'db_query', 'save', 'insert'),
  ],
};

const field = (key: string, display: string, state: MaskedField['state'] = 'allowed'): MaskedField => ({ key, state, display });
const named = (name: string) => field('service.name', name);
function span(spanId: string, service: MaskedField | null, parent: string | undefined, more: MaskedField[] = [], change: Partial<TelemetrySpan> = {}): TelemetrySpan {
  return {
    spanId,
    traceId: TRACE,
    ...(parent === undefined ? {} : { parentSpanId: parent }),
    name: 'work',
    startTimeUnixNano: '1000',
    endTimeUnixNano: '2000',
    attributes: [...(service ? [service] : []), ...more],
    statusCode: 'ok',
    ...change,
  };
}
const action = field('action.name', 'createOrder');
const root = span(ROOT, named('shop'), undefined, [action], { statusCode: 'error' });
const flagOf = (value: string) => [field('flag.key', 'newPay'), field('flag.value', value)];
const declined = { statusCode: 'error' as const, statusMessage: 'CardDeclined' };

const traceOf = (spans: TelemetrySpan[], logs: TelemetryLog[] = []): NormalizedTrace => ({
  traceId: TRACE,
  commitSha: SHA,
  spans,
  logs,
  payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
});
const APP = ['shop', 'shop-api'];
const run = (spans: TelemetrySpan[], services?: string[], logs: TelemetryLog[] = []) =>
  stepThrough({ trace: traceOf(spans), logs, map, manifest, ...(services ? { services } : {}) });
const judged = (spans: TelemetrySpan[], services?: string[], logs: TelemetryLog[] = []) =>
  verdict({ traceId: TRACE, trace: traceOf(spans, logs), map, ...(services ? { services } : {}) });
const certainty = (model: ReturnType<typeof run>, id: string) =>
  model.steps.find((s) => s.nodeId === id)?.certainty;

/** A flag, a throw and a write, recorded by a downstream span. */
const work = (service: MaskedField | null) =>
  span(CHILD, service, ROOT, [...flagOf('false'), field('db.operation', 'insert')], declined);
const hidden = field('service.name', '[masked]', 'masked');

describe('services a pack declares as the app', () => {
  it('counts their spans like the entry service', () => {
    const got = run([root, work(named('shop-api'))], APP);
    for (const id of ['pick', 'reject', 'save']) expect(certainty(got, id), id).toBe('Evidenced');
    const threw = [root, span(CHILD, named('shop-api'), ROOT, flagOf('false'), declined)];
    expect(judged(threw, APP).category).toBe('thrown_error');
    // Its twin: without the declaration the same record says nothing.
    expect(judged(threw).category).toBe('cant_tell');
  });

  it.each([
    ['the declaration is removed', root, named('shop-api'), undefined],
    ['the service is removed from it', root, named('shop-api'), ['shop']],
    ['the declared name is corrupted', root, named('shop-api'), ['shop', 'shop-ap1']],
    ['the recorded name is corrupted', root, named('shop-apl'), APP],
    ['the recorded name is hidden', root, hidden, APP],
    ['the entry service is not declared', root, named('shop-api'), ['shop-api', 'billing']],
    ['the entry service is unrecorded', { ...root, attributes: [action] }, named('shop-api'), APP],
    ['the entry service is hidden', { ...root, attributes: [hidden, action] }, hidden, APP],
  ] as const)("is can't tell when %s", (_name, entry, service, services) => {
    const spans = [entry, work(service)];
    const got = run(spans, services && [...services]);
    for (const id of ['pick', 'reject', 'save']) expect(certainty(got, id), id).toBe("Can't tell");
    expect(judged(spans, services && [...services]).category).toBe('cant_tell');
  });

  const line = (name: string): TelemetryLog => ({
    logId: 'l',
    traceId: TRACE,
    spanId: CHILD,
    timestampUnixNano: '1500',
    severity: 'error',
    body: field('log.body', 'CardDeclined'),
    attributes: [named(name)],
  });
  const quiet = span(CHILD, named('shop-api'), ROOT);

  it('reads their log lines', () => {
    expect(certainty(run([root, quiet], APP, [line('shop-api')]), 'reject')).toBe('Evidenced');
  });

  it.each([
    ['the declaration is removed', 'shop-api', undefined],
    ['the line names an undeclared service', 'billing', APP],
  ] as const)("does not read a line when %s", (_name, name, services) => {
    const got = run([root, quiet], services && [...services], [line(name)]);
    expect(certainty(got, 'reject')).toBe("Can't tell");
  });

  it.each([
    ['a second matching span in a declared service', [span(BILLING, named('shop-api'), ROOT, [action])]],
    [
      'the same entry point again below a declared service',
      [span(CHILD, named('shop-api'), ROOT), span(UNDER, named('shop'), CHILD, [action])],
    ],
  ])('still proves no single request with %s', (_name, more) => {
    const spans = [root, ...more];
    expect(certainty(run(spans, APP), 'createOrder')).toBe("Can't tell");
    expect(judged(spans, APP).category).toBe('cant_tell');
  });
});
