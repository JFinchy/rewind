import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DomainPack } from '@rewind/core-model';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { createWorkbenchServer, type WorkbenchServer } from '../index.js';

const EMAIL = 'ada.reader@example.com';
const READ_ID = 'a1'.repeat(16);
const WRITE_ID = 'b2'.repeat(16);
const PERSONAL = /ada\.reader|CUS-0001/;
/** The commit of the first built-in sample case. */
const KNOWN_SHA = '0dec0de0dec0de0dec0de0dec0de0dec0de0de00';

let server: WorkbenchServer | undefined;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await server?.stop();
  server = undefined;
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

async function boot(extra: object = {}): Promise<WorkbenchServer> {
  server = createWorkbenchServer({ host: '127.0.0.1', port: 0, domainPack, ...extra });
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

async function hexRef(identifier: string): Promise<string> {
  const { body } = await get('/api/lookup', identifier);
  return body.resolution.subjects[0].ref.split(':')[1];
}

function jaegerTrace(traceID: string, method: string, sha: string | null = KNOWN_SHA) {
  return {
    traceID,
    processes: { p1: { serviceName: 'bookshop-web', tags: [] } },
    spans: [
      {
        traceID,
        spanID: 'c3'.repeat(8),
        processID: 'p1',
        operationName: `GET /people/${EMAIL}`,
        startTime: 1_700_000_000_000_000,
        duration: 1000,
        tags: [
          { key: 'http.method', value: method },
          { key: 'bookshop.customer_id', value: 'CUS-0001' },
          ...(sha === null ? [] : [{ key: 'commit.sha', value: sha }]),
        ],
      },
    ],
  };
}

/** A stand-in backend. `status` other than 200 fails every request. */
async function backend(status = 200, sha: string | null = KNOWN_SHA) {
  const urls: string[] = [];
  const traces = [jaegerTrace(READ_ID, 'GET', sha), jaegerTrace(WRITE_ID, 'POST', sha)];
  const mock = http.createServer((req, res) => {
    urls.push(decodeURIComponent(req.url ?? ''));
    const one = traces.filter((t) => req.url?.includes(t.traceID));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: one.length > 0 ? one : traces }));
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  cleanups.push(() => mock.close());
  const address = mock.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, urls };
}

function withAdapter(change: Partial<DomainPack['subjectAdapter']>): DomainPack {
  return {
    manifest: domainPack.manifest,
    subjectAdapter: { ...domainPack.subjectAdapter, ...change },
  };
}

describe('subject card', () => {
  it('shows allowed, masked and absent facts with freshness', async () => {
    await boot();
    const res = await get(`/api/subjects/${await hexRef(EMAIL)}/card`);
    expect(res.body.card.status).toBe('found');
    expect(res.body.card.sourceAsOf).toBe('2026-01-15T09:00:00Z');
    expect(res.body.card.fetchedAt).toMatch(/^\d{4}-/);
    expect(
      res.body.card.facts.map((f: { field: { state: string } }) => f.field.state),
    ).toEqual(['allowed', 'allowed', 'masked', 'absent']);
    expect(res.text).not.toMatch(PERSONAL);
  });

  it('masks an allowed fact that carries a sensitive value, and hides errors', async () => {
    await boot({
      domainPack: withAdapter({
        fetchCard: async () => ({ status: 'found', facts: { membership_tier: EMAIL } }),
      }),
    });
    const leaked = await get(`/api/subjects/${await hexRef(EMAIL)}/card`);
    expect(leaked.body.card.facts[0].field.state).toBe('masked');
    expect(leaked.body.card.sourceAsOf).toBeUndefined();
    expect(leaked.text).not.toMatch(PERSONAL);
    await server!.stop();
    await boot({
      domainPack: withAdapter({ fetchCard: (id) => Promise.reject(new Error(id)) }),
    });
    const failed = await get(`/api/subjects/${await hexRef(EMAIL)}/card`);
    expect(failed.body.card.status).toBe('error');
    expect(failed.text).not.toMatch(PERSONAL);
  });

  it('refuses a ref this session never handed out', async () => {
    await boot();
    expect((await get(`/api/subjects/${'0'.repeat(64)}/card`)).status).toBe(404);
  });
});

describe('request history from a backend', () => {
  it('lists masked rows, then opens, replays and compares them', async () => {
    const mock = await backend();
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    await boot({ jaegerUrl: mock.url });
    const res = await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    expect(res.body.history.status).toBe('found');
    expect(res.body.history.rows).toHaveLength(2);
    expect(res.body.history.rows[0].entry.display).toBe('[masked]');
    expect(res.text).not.toMatch(PERSONAL);
    // Only the declared non-sensitive id is searched for.
    expect(mock.urls[0]).toContain('CUS-0001');
    expect(mock.urls[0]).not.toContain('@');
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();

    const opened = await get(`/api/traces/${READ_ID}/case`);
    expect(opened.body.case.unmapped).toBeUndefined();
    // The span name carried an email; the loaded case must not.
    expect(opened.text).not.toContain('ada.reader');
    expect(opened.body.case.hops[0].title).toBe('GET [masked]');
    expect((await get(`/api/traces/${READ_ID}/replay`)).status).toBe(200);
    const refused = await get(`/api/traces/${WRITE_ID}/replay`);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/Not replayable/);
    const compared = await get(`/api/compare?left=${READ_ID}&right=${WRITE_ID}`);
    expect(compared.body.comparison.status).toBe('compared');
  });

  it('never opens a trace id that no history listed', async () => {
    const mock = await backend();
    await boot({ jaegerUrl: mock.url });
    expect((await get(`/api/traces/${READ_ID}/case`)).status).toBe(404);
    expect((await get(`/api/compare?left=${READ_ID}&right=${WRITE_ID}`)).status).toBe(404);
    expect(mock.urls).toEqual([]);
  });

  it("reports a failing backend as can't tell", async () => {
    const mock = await backend(500);
    await boot({ jaegerUrl: mock.url });
    const res = await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    expect(res.body.history.status).toBe('error');
  });

  it('sends nothing when the pack hands back a sensitive or numeric id', async () => {
    for (const nativeId of [EMAIL, '4111111111111111']) {
      const mock = await backend();
      await boot({
        jaegerUrl: mock.url,
        domainPack: withAdapter({
          resolveSubject: async () => ({ status: 'found', nativeIds: [nativeId] }),
        }),
      });
      const res = await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
      expect(res.body.history.status).toBe('unsupported');
      expect(mock.urls).toEqual([]);
      await server!.stop();
    }
  });
});

describe('request history from an imported capture', () => {
  function capture(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-otlp-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
    const file = path.join(dir, 'capture.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [attr('service.name', 'bookshop-web'), attr('commit.sha', KNOWN_SHA)],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: READ_ID,
                    spanId: 'd4'.repeat(8),
                    name: `GET /people/${EMAIL}`,
                    startTimeUnixNano: '1000',
                    endTimeUnixNano: '2000',
                    attributes: [attr('http.method', 'GET'), attr('bookshop.customer_id', 'CUS-0001')],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    return file;
  }

  it('matches without any backend, and opens the trace by row or by id', async () => {
    await boot({ otlpFiles: [capture()] });
    const res = await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    expect(res.body.history.rows).toMatchObject([
      { traceId: READ_ID, source: 'imported', replay: 'read_only' },
    ]);
    expect(res.text).not.toMatch(PERSONAL);
    const replayed = await get(`/api/traces/${READ_ID}/replay`);
    expect(replayed.body.case.source).toBe('imported_capture');
    const byId = await get('/api/lookup', READ_ID);
    expect(byId.body.case.traceId).toBe(READ_ID);
  });

  it('says unsupported when there is no source at all', async () => {
    await boot();
    const res = await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    expect(res.body.history.status).toBe('unsupported');
  });
});

describe('a trace no loaded code can explain', () => {
  for (const [label, sha] of [
    ['records no commit', null],
    ['records a commit no case has', 'f'.repeat(40)],
  ] as const) {
    it(`borrows no code map when it ${label}`, async () => {
      const mock = await backend(200, sha);
      await boot({ jaegerUrl: mock.url });
      for (const res of [
        await get('/api/lookup', READ_ID),
        await get(`/api/trace/lookup?id=${WRITE_ID}`),
      ]) {
        const found = res.body.case;
        expect(found.unmapped).toBe(true);
        expect(found.stepModel.steps).toEqual([]);
        expect(found.stepModel.certaintySummary.evidenced).toBe(0);
        expect(found.codeMap.entryPoints).toEqual([]);
        expect(found.codeMap.nodes).toEqual([]);
        expect(found.historyLedger.entries).toEqual([]);
        expect(found.prReview.rows).toEqual([]);
        expect(found.prReview.safetyProperties).toEqual([]);
        expect(found.visualStage.safetyProperties).toEqual([]);
        expect(found.visualStage.steps).toEqual([]);
        expect(found.hops).toHaveLength(1);
        expect(found.subtitle).toBe("Can't tell which code produced this trace");
        expect(res.text).not.toContain('sendMessage');
        expect(res.text).not.toMatch(PERSONAL);
      }
      await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
      const replay = await get(`/api/traces/${READ_ID}/replay`);
      expect(replay.status).toBe(403);
      expect(replay.body.error).toContain("Can't tell which code");
      const compared = await get(`/api/compare?left=${READ_ID}&right=${WRITE_ID}`);
      expect(compared.body.comparison.status).toBe('cant_tell');
    });
  }
});

describe('a query that names several cases', () => {
  it("is reported as can't tell instead of loading the first", async () => {
    await boot();
    const [first] = (await get('/api/workbench')).body.cases;
    const original = (await get(`/api/cases/${first.id}`)).body.case;
    server!.registerCase({ ...original, id: 'copy', traceId: 'e5'.repeat(16) });
    const name = original.codeMap.entryPoints[0].symbol;
    const res = await get('/api/lookup', name);
    expect(res.body.case).toBeUndefined();
    expect(res.body.caseMatch).toMatchObject({ status: 'ambiguous' });
    expect((await get(`/api/trace/lookup?id=${encodeURIComponent(name)}`)).status).toBe(409);
  });
});
