import { describe, expect, it } from 'vitest';
import type { DeploymentRecord } from '@rewind/core-model';
import { evaluateDeployWindow, type DeployWindowInput } from '../deploy-window.js';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const record: DeploymentRecord = {
  deploymentId: '1',
  commitSha: SHA,
  environment: 'production',
  startedAt: '2026-01-01T09:55:00Z',
  deployedAt: '2026-01-01T10:00:00Z',
  succeededAt: ['2026-01-01T10:00:00Z'],
  verifiedAt: '2026-01-01T12:00:00Z',
};
const base: DeployWindowInput = {
  at: '2026-01-01T11:00:00Z',
  environment: 'production',
  deployments: [record],
};

function certainty(input: DeployWindowInput): string {
  return evaluateDeployWindow(input).certainty;
}

/** The record with one field replaced, or removed when `value` is undefined. */
function altered(key: keyof DeploymentRecord, value: string | undefined): DeployWindowInput {
  const copy: Record<string, unknown> = { ...record };
  if (value === undefined) delete copy[key];
  else copy[key] = value;
  return { ...base, deployments: [copy as unknown as DeploymentRecord] };
}

describe('R8_DEPLOY_WINDOW', () => {
  it('is Evidenced inside the window, both ends included', () => {
    for (const at of [record.deployedAt!, base.at!, record.verifiedAt!]) {
      expect(evaluateDeployWindow({ ...base, at })).toMatchObject({
        certainty: 'Evidenced',
        commitSha: SHA,
      });
    }
  });

  it("is Can't tell outside the window", () => {
    expect(certainty({ ...base, at: '2026-01-01T09:59:59Z' })).toBe("Can't tell");
    expect(certainty({ ...base, at: '2026-01-01T12:00:01Z' })).toBe("Can't tell");
  });

  it("removal twins: Can't tell without any deciding datum", () => {
    for (const key of ['commitSha', 'environment', 'startedAt', 'deployedAt', 'verifiedAt'] as const) {
      expect(certainty(altered(key, undefined)), key).toBe("Can't tell");
    }
    const { at: _at, ...noTime } = base;
    expect(certainty(noTime)).toBe("Can't tell");
    expect(certainty({ ...base, deployments: [] })).toBe("Can't tell");
  });

  it("corruption twins: Can't tell when a deciding datum is corrupt", () => {
    expect(certainty(altered('commitSha', 'main'))).toBe("Can't tell");
    expect(certainty(altered('environment', 'staging'))).toBe("Can't tell");
    expect(certainty(altered('deployedAt', 'yesterday'))).toBe("Can't tell");
    expect(certainty(altered('verifiedAt', '2026-01-01'))).toBe("Can't tell");
    expect(certainty(altered('verifiedAt', '2026-01-01T09:00:00Z'))).toBe("Can't tell");
    expect(certainty({ ...base, at: '11 o clock' })).toBe("Can't tell");
    expect(certainty({ ...base, environment: '' })).toBe("Can't tell");
  });

  it("is Can't tell when releases or telemetry conflict", () => {
    const rival = { ...record, deploymentId: '2', commitSha: OTHER };
    expect(certainty({ ...base, deployments: [record, rival] })).toBe("Can't tell");
    const pending: DeploymentRecord = {
      deploymentId: '3',
      commitSha: OTHER,
      environment: 'production',
      startedAt: '2026-01-01T10:30:00Z',
    };
    expect(certainty({ ...base, deployments: [record, pending] })).toBe("Can't tell");
    expect(certainty({ ...base, observedCommitSha: OTHER })).toBe("Can't tell");
    expect(certainty({ ...base, observedCommitSha: SHA })).toBe('Evidenced');
  });

  const release = (
    id: string,
    commitSha: string,
    startedAt: string,
    succeededAt: readonly string[],
    verifiedAt: string,
  ): DeploymentRecord => ({
    deploymentId: id,
    commitSha,
    environment: 'production',
    startedAt: `2026-01-01T${startedAt}:00Z`,
    succeededAt: succeededAt.map((t) => `2026-01-01T${t}:00Z`),
    failedAt: [],
    progressAt: [],
    ...(succeededAt[0] !== undefined ? { deployedAt: `2026-01-01T${succeededAt[0]}:00Z` } : {}),
    verifiedAt: `2026-01-01T${verifiedAt}:00Z`,
  });

  it("is Can't tell when a release requested earlier finished later", () => {
    const slow = release('A', OTHER, '09:00', ['10:30'], '10:00');
    const fast = release('B', SHA, '10:00', ['10:10'], '12:00');
    expect(certainty({ ...base, deployments: [fast, slow] })).toBe("Can't tell");
    expect(certainty({ ...base, at: '2026-01-01T10:20:00Z', deployments: [fast, slow] })).toBe("Can't tell");
  });

  it("is Can't tell when an older release succeeds again later", () => {
    const again = release('A', OTHER, '09:00', ['09:10', '10:30'], '10:00');
    const newer = release('B', SHA, '10:00', ['10:10'], '12:00');
    expect(certainty({ ...base, deployments: [newer, again] })).toBe("Can't tell");
  });

  it("removal and corruption twins for a rival release's times", () => {
    const rival = release('A', OTHER, '09:00', ['09:10'], '09:55');
    const good = { ...record, startedAt: '2026-01-01T09:55:00Z' };
    const ask = (changes: Record<string, unknown>) => {
      const altered: Record<string, unknown> = { ...rival, ...changes };
      for (const key of Object.keys(altered)) if (altered[key] === undefined) delete altered[key];
      return certainty({ ...base, deployments: [good, altered as unknown as DeploymentRecord] });
    };
    expect(ask({})).toBe('Evidenced');
    expect(ask({ startedAt: undefined })).toBe("Can't tell");
    expect(ask({ startedAt: 'earlier' })).toBe("Can't tell");
    expect(ask({ succeededAt: undefined })).toBe("Can't tell");
    expect(ask({ succeededAt: ['later'] })).toBe("Can't tell");
  });

  const at = (t: string) => `2026-01-01T${t}:00Z`;
  const winner = release('B', SHA, '10:00', ['10:10'], '12:00');
  /** A rival requested before the winner, with the given status times. */
  const rival = (changes: Partial<DeploymentRecord>): DeploymentRecord => ({
    ...release('A', OTHER, '09:00', [], '09:00'),
    ...changes,
  });
  const against = (changes: Partial<DeploymentRecord>) =>
    certainty({ ...base, deployments: [winner, rival(changes)] });

  it("is Can't tell while an earlier requested release is still in progress", () => {
    expect(against({ progressAt: [at('09:05')] })).toBe("Can't tell");
    expect(against({})).toBe("Can't tell");
    expect(against({ progressAt: [at('09:05')], succeededAt: [at('11:30')] })).toBe("Can't tell");
    // Settled, then started again and not finished.
    expect(against({ succeededAt: [at('09:10')], progressAt: [at('09:50')] })).toBe("Can't tell");
  });

  it("is Can't tell when a rival failed inside the window, a possible partial rollout", () => {
    expect(against({ progressAt: [at('09:05')], failedAt: [at('10:30')] })).toBe("Can't tell");
  });

  it('removal and corruption twins for a rival failure and progress times', () => {
    const settled = { progressAt: [at('09:05')], failedAt: [at('09:30')] };
    expect(against(settled)).toBe('Evidenced');
    expect(against({ ...settled, failedAt: [] })).toBe("Can't tell");
    for (const key of ['failedAt', 'progressAt'] as const) {
      const removed: Record<string, unknown> = { ...rival(settled) };
      delete removed[key];
      expect(
        certainty({ ...base, deployments: [winner, removed as unknown as DeploymentRecord] }),
        key,
      ).toBe("Can't tell");
      expect(against({ ...settled, [key]: ['soon'] }), key).toBe("Can't tell");
    }
  });

  it("says it covers only the releases read, and can't tell from a truncated list", () => {
    const answer = evaluateDeployWindow(base);
    expect(answer.reason).toContain('releases that were read');
    expect(certainty({ ...base, truncated: true })).toBe("Can't tell");
  });
});

describe('R8_DEPLOY_WINDOW: a rival failing during the rollout', () => {
  // Requested before the winner, and failed between its request and success.
  const rival: DeploymentRecord = {
    deploymentId: '0',
    commitSha: OTHER,
    environment: 'production',
    startedAt: '2026-01-01T09:00:00Z',
    succeededAt: [],
    failedAt: ['2026-01-01T09:57:00Z'],
    progressAt: [],
  };
  const withRival = (change: Partial<Record<keyof DeploymentRecord, unknown>>): DeployWindowInput => ({
    ...base,
    deployments: [record, { ...rival, ...change } as DeploymentRecord],
  });

  it("is Can't tell", () => {
    expect(certainty(withRival({}))).toBe("Can't tell");
  });

  it('stays Evidenced when the rival failed before the winner was requested', () => {
    expect(certainty(withRival({ failedAt: ['2026-01-01T09:30:00Z'] }))).toBe('Evidenced');
  });

  it("removal twins: Can't tell without the failure times or the winner's request time", () => {
    expect(certainty(withRival({ failedAt: undefined }))).toBe("Can't tell");
    expect(certainty({ ...withRival({}), deployments: [altered('startedAt', undefined).deployments[0]!, rival] })).toBe("Can't tell");
  });

  it("corruption twins: Can't tell when either is corrupt", () => {
    expect(certainty(withRival({ failedAt: ['soon'] }))).toBe("Can't tell");
    expect(certainty({ ...base, deployments: [altered('startedAt', 'soon').deployments[0]!, rival] })).toBe("Can't tell");
  });

  it('matches the environment without regard to case, rivals included', () => {
    expect(certainty({ ...base, environment: 'Production' })).toBe('Evidenced');
    expect(certainty(withRival({ environment: 'PRODUCTION' }))).toBe("Can't tell");
  });
});
