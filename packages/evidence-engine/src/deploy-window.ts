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

  const releases = input.deployments.filter((d) => d.environment === input.environment);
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
  const from = instant(found.deployedAt);
  // A release requested after this one may already be serving, finished or not.
  const overtaken = releases.some((d) => {
    if (d.commitSha === found.commitSha) return false;
    const requested = instant(d.startedAt);
    return Number.isNaN(requested) || (requested > from && requested < at);
  });
  if (overtaken) {
    return cantTell('Another release was under way or cannot be placed in time.');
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
    reason: 'The release record shows this commit as live at this time.',
  };
}
