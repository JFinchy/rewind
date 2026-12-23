import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitHubDeploysAdapter } from '../../../../adapters/deploys/github/src/index.js';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { createPagerDutyIncidentAdapter } from '../../../../adapters/incident/pagerduty/src/index.js';
import { createWorkbenchServer, type WorkbenchServer } from '../index.js';

const TOKEN = 'synthetic-token-not-real';
const ID = 'PFAKE0001';
const URL_OK = `https://example.pagerduty.com/incidents/${ID}`;
/** The commit of the first built-in sample case. */
const SHA = '0dec0de0dec0de0dec0de0dec0de0dec0de0de00';
const FAILED = 'a1'.repeat(16);
const HEALTHY = 'b2'.repeat(16);
const UNMAPPED = 'c3'.repeat(16);
const PERSONAL = /ada\.reader|Ada Lovelace|CUS-0001|synthetic-token/;

let server: WorkbenchServer | undefined;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await server?.stop();
  server = undefined;
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

async function serve(handler: (url: URL) => { status?: number; body?: unknown }) {
  const seen: string[] = [];
  const mock = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const answer = handler(new URL(req.url!, 'http://x'));
    res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer.body ?? {}));
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  cleanups.push(() => mock.close());
  return { seen, url: `http://127.0.0.1:${String((mock.address() as { port: number }).port)}` };
}

const free = 'Ada Lovelace (ada.reader@example.com, CUS-0001) cannot check out';

function incidents(serviceId: string, open = false) {
  return serve((url) => {
    if (url.pathname.endsWith('/alerts')) {
      return { body: { alerts: [{ id: 'QALERT1', status: 'triggered', severity: free, summary: free, body: { who: free } }] } };
    }
    if (url.pathname.endsWith('/log_entries')) {
      return { body: { log_entries: [{ type: 'annotate_log_entry', created_at: free, summary: free }] } };
    }
    if (url.pathname.endsWith('/related_change_events')) {
      return { body: { change_events: [{ timestamp: '2026-01-01T10:00:00Z', summary: free }] } };
    }
    return {
      body: {
        incident: {
          id: ID,
          title: free,
          status: 'resolved',
          urgency: free,
          created_at: '2026-01-01T11:00:00Z',
          ...(open ? {} : { resolved_at: '2026-01-01T12:00:00Z' }),
          service: { id: serviceId, summary: free },
        },
      },
    };
  });
}

function releases(succeededAt = '2026-01-01T10:00:00Z') {
  return serve((url) =>
    url.pathname.endsWith('/statuses')
      ? { body: [{ state: 'success', created_at: succeededAt }] }
      : { body: [{ id: 7, sha: SHA, created_at: '2026-01-01T09:50:00Z', description: free }] },
  );
}

function trace(
  traceID: string,
  error: boolean,
  sha: string,
  at = '2026-01-01T11:10:00Z',
  environment?: string,
) {
  return {
    traceID,
    processes: { p1: { serviceName: 'bookshop-web', tags: [] } },
    spans: [
      {
        traceID,
        spanID: 'd4'.repeat(8),
        processID: 'p1',
        operationName: `GET /people/ada.reader@example.com`,
        startTime: Date.parse(at) * 1000,
        duration: 1000,
        tags: [
          { key: 'http.method', value: 'GET' },
          { key: 'commit.sha', value: sha },
          ...(environment === undefined ? [] : [{ key: 'deployment.environment', value: environment }]),
          { key: 'error', value: error },
          ...(error ? [{ key: 'otel.status_code', value: 'ERROR' }] : []),
        ],
      },
    ],
  };
}

interface BootOptions {
  backendStatus?: number;
  traces?: ReturnType<typeof trace>[];
  /** The incident has not been resolved. */
  open?: boolean;
  tempoUrl?: string;
  ignoreWindow?: boolean;
  succeededAt?: string;
}

async function boot(serviceId = 'PBOOKWEB', extra: BootOptions = {}) {
  const incident = await incidents(serviceId, extra.open);
  const release = await releases(extra.succeededAt);
  const traces = extra.traces ?? [trace(FAILED, true, SHA), trace(HEALTHY, false, SHA), trace(UNMAPPED, true, 'e'.repeat(40))];
  const backend = await serve((url) => {
    const one = traces.filter((t) => url.pathname.includes(t.traceID));
    // Searches honour the time window, which is in microseconds.
    const [from, to] = ['start', 'end'].map((k) => Number(url.searchParams.get(k) ?? Number.NaN));
    const found = traces.filter(
      (t) => !(t.spans[0]!.startTime < from!) && !(t.spans[0]!.startTime > to!),
    );
    return { status: extra.backendStatus ?? 200, body: { data: one.length > 0 ? one : extra.ignoreWindow === true ? traces : found } };
  });
  server = createWorkbenchServer({
    host: '127.0.0.1',
    port: 0,
    domainPack,
    jaegerUrl: backend.url,
    ...(extra.tempoUrl !== undefined ? { tempoUrl: extra.tempoUrl } : {}),
    incidentAdapter: createPagerDutyIncidentAdapter({
      token: TOKEN,
      incidentHost: 'example.pagerduty.com',
      apiBaseUrl: incident.url,
    }),
    deploysAdapter: createGitHubDeploysAdapter({ apiBaseUrl: release.url }),
  });
  await server.start();
  return { incident, release, backend };
}

async function get(route: string, incidentUrl?: string) {
  const res = await fetch(`${server!.url()}${route}`, {
    headers: incidentUrl === undefined ? {} : { 'x-rewind-incident': encodeURIComponent(incidentUrl) },
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

describe('incident routes', () => {
  it('returns a masked incident with an Evidenced release window', async () => {
    const logged = vi.spyOn(console, 'log');
    const { incident, release } = await boot();
    const { text, body } = await get('/api/incident', URL_OK);
    expect(text).not.toMatch(PERSONAL);
    expect(body.incident).toMatchObject({
      status: 'found',
      incident: { incidentId: ID, urgency: 'unknown', title: { state: 'masked' } },
      service: { status: 'mapped', service: 'bookshop-web' },
      release: {
        status: 'ok',
        atStart: { certainty: 'Evidenced', commitSha: SHA },
        candidate: { status: 'candidate', commitSha: SHA },
      },
    });
    expect([...incident.seen, ...release.seen].every((r) => r.startsWith('GET '))).toBe(true);
    expect(logged).not.toHaveBeenCalled();
  });

  it('groups the failed traces and leaves unmapped ones unexplained', async () => {
    const { backend } = await boot();
    await get('/api/incident', URL_OK);
    const { text, body } = await get(`/api/incidents/${ID}/blast-radius`);
    expect(text).not.toMatch(PERSONAL);
    const radius = body.blastRadius;
    expect(radius.status).toBe('ok');
    const grouped = radius.groups.flatMap((g: { traceIds: string[] }) => g.traceIds);
    expect([...grouped, ...radius.unexplainedTraceIds].sort()).toEqual([FAILED, UNMAPPED]);
    expect(radius.unexplainedTraceIds).toContain(UNMAPPED);
    expect(radius.warnings.join(' ')).toContain('1 trace(s) with no error span');
    expect(backend.seen[0]).not.toMatch(PERSONAL);
  });

  it("says can't tell when the service is unmapped or a backend fails", async () => {
    await boot('POTHER');
    const unmapped = await get('/api/incident', URL_OK);
    expect(unmapped.body.incident.service.status).toBe('unmapped');
    expect(unmapped.body.incident.release.status).toBe('unsupported');
    expect((await get(`/api/incidents/${ID}/blast-radius`)).body.blastRadius.status).toBe('unsupported');
    await server!.stop();

    await boot('PBOOKWEB', { backendStatus: 500 });
    await get('/api/incident', URL_OK);
    expect((await get(`/api/incidents/${ID}/blast-radius`)).body.blastRadius.status).toBe('error');
  });

  it('refuses other hosts and URLs in the query without calling out', async () => {
    const { incident } = await boot();
    const other = await get('/api/incident', `https://evil.example/incidents/${ID}`);
    expect(other.body.incident.status).toBe('refused');
    expect((await get(`/api/incident?url=${encodeURIComponent(URL_OK)}`)).status).toBe(400);
    expect((await get('/api/incidents/PUNKNOWN1/blast-radius')).status).toBe(404);
    expect(incident.seen).toEqual([]);
  });

  it("doesn't claim different subjects for traces no subject listed", async () => {
    await boot();
    await get('/api/incident', URL_OK);
    await get(`/api/incidents/${ID}/blast-radius`);
    const { status, body } = await get(`/api/compare?left=${FAILED}&right=${HEALTHY}`);
    expect(status).toBe(409);
    expect(body.error).toMatch(/Can't tell whose/);
  });

  it('says unsupported when no incident source is configured', async () => {
    server = createWorkbenchServer({ host: '127.0.0.1', port: 0 });
    await server.start();
    expect((await get('/api/incident', URL_OK)).body.incident.status).toBe('unsupported');
  });

  it('does not call a release Evidenced when telemetry records another commit', async () => {
    await boot('PBOOKWEB', {
      traces: [trace(HEALTHY, false, 'e'.repeat(40), '2026-01-01T10:55:00Z')],
    });
    const { body } = await get('/api/incident', URL_OK);
    expect(body.incident.release).toMatchObject({
      atStart: { certainty: "Can't tell" },
      telemetry: 'conflicts',
    });
  });

  it('notes when traces before the start agree with the release record', async () => {
    await boot('PBOOKWEB', {
      traces: [trace(HEALTHY, false, SHA, '2026-01-01T10:55:00Z')],
    });
    const { body } = await get('/api/incident', URL_OK);
    expect(body.incident.release).toMatchObject({
      atStart: { certainty: 'Evidenced' },
      telemetry: 'agrees',
    });
  });

  it('marks a blast radius truncated when its window was capped', async () => {
    await boot('PBOOKWEB', { open: true });
    await get('/api/incident', URL_OK);
    const { body } = await get(`/api/incidents/${ID}/blast-radius`);
    expect(body.blastRadius.truncated).toBe(true);
  });

  it('marks a blast radius truncated when one backend fails', async () => {
    const down = await serve(() => ({ status: 500 }));
    await boot('PBOOKWEB', { tempoUrl: down.url });
    await get('/api/incident', URL_OK);
    const { body } = await get(`/api/incidents/${ID}/blast-radius`);
    expect(body.blastRadius).toMatchObject({ status: 'ok', truncated: true });
    expect(body.blastRadius.warnings.join(' ')).toContain('Tempo search may return only part');
  });

  it('never counts an unreadable section as zero', async () => {
    const view = await import(new URL('../../public/lib/incident-view.js', import.meta.url).href);
    await boot();
    const { body } = await get('/api/incident', URL_OK);
    const data = body.incident;
    data.incident.sections.changes = 'unavailable';
    data.incident.changes = [];
    const html: string = view.renderIncident({ data });
    expect(html).toContain('Change events (can&#39;t tell)');
    expect(html).not.toContain('Change events (0)');
  });

  const OLD = 'e'.repeat(40);
  const near = (id: string, sha: string, time: string, environment?: string) =>
    trace(id, false, sha, `2026-01-01T${time}:00Z`, environment);
  const comparison = async (options: BootOptions) => {
    await boot('PBOOKWEB', options);
    return (await get('/api/incident', URL_OK)).body.incident.release;
  };

  it('ignores traces from before the release succeeded', async () => {
    // The release succeeds at 10:00 and the incident starts at 11:00.
    const release = await comparison({
      ignoreWindow: true,
      succeededAt: '2026-01-01T10:50:00Z',
      traces: [near(HEALTHY, OLD, '10:47'), near(FAILED, SHA, '10:55')],
    });
    expect(release).toMatchObject({ atStart: { certainty: 'Evidenced' }, telemetry: 'agrees' });
  });

  it('says partial when the search could not be completed', async () => {
    const down = await serve(() => ({ status: 500 }));
    const release = await comparison({
      tempoUrl: down.url,
      traces: [near(HEALTHY, SHA, '10:55', 'production')],
    });
    expect(release.telemetry).toBe('agrees_partial');
    expect(release.telemetryNotes.join(' ')).toContain('did not answer');
  });

  it('compares only traces of the release environment when one is recorded', async () => {
    const other = await comparison({
      traces: [near(HEALTHY, OLD, '10:55', 'staging'), near(FAILED, SHA, '10:56', 'production')],
    });
    expect(other).toMatchObject({
      telemetry: 'agrees',
      telemetryNotes: ['1 trace(s) of another environment were left out.'],
    });
    await server!.stop();
    const unrecorded = await comparison({ traces: [near(HEALTHY, SHA, '10:55')] });
    expect(unrecorded.telemetryNotes.join(' ')).toContain('Environment was not compared');
  });

  it('matches environments without regard to case and never shows them', async () => {
    const release = await comparison({
      traces: [near(HEALTHY, OLD, '10:55', 'ProDuction')],
    });
    expect(release.telemetry).toBe('conflicts');
    await get(`/api/incidents/${ID}/blast-radius`);
    const opened = await get(`/api/traces/${HEALTHY}/case`);
    expect(opened.status).toBe(200);
    expect(opened.text).not.toMatch(/ProDuction/i);
  });

  it('compares a trace whose recorded environment cannot be read, and says so', async () => {
    const release = await comparison({ traces: [near(HEALTHY, SHA, '10:55', '[redacted]')] });
    expect(release.telemetry).toBe('agrees_partial');
    const notes = release.telemetryNotes.join(' ');
    expect(notes).toContain("environment that can't be read");
    expect(notes).not.toContain('Environment was not compared');
  });

  it('notes traces that record no commit', async () => {
    const release = await comparison({
      traces: [near(HEALTHY, SHA, '10:55', 'production'), near(FAILED, 'none', '10:56', 'production')],
    });
    expect(release.telemetry).toBe('agrees_partial');
    expect(release.telemetryNotes.join(' ')).toContain('record no readable commit.sha');
  });

  it('calls a comparison partial when Tempo may have returned only part', async () => {
    const empty = await serve(() => ({ body: { traces: [] } }));
    const release = await comparison({
      tempoUrl: empty.url,
      traces: [near(HEALTHY, SHA, '10:55', 'production')],
    });
    expect(release.telemetry).toBe('agrees_partial');
    expect(release.telemetryNotes.join(' ')).toContain('Tempo search may return only part');
  });

  it('matches a short commit id in the blast radius as the telemetry check does', async () => {
    await boot('PBOOKWEB', { traces: [trace(FAILED, true, SHA.slice(0, 12))] });
    await get('/api/incident', URL_OK);
    const { body } = await get(`/api/incidents/${ID}/blast-radius`);
    expect(body.blastRadius.warnings.join(' ')).toContain('1 of 1 failed trace(s)');
  });
});
