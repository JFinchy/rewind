import { describe, expect, it } from 'vitest';
import {
  findBadDeployCandidate,
  groupBlastRadius,
  validateDomainPackManifest,
  type DeploymentRecord,
  type StepModel,
} from '../index.js';

function model(entryPointId: string, steps: readonly [string, 'Evidenced' | 'Inferred'][]) {
  return {
    entryPointId,
    steps: steps.map(([nodeId, certainty]) => ({ nodeId, symbol: nodeId, certainty })),
  } as unknown as StepModel;
}

function release(id: string, deployedAt: string): DeploymentRecord {
  return {
    deploymentId: id,
    commitSha: id.repeat(40).slice(0, 40),
    environment: 'production',
    startedAt: deployedAt,
    deployedAt,
  };
}

describe('groupBlastRadius', () => {
  it('groups by entry point and evidenced path only', () => {
    const result = groupBlastRadius([
      { traceId: 't2', stepModel: model('e1', [['a', 'Evidenced'], ['x', 'Inferred']]) },
      { traceId: 't1', stepModel: model('e1', [['a', 'Evidenced'], ['y', 'Inferred']]) },
      { traceId: 't3', stepModel: model('e2', [['a', 'Evidenced']]) },
      { traceId: 't4', stepModel: model('e1', [['a', 'Inferred']]) },
      { traceId: 't5' },
    ]);
    expect(result.groups.map((g) => [g.entryPointId, g.traceIds])).toEqual([
      ['e1', ['t1', 't2']],
      ['e2', ['t3']],
    ]);
    expect(result.unexplainedTraceIds).toEqual(['t4', 't5']);
  });
});

describe('findBadDeployCandidate', () => {
  const deployments = [release('a', '2026-01-01T10:00:00Z'), release('b', '2026-01-01T11:00:00Z')];

  it('names the last release before the start as a candidate', () => {
    const found = findBadDeployCandidate({
      incidentStartedAt: '2026-01-01T11:30:00Z',
      deployments,
      truncated: false,
    });
    expect(found).toMatchObject({ status: 'candidate', deploymentId: 'b', minutesBeforeStart: 30 });
    expect(JSON.stringify(found)).toContain('does not make it the cause');
  });

  it("can't tell without a start time or an earlier release", () => {
    for (const incidentStartedAt of [undefined, 'soon', '2026-01-01T09:00:00Z']) {
      const found = findBadDeployCandidate({
        ...(incidentStartedAt !== undefined ? { incidentStartedAt } : {}),
        deployments,
        truncated: true,
      });
      expect(found.status).toBe('cant_tell');
    }
  });
});

describe('incident service map', () => {
  const manifest = {
    schemaVersion: '1.0.0',
    packId: 'p',
    subjectType: 'customer',
    identifierKinds: [{ kind: 'k', label: 'K', sensitive: false, exactPattern: '^K-1$' }],
  };

  it('accepts plain names and refuses anything that could alter a URL', () => {
    const service = { incidentServiceId: 'S1', service: 'web', repository: 'org/web' };
    expect(validateDomainPackManifest({ ...manifest, incidentServices: [service] }).ok).toBe(true);
    for (const bad of [
      { ...service, repository: '../../user' },
      { ...service, service: 'a b' },
      { ...service, environment: 'x&y=1' },
      { ...service, extra: true },
    ]) {
      expect(validateDomainPackManifest({ ...manifest, incidentServices: [bad] }).ok).toBe(false);
    }
  });
});
