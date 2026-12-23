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
    // These spans never record the sample entry point, so nothing is compared.
    expect(compared.body.comparison).toMatchObject({ status: 'cant_tell' });
    expect(compared.body.comparison.reason).toContain('entry point');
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

/** A stand-in Loki. `answer` is the status and body of every query. */
async function lokiBackend(status: number, answer: unknown) {
  const urls: string[] = [];
  const mock = http.createServer((req, res) => {
    urls.push(decodeURIComponent(req.url ?? ''));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  cleanups.push(() => mock.close());
  const address = mock.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, urls };
}

function lokiLines(...lines: object[]) {
  return {
    status: 'success',
    data: {
      resultType: 'streams',
      result: [
        {
          stream: { service_name: 'bookshop-web' },
          values: lines.map((line, i) => [
            String(1_700_000_000_000_000_000n + BigInt(i)),
            JSON.stringify({ trace_id: READ_ID, message: 'step', ...line }),
          ]),
        },
      ],
    },
  };
}

describe('playback is judged over logs as well as spans', () => {
  async function replayWith(status: number, answer: unknown) {
    const jaeger = await backend();
    const loki = await lokiBackend(status, answer);
    await boot({ jaegerUrl: jaeger.url, lokiUrl: loki.url });
    await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    const replay = await get(`/api/traces/${READ_ID}/replay`);
    return { replay, urls: loki.urls };
  }

  it('plays back a GET whose logs were all read and show no write', async () => {
    const { replay, urls } = await replayWith(200, lokiLines({}));
    expect(replay.status).toBe(200);
    expect(urls[0]).toContain('limit=1000');
    expect(urls[0]).toContain('start=1699999700000000000');
  });

  it.each([{ 'db.operation': 'DELETE' }, { 'email.sent': 'true' }])(
    'refuses a GET with a log recording %o',
    async (attributes) => {
      const { replay } = await replayWith(200, lokiLines({ attributes }));
      expect(replay.status).toBe(403);
      expect(replay.body.error).toMatch(/Not replayable/);
    },
  );

  it.each([
    ['the log backend fails', 500, {}],
    ['the answer has no result list', 200, { status: 'success' }],
    ['the line limit is reached', 200, lokiLines(...Array.from({ length: 1000 }, () => ({})))],
  ])("can't tell when %s", async (_name, status, answer) => {
    const { replay } = await replayWith(status, answer);
    expect(replay.status).toBe(403);
    expect(replay.body.error).toMatch(/Can't tell/);
  });
});

describe('playback and logs ingested over OTLP', () => {
  async function replayAgainst(result: (query: string) => unknown[]) {
    const jaeger = await backend();
    const mock = http.createServer((req, res) => {
      const query = new URL(req.url ?? '', 'http://x').searchParams.get('query') ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'success', data: { result: result(query) } }));
    });
    await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
    cleanups.push(() => mock.close());
    const address = mock.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    await boot({ jaegerUrl: jaeger.url, lokiUrl: `http://127.0.0.1:${port}` });
    await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    return get(`/api/traces/${READ_ID}/replay`);
  }

  it.each([{ db_operation: 'DELETE' }, { email_sent: 'true' }])(
    'refuses a write recorded only in structured metadata %o',
    async (metadata) => {
      const res = await replayAgainst((query) =>
        query.includes('| trace_id')
          ? [
              {
                stream: { service_name: 'bookshop-web', trace_id: READ_ID, ...metadata },
                values: [['1700000000000000000', 'done']],
              },
            ]
          : [],
      );
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/Not replayable/);
    },
  );

  it("can't tell when the log backend returns no line for the trace", async () => {
    const res = await replayAgainst(() => []);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Can't tell/);
  });
});

describe('a mapped trace describes only itself', () => {
  async function open(method: string, route?: string) {
    const trace = jaegerTrace(READ_ID, method);
    if (route !== undefined) trace.spans[0]!.tags.push({ key: 'http.route', value: route });
    const mock = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [trace] }));
    });
    await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
    cleanups.push(() => mock.close());
    const address = mock.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    await boot({ jaegerUrl: `http://127.0.0.1:${port}` });
    return (await get('/api/lookup', READ_ID)).body.case;
  }

  it('inherits no operation, subtitle or branch from the case it borrows code from', async () => {
    const found = await open('GET');
    const { body } = await get('/api/workbench');
    const sample = (
      await get(`/api/cases/${body.cases.find((c: { source: string }) => c.source !== 'live_otel').id}`)
    ).body.case;
    expect(found.unmapped).toBeUndefined();
    expect(found.commitSha).toBe(sample.commitSha);
    for (const key of ['subtitle', 'operationText', 'branchLabel', 'title', 'statusLabel']) {
      expect(found[key]).not.toBe(sample[key]);
    }
    expect(found.operationFields).toEqual([]);
    expect(found.operationKind).toBe('Unknown');
    expect(found.operationText).toBe("Can't tell which entry point this trace ran");
    expect(found.branchLabel).toBe('unknown');
    expect(found.sandboxFlags).toBeUndefined();
  });
});

describe('a trace whose entry no loaded code proves', () => {
  /** Records a send that the sample case's code makes, under a given action. */
  function sending(traceID: string, action: string) {
    const trace = jaegerTrace(traceID, 'POST');
    trace.spans[0]!.tags.push(
      { key: 'action.name', value: action },
      { key: 'egress.provider', value: 'emails.send' },
      { key: 'email.sent', value: 'true' },
    );
    return trace;
  }

  async function view(action: string) {
    const traces = [sending(READ_ID, action), sending(WRITE_ID, action)];
    const mock = http.createServer((req, res) => {
      const one = traces.filter((t) => req.url?.includes(t.traceID));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: one.length > 0 ? one : traces }));
    });
    await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
    cleanups.push(() => mock.close());
    const { port } = mock.address() as { port: number };
    await boot({ jaegerUrl: `http://127.0.0.1:${port}` });
    await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    const found = (await get(`/api/traces/${READ_ID}/case`)).body.case;
    await get(`/api/traces/${WRITE_ID}/case`);
    const { comparison } = (await get(`/api/compare?left=${READ_ID}&right=${WRITE_ID}`)).body;
    const verified = [...found.prReview.safetyProperties, ...found.visualStage.safetyProperties].filter(
      (p: { status: string }) => p.status === 'verified',
    );
    return { found, comparison, verified };
  }

  it('keeps evidence, history and comparison when the entry matches', async () => {
    const { found, comparison, verified } = await view('sendMessage');
    expect(found.stepModel.certaintySummary.evidenced).toBeGreaterThan(0);
    expect(found.historyLedger.entries.length).toBeGreaterThan(0);
    expect(verified.length).toBeGreaterThan(0);
    expect(comparison.status).toBe('compared');
  });

  it('claims none of them when it does not', async () => {
    const { found, comparison, verified } = await view('refundOrder');
    expect(found.stepModel.certaintySummary).toMatchObject({ evidenced: 0, inferred: 0 });
    expect(found.prReview.rows.every((r: { certainty: string }) => r.certainty === "Can't tell")).toBe(true);
    expect(verified).toEqual([]);
    expect(found.historyLedger.entries).toEqual([]);
    expect(comparison).toMatchObject({ status: 'cant_tell' });
    expect(comparison.reason).toContain('entry point');
  });
});

describe('comparing requests', () => {
  it('refuses two requests of different subjects', async () => {
    const byCustomer: DomainPack = withAdapter({
      resolveSubject: async (id) => ({
        status: 'found',
        nativeIds: [id.value.startsWith('ada') ? 'CUS-0001' : 'CUS-0002'],
      }),
    });
    const other = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? '');
      const id = url.includes('CUS-0002') || url.includes(WRITE_ID) ? WRITE_ID : READ_ID;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [jaegerTrace(id, 'GET')] }));
    });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    cleanups.push(() => other.close());
    const address = other.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    await boot({ jaegerUrl: `http://127.0.0.1:${port}`, domainPack: byCustomer });
    await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    await get(`/api/subjects/${await hexRef('bob.reader@example.com')}/history`);
    const res = await get(`/api/compare?left=${READ_ID}&right=${WRITE_ID}`);
    expect(res.status).toBe(409);
    expect(res.body.comparison).toBeUndefined();
    expect((await get(`/api/compare?left=${READ_ID}&right=${READ_ID}`)).status).toBe(200);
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

  it('asks Loki about an imported trace and keeps the captured events', async () => {
    const file = capture();
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.resourceSpans[0].scopeSpans[0].spans[0].events = [
      { name: 'captured', timeUnixNano: '1500', attributes: [{ key: 'flag.key', value: { stringValue: 'x' } }] },
    ];
    fs.writeFileSync(file, JSON.stringify(data));
    const loki = await lokiBackend(200, lokiLines({ attributes: { 'db.operation': 'DELETE' } }));
    await boot({ otlpFiles: [file], lokiUrl: loki.url });
    await get(`/api/subjects/${await hexRef(EMAIL)}/history`);
    const opened = await get(`/api/traces/${READ_ID}/case`);
    expect(loki.urls.length).toBeGreaterThan(0);
    const logIds = opened.body.case.correlatedLogs.map((l: { logId: string }) => l.logId);
    expect(logIds.some((id: string) => id.startsWith('event-'))).toBe(true);
    expect(logIds.some((id: string) => id.startsWith('loki-'))).toBe(true);
    const replay = await get(`/api/traces/${READ_ID}/replay`);
    expect(replay.status).toBe(403);
    expect(replay.body.error).toMatch(/Not replayable/);
  });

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

describe('a history row and the replay route agree', () => {
  function captureFile(customerId: string, sha = KNOWN_SHA): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-otlp-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
    const file = path.join(dir, 'capture.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: [attr('commit.sha', sha)] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: READ_ID,
                    spanId: 'd4'.repeat(8),
                    name: 'request',
                    startTimeUnixNano: '1000',
                    endTimeUnixNano: '2000',
                    attributes: [attr('http.method', 'GET'), attr('bookshop.customer_id', customerId)],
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

  const rows = async () =>
    (await get(`/api/subjects/${await hexRef(EMAIL)}/history`)).body.history.rows;

  it('judges an imported row over the Loki logs, as playback does', async () => {
    const loki = await lokiBackend(200, lokiLines({ attributes: { 'db.operation': 'DELETE' } }));
    await boot({ otlpFiles: [captureFile('CUS-0001')], lokiUrl: loki.url });
    expect(await rows()).toMatchObject([{ replay: 'not_replayable' }]);
  });

  it("can't tell for an imported row of code that is not loaded", async () => {
    await boot({ otlpFiles: [captureFile('CUS-0001', 'f'.repeat(40))] });
    expect(await rows()).toMatchObject([{ replay: 'cant_tell' }]);
  });

  it('never turns a recorded write back into a read', async () => {
    let lines = lokiLines({ attributes: { 'db.operation': 'DELETE' } });
    const jaeger = await backend();
    const loki = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(lines));
    });
    await new Promise<void>((r) => loki.listen(0, '127.0.0.1', r));
    cleanups.push(() => loki.close());
    const { port } = loki.address() as { port: number };
    await boot({ jaegerUrl: jaeger.url, lokiUrl: `http://127.0.0.1:${port}` });
    const ref = await hexRef(EMAIL);
    await get(`/api/subjects/${ref}/history`);
    expect((await get(`/api/traces/${READ_ID}/replay`)).body.error).toMatch(/Not replayable/);
    lines = lokiLines({});
    await get(`/api/subjects/${ref}/journeys`);
    const again = await get(`/api/traces/${READ_ID}/replay`);
    expect(again.status).toBe(403);
    expect(again.body.error).toMatch(/Not replayable/);
  });

  it.each(['0', '-1'])('can name and follow the subject whose id is %s', async (nativeId) => {
    await boot({
      otlpFiles: [captureFile(nativeId)],
      domainPack: withAdapter({
        resolveSubject: async () => ({ status: 'found', nativeIds: [nativeId] }),
      }),
    });
    const lookup = await get('/api/lookup', EMAIL);
    expect(lookup.body.resolution.status).toBe('found');
    expect(await rows()).toMatchObject([{ traceId: READ_ID }]);
  });
});

describe('a trace no loaded code can explain', () => {
  it('does not display a commit made only of digits', async () => {
    const digits = '4111111111111111';
    const mock = await backend(200, digits);
    await boot({ jaegerUrl: mock.url });
    const res = await get('/api/lookup', READ_ID);
    expect(res.body.case.commitSha).toBe('unknown');
    expect(res.text).not.toContain(digits);
  });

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
