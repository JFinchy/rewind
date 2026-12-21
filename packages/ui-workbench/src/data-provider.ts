import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoAdapter } from '@rewind/adapter-go';
import {
  discoverPortfolioPlaywrightAssets,
  linkPlaywrightFramesToSteps,
  type LinkedUiFramesResult,
  type PlaywrightCaptureManifest,
} from '@rewind/adapter-playwright';
import { createTauriRustAdapter } from '@rewind/adapter-tauri-rust';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import {
  SCHEMA_VERSION,
  validateCodeMap,
  validateHistoryLedger,
  validateStepModel,
  type CodeMap,
  type EntryPoint,
  type HistoryCommitEntry,
  type HistoryLedger,
  type HistoryTierCounts,
  type SafetyProperty,
  type StepModel,
} from '@rewind/core-model';
import { stepThrough } from '@rewind/evidence-engine';
import { buildHistoryLedger } from '@rewind/history-differ';
import {
  buildCodeMap,
  buildCodeMapFromDirectory,
  type LanguageAdapter,
} from '@rewind/map-builder';
import { createSessionMasker, type RawTraceInput } from '@rewind/masker';
import { buildPrReviewModel } from './pr-review.js';
import type {
  BuildRepoCaseOptions,
  SandboxCaseConfig,
  WorkbenchCase,
  WorkbenchOperationField,
  WorkbenchTraceHop,
} from './types.js';
import { buildVisualStageForCase } from './visual-stage.js';

const sandboxConfigsByCase = new WeakMap<WorkbenchCase, SandboxCaseConfig>();

function registerSandboxConfig(
  workbenchCase: WorkbenchCase,
  config: SandboxCaseConfig,
): void {
  sandboxConfigsByCase.set(workbenchCase, config);
}

/**
 * Look up the server-only sandbox replay configuration scoped strictly to a
 * `WorkbenchCase` object instance via WeakMap.
 */
export function getSandboxConfigForCase(
  workbenchCase: WorkbenchCase,
): SandboxCaseConfig | undefined {
  return sandboxConfigsByCase.get(workbenchCase);
}

function makeSvgWireframeUri(title: string, badge: string, accent: string): string {
  const safeTitle = title.replace(/[<>&"']/g, '');
  const safeBadge = badge.replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" rx="12" fill="#0f172a"/><rect x="24" y="24" width="592" height="44" rx="8" fill="#1e293b"/><circle cx="46" cy="46" r="6" fill="#ef4444"/><circle cx="66" cy="46" r="6" fill="#f59e0b"/><circle cx="86" cy="46" r="6" fill="#22c55e"/><text x="116" y="51" fill="#e2e8f0" font-family="sans-serif" font-size="14" font-weight="600">${safeTitle}</text><rect x="500" y="34" width="104" height="24" rx="6" fill="${accent}"/><text x="552" y="50" text-anchor="middle" fill="#0f172a" font-family="monospace" font-size="11" font-weight="700">${safeBadge}</text><rect x="24" y="88" width="592" height="244" rx="8" fill="#131c2e" stroke="#334155"/><rect x="48" y="114" width="240" height="22" rx="4" fill="#334155"/><rect x="48" y="152" width="544" height="44" rx="6" fill="#1e293b"/><rect x="48" y="212" width="544" height="44" rx="6" fill="#1e293b"/><rect x="48" y="274" width="150" height="36" rx="6" fill="${accent}"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const PORTFOLIO_COMMIT_SHA = '4c8a91e2f03d7b6c5a1e8f9204d1b3c7e5a90211';
const BETTER_ENG_COMMIT_SHA = '9f3e12a7b4c801d5e6f2a3b4c5d6e7f8091a2b3c';

const PORTFOLIO_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const BETTER_ENG_TRACE_ID = '7a1c8e2049f54b3182d063e4a91c5b28';

function assertValidCaseArtifacts(
  codeMap: CodeMap,
  stepModel: StepModel,
  historyLedger: HistoryLedger,
  label: string,
): void {
  const mapCheck = validateCodeMap(codeMap);
  if (!mapCheck.ok) {
    const msg = mapCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
    throw new Error(`Invalid CodeMap for ${label}: ${msg}`);
  }
  const stepCheck = validateStepModel(stepModel);
  if (!stepCheck.ok) {
    const msg = stepCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
    throw new Error(`Invalid StepModel for ${label}: ${msg}`);
  }
  const ledgerCheck = validateHistoryLedger(historyLedger);
  if (!ledgerCheck.ok) {
    const msg = ledgerCheck.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join('; ');
    throw new Error(`Invalid HistoryLedger for ${label}: ${msg}`);
  }
}

function buildTierCounts(
  entries: readonly HistoryCommitEntry[],
): HistoryTierCounts {
  let changedPath = 0;
  let editedLogic = 0;
  let outsidePath = 0;
  for (const entry of entries) {
    if (entry.tier === 'changed_path') {
      changedPath += 1;
    } else if (entry.tier === 'edited_logic') {
      editedLogic += 1;
    } else {
      outsidePath += 1;
    }
  }
  return { changedPath, editedLogic, outsidePath };
}

function findNodeIdsByKind(
  codeMap: CodeMap,
  kinds: ReadonlySet<string>,
): string[] {
  return codeMap.nodes
    .filter((node) => kinds.has(node.kind))
    .map((node) => node.id);
}

function buildPortfolioShowcaseCase(tmpRoot: string): Promise<WorkbenchCase> {
  const appDir = path.join(tmpRoot, 'portfolio');
  const actionFileRel = 'src/app/actions/sendMessage.ts';
  const actionFileAbs = path.join(appDir, actionFileRel);
  fs.mkdirSync(path.dirname(actionFileAbs), { recursive: true });

  fs.writeFileSync(
    actionFileAbs,
    [
      "'use server';",
      '',
      'declare const ContactSchema: {',
      '  safeParse: (input: unknown) => { success: boolean };',
      '};',
      'declare const resend: {',
      '  emails: {',
      '    send: (payload: { from: string; subject: string; text: string }) => Promise<void>;',
      '  };',
      '};',
      '',
      'export async function sendMessage(input: {',
      '  email: string;',
      '  name: string;',
      '  message: string;',
      '}): Promise<{ ok: boolean }> {',
      '  const validation = ContactSchema.safeParse(input);',
      '  if (validation.success) {',
      '    await resend.emails.send({',
      "      from: 'portfolio-contact@resend.dev',",
      "      subject: 'Portfolio Contact Inquiry',",
      '      text: input.message,',
      '    });',
      "    console.log('Email sent successfully');",
      '    return { ok: true };',
      '  } else {',
      "    console.warn('Invalid contact payload');",
      '    return { ok: false };',
      '  }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  return buildCodeMapFromDirectory({
    rootDir: appDir,
    commitSha: PORTFOLIO_COMMIT_SHA,
    appId: 'portfolio',
    adapters: [createTypeScriptAdapter()],
  }).then(({ map: codeMap }) => {
    const entryPoint = codeMap.entryPoints.find(
      (ep) => ep.symbol === 'sendMessage',
    );
    if (entryPoint === undefined) {
      throw new Error('Portfolio fixture failed to extract sendMessage entryPoint');
    }

    const masker = createSessionMasker();
    const rawTrace: RawTraceInput = {
      traceId: PORTFOLIO_TRACE_ID,
      commitSha: PORTFOLIO_COMMIT_SHA,
      payloadMeta: {
        revealed: false,
        readOnly: true,
        source: 'replay_capture',
      },
      spans: [
        {
          spanId: 'span-portfolio-entry',
          traceId: PORTFOLIO_TRACE_ID,
          name: 'action.entry',
          startTimeUnixNano: '1700000000000000000',
          endTimeUnixNano: '1700000000128000000',
          statusCode: 'ok',
          attributes: {
            'service.name': 'portfolio-web',
            'action.name': 'sendMessage',
            'code.function': 'sendMessage',
            'validation.ok': 'true',
            email: 'alice@example.com',
            name: 'Alice Example',
            message: 'Contract inquiry regarding Q2 platform rollout',
          },
        },
        {
          spanId: 'span-portfolio-validation',
          parentSpanId: 'span-portfolio-entry',
          traceId: PORTFOLIO_TRACE_ID,
          name: 'validation',
          startTimeUnixNano: '1700000000002000000',
          endTimeUnixNano: '1700000000007000000',
          statusCode: 'ok',
          attributes: {
            'service.name': 'portfolio-web',
            'code.function': 'ContactSchema.safeParse',
            'validation.ok': 'true',
            email: 'alice@example.com',
            name: 'Alice Example',
            message: 'Contract inquiry regarding Q2 platform rollout',
          },
        },
        {
          spanId: 'span-portfolio-egress',
          parentSpanId: 'span-portfolio-entry',
          traceId: PORTFOLIO_TRACE_ID,
          name: 'email.egress',
          startTimeUnixNano: '1700000000010000000',
          endTimeUnixNano: '1700000000122000000',
          statusCode: 'ok',
          attributes: {
            'service.name': 'portfolio-web',
            'egress.provider': 'emails.send',
            'email.sent': 'true',
            email: 'alice@example.com',
            name: 'Alice Example',
            message: 'Contract inquiry regarding Q2 platform rollout',
          },
        },
      ],
      logs: [
        {
          logId: 'log-portfolio-sent',
          traceId: PORTFOLIO_TRACE_ID,
          spanId: 'span-portfolio-egress',
          timestampUnixNano: '1700000000124000000',
          severity: 'info',
          body: 'Email sent successfully',
          attributes: {
            'service.name': 'portfolio-web',
            'log.prefix': 'Email sent successfully',
          },
        },
      ],
    };

    const maskedTrace = masker.maskTrace(rawTrace);
    const stepModel = stepThrough({
      trace: maskedTrace,
      logs: maskedTrace.logs,
      map: codeMap,
      manifest: codeMap.manifest,
      entryPointId: entryPoint.id,
    });

    const touchedNodeIds = findNodeIdsByKind(
      codeMap,
      new Set(['entry', 'branch', 'call', 'log']),
    );

    const historyEntries: HistoryCommitEntry[] = [
      {
        commitSha: PORTFOLIO_COMMIT_SHA,
        parentSha: '3b7e80d1e92c6a5b4f0d7e8193c0a2b6d4e80100',
        isMergeCommit: false,
        tier: 'changed_path',
        title: 'feat(contact): guard resend egress with ContactSchema.safeParse',
        authorDateIso: '2026-12-10T18:22:00Z',
        prNumber: 42,
        prWhy:
          'Prevent empty or malformed contact payloads from triggering outbound Resend API calls.',
        touchedNodeIds,
        touchedFiles: [actionFileRel],
        addedBranches: 1,
        removedBranches: 0,
        addedBoundaryEdges: 1,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '3b7e80d1e92c6a5b4f0d7e8193c0a2b6d4e80100',
        parentSha: '2a6d70c0d81b5f4a3e9c6d7082b9f1a5c3d70090',
        isMergeCommit: false,
        tier: 'edited_logic',
        title: 'fix(contact): emit structured confirmation log after send',
        authorDateIso: '2026-12-08T14:05:00Z',
        prNumber: 39,
        prWhy:
          'Ensure server action logs deterministic prefix after Resend resolves.',
        touchedNodeIds: findNodeIdsByKind(codeMap, new Set(['log'])),
        touchedFiles: [actionFileRel],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 1,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '2a6d70c0d81b5f4a3e9c6d7082b9f1a5c3d70090',
        parentSha: '195c60b0c70a4e392d8b5c6071a8e094b2c60080',
        isMergeCommit: false,
        tier: 'outside_path',
        title: 'chore(ui): refine hero spacing on landing page',
        authorDateIso: '2026-12-05T11:30:00Z',
        touchedNodeIds: [],
        touchedFiles: ['src/app/page.tsx'],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 0,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '195c60b0c70a4e392d8b5c6071a8e094b2c60080',
        parentSha: null,
        isMergeCommit: false,
        tier: 'changed_path',
        title: 'feat(contact): initial sendMessage server action',
        authorDateIso: '2026-12-01T09:15:00Z',
        touchedNodeIds: findNodeIdsByKind(codeMap, new Set(['entry', 'call'])),
        touchedFiles: [actionFileRel],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 1,
        removedBoundaryEdges: 0,
      },
    ];

    const historyLedger: HistoryLedger = {
      schemaVersion: SCHEMA_VERSION,
      appId: 'portfolio',
      entryPointId: entryPoint.id,
      headCommitSha: PORTFOLIO_COMMIT_SHA,
      baseCommitSha: null,
      entries: historyEntries,
      tierCounts: buildTierCounts(historyEntries),
    };

    assertValidCaseArtifacts(
      codeMap,
      stepModel,
      historyLedger,
      'portfolio-send-message',
    );

    const hops: WorkbenchTraceHop[] = [
      {
        id: 'hop-action-entry',
        badge: 'ACTION',
        badgeTone: 'blue',
        title: 'action.entry (sendMessage)',
        durationMs: 128,
        detail: "Next.js 'use server' boundary invoked with masked payload",
        entryPoints: [
          {
            id: entryPoint.id,
            label: entryPoint.symbol,
            summary: `${actionFileRel}:${String(entryPoint.line)}`,
            highlighted: true,
          },
        ],
      },
      {
        id: 'hop-validation',
        badge: 'AST',
        badgeTone: 'violet',
        title: 'validation (ContactSchema.safeParse)',
        durationMs: 5,
        detail: 'Validation branch took "then" arm; "else" arm untaken',
      },
      {
        id: 'hop-email-egress',
        badge: 'HTTP',
        badgeTone: 'emerald',
        title: 'email.egress (resend.emails.send)',
        durationMs: 112,
        detail: 'Outbound HTTP egress evidenced via span egress.provider=emails.send',
      },
      {
        id: 'hop-log-confirm',
        badge: 'LOG',
        badgeTone: 'slate',
        title: 'console.log ("Email sent successfully")',
        durationMs: 2,
        detail: 'Correlated log prefix evidenced within action trace',
      },
    ];

    const operationFields: WorkbenchOperationField[] = [
      {
        token: 'sendMessage',
        entryPointId: entryPoint.id,
        hopId: 'hop-action-entry',
        label: 'Server Action Entry',
      },
      {
        token: 'ContactSchema.safeParse',
        entryPointId: entryPoint.id,
        hopId: 'hop-validation',
        label: 'Zod Validation Branch',
      },
      {
        token: 'resend.emails.send',
        entryPointId: entryPoint.id,
        hopId: 'hop-email-egress',
        label: 'Outbound Email Egress',
      },
    ];

    const portfolioManifest: PlaywrightCaptureManifest = {
      appId: 'portfolio',
      commitSha: PORTFOLIO_COMMIT_SHA,
      specFiles: ['tests/contact.spec.ts'],
      artifacts: [
        {
          frameId: 'pw-portfolio-form-focus',
          timestampOffsetMs: 0,
          label: 'Contact form focused',
          screenshotRef: makeSvgWireframeUri(
            'Portfolio Contact · Form Focus',
            'BEFORE',
            '#60a5fa',
          ),
          viewport: { width: 1280, height: 800 },
          webVitals: { lcpMs: 840, inpMs: 42, cls: 0.01, ttfbMs: 115 },
          stepMatchHint: { phase: 'before_action', kind: 'entry' },
        },
        {
          frameId: 'pw-portfolio-submit-flight',
          timestampOffsetMs: 48,
          label: 'Submitting contact inquiry (in-flight)',
          screenshotRef: makeSvgWireframeUri(
            'Portfolio Contact · Sending via Resend',
            'IN-FLIGHT',
            '#fbbf24',
          ),
          viewport: { width: 1280, height: 800 },
          webVitals: { lcpMs: 840, inpMs: 42, cls: 0.01, ttfbMs: 115 },
          stepMatchHint: { phase: 'in_flight' },
        },
        {
          frameId: 'pw-portfolio-confirmation',
          timestampOffsetMs: 128,
          label: 'Confirmation banner rendered',
          screenshotRef: makeSvgWireframeUri(
            'Portfolio Contact · Confirmation State',
            '200 OK',
            '#34d399',
          ),
          viewport: { width: 1280, height: 800 },
          webVitals: { lcpMs: 840, inpMs: 42, cls: 0.01, ttfbMs: 115 },
          stepMatchHint: { phase: 'after_action', kind: 'return' },
        },
      ],
    };

    const linkedUiFrames = linkPlaywrightFramesToSteps({
      manifest: portfolioManifest,
      stepModel,
      codeMap,
    });

    const resendEgressStep =
      stepModel.steps.find(
        (step) =>
          step.certainty === 'Evidenced' &&
          step.boundaryEdges.some((edge) => edge.kind === 'http_egress') &&
          step.evidence.length > 0,
      ) ??
      stepModel.steps.find(
        (step) => step.certainty === 'Evidenced' && step.evidence.length > 0,
      );
    const resendEvidenceId = resendEgressStep?.evidence[0]?.id;

    const portfolioSafetyProperties: SafetyProperty[] = [
      ...(resendEgressStep !== undefined && resendEvidenceId !== undefined
        ? [
            {
              id: 'sp-portfolio-resend-egress',
              statement:
                'Outbound Resend email egress executes only after ContactSchema.safeParse succeeds.',
              status: 'verified' as const,
              relatedStepNumbers: [resendEgressStep.stepNumber],
              evidenceRefs: [resendEvidenceId],
            },
          ]
        : []),
      {
        id: 'sp-portfolio-invalid-guard',
        statement:
          'Invalid contact payload returns { ok: false } without invoking external email egress.',
        status: 'proposed',
        relatedStepNumbers: [
          stepModel.steps.find((s) => s.untakenArms.length > 0)?.stepNumber ?? 2,
        ],
        evidenceRefs: [],
      },
    ];

    const visualStage = buildVisualStageForCase({
      codeMap,
      stepModel,
      linkedUiFrames,
      safetyProperties: portfolioSafetyProperties,
    });

    const prReview = buildPrReviewModel({
      baseCommitSha: '3b7e80d1e92c6a5b4f0d7e8193c0a2b6d4e80100',
      headCommitSha: PORTFOLIO_COMMIT_SHA,
      prNumber: 42,
      title: 'feat(contact): guard resend egress with ContactSchema.safeParse',
      codeMap,
      stepModel,
      historyLedger,
      collapsedNoiseFiles: ['src/app/page.tsx', 'tests/contact.spec.ts'],
      provenanceEntries: [
        {
          id: 'dec-portfolio-pr42-guard',
          title: 'Add ContactSchema.safeParse before Resend egress',
          summary:
            'Prevent empty or malformed contact payloads from triggering outbound Resend API calls.',
          origin: 'human_prompt',
          provenanceRef: 'PR #42 · commit 4c8a91e',
          relatedStepNumbers: [
            resendEgressStep?.stepNumber ?? 1,
          ],
          file: actionFileRel,
          line: entryPoint.line,
        },
      ],
      ghostDiffEntries: [
        {
          traceId: PORTFOLIO_TRACE_ID,
          status: 'unchanged_path',
          summary: 'Valid contact submission preserves Resend egress & masked log prefix.',
        },
        {
          traceId: '8f12c0a194d24b3e9001122334455667',
          status: 'unchanged_path',
          summary: 'Read-only replay of masked payload matches baseline control-flow.',
        },
      ],
      safetyProperties: portfolioSafetyProperties,
    });

    return {
      id: 'portfolio-send-message',
      title: 'Portfolio — sendMessage Server Action',
      appId: 'portfolio',
      commitSha: PORTFOLIO_COMMIT_SHA,
      branchLabel: 'main',
      source: 'builtin_sample',
      traceId: PORTFOLIO_TRACE_ID,
      statusLabel: '200 OK · Evidenced',
      totalDurationMs: 128,
      subtitle:
        "Server action validates contact payload, sends email via Resend, and preserves zero-PII HMAC fingerprints across 3 hops.",
      operationKind: 'Server Action',
      operationText:
        'sendMessage -> ContactSchema.safeParse -> resend.emails.send',
      operationFields,
      hops,
      codeMap,
      stepModel,
      historyLedger,
      correlatedLogs: maskedTrace.logs,
      visualStage,
      stepFrameBindings: linkedUiFrames.stepFrameBindings,
      prReview,
    };
  });
}

function buildBetterEngShowcaseCase(tmpRoot: string): Promise<WorkbenchCase> {
  const appDir = path.join(tmpRoot, 'better-eng');
  const routeFileRel = 'src/routes/memory.ts';
  const routeFileAbs = path.join(appDir, routeFileRel);
  fs.mkdirSync(path.dirname(routeFileAbs), { recursive: true });

  fs.writeFileSync(
    routeFileAbs,
    [
      'declare const app: {',
      '  get: (path: string, handler: (req: unknown, res: unknown) => Promise<void>) => void;',
      '};',
      'declare const sqlite: {',
      '  prepare: (sql: string) => {',
      '    all: (scope: string) => readonly { id: string; score: number }[];',
      '  };',
      '};',
      'declare const logger: {',
      '  info: (msg: string, meta?: Record<string, unknown>) => void;',
      '};',
      'declare const localModeOnly: boolean;',
      '',
      'function computeRelevance(',
      '  rows: readonly { id: string; score: number }[],',
      '  minScore: number,',
      '): readonly { id: string; score: number }[] {',
      '  if (minScore > 0) {',
      '    return rows.filter((row) => row.score >= minScore);',
      '  } else {',
      '    return rows;',
      '  }',
      '}',
      '',
      "app.get('/api/memory', async (_req, res) => {",
      '  if (localModeOnly) {',
      '    const rows = sqlite',
      "      .prepare('SELECT id, scope, summary FROM memories WHERE scope = ?')",
      "      .all('local');",
      '    const ranked = computeRelevance(rows, 0.5);',
      "    logger.info('memory.query.complete', { count: ranked.length });",
      '    (res as { json: (body: unknown) => void }).json({',
      "      mode: 'local',",
      '      items: ranked,',
      '    });',
      '  } else {',
      "    logger.info('memory.remote.fallback');",
      '    (res as { json: (body: unknown) => void }).json({',
      "      mode: 'remote',",
      '      items: [],',
      '    });',
      '  }',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  return buildCodeMapFromDirectory({
    rootDir: appDir,
    commitSha: BETTER_ENG_COMMIT_SHA,
    appId: 'better-eng',
    adapters: [createTypeScriptAdapter()],
  }).then(({ map: codeMap }) => {
    const entryPoint = codeMap.entryPoints.find(
      (ep) => ep.label === 'GET /api/memory',
    );
    if (entryPoint === undefined) {
      throw new Error(
        'Better-Eng fixture failed to extract GET /api/memory entryPoint',
      );
    }

    const masker = createSessionMasker();
    const rawTrace: RawTraceInput = {
      traceId: BETTER_ENG_TRACE_ID,
      commitSha: BETTER_ENG_COMMIT_SHA,
      payloadMeta: {
        revealed: false,
        readOnly: true,
        source: 'replay_capture',
      },
      spans: [
        {
          spanId: 'span-be-entry',
          traceId: BETTER_ENG_TRACE_ID,
          name: 'http.entry',
          startTimeUnixNano: '1700000100000000000',
          endTimeUnixNano: '1700000100042000000',
          statusCode: 'ok',
          attributes: {
            'service.name': 'better-eng-api',
            'http.method': 'GET',
            'http.route': '/api/memory',
            'flag.key': 'localModeOnly',
            'flag.value': 'true',
            'session.state': 'anon-init',
            'actor.email': 'engineer@better-eng.local',
          },
        },
        {
          spanId: 'span-be-sqlite',
          parentSpanId: 'span-be-entry',
          traceId: BETTER_ENG_TRACE_ID,
          name: 'sqlite.query',
          startTimeUnixNano: '1700000100006000000',
          endTimeUnixNano: '1700000100022000000',
          statusCode: 'ok',
          attributes: {
            'service.name': 'better-eng-api',
            'db.system': 'sqlite',
            'db.operation':
              'SELECT id, scope, summary FROM memories WHERE scope = ?',
            'session.state': 'anon-init',
            'actor.email': 'engineer@better-eng.local',
          },
        },
        {
          spanId: 'span-be-relevance',
          parentSpanId: 'span-be-entry',
          traceId: BETTER_ENG_TRACE_ID,
          name: 'relevance.rank',
          startTimeUnixNano: '1700000100023000000',
          endTimeUnixNano: '1700000100026000000',
          statusCode: 'ok',
          attributes: {
            'service.name': 'better-eng-api',
            'code.function': 'computeRelevance',
            'session.state': 'anon-init',
            'actor.email': 'engineer@better-eng.local',
          },
        },
        {
          spanId: 'span-be-response',
          parentSpanId: 'span-be-entry',
          traceId: BETTER_ENG_TRACE_ID,
          name: 'memory.response',
          startTimeUnixNano: '1700000100028000000',
          endTimeUnixNano: '1700000100040000000',
          statusCode: 'ok',
          attributes: {
            'service.name': 'better-eng-api',
            'http.status_code': '200',
            'auth.local_mode': 'true',
            'session.state': 'local-verified',
            'actor.email': 'engineer@better-eng.local',
          },
        },
      ],
      logs: [
        {
          logId: 'log-be-complete',
          traceId: BETTER_ENG_TRACE_ID,
          spanId: 'span-be-response',
          timestampUnixNano: '1700000100038000000',
          severity: 'info',
          body: 'memory.query.complete',
          attributes: {
            'service.name': 'better-eng-api',
            'log.prefix': 'memory.query.complete',
            'flag.key': 'localModeOnly',
            'flag.value': 'true',
            'session.state': 'local-verified',
          },
        },
      ],
    };

    const maskedTrace = masker.maskTrace(rawTrace);
    const stepModel = stepThrough({
      trace: maskedTrace,
      logs: maskedTrace.logs,
      map: codeMap,
      manifest: codeMap.manifest,
      entryPointId: entryPoint.id,
    });

    const allBranchIds = findNodeIdsByKind(codeMap, new Set(['branch']));
    const flagAndDbIds = findNodeIdsByKind(
      codeMap,
      new Set(['flag', 'call', 'log']),
    );
    const serviceIds = findNodeIdsByKind(codeMap, new Set(['service']));

    const historyEntries: HistoryCommitEntry[] = [
      {
        commitSha: BETTER_ENG_COMMIT_SHA,
        parentSha: '8e2d01f6a3b790c4d5e1f2a3b4c5d6e7f8091a20',
        isMergeCommit: true,
        tier: 'changed_path',
        title: 'Merge pull request #11 from better-eng/feat/local-mode-flag',
        authorDateIso: '2026-12-12T16:40:00Z',
        prNumber: 11,
        prWhy:
          'Gate /api/memory behind localModeOnly flag so local SQLite queries never leak to remote fallback.',
        touchedNodeIds: [...allBranchIds.slice(0, 1), ...flagAndDbIds.slice(0, 2)],
        touchedFiles: [routeFileRel],
        addedBranches: 1,
        removedBranches: 0,
        addedBoundaryEdges: 1,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '8e2d01f6a3b790c4d5e1f2a3b4c5d6e7f8091a20',
        parentSha: '7d1c90e5f2a689b3c4d0e1f2a3b4c5d6e7f80910',
        isMergeCommit: false,
        tier: 'edited_logic',
        title: 'refactor(memory): extract computeRelevance pure threshold filter',
        authorDateIso: '2026-12-11T10:12:00Z',
        touchedNodeIds: serviceIds,
        touchedFiles: [routeFileRel],
        addedBranches: 1,
        removedBranches: 0,
        addedBoundaryEdges: 0,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '7d1c90e5f2a689b3c4d0e1f2a3b4c5d6e7f80910',
        parentSha: '6c0b89d4e1f578a2b3c9d0e1f2a3b4c5d6e7f800',
        isMergeCommit: true,
        tier: 'edited_logic',
        title: 'Merge pull request #10 from better-eng/fix/memory-log-prefix',
        authorDateIso: '2026-12-09T19:05:00Z',
        prNumber: 10,
        prWhy:
          'Standardize memory.query.complete structured log prefix for trace correlation.',
        touchedNodeIds: findNodeIdsByKind(codeMap, new Set(['log'])),
        touchedFiles: [routeFileRel],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 1,
        removedBoundaryEdges: 1,
      },
      {
        commitSha: '6c0b89d4e1f578a2b3c9d0e1f2a3b4c5d6e7f800',
        parentSha: '5b9a78c3d0e46791a2b8c9d0e1f2a3b4c5d6e7f0',
        isMergeCommit: false,
        tier: 'outside_path',
        title: 'docs(readme): document local SQLite migration scripts',
        authorDateIso: '2026-12-07T08:45:00Z',
        touchedNodeIds: [],
        touchedFiles: ['README.md'],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 0,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '5b9a78c3d0e46791a2b8c9d0e1f2a3b4c5d6e7f0',
        parentSha: '4a8967b2c9d3568091a7b8c9d0e1f2a3b4c5d6e0',
        isMergeCommit: true,
        tier: 'changed_path',
        title: 'Merge pull request #9 from better-eng/feat/sqlite-memory-store',
        authorDateIso: '2026-12-04T15:20:00Z',
        prNumber: 9,
        prWhy:
          'Add prepared SQLite statement for scoped memory retrieval in GET /api/memory.',
        touchedNodeIds: findNodeIdsByKind(codeMap, new Set(['entry', 'call'])),
        touchedFiles: [routeFileRel],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 1,
        removedBoundaryEdges: 0,
      },
      {
        commitSha: '4a8967b2c9d3568091a7b8c9d0e1f2a3b4c5d6e0',
        parentSha: null,
        isMergeCommit: false,
        tier: 'outside_path',
        title: 'chore(ci): enable strict typecheck workflow',
        authorDateIso: '2026-12-01T12:00:00Z',
        touchedNodeIds: [],
        touchedFiles: ['package.json'],
        addedBranches: 0,
        removedBranches: 0,
        addedBoundaryEdges: 0,
        removedBoundaryEdges: 0,
      },
    ];

    const historyLedger: HistoryLedger = {
      schemaVersion: SCHEMA_VERSION,
      appId: 'better-eng',
      entryPointId: entryPoint.id,
      headCommitSha: BETTER_ENG_COMMIT_SHA,
      baseCommitSha: null,
      entries: historyEntries,
      tierCounts: buildTierCounts(historyEntries),
    };

    assertValidCaseArtifacts(
      codeMap,
      stepModel,
      historyLedger,
      'better-eng-memory-route',
    );

    const hops: WorkbenchTraceHop[] = [
      {
        id: 'hop-http-entry',
        badge: 'GET',
        badgeTone: 'blue',
        title: 'http.entry (GET /api/memory)',
        durationMs: 42,
        detail: 'Express route entered with masked session state',
        entryPoints: [
          {
            id: entryPoint.id,
            label: entryPoint.label,
            summary: `${routeFileRel}:${String(entryPoint.line)}`,
            highlighted: true,
          },
        ],
      },
      {
        id: 'hop-flag-local',
        badge: 'FLAG',
        badgeTone: 'amber',
        title: 'feature_flag (localModeOnly = true)',
        durationMs: 1,
        detail: 'Evidenced localModeOnly=true; remote fallback arm untaken',
      },
      {
        id: 'hop-sqlite-query',
        badge: 'SQL',
        badgeTone: 'violet',
        title: 'sqlite.query (SELECT memories)',
        durationMs: 16,
        detail: 'SQLite prepared query evidenced via db.operation span attribute',
      },
      {
        id: 'hop-relevance-pure',
        badge: 'PURE',
        badgeTone: 'slate',
        title: 'computeRelevance (branch: Can\'t tell)',
        durationMs: 3,
        detail:
          'In-memory branch has zero telemetry; Rewind reports "Can\'t tell"',
      },
      {
        id: 'hop-memory-response',
        badge: 'LOG',
        badgeTone: 'emerald',
        title: 'memory.response + logger.info',
        durationMs: 12,
        detail: 'session.state mutated between hop 2 and hop 3; log evidenced',
      },
    ];

    const operationFields: WorkbenchOperationField[] = [
      {
        token: 'GET /api/memory',
        entryPointId: entryPoint.id,
        hopId: 'hop-http-entry',
        label: 'HTTP Route Entry',
      },
      {
        token: 'localModeOnly',
        entryPointId: entryPoint.id,
        hopId: 'hop-flag-local',
        label: 'Feature Flag Branch',
      },
      {
        token: 'sqlite.prepare',
        entryPointId: entryPoint.id,
        hopId: 'hop-sqlite-query',
        label: 'SQLite Query Boundary',
      },
      {
        token: 'computeRelevance',
        entryPointId: entryPoint.id,
        hopId: 'hop-relevance-pure',
        label: "Pure Helper (Can't tell)",
      },
    ];

    const betterEngManifest: PlaywrightCaptureManifest = {
      appId: 'better-eng',
      commitSha: BETTER_ENG_COMMIT_SHA,
      specFiles: ['tests/memory-route.spec.ts'],
      artifacts: [
        {
          frameId: 'pw-be-memory-request',
          timestampOffsetMs: 0,
          label: 'Memory route requested',
          screenshotRef: makeSvgWireframeUri(
            'Better-Eng · GET /api/memory',
            'LOCAL MODE',
            '#60a5fa',
          ),
          viewport: { width: 1280, height: 800 },
          webVitals: { lcpMs: 620, inpMs: 28, cls: 0.0, ttfbMs: 42 },
          stepMatchHint: { phase: 'before_action', kind: 'entry' },
        },
        {
          frameId: 'pw-be-memory-rendered',
          timestampOffsetMs: 42,
          label: 'Local SQLite memory list rendered',
          screenshotRef: makeSvgWireframeUri(
            'Better-Eng · Ranked Memories',
            '200 OK',
            '#34d399',
          ),
          viewport: { width: 1280, height: 800 },
          webVitals: { lcpMs: 620, inpMs: 28, cls: 0.0, ttfbMs: 42 },
          stepMatchHint: { phase: 'after_action', kind: 'return' },
        },
      ],
    };

    const linkedUiFrames = linkPlaywrightFramesToSteps({
      manifest: betterEngManifest,
      stepModel,
      codeMap,
    });

    const sqliteEvidencedStep =
      stepModel.steps.find(
        (step) =>
          step.certainty === 'Evidenced' &&
          step.boundaryEdges.some((edge) => edge.kind === 'db_query') &&
          step.evidence.length > 0,
      ) ??
      stepModel.steps.find(
        (step) => step.certainty === 'Evidenced' && step.evidence.length > 0,
      );
    const sqliteEvidenceId = sqliteEvidencedStep?.evidence[0]?.id;

    const computeRelevanceStep =
      stepModel.steps.find(
        (step) =>
          step.certainty === "Can't tell" &&
          step.symbol.includes('computeRelevance'),
      ) ?? stepModel.steps.find((step) => step.certainty === "Can't tell");

    const betterEngSafetyProperties: SafetyProperty[] = [
      ...(sqliteEvidencedStep !== undefined && sqliteEvidenceId !== undefined
        ? [
            {
              id: 'sp-be-sqlite-local-mode',
              statement:
                'GET /api/memory queries local SQLite only when localModeOnly flag evaluates true.',
              status: 'verified' as const,
              relatedStepNumbers: [sqliteEvidencedStep.stepNumber],
              evidenceRefs: [sqliteEvidenceId],
            },
          ]
        : []),
      {
        id: 'sp-be-compute-relevance-pure',
        statement:
          'Pure in-memory computeRelevance branch preserves score ordering without emitting telemetry.',
        status: "Can't tell",
        relatedStepNumbers: [computeRelevanceStep?.stepNumber ?? 1],
        evidenceRefs: [],
      },
    ];

    const visualStage = buildVisualStageForCase({
      codeMap,
      stepModel,
      linkedUiFrames,
      safetyProperties: betterEngSafetyProperties,
    });

    const prReview = buildPrReviewModel({
      baseCommitSha: '8e2d01f6a3b790c4d5e1f2a3b4c5d6e7f8091a20',
      headCommitSha: BETTER_ENG_COMMIT_SHA,
      prNumber: 11,
      title: 'Merge pull request #11 from better-eng/feat/local-mode-flag',
      codeMap,
      stepModel,
      historyLedger,
      collapsedNoiseFiles: ['README.md', 'tests/memory-route.test.ts'],
      provenanceEntries: [
        {
          id: 'dec-be-pr11-flag',
          title: 'Gate /api/memory behind localModeOnly flag',
          summary:
            'Requested local-only fallback guard so SQLite retrieval stays isolated during offline execution.',
          origin: 'human_prompt',
          provenanceRef: 'prompt-session:be-pr11#1',
          relatedStepNumbers: [sqliteEvidencedStep?.stepNumber ?? 2],
          file: routeFileRel,
          line: entryPoint.line,
        },
        {
          id: 'dec-be-pr11-relevance',
          title: 'Retain pure computeRelevance threshold filter',
          summary:
            'Agent kept computeRelevance uninstrumented as a pure helper to avoid span allocation overhead.',
          origin: 'autonomous_agent_choice',
          provenanceRef: 'agent-run:be-pr11-step3',
          relatedStepNumbers: [computeRelevanceStep?.stepNumber ?? 4],
          file: routeFileRel,
          line: 14,
        },
        {
          id: 'dec-be-pr11-unattributed',
          title: 'Adjust response payload shape in remote fallback arm',
          summary:
            'Edit has no attached prompt session or agent provenance metadata; origin stays unknown.',
          origin: 'human_prompt',
          provenanceRef: null,
          relatedStepNumbers: [1],
          file: routeFileRel,
          line: 38,
        },
      ],
      ghostDiffEntries: [
        {
          traceId: BETTER_ENG_TRACE_ID,
          status: 'unchanged_path',
          summary: 'Local mode SQLite query path matches baseline trace.',
          ignoredVolatileFields: ['timestamp', 'requestId', 'traceId', 'uuid'],
        },
        {
          traceId: '1c4d9e8f70214a6b9e3f001122334455',
          status: 'unchanged_path',
          summary: 'Empty local SQLite table returns [] without hitting remote fallback.',
          ignoredVolatileFields: ['timestamp', 'requestId', 'traceId', 'uuid'],
        },
        {
          traceId: '9b2e7f103c844d5aa1b2c3d4e5f60718',
          status: 'shifted_output',
          summary: 'Response JSON includes mode: "local" envelope field.',
          ignoredVolatileFields: ['timestamp', 'requestId', 'traceId', 'uuid'],
        },
      ],
      safetyProperties: betterEngSafetyProperties,
    });

    const betterEngCase: WorkbenchCase = {
      id: 'better-eng-memory-route',
      title: 'Better-Eng — GET /api/memory Route',
      appId: 'better-eng',
      commitSha: BETTER_ENG_COMMIT_SHA,
      branchLabel: 'main',
      source: 'builtin_sample',
      traceId: BETTER_ENG_TRACE_ID,
      statusLabel: "200 OK · Partial Can't tell",
      totalDurationMs: 42,
      subtitle:
        'Flag-gated SQLite route with an uninstrumented pure branch ("Can\'t tell"), session.state HMAC mutation, and 6-commit 3-tier history.',
      operationKind: 'HTTP Route',
      operationText:
        'GET /api/memory -> if (localModeOnly) -> sqlite.prepare -> computeRelevance',
      operationFields,
      hops,
      codeMap,
      stepModel,
      historyLedger,
      correlatedLogs: maskedTrace.logs,
      visualStage,
      stepFrameBindings: linkedUiFrames.stepFrameBindings,
      prReview,
      sandboxFlags: [
        {
          flagKey: 'localModeOnly',
          value: 'true',
          defaultValue: 'true',
          overridden: false,
        },
      ],
    };

    registerSandboxConfig(betterEngCase, {
      baseTrace: rawTrace,
      flagArmTelemetry: {
        localModeOnly: {
          true: {
            logPrefix: 'memory.query.complete',
            dbOperation: 'SELECT',
          },
          false: {
            logPrefix: 'memory.remote.fallback',
          },
        },
      },
    });

    return betterEngCase;
  });
}

/**
 * Construct the built-in showcase cases using real `buildCodeMapFromDirectory`,
 * `createSessionMasker()`, and `stepThrough()` contracts.
 */
export async function createBuiltinCases(): Promise<WorkbenchCase[]> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-showcase-'));
  try {
    const portfolio = await buildPortfolioShowcaseCase(tmpDir);
    const betterEng = await buildBetterEngShowcaseCase(tmpDir);
    return [portfolio, betterEng];
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function selectEntryPoint(
  codeMap: CodeMap,
  requestedId?: string,
): EntryPoint {
  if (requestedId !== undefined && requestedId.length > 0) {
    const byId = codeMap.entryPoints.find((ep) => ep.id === requestedId);
    if (byId !== undefined) {
      return byId;
    }
    const bySymbolOrLabel = codeMap.entryPoints.find(
      (ep) => ep.symbol === requestedId || ep.label === requestedId,
    );
    if (bySymbolOrLabel !== undefined) {
      return bySymbolOrLabel;
    }
    throw new Error(
      `EntryPoint "${requestedId}" not found in repository CodeMap (${String(codeMap.entryPoints.length)} discovered)`,
    );
  }

  const first = codeMap.entryPoints[0];
  if (first === undefined) {
    throw new Error(
      `No entryPoints discovered in CodeMap for "${codeMap.manifest.appId}"`,
    );
  }
  return first;
}

/**
 * Build a read-only `WorkbenchCase` from a local git repository using strictly
 * `buildCodeMap` (`git archive`) and `buildHistoryLedger` (`git log`).
 */
export async function buildCaseFromGitRepo(
  options: BuildRepoCaseOptions,
): Promise<WorkbenchCase> {
  const ref = options.ref ?? 'HEAD';
  const adapters: readonly LanguageAdapter[] = [
    createTypeScriptAdapter(),
    createTauriRustAdapter(),
    createGoAdapter(),
  ];

  const { map: codeMap } = await buildCodeMap({
    repoPath: options.repoPath,
    ref,
    appId: options.appId,
    adapters,
  });

  const entryPoint = selectEntryPoint(codeMap, options.entryPointId);

  const historyLedger = await buildHistoryLedger({
    repoPath: options.repoPath,
    ref,
    appId: options.appId,
    entryPointId: entryPoint.id,
    adapters,
    ...(options.maxCommits !== undefined
      ? { maxCommits: options.maxCommits }
      : {}),
  });

  const traceId =
    options.traceId ??
    codeMap.manifest.commitSha.replace(/[^0-9a-f]/gi, '0').slice(0, 32).padEnd(32, '0');

  const masker = createSessionMasker();
  const maskedTrace = masker.maskTrace({
    traceId,
    commitSha: codeMap.manifest.commitSha,
    payloadMeta: {
      revealed: false,
      readOnly: true,
      source: 'replay_capture',
    },
    spans: [],
    logs: [],
  });

  const stepModel = stepThrough({
    trace: maskedTrace,
    logs: maskedTrace.logs,
    map: codeMap,
    manifest: codeMap.manifest,
    entryPointId: entryPoint.id,
  });

  assertValidCaseArtifacts(
    codeMap,
    stepModel,
    historyLedger,
    `${options.appId}:${entryPoint.id}`,
  );

  const caseId =
    options.id ??
    `${options.appId}-${entryPoint.symbol}`
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');

  const hopId = 'hop-static-entry';
  const hops: WorkbenchTraceHop[] = [
    {
      id: hopId,
      badge: entryPoint.kind === 'http_route' ? 'HTTP' : 'ENTRY',
      badgeTone: 'blue',
      title: entryPoint.label,
      durationMs: 0,
      detail: `Static AST entry at ${entryPoint.file}:${String(entryPoint.line)} (no live trace attached)`,
      entryPoints: [
        {
          id: entryPoint.id,
          label: entryPoint.label,
          summary: `${entryPoint.file}:${String(entryPoint.line)}`,
          highlighted: true,
        },
      ],
    },
  ];

  const operationFields: WorkbenchOperationField[] = [
    {
      token: entryPoint.label,
      entryPointId: entryPoint.id,
      hopId,
      label: entryPoint.kind,
    },
  ];

  let linkedUiFrames: LinkedUiFramesResult | undefined;
  if (options.appId === 'portfolio') {
    try {
      const pwManifest = discoverPortfolioPlaywrightAssets(
        options.repoPath,
        ref,
      );
      if (pwManifest.artifacts.length > 0) {
        linkedUiFrames = linkPlaywrightFramesToSteps({
          manifest: pwManifest,
          stepModel,
          codeMap,
        });
      }
    } catch {
      linkedUiFrames = undefined;
    }
  }

  const visualStage = buildVisualStageForCase({
    codeMap,
    stepModel,
    ...(linkedUiFrames !== undefined ? { linkedUiFrames } : {}),
  });

  const prReview = buildPrReviewModel({
    headCommitSha: codeMap.manifest.commitSha,
    codeMap,
    stepModel,
    historyLedger,
  });

  return {
    id: caseId.length > 0 ? caseId : options.appId,
    title: options.title ?? `${options.appId} — ${entryPoint.label}`,
    appId: options.appId,
    commitSha: codeMap.manifest.commitSha,
    branchLabel: options.branchLabel ?? ref,
    source: 'real_codemap',
    traceId,
    statusLabel: "Static AST · Can't tell (no trace)",
    totalDurationMs: 0,
    subtitle: `Read-only CodeMap & HistoryLedger extracted from ${options.appId} at ${codeMap.manifest.commitSha.slice(0, 7)}.`,
    operationKind: entryPoint.kind,
    operationText: entryPoint.label,
    operationFields,
    hops,
    codeMap,
    stepModel,
    historyLedger,
    correlatedLogs: maskedTrace.logs,
    visualStage,
    stepFrameBindings: linkedUiFrames?.stepFrameBindings ?? {},
    prReview,
  };
}
