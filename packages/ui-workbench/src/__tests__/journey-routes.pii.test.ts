import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeMap, JourneyReport, RequestHistoryResult } from '@rewind/core-model';
import { combineHistory, createApmHistoryAdapter } from '../../../../adapters/history/request-history/src/index.js';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { createWorkbenchServer, type WorkbenchCase, type WorkbenchServer } from '../index.js';
import { isHistoryComplete } from '../journeys.js';

const EMAIL = 'ada.reader@example.com';
const SHA = '5'.repeat(40);
const CHECKOUT = 'CHK-ada.reader-secret';
const PERSONAL = /ada\.reader|CUS-0001|CHK-/;

let server: WorkbenchServer | undefined;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await server?.stop();
  server = undefined;
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function trace(n: number, method: string, route: string, sha: string, status = '200') {
  const traceID = `a${String(n)}`.repeat(16);
  return {
    traceID,
    processes: { p1: { serviceName: 'bookshop-web', tags: [] } },
    spans: [
      {
        traceID,
        spanID: 'c3'.repeat(8),
        processID: 'p1',
        operationName: `${method} /people/${EMAIL}`,
        startTime: (Date.now() - 600_000 + n * 1000) * 1000,
        duration: 1000,
        tags: [
          { key: 'http.method', value: method },
          { key: 'http.route', value: route },
          { key: 'http.status_code', value: status },
          { key: 'bookshop.customer_id', value: 'CUS-0001' },
          { key: 'bookshop.checkout_id', value: CHECKOUT },
          { key: 'commit.sha', value: sha },
        ],
      },
    ],
  };
}

async function boot(traces: ReturnType<typeof trace>[]): Promise<WorkbenchServer> {
  const mock = http.createServer((req, res) => {
    const one = traces.filter((t) => req.url?.includes(t.traceID));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: one.length > 0 ? one : traces }));
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  cleanups.push(() => mock.close());
  const port = (mock.address() as { port: number }).port;
  server = createWorkbenchServer({
    host: '127.0.0.1',
    port: 0,
    domainPack,
    jaegerUrl: `http://127.0.0.1:${String(port)}`,
  });
  await server.start();
  return server;
}

async function get(route: string, identifier?: string) {
  const res = await fetch(`${server!.url()}${route}`, {
    headers: identifier === undefined ? {} : { 'x-rewind-identifier': encodeURIComponent(identifier) },
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

/** A loaded map of the bookshop's routes, cloned from a built-in case. */
async function registerShop(): Promise<void> {
  const [first] = (await get('/api/workbench')).body.cases;
  const original: WorkbenchCase = (await get(`/api/cases/${first.id}`)).body.case;
  const routes = ['GET /api/books', 'POST /api/cart', 'POST /api/checkout'];
  const codeMap: CodeMap = {
    ...original.codeMap,
    manifest: { ...original.codeMap.manifest, commitSha: SHA, appId: 'bookshop' },
    entryPoints: routes.map((label) => ({
      ...original.codeMap.entryPoints[0]!,
      id: `ep:${label}`,
      kind: 'http_route' as const,
      label,
      symbol: label,
      commitSha: SHA,
    })),
  };
  server!.registerCase({ ...original, id: 'shop', appId: 'bookshop', commitSha: SHA, codeMap });
}

async function journeys(): Promise<{ report: JourneyReport; text: string }> {
  const lookup = await get('/api/lookup', EMAIL);
  const hex = lookup.body.resolution.subjects[0].ref.split(':')[1];
  const res = await get(`/api/subjects/${hex}/journeys`);
  return { report: res.body.journeys, text: res.text };
}

describe('journeys of a subject', () => {
  it('marks observed steps, mutations and failures without personal data', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    await boot([
      trace(1, 'GET', '/api/books', SHA),
      trace(2, 'POST', '/api/checkout', SHA, '500'),
    ]);
    await registerShop();
    const { report, text } = await journeys();
    const [run] = report.journeys[0]!.runs;
    expect(run).toMatchObject({ groupedBy: 'correlation_key', unexamined: 0 });
    expect(run!.steps.map((s) => [s.state, s.certainty, s.replay])).toEqual([
      ['reached', 'Evidenced', 'read_only'],
      // One attribute searched in one service is not the whole history.
      ['not_observed', "Can't tell", undefined],
      ['failed', 'Evidenced', 'not_replayable'],
    ]);
    expect(report.journeys[0]!.stale.map((s) => s.status)).toEqual(['current', 'current', 'current']);
    expect(text).not.toMatch(PERSONAL);
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();

    // Examining requests does not fill the case list: two samples and the shop.
    expect((await get('/api/workbench')).body.cases).toHaveLength(3);

    // Replay stays enforced on the server, step by step.
    expect((await get(`/api/traces/${run!.steps[0]!.traceId!}/replay`)).status).toBe(200);
    expect((await get(`/api/traces/${run!.steps[2]!.traceId!}/replay`)).status).toBe(403);
  });

  it('claims nothing for requests of code that is not loaded', async () => {
    await boot([trace(1, 'GET', '/api/books', 'f'.repeat(40))]);
    await registerShop();
    const { report, text } = await journeys();
    expect(report.journeys[0]!.runs).toEqual([]);
    expect(report.warnings.join(' ')).toContain("Can't tell what 1 request(s) served");
    expect(text).not.toMatch(PERSONAL);
  });

  it("cannot call a step stale or current without loaded code or history", async () => {
    await boot([]);
    const { report } = await journeys();
    expect(report.status).toBe('not_found');
    expect(report.journeys[0]!.stale.map((s) => s.status)).toEqual([
      'cant_tell',
      'cant_tell',
      'cant_tell',
    ]);
  });
});

describe('when history counts as whole', () => {
  const ask = async (traces: number) =>
    createApmHistoryAdapter({
      backends: [
        {
          search: async () => ({
            status: 'ok',
            traces: Array.from({ length: traces }, (_, i) => ({ traceId: `t${String(i)}` })),
          }),
        },
      ],
      knownEntryNames: () => new Set(),
      mayPutInUrl: () => true,
    }).listRequests({ attribute: 'a', value: 'v' });

  it('needs the source to say so: a subject attribute search never does', async () => {
    const answer = await ask(1);
    expect(answer.complete).toBe(false);
    expect((await ask(0)).complete).toBe(false);
    expect(isHistoryComplete(answer)).toBe(false);
    // Warning text says nothing either way.
    expect(isHistoryComplete({ ...answer, warnings: [] })).toBe(false);
    const { complete: _complete, ...silent } = answer;
    expect(isHistoryComplete(silent)).toBe(false);
  });

  it('trusts the flag from a source that answered, unless another one failed', async () => {
    const whole: RequestHistoryResult = { ...(await ask(1)), complete: true, warnings: ['any'] };
    expect(isHistoryComplete(whole)).toBe(true);
    const skippedSource = await ask(1);
    const failed: RequestHistoryResult = { status: 'error', rows: [], warnings: [] };
    expect(combineHistory([whole, skippedSource]).complete).toBe(true);
    expect(combineHistory([whole, failed]).complete).toBe(false);
    expect(combineHistory([skippedSource]).complete).toBe(false);
  });
});
