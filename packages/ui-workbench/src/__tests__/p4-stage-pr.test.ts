import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateVisualStage } from '@rewind/core-model';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPrReviewModel,
  buildVisualStageForCase,
  createBuiltinCases,
  createWorkbenchServer,
  type PrReviewResponse,
  type VisualStageResponse,
  type WorkbenchCase,
  type WorkbenchServer,
} from '../index.js';

const FORBIDDEN_RAW_PII_MARKERS = [
  'alice@example.com',
  'Alice Example',
  'secret-bearer-token',
  'sk_live_',
  '4111-1111',
];

describe('P4 synchronized Visual Stage & PR Review backend', () => {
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

  it('serves validated /api/cases/:id/stage with all 3 modes and direct_ui_boundary vs shared_server_step bindings', async () => {
    const srv = await bootServer();
    const base = srv.url();

    for (const caseId of [
      'portfolio-send-message',
      'better-eng-memory-route',
    ] as const) {
      const res = await fetch(`${base}/api/cases/${caseId}/stage`);
      expect(res.status).toBe(200);
      const rawText = await res.text();
      for (const marker of FORBIDDEN_RAW_PII_MARKERS) {
        expect(rawText).not.toContain(marker);
      }

      const payload = JSON.parse(rawText) as VisualStageResponse;
      const validation = validateVisualStage(payload.visualStage);
      expect(validation.ok).toBe(true);
      expect(payload.visualStage.availableModes).toEqual([
        'architecture',
        'ui_verification',
        'state_machine',
      ]);
      expect(payload.visualStage.architecture.nodes.length).toBeGreaterThanOrEqual(3);
      expect(payload.visualStage.architecture.edges.length).toBeGreaterThanOrEqual(2);
      expect(payload.visualStage.uiFrames.length).toBeGreaterThanOrEqual(2);
      expect(payload.visualStage.stateMachine.states.length).toBeGreaterThanOrEqual(2);
      expect(payload.visualStage.stateMachine.transitions.length).toBeGreaterThanOrEqual(1);

      const bindingKinds = new Set(
        Object.values(payload.stepFrameBindings).map((b) => b.bindingKind),
      );
      expect(bindingKinds.has('direct_ui_boundary')).toBe(true);
      expect(bindingKinds.has('shared_server_step')).toBe(true);
    }

    const portfolioRes = await fetch(
      `${base}/api/cases/portfolio-send-message/stage`,
    );
    const portfolioPayload = (await portfolioRes.json()) as VisualStageResponse;
    const verifiedProp = portfolioPayload.visualStage.safetyProperties.find(
      (sp) => sp.status === 'verified',
    );
    expect(verifiedProp).toBeDefined();
    expect(verifiedProp!.evidenceRefs.length).toBeGreaterThanOrEqual(1);
    expect(portfolioPayload.visualStage.uiFrames[0]?.webVitals).toEqual({
      lcpMs: 840,
      inpMs: 42,
      cls: 0.01,
      ttfbMs: 115,
    });
  });

  it("downgrades verified SafetyProperty lacking real Evidenced EvidenceItem.id to Can't tell and enforces server registration gate", async () => {
    const cases = await createBuiltinCases();
    const portfolio = cases.find((c) => c.id === 'portfolio-send-message')!;
    const evidencedStep = portfolio.stepModel.steps.find(
      (s) => s.certainty === 'Evidenced' && s.evidence.length > 0,
    )!;
    const realEvId = evidencedStep.evidence[0]!.id;
    const otherStep = portfolio.stepModel.steps.find(
      (s) => s.stepNumber !== evidencedStep.stepNumber,
    )!;

    const stage = buildVisualStageForCase({
      codeMap: portfolio.codeMap,
      stepModel: portfolio.stepModel,
      safetyProperties: [
        {
          id: 'sp-empty-refs',
          statement: 'Claim with no evidence refs',
          status: 'verified',
          relatedStepNumbers: [1],
          evidenceRefs: [],
        },
        {
          id: 'sp-forged-ref',
          statement: 'Claim with nonexistent evidence ref',
          status: 'verified',
          relatedStepNumbers: [1],
          evidenceRefs: ['ev:nonexistent-999'],
        },
        {
          id: 'sp-partial-forged',
          statement: 'Claim mixing one real ref and one forged ref must fail .every()',
          status: 'verified',
          relatedStepNumbers: [evidencedStep.stepNumber],
          evidenceRefs: [realEvId, 'ev:forged-second-ref'],
        },
        {
          id: 'sp-cross-step',
          statement: 'Claim citing EvidenceItem from another step not in relatedStepNumbers',
          status: 'verified',
          relatedStepNumbers: [otherStep.stepNumber],
          evidenceRefs: [realEvId],
        },
        {
          id: 'sp-nonexistent-step',
          statement: 'Claim citing non-existent stepNumber',
          status: 'verified',
          relatedStepNumbers: [evidencedStep.stepNumber, 99999],
          evidenceRefs: [realEvId],
        },
      ],
    });

    expect(stage.safetyProperties).toHaveLength(5);
    for (const sp of stage.safetyProperties) {
      expect(sp.status).toBe("Can't tell");
    }

    const srv = await bootServer();
    for (const badProp of stage.safetyProperties) {
      const invalidCase: WorkbenchCase = {
        ...portfolio,
        id: `forged-${badProp.id}`,
        visualStage: {
          ...portfolio.visualStage,
          safetyProperties: [{ ...badProp, status: 'verified' }],
        },
      };
      expect(() => srv.registerCase(invalidCase)).toThrow(/SafetyProperty/i);
    }
  });

  it('connects service architecture nodes to arch:entry with directed edges', async () => {
    const cases = await createBuiltinCases();
    for (const item of cases) {
      const serviceNodes = item.visualStage.architecture.nodes.filter(
        (n) => n.kind === 'service',
      );
      for (const sNode of serviceNodes) {
        const hasIncomingFromEntry = item.visualStage.architecture.edges.some(
          (e) => e.fromNodeId === 'arch:entry' && e.toNodeId === sNode.id,
        );
        expect(hasIncomingFromEntry).toBe(true);
      }
    }
  });

  it('serves /api/cases/:id/pr with changed/untouched rows, collapsedNoiseFiles, Ghost-Diff, and provenance-gated origins', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const res = await fetch(`${base}/api/cases/better-eng-memory-route/pr`);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as PrReviewResponse;
    const pr = payload.prReview;

    expect(pr.prNumber).toBe(11);
    const rowStatuses = new Set(pr.rows.map((r) => r.status));
    expect(rowStatuses.has('changed')).toBe(true);
    expect(rowStatuses.has('untouched')).toBe(true);
    expect(pr.collapsedNoiseFiles.length).toBeGreaterThanOrEqual(1);
    expect(pr.ghostDiff.replayedTraces).toBeGreaterThanOrEqual(2);
    expect(pr.ghostDiff.ignoredVolatileFields).toEqual(
      expect.arrayContaining(['timestamp', 'requestId', 'traceId', 'uuid']),
    );

    const origins = new Set(pr.decisionLog.map((d) => d.origin));
    expect(origins.has('human_prompt')).toBe(true);
    expect(origins.has('autonomous_agent_choice')).toBe(true);
    expect(origins.has('unknown')).toBe(true);

    for (const entry of pr.decisionLog) {
      if (entry.provenanceRef === null || entry.provenanceRef.trim().length === 0) {
        expect(entry.origin).toBe('unknown');
      }
    }

    const cantTellSafety = pr.safetyProperties.find(
      (sp) => sp.status === "Can't tell",
    );
    expect(cantTellSafety).toBeDefined();

    // Verify buildPrReviewModel strictly forces origin: 'unknown' whenever provenanceRef is missing/whitespace
    const cases = await createBuiltinCases();
    const betterEng = cases.find((c) => c.id === 'better-eng-memory-route')!;
    const forcedUnknownPr = buildPrReviewModel({
      headCommitSha: betterEng.commitSha,
      codeMap: betterEng.codeMap,
      stepModel: betterEng.stepModel,
      historyLedger: betterEng.historyLedger,
      provenanceEntries: [
        {
          id: 'dec-null',
          title: 'Null provenance',
          summary: 'Must resolve to unknown',
          origin: 'human_prompt',
          provenanceRef: null,
          relatedStepNumbers: [1],
          file: 'src/routes/memory.ts',
        },
        {
          id: 'dec-whitespace',
          title: 'Whitespace provenance',
          summary: 'Must resolve to unknown',
          origin: 'autonomous_agent_choice',
          provenanceRef: '   ',
          relatedStepNumbers: [1],
          file: 'src/routes/memory.ts',
        },
      ],
    });

    expect(forcedUnknownPr.decisionLog).toHaveLength(2);
    expect(forcedUnknownPr.decisionLog[0]?.origin).toBe('unknown');
    expect(forcedUnknownPr.decisionLog[0]?.provenanceRef).toBeNull();
    expect(forcedUnknownPr.decisionLog[1]?.origin).toBe('unknown');
    expect(forcedUnknownPr.decisionLog[1]?.provenanceRef).toBeNull();
  });

  it('preserves read-only 405 and zero-PII 403 refusal on /stage and /pr endpoints', async () => {
    const srv = await bootServer();
    const base = srv.url();

    for (const endpoint of [
      '/api/cases/portfolio-send-message/stage',
      '/api/cases/portfolio-send-message/pr',
    ] as const) {
      const mutRes = await fetch(`${base}${endpoint}`, { method: 'POST' });
      expect(mutRes.status).toBe(405);

      const revealedRes = await fetch(`${base}${endpoint}?revealed=true`);
      expect(revealedRes.status).toBe(403);

      const unmaskedRes = await fetch(`${base}${endpoint}?unmasked=true`);
      expect(unmaskedRes.status).toBe(403);
    }
  });

  it('serves /lenses/stage.js and /lenses/pr.js with JavaScript content-type and strict CSP when present', async () => {
    const publicLensesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'public',
      'lenses',
    );
    const stageExists = fs.existsSync(path.join(publicLensesDir, 'stage.js'));
    const prExists = fs.existsSync(path.join(publicLensesDir, 'pr.js'));

    if (!stageExists && !prExists) {
      return;
    }

    const srv = await bootServer();
    const base = srv.url();

    if (stageExists) {
      const stageRes = await fetch(`${base}/lenses/stage.js`);
      expect(stageRes.status).toBe(200);
      expect(stageRes.headers.get('content-type')).toMatch(
        /(?:text|application)\/javascript/,
      );
      expect(stageRes.headers.get('content-security-policy') ?? '').toContain(
        "default-src 'self'",
      );
    }

    if (prExists) {
      const prRes = await fetch(`${base}/lenses/pr.js`);
      expect(prRes.status).toBe(200);
      expect(prRes.headers.get('content-type')).toMatch(
        /(?:text|application)\/javascript/,
      );
      expect(prRes.headers.get('content-security-policy') ?? '').toContain(
        "default-src 'self'",
      );
    }
  });
});
