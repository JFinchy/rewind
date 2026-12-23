import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { createBuiltinCases } from '../data-provider.js';
import { journeyImpact } from '../journey-impact.js';
import { createWorkbenchServer, type WorkbenchServer } from '../index.js';

// Browser modules are plain JavaScript, so they are loaded by URL.
const load = (name: string) => import(new URL(`../../public/${name}`, import.meta.url).href);

const PERSONAL = /ada\.reader|Ada Lovelace|CUS-0001|\[masked\]|"state":"masked"/;
/** The commit of the first built-in sample case. */
const SHA = '0dec0de0dec0de0dec0de0dec0de0dec0de0de00';
const TRACE = 'a1'.repeat(16);

let server: WorkbenchServer | undefined;
let dir: string | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
  if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });

/** A capture of one failed request whose span carries personal data. */
function capture(action: string): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-verdict-'));
  const file = path.join(dir, 'capture.json');
  const span = {
    traceId: TRACE,
    spanId: 'c3'.repeat(8),
    name: 'GET /people/ada.reader@example.com',
    startTimeUnixNano: '1700000000000000000',
    endTimeUnixNano: '1700000001000000000',
    status: { code: 2 },
    attributes: [
      attr('http.method', 'POST'),
      attr('action.name', action),
      attr('http.status_code', '402'),
      attr('commit.sha', SHA),
      attr('customer.name', 'Ada Lovelace'),
      attr('bookshop.customer_id', 'CUS-0001'),
    ],
  };
  fs.writeFileSync(
    file,
    JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }),
  );
  return file;
}

async function boot(extra: object = {}) {
  server = createWorkbenchServer({ host: '127.0.0.1', port: 0, domainPack, ...extra });
  await server.start();
  return server;
}

async function get(route: string, init?: RequestInit) {
  const res = await fetch(`${server!.url()}${route}`, init);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

async function openCaptured(): Promise<string> {
  const sample = (await createBuiltinCases())[0]!;
  const action = sample.codeMap.entryPoints[0]!.symbol;
  await boot({ initialCases: [sample], otlpFiles: [capture(action)] });
  const found = await get('/api/lookup', { headers: { 'x-rewind-identifier': TRACE } });
  return found.body.case.id as string;
}

describe('verdict route', () => {
  it('judges a captured trace and exports ids only', async () => {
    const id = await openCaptured();
    const got = await get(`/api/cases/${id}/verdict`);
    expect(got.status).toBe(200);
    expect(got.body.review.computed).toMatchObject({ category: 'request_rejected', traceId: TRACE });
    expect(got.body.review.override).toBeUndefined();
    expect(got.body.export.text).toContain(`Rewind verdict for trace ${TRACE}`);
    expect(got.text).not.toMatch(PERSONAL);
  });

  it('shows an override beside the computed verdict and stores none', async () => {
    const id = await openCaptured();
    const over = await get(`/api/cases/${id}/verdict?override=thrown_error`);
    expect(over.body.review.computed.category).toBe('request_rejected');
    expect(over.body.review.override).toEqual({ category: 'thrown_error', setBy: 'human' });
    expect((await get(`/api/cases/${id}/verdict`)).body.review.override).toBeUndefined();
  });

  it('accepts no free text and no write', async () => {
    const id = await openCaptured();
    for (const query of ['override=Ada%20Lovelace', 'note=Ada%20Lovelace', 'override=cant_tell&override=cant_tell']) {
      const refused = await get(`/api/cases/${id}/verdict?${query}`);
      expect(refused.status).toBe(400);
      expect(refused.text).not.toContain('Lovelace');
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect((await get(`/api/cases/${id}/verdict`, { method })).status).toBe(405);
    }
  });

  it("says can't tell for a case with no recorded trace", async () => {
    const sample = (await createBuiltinCases())[0]!;
    await boot({ initialCases: [sample] });
    const got = await get(`/api/cases/${sample.id}/verdict`);
    expect(got.body.review.computed).toMatchObject({ category: 'cant_tell', certainty: "Can't tell" });
  });

  it('answers the same through the investigator', async () => {
    await openCaptured();
    const answer = await server!.investigator.verdictFor({ traceId: TRACE });
    expect(answer).toMatchObject({ status: 'ok' });
    expect(JSON.stringify(answer)).not.toMatch(PERSONAL);
    expect((await server!.investigator.verdictFor({ traceId: 'f'.repeat(32) })).status).toBe('not_found');
  });
});

describe('journeys affected by the reviewed commit', () => {
  const journeys = [
    {
      id: 'buy',
      label: 'Buy',
      maxGapMs: 1,
      steps: [] as { id: string; label: string; entryKind: 'server_action'; entry: string }[],
    },
  ];

  it('matches by touched file and is otherwise careful', async () => {
    const sample = (await createBuiltinCases())[0]!;
    const entry = sample.codeMap.entryPoints[0]!;
    journeys[0]!.steps = [{ id: 'pay', label: 'Pay', entryKind: 'server_action', entry: entry.label }];
    const ledger = (touchedFiles: string[]) => ({
      ...sample,
      historyLedger: {
        ...sample.historyLedger,
        entries: [{ ...sample.historyLedger.entries[0]!, tier: 'changed_path' as const, touchedFiles }],
      },
    });
    expect(journeyImpact(ledger([entry.file]), journeys)).toMatchObject({
      status: 'matched',
      journeys: [{ journeyId: 'buy', steps: [{ stepId: 'pay' }] }],
    });
    expect(journeyImpact(ledger(['docs/readme.md']), journeys).status).toBe('none_matched');
    expect(journeyImpact(ledger([]), journeys).status).toBe('cant_tell');
    const withheld = { ...sample, historyLedger: { ...sample.historyLedger, entries: [] } };
    expect(journeyImpact(withheld, journeys).status).toBe('cant_tell');
    expect(journeyImpact(sample, []).status).toBe('cant_tell');
  });

  it('is served read-only', async () => {
    const sample = (await createBuiltinCases())[0]!;
    await boot({ initialCases: [sample] });
    const got = await get(`/api/cases/${sample.id}/journey-impact`);
    expect(['matched', 'none_matched', 'cant_tell']).toContain(got.body.impact.status);
    expect(got.text).not.toMatch(PERSONAL);
  });
});

describe('verdict view', () => {
  it('renders, escapes and keeps the computed verdict beside an override', async () => {
    const { renderVerdict, renderImpact } = await load('lib/verdict-view.js');
    expect(renderVerdict(undefined)).toContain('load-verdict');
    expect(renderVerdict({ error: '<b>x</b>' })).toContain("Can't tell");
    expect(renderVerdict({ error: '<b>x</b>' })).not.toContain('<b>');
    const html = renderVerdict(
      {
        data: {
          review: {
            computed: { category: 'dependency_error', certainty: 'Inferred', reason: '<i>r</i>', contenders: [], citations: [], warnings: ['<b>w</b>'] },
            override: { category: 'cant_tell', setBy: 'human' },
          },
          export: { text: '<script>' },
        },
      },
      'cant_tell',
    );
    expect(html).toContain('dependency_error');
    expect(html).toContain('Human override');
    expect(html).not.toMatch(/<b>|<i>|<script>/);
    expect(renderImpact({ data: { status: 'cant_tell', reason: 'no history' } })).toContain("Can't tell");
    expect(renderImpact({ data: { status: 'none_matched', journeys: [], commitSha: SHA } })).toContain('not ruled out');
  });

  it('keeps the share link to ids', async () => {
    const { writeHashState } = await load('lib/dom.js');
    let hash = '';
    const window = { location: { hash: '' }, history: { replaceState: (_a: unknown, _b: unknown, next: string) => (hash = next) } };
    Object.assign(globalThis, { window });
    try {
      writeHashState({ lens: 'step', caseId: `imported-${TRACE.slice(0, 12)}`, stepId: 'step-1' });
      writeHashState({ lens: 'step', caseId: 'ada.reader@example.com', stepId: 'step-1' });
    } finally {
      Reflect.deleteProperty(globalThis, 'window');
    }
    expect(hash).not.toMatch(PERSONAL);
    expect(hash).not.toContain('override');
  });
});

describe('incident to PR review', () => {
  it('offers a PR review of a traced group', async () => {
    const { renderIncident } = await load('lib/incident-view.js');
    const html = renderIncident({
      data: {
        status: 'found',
        incident: {
          incidentId: 'PFAKE0001',
          status: 'triggered',
          urgency: 'high',
          title: { display: '[masked]' },
          alerts: [],
          timeline: [],
          changes: [],
          sections: { alerts: 'complete', timeline: 'complete', changes: 'complete' },
        },
        service: { status: 'unmapped', reason: 'r' },
        release: { status: 'unsupported', reason: 'r' },
      },
      blast: { data: { status: 'ok', warnings: [], unexplainedTraceIds: [], groups: [{ path: ['pay'], traceIds: [TRACE] }] } },
    });
    expect(html).toContain(`data-action="row-pr" data-trace-id="${TRACE}"`);
  });
});
