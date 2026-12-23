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
const run = (spans: TelemetrySpan[], logs: TelemetryLog[] = []) =>
  stepThrough({ trace: traceOf(spans), logs, map, manifest });
const of = (model: ReturnType<typeof run>, id: string) => model.steps.find((s) => s.nodeId === id);
const certainty = (model: ReturnType<typeof run>, id: string) => of(model, id)?.certainty;
const untaken = (model: ReturnType<typeof run>) => of(model, 'pick')?.untakenArms.map((a) => a.nodeId);
const asideWarning = (model: ReturnType<typeof run>) => model.warnings.filter((w) => /span\(s\).*set aside/.test(w));

/** A flag, a throw and a write, recorded by one span under `parent`. */
const work = (spanId: string, service: MaskedField | null, parent: string, value = 'false') =>
  span(spanId, service, parent, [...flagOf(value), field('db.operation', 'insert')], declined);

describe('Step-Through reads only the request’s own spans', () => {
  it('evidences from its own spans', () => {
    const got = run([root, work(CHILD, named('shop'), ROOT)]);
    for (const id of ['pick', 'no', 'reject', 'save']) expect(certainty(got, id), id).toBe('Evidenced');
    expect(untaken(got)).toEqual(['yes']);
    expect(asideWarning(got)).toEqual([]);
  });

  it.each([
    ['another service', [work(BILLING, named('billing'), ROOT)]],
    ['a descendant of another service', [span(BILLING, named('billing'), ROOT), work(UNDER, null, BILLING)]],
    ['a hidden service name', [work(CHILD, field('service.name', '[masked]', 'masked'), ROOT)]],
  ])("is can't tell for records from %s", (_name, others) => {
    const got = run([root, ...others]);
    for (const id of ['pick', 'reject', 'save']) expect(certainty(got, id), id).toBe("Can't tell");
    expect(untaken(got)).toEqual([]);
    expect(asideWarning(got)).toHaveLength(1);
    expect((got.dataTimeline ?? []).find((t) => t.key === 'flag.key')).toBeUndefined();
  });

  it('never matches two hidden names that carry no fingerprint', () => {
    const hidden = field('service.name', '[masked]', 'masked');
    const got = run([{ ...root, attributes: [hidden, action] }, work(CHILD, hidden, ROOT)]);
    expect(certainty(got, 'save')).toBe("Can't tell");
  });

  it.each([
    ['a flag', span(BILLING, named('billing'), ROOT, flagOf('false'))],
    ['a call in the other arm', span(BILLING, named('billing'), ROOT, [field('db.operation', 'delete')])],
  ])('lists no arm untaken when a set-aside span records %s that disagrees', (_name, other) => {
    const got = run([root, span(CHILD, named('shop'), ROOT, flagOf('true')), other]);
    expect(certainty(got, 'yes')).toBe('Evidenced');
    expect(untaken(got)).toEqual([]);
  });
});

describe('entry spans in more than one service', () => {
  const twin = (service: MaskedField | null) => span(BILLING, service, ROOT, [action], declined);

  it.each([
    ['another service', root, twin(named('billing'))],
    ['one that records none', root, twin(null)],
    ['a root that records none', { ...root, attributes: [action] }, twin(named('billing'))],
  ])("is can't tell with %s", (_name, first, second) => {
    const spans = [first, second];
    const got = run(spans);
    expect(certainty(got, 'createOrder')).toBe("Can't tell");
    expect(certainty(got, 'reject')).toBe("Can't tell");
    expect(verdict({ traceId: TRACE, trace: traceOf(spans), map }).category).toBe('cant_tell');
  });

  it('stands when they agree', () => {
    expect(certainty(run([root, twin(named('shop'))]), 'createOrder')).toBe('Evidenced');
  });
});

describe('a line that may be the request’s own', () => {
  const line = (change: Partial<TelemetryLog>, body = 'CardDeclined'): TelemetryLog => ({
    logId: body,
    traceId: TRACE,
    spanId: CHILD,
    timestampUnixNano: '1500',
    severity: 'error',
    body: field('log.body', body),
    attributes: [],
    ...change,
  });
  const shop = span(CHILD, named('shop'), ROOT, flagOf('true'));
  const orphan = span(UNDER, named('shop'), '9'.repeat(16));
  const billing = span(BILLING, named('billing'), ROOT);
  const flagLine = (change: Partial<TelemetryLog>) =>
    line({ severity: 'info', attributes: [...flagOf('false'), ...(change.attributes ?? [])], ...(change.spanId ? { spanId: change.spanId } : {}) }, 'flag');

  it.each([
    ['its own span, whose parent is missing', { spanId: UNDER }],
    ['its own span, naming another service', { attributes: [named('billing')] }],
    ['another service’s span, naming its own', { spanId: BILLING, attributes: [named('shop')] }],
    ['its own span, with a hidden name', { attributes: [field('service.name', '[masked]', 'masked')] }],
  ] as [string, Partial<TelemetryLog>][])('counts as missing when it is on %s', (_name, change) => {
    const got = run([root, shop, orphan, billing], [flagLine(change)]);
    expect(certainty(got, 'pick')).toBe("Can't tell");
    expect(untaken(got)).toEqual([]);
  });

  it('infers, never evidences, a log-only throw beside such a line', () => {
    const got = run([root, shop, billing], [line({}), line({ spanId: '9'.repeat(16) }, 'other')]);
    expect(certainty(got, 'reject')).toBe('Inferred');
    expect(verdict({ traceId: TRACE, trace: traceOf([root, shop, billing], [line({}), line({ spanId: '9'.repeat(16) }, 'other')]), map }))
      .toMatchObject({ category: 'thrown_error', certainty: 'Inferred' });
    expect(certainty(run([root, shop], [line({})]), 'reject')).toBe('Evidenced');
  });
});

describe('another request of the same service in the same trace', () => {
  const shop = named('shop');
  const GATE = '1'.repeat(16);
  const gateway = span(GATE, shop, undefined);
  const action2 = { ...root, parentSpanId: GATE };
  /** Where the other request's span hangs, with the spans around it. */
  const places: [string, TelemetrySpan[], string | undefined][] = [
    ['a sibling subtree', [gateway, action2], GATE],
    ['a second root', [root], undefined],
    ['a span whose parent is missing', [root], '9'.repeat(16)],
  ];
  const other = (parent: string | undefined, more: MaskedField[], change: Partial<TelemetrySpan> = {}) =>
    span(UNDER, shop, parent, more, change);
  const full = [...flagOf('false'), field('db.operation', 'insert')];

  it.each(places)('is not read from %s', (_name, spans, parent) => {
    const got = run([...spans, other(parent, full, declined)]);
    expect(certainty(got, 'createOrder')).toBe('Evidenced');
    for (const id of ['pick', 'reject', 'save']) expect(certainty(got, id), id).toBe("Can't tell");
    expect(untaken(got)).toEqual([]);
    expect(asideWarning(got)).toHaveLength(1);
    expect((got.dataTimeline ?? []).find((t) => t.key === 'flag.key')).toBeUndefined();
  });

  it.each(places)('leaves no arm untaken when %s disagrees', (_name, spans, parent) => {
    const got = run([...spans, span(CHILD, shop, ROOT, flagOf('true')), other(parent, flagOf('false'))]);
    expect(certainty(got, 'yes')).toBe('Evidenced');
    expect(untaken(got)).toEqual([]);
  });

  // The twin: the same span under the entry span is this request's.
  it.each(places)('is read once %s is moved under the entry span', (_name, spans) => {
    const got = run([...spans, other(ROOT, full, declined)]);
    for (const id of ['pick', 'reject', 'save']) expect(certainty(got, id), id).toBe('Evidenced');
    expect(untaken(got)).toEqual(['yes']);
  });

  it('counts a line naming a service under an unnamed entry span as missing', () => {
    const bare = { ...root, attributes: [action] };
    const got = run(
      [bare, span(CHILD, null, ROOT, flagOf('true'))],
      [{ logId: 'l', traceId: TRACE, spanId: CHILD, timestampUnixNano: '1', severity: 'error', body: field('log.body', 'CardDeclined'), attributes: [named('billing')] }],
    );
    expect(certainty(got, 'reject')).toBe("Can't tell");
    expect(certainty(got, 'pick')).toBe("Can't tell");
  });
});
