import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  type CodeMap,
  type CodeNode,
  type MaskedField,
  type NormalizedTrace,
  type TelemetryLog,
  type TelemetrySpan,
} from '@rewind/core-model';
import { stepThrough } from '../index.js';

const SHA = 'a'.repeat(40);
const TRACE = 'b'.repeat(32);
const ROOT = 'c'.repeat(16);
const CHILD = 'd'.repeat(16);
const BILLING = 'e'.repeat(16);
const at = { file: 'pay.ts', line: 1 };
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
const edge = (id: string, kind: 'log_call' | 'throw', sourceNodeId: string, staticKey: string) => ({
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
    { id: 'ep-pay', kind: 'http_route', symbol: 'root', label: 'POST /pay', ...at, commitSha: SHA, astHash: 'e', language: 'typescript' },
  ],
  nodes: [
    node('root', 'entry', null, ['pick', 'reject']),
    node('pick', 'branch', 'root', ['yes', 'no'], { condition: 'ok' }),
    node('yes', 'branch_arm', 'pick', [], { armLabel: 'then' }),
    node('no', 'branch_arm', 'pick', [], { armLabel: 'else' }),
    node('reject', 'throw', 'root'),
  ],
  boundaryEdges: [
    edge('e-yes', 'log_call', 'yes', '[charged]'),
    edge('e-no', 'log_call', 'no', '[declined]'),
    edge('e-throw', 'throw', 'reject', 'CardDeclined'),
  ],
};

const field = (key: string, display: string, state: MaskedField['state'] = 'allowed'): MaskedField => ({ key, state, display });
const span = (spanId: string, service: string, parent?: string, more: MaskedField[] = []): TelemetrySpan => ({
  spanId,
  traceId: TRACE,
  ...(parent === undefined ? {} : { parentSpanId: parent }),
  name: 'work',
  startTimeUnixNano: '1000',
  endTimeUnixNano: '2000',
  attributes: [field('service.name', service), ...more],
  statusCode: 'ok',
});
const root = span(ROOT, 'shop', undefined, [field('http.method', 'POST'), field('http.route', '/pay')]);
const spans = [root, span(CHILD, 'shop', ROOT), span(BILLING, 'billing', ROOT)];

function log(logId: string, body: string, change: Partial<TelemetryLog> = {}): TelemetryLog {
  return {
    logId,
    traceId: TRACE,
    spanId: CHILD,
    timestampUnixNano: '1500',
    severity: 'error',
    body: field('log.body', body),
    attributes: [],
    ...change,
  };
}

function run(logs: TelemetryLog[], via: 'logs' | 'trace' = 'logs') {
  const trace: NormalizedTrace = {
    traceId: TRACE,
    commitSha: SHA,
    spans,
    logs: via === 'trace' ? logs : [],
    payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
  };
  return stepThrough({ trace, logs: via === 'logs' ? logs : [], map, manifest });
}
const of = (model: ReturnType<typeof run>, id: string) => model.steps.find((s) => s.nodeId === id)!;
const aside = (model: ReturnType<typeof run>) => model.warnings.filter((w) => w.includes('log line(s)'));
const hops = (model: ReturnType<typeof run>) =>
  new Set((model.dataTimeline ?? []).flatMap((t) => t.hops.map((h) => h.label)));

const service = (name: string, state?: MaskedField['state']) => ({ attributes: [field('service.name', name, state)] });
const foreign: [string, Partial<TelemetryLog>][] = [
  ["another service's span", { spanId: BILLING }],
  ["another service's span and name", { spanId: BILLING, ...service('billing') }],
];
const unattributed: [string, Partial<TelemetryLog>][] = [
  ['its span id removed', { spanId: undefined as unknown as string }],
  ['its span id corrupted', { spanId: 'f'.repeat(16) }],
  ['its service name corrupted', service('billing')],
  ['its service name hidden', service('[masked]', 'masked')],
  ['no span id and another service name', { spanId: undefined as unknown as string, ...service('billing') }],
  ['an unknown span id and another service name', { spanId: 'f'.repeat(16), ...service('billing') }],
];

describe('Step-Through reads only the request’s own log lines', () => {
  it('evidences the log arm and the throw from its own lines', () => {
    for (const via of ['logs', 'trace'] as const) {
      const got = run([log('1', '[charged] CardDeclined')], via);
      expect(of(got, 'yes').certainty).toBe('Evidenced');
      expect(of(got, 'reject').certainty).toBe('Evidenced');
      expect(of(got, 'pick').untakenArms.map((a) => a.nodeId)).toEqual(['no']);
      expect(aside(got)).toEqual([]);
    }
  });

  it.each([...foreign, ...unattributed])("is can't tell for a log arm and a throw from %s", (_n, change) => {
    for (const via of ['logs', 'trace'] as const) {
      const got = run([log('1', '[charged] CardDeclined', change)], via);
      expect(of(got, 'yes').certainty).toBe("Can't tell");
      expect(of(got, 'reject').certainty).toBe("Can't tell");
      expect(of(got, 'yes').evidence).toEqual([]);
      expect(aside(got)).toHaveLength(1);
      expect(hops(got).has('[charged] CardDeclined')).toBe(false);
    }
  });

  it.each(foreign)('keeps its own arm when the other arm was logged by %s', (_n, change) => {
    const got = run([log('1', '[charged]'), log('2', '[declined]', change)]);
    expect(of(got, 'pick').certainty).toBe('Evidenced');
    expect(of(got, 'pick').untakenArms.map((a) => a.nodeId)).toEqual(['no']);
  });

  it.each(unattributed)('calls no arm untaken when a line that may be its own has %s', (_n, change) => {
    const got = run([log('1', '[charged]'), log('2', '[declined]', change)]);
    expect(of(got, 'pick').certainty).toBe("Can't tell");
    expect(of(got, 'pick').untakenArms).toEqual([]);
  });
});

describe('flag values come only from the request’s own lines', () => {
  const flagMap: CodeMap = {
    ...map,
    boundaryEdges: [
      ...map.boundaryEdges,
      { id: 'e-flag', kind: 'feature_flag', sourceNodeId: 'pick', target: 'newPay', staticKey: 'newPay', resolved: true, location: at },
    ],
  };
  const flag = (change: Partial<TelemetryLog> = {}) =>
    log('f', 'flag', {
      severity: 'info',
      attributes: [field('flag.key', 'newPay'), field('flag.value', 'true'), ...(change.attributes ?? [])],
      ...(change.spanId === undefined && !('spanId' in change) ? {} : { spanId: change.spanId as string }),
    });
  const pick = (line: TelemetryLog) => {
    const trace: NormalizedTrace = {
      traceId: TRACE,
      commitSha: SHA,
      spans,
      logs: [],
      payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
    };
    return of(stepThrough({ trace, logs: [line], map: flagMap, manifest }), 'pick').certainty;
  };

  it('evidences the arm, and not from a removed or corrupted owner', () => {
    expect(pick(flag())).toBe('Evidenced');
    for (const [, change] of [...foreign, ...unattributed]) {
      expect(pick(flag(change))).toBe("Can't tell");
    }
  });
});
