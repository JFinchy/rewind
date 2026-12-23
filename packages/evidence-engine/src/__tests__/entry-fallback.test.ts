import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  findAffectedJourneys,
  type CodeMap,
  type JourneyDefinition,
  type MaskedField,
  type NormalizedTrace,
} from '@rewind/core-model';
import { matchEntryPoint, stepThrough } from '../index.js';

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
const journeys: JourneyDefinition[] = [
  {
    id: 'buy',
    label: 'Buy',
    maxGapMs: 1,
    steps: [{ id: 'pay', label: 'Pay', entryKind: 'http_route', entry: 'POST /pay' }],
  },
];

function outcome(t: NormalizedTrace) {
  const model = stepThrough({ trace: t, logs: [], map, manifest: map.manifest });
  const entry = matchEntryPoint(t, map);
  return {
    root: model.steps[0]!.certainty,
    journeys: findAffectedJourneys(
      journeys,
      entry === undefined ? [] : [{ traceId: TRACE, appId: 'shop', entry }],
    ).length,
  };
}

describe('a fallback entry point is not evidence of entry', () => {
  it('evidences the root and names the journey only when the entry matches', () => {
    expect(outcome(trace(method, route))).toEqual({ root: 'Evidenced', journeys: 1 });
  });

  it('removal twin: a matching boundary edge alone proves no entry', () => {
    expect(outcome(trace(method))).toEqual({ root: "Can't tell", journeys: 0 });
    expect(outcome(trace())).toEqual({ root: "Can't tell", journeys: 0 });
  });

  it('corruption twin: a wrong or masked route proves no entry', () => {
    for (const bad of [field('http.route', '/refund'), field('http.route', '/pay', 'masked')]) {
      expect(outcome(trace(method, bad))).toEqual({ root: "Can't tell", journeys: 0 });
    }
  });
});

/** The evidenced edge sits on a child of the root, as in a real handler. */
const deep = {
  ...map,
  nodes: [
    { ...map.nodes[0]!, childrenIds: ['charge'] },
    { ...map.nodes[0]!, id: 'charge', kind: 'call', symbol: 'chargeCard', parentId: 'root' },
  ],
  boundaryEdges: [{ ...map.boundaryEdges[0]!, sourceNodeId: 'charge' }],
} as CodeMap;

describe('nothing below an unproven entry is evidenced', () => {
  const through = (t: NormalizedTrace, entryPointId?: string) =>
    stepThrough({
      trace: t,
      logs: [],
      map: deep,
      manifest: deep.manifest,
      ...(entryPointId === undefined ? {} : { entryPointId }),
    });
  const child = (t: NormalizedTrace, entryPointId?: string) =>
    through(t, entryPointId).steps.find((s) => s.symbol === 'chargeCard')!;
  const refund = trace(method, field('http.route', '/refund'));

  it.each([undefined, 'ep-pay'])('evidences the child when the entry matches (%s)', (id) => {
    expect(child(trace(method, route), id).certainty).toBe('Evidenced');
  });

  it.each([undefined, 'ep-pay'])('removal and corruption twins on the child step (%s)', (id) => {
    for (const bad of [trace(method), refund, trace(method, field('http.route', '/pay', 'masked'))]) {
      const step = child(bad, id);
      expect(step).toMatchObject({ certainty: "Can't tell", evidence: [] });
      const model = through(bad, id);
      expect(model.certaintySummary).toMatchObject({ evidenced: 0, inferred: 0 });
      expect(model.warnings.join(' ')).toContain("Can't tell which entry point this trace ran");
    }
  });

  it('says nothing about a view with no trace', () => {
    const none = { ...refund, spans: [] };
    expect(through(none, 'ep-pay').warnings.join(' ')).not.toContain('this trace ran');
  });
});

describe('an HTTP entry span is the trace root', () => {
  it('does not count an outgoing or downstream span below another', () => {
    const t = trace(method, route);
    const nested = { ...t, spans: [{ ...t.spans[0]!, parentSpanId: 'd'.repeat(16) }] };
    expect(matchEntryPoint(t, map)?.id).toBe('ep-pay');
    expect(matchEntryPoint(nested, map)).toBeUndefined();
  });
});
