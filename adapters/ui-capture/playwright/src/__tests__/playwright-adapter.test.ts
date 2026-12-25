import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  validateVisualStage,
  type CodeMap,
  type EntryPointKind,
  type ExecutionStep,
  type StepModel,
  type VisualStage,
} from '@rewind/core-model';
import {
  discoverPlaywrightAssets,
  linkPlaywrightFramesToSteps,
  sanitizeScreenshotRef,
  type PlaywrightCaptureManifest,
} from '../index.js';

const REPO_A = process.env['REWIND_REPO_A'] ?? '';
const REPO_A_REF = '03954ff';

function makeCodeMap(
  entryPointId: string,
  entryPointKind: EntryPointKind = 'server_action',
  commitSha = '03954ff64e4349e8a5080523a11edd5e20af7a99',
): CodeMap {
  return {
    manifest: {
      schemaVersion: SCHEMA_VERSION,
      appId: 'repo-a',
      commitSha,
      compilerVersion: 'typescript@5.9.3',
      contentHash: 'hash-1',
      languages: ['typescript'],
      sourceFileCount: 1,
    },
    entryPoints: [
      {
        id: entryPointId,
        kind: entryPointKind,
        symbol: 'sendMessage',
        label: 'sendMessage',
        file: 'app/actions/send-message.ts',
        line: 10,
        commitSha,
        astHash: 'ast-entry',
        language: 'typescript',
      },
    ],
    nodes: [],
    boundaryEdges: [],
  };
}

function makeStep(
  stepNumber: number,
  kind: ExecutionStep['kind'],
  symbol: string,
  overrides: Partial<ExecutionStep> = {},
): ExecutionStep {
  return {
    stepId: `step-${stepNumber}`,
    stepNumber,
    nodeId: `node-${stepNumber}`,
    kind,
    symbol,
    location: { file: 'app/actions/send-message.ts', line: stepNumber * 10 },
    depth: stepNumber === 1 ? 0 : 1,
    certainty: 'Evidenced',
    certaintyReason: 'Matched telemetry',
    evidence: [],
    untakenArms: [],
    boundaryEdges: [],
    ...overrides,
  };
}

function makeStepModel(
  entryPointId: string,
  steps: readonly ExecutionStep[],
  commitSha = '03954ff64e4349e8a5080523a11edd5e20af7a99',
): StepModel {
  return {
    schemaVersion: SCHEMA_VERSION,
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    commitSha,
    entryPointId,
    certaintySummary: {
      evidenced: steps.length,
      inferred: 0,
      cantTell: 0,
    },
    steps,
    dataTimeline: [],
    warnings: [],
  };
}

describe('sanitizeScreenshotRef', () => {
  it('accepts safe repo-relative asset paths and safe SVG/PNG data URIs', () => {
    expect(sanitizeScreenshotRef('send-message-button-debug.png')).toBe(
      'send-message-button-debug.png',
    );
    expect(sanitizeScreenshotRef('public/projects/agent-page.png')).toBe(
      'public/projects/agent-page.png',
    );
    expect(sanitizeScreenshotRef('captures/shot.webp')).toBe('captures/shot.webp');
    expect(sanitizeScreenshotRef('captures/shot.jpg')).toBe('captures/shot.jpg');
    expect(sanitizeScreenshotRef('captures/shot.jpeg')).toBe('captures/shot.jpeg');
    expect(sanitizeScreenshotRef('captures/diagram.svg')).toBe('captures/diagram.svg');

    const safeSvg =
      'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>';
    expect(sanitizeScreenshotRef(safeSvg)).toBe(safeSvg);

    const safeBase64Svg = 'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMTAiPjwvc3ZnPg==';
    expect(sanitizeScreenshotRef(safeBase64Svg)).toBe(safeBase64Svg);

    const safePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    expect(sanitizeScreenshotRef(safePng)).toBe(safePng);
  });

  it('rejects traversal, absolute paths, protocols, null bytes, and SVG script injection', () => {
    expect(sanitizeScreenshotRef(undefined)).toBeUndefined();
    expect(sanitizeScreenshotRef('')).toBeUndefined();
    expect(sanitizeScreenshotRef('../etc/passwd')).toBeUndefined();
    expect(sanitizeScreenshotRef('../secret.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('a/../b.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('/abs/path.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('dir\\shot.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('bad\0path.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeScreenshotRef('javascript:alert(1)//.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('http://evil.example/a.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('https://evil.example/a.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<svg><script>alert(1)</script></svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<svg>%3Cscript%3Ealert(1)%3C/script%3E</svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef(
        `data:image/svg+xml;base64,${Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64')}`,
      ),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<svg onload=alert(1)></svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<svg><foreignObject><body xmlns="http://www.w3.org/1999/xhtml">x</body></foreignObject></svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<svg><animate attributeName="href" /></svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<svg><use href="#x" /></svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<svg><a href="javascript:alert(1)">x</a></svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef(
        `data:image/svg+xml;base64,${encodeURIComponent(Buffer.from('<svg onload="alert(1)"></svg>').toString('base64'))}`,
      ),
    ).toBeUndefined();
    expect(sanitizeScreenshotRef('%2e%2e/etc/passwd.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('./relative.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('a//b.png')).toBeUndefined();
    expect(sanitizeScreenshotRef('shot.png?token=1')).toBeUndefined();
    expect(sanitizeScreenshotRef('shot.png#hash')).toBeUndefined();
    expect(sanitizeScreenshotRef('data:image/png;x,foo')).toBeUndefined();
    expect(sanitizeScreenshotRef('data:image/png;base64,not!base64')).toBeUndefined();

    const wireframeSvg = `data:image/svg+xml;utf8,${encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" rx="12" fill="#0f172a"/><text x="116" y="51" font-family="sans-serif">Repo A</text></svg>',
    )}`;
    expect(sanitizeScreenshotRef(wireframeSvg)).toBe(wireframeSvg);
  });

  it('enforces strict SVG headers, UTF-8 decoding, static element allowlist, and blocks XML/CSS/scheme vectors', () => {
    const utf8Explicit =
      'data:image/svg+xml;charset=utf-8,<svg xmlns="http://www.w3.org/2000/svg"><g><path d="M0 0 L10 10"/></g></svg>';
    expect(sanitizeScreenshotRef(utf8Explicit)).toBe(utf8Explicit);

    const utf8Base64 = `data:image/svg+xml;charset=utf-8;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"><stop offset="0%"/></linearGradient></defs><rect width="10" height="10"/></svg>',
    ).toString('base64')}`;
    expect(sanitizeScreenshotRef(utf8Base64)).toBe(utf8Base64);

    // Reject disallowed headers / charsets
    expect(
      sanitizeScreenshotRef(
        `data:image/svg+xml;charset=utf-16le;base64,${Buffer.from('<svg></svg>', 'utf16le').toString('base64')}`,
      ),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;foo=bar,<svg></svg>'),
    ).toBeUndefined();

    // Reject invalid UTF-8 base64 & NUL bytes
    expect(
      sanitizeScreenshotRef(
        `data:image/svg+xml;base64,${Buffer.from([0xff, 0xfe, 0x3c]).toString('base64')}`,
      ),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef(
        `data:image/svg+xml;base64,${Buffer.from('<svg>\0</svg>').toString('base64')}`,
      ),
    ).toBeUndefined();

    // Reject XML PI, DOCTYPE/ENTITY, and namespaced tags
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<?xml version="1.0"?><svg></svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<!DOCTYPE svg><svg></svg>'),
    ).toBeUndefined();
    expect(
      sanitizeScreenshotRef('data:image/svg+xml;utf8,<svg><svg:script>alert(1)</svg:script></svg>'),
    ).toBeUndefined();

    // Reject active/non-static SVG elements and unsafe attributes/schemes
    for (const badSvg of [
      '<svg><object data="x"></object></svg>',
      '<svg><embed src="x"/></svg>',
      '<svg><image href="https://evil.example/a.png"/></svg>',
      '<svg><style>@import "https://evil.example/a.css";</style></svg>',
      '<svg><animateTransform attributeName="transform"/></svg>',
      '<svg><rect style="background:url(https://evil.example/x)"/></svg>',
      '<svg><rect fill="url(#p)"/></svg>',
      '<svg><text data="data:text/html,hi">x</text></svg>',
      '<svg><text x="1" y="1" href="vbscript:msgbox(1)">x</text></svg>',
      '<svg><rect xlink:href="#x"/></svg>',
    ]) {
      expect(
        sanitizeScreenshotRef(`data:image/svg+xml;utf8,${encodeURIComponent(badSvg)}`),
      ).toBeUndefined();
      expect(
        sanitizeScreenshotRef(
          `data:image/svg+xml;base64,${Buffer.from(badSvg).toString('base64')}`,
        ),
      ).toBeUndefined();
    }
  });
});

describe('linkPlaywrightFramesToSteps', () => {
  it('returns empty frames and bindings when manifest has no artifacts', () => {
    const codeMap = makeCodeMap('ep-send');
    const stepModel = makeStepModel('ep-send', [
      makeStep(1, 'entry', 'sendMessage'),
      makeStep(2, 'service', 'resend.emails.send'),
      makeStep(3, 'return', 'sendMessage'),
    ]);
    const manifest: PlaywrightCaptureManifest = {
      appId: 'repo-a',
      commitSha: codeMap.manifest.commitSha,
      specFiles: ['tests/repo-a.spec.ts'],
      artifacts: [],
    };

    const result = linkPlaywrightFramesToSteps({ manifest, stepModel, codeMap });
    expect(result).toEqual({
      uiFrames: [],
      stepFrameBindings: {},
    });
  });

  it('binds entry/return/throw directly and shares active frame across internal server steps', () => {
    const codeMap = makeCodeMap('ep-send', 'server_action');
    const stepModel = makeStepModel('ep-send', [
      makeStep(1, 'entry', 'sendMessage'),
      makeStep(2, 'branch', 'validateForm'),
      makeStep(3, 'branch_arm', 'then'),
      makeStep(4, 'flag', 'maintenanceMode'),
      makeStep(5, 'service', 'resend.emails.send'),
      makeStep(6, 'call', 'formatPayload'),
      makeStep(7, 'log', 'auditSubmit'),
      makeStep(8, 'return', 'sendMessage'),
    ]);

    const manifest: PlaywrightCaptureManifest = {
      appId: 'repo-a',
      commitSha: codeMap.manifest.commitSha,
      specFiles: ['tests/repo-a.spec.ts'],
      artifacts: [
        {
          frameId: 'frame-after',
          timestampOffsetMs: 320,
          label: 'Confirmation toast rendered',
          screenshotRef: 'public/projects/agent-page.png',
          viewport: { width: 1280, height: 800 },
          webVitals: { lcpMs: 1100, inpMs: 42 },
          stepMatchHint: { phase: 'after_action' },
        },
        {
          frameId: 'frame-before',
          timestampOffsetMs: 0,
          label: 'Contact form ready',
          screenshotRef: '../unsafe-path.png',
          viewport: { width: 1280, height: 800 },
          stepMatchHint: { phase: 'before_action' },
        },
        {
          frameId: 'frame-flight',
          timestampOffsetMs: 120,
          label: 'Submit button pending',
          screenshotRef: 'send-message-button-debug.png',
          viewport: { width: 1280, height: 800 },
          stepMatchHint: { phase: 'in_flight' },
        },
      ],
    };

    const result = linkPlaywrightFramesToSteps({ manifest, stepModel, codeMap });

    expect(result.uiFrames.map((f) => f.frameId)).toEqual([
      'frame-before',
      'frame-flight',
      'frame-after',
    ]);
    expect(result.uiFrames[0]?.screenshotRef).toBeUndefined();
    expect('screenshotRef' in (result.uiFrames[0] ?? {})).toBe(false);
    expect(result.uiFrames[1]?.screenshotRef).toBe('send-message-button-debug.png');

    expect(result.stepFrameBindings['1']).toEqual({
      frameId: 'frame-before',
      bindingKind: 'direct_ui_boundary',
    });
    for (const stepNum of ['2', '3', '4', '5', '6', '7']) {
      expect(result.stepFrameBindings[stepNum]).toEqual({
        frameId: 'frame-before',
        bindingKind: 'shared_server_step',
      });
    }
    expect(result.stepFrameBindings['8']).toEqual({
      frameId: 'frame-after',
      bindingKind: 'direct_ui_boundary',
    });

    const stage: VisualStage = {
      schemaVersion: SCHEMA_VERSION,
      commitSha: codeMap.manifest.commitSha,
      entryPointId: codeMap.entryPoints[0]!.id,
      availableModes: ['ui_verification'],
      steps: stepModel.steps.map((s) => ({
        stepNumber: s.stepNumber,
        executionStepId: s.stepId,
        caption: s.symbol,
        activeArchitectureNodeIds: [],
        activeArchitectureEdgeIds: [],
        uiFrameId: result.stepFrameBindings[String(s.stepNumber)]!.frameId,
      })),
      architecture: { nodes: [], edges: [] },
      uiFrames: result.uiFrames,
      stateMachine: { initialState: 'idle', states: ['idle'], transitions: [] },
      safetyProperties: [],
    };
    expect(validateVisualStage(stage).ok).toBe(true);
    expect(JSON.parse(JSON.stringify(result.stepFrameBindings))).toEqual(
      result.stepFrameBindings,
    );
  });

  it('prefers in_flight on entry when before_action is absent and falls back cleanly on throw', () => {
    const codeMap = makeCodeMap('ep-send', 'server_action');
    const stepModel = makeStepModel('ep-send', [
      makeStep(1, 'entry', 'sendMessage'),
      makeStep(2, 'service', 'resend.emails.send'),
      makeStep(3, 'throw', 'ResendError'),
    ]);
    const manifest: PlaywrightCaptureManifest = {
      appId: 'repo-a',
      commitSha: codeMap.manifest.commitSha,
      specFiles: ['tests/repo-a.spec.ts'],
      artifacts: [
        {
          frameId: 'frame-flight',
          timestampOffsetMs: 50,
          label: 'Submitting',
          screenshotRef: 'send-message-button-debug.png',
          stepMatchHint: { phase: 'in_flight' },
        },
        {
          frameId: 'frame-after',
          timestampOffsetMs: 150,
          label: 'Completed',
          screenshotRef: 'public/projects/agent-page.png',
          stepMatchHint: { phase: 'after_action' },
        },
      ],
    };

    const result = linkPlaywrightFramesToSteps({ manifest, stepModel, codeMap });
    expect(result.stepFrameBindings['1']).toEqual({
      frameId: 'frame-flight',
      bindingKind: 'direct_ui_boundary',
    });
    expect(result.stepFrameBindings['2']).toEqual({
      frameId: 'frame-flight',
      bindingKind: 'shared_server_step',
    });
    expect(result.stepFrameBindings['3']).toEqual({
      frameId: 'frame-after',
      bindingKind: 'direct_ui_boundary',
    });
  });

  it('prefers error phase on throw steps and supports ui_trigger + explicit stepMatchHint', () => {
    const codeMap = makeCodeMap('ep-ui', 'ui_trigger');
    const stepModel = makeStepModel('ep-ui', [
      makeStep(1, 'handler', 'ContactSection', { nodeId: 'ep-ui', depth: 0 }),
      makeStep(2, 'call', 'invokeSubmit', { depth: 1 }),
      makeStep(3, 'service', 'resend.emails.send', { depth: 1 }),
      makeStep(4, 'throw', 'ResendError', { depth: 1 }),
    ]);

    const manifest: PlaywrightCaptureManifest = {
      appId: 'repo-a',
      commitSha: codeMap.manifest.commitSha,
      specFiles: ['tests/button-debug.spec.ts'],
      artifacts: [
        {
          frameId: 'frame-ui-start',
          timestampOffsetMs: 0,
          label: 'Form focused',
          screenshotRef: 'interest-contract-focus.png',
          stepMatchHint: { phase: 'before_action' },
        },
        {
          frameId: 'frame-invoke',
          timestampOffsetMs: 80,
          label: 'Button spinner active',
          screenshotRef: 'send-message-button-debug.png',
          stepMatchHint: { kind: 'call', symbolIncludes: 'invokeSubmit', phase: 'in_flight' },
        },
        {
          frameId: 'frame-error',
          timestampOffsetMs: 220,
          label: 'Error banner displayed',
          screenshotRef: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"></svg>',
          stepMatchHint: { phase: 'error' },
        },
      ],
    };

    const result = linkPlaywrightFramesToSteps({ manifest, stepModel, codeMap });

    expect(result.stepFrameBindings['1']).toEqual({
      frameId: 'frame-ui-start',
      bindingKind: 'direct_ui_boundary',
    });
    expect(result.stepFrameBindings['2']).toEqual({
      frameId: 'frame-invoke',
      bindingKind: 'direct_ui_boundary',
    });
    expect(result.stepFrameBindings['3']).toEqual({
      frameId: 'frame-invoke',
      bindingKind: 'shared_server_step',
    });
    expect(result.stepFrameBindings['4']).toEqual({
      frameId: 'frame-error',
      bindingKind: 'direct_ui_boundary',
    });
  });

  it('binds isErrorStep (throw boundaryEdge on non-throw step) directly and restricts return direct binding to entry-level returns', () => {
    const codeMap = makeCodeMap('ep-send', 'server_action');
    const stepModel = makeStepModel('ep-send', [
      makeStep(1, 'entry', 'sendMessage', { depth: 0 }),
      makeStep(2, 'service', 'helperCall', { depth: 1 }),
      makeStep(3, 'return', 'helperCallReturn', { depth: 2 }),
      makeStep(4, 'call', 'validateThrows', {
        depth: 1,
        boundaryEdges: [
          {
            id: 'edge-throw',
            kind: 'throw',
            sourceNodeId: 'node-4',
            target: 'ValidationError',
            staticKey: null,
            resolved: true,
            location: {
              file: 'app/actions/send-message.ts',
              line: 40,
            },
          },
        ],
      }),
      makeStep(5, 'branch', 'ifOk', { depth: 1 }),
      makeStep(6, 'branch_arm', 'then', { depth: 2 }),
      makeStep(7, 'return', 'sendMessageReturn', { depth: 3 }),
    ]);

    const manifest: PlaywrightCaptureManifest = {
      appId: 'repo-a',
      commitSha: codeMap.manifest.commitSha,
      specFiles: ['tests/repo-a.spec.ts'],
      artifacts: [
        {
          frameId: 'frame-before',
          timestampOffsetMs: 0,
          label: 'Before',
          screenshotRef: 'before.png',
          stepMatchHint: { phase: 'before_action' },
        },
        {
          frameId: 'frame-error',
          timestampOffsetMs: 100,
          label: 'Error',
          screenshotRef: 'error.png',
          stepMatchHint: { phase: 'error' },
        },
        {
          frameId: 'frame-after',
          timestampOffsetMs: 200,
          label: 'After',
          screenshotRef: 'after.png',
          stepMatchHint: { phase: 'after_action' },
        },
      ],
    };

    const result = linkPlaywrightFramesToSteps({ manifest, stepModel, codeMap });

    // Nested return inside service helper subtree (step 3) must NOT bind directly
    expect(result.stepFrameBindings['3']).toEqual({
      frameId: 'frame-before',
      bindingKind: 'shared_server_step',
    });
    // Non-throw step with a throw boundaryEdge (isErrorStep) binds directly to error phase
    expect(result.stepFrameBindings['4']).toEqual({
      frameId: 'frame-error',
      bindingKind: 'direct_ui_boundary',
    });
    // Entry-level return inside branch_arm (not inside service subtree) binds directly
    expect(result.stepFrameBindings['7']).toEqual({
      frameId: 'frame-after',
      bindingKind: 'direct_ui_boundary',
    });
  });
});

describe('discoverPlaywrightAssets', () => {
  const hasRepoARepo =
    REPO_A.length > 0 && fs.existsSync(REPO_A);

  it('rejects option-like or unsafe git refs before invoking git', () => {
    expect(() =>
      discoverPlaywrightAssets(process.cwd(), '--output=/tmp/pwn'),
    ).toThrow(/unsafe git ref/i);
    expect(() =>
      discoverPlaywrightAssets(process.cwd(), '-n1'),
    ).toThrow(/unsafe git ref/i);
    expect(() =>
      discoverPlaywrightAssets(process.cwd(), 'main;echo pwn'),
    ).toThrow(/unsafe git ref/i);
  });

  it.skipIf(!hasRepoARepo)(
    'discovers repo-a specs and committed screenshots deterministically via read-only git',
    () => {
      const first = discoverPlaywrightAssets(REPO_A, REPO_A_REF);
      const second = discoverPlaywrightAssets(REPO_A, REPO_A_REF);

      expect(JSON.stringify(first)).toBe(JSON.stringify(second));
      expect(first.appId).toBe(path.basename(path.resolve(REPO_A)));
      expect(first.commitSha.startsWith(REPO_A_REF)).toBe(true);
      expect(first.specFiles).toContain('tests/accessibility.spec.ts');
      expect(first.specFiles).toContain('tests/performance.spec.ts');

      const refs = first.artifacts.map((artifact) => artifact.screenshotRef);
      expect(refs).toContain('send-message-button-debug.png');
      expect(refs).toContain('interest-contract-focus.png');
      expect(refs).toContain('interest-hiring-focus.png');
      expect(refs).toContain('interest-opensource-focus.png');

      for (const artifact of first.artifacts) {
        expect(artifact.viewport).toEqual({ width: 1280, height: 800 });
        expect(artifact.stepMatchHint?.phase).toBeDefined();
        expect(sanitizeScreenshotRef(artifact.screenshotRef)).toBe(artifact.screenshotRef);
      }

      const codeMap = makeCodeMap('ep-send', 'server_action', first.commitSha);
      const stepModel = makeStepModel(
        'ep-send',
        [
          makeStep(1, 'entry', 'sendMessage'),
          makeStep(2, 'service', 'resend.emails.send'),
          makeStep(3, 'return', 'sendMessage'),
        ],
        first.commitSha,
      );
      const linked = linkPlaywrightFramesToSteps({
        manifest: first,
        stepModel,
        codeMap,
      });
      expect(linked.uiFrames.length).toBe(first.artifacts.length);
      expect(linked.stepFrameBindings['1']?.bindingKind).toBe('direct_ui_boundary');
      expect(linked.stepFrameBindings['2']?.bindingKind).toBe('shared_server_step');
      expect(linked.stepFrameBindings['3']?.bindingKind).toBe('direct_ui_boundary');
    },
  );

  it('discovers non-ASCII spec and image filenames cleanly using -c core.quotepath=false and -z', () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-pw-utf8-'));
    try {
      fs.mkdirSync(path.join(tmpRepo, 'tests'), { recursive: true });
      fs.mkdirSync(path.join(tmpRepo, 'captures'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRepo, 'tests', 'café.spec.ts'),
        'export const x = 1;\n',
        'utf8',
      );
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      fs.writeFileSync(path.join(tmpRepo, 'captures', 'résumé-after.png'), tinyPng);

      execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Rewind Test'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.email', 'rewind-test@example.invalid'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });
      execFileSync('git', ['add', '.'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'add utf8 assets'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });

      const manifest = discoverPlaywrightAssets(tmpRepo, 'HEAD');
      expect(manifest.specFiles).toEqual(['tests/café.spec.ts']);
      // Sanitizer keeps ASCII relative paths; ensure ls-tree -z decoded the UTF-8 spec filename without quotes
      expect(manifest.specFiles[0]).not.toContain('"');
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
