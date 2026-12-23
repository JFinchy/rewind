import { describe, expect, it } from 'vitest';
import type { BoundaryEdge, MaskedField, NormalizedTrace, TelemetryLog } from '@rewind/core-model';
import { evaluateBoundaryEdgeRule, evaluateEntrySpanMatch } from '../index.js';

const TRACE = 'b'.repeat(32);
const field = (key: string, display: string, state: MaskedField['state'] = 'allowed'): MaskedField => ({ key, state, display });
const masked = (key: string) => field(key, '[masked]', 'masked');

function trace(name: string, attributes: MaskedField[] = [], statusMessage?: string): NormalizedTrace {
  return {
    traceId: TRACE,
    spans: [
      {
        spanId: 'c'.repeat(16),
        traceId: TRACE,
        name,
        startTimeUnixNano: '1',
        endTimeUnixNano: '2',
        attributes,
        statusCode: 'error',
        ...(statusMessage === undefined ? {} : { statusMessage }),
      },
    ],
    logs: [],
    payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
  };
}

const edge = (kind: BoundaryEdge['kind'], staticKey: string): BoundaryEdge => ({
  id: 'edge',
  kind,
  sourceNodeId: 'n',
  target: staticKey,
  staticKey,
  resolved: true,
  location: { file: 'a.ts', line: 1 },
});
const matched = (kind: BoundaryEdge['kind'], key: string, t: NormalizedTrace, logs: TelemetryLog[] = []) =>
  evaluateBoundaryEdgeRule(edge(kind, key), t, logs).matched;

describe('an attribute that contradicts the span name blocks the match', () => {
  it('IPC command', () => {
    expect(matched('ipc_invoke', 'save_user', trace('ipc.save_user'))).toBe(true);
    expect(matched('ipc_invoke', 'save_user', trace('ipc.save_user', [field('command', 'delete_user')]))).toBe(false);
    expect(matched('ipc_invoke', 'save_user', trace('ipc.save_user', [masked('command')]))).toBe(false);
  });

  it('database verb', () => {
    expect(matched('db_query', 'select', trace('select'))).toBe(true);
    expect(matched('db_query', 'select', trace('select', [field('db.operation', 'DELETE')]))).toBe(false);
    expect(matched('db_query', 'SELECT users', trace('SELECT users', [field('db.operation', 'delete')]))).toBe(false);
    expect(matched('db_query', 'select', trace('select', [masked('db.operation')]))).toBe(false);
    // A collection name is another dimension, not a contradiction.
    expect(matched('db_query', 'users', trace('users', [field('db.operation', 'get')]))).toBe(true);
  });

  it('URL of an outgoing call', () => {
    const url = 'https://api.example/pay';
    expect(matched('http_egress', url, trace(url))).toBe(true);
    expect(matched('http_egress', url, trace(url, [field('http.url', 'https://api.example/refund')]))).toBe(false);
    expect(matched('http_egress', url, trace(url, [masked('http.url')]))).toBe(false);
  });

  it('provider of an outgoing call', () => {
    expect(matched('http_egress', 'mailer', trace('mailer'))).toBe(true);
    expect(matched('http_egress', 'mailer', trace('mailer', [field('egress.provider', 'texter')]))).toBe(false);
  });

  it('newer attribute names', () => {
    const url = 'https://api.example/pay';
    expect(matched('db_query', 'select', trace('select', [field('db.operation.name', 'DELETE')]))).toBe(false);
    expect(matched('db_query', 'select', trace('select', [masked('db.operation.name')]))).toBe(false);
    expect(matched('http_egress', url, trace(url, [field('url.full', 'https://api.example/refund')]))).toBe(false);
    expect(matched('http_egress', url, trace(url, [field('url.full', url)]))).toBe(true);
    expect(matched('throw', 'CardDeclined', trace('x', [field('exception.type', 'TimeoutError')], 'CardDeclined'))).toBe(false);
  });

  it('thrown class', () => {
    const msg = 'CardDeclined';
    expect(matched('throw', 'CardDeclined', trace('x', [], msg))).toBe(true);
    expect(matched('throw', 'CardDeclined', trace('x', [field('error.type', 'Error')], msg))).toBe(true);
    expect(matched('throw', 'CardDeclined', trace('x', [field('error.type', 'TimeoutError')], msg))).toBe(false);
  });

  it('log prefix', () => {
    const log = (attributes: MaskedField[]): TelemetryLog => ({
      logId: 'l',
      traceId: TRACE,
      timestampUnixNano: '1',
      severity: 'info',
      body: field('log.body', '[pay] done'),
      attributes,
    });
    expect(matched('log_call', '[pay]', trace('x'), [log([])])).toBe(true);
    expect(matched('log_call', '[pay]', trace('x'), [log([field('log.prefix', '[refund]')])])).toBe(false);
  });

  it('entry function', () => {
    const ep = {
      id: 'save',
      kind: 'server_action' as const,
      symbol: 'save',
      label: 'save',
      file: 'a.ts',
      line: 1,
      commitSha: 'a'.repeat(40),
      astHash: 'e',
      language: 'typescript' as const,
    };
    expect(evaluateEntrySpanMatch(ep, trace('save')).matched).toBe(true);
    expect(evaluateEntrySpanMatch(ep, trace('save', [field('code.function', 'remove')])).matched).toBe(false);
    expect(evaluateEntrySpanMatch(ep, trace('save', [field('code.function.name', 'orders.remove')])).matched).toBe(false);
    expect(evaluateEntrySpanMatch(ep, trace('save', [field('code.function.name', 'orders.save')])).matched).toBe(true);
  });
});
