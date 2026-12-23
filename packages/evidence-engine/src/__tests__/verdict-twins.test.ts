import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  VERDICT_CATEGORIES,
  VERDICT_RULES,
  buildTicketExport,
  withHumanOverride,
  type CodeMap,
  type MaskedField,
  type NormalizedTrace,
  type TelemetrySpan,
} from '@rewind/core-model';
import { verdict } from '../index.js';

const SHA = 'a'.repeat(40);
const TRACE = 'b'.repeat(32);
const ROOT = 'c'.repeat(16);
const DB = 'd'.repeat(16);
const at = { file: 'pay.ts', line: 1 };
const node = (id: string, kind: 'entry' | 'call' | 'throw', childrenIds: string[] = []) => ({
  id,
  kind,
  symbol: id,
  location: at,
  astHash: id,
  parentId: id === 'root' ? null : 'root',
  childrenIds,
  resolved: true,
});
const edge = (id: string, kind: 'db_query' | 'throw', sourceNodeId: string, staticKey: string) => ({
  id,
  kind,
  sourceNodeId,
  target: staticKey,
  staticKey,
  resolved: true,
  location: at,
});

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
  nodes: [node('root', 'entry', ['write', 'reject']), node('write', 'call'), node('reject', 'throw')],
  boundaryEdges: [edge('e-db', 'db_query', 'write', 'insert'), edge('e-throw', 'throw', 'reject', 'CardDeclined')],
};

const field = (key: string, display: string, state: MaskedField['state'] = 'allowed'): MaskedField => ({
  key,
  state,
  display,
});

interface Shape {
  status?: MaskedField | null;
  route?: MaskedField | null;
  rootError?: boolean;
  db?: { op?: MaskedField | null; error?: boolean } | null;
  errorType?: MaskedField;
  commit?: string;
  extra?: TelemetrySpan[];
}

function span(spanId: string, attributes: (MaskedField | null | undefined)[], error: boolean, parent?: string): TelemetrySpan {
  return {
    spanId,
    traceId: TRACE,
    ...(parent === undefined ? {} : { parentSpanId: parent }),
    name: 'work',
    startTimeUnixNano: '1000',
    endTimeUnixNano: '2000',
    attributes: attributes.filter((a): a is MaskedField => a !== null && a !== undefined),
    statusCode: error ? 'error' : 'ok',
  };
}

function trace(shape: Shape = {}): NormalizedTrace {
  const { route = field('http.route', '/pay'), db } = shape;
  return {
    traceId: TRACE,
    commitSha: shape.commit ?? SHA,
    spans: [
      span(ROOT, [field('http.method', 'POST'), route, shape.status, shape.errorType], shape.rootError ?? true),
      ...(db ? [span(DB, [db.op === undefined ? field('db.operation', 'insert') : db.op], db.error ?? true, ROOT)] : []),
      ...(shape.extra ?? []),
    ],
    logs: [],
    payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
  };
}

const run = (t: NormalizedTrace, more: object = {}) => verdict({ traceId: TRACE, trace: t, map, ...more });
const status = (code: string, state?: MaskedField['state']) => field('http.status_code', code, state);
const masked = (key: string) => field(key, '[masked]', 'masked');

const positive = {
  dependency_error: { db: {} },
  thrown_error: { errorType: field('error.type', 'CardDeclined') },
  request_rejected: { status: status('402'), rootError: false },
} satisfies Record<string, Shape>;

describe('every category has a documented rule and a positive case', () => {
  it('documents each category', () => {
    expect(Object.keys(VERDICT_RULES).sort()).toEqual([...VERDICT_CATEGORIES].sort());
    expect(Object.keys(positive)).toEqual(VERDICT_CATEGORIES.filter((c) => c !== 'cant_tell'));
  });

  it.each(Object.entries(positive))('%s is Evidenced and cites ids', (category, shape) => {
    const got = run(trace(shape));
    expect(got).toMatchObject({ category, certainty: 'Evidenced', entryPointId: 'ep-pay' });
    expect(got.citations.length).toBeGreaterThan(0);
  });
});

/** [rule, removal twin, corruption twin] for the datum that decides it. */
const twins: [string, string, Shape, Shape][] = [
  ['dependency_error', 'span error', { db: { error: false } }, { db: { error: false }, extra: [span('9'.repeat(16), [], true, ROOT)] }],
  ['dependency_error', 'operation', { db: { op: null } }, { db: { op: masked('db.operation') } }],
  ['thrown_error', 'error type', {}, { errorType: masked('error.type') }],
  ['request_rejected', 'status', { rootError: true }, { rootError: true, status: status('4xx') }],
  ['request_rejected', 'status readability', { rootError: false }, { rootError: true, status: status('402', 'masked') }],
];

describe.each(Object.keys(positive))('common evidence of %s', (category) => {
  const shape = positive[category as keyof typeof positive] as Shape;
  const failureRemoved: Shape =
    category === 'request_rejected' ? { rootError: false } : { ...shape, rootError: false };

  it.each([
    ['removed route', { ...shape, route: null }],
    ['corrupted route', { ...shape, route: masked('http.route') }],
    ['wrong route', { ...shape, route: field('http.route', '/refund') }],
    ['another commit', { ...shape, commit: 'f'.repeat(40) }],
    ['removed failure', failureRemoved],
    ['corrupted failure', { ...shape, rootError: false, status: status('oops') }],
  ])("%s is can't tell", (_name, broken) => {
    expect(run(trace(broken))).toMatchObject({ category: 'cant_tell', certainty: "Can't tell" });
  });

  it("is can't tell without a code map or a trace", () => {
    expect(verdict({ traceId: TRACE, trace: trace(shape) }).category).toBe('cant_tell');
    expect(verdict({ traceId: TRACE, map }).category).toBe('cant_tell');
    expect(run({ ...trace(shape), spans: [] }).category).toBe('cant_tell');
  });
});

describe('twins of each category datum', () => {
  it.each(twins)("%s: removing or corrupting its %s is can't tell", (_category, _datum, removal, corruption) => {
    expect(run(trace(removal)).category).toBe('cant_tell');
    expect(run(trace(corruption)).category).toBe('cant_tell');
  });
});

describe('ambiguity and partial data', () => {
  it('never picks one of two matching categories', () => {
    const got = run(trace({ db: {}, errorType: field('error.type', 'CardDeclined') }));
    expect(got).toMatchObject({ category: 'cant_tell', contenders: ['dependency_error', 'thrown_error'] });
    expect(got.citations).toHaveLength(2);
  });

  it('does not attribute the entry span error to a dependency', () => {
    const t = trace({});
    const root = { ...t.spans[0]!, attributes: [...t.spans[0]!.attributes, field('db.operation', 'insert')] };
    expect(run({ ...t, spans: [root] }).category).toBe('cant_tell');
  });

  it('weakens the claim when logs are incomplete, and says so', () => {
    const got = run(trace({ db: {} }), { logsIncomplete: true });
    expect(got).toMatchObject({ category: 'dependency_error', certainty: 'Inferred' });
    expect(got.warnings.join(' ')).toContain('Logs could not all be read');
  });

  it('weakens the claim when another error is unexplained', () => {
    const got = run(trace({ db: {}, extra: [span('9'.repeat(16), [], true, ROOT)] }));
    expect(got).toMatchObject({ category: 'dependency_error', certainty: 'Inferred' });
  });

  it('never reads a healthy request as proof of success', () => {
    const got = run(trace({ rootError: false, status: status('200') }));
    expect(got.category).toBe('cant_tell');
    expect(got.reason).toContain('does not show the request succeeded');
  });
});

describe("only this request's own records count", () => {
  const db = (parent: string | undefined, service?: string) =>
    span(DB, [field('db.operation', 'insert'), service ? field('service.name', service) : null], true, parent);
  const withRoot = (...extra: TelemetrySpan[]) => {
    const t = trace({ extra });
    const root = { ...t.spans[0]!, attributes: [...t.spans[0]!.attributes, field('service.name', 'shop')] };
    return run({ ...t, spans: [root, ...extra] });
  };

  it('counts a child of the entry span in the same service', () => {
    expect(withRoot(db(ROOT, 'shop')).category).toBe('dependency_error');
  });

  it('ignores a detached span and another service', () => {
    expect(withRoot(db(undefined)).category).toBe('cant_tell');
    expect(withRoot(db('e'.repeat(16))).category).toBe('cant_tell');
    expect(withRoot(db(ROOT, 'other')).category).toBe('cant_tell');
  });

  const log = (body: string, extra: MaskedField[] = []) => ({
    logId: 'log-1',
    traceId: TRACE,
    timestampUnixNano: '1500',
    severity: 'error' as const,
    body: field('log.body', body),
    attributes: extra,
  });

  it('only infers a throw matched by a log line', () => {
    const got = run(trace(), { logs: [log('CardDeclined at checkout')] });
    expect(got).toMatchObject({ category: 'thrown_error', certainty: 'Inferred' });
    expect(got.citations[0]!.spanId).toBeUndefined();
  });

  it('weakens a claim beside an unexplained error log', () => {
    const got = run(trace({ db: {} }), { logs: [log('something else broke')] });
    expect(got).toMatchObject({ category: 'dependency_error', certainty: 'Inferred' });
  });
});

describe('human override and ticket export', () => {
  const computed = run(trace({ db: {} }));

  it('keeps the computed verdict beside the override', () => {
    const reviewed = withHumanOverride(computed, 'thrown_error');
    expect(reviewed.computed).toEqual(computed);
    expect(reviewed.override).toEqual({ category: 'thrown_error', setBy: 'human' });
    const out = buildTicketExport(reviewed);
    expect(out.computed.category).toBe('dependency_error');
    expect(out.text).toContain('Human override: thrown_error');
  });

  it('copies ids only: no reason, warning or unchecked value', () => {
    const hostile = {
      ...computed,
      traceId: 'ada.reader@example.com',
      commitSha: 'Ada Lovelace',
      entryPointId: 'ada reader',
      reason: 'ada.reader@example.com',
      warnings: ['ada.reader@example.com'],
      citations: [{ category: 'thrown_error' as const, ruleId: 'R7_THROW_ERROR_EVENT', nodeId: 'reject', spanId: 'ada.reader' }],
    };
    const out = buildTicketExport(
      { computed: hostile },
      { incidentIds: ['Ada Lovelace'], journeys: [{ journeyId: 'buy', stepIds: ['pay', 'Ada L'] }] },
    );
    expect(JSON.stringify(out)).not.toMatch(/ada|Lovelace/i);
    expect(out.text).toContain('Journey: buy steps pay');
  });
});
