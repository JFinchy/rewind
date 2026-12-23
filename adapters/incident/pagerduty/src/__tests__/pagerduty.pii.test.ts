import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createPagerDutyIncidentAdapter } from '../index.js';

const TOKEN = 'synthetic-token-not-real';
const ID = 'PFAKE0001';
const EMAIL = 'ada.reader@example.com';
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type Handler = (path: string, offset: number) => { status?: number; body?: unknown; location?: string };

async function mock(handler: Handler) {
  const seen: { method: string; url: string; auth: string }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization ?? '' });
    const url = new URL(req.url!, 'http://x');
    const answer = handler(url.pathname, Number(url.searchParams.get('offset') ?? 0));
    res.writeHead(answer.status ?? 200, answer.location ? { location: answer.location } : {});
    res.end(JSON.stringify(answer.body ?? {}));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => server.close());
  const { port } = server.address() as { port: number };
  const adapter = createPagerDutyIncidentAdapter({
    token: TOKEN,
    incidentHost: 'example.pagerduty.com',
    apiBaseUrl: `http://127.0.0.1:${String(port)}`,
  });
  return { adapter, seen };
}

const incident = {
  incident: {
    id: ID,
    title: `Checkout fails for ${EMAIL}`,
    status: 'resolved',
    created_at: '2026-01-01T11:00:00Z',
    service: { id: 'PBOOKWEB', html_url: 'http://evil.example/steal' },
  },
};

const ok: Handler = (path) => {
  if (path.endsWith('/alerts')) return { body: { alerts: [{ id: 'A1', summary: EMAIL }], more: false } };
  if (path.endsWith('/log_entries')) return { body: { log_entries: [], more: false } };
  if (path.endsWith('/related_change_events')) return { status: 402 };
  return { body: incident };
};

describe('PagerDuty incident adapter', () => {
  it('reads with GET only and marks a section it cannot read', async () => {
    const { adapter, seen } = await mock(ok);
    const result = await adapter.fetchIncident(ID);
    expect(result).toMatchObject({
      status: 'found',
      incident: {
        serviceId: 'PBOOKWEB',
        alerts: { completeness: 'complete' },
        logEntries: { completeness: 'complete', items: [] },
        changes: { completeness: 'unavailable' },
      },
    });
    expect(seen.every((r) => r.method === 'GET' && r.auth === `Token token=${TOKEN}`)).toBe(true);
    expect(seen.every((r) => r.url.startsWith(`/incidents/${ID}`))).toBe(true);
  });

  it('says truncated when pages remain after the cap', async () => {
    const { adapter } = await mock((path, offset) =>
      path.endsWith('/alerts') ? { body: { alerts: [{ id: `A${String(offset)}` }], more: true } } : ok(path, offset),
    );
    const result = await adapter.fetchIncident(ID);
    expect(result).toMatchObject({ incident: { alerts: { completeness: 'truncated' } } });
  });

  it('does not call a section complete without a more flag', async () => {
    const { adapter } = await mock((path, offset) =>
      path.endsWith('/alerts') ? { body: { alerts: [] } } : ok(path, offset),
    );
    expect(await adapter.fetchIncident(ID)).toMatchObject({
      incident: { alerts: { completeness: 'truncated' } },
    });
  });

  it('keeps token and response text out of errors and never follows a redirect', async () => {
    for (const answer of [
      { status: 500, body: { error: EMAIL } },
      { status: 302, location: 'http://127.0.0.1:9/elsewhere' },
    ]) {
      const { adapter, seen } = await mock(() => answer);
      const error = await adapter.fetchIncident(ID).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeDefined();
      expect(String(error)).not.toMatch(/synthetic-token|ada\.reader/);
      expect(seen).toHaveLength(1);
    }
    const { adapter } = await mock(() => ({ status: 404 }));
    expect(await adapter.fetchIncident(ID)).toEqual({ status: 'not_found' });
  });

  it('accepts only incident URLs on the expected host', async () => {
    const { adapter } = await mock(ok);
    expect(adapter.parseIncidentUrl(`https://example.pagerduty.com/incidents/${ID}`)).toBe(ID);
    for (const bad of [
      `http://example.pagerduty.com/incidents/${ID}`,
      `https://other.pagerduty.com/incidents/${ID}`,
      `https://example.pagerduty.com.evil.example/incidents/${ID}`,
      `https://example.pagerduty.com@evil.example/incidents/${ID}`,
      `https://user@example.pagerduty.com/incidents/${ID}`,
      `https://example.pagerduty.com:8443/incidents/${ID}`,
      `https://example.pagerduty.com/services/${ID}`,
      `https://example.pagerduty.com/incidents/${ID}/../../users`,
      ID,
    ]) {
      expect(adapter.parseIncidentUrl(bad), bad).toBeUndefined();
    }
  });

  it('refuses an API host that is neither the vendor nor loopback', () => {
    for (const apiBaseUrl of ['https://evil.example', 'http://api.pagerduty.com']) {
      expect(() =>
        createPagerDutyIncidentAdapter({ token: TOKEN, incidentHost: 'a.pagerduty.com', apiBaseUrl }),
      ).toThrow(/Refused/);
    }
  });
});
