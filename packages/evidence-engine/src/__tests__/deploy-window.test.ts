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
    for (const key of ['commitSha', 'environment', 'deployedAt', 'verifiedAt'] as const) {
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
});
