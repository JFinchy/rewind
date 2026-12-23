import { describe, expect, it } from 'vitest';
import type {
  CodeMap,
  JourneyDefinition,
  JourneyRequest,
  MaskedField,
  NormalizedTrace,
  StepStaleness,
  TelemetrySpan,
} from '@rewind/core-model';
import { createSessionMasker } from '../../../masker/src/index.js';
import { observeRequest, runJourney, suggestJourneys } from '../journey.js';

const SHA = 'a'.repeat(40);
const TRACE = 'b'.repeat(32);

const entryPoint = (label: string) => ({
  id: `ep:${label}`,
  kind: 'http_route' as const,
  symbol: label,
  label,
  file: 'app.ts',
  line: 1,
  commitSha: SHA,
  astHash: label,
  language: 'typescript',
});

const map = {
  manifest: { commitSha: SHA },
  entryPoints: ['GET /books', 'POST /cart', 'POST /pay'].map(entryPoint),
} as unknown as CodeMap;

const field = (key: string, display: string): MaskedField => ({ key, state: 'allowed', display });

function span(route: string, extra: Partial<TelemetrySpan> = {}): TelemetrySpan {
  const [method, path] = route.split(' ') as [string, string];
  return {
    spanId: 'c'.repeat(16),
    traceId: TRACE,
    name: 'request',
    startTimeUnixNano: '1000',
    endTimeUnixNano: '2000',
    attributes: [field('http.method', method), field('http.route', path)],
    statusCode: 'ok',
    ...extra,
  };
}

function trace(spans: TelemetrySpan[], commitSha: string | null = SHA): NormalizedTrace {
  return {
    traceId: TRACE,
    ...(commitSha === null ? {} : { commitSha }),
    spans,
    logs: [],
    payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
  };
}

const observe = (t: NormalizedTrace) =>
  observeRequest({ trace: t, map, correlationAttributes: ['shop.cart'], replay: 'read_only' });

const journey: JourneyDefinition = {
  id: 'buy',
  label: 'Buy a book',
  maxGapMs: 1000,
  steps: ['GET /books', 'POST /cart', 'POST /pay'].map((entry, i) => ({
    id: `s${String(i + 1)}`,
    label: entry,
    entryKind: 'http_route',
    entry,
  })),
};
const keyed: JourneyDefinition = { ...journey, correlationAttribute: 'shop.cart' };

const current: StepStaleness[] = journey.steps.map((s) => ({ stepId: s.id, status: 'current' }));

function request(id: string, ms: number, label?: string, extra: Partial<JourneyRequest> = {}) {
  return {
    traceId: id,
    startTimeUnixNano: String(ms * 1_000_000),
    ...(label === undefined ? {} : { entry: { kind: 'http_route', label, symbol: label } }),
    outcome: 'succeeded',
    replay: 'read_only',
    ...extra,
  } as JourneyRequest;
}

const books = request('1', 100, 'GET /books');
const cart = request('2', 200, 'POST /cart');
const pay = request('3', 300, 'POST /pay');

const run = (
  requests: JourneyRequest[],
  { definition = journey, historyComplete = true, staleness = current } = {},
) => runJourney(definition, { requests, historyComplete, staleness });
const states = (requests: JourneyRequest[], options = {}) =>
  run(requests, options)[0]!.steps.map((s) => `${s.state}/${s.certainty}`);

describe('observing the entry point of a request', () => {
  it('names it only for the trace commit and one matching route', () => {
    expect(observe(trace([span('GET /books')])).entry?.label).toBe('GET /books');
  });

  it('removal twin: without the commit or the route there is no entry', () => {
    const route = span('GET /books');
    expect(observe(trace([route], null)).entry).toBeUndefined();
    expect(observe(trace([{ ...route, attributes: [] }])).entry).toBeUndefined();
  });

  it('corruption twin: a wrong commit, a masked route or two entries give no entry', () => {
    const route = span('GET /books');
    expect(observe(trace([route], 'f'.repeat(40))).entry).toBeUndefined();
    const masked = route.attributes.map((a) => ({ ...a, state: 'masked' as const }));
    expect(observe(trace([{ ...route, attributes: masked }])).entry).toBeUndefined();
    expect(observe(trace([route, span('POST /cart')])).entry).toBeUndefined();
  });

  it('failure needs a recorded failure', () => {
    const failed = span('GET /books', { statusCode: 'error' });
    expect(observe(trace([failed])).outcome).toBe('failed');
    const status = span('GET /books', { statusCode: 'unset' });
    const with500 = { ...status, attributes: [...status.attributes, field('http.status_code', '500')] };
    expect(observe(trace([with500])).outcome).toBe('failed');
    // Removal twin.
    expect(observe(trace([status])).outcome).toBe('unrecorded');
    // Corruption twin.
    const bad = { ...status, attributes: [...status.attributes, field('http.status_code', 'x500')] };
    expect(observe(trace([bad])).outcome).toBe('unrecorded');
    // A hidden status may be a failure, even where the span says ok.
    const hidden = { key: 'http.status_code', state: 'masked' as const, display: '[masked]' };
    const ok = span('GET /books');
    expect(observe(trace([{ ...ok, attributes: [...ok.attributes, hidden] }])).outcome).toBe(
      'unrecorded',
    );
  });
});

describe('grouping by a recorded key', () => {
  const masker = createSessionMasker();
  /** Two visitors' requests as they arrive from ingestion, masker and all. */
  const grouped = (first?: string, second = first) => {
    const requests = [first, second].map((value, i) => {
      const raw = span(i === 0 ? 'GET /books' : 'POST /cart');
      const masked = masker.maskTrace({
        traceId: String(i),
        commitSha: SHA,
        logs: [],
        payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
        spans: [
          {
            ...raw,
            traceId: String(i),
            startTimeUnixNano: String((i + 1) * 90_000_000_000),
            attributes: {
              'http.method': raw.attributes[0]!.display,
              'http.route': raw.attributes[1]!.display,
              ...(value === undefined ? {} : { 'shop.cart': value }),
            },
          },
        ],
      });
      return observe(masked);
    });
    return run(requests, { definition: keyed }).map((r) => r.groupedBy);
  };

  it('joins requests that record the same key', () => {
    expect(grouped('cart-77')).toEqual(['correlation_key']);
  });

  it('removal twin: without the key nothing joins them', () => {
    expect(grouped(undefined)).toEqual(['time_gap', 'time_gap']);
  });

  for (const value of ['****', 'xxxx', 'REDACTED', '<redacted>', '[FILTERED]', 'null', 'None', 'undefined', 'N/A', '-', '00000000-0000-0000-0000-000000000000']) {
    it(`corruption twin: the placeholder ${value} is no key`, () => {
      expect(grouped(value)).toEqual(['time_gap', 'time_gap']);
    });
  }
});

describe('reached and failed', () => {
  it('evidences observed steps', () => {
    expect(states([books, { ...cart, outcome: 'failed' }, pay])).toEqual([
      'reached/Evidenced',
      'failed/Evidenced',
      'reached/Evidenced',
    ]);
  });

  it("removal twin: without the entry the step is can't tell", () => {
    expect(states([books, request('2', 200), pay])[1]).toBe("not_observed/Can't tell");
  });

  it("corruption twin: another route leaves the step can't tell", () => {
    expect(states([books, request('2', 200, 'POST /carts'), pay], { historyComplete: false })[1]).toBe(
      "not_observed/Can't tell",
    );
  });

  it('weakens a time-gap run when history is partial or a start time is missing', () => {
    expect(states([books], { historyComplete: false })[0]).toBe('reached/Inferred');
    const { startTimeUnixNano: _start, ...untimed } = cart;
    expect(states([books, untimed])[0]).toBe('reached/Inferred');
  });

  it('keeps a recorded key run evidenced, grouped across the gap', () => {
    const keys = { 'shop.cart': 'k1' };
    const runs = run([{ ...books, keys }, { ...request('2', 90_000, 'POST /cart'), keys }], {
      definition: keyed,
      historyComplete: false,
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ groupedBy: 'correlation_key' });
    expect(runs[0]!.steps[1]!.certainty).toBe('Evidenced');
  });

  it('starts another run after the gap', () => {
    expect(run([books, request('2', 5000, 'POST /cart')])).toHaveLength(2);
  });
});

describe('skipped', () => {
  const skipped = 'skipped/Inferred';
  const unknown = "not_observed/Can't tell";

  it('is inferred only between two observed steps in complete history', () => {
    expect(states([books, pay])[1]).toBe(skipped);
  });

  it("removal twin: without a bracketing request it is can't tell", () => {
    expect(states([books])[1]).toBe(unknown);
    expect(states([pay])[1]).toBe(unknown);
  });

  it("corruption twin: partial history, an unexamined request or stale code is can't tell", () => {
    expect(states([books, pay], { historyComplete: false })[1]).toBe(unknown);
    expect(states([books, request('9', 200), pay])[1]).toBe(unknown);
    for (const status of ['removed', 'renamed', 'cant_tell'] as const) {
      const staleness = current.map((s) => (s.stepId === 's2' ? { ...s, status } : s));
      expect(states([books, pay], { staleness })[1]).toBe(unknown);
    }
    // Out of order: the later step came first.
    expect(states([request('1', 400, 'GET /books'), pay])[1]).toBe(unknown);
    // A keyless request for the step may be the keyed run's own.
    const keys = { 'shop.cart': 'k1' };
    expect(
      states([{ ...books, keys }, cart, { ...pay, keys }], { definition: keyed })[1],
    ).toBe(unknown);
  });
});

describe('suggested journeys', () => {
  const twice = [books, cart, request('4', 9000, 'GET /books'), request('5', 9100, 'POST /cart')];

  it('suggests a sequence seen twice that no journey declares', () => {
    expect(suggestJourneys(twice, [journey], 1000)).toEqual([
      { entries: ['GET /books', 'POST /cart'], occurrences: 2 },
    ]);
  });

  it('suggests nothing from one occurrence, or what is already declared', () => {
    expect(suggestJourneys([books, cart], [], 1000)).toEqual([]);
    const declared = { ...journey, steps: journey.steps.slice(0, 2) };
    expect(suggestJourneys(twice, [declared], 1000)).toEqual([]);
  });
});
