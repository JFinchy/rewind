import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { SCHEMA_VERSION, type CodeMap } from '@rewind/core-model';
import { createSessionMasker } from '@rewind/masker';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createReplayGateway, createReplayIdentity, type RunReadOnlyReplayInput } from '../index.js';

const TOKEN = 'secretTokenValueAbc';
const at = { file: 'app.ts', line: 1 };
const SHA = 'a'.repeat(40);
const map: CodeMap = {
  manifest: { schemaVersion: SCHEMA_VERSION, appId: 'shop', commitSha: SHA, compilerVersion: 'ts', contentHash: 'sha256:0', languages: ['typescript'], sourceFileCount: 1 },
  entryPoints: [{ id: 'ep', kind: 'http_route', symbol: 'list', label: 'GET /orders', ...at, commitSha: SHA, astHash: 'e', language: 'typescript' }],
  nodes: [{ id: 'list', kind: 'entry', symbol: 'list', location: at, astHash: 'n', parentId: null, childrenIds: [], resolved: true }],
  boundaryEdges: [],
};

const seen: (string | undefined)[] = [];
let origin: string;
const server = http.createServer((req, res) => {
  seen.push(req.headers.authorization);
  if (req.url === '/moved') {
    res.writeHead(302, { location: 'http://192.0.2.7/orders' }).end();
    return;
  }
  // A sandbox that echoes the token everywhere it can.
  res.end(JSON.stringify({ extensions: { rewind: {
    traceId: TOKEN,
    spans: [{ spanId: 's1', name: `GET ${TOKEN}`, attributes: { 'http.route': TOKEN, [TOKEN]: TOKEN }, statusCode: 'ok' }],
    logs: [{ logId: TOKEN, body: `auth ${TOKEN}` }],
  } } }));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterAll(() => void server.close());

const gateway = (now?: () => number) =>
  createReplayGateway({ local: { source: 'sandbox_mock', origins: [origin] } }, now);
const input = (url: string, more: Partial<RunReadOnlyReplayInput['request']> = {}): RunReadOnlyReplayInput => ({
  request: { method: 'GET', url, ...more },
  codeMap: map,
  entryPointId: 'ep',
  masker: createSessionMasker(),
});
const identity = () => createReplayIdentity(TOKEN, 'local', Date.now() + 60_000);

describe('identity hook', () => {
  it('sends the token only on the request, and lets none of it back or into a log', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const who = identity();
    const result = await gateway().replay('local', input(`${origin}/orders`), who);
    expect(seen.at(-1)).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result.trace.payloadMeta.revealed).toBe(false);
    for (const shown of [JSON.stringify(who), inspect(who, { showHidden: true, depth: 5 })]) {
      expect(shown).not.toContain(TOKEN);
    }
    expect(spies.flatMap((s) => s.mock.calls)).toEqual([]);
    spies.forEach((s) => s.mockRestore());
  });

  it('shows the expiry, and refuses an expired or forged identity', async () => {
    const who = createReplayIdentity(TOKEN, 'local', 2000, () => 1000);
    expect(gateway(() => 1000).describe('local', who)).toMatchObject({
      identityExpiresAt: '1970-01-01T00:00:02.000Z',
      identityExpired: false,
    });
    const before = seen.length;
    for (const bad of [who, { environment: 'local', expiresAt: Date.now() + 60_000 }]) {
      await expect(gateway().replay('local', input(`${origin}/orders`), bad)).rejects.toMatchObject({ code: 'IDENTITY_REFUSED' });
    }
    expect(seen.length).toBe(before);
    expect(() => createReplayIdentity(TOKEN, 'local', 1000, () => 2000)).toThrow('expired');
    expect(() => createReplayIdentity('bad token\nx', 'local', Date.now() + 1000)).toThrow('usable');
  });

  it('sends an identity to its own environment only', async () => {
    const both = createReplayGateway({
      local: { source: 'sandbox_mock', origins: [origin] },
      sandbox: { source: 'sandbox_mock', origins: [origin] },
    });
    const fetchImpl = vi.fn();
    await expect(
      both.replay('sandbox', { ...input(`${origin}/orders`), fetchImpl: fetchImpl as never }, identity()),
    ).rejects.toMatchObject({ code: 'IDENTITY_REFUSED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(() => both.describe('sandbox', identity())).toThrow('another environment');
  });

  it('keeps the token out of a transport error', async () => {
    const failing: typeof fetch = async (_url, init) => {
      throw new Error(JSON.stringify(init?.headers));
    };
    const error = await gateway()
      .replay('local', { ...input(`${origin}/orders`), fetchImpl: failing }, identity())
      .then(() => undefined, (e: Error) => e);
    expect(error?.message).toBe('The replay request failed');
    expect(inspect(error, { depth: 5 })).not.toContain(TOKEN);
  });

  it.each([
    ['another port', () => 'http://127.0.0.1:1/orders'],
    ['a name for the same address', () => `${origin.replace('127.0.0.1', 'localhost')}/orders`],
    ['a name that resolves elsewhere', () => 'http://shop.example.invalid/orders'],
    ['a remote address', () => 'https://192.0.2.7/orders'],
    ['credentials in the URL', () => `${origin.replace('//', '//u:p@')}/orders`],
  ])('refuses %s without sending anything', async (_name, url) => {
    const fetchImpl = vi.fn();
    await expect(
      gateway().replay('local', { ...input(url()), fetchImpl: fetchImpl as never }, identity()),
    ).rejects.toMatchObject({ code: 'UNPINNED_HOST' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an unknown environment, a redirect, a write, a revealed replay and raw credentials', async () => {
    const who = identity();
    await expect(gateway().replay('other', input(`${origin}/orders`), who)).rejects.toMatchObject({ code: 'UNPINNED_HOST' });
    await expect(gateway().replay('local', input(`${origin}/moved`), who)).rejects.toThrow('redirects are refused');
    await expect(gateway().replay('local', input(`${origin}/orders`, { method: 'DELETE' }), who)).rejects.toMatchObject({ code: 'MUTATION_REJECTED' });
    await expect(gateway().replay('local', input(`${origin}/orders`, { revealed: true }), who)).rejects.toMatchObject({ code: 'REVEALED_REPLAY_REFUSED' });
    await expect(gateway().replay('local', input(`${origin}/orders`, { headers: { Authorization: 'x' } }))).rejects.toMatchObject({ code: 'IDENTITY_REFUSED' });
  });

  it.each([
    ['a production name', 'production', 'sandbox_mock', 'http://127.0.0.1:1'],
    ['a staging name', 'staging', 'sandbox_mock', 'http://127.0.0.1:1'],
    ['another source', 'local', 'live_trace', 'http://127.0.0.1:1'],
    ['a remote origin', 'local', 'sandbox_mock', 'https://api.example.invalid'],
    ['a named origin', 'local', 'sandbox_mock', 'http://localhost:1'],
  ])('cannot be configured with %s', (_name, environment, source, pinnedOrigin) => {
    expect(() =>
      createReplayGateway({ [environment]: { source: source as 'sandbox_mock', origins: [pinnedOrigin] } }),
    ).toThrow(/sandbox|loopback/);
  });
});
