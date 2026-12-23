import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, type CodeMap, type NormalizedTrace, type RawIncident } from '@rewind/core-model';
import { matchEntryPoint, stepThrough } from '@rewind/evidence-engine';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { createIncidentService } from '../incident.js';
import { buildJourneyReport } from '../journeys.js';
import type { WorkbenchCase } from '../types.js';

const SHA = 'a'.repeat(40);
const TRACE = 'b'.repeat(32);
const at = (file: string) => ({ file, line: 1 });
const node = (id: string, kind: 'entry' | 'call', childrenIds: string[]) => ({
  id,
  kind,
  symbol: id,
  location: at('pay.ts'),
  astHash: id,
  parentId: null,
  childrenIds,
  resolved: true,
});

/** The matching edge sits below the root, out of reach of the entry rule. */
const map = {
  manifest: {
    schemaVersion: SCHEMA_VERSION,
    appId: 'bookshop',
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
      label: 'POST /api/checkout',
      ...at('pay.ts'),
      commitSha: SHA,
      astHash: 'e',
      language: 'typescript',
    },
  ],
  nodes: [node('root', 'entry', ['write']), node('write', 'call', [])],
  boundaryEdges: [
    { id: 'edge', kind: 'db_query', sourceNodeId: 'write', target: 'orders', staticKey: 'insert', resolved: true, location: at('pay.ts') },
  ],
} as CodeMap;

async function radius(route: string | undefined, requests = 1) {
  const field = (key: string, display: string) => ({ key, state: 'allowed' as const, display });
  const first: NormalizedTrace = {
    traceId: TRACE,
    commitSha: SHA,
    spans: [
      {
        spanId: 'c'.repeat(16),
        traceId: TRACE,
        name: 'request',
        startTimeUnixNano: '1000',
        endTimeUnixNano: '2000',
        attributes: [
          field('http.method', 'POST'),
          ...(route === undefined ? [] : [field('http.route', route)]),
          field('db.operation', 'insert'),
        ],
        statusCode: 'error',
      },
    ],
    logs: [],
    payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
  };
  const trace: NormalizedTrace = {
    ...first,
    spans: Array.from({ length: requests }, (_, i) => ({ ...first.spans[0]!, spanId: 'cd'[i]!.repeat(16) })),
  };
  const stepModel = stepThrough({ trace, logs: [], map, manifest: map.manifest });
  const entry = matchEntryPoint(trace, map);
  const none = { completeness: 'complete' as const, items: [] };
  const incident: RawIncident = {
    id: 'PFAKE0001',
    serviceId: 'PBOOKWEB',
    createdAt: '2026-01-01T11:00:00Z',
    resolvedAt: '2026-01-01T12:00:00Z',
    alerts: none,
    logEntries: none,
    changes: none,
  };
  const service = createIncidentService({
    pack: domainPack,
    adapter: {
      parseIncidentUrl: () => incident.id,
      fetchIncident: async () => ({ status: 'found', incident }),
    },
    findTraces: async () => ({ status: 'ok', traceIds: [TRACE], truncated: false, warnings: [] }),
    openTrace: async () => ({
      case: { traceId: TRACE, appId: 'bookshop', commitSha: SHA, codeMap: map, stepModel } as WorkbenchCase,
      failed: true,
      ...(entry === undefined ? {} : { entry }),
    }),
  });
  await service.open('https://incidents.example/x');
  const answer = await service.blastRadius(incident.id);
  if (answer?.status !== 'ok') throw new Error('no blast radius');
  return {
    evidencedSteps: stepModel.certaintySummary.evidenced,
    groups: answer.groups.length,
    unexplained: answer.unexplainedTraceIds.length,
    journeys: answer.journeys.length,
    severalWarned: answer.warnings.some((w) => w.includes('more than one request')),
  };
}

describe('blast radius needs a proven entry point', () => {
  it('groups a trace whose entry matches', async () => {
    expect(await radius('/api/checkout')).toMatchObject({ groups: 1, unexplained: 0, journeys: 1 });
  });

  it.each([undefined, '/api/refund'])('leaves a fallback entry unexplained (%s)', async (route) => {
    const got = await radius(route);
    expect(got.evidencedSteps).toBe(0);
    expect(got).toMatchObject({ groups: 0, unexplained: 1, journeys: 0 });
  });
});

describe('blast radius and a trace holding two requests', () => {
  it('leaves it unexplained and says why', async () => {
    expect(await radius('/api/checkout', 2)).toMatchObject({
      groups: 0,
      unexplained: 1,
      journeys: 0,
      severalWarned: true,
    });
    expect((await radius('/api/checkout')).severalWarned).toBe(false);
  });
});

describe('journey report and a trace holding two requests', () => {
  it('does not place it, and says why', async () => {
    const span = (spanId: string) => ({
      spanId,
      traceId: TRACE,
      name: 'request',
      startTimeUnixNano: '1000',
      endTimeUnixNano: '2000',
      statusCode: 'ok' as const,
      attributes: [
        { key: 'http.method', state: 'allowed' as const, display: 'POST' },
        { key: 'http.route', state: 'allowed' as const, display: '/api/checkout' },
      ],
    });
    const warnings = async (spans: string[]) =>
      (
        await buildJourneyReport({
          journeys: [],
          history: { status: 'ok', rows: [{ traceId: TRACE }], warnings: [], completeness: 'partial' } as never,
          load: async () => ({
            trace: {
              traceId: TRACE,
              commitSha: SHA,
              spans: spans.map((c) => span(c.repeat(16))),
              logs: [],
              payloadMeta: { revealed: false, readOnly: true, source: 'live_trace' },
            },
            map,
          }),
          replayOf: () => 'cant_tell',
          headMaps: [],
          olderMaps: async () => [],
        })
      ).warnings.join(' ');
    expect(await warnings(['c', 'd'])).toContain('more than one request');
    expect(await warnings(['c'])).not.toContain('more than one request');
  });
});
