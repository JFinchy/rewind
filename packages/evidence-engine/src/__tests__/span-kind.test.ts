import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  spanKindOf,
  type CodeMap,
  type MaskedField,
  type NormalizedTrace,
  type SpanKind,
  type TelemetrySpan,
} from '@rewind/core-model';
import { matchEntryPoint, observeRequest, stepThrough, verdict } from '../index.js';
import { requestRecords } from '../ownership.js';

const SHA = 'a'.repeat(40);
const TRACE = 'b'.repeat(32);

const map = {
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
    {
      id: 'ep-pay',
      kind: 'http_route',
      symbol: 'pay',
      label: 'POST /pay',
      file: 'pay.ts',
      line: 1,
      commitSha: SHA,
      astHash: 'e',
      language: 'typescript',
    },
  ],
  nodes: [
    {
      id: 'root',
      kind: 'entry',
      symbol: 'pay',
      location: { file: 'pay.ts', line: 1 },
      astHash: 'n',
      parentId: null,
      childrenIds: [],
      resolved: true,
    },
  ],
  boundaryEdges: [
    {
      id: 'edge',
      kind: 'db_query',
      sourceNodeId: 'root',
      target: 'orders',
      staticKey: 'insert',
      resolved: true,
      location: { file: 'pay.ts', line: 2 },
    },
  ],
} as CodeMap;

const field = (key: string, display: string, state: MaskedField['state'] = 'allowed'): MaskedField => ({
  key,
  state,
  display,
});

/** The edge matches in every trace; only the entry attributes vary. */
function trace(...entry: MaskedField[]): NormalizedTrace {
  return {
    traceId: TRACE,
    commitSha: SHA,
    spans: [
      {
        spanId: 'c'.repeat(16),
        traceId: TRACE,
        name: 'request',
        startTimeUnixNano: '1000',
        endTimeUnixNano: '2000',
        attributes: [...entry, field('db.operation', 'insert')],
        statusCode: 'ok',
      },
    ],
    logs: [],
    payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
  };
}

const method = field('http.method', 'POST');
const route = field('http.route', '/pay');
const OURS = '1'.repeat(16);
const ABOVE = '2'.repeat(16);
const MID = '3'.repeat(16);
const TOP = '4'.repeat(16);
const named = (name: string) => field('service.name', name);
const commit = field('commit.sha', SHA);

const span = (
  spanId: string,
  parentSpanId: string | undefined,
  kind: SpanKind | undefined,
  attributes: MaskedField[],
): TelemetrySpan => ({
  spanId,
  traceId: TRACE,
  ...(parentSpanId === undefined ? {} : { parentSpanId }),
  ...(kind === undefined ? {} : { kind }),
  name: 'request',
  startTimeUnixNano: '1000',
  endTimeUnixNano: '2000',
  attributes,
  statusCode: 'error',
});
const request = (parent: string | undefined, kind: SpanKind | undefined, ...more: MaskedField[]) =>
  span(OURS, parent, kind, [method, route, field('db.operation', 'insert'), ...more]);
const gateway = span(ABOVE, undefined, 'client', [named('gateway')]);
const traceOf = (...spans: TelemetrySpan[]): NormalizedTrace => ({ ...trace(), spans });

/** What Step-Through, journeys and verdict() each make of the entry. */
function judge(t: NormalizedTrace, services?: string[]) {
  const extra = services === undefined ? {} : { services };
  const model = stepThrough({ trace: t, logs: [], map, manifest: map.manifest, ...extra });
  const root = model.steps[0]!.certainty;
  const entry = matchEntryPoint(t, map, services)?.id;
  const observed = observeRequest({ trace: t, map, correlationAttributes: [], replay: 'cant_tell', ...extra });
  expect(observed.entry !== undefined).toBe(entry !== undefined);
  expect(verdict({ traceId: TRACE, trace: t, map, ...extra }).entryPointId).toBe(entry);
  expect(root === 'Evidenced').toBe(entry !== undefined);
  return entry === undefined ? "Can't tell" : 'Evidenced';
}

describe('an HTTP entry span is a server span, or the root when no kind is recorded', () => {
  it('counts a server span of this app below a gateway', () => {
    expect(judge(traceOf(gateway, request(ABOVE, 'server', named('shop'), commit)))).toBe('Evidenced');
    expect(judge(traceOf(gateway, request(ABOVE, 'server', named('shop'))), ['shop'])).toBe('Evidenced');
    expect(judge(traceOf(request(undefined, 'server')))).toBe('Evidenced');
  });

  it.each([
    ['removed', undefined],
    ['corrupted', spanKindOf('servre')],
    ['unspecified', spanKindOf(0)],
    ['client', 'client'],
    ['producer', 'producer'],
    ['consumer', 'consumer'],
    ['internal', 'internal'],
  ] as const)("is can't tell below a span when the kind is %s", (_name, kind) => {
    expect(judge(traceOf(gateway, request(ABOVE, kind, named('shop'), commit)))).toBe("Can't tell");
  });

  it.each(['client', 'producer', 'internal', 'unspecified'] as const)(
    'never counts a %s root',
    (kind) => {
      expect(judge(traceOf(request(undefined, kind)))).toBe("Can't tell");
    },
  );

  it('keeps the root rule when no kind is recorded', () => {
    expect(judge(traceOf(request(undefined, undefined)))).toBe('Evidenced');
    expect(judge(traceOf(gateway, request(ABOVE, undefined, named('shop'), commit)))).toBe("Can't tell");
  });

  // A downstream app may serve a route of the same name as one of this app's.
  it.each([
    ['nothing shows the span is this app’s', [named('shop')], undefined],
    ['another service is declared', [named('shop')], ['billing']],
    ['its name is hidden', [field('service.name', '[masked]', 'masked')], ['shop']],
    ['it names no service', [], ['shop']],
    ['the recorded commit is absent', [named('shop'), field('commit.sha', '[absent]', 'absent')], undefined],
  ] as const)("is can't tell below another service when %s", (_name, more, services) => {
    const t = traceOf(gateway, request(ABOVE, 'server', ...more));
    expect(judge(t, services && [...services])).toBe("Can't tell");
  });

  it('needs no declaration below spans of its own service, up to the root', () => {
    const own = span(ABOVE, undefined, 'internal', [named('shop')]);
    expect(judge(traceOf(own, request(ABOVE, 'server', named('shop'))))).toBe('Evidenced');
    // Removal twin: what is above is unknown.
    expect(judge(traceOf(request(ABOVE, 'server', named('shop'))))).toBe("Can't tell");
  });
});

describe('the same-request rules with span kinds', () => {
  const server = (id: string, parent: string | undefined, service: string) =>
    span(id, parent, 'server', [method, route, named(service), commit]);

  it('proves no single request with two services serving the route', () => {
    const t = traceOf(server(TOP, undefined, 'gateway'), request(TOP, 'server', named('shop'), commit));
    expect(judge(t)).toBe("Can't tell");
    expect(judge(t, ['shop', 'gateway'])).toBe("Can't tell");
  });

  it('counts a server span nested in the same service once', () => {
    expect(judge(traceOf(server(TOP, undefined, 'shop'), server(OURS, TOP, 'shop')))).toBe('Evidenced');
  });

  it.each(['client', 'producer'] as const)('counts a call back through a %s span as a second request', (kind) => {
    const call = span(MID, TOP, kind, [named('shop')]);
    expect(judge(traceOf(server(TOP, undefined, 'shop'), call, server(OURS, MID, 'shop')))).toBe("Can't tell");
  });

  it('counts two sibling server spans as two requests', () => {
    expect(judge(traceOf(gateway, server(TOP, ABOVE, 'shop'), server(OURS, ABOVE, 'shop')))).toBe("Can't tell");
  });
});

describe('a server span below a span is this app’s only with the trace’s own commit', () => {
  const below = (...more: MaskedField[]) => traceOf(gateway, request(ABOVE, 'server', named('shop'), ...more));

  it('counts the allowed commit the trace was recorded at', () => {
    expect(judge(below(field('commit.sha', SHA)))).toBe('Evidenced');
    expect(judge(below(field('vcs.commit.sha', SHA)))).toBe('Evidenced');
  });

  it.each([
    ['removed', []],
    ['masked', [field('commit.sha', '[masked]', 'masked')]],
    ['pre-redacted', [field('commit.sha', '[pre-redacted]', 'masked')]],
    ['another commit', [field('commit.sha', 'd'.repeat(40))]],
    ['zero', [field('commit.sha', '0')]],
    ['false', [field('commit.sha', 'false')]],
    ['two records that disagree', [field('commit.sha', SHA), field('vcs.commit.sha', 'd'.repeat(40))]],
  ])("is can't tell when it is %s", (_name, fields) => {
    expect(judge(below(...fields))).toBe("Can't tell");
  });

  it("is can't tell when the trace records no commit", () => {
    const { commitSha: _, ...t } = below(field('commit.sha', SHA));
    expect(matchEntryPoint(t, map)).toBeUndefined();
  });
});

describe('a request served behind an outgoing call is not this request’s', () => {
  const entry = request(undefined, 'server', named('shop'));
  const without = span(OURS, undefined, 'server', [method, route, named('shop')]);
  const call = (kind: SpanKind | undefined) => span(MID, OURS, kind, [named('shop')]);
  /** Another request of the same service: a different route, with the edge. */
  const served = (kind: SpanKind, attributes = [field('db.operation', 'insert')]) =>
    span(TOP, MID, kind, [named('shop'), ...attributes]);
  const edgeStep = (t: NormalizedTrace) =>
    stepThrough({ trace: t, logs: [], map: branchy, manifest: branchy.manifest });
  const branchy = {
    ...map,
    boundaryEdges: map.boundaryEdges,
  } as CodeMap;
  const evidencedEdges = (t: NormalizedTrace) =>
    edgeStep(t).steps.flatMap((s) => s.evidence).filter((e) => e.id.includes('R4_DB_QUERY_SPAN'));

  it.each([
    ['client', 'server'],
    ['producer', 'server'],
    ['producer', 'consumer'],
  ] as const)('ignores a %s call served by a %s span', (out, inbound) => {
    const t = traceOf(without, call(out), served(inbound));
    expect(evidencedEdges(t)).toEqual([]);
    expect(edgeStep(t).warnings.join(' ')).toContain('set aside');
    expect(verdict({ traceId: TRACE, trace: t, map }).category).toBe('cant_tell');
  });

  it('still reads the outgoing call itself and a nested server span without one', () => {
    expect(evidencedEdges(traceOf(entry))).toHaveLength(1);
    const clientWrite = span(MID, OURS, 'client', [field('db.operation', 'insert')]);
    expect(evidencedEdges(traceOf(without, clientWrite))).toHaveLength(1);
    expect(evidencedEdges(traceOf(without, call('internal'), served('server')))).toHaveLength(1);
  });

  it('sets the served request’s log lines aside and calls the logs incomplete', () => {
    const t = traceOf(without, call('client'), served('server', []));
    const line = { logId: 'l', traceId: TRACE, spanId: TOP, timestampUnixNano: '1500', severity: 'info' as const, body: field('body', 'x'), attributes: [] };
    const records = requestRecords(t, [line], [t.spans[0]!]);
    expect(records).toMatchObject({ logs: [], unattributed: 1 });
    expect([...records.spanIds]).toEqual([OURS, MID]);
  });
});
