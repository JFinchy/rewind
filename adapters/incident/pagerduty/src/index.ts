/**
 * Reads incidents from the PagerDuty REST API. GET only. The token stays in this
 * closure, errors carry a status code only, and no URL found in a response is
 * ever requested.
 */
import type {
  IncidentAdapter,
  RawIncident,
  RawIncidentResult,
  RawIncidentSection,
  SectionCompleteness,
} from '@rewind/core-model';

const API_HOSTS: ReadonlySet<string> = new Set(['api.pagerduty.com', 'api.eu.pagerduty.com']);
const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const INCIDENT_ID_RE = /^[A-Z0-9]{6,32}$/;
const INCIDENT_PATH_RE = /^\/incidents\/([A-Z0-9]{6,32})\/?$/;
const HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const MAX_BODY_CHARS = 5_000_000;
const TIMEOUT_MS = 10_000;

export interface PagerDutyOptions {
  /** Supplied at runtime. Never logged or stored. */
  readonly token: string;
  /** Web host that incident URLs must be on, such as `example.pagerduty.com`. */
  readonly incidentHost: string;
  /** A PagerDuty API host, or loopback for tests. */
  readonly apiBaseUrl?: string;
  readonly fetchFn?: typeof fetch;
}

class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`Incident source answered HTTP ${String(status)}`);
  }
}

function apiBase(raw: string): string {
  const url = new URL(raw);
  const local = LOOPBACK.has(url.hostname);
  const vendor = url.protocol === 'https:' && API_HOSTS.has(url.hostname) && url.port === '';
  if ((!local && !vendor) || url.username !== '' || url.password !== '' || url.search !== '') {
    throw new Error('Refused incident API URL: use a PagerDuty API host over https');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Incident source sent an unexpected shape');
  }
  return value as Record<string, unknown>;
}

/** Copy the named string fields that are present, under their new names. */
function strings<K extends string>(
  source: Record<string, unknown>,
  names: Readonly<Record<K, string>>,
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const [to, from] of Object.entries(names) as [K, string][]) {
    const value = source[from];
    if (typeof value === 'string') out[to] = value;
  }
  return out;
}

export function createPagerDutyIncidentAdapter(options: PagerDutyOptions): IncidentAdapter {
  const host = options.incidentHost.toLowerCase();
  if (!HOST_RE.test(host)) throw new Error('Refused incident host: give a plain host name');
  if (!/^[\x21-\x7e]+$/.test(options.token)) throw new Error('Refused incident token');
  const base = apiBase(options.apiBaseUrl ?? 'https://api.pagerduty.com');
  const fetchFn = options.fetchFn ?? fetch;

  async function get(path: string): Promise<Record<string, unknown>> {
    const response = await fetchFn(`${base}${path}`, {
      method: 'GET',
      // A redirect could carry the token elsewhere.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Accept: 'application/vnd.pagerduty+json;version=2',
        Authorization: `Token token=${options.token}`,
      },
    });
    if (!response.ok) {
      // Error bodies may quote incident text, so they are never read.
      await response.body?.cancel().catch(() => undefined);
      throw new HttpStatusError(response.status);
    }
    const text = await response.text();
    if (text.length > MAX_BODY_CHARS) throw new Error('Incident source sent too much');
    return record(JSON.parse(text));
  }

  /** Offset pagination only: the next page is never taken from a payload URL. */
  async function section<T>(
    path: string,
    key: string,
    convert: (item: Record<string, unknown>) => T,
  ): Promise<RawIncidentSection<T>> {
    const items: T[] = [];
    let completeness: SectionCompleteness = 'truncated';
    try {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const body = await get(
          `${path}?limit=${String(PAGE_SIZE)}&offset=${String(page * PAGE_SIZE)}`,
        );
        const list = body[key];
        if (!Array.isArray(list)) throw new Error('Incident source sent an unexpected shape');
        items.push(...list.map((item) => convert(record(item))));
        // Only an explicit `false` shows that nothing is left.
        if (body['more'] === false) completeness = 'complete';
        if (body['more'] !== true) break;
      }
    } catch {
      return { completeness: 'unavailable', items: [] };
    }
    return { completeness, items };
  }

  return {
    parseIncidentUrl(input) {
      if (/[\s\\]/.test(input)) return undefined;
      let url: URL;
      try {
        url = new URL(input);
      } catch {
        return undefined;
      }
      if (
        url.protocol !== 'https:' ||
        url.hostname !== host ||
        url.port !== '' ||
        url.username !== '' ||
        url.password !== ''
      ) {
        return undefined;
      }
      return INCIDENT_PATH_RE.exec(url.pathname)?.[1];
    },

    async fetchIncident(incidentId): Promise<RawIncidentResult> {
      if (!INCIDENT_ID_RE.test(incidentId)) throw new Error('Refused incident id');
      const root = `/incidents/${incidentId}`;
      let body: Record<string, unknown>;
      try {
        body = await get(root);
      } catch (err: unknown) {
        if (err instanceof HttpStatusError && err.status === 404) return { status: 'not_found' };
        throw err;
      }
      const incident = record(body['incident']);
      if (incident['id'] !== incidentId) throw new Error('Incident source answered another id');
      const service = incident['service'];
      const [alerts, logEntries, changes] = await Promise.all([
        section(`${root}/alerts`, 'alerts', (a) => ({
          id: String(a['id'] ?? ''),
          ...strings(a, {
            createdAt: 'created_at',
            status: 'status',
            severity: 'severity',
            summary: 'summary',
          }),
          ...(a['body'] === undefined ? {} : { body: a['body'] }),
        })),
        section(`${root}/log_entries`, 'log_entries', (e) =>
          strings(e, { type: 'type', at: 'created_at', summary: 'summary' }),
        ),
        section(`${root}/related_change_events`, 'change_events', (c) =>
          strings(c, { at: 'timestamp', summary: 'summary' }),
        ),
      ]);
      const raw: RawIncident = {
        id: incidentId,
        ...strings(incident, {
          title: 'title',
          status: 'status',
          urgency: 'urgency',
          createdAt: 'created_at',
          resolvedAt: 'resolved_at',
        }),
        ...(typeof service === 'object' && service !== null
          ? strings(record(service), { serviceId: 'id' })
          : {}),
        alerts,
        logEntries,
        changes,
      };
      return { status: 'found', incident: raw };
    },
  };
}
