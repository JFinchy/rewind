import type { JourneyDefinition } from './journeys.js';
import type { MaskedField } from './masking.js';
import type { StepModel } from './step-model.js';
import type { CodeMap } from './code-map.js';

/** Whether one part of an incident answer is all of it. */
export const SECTION_COMPLETENESS = ['complete', 'truncated', 'unavailable'] as const;

/** `unavailable` is deliberately distinct from an empty `complete` list. */
export type SectionCompleteness = (typeof SECTION_COMPLETENESS)[number];

/** Lifecycle of an incident. Anything unrecognized is `unknown`. */
export const INCIDENT_STATUSES = ['triggered', 'acknowledged', 'resolved', 'unknown'] as const;

export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

/** How one service of the incident source maps onto code and releases. */
export interface IncidentServiceDeclaration {
  /** The incident source's id for the service. */
  readonly incidentServiceId: string;
  /** Service name as it appears in telemetry. */
  readonly service: string;
  /** Repository that releases it, such as `owner/name`. */
  readonly repository?: string;
  /** Release environment it runs in. */
  readonly environment?: string;
}

/** Raw alert. Free text may carry personal data. */
export interface RawIncidentAlert {
  readonly id: string;
  readonly createdAt?: string;
  readonly status?: string;
  readonly severity?: string;
  readonly summary?: string;
  readonly body?: unknown;
}

/** Raw timeline entry of an incident. */
export interface RawIncidentLogEntry {
  readonly type?: string;
  readonly at?: string;
  readonly summary?: string;
}

/** Raw change event related to an incident. */
export interface RawIncidentChange {
  readonly at?: string;
  readonly summary?: string;
}

/** One section of a raw incident, with how much of it was read. */
export interface RawIncidentSection<T> {
  readonly completeness: SectionCompleteness;
  readonly items: readonly T[];
}

/** Raw incident. Held only long enough to be masked. */
export interface RawIncident {
  readonly id: string;
  readonly title?: string;
  readonly status?: string;
  readonly urgency?: string;
  readonly serviceId?: string;
  readonly createdAt?: string;
  readonly resolvedAt?: string;
  readonly alerts: RawIncidentSection<RawIncidentAlert>;
  readonly logEntries: RawIncidentSection<RawIncidentLogEntry>;
  readonly changes: RawIncidentSection<RawIncidentChange>;
}

export type RawIncidentResult =
  | { readonly status: 'found'; readonly incident: RawIncident }
  | { readonly status: 'not_found' };

/** Port: reads incidents. A failed request throws. */
export interface IncidentAdapter {
  /** The incident id in a URL on the expected host, or `undefined` for anything else. */
  parseIncidentUrl(url: string): string | undefined;
  fetchIncident(incidentId: string): Promise<RawIncidentResult>;
}

/** An alert after masking. */
export interface IncidentAlert {
  readonly alertId: string;
  readonly createdAt?: string;
  readonly status: string;
  readonly severity: string;
  readonly summary: MaskedField;
  readonly body: MaskedField;
}

/** A timeline or change entry after masking. */
export interface IncidentEvent {
  readonly kind: string;
  readonly at?: string;
  readonly summary: MaskedField;
}

/** An incident after masking. Free text is never in cleartext. */
export interface IncidentRecord {
  readonly incidentId: string;
  readonly status: IncidentStatus;
  readonly urgency: string;
  readonly startedAt?: string;
  readonly resolvedAt?: string;
  readonly title: MaskedField;
  readonly alerts: readonly IncidentAlert[];
  readonly timeline: readonly IncidentEvent[];
  readonly changes: readonly IncidentEvent[];
  readonly sections: {
    readonly alerts: SectionCompleteness;
    readonly timeline: SectionCompleteness;
    readonly changes: SectionCompleteness;
  };
}

/** One release of a commit to an environment. */
export interface DeploymentRecord {
  readonly deploymentId: string;
  readonly commitSha: string;
  readonly environment: string;
  /** When the release was requested; a later one ends the window before it. */
  readonly startedAt: string;
  /** First time the source says it succeeded. Absent means none was read. */
  readonly deployedAt?: string;
  /**
   * Every time it succeeded, which may be long after it was requested. Absent
   * means the history could not be read completely.
   */
  readonly succeededAt?: readonly string[];
  /** Every time it failed; it may have rolled out in part. Absent means unread. */
  readonly failedAt?: readonly string[];
  /** Every time it was reported as not finished yet. Absent means unread. */
  readonly progressAt?: readonly string[];
  /** Latest time the source supports that it was still the live release. */
  readonly verifiedAt?: string;
}

export type DeploysResult =
  | {
      readonly status: 'ok';
      readonly deployments: readonly DeploymentRecord[];
      /** True when older releases exist that were not read. */
      readonly truncated: boolean;
    }
  | { readonly status: 'unsupported'; readonly reason: string };

export interface DeploysQuery {
  readonly repository: string;
  readonly environment: string;
}

/** Port: lists releases. A failed request throws. */
export interface DeploysAdapter {
  listDeployments(query: DeploysQuery): Promise<DeploysResult>;
}

/** One trace of an incident, as far as it could be explained. */
export interface BlastRadiusTrace {
  readonly traceId: string;
  /** Absent when no code map matches the trace's commit. */
  readonly stepModel?: StepModel;
}

/** Traces that share an entry point and an evidenced branch path. */
export interface BlastRadiusGroup {
  readonly entryPointId: string;
  /** Symbols of the evidenced steps, in order. */
  readonly path: readonly string[];
  readonly traceIds: readonly string[];
}

export interface BlastRadius {
  readonly groups: readonly BlastRadiusGroup[];
  /** Traces with no code map or no evidenced step: can't tell where they went. */
  readonly unexplainedTraceIds: readonly string[];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Group traces by (entry point, branch path signature). Only `Evidenced` steps
 * form the signature, so a group never rests on an inferred branch.
 */
export function groupBlastRadius(traces: readonly BlastRadiusTrace[]): BlastRadius {
  const groups = new Map<string, { entryPointId: string; path: string[]; traceIds: string[] }>();
  const unexplained: string[] = [];
  for (const trace of traces) {
    const evidenced = trace.stepModel?.steps.filter((s) => s.certainty === 'Evidenced') ?? [];
    if (trace.stepModel === undefined || evidenced.length === 0) {
      unexplained.push(trace.traceId);
      continue;
    }
    const { entryPointId } = trace.stepModel;
    const key = JSON.stringify([entryPointId, evidenced.map((s) => s.nodeId)]);
    let group = groups.get(key);
    if (group === undefined) {
      group = { entryPointId, path: evidenced.map((s) => s.symbol), traceIds: [] };
      groups.set(key, group);
    }
    group.traceIds.push(trace.traceId);
  }
  const sorted = [...groups.entries()]
    .sort(([ak, a], [bk, b]) => b.traceIds.length - a.traceIds.length || compare(ak, bk))
    .map(([, g]) => ({ ...g, traceIds: [...g.traceIds].sort(compare) }));
  return { groups: sorted, unexplainedTraceIds: unexplained.sort(compare) };
}

/** A release worth checking first. It is never a statement of cause. */
export type BadDeployCandidate =
  | {
      readonly status: 'candidate';
      readonly deploymentId: string;
      readonly commitSha: string;
      readonly deployedAt: string;
      readonly minutesBeforeStart: number;
      readonly warnings: readonly string[];
    }
  | { readonly status: 'cant_tell'; readonly reason: string };

/** The last release that succeeded at or before the incident started. */
export function findBadDeployCandidate(input: {
  readonly incidentStartedAt?: string;
  readonly deployments: readonly DeploymentRecord[];
  readonly truncated: boolean;
}): BadDeployCandidate {
  const start = Date.parse(input.incidentStartedAt ?? '');
  if (Number.isNaN(start)) {
    return { status: 'cant_tell', reason: 'The incident has no readable start time.' };
  }
  const unread = input.deployments.some(
    (d) => !(Date.parse(d.startedAt) > start) && d.succeededAt === undefined,
  );
  if (unread) {
    return {
      status: 'cant_tell',
      reason: 'The success history of a release could not be read completely.',
    };
  }
  let best: { record: DeploymentRecord; at: number; time: string } | undefined;
  for (const record of input.deployments) {
    for (const time of record.succeededAt ?? []) {
      const at = Date.parse(time);
      if (Number.isNaN(at) || at > start) continue;
      if (best === undefined || at > best.at) best = { record, at, time };
    }
  }
  if (best === undefined) {
    return {
      status: 'cant_tell',
      reason: input.truncated
        ? 'No release before the start is in the part of the release list that was read.'
        : 'No successful release before the incident start is recorded.',
    };
  }
  const warnings = ['A candidate only: being released before the start does not make it the cause.'];
  if (!(Date.parse(best.record.verifiedAt ?? '') >= start)) {
    warnings.push(
      'The release record does not show it still live: its window ended before the incident started.',
    );
  }
  const unfinished = input.deployments.some((d) => {
    const requested = Date.parse(d.startedAt);
    const done = Date.parse(d.deployedAt ?? '');
    return requested > best.at && requested <= start && !(done <= start);
  });
  if (unfinished) {
    warnings.push('A newer release was requested before the start and had not succeeded by then.');
  }
  return {
    status: 'candidate',
    deploymentId: best.record.deploymentId,
    commitSha: best.record.commitSha,
    deployedAt: best.time,
    minutesBeforeStart: Math.floor((start - best.at) / 60_000),
    warnings,
  };
}

/** A declared journey with a step that some of these traces entered. */
export interface AffectedJourney {
  readonly journeyId: string;
  readonly label: string;
  readonly steps: readonly {
    readonly stepId: string;
    readonly label: string;
    readonly traceIds: readonly string[];
  }[];
}

/**
 * Journeys that declare an entry point these traces ran. Only an `Evidenced`
 * entry step counts: a fallback or ambiguous entry names no journey. It says
 * where the traces entered, not that any subject's journey failed.
 */
export function findAffectedJourneys(
  journeys: readonly JourneyDefinition[],
  traces: readonly {
    readonly traceId: string;
    readonly appId: string;
    readonly codeMap: CodeMap;
    readonly stepModel: StepModel;
  }[],
): readonly AffectedJourney[] {
  const entered = traces.flatMap((t) => {
    const step = t.stepModel.steps[0];
    const entry = t.codeMap.entryPoints.find((ep) => ep.id === t.stepModel.entryPointId);
    return step?.certainty === 'Evidenced' && entry !== undefined ? [{ ...t, entry }] : [];
  });
  return journeys.flatMap((journey) => {
    const steps = journey.steps.flatMap((step) => {
      const traceIds = entered
        .filter(
          (t) =>
            (journey.appId === undefined || t.appId === journey.appId) &&
            t.entry.kind === step.entryKind &&
            (t.entry.label === step.entry || t.entry.symbol === step.entry),
        )
        .map((t) => t.traceId)
        .sort(compare);
      return traceIds.length > 0 ? [{ stepId: step.id, label: step.label, traceIds }] : [];
    });
    return steps.length > 0 ? [{ journeyId: journey.id, label: journey.label, steps }] : [];
  });
}
