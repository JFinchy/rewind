import {
  findBadDeployCandidate,
  groupBlastRadius,
  INCIDENT_STATUSES,
  type BadDeployCandidate,
  type BlastRadius,
  type DeploymentRecord,
  type DeploysAdapter,
  type DomainPack,
  type IncidentAdapter,
  type IncidentRecord,
  type IncidentServiceDeclaration,
  type MaskedField,
  type RawIncident,
} from '@rewind/core-model';
import { evaluateDeployWindow, type DeployWindowResult } from '@rewind/evidence-engine';
import { createSessionMasker } from '@rewind/masker';
import type { WorkbenchCase } from './types.js';

/** Request header carrying the percent-encoded incident URL. */
export const INCIDENT_HEADER = 'x-rewind-incident';

const MAX_REMEMBERED_INCIDENTS = 20;
/** Matches the number of trace cases the server keeps. */
const MAX_BLAST_TRACES = 20;
const WINDOW_BEFORE_MS = 60 * 60 * 1000;
const WINDOW_AFTER_MS = 6 * 60 * 60 * 1000;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SYSTEM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const URGENCIES = ['high', 'low'];
const ALERT_STATUSES = ['triggered', 'resolved'];
const SEVERITIES = ['critical', 'error', 'warning', 'info'];
const EVENT_KINDS = [
  'trigger', 'acknowledge', 'unacknowledge', 'resolve', 'escalate', 'assign',
  'annotate', 'notify', 'status_update', 'priority_change',
];

export type IncidentService =
  | ({ readonly status: 'mapped' } & IncidentServiceDeclaration)
  | { readonly status: 'unmapped'; readonly reason: string };

export type ReleaseView =
  | {
      readonly status: 'ok';
      readonly truncated: boolean;
      readonly atStart: DeployWindowResult;
      readonly candidate: BadDeployCandidate;
    }
  | { readonly status: 'unsupported' | 'error'; readonly reason: string };

export interface IncidentView {
  readonly incident: IncidentRecord;
  readonly service: IncidentService;
  readonly release: ReleaseView;
}

export type IncidentAnswer =
  | ({ readonly status: 'found' } & IncidentView)
  | { readonly status: 'refused' | 'not_found' | 'unsupported' | 'error'; readonly reason: string };

export type TraceSearch =
  | {
      readonly status: 'ok';
      readonly traceIds: readonly string[];
      readonly truncated: boolean;
      readonly warnings: readonly string[];
    }
  | { readonly status: 'unsupported' | 'error'; readonly reason: string };

export interface TraceSearchQuery {
  readonly service: string;
  readonly startEpochMs: number;
  readonly endEpochMs: number;
  readonly limit: number;
}

export type BlastRadiusAnswer =
  | ({
      readonly status: 'ok';
      readonly truncated: boolean;
      readonly warnings: readonly string[];
    } & BlastRadius)
  | { readonly status: 'unsupported' | 'error'; readonly reason: string };

export interface IncidentServiceOptions {
  readonly adapter?: IncidentAdapter;
  readonly deploys?: DeploysAdapter;
  readonly pack?: DomainPack;
  readonly sensitivePatterns?: readonly string[];
  readonly findTraces: (query: TraceSearchQuery) => Promise<TraceSearch>;
  /** The case for a found trace, or `undefined` when it cannot be loaded. */
  readonly openTrace: (traceId: string) => Promise<WorkbenchCase | undefined>;
  readonly now?: () => number;
}

function isoOnly(value: string | undefined): string | undefined {
  return value !== undefined && ISO_RE.test(value) ? value : undefined;
}

function oneOf<T extends string>(value: string | undefined, known: readonly T[]): T | 'unknown' {
  return known.find((k) => k === value) ?? 'unknown';
}

function timed<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  const iso = isoOnly(value);
  return (iso === undefined ? {} : { [key]: iso }) as Partial<Record<K, string>>;
}

/**
 * Mask an incident at ingestion. Nothing is allowlisted, so every title,
 * summary and body is masked; only times, ids and closed enums pass through.
 */
export function createIncidentMasker(
  sensitivePatterns: readonly string[] = [],
): (raw: RawIncident) => IncidentRecord {
  const masker = createSessionMasker({
    sensitivePatterns,
    policy: { allowlist: [], denyByDefault: true },
  });
  const text = (key: string, value: unknown): MaskedField => masker.maskField(key, value);
  const id = (value: string) => (SYSTEM_ID_RE.test(value) ? value : 'unknown');

  return (raw) => ({
    incidentId: id(raw.id),
    status: oneOf(raw.status, INCIDENT_STATUSES),
    urgency: oneOf(raw.urgency, URGENCIES),
    ...timed('startedAt', raw.createdAt),
    ...timed('resolvedAt', raw.resolvedAt),
    title: text('incident.title', raw.title),
    alerts: raw.alerts.items.map((a) => ({
      alertId: id(a.id),
      ...timed('createdAt', a.createdAt),
      status: oneOf(a.status, ALERT_STATUSES),
      severity: oneOf(a.severity, SEVERITIES),
      summary: text('alert.summary', a.summary),
      body: text('alert.body', a.body),
    })),
    timeline: raw.logEntries.items.map((e) => ({
      kind: oneOf(e.type?.replace(/_log_entry$/, ''), EVENT_KINDS),
      ...timed('at', e.at),
      summary: text('timeline.summary', e.summary),
    })),
    changes: raw.changes.items.map((c) => ({
      kind: 'change',
      ...timed('at', c.at),
      summary: text('change.summary', c.summary),
    })),
    sections: {
      alerts: raw.alerts.completeness,
      timeline: raw.logEntries.completeness,
      changes: raw.changes.completeness,
    },
  });
}

interface Remembered {
  readonly view: IncidentView;
  readonly deployments: readonly DeploymentRecord[];
}

export function createIncidentService(options: IncidentServiceOptions) {
  const mask = createIncidentMasker(options.sensitivePatterns);
  const now = options.now ?? Date.now;
  const known = new Map<string, Remembered>();

  function mapService(raw: RawIncident): IncidentService {
    const declared = options.pack?.manifest.incidentServices?.find(
      (s) => s.incidentServiceId === raw.serviceId,
    );
    return declared === undefined
      ? { status: 'unmapped', reason: "Can't tell which code this incident's service runs: the domain pack does not map it." }
      : { status: 'mapped', ...declared };
  }

  async function releases(
    service: IncidentService,
    startedAt: string | undefined,
  ): Promise<{ view: ReleaseView; deployments: readonly DeploymentRecord[] }> {
    const no = (status: 'unsupported' | 'error', reason: string) => ({
      view: { status, reason },
      deployments: [],
    });
    if (options.deploys === undefined) return no('unsupported', 'No release source is configured.');
    if (service.status !== 'mapped' || service.repository === undefined || service.environment === undefined) {
      return no('unsupported', 'The domain pack declares no repository and environment for this service.');
    }
    const { repository, environment } = service;
    try {
      const answer = await options.deploys.listDeployments({ repository, environment });
      if (answer.status !== 'ok') return no('unsupported', answer.reason);
      const { deployments, truncated } = answer;
      return {
        deployments,
        view: {
          status: 'ok',
          truncated,
          atStart: evaluateDeployWindow({
            ...(startedAt !== undefined ? { at: startedAt } : {}),
            environment,
            deployments,
          }),
          candidate: findBadDeployCandidate({
            ...(startedAt !== undefined ? { incidentStartedAt: startedAt } : {}),
            deployments,
            truncated,
          }),
        },
      };
    } catch {
      return no('error', 'The release source did not answer.');
    }
  }

  async function open(url: string): Promise<IncidentAnswer> {
    const { adapter } = options;
    if (adapter === undefined) {
      return { status: 'unsupported', reason: 'No incident source is configured.' };
    }
    const incidentId = adapter.parseIncidentUrl(url);
    if (incidentId === undefined) {
      return { status: 'refused', reason: 'Not an incident URL on the configured incident host.' };
    }
    try {
      const answer = await adapter.fetchIncident(incidentId);
      if (answer.status === 'not_found') {
        return { status: 'not_found', reason: 'The incident source has no such incident.' };
      }
      const incident = mask(answer.incident);
      const service = mapService(answer.incident);
      const release = await releases(service, incident.startedAt);
      const view: IncidentView = { incident, service, release: release.view };
      known.delete(incident.incidentId);
      known.set(incident.incidentId, { view, deployments: release.deployments });
      for (const key of known.keys()) {
        if (known.size <= MAX_REMEMBERED_INCIDENTS) break;
        known.delete(key);
      }
      return { status: 'found', ...view };
    } catch {
      // Errors may quote the source's text, so they are dropped.
      return { status: 'error', reason: 'The incident source did not answer.' };
    }
  }

  /** Group the failed traces of the incident's service. */
  async function blastRadius(incidentId: string): Promise<BlastRadiusAnswer | undefined> {
    const remembered = known.get(incidentId);
    if (remembered === undefined) return undefined;
    const { incident, service, release } = remembered.view;
    if (service.status !== 'mapped') return { status: 'unsupported', reason: service.reason };
    const start = Date.parse(incident.startedAt ?? '');
    if (Number.isNaN(start)) {
      return { status: 'unsupported', reason: 'The incident has no readable start time.' };
    }
    const startEpochMs = start - WINDOW_BEFORE_MS;
    const resolved = Date.parse(incident.resolvedAt ?? '');
    const endEpochMs = Number.isNaN(resolved) ? Math.min(now(), start + WINDOW_AFTER_MS) : resolved;

    const search = await options.findTraces({
      service: service.service,
      startEpochMs,
      endEpochMs,
      limit: MAX_BLAST_TRACES,
    });
    if (search.status !== 'ok') return search;

    const failed: WorkbenchCase[] = [];
    let unloaded = 0;
    let healthy = 0;
    for (const traceId of search.traceIds.slice(0, MAX_BLAST_TRACES)) {
      const found = await options.openTrace(traceId);
      if (found === undefined) unloaded += 1;
      else if (found.hops.some((hop) => hop.badge === 'ERR')) failed.push(found);
      else healthy += 1;
    }
    const truncated = search.truncated || search.traceIds.length > MAX_BLAST_TRACES;
    const warnings = [
      `Traces of ${service.service} from ${new Date(startEpochMs).toISOString()} to ${new Date(endEpochMs).toISOString()}.`,
      ...search.warnings,
      'Groups compare evidenced steps only; traces in one group may still differ elsewhere.',
    ];
    if (truncated) warnings.push('Not every trace was read, so counts are lower bounds.');
    if (healthy > 0) warnings.push(`${String(healthy)} trace(s) with no error span are left out.`);
    if (unloaded > 0) warnings.push(`${String(unloaded)} trace(s) could not be loaded; can't tell whether they failed.`);
    if (release.status === 'ok' && release.candidate.status === 'candidate' && failed.length > 0) {
      const sha = release.candidate.commitSha;
      const same = failed.filter((c) => c.commitSha === sha).length;
      warnings.push(`${String(same)} of ${String(failed.length)} failed trace(s) record the candidate release's commit.`);
    }
    return {
      status: 'ok',
      truncated,
      warnings,
      ...groupBlastRadius(
        failed.map((c) => ({
          traceId: c.traceId,
          ...(c.unmapped === true ? {} : { stepModel: c.stepModel }),
        })),
      ),
    };
  }

  return { open, blastRadius };
}
