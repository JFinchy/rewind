/**
 * Reads releases from the GitHub Deployments API. GET only; request URLs are
 * built from validated names and numeric ids, never from URLs in a response.
 */
import type {
  DeploymentRecord,
  DeploysAdapter,
  DeploysQuery,
  DeploysResult,
} from '@rewind/core-model';

const API_HOST = 'api.github.com';
const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REPOSITORY_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const ENVIRONMENT_RE = /^[A-Za-z0-9_.-]+$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
/** Each release costs one more request for its statuses. */
const MAX_RELEASES = 30;
const PAGE_SIZE = 100;
const FINAL_STATES: readonly string[] = ['success', 'failure', 'error', 'inactive'];
const MAX_BODY_CHARS = 5_000_000;
const TIMEOUT_MS = 10_000;

export interface GitHubDeploysOptions {
  /** Supplied at runtime. Never logged or stored. */
  readonly token?: string;
  /** The GitHub API host, or loopback for tests. */
  readonly apiBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => Date;
}

function apiBase(raw: string): string {
  const url = new URL(raw);
  const local = LOOPBACK.has(url.hostname);
  const vendor = url.protocol === 'https:' && url.hostname === API_HOST && url.port === '';
  if ((!local && !vendor) || url.username !== '' || url.password !== '' || url.search !== '') {
    throw new Error('Refused releases API URL: use the GitHub API host over https');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

interface Item {
  readonly [key: string]: unknown;
}

function time(value: unknown): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new Error('Release source sent an unreadable time');
  }
  return value;
}

function ascending(times: readonly string[]): string[] {
  return [...times].sort((a, b) => Date.parse(a) - Date.parse(b));
}

export function createGitHubDeploysAdapter(options: GitHubDeploysOptions = {}): DeploysAdapter {
  const base = apiBase(options.apiBaseUrl ?? 'https://api.github.com');
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? (() => new Date());

  async function getList(path: string): Promise<{ items: Item[]; more: boolean }> {
    const response = await fetchFn(`${base}${path}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'rewind-workbench',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(options.token !== undefined ? { Authorization: `Bearer ${options.token}` } : {}),
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Release source answered HTTP ${String(response.status)}`);
    }
    const more = /rel="next"/.test(response.headers.get('link') ?? '');
    const text = await response.text();
    if (text.length > MAX_BODY_CHARS) throw new Error('Release source sent too much');
    const items: unknown = JSON.parse(text);
    if (!Array.isArray(items) || !items.every((i) => typeof i === 'object' && i !== null)) {
      throw new Error('Release source sent an unexpected shape');
    }
    return { items: items as Item[], more };
  }

  return {
    async listDeployments(query: DeploysQuery): Promise<DeploysResult> {
      if (!REPOSITORY_RE.test(query.repository) || !ENVIRONMENT_RE.test(query.environment)) {
        return { status: 'unsupported', reason: 'The declared repository or environment is not a plain name.' };
      }
      const root = `/repos/${query.repository}/deployments`;
      const checkedAt = now().toISOString();
      const listed = await getList(
        `${root}?environment=${encodeURIComponent(query.environment)}&per_page=${String(PAGE_SIZE)}`,
      );
      const all = listed.items
        .map((item) => {
          if (!Number.isSafeInteger(item['id'])) throw new Error('Release source sent a bad id');
          return { item, id: String(item['id']), startedAt: time(item['created_at']) };
        })
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
      const newest = all.slice(0, MAX_RELEASES);
      let unread = false;

      const deployments = await Promise.all(
        newest.map(async ({ item, id, startedAt }, index): Promise<DeploymentRecord> => {
          const statuses = await getList(`${root}/${id}/statuses?per_page=${String(PAGE_SIZE)}`);
          const of = (states: readonly string[]) =>
            statuses.items
              .filter((s) => states.includes(String(s['state'])))
              .map((s) => time(s['created_at']));
          const sha = String(item['sha'] ?? '');
          // With statuses left unread, the success times cannot be known.
          if (statuses.more) unread = true;
          const succeededAt = statuses.more ? undefined : ascending(of(['success']));
          const deployedAt = succeededAt?.[0];
          const failedAt = statuses.more ? undefined : ascending(of(['failure', 'error']));
          // Any other state, known or not, means it had not finished then.
          const progressAt = statuses.more
            ? undefined
            : ascending(
                statuses.items
                  .filter((s) => !FINAL_STATES.includes(String(s['state'])))
                  .map((s) => time(s['created_at'])),
              );
          let verifiedAt: string | undefined;
          if (deployedAt !== undefined) {
            const ended = [
              ...(index > 0 ? [newest[index - 1]!.startedAt] : []),
              ...of(['inactive', 'failure', 'error']).filter(
                (t) => Date.parse(t) >= Date.parse(deployedAt),
              ),
            ];
            verifiedAt = ascending([...ended, checkedAt])[0];
          }
          return {
            deploymentId: id,
            commitSha: COMMIT_SHA_RE.test(sha) ? sha : 'unknown',
            environment: query.environment,
            startedAt,
            ...(deployedAt !== undefined ? { deployedAt } : {}),
            ...(succeededAt !== undefined ? { succeededAt } : {}),
            ...(failedAt !== undefined ? { failedAt } : {}),
            ...(progressAt !== undefined ? { progressAt } : {}),
            ...(verifiedAt !== undefined ? { verifiedAt } : {}),
          };
        }),
      );
      return {
        status: 'ok',
        deployments,
        truncated: unread || listed.more || all.length > MAX_RELEASES,
      };
    },
  };
}
