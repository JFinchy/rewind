import {
  findAffectedJourneys,
  findBadDeployCandidate,
  groupBlastRadius,
  INCIDENT_STATUSES,
  type AffectedJourney,
  type BadDeployCandidate,
  type BlastRadius,
  type DeploymentRecord,
  type DeploysAdapter,
  type DomainPack,
  type EntryPoint,
  type IncidentAdapter,
  type IncidentRecord,
  type IncidentServiceDeclaration,
  type MaskedField,
  type RawIncident,
} from '@rewind/core-model';
import {
  evaluateDeployWindow,
  type DeployWindowResult,
  SEVERAL_REQUESTS,
} from '@rewind/evidence-engine';
import { createSessionMasker } from '@rewind/masker';
import type { WorkbenchCase } from './types.js';

/** Request header carrying the percent-encoded incident URL. */
export const INCIDENT_HEADER = 'x-rewind-incident';

const MAX_REMEMBERED_INCIDENTS = 20;
/** Matches the number of trace cases the server keeps. */
const MAX_BLAST_TRACES = 20;
const WINDOW_BEFORE_MS = 60 * 60 * 1000;
const WINDOW_AFTER_MS = 6 * 60 * 60 * 1000;
/** Traces this long before the start are compared with the release record. */
const OBSERVE_BEFORE_MS = 15 * 60 * 1000;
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

export type TelemetryComparison = 'agrees' | 'agrees_partial' | 'conflicts' | 'not_checked';

export type ReleaseView =
  | {
      readonly status: 'ok';
      readonly truncated: boolean;
      readonly atStart: DeployWindowResult;
      /** Whether traces near the start record the same commit as the release. */
      readonly telemetry: TelemetryComparison;
      /** What the comparison could not cover. */
      readonly telemetryNotes: readonly string[];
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
      readonly journeys: readonly AffectedJourney[];
    } & BlastRadius)
  | { readonly status: 'unsupported' | 'error'; readonly reason: string };

/** How a trace's recorded environment compares with the declared one. */
export type TraceEnvironment = 'same' | 'other' | 'unreadable' | 'not_recorded';

export interface OpenedTrace {
  readonly case: WorkbenchCase;
  /** Whether a span has error status; absent when the spans are not known. */
  readonly failed?: boolean;
  readonly startEpochMs?: number;
  /** Absent when the spans are not known. */
  readonly environment?: TraceEnvironment;
  /** The entry point the trace is shown to have run; a fallback is not one. */
  readonly entry?: EntryPoint;
}

export interface IncidentServiceOptions {
  readonly adapter?: IncidentAdapter;
  readonly deploys?: DeploysAdapter;
  readonly pack?: DomainPack;
  readonly sensitivePatterns?: readonly string[];
  readonly findTraces: (query: TraceSearchQuery) => Promise<TraceSearch>;
  /** The case for a found trace, or `undefined` when it cannot be loaded. */
  readonly openTrace: (traceId: string, environment: string) => Promise<OpenedTrace | undefined>;
  readonly now?: () => number;
}

/** A trace may record a shortened commit id. */
function sameCommit(full: string, recorded: string): boolean {
  const short = recorded.toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(short) && full.startsWith(short);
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
  /** Incident id to the traces its last blast radius listed. */
  const linked = new Map<string, ReadonlySet<string>>();

  function mapService(raw: RawIncident): IncidentService {
    const declared = options.pack?.manifest.incidentServices?.find(
      (s) => s.incidentServiceId === raw.serviceId,
    );
    return declared === undefined
      ? { status: 'unmapped', reason: "Can't tell which code this incident's service runs: the domain pack does not map it." }
      : { status: 'mapped', ...declared };
  }

  /** Commits recorded by traces of this service and environment that started in the window. */
  async function observedCommits(
    query: { service: string; startEpochMs: number; endEpochMs: number },
    environment: string,
  ): Promise<{ commits: string[]; partial: boolean; notes: string[] }> {
    const search = await options.findTraces({ ...query, limit: MAX_BLAST_TRACES });
    if (search.status !== 'ok') return { commits: [], partial: true, notes: [search.reason] };
    const notes = [...search.warnings];
    let partial = search.truncated || search.traceIds.length > MAX_BLAST_TRACES;
    if (partial) notes.push('Not every trace in the window may have been compared.');
    const commits: string[] = [];
    let unreadable = 0;
    let noEnvironment = 0;
    let unreadableEnvironment = 0;
    let otherEnvironment = 0;
    let noCommit = 0;
    for (const traceId of search.traceIds.slice(0, MAX_BLAST_TRACES)) {
      const found = await options.openTrace(traceId, environment);
      if (found?.startEpochMs === undefined) {
        unreadable += 1;
        continue;
      }
      if (found.startEpochMs < query.startEpochMs || found.startEpochMs > query.endEpochMs) continue;
      if (found.environment === 'other') {
        otherEnvironment += 1;
        continue;
      }
      const sha = found.case.commitSha.toLowerCase();
      if (!/^[0-9a-f]{7,64}$/.test(sha)) {
        noCommit += 1;
        continue;
      }
      if (found.environment === 'unreadable') unreadableEnvironment += 1;
      else if (found.environment !== 'same') noEnvironment += 1;
      commits.push(sha);
    }
    if (unreadable > 0) {
      partial = true;
      notes.push(`${String(unreadable)} trace(s) could not be loaded and were not compared.`);
    }
    if (otherEnvironment > 0) {
      notes.push(`${String(otherEnvironment)} trace(s) of another environment were left out.`);
    }
    if (noCommit > 0) {
      partial = true;
      notes.push(`${String(noCommit)} trace(s) record no readable commit.sha and were not compared.`);
    }
    // It may be this environment, so it can still contradict the release.
    if (unreadableEnvironment > 0) {
      partial = true;
      notes.push(
        `${String(unreadableEnvironment)} trace(s) record an environment that can't be read; they were compared anyway.`,
      );
    }
    if (noEnvironment > 0) {
      notes.push(`Environment was not compared for ${String(noEnvironment)} trace(s) that record none.`);
    }
    return { commits, partial, notes };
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
      const input = {
        ...(startedAt !== undefined ? { at: startedAt } : {}),
        environment,
        deployments,
        truncated,
      };
      let atStart = evaluateDeployWindow(input);
      let telemetry: TelemetryComparison = 'not_checked';
      let telemetryNotes: string[] = [];
      if (atStart.certainty === 'Evidenced') {
        const { commitSha, deployedAt } = atStart;
        const at = Date.parse(startedAt!);
        // Traces from before this release succeeded ran something else.
        const observed = await observedCommits(
          {
            service: service.service,
            startEpochMs: Math.max(at - OBSERVE_BEFORE_MS, Date.parse(deployedAt)),
            endEpochMs: at,
          },
          environment,
        );
        telemetryNotes = observed.notes;
        const other = observed.commits.find((sha) => !sameCommit(commitSha, sha));
        if (other !== undefined) {
          telemetry = 'conflicts';
          atStart = evaluateDeployWindow({ ...input, observedCommitSha: other });
        } else if (observed.commits.length > 0) {
          telemetry = observed.partial ? 'agrees_partial' : 'agrees';
        }
      }
      return {
        deployments,
        view: {
          status: 'ok',
          truncated,
          atStart,
          telemetry,
          telemetryNotes,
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
    const capped = Number.isNaN(resolved) && now() > start + WINDOW_AFTER_MS;
    const endEpochMs = Number.isNaN(resolved) ? Math.min(now(), start + WINDOW_AFTER_MS) : resolved;

    const search = await options.findTraces({
      service: service.service,
      startEpochMs,
      endEpochMs,
      limit: MAX_BLAST_TRACES,
    });
    if (search.status !== 'ok') return search;

    const failed: { case: WorkbenchCase; entry?: EntryPoint }[] = [];
    let unloaded = 0;
    let healthy = 0;
    for (const traceId of search.traceIds.slice(0, MAX_BLAST_TRACES)) {
      const found = await options.openTrace(traceId, service.environment ?? '');
      if (found?.failed === undefined) unloaded += 1;
      else if (found.failed) {
        // The model may sit on a fallback entry; only the proven one counts.
        const entry =
          found.entry?.id === found.case.stepModel.entryPointId ? found.entry : undefined;
        failed.push({ case: found.case, ...(entry !== undefined ? { entry } : {}) });
      }
      else healthy += 1;
    }
    linked.delete(incidentId);
    linked.set(incidentId, new Set(failed.map((f) => f.case.traceId)));
    for (const key of linked.keys()) {
      if (linked.size <= MAX_REMEMBERED_INCIDENTS) break;
      linked.delete(key);
    }
    const truncated = capped || search.truncated || search.traceIds.length > MAX_BLAST_TRACES;
    const warnings = [
      `Traces of ${service.service} from ${new Date(startEpochMs).toISOString()} to ${new Date(endEpochMs).toISOString()}.`,
      ...search.warnings,
      'Groups compare evidenced steps only; traces in one group may still differ elsewhere.',
    ];
    if (capped) warnings.push('The incident is unresolved; only the first six hours were searched.');
    if (truncated) warnings.push('Not every trace may have been read, so counts are lower bounds.');
    const several = failed.filter((f) => f.case.stepModel.warnings.includes(SEVERAL_REQUESTS)).length;
    if (several > 0) {
      warnings.push(`${String(several)} failed trace(s) hold more than one request for the same entry point, so none is grouped.`);
    }
    if (healthy > 0) warnings.push(`${String(healthy)} trace(s) with no error span are left out.`);
    if (unloaded > 0) warnings.push(`${String(unloaded)} trace(s) could not be loaded; can't tell whether they failed.`);
    if (release.status === 'ok' && release.candidate.status === 'candidate' && failed.length > 0) {
      const sha = release.candidate.commitSha;
      const same = failed.filter((f) => sameCommit(sha, f.case.commitSha)).length;
      warnings.push(`${String(same)} of ${String(failed.length)} failed trace(s) record the candidate release's commit.`);
    }
    return {
      status: 'ok',
      truncated,
      warnings,
      journeys: findAffectedJourneys(
        options.pack?.manifest.journeys ?? [],
        failed.flatMap(({ case: c, entry }) =>
          entry === undefined ? [] : [{ traceId: c.traceId, appId: c.appId, entry }],
        ),
      ),
      ...groupBlastRadius(
        failed.map(({ case: c, entry }) => ({
          traceId: c.traceId,
          ...(c.unmapped === true || entry === undefined ? {} : { stepModel: c.stepModel }),
        })),
      ),
    };
  }

  /** Incidents whose blast radius listed this failed trace. */
  function incidentsFor(traceId: string): string[] {
    return [...linked].filter(([, ids]) => ids.has(traceId)).map(([id]) => id).sort();
  }

  return { open, blastRadius, incidentsFor };
}
