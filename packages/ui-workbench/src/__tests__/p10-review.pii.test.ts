import { describe, expect, it } from 'vitest';
import type { CodeMap, JourneyDefinition } from '@rewind/core-model';
import { classifyReplayability } from '@rewind/adapter-request-history';
import { createBuiltinCases } from '../data-provider.js';
import { journeyImpact } from '../journey-impact.js';
import { buildPrReviewModel } from '../pr-review.js';
import type { WorkbenchCase } from '../types.js';

// Browser modules are plain JavaScript, so they are loaded by URL.
const load = (name: string) => import(new URL(`../../public/${name}`, import.meta.url).href);

const journeys = (...entries: string[]): JourneyDefinition[] => [
  {
    id: 'buy',
    label: 'Buy',
    maxGapMs: 1,
    steps: entries.map((entry, i) => ({ id: `s${String(i)}`, label: entry, entryKind: 'http_route', entry })),
  },
];

/** Two route handlers, both with the symbol `POST`, in different files. */
async function twoPosts(touchedFiles: string[]): Promise<WorkbenchCase> {
  const sample = (await createBuiltinCases())[0]!;
  const ep = (file: string, label: string) => ({ ...sample.codeMap.entryPoints[0]!, id: label, kind: 'http_route' as const, symbol: 'POST', label, file, line: 1 });
  const root = (file: string) => ({ ...sample.codeMap.nodes[0]!, id: file, kind: 'entry' as const, symbol: 'POST', location: { file, line: 1 }, childrenIds: [] });
  const codeMap: CodeMap = {
    ...sample.codeMap,
    entryPoints: [ep('cart.ts', 'POST /cart'), ep('pay.ts', 'POST /pay')],
    nodes: [root('cart.ts'), root('pay.ts')],
    boundaryEdges: [],
  };
  return {
    ...sample,
    codeMap,
    historyLedger: { ...sample.historyLedger, entries: [{ ...sample.historyLedger.entries[0]!, tier: 'changed_path', touchedFiles }] },
  };
}

const ids = (impact: ReturnType<typeof journeyImpact>) =>
  impact.status === 'cant_tell' ? [] : impact.journeys.flatMap((j) => j.steps.map((s) => s.stepId));

describe('journey impact', () => {
  it('keeps handlers that share a symbol apart', async () => {
    const found = await twoPosts(['pay.ts']);
    expect(ids(journeyImpact(found, journeys('POST /cart', 'POST /pay')))).toEqual(['s1']);
  });

  it("is can't tell for a step the code map lacks", async () => {
    const found = await twoPosts(['docs.md']);
    expect(journeyImpact(found, journeys('POST /gone')).status).toBe('cant_tell');
    expect(journeyImpact(found, journeys('POST /cart', 'POST /gone')).status).toBe('cant_tell');
    // `POST` names two entry points, so it names none.
    expect(journeyImpact(found, journeys('POST')).status).toBe('cant_tell');
    expect(journeyImpact(found, journeys('POST /cart')).status).toBe('none_matched');
    const partly = journeyImpact(await twoPosts(['pay.ts']), journeys('POST /pay', 'POST /gone'));
    expect(partly).toMatchObject({ status: 'matched', unknownSteps: ['POST /gone'] });
    const { renderImpact } = await load('lib/verdict-view.js');
    expect(renderImpact({ data: partly })).toContain("Can't tell about: POST /gone");
  });

  it("is can't tell when no code can be followed from a shared symbol", async () => {
    const found = await twoPosts(['helper.ts']);
    const moved = {
      ...found,
      codeMap: {
        ...found.codeMap,
        nodes: found.codeMap.nodes.map((n) => ({ ...n, location: { file: n.location.file, line: 9 } })),
      },
    };
    expect(journeyImpact(moved, journeys('POST /pay')).status).toBe('cant_tell');
  });

  it("is can't tell when every journey belongs to another app", async () => {
    const other = journeys('POST /pay').map((j) => ({ ...j, appId: 'elsewhere' }));
    expect(journeyImpact(await twoPosts(['pay.ts']), other).status).toBe('cant_tell');
  });
});

describe('a commit that lists nothing touched', () => {
  it('leaves PR rows unknown', async () => {
    const found = (await createBuiltinCases())[0]!;
    const model = buildPrReviewModel({
      headCommitSha: found.commitSha,
      codeMap: found.codeMap,
      stepModel: found.stepModel,
      historyLedger: {
        ...found.historyLedger,
        entries: [{ ...found.historyLedger.entries[0]!, touchedFiles: [], touchedNodeIds: [] }],
      },
    });
    expect(new Set(model.rows.map((r) => r.status))).toEqual(new Set(['unknown']));
  });
});

describe('case parts in the page', () => {
  it('can be retried after a failure and are dropped after a blast radius', async () => {
    const { loadCasePart, forgetFailed, resetCaseParts } = await load('lib/case-parts.js');
    const parts = new WeakMap();
    const key = {};
    await loadCasePart(parts, key, async () => Promise.reject(new Error('down')), () => {});
    expect(parts.get(key)).toEqual({ error: 'down' });
    forgetFailed(parts, key);
    expect(parts.has(key)).toBe(false);
    await loadCasePart(parts, key, async () => 'ok', () => {});
    forgetFailed(parts, key);
    expect(parts.get(key)).toEqual({ data: 'ok' });
    const state = { verdicts: parts, impacts: parts, overrides: parts };
    resetCaseParts(state);
    expect(state.verdicts.has(key)).toBe(false);
    expect(state.impacts.has(key)).toBe(false);
    expect(state.overrides.has(key)).toBe(true);
    const { renderImpact } = await load('lib/verdict-view.js');
    expect(renderImpact({ error: 'down' })).toContain('data-action="retry-impact"');
  });
});

describe('playback stays strict about logs', () => {
  it("is blocked by another service's write", () => {
    const span = {
      spanId: 'a',
      traceId: 't',
      name: 'GET /pay',
      startTimeUnixNano: '1',
      endTimeUnixNano: '2',
      statusCode: 'ok' as const,
      attributes: [{ key: 'http.method', state: 'allowed' as const, display: 'GET' }],
    };
    const trace = {
      traceId: 't',
      spans: [span],
      logs: [],
      payloadMeta: { revealed: false as const, readOnly: true as const, source: 'live_trace' as const },
    };
    expect(classifyReplayability(trace)).toBe('read_only');
    const write = {
      logId: 'l',
      traceId: 't',
      spanId: 'other',
      timestampUnixNano: '1',
      severity: 'info' as const,
      body: { key: 'log.body', state: 'allowed' as const, display: 'saved' },
      attributes: [
        { key: 'service.name', state: 'allowed' as const, display: 'billing' },
        { key: 'db.operation', state: 'allowed' as const, display: 'insert' },
      ],
    };
    expect(classifyReplayability({ ...trace, logs: [write] })).toBe('not_replayable');
  });
});
