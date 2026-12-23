import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import {
  createIdentifierLookup,
  createWorkbenchServer,
  type WorkbenchServer,
} from '../index.js';

const EMAIL = 'ada.reader@example.com';

let server: WorkbenchServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
  vi.restoreAllMocks();
});

async function boot(extra: object = {}): Promise<WorkbenchServer> {
  server = createWorkbenchServer({ host: '127.0.0.1', port: 0, domainPack, ...extra });
  await server.start();
  return server;
}

function get(path: string, identifier?: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    http
      .get(
        `${server!.url()}${path}`,
        {
          headers: {
            ...(identifier !== undefined
              ? { 'x-rewind-identifier': encodeURIComponent(identifier) }
              : {}),
            ...headers,
          },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      )
      .on('error', reject);
  });
}

describe('identifier lookup privacy and ambiguity', () => {
  it('returns opaque refs and leaks neither identifier nor native id', async () => {
    const logs = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'error'),
      vi.spyOn(console, 'warn'),
    ];
    await boot();
    const res = await get('/api/lookup', EMAIL);
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body);
    expect(parsed.resolution.status).toBe('found');
    expect(parsed.resolution.subjects[0].ref).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(res.body).not.toContain('ada.reader');
    expect(res.body).not.toContain('CUS-0001');
    expect(parsed.case).toBeUndefined();
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  });

  it('keeps refs stable within a session and different across sessions', async () => {
    const first = createIdentifierLookup(domainPack);
    const a = await first(EMAIL);
    const b = await first('BK-000123');
    const c = await createIdentifierLookup(domainPack)(EMAIL);
    expect(a?.resolution?.subjects).toEqual(b?.resolution?.subjects);
    expect(a?.resolution?.subjects).not.toEqual(c?.resolution?.subjects);
  });

  it('refuses identifiers in the URL and foreign Host headers', async () => {
    await boot();
    expect((await get(`/api/lookup?id=${EMAIL}`, EMAIL)).status).toBe(400);
    expect((await get('/api/lookup')).status).toBe(400);
    expect((await get('/api/lookup', EMAIL, { host: 'evil.example:80' })).status).toBe(403);
  });

  it('asks instead of resolving when ambiguous, then honors a valid choice only', async () => {
    await boot();
    const asked = JSON.parse((await get('/api/lookup', '000123')).body);
    expect(asked.detection.status).toBe('ambiguous');
    expect(asked.resolution).toBeUndefined();
    expect(asked.case).toBeUndefined();
    const chosen = JSON.parse((await get('/api/lookup?kind=order_number', '000123')).body);
    expect(chosen.resolution.status).toBe('not_found');
    expect((await get('/api/lookup?kind=customer_email', '000123')).status).toBe(400);
  });

  it('distinguishes unsupported from empty and hides adapter errors', async () => {
    const lookup = createIdentifierLookup(domainPack);
    expect((await lookup('GC-0000-0000'))?.resolution?.status).toBe('unsupported');
    expect((await lookup('BK-999999'))?.resolution?.status).toBe('not_found');
    const broken = createIdentifierLookup({
      manifest: domainPack.manifest,
      subjectAdapter: {
        resolveSubject: (q) => Promise.reject(new Error(`boom ${q.value}`)),
      },
    });
    const result = await broken(EMAIL);
    expect(result?.resolution?.status).toBe('error');
    expect(JSON.stringify(result)).not.toContain('ada');
  });

  it('never sends a sensitive identifier to a telemetry backend', async () => {
    let hits = 0;
    const backend = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
    const address = backend.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      await boot({ jaegerUrl: `http://127.0.0.1:${port}` });
      await get('/api/lookup', EMAIL);
      expect(hits).toBe(0);
      await get('/api/lookup', '4111111111111111');
      expect(hits).toBe(0);
      await get('/api/lookup', 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
      expect(hits).toBe(1);
    } finally {
      backend.close();
    }
  });

  it('checks the Host header on every route', async () => {
    await boot();
    const routes = ['/', '/app.js', '/api/health', '/api/workbench', '/api/lookup'];
    for (const route of routes) {
      expect((await get(route, undefined, { host: 'evil.example' })).status).toBe(403);
    }
    expect((await get('/api/health', undefined, { host: 'localhost:1' })).status).toBe(200);
  });

  it("reports a failing backend as can't tell, and a 404 as absent", async () => {
    let status = 500;
    let hits = 0;
    const backend = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(status).end();
    });
    await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
    const address = backend.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      await boot({ jaegerUrl: `http://127.0.0.1:${port}` });
      const id = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
      expect(JSON.parse((await get('/api/lookup', id)).body).telemetry).toEqual({ status: 'error' });
      status = 404;
      expect(JSON.parse((await get('/api/lookup', id)).body).telemetry).toBeUndefined();
      expect(JSON.parse((await get('/api/lookup', id)).body).case).toBeUndefined();
      // All digits never reach a backend.
      hits = 0;
      await get('/api/lookup', '4111111111111111');
      expect(hits).toBe(0);
    } finally {
      backend.close();
    }
  });

  it('has no route that takes an identifier in the URL', async () => {
    await boot();
    for (const route of ['/api/trace/lookup?id=x', '/api/lookup?id=x']) {
      expect([400, 404]).toContain((await get(route)).status);
    }
    expect((await get('/api/trace/lookup?id=x')).status).toBe(404);
  });

  it('still finds cases by trace id without a pack', async () => {
    await boot({ domainPack: undefined });
    const workbench = JSON.parse((await get('/api/workbench')).body);
    const traceId: string = workbench.cases[0].traceId;
    const res = JSON.parse((await get('/api/lookup', traceId)).body);
    expect(res.case.traceId).toBe(traceId);
  });

  it('does not load a case from a short fragment', async () => {
    await boot();
    for (const fragment of ['4', '4bf92f3']) {
      expect(JSON.parse((await get('/api/lookup', fragment)).body).case).toBeUndefined();
    }
  });

  it('refuses a pack with an invalid manifest', () => {
    expect(() =>
      createIdentifierLookup({
        ...domainPack,
        manifest: { ...domainPack.manifest, identifierKinds: [] },
      }),
    ).toThrow(/Refused domain pack/);
  });
});
