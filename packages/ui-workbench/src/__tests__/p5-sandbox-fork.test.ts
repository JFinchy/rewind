import { validateStepModel } from '@rewind/core-model';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBuiltinCases,
  createWorkbenchServer,
  getSandboxConfigForCase,
  type SandboxForkResponse,
  type WorkbenchCase,
  type WorkbenchServer,
} from '../index.js';

const FORBIDDEN_RAW_PII = [
  'engineer@repo-b.local',
  'alice@example.com',
  'Alice Example',
  'baseTrace',
  'flagArmTelemetry',
];

describe('ui-workbench P5 interactive sandbox feature flag fork', () => {
  const activeServers: WorkbenchServer[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const server = activeServers.pop();
      if (server !== undefined) {
        await server.stop();
      }
    }
  });

  async function bootServer(): Promise<WorkbenchServer> {
    const server = createWorkbenchServer({ host: '127.0.0.1', port: 0 });
    await server.start();
    activeServers.push(server);
    return server;
  }

  it.each(['imported_capture', 'live_otel', 'real_codemap'] as const)(
    'refuses to fork a %s case, even with a sandbox config',
    async (source) => {
      const sample = (await createBuiltinCases()).find((c) => c.id === 'repo-b-memory-route')!;
      const server = createWorkbenchServer({
        host: '127.0.0.1',
        port: 0,
        initialCases: [{ ...sample, id: 'recorded', source }],
        sandboxConfigs: { recorded: getSandboxConfigForCase(sample)! },
      });
      await server.start();
      activeServers.push(server);
      const res = await fetch(
        `${server.url()}/api/cases/recorded/sandbox-fork?flag=localModeOnly&value=false`,
      );
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain('sandbox_mock');
    },
  );

  it('forks repo-b-memory-route with localModeOnly=false, flips evidence & untakenArms, and exposes zero PII or baseTrace', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const caseRes = await fetch(`${base}/api/cases/repo-b-memory-route`);
    expect(caseRes.status).toBe(200);
    const caseRawText = await caseRes.text();
    for (const marker of FORBIDDEN_RAW_PII) {
      expect(caseRawText).not.toContain(marker);
    }
    const caseData = JSON.parse(caseRawText) as { case: WorkbenchCase };
    expect(caseData.case.sandboxFlags).toEqual([
      {
        flagKey: 'localModeOnly',
        value: 'true',
        defaultValue: 'true',
        overridden: false,
      },
    ]);

    const forkRes = await fetch(
      `${base}/api/cases/repo-b-memory-route/sandbox-fork?flag=localModeOnly&value=false`,
    );
    expect(forkRes.status).toBe(200);
    const forkRawText = await forkRes.text();
    for (const marker of FORBIDDEN_RAW_PII) {
      expect(forkRawText).not.toContain(marker);
    }

    const forkJson = JSON.parse(forkRawText) as SandboxForkResponse;
    expect(forkJson.mode).toBe('sandbox_mock');
    expect(forkJson.flagStates).toEqual([
      {
        flagKey: 'localModeOnly',
        value: 'false',
        defaultValue: 'true',
        overridden: true,
      },
    ]);

    const validation = validateStepModel(forkJson.stepModel);
    expect(validation.ok).toBe(true);
    expect(forkJson.flippedFromBase.newlyEvidencedStepIds.length).toBeGreaterThan(0);

    const remoteFallbackLogStep = forkJson.stepModel.steps.find(
      (step) =>
        step.kind === 'log' &&
        (step.symbol.includes('memory.remote.fallback') ||
          step.boundaryEdges.some((edge) =>
            edge.staticKey?.includes('memory.remote.fallback'),
          )),
    );
    expect(remoteFallbackLogStep).toBeDefined();
    expect(remoteFallbackLogStep?.certainty).toBe('Evidenced');

    const allUntakenArms = forkJson.stepModel.steps.flatMap(
      (step) => step.untakenArms,
    );
    const hasLocalCompleteInUntaken = allUntakenArms.some(
      (arm) =>
        arm.label.includes('then') ||
        arm.flipCondition.includes('localModeOnly === true') ||
        arm.reason.includes('memory.query.complete'),
    );
    expect(hasLocalCompleteInUntaken).toBe(true);
  });

  it('supports resetting via empty overrides and validates flag parameters cleanly', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const resetRes = await fetch(
      `${base}/api/cases/repo-b-memory-route/sandbox-fork`,
    );
    expect(resetRes.status).toBe(200);
    const resetJson = (await resetRes.json()) as SandboxForkResponse;
    expect(resetJson.mode).toBe('sandbox_mock');
    expect(resetJson.flagStates).toEqual([
      {
        flagKey: 'localModeOnly',
        value: 'true',
        defaultValue: 'true',
        overridden: false,
      },
    ]);

    const unknownFlagRes = await fetch(
      `${base}/api/cases/repo-b-memory-route/sandbox-fork?flag=unknownFlag&value=false`,
    );
    expect(unknownFlagRes.status).toBe(400);

    const emptyFlagRes = await fetch(
      `${base}/api/cases/repo-b-memory-route/sandbox-fork?flag=&value=false`,
    );
    expect(emptyFlagRes.status).toBe(400);

    const noConfigRes = await fetch(
      `${base}/api/cases/repo-a-send-message/sandbox-fork?flag=localModeOnly&value=false`,
    );
    expect(noConfigRes.status).toBe(404);
  });

  it('refuses revealed=true with 403 and POST mutations with 405 on sandbox-fork', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const revealedRes = await fetch(
      `${base}/api/cases/repo-b-memory-route/sandbox-fork?flag=localModeOnly&value=false&revealed=true`,
    );
    expect(revealedRes.status).toBe(403);

    const unmaskedRes = await fetch(
      `${base}/api/cases/repo-b-memory-route/sandbox-fork?flag=localModeOnly&value=false&unmasked=true`,
    );
    expect(unmaskedRes.status).toBe(403);

    const postRes = await fetch(
      `${base}/api/cases/repo-b-memory-route/sandbox-fork?flag=localModeOnly&value=false`,
      { method: 'POST' },
    );
    expect(postRes.status).toBe(405);

    // Case/encoded/truthy variants of revealed/unmasked must all return 403
    for (const qs of [
      '?REVEALED=%74rue',
      '?%52EVEALED=true',
      '?revealed=1',
      '?revealed=true%20',
      '?unmasked=yes',
    ]) {
      const res = await fetch(
        `${base}/api/cases/repo-b-memory-route/sandbox-fork${qs}`,
      );
      expect(res.status).toBe(403);
    }
  });

  it('explains sandbox-forked nodes via nodeId even when stepId differs from base, and scopes WeakMap sandbox configs per instance', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const forkRes = await fetch(
      `${base}/api/cases/repo-b-memory-route/sandbox-fork?flag=localModeOnly&value=false`,
    );
    expect(forkRes.status).toBe(200);
    const forkJson = (await forkRes.json()) as SandboxForkResponse;
    const remoteStep = forkJson.stepModel.steps.find(
      (s) =>
        s.kind === 'log' &&
        (s.symbol.includes('memory.remote.fallback') ||
          s.boundaryEdges.some((edge) =>
            edge.staticKey?.includes('memory.remote.fallback'),
          )),
    );
    expect(remoteStep).toBeDefined();

    const explainRes = await fetch(
      `${base}/api/explain?caseId=repo-b-memory-route&stepId=${encodeURIComponent(remoteStep!.stepId)}&nodeId=${encodeURIComponent(remoteStep!.nodeId)}`,
    );
    expect(explainRes.status).toBe(200);
    const explainJson = (await explainRes.json()) as {
      explanation: {
        stepId: string;
        symbol: string;
        summary: string;
        traceBytesRead: number;
      };
    };
    expect(explainJson.explanation.stepId).toBe(remoteStep!.stepId);
    expect(explainJson.explanation.symbol).toBe(remoteStep!.symbol);
    expect(explainJson.explanation.summary).toContain(remoteStep!.symbol);
    expect(explainJson.explanation.traceBytesRead).toBe(0);

    // Second server with a custom case sharing the same ID must NOT inherit builtin SandboxCaseConfig
    const baseCaseRes = await fetch(`${base}/api/cases/repo-b-memory-route`);
    const { case: builtinCase } = (await baseCaseRes.json()) as {
      case: WorkbenchCase;
    };
    const { sandboxFlags: _omitted, ...clonedCustomCase } = builtinCase;
    const isolatedServer = createWorkbenchServer({
      host: '127.0.0.1',
      port: 0,
      initialCases: [clonedCustomCase],
    });
    await isolatedServer.start();
    activeServers.push(isolatedServer);

    const isolatedFork = await fetch(
      `${isolatedServer.url()}/api/cases/repo-b-memory-route/sandbox-fork?flag=localModeOnly&value=false`,
    );
    expect(isolatedFork.status).toBe(404);
  });
});
