import { describe, expect, it } from 'vitest';
import { createGitHubDeploysAdapter } from '../index.js';

const query = { repository: 'example-org/bookshop-web', environment: 'production' };

function stub(answers: Record<string, unknown>, link?: string, statusLink?: string) {
  const urls: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(`${init?.method ?? ''} ${url.href}`);
    const body = answers[url.pathname.replace('/repos/example-org/bookshop-web/', '')];
    return new Response(JSON.stringify(body ?? {}), {
      status: body === undefined ? 500 : 200,
      headers: ((value) => (value !== undefined ? { link: value } : {}) as Record<string, string>)(
        url.pathname.endsWith('deployments') ? link : statusLink,
      ),
    });
  }) as typeof fetch;
  const adapter = createGitHubDeploysAdapter({
    apiBaseUrl: 'http://127.0.0.1:1',
    fetchFn,
    now: () => new Date('2026-01-02T00:00:00.000Z'),
  });
  return { adapter, urls };
}

const releases = [
  { id: 1, sha: 'a'.repeat(40), created_at: '2026-01-01T09:00:00Z', statuses_url: 'http://evil.example' },
  { id: 2, sha: 'b'.repeat(40), created_at: '2026-01-01T11:00:00Z' },
];
const succeeded = (at: string) => ({ state: 'success', created_at: at });

describe('GitHub deployments adapter', () => {
  it('ends each window at the next release and the newest at the time it asked', async () => {
    const { adapter, urls } = stub({
      deployments: releases,
      'deployments/1/statuses': [
        { state: 'inactive', created_at: '2026-01-01T11:05:00Z' },
        succeeded('2026-01-01T09:05:00Z'),
      ],
      'deployments/2/statuses': [succeeded('2026-01-01T11:05:00Z')],
    });
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: false });
    if (result.status !== 'ok') return;
    expect(result.deployments.map((d) => [d.deploymentId, d.deployedAt, d.verifiedAt])).toEqual([
      ['2', '2026-01-01T11:05:00Z', '2026-01-02T00:00:00.000Z'],
      ['1', '2026-01-01T09:05:00Z', '2026-01-01T11:00:00Z'],
    ]);
    expect(urls.every((u) => u.startsWith('GET http://127.0.0.1:1/repos/'))).toBe(true);
  });

  it('gives no window to a release that never succeeded, and says when more exist', async () => {
    const { adapter } = stub(
      { deployments: [releases[0]], 'deployments/1/statuses': [{ state: 'failure', created_at: '2026-01-01T09:05:00Z' }] },
      '<http://evil.example>; rel="next"',
    );
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: true });
    if (result.status !== 'ok') return;
    expect(result.deployments[0]!.deployedAt).toBeUndefined();
  });

  it('throws when the release list itself cannot be read', async () => {
    const { adapter } = stub({});
    await expect(adapter.listDeployments(query)).rejects.toThrow('HTTP 500');
  });

  it('marks the answer truncated, with no success times, when statuses cannot be read', async () => {
    const { adapter } = stub({ deployments: releases });
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: true });
    if (result.status !== 'ok') return;
    expect(result.deployments.map((d) => d.succeededAt)).toEqual([undefined, undefined]);
  });

  it('sends nothing for a name that could alter the URL', async () => {
    const { adapter, urls } = stub({});
    const result = await adapter.listDeployments({ ...query, repository: '../../user' });
    expect(result.status).toBe('unsupported');
    expect(urls).toEqual([]);
  });

  it('carries every success time', async () => {
    const { adapter } = stub({
      deployments: [releases[0]],
      'deployments/1/statuses': [succeeded('2026-01-01T10:30:00Z'), succeeded('2026-01-01T09:05:00Z')],
    });
    expect(await adapter.listDeployments(query)).toMatchObject({
      deployments: [{ succeededAt: ['2026-01-01T09:05:00Z', '2026-01-01T10:30:00Z'] }],
    });
  });

  it('marks the answer truncated when statuses are left unread', async () => {
    const { adapter } = stub(
      { deployments: [releases[0]], 'deployments/1/statuses': [succeeded('2026-01-01T09:05:00Z')] },
      undefined,
      '<http://x>; rel="next"',
    );
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: true });
    if (result.status !== 'ok') return;
    expect(result.deployments[0]!.succeededAt).toBeUndefined();
    expect(result.deployments[0]!.deployedAt).toBeUndefined();
  });

  it('refuses an API host that is neither GitHub nor loopback', () => {
    for (const apiBaseUrl of ['https://evil.example', 'http://api.github.com', 'https://api.github.com:8443']) {
      expect(() => createGitHubDeploysAdapter({ apiBaseUrl }), apiBaseUrl).toThrow(/Refused/);
    }
  });

  it('carries failure and in-progress times', async () => {
    const status = (state: string, created_at: string) => ({ state, created_at });
    const { adapter } = stub({
      deployments: [releases[0]],
      'deployments/1/statuses': [
        status('failure', '2026-01-01T09:10:00Z'),
        status('in_progress', '2026-01-01T09:02:00Z'),
        status('queued', '2026-01-01T09:01:00Z'),
        status('error', '2026-01-01T09:20:00Z'),
      ],
    });
    expect(await adapter.listDeployments(query)).toMatchObject({
      deployments: [
        {
          succeededAt: [],
          failedAt: ['2026-01-01T09:10:00Z', '2026-01-01T09:20:00Z'],
          progressAt: ['2026-01-01T09:01:00Z', '2026-01-01T09:02:00Z'],
        },
      ],
    });
  });
});

/** `count` releases served in pages of 100, newest first, all with a next link. */
function paged(
  count: number,
  fail: (url: URL) => number | undefined = () => undefined,
  /** Ids deleted once page 2 has been asked for. */
  deleted: readonly number[] = [],
) {
  const urls: URL[] = [];
  const at = (n: number) => new Date(Date.UTC(2025, 0, 1) + n * 60_000).toISOString();
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    const refused = fail(url);
    if (refused !== undefined) return new Response('{}', { status: refused });
    if (url.pathname.endsWith('/statuses')) {
      const id = Number(url.pathname.split('/').at(-2));
      return new Response(JSON.stringify([succeeded(at(id))]));
    }
    const page = Number(url.searchParams.get('page') ?? '1');
    const gone = urls.some((u) => u.searchParams.get('page') === '2') ? deleted : [];
    const ids = Array.from({ length: count }, (_, i) => count - i)
      .filter((id) => !gone.includes(id))
      .slice((page - 1) * 100, page * 100);
    return new Response(
      JSON.stringify(ids.map((id) => ({ id, sha: 'a'.repeat(40), created_at: at(id) }))),
      { headers: page * 100 < count ? { link: '<http://evil.example/next>; rel="next"' } : {} },
    );
  }) as typeof fetch;
  const adapter = createGitHubDeploysAdapter({ apiBaseUrl: 'http://127.0.0.1:1', fetchFn });
  return { adapter, urls };
}

describe('paging through releases', () => {
  const lists = (urls: URL[]) => urls.filter((u) => u.pathname.endsWith('deployments'));

  it('reads every page and is complete', async () => {
    const { adapter, urls } = paged(150);
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: false });
    if (result.status === 'ok') expect(result.deployments).toHaveLength(150);
    expect(lists(urls).map((u) => u.searchParams.get('page'))).toEqual([null, '2', null]);
    expect(urls.every((u) => u.host === '127.0.0.1:1')).toBe(true);
  });

  it('stops at 300 releases with a bounded number of requests', async () => {
    const { adapter, urls } = paged(1000);
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: true });
    if (result.status === 'ok') expect(result.deployments).toHaveLength(300);
    expect(urls).toHaveLength(305);
  });

  it('is truncated when a deletion between pages skips a release', async () => {
    // Deleting 150 moves 50 up to page 1, which was already read.
    const { adapter } = paged(150, undefined, [150]);
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: true });
    if (result.status === 'ok') expect(result.deployments.some((d) => d.deploymentId === '50')).toBe(false);
  });

  it('is truncated when an earlier page cannot be read again', async () => {
    let first = 0;
    const { adapter } = paged(150, (u) =>
      u.pathname.endsWith('deployments') && !u.searchParams.has('page') && (first += 1) > 1 ? 500 : undefined,
    );
    expect(await adapter.listDeployments(query)).toMatchObject({ status: 'ok', truncated: true });
  });

  it.each([403, 429, 500])('is truncated when a later page answers HTTP %i', async (status) => {
    const { adapter } = paged(150, (u) => (u.searchParams.get('page') === '2' ? status : undefined));
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: true });
    if (result.status === 'ok') expect(result.deployments).toHaveLength(100);
  });

  it('stops asking once rate limited, and is truncated', async () => {
    const { adapter, urls } = paged(100, (u) => (u.pathname.includes('/80/') ? 429 : undefined));
    const result = await adapter.listDeployments(query);
    expect(result).toMatchObject({ status: 'ok', truncated: true });
    // Ids 100 down to 71 are the first three batches of ten.
    expect(urls).toHaveLength(31);
    if (result.status !== 'ok') return;
    expect(result.deployments.find((d) => d.deploymentId === '80')!.succeededAt).toBeUndefined();
    expect(result.deployments.find((d) => d.deploymentId === '1')!.succeededAt).toBeUndefined();
  });
});
