/**
 * R8: which commit the release record shows as live at one instant.
 *
 * Evidenced only inside [deployedAt, verifiedAt] of a complete record. It states
 * what the release record covers, not which process served any one request.
 */
import type { Certainty, DeploymentRecord } from '@rewind/core-model';

export const DEPLOY_WINDOW_RULE_ID = 'R8_DEPLOY_WINDOW' as const;

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export interface DeployWindowInput {
  /** The instant asked about. */
  readonly at?: string;
  readonly environment: string;
  readonly deployments: readonly DeploymentRecord[];
  /** True when some releases or statuses were not read; one could be a rival. */
  readonly truncated?: boolean;
  /** Commit recorded by telemetry at that instant, if any. A conflict voids the rule. */
  readonly observedCommitSha?: string;
}

export type DeployWindowResult =
  | {
      readonly certainty: Extract<Certainty, 'Evidenced'>;
      readonly ruleId: typeof DEPLOY_WINDOW_RULE_ID;
      readonly commitSha: string;
      readonly deploymentId: string;
      readonly deployedAt: string;
      readonly verifiedAt: string;
      readonly reason: string;
    }
  | {
      readonly certainty: Extract<Certainty, "Can't tell">;
      readonly ruleId: typeof DEPLOY_WINDOW_RULE_ID;
      readonly reason: string;
    };

function instant(value: string | undefined): number {
  return value !== undefined && ISO_RE.test(value) ? Date.parse(value) : Number.NaN;
}

function cantTell(reason: string): DeployWindowResult {
  return { certainty: "Can't tell", ruleId: DEPLOY_WINDOW_RULE_ID, reason };
}

export function evaluateDeployWindow(input: DeployWindowInput): DeployWindowResult {
  const at = instant(input.at);
  if (Number.isNaN(at)) return cantTell('There is no readable time to ask about.');
  if (input.environment === '') return cantTell('No environment is declared.');

  if (input.truncated === true) {
    return cantTell('The release history was not read completely; an unread release could overlap.');
  }

  const environment = input.environment.toLowerCase();
  const releases = input.deployments.filter((d) => d.environment?.toLowerCase() === environment);
  const inside = releases.filter(
    (d) => instant(d.deployedAt) <= at && at <= instant(d.verifiedAt),
  );
  if (inside.length === 0) {
    return cantTell('No release window in this environment covers this time.');
  }
  if (inside.some((d) => !COMMIT_SHA_RE.test(d.commitSha))) {
    return cantTell('The release covering this time records no full commit id.');
  }
  if (new Set(inside.map((d) => d.commitSha)).size > 1) {
    return cantTell('Releases of different commits cover this time.');
  }
  const found = inside[0]!;
  const from = Math.min(...inside.map((d) => instant(d.deployedAt)));
  const rolloutFrom = Math.min(...inside.map((d) => instant(d.startedAt)));
  if (inside.some((d) => Number.isNaN(instant(d.startedAt)))) {
    return cantTell('The release covering this time has no readable request time.');
  }
  // Releases finish out of order, and an old one can succeed again.
  for (const other of releases) {
    if (other.commitSha === found.commitSha) continue;
    const requested = instant(other.startedAt);
    if (Number.isNaN(requested)) return cantTell('Another release cannot be placed in time.');
    if (requested > at) continue;
    if (requested > from && requested < at) {
      return cantTell('A release of another commit was under way.');
    }
    const succeeded = other.succeededAt?.map(instant);
    const failed = other.failedAt?.map(instant);
    const progress = other.progressAt?.map(instant);
    if (
      succeeded === undefined ||
      failed === undefined ||
      progress === undefined ||
      [...succeeded, ...failed, ...progress].some(Number.isNaN)
    ) {
      return cantTell("Another release's status times could not all be read.");
    }
    // It may have rolled out in part over the release that was under way.
    if (failed.some((t) => t >= rolloutFrom && t <= from)) {
      return cantTell('A release of another commit failed while this one was rolling out.');
    }
    const finished = [...succeeded, ...failed];
    if ([...finished, ...progress].some((t) => t >= from && t <= at)) {
      return cantTell('A release of another commit was active after this one succeeded.');
    }
    // Unfinished when this one succeeded: it may have rolled out over it.
    const lastFinished = Math.max(...finished.filter((t) => t < from));
    const lastProgress = Math.max(...progress.filter((t) => t < from));
    if (lastFinished === -Infinity || lastProgress > lastFinished) {
      return cantTell('A release of another commit had not finished when this one succeeded.');
    }
  }
  if (input.observedCommitSha !== undefined && input.observedCommitSha !== found.commitSha) {
    return cantTell('Telemetry records a different commit from the release record.');
  }
  return {
    certainty: 'Evidenced',
    ruleId: DEPLOY_WINDOW_RULE_ID,
    commitSha: found.commitSha,
    deploymentId: found.deploymentId,
    deployedAt: found.deployedAt!,
    verifiedAt: found.verifiedAt!,
    reason: 'Among the releases that were read, this commit is the one recorded as live at this time.',
  };
}
