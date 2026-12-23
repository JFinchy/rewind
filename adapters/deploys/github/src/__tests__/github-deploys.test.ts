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

  it('throws rather than answering from part of the data', async () => {
    const { adapter } = stub({ deployments: releases });
    await expect(adapter.listDeployments(query)).rejects.toThrow('HTTP 500');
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
