import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type {
  CodeMap,
  ExecutionStep,
  StepModel,
  UiVerificationFrame,
  WebVitalsSnapshot,
} from '@rewind/core-model';
import type {
  LinkedUiFramesResult,
  PlaywrightCaptureManifest,
  PlaywrightFrameArtifact,
  StepFrameBinding,
  StepMatchHint,
} from './types.js';

type Phase = NonNullable<StepMatchHint['phase']>;

const ALLOWED_IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp|svg)$/i;
const SPEC_FILE_PATTERN = /^(?:tests|e2e)\/.*\.spec\.(?:ts|tsx|js|jsx)$/;
const COMMITTED_IMAGE_PATTERN = /\.(?:png|webp)$/i;
const SAFE_PNG_DATA_URI_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const SAFE_RELATIVE_ASSET_PATH_RE = /^[A-Za-z0-9._/-]+$/;
const ALLOWED_SVG_DATA_HEADERS: ReadonlySet<string> = new Set([
  'data:image/svg+xml;utf8',
  'data:image/svg+xml;charset=utf-8',
  'data:image/svg+xml;base64',
  'data:image/svg+xml;charset=utf-8;base64',
]);
const ALLOWED_SVG_ELEMENTS: ReadonlySet<string> = new Set([
  'svg',
  'g',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'path',
  'text',
  'tspan',
  'title',
  'desc',
  'defs',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'mask',
]);
const UNSAFE_SVG_CONTENT_PATTERNS: readonly RegExp[] = [
  /<\?/,
  /<!/,
  /<\s*\/?\s*[a-z_][\w.-]*:/i,
  /\bon[a-z0-9_-]*\s*=/i,
  /\bjavascript\s*:/i,
  /\bvbscript\s*:/i,
  /\bdata\s*:/i,
  /\bxlink:href\s*=/i,
  /\bhref\s*=/i,
  /\bstyle\s*=/i,
  /url\s*\(/i,
  /@import\b/i,
];
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^{}~-]+$/;

function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith('-') ||
    !SAFE_GIT_REF_RE.test(trimmed)
  ) {
    throw new Error(`Invalid or unsafe git ref rejected: "${ref}"`);
  }
  return trimmed;
}

const INTERNAL_SERVER_STEP_KINDS = new Set<string>([
  'branch',
  'branch_arm',
  'service',
  'call',
  'flag',
  'log',
]);

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasOnlySafeStaticSvgElements(svgText: string): boolean {
  let hasRootSvg = false;
  let searchFrom = 0;

  while (searchFrom < svgText.length) {
    const ltIdx = svgText.indexOf('<', searchFrom);
    if (ltIdx === -1) {
      break;
    }
    const slice = svgText.slice(ltIdx);
    const match = /^<\s*\/?\s*([a-zA-Z_][\w.-]*)(?=[\s/>])/.exec(slice);
    if (match === null || match[1] === undefined) {
      return false;
    }
    const tagName = match[1].toLowerCase();
    if (!ALLOWED_SVG_ELEMENTS.has(tagName)) {
      return false;
    }
    if (tagName === 'svg') {
      hasRootSvg = true;
    }
    searchFrom = ltIdx + 1;
  }

  return hasRootSvg;
}

function isSafeSvgText(svgText: string): boolean {
  if (svgText.length === 0 || svgText.includes('\0')) {
    return false;
  }
  if (UNSAFE_SVG_CONTENT_PATTERNS.some((pattern) => pattern.test(svgText))) {
    return false;
  }
  return hasOnlySafeStaticSvgElements(svgText);
}

function isSafeSvgDataUri(header: string, payload: string): boolean {
  if (!ALLOWED_SVG_DATA_HEADERS.has(header)) {
    return false;
  }

  let urlDecoded: string;
  try {
    urlDecoded = decodeURIComponent(payload);
  } catch {
    return false;
  }

  if (header.endsWith(';base64')) {
    const cleaned = urlDecoded.replace(/\s+/g, '');
    if (cleaned.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
      return false;
    }
    let decodedSvg: string;
    try {
      const bytes = Buffer.from(cleaned, 'base64');
      decodedSvg = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return false;
    }
    return isSafeSvgText(decodedSvg);
  }

  return isSafeSvgText(urlDecoded);
}

/**
 * Sanitizes a screenshot reference so only safe SVG/PNG data URIs or
 * constrained repo-relative image paths are accepted.
 */
export function sanitizeScreenshotRef(ref: string | undefined): string | undefined {
  if (ref === undefined || ref.length === 0 || ref.includes('\0') || ref !== ref.trim()) {
    return undefined;
  }

  const lower = ref.toLowerCase();
  if (lower.startsWith('data:')) {
    const commaIndex = ref.indexOf(',');
    if (commaIndex === -1 || commaIndex >= ref.length - 1) {
      return undefined;
    }
    const header = lower.slice(0, commaIndex);
    const payload = ref.slice(commaIndex + 1);

    if (lower.startsWith('data:image/svg+xml;')) {
      return isSafeSvgDataUri(header, payload) ? ref : undefined;
    }
    if (lower.startsWith('data:image/png;')) {
      return SAFE_PNG_DATA_URI_RE.test(ref) ? ref : undefined;
    }
    return undefined;
  }

  if (
    ref.startsWith('/') ||
    ref.includes('//') ||
    !SAFE_RELATIVE_ASSET_PATH_RE.test(ref) ||
    !ALLOWED_IMAGE_EXT_PATTERN.test(ref)
  ) {
    return undefined;
  }

  const segments = ref.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return undefined;
  }

  const lastSlash = ref.lastIndexOf('/');
  const baseName = lastSlash === -1 ? ref : ref.slice(lastSlash + 1);
  const dotIndex = baseName.lastIndexOf('.');
  if (dotIndex <= 0) {
    return undefined;
  }

  return ref;
}

function normalizeWebVitals(vitals: WebVitalsSnapshot): WebVitalsSnapshot {
  return {
    ...(vitals.lcpMs !== undefined ? { lcpMs: vitals.lcpMs } : {}),
    ...(vitals.inpMs !== undefined ? { inpMs: vitals.inpMs } : {}),
    ...(vitals.cls !== undefined ? { cls: vitals.cls } : {}),
    ...(vitals.ttfbMs !== undefined ? { ttfbMs: vitals.ttfbMs } : {}),
  };
}

function toUiVerificationFrame(artifact: PlaywrightFrameArtifact): UiVerificationFrame {
  const safeScreenshotRef = sanitizeScreenshotRef(artifact.screenshotRef);
  return {
    frameId: artifact.frameId,
    timestampOffsetMs: artifact.timestampOffsetMs,
    label: artifact.label,
    ...(safeScreenshotRef !== undefined ? { screenshotRef: safeScreenshotRef } : {}),
    ...(artifact.viewport !== undefined
      ? {
          viewport: {
            width: artifact.viewport.width,
            height: artifact.viewport.height,
          },
        }
      : {}),
    ...(artifact.webVitals !== undefined
      ? { webVitals: normalizeWebVitals(artifact.webVitals) }
      : {}),
  };
}

function matchesExplicitHint(
  hint: StepMatchHint | undefined,
  step: ExecutionStep,
): boolean {
  if (hint === undefined) {
    return false;
  }
  if (hint.kind === undefined && hint.symbolIncludes === undefined) {
    return false;
  }
  if (hint.kind !== undefined && hint.kind !== step.kind) {
    return false;
  }
  if (hint.symbolIncludes !== undefined && !step.symbol.includes(hint.symbolIncludes)) {
    return false;
  }
  return true;
}

function isUiTriggerBoundaryStep(
  step: ExecutionStep,
  entryPointKind: string | undefined,
  entryPointId: string,
): boolean {
  if (entryPointKind !== 'ui_trigger') {
    return false;
  }
  return (
    step.kind === 'entry' ||
    step.kind === 'handler' ||
    step.nodeId === entryPointId ||
    (step.depth === 0 && !INTERNAL_SERVER_STEP_KINDS.has(step.kind))
  );
}

function getPreferredPhases(
  step: ExecutionStep,
  isErrorStep: boolean,
  isUiTriggerStep: boolean,
): readonly Phase[] {
  if (isErrorStep) {
    return ['error', 'after_action', 'in_flight', 'before_action'];
  }
  if (step.kind === 'return') {
    return ['after_action', 'in_flight', 'before_action'];
  }
  if (step.kind === 'entry' || isUiTriggerStep) {
    return ['before_action', 'in_flight', 'after_action'];
  }
  return ['in_flight', 'before_action', 'after_action', 'error'];
}

function pickArtifactByPhases(
  candidates: readonly PlaywrightFrameArtifact[],
  preferredPhases: readonly Phase[],
  preferLastOnFallback: boolean,
): PlaywrightFrameArtifact | undefined {
  for (const phase of preferredPhases) {
    const matched = candidates.find((artifact) => artifact.stepMatchHint?.phase === phase);
    if (matched !== undefined) {
      return matched;
    }
  }
  if (candidates.length === 0) {
    return undefined;
  }
  return preferLastOnFallback ? candidates[candidates.length - 1] : candidates[0];
}

/**
 * Links Playwright verification frames to Step-Through execution steps.
 * Only client/UI boundary steps (`ui_trigger`, `entry`, `return`, `throw`, or explicit
 * `stepMatchHint` matches) receive direct bindings; internal server steps inherit the
 * active in-flight frame (`bindingKind: 'shared_server_step'`).
 */
export function linkPlaywrightFramesToSteps({
  manifest,
  stepModel,
  codeMap,
}: {
  readonly manifest: PlaywrightCaptureManifest;
  readonly stepModel: StepModel;
  readonly codeMap: CodeMap;
}): LinkedUiFramesResult {
  const sortedArtifacts = [...manifest.artifacts].sort(
    (a, b) => a.timestampOffsetMs - b.timestampOffsetMs || compareAscii(a.frameId, b.frameId),
  );
  const uiFrames = sortedArtifacts.map(toUiVerificationFrame);

  if (uiFrames.length === 0) {
    return {
      uiFrames: [],
      stepFrameBindings: {},
    };
  }

  const entryPoint = codeMap.entryPoints.find((ep) => ep.id === stepModel.entryPointId);
  const nodeById = new Map(codeMap.nodes.map((node) => [node.id, node]));
  const hasServiceAncestor = (nodeId: string): boolean => {
    const visited = new Set<string>();
    let current = nodeById.get(nodeId)?.parentId ?? null;
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const parent = nodeById.get(current);
      if (parent === undefined) {
        break;
      }
      if (parent.kind === 'service') {
        return true;
      }
      current = parent.parentId;
    }
    return false;
  };
  const sortedSteps = [...stepModel.steps].sort((a, b) => a.stepNumber - b.stepNumber);
  const bindings: Record<string, StepFrameBinding> = {};
  const serviceDepthStack: number[] = [];
  let activeFrameId: string | undefined;

  for (const step of sortedSteps) {
    while (
      serviceDepthStack.length > 0 &&
      serviceDepthStack[serviceDepthStack.length - 1]! >= step.depth
    ) {
      serviceDepthStack.pop();
    }
    const insideServiceSubtree =
      serviceDepthStack.length > 0 || hasServiceAncestor(step.nodeId);
    if (step.kind === 'service') {
      serviceDepthStack.push(step.depth);
    }

    const explicitMatches = sortedArtifacts.filter((artifact) =>
      matchesExplicitHint(artifact.stepMatchHint, step),
    );
    const uiTriggerBoundary = isUiTriggerBoundaryStep(
      step,
      entryPoint?.kind,
      stepModel.entryPointId,
    );
    const isErrorStep =
      step.kind === 'throw' || step.boundaryEdges.some((edge) => edge.kind === 'throw');
    const isDirectBoundary =
      step.kind === 'entry' ||
      (step.kind === 'return' && !insideServiceSubtree) ||
      isErrorStep ||
      uiTriggerBoundary ||
      explicitMatches.length > 0;

    if (isDirectBoundary) {
      const candidates = explicitMatches.length > 0 ? explicitMatches : sortedArtifacts;
      const preferredPhases = getPreferredPhases(step, isErrorStep, uiTriggerBoundary);
      const preferLast =
        explicitMatches.length === 0 && (step.kind === 'return' || isErrorStep);
      const chosen = pickArtifactByPhases(candidates, preferredPhases, preferLast);

      if (chosen !== undefined) {
        activeFrameId = chosen.frameId;
        bindings[String(step.stepNumber)] = {
          frameId: chosen.frameId,
          bindingKind: 'direct_ui_boundary',
        };
      }
      continue;
    }

    if (activeFrameId === undefined) {
      const fallback = pickArtifactByPhases(
        sortedArtifacts,
        ['in_flight', 'before_action', 'after_action'],
        false,
      );
      if (fallback !== undefined) {
        activeFrameId = fallback.frameId;
      }
    }

    if (activeFrameId !== undefined) {
      bindings[String(step.stepNumber)] = {
        frameId: activeFrameId,
        bindingKind: 'shared_server_step',
      };
    }
  }

  return {
    uiFrames,
    stepFrameBindings: bindings,
  };
}

function isOutsideNodeModules(filePath: string): boolean {
  return !filePath.startsWith('node_modules/') && !filePath.includes('/node_modules/');
}

function toFrameId(filePath: string): string {
  const slug = filePath
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  const hash = createHash('sha256').update(filePath).digest('hex').slice(0, 8);
  return `pw-${slug}-${hash}`;
}

function formatArtifactLabel(filePath: string): string {
  const baseName = path.posix.basename(filePath);
  const withoutExt = baseName.replace(/\.[^.]+$/, '');
  const words = withoutExt.split(/[-_]+/).filter((part) => part.length > 0);
  if (words.length === 0) {
    return filePath;
  }
  const sentence = words.join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function inferSpecPhase(filePath: string): Phase {
  const lower = filePath.toLowerCase();
  if (lower.includes('error') || lower.includes('fail')) {
    return 'error';
  }
  if (lower.includes('debug') || lower.includes('submit') || lower.includes('flight')) {
    return 'in_flight';
  }
  if (
    lower.includes('after') ||
    lower.includes('result') ||
    lower.includes('success') ||
    lower.startsWith('public/projects/')
  ) {
    return 'after_action';
  }
  return 'before_action';
}

/**
 * Discovers committed Playwright test specs and screenshot assets from a target
 * repository commit strictly via read-only `git rev-parse` and `git ls-tree`.
 */
export function discoverPlaywrightAssets(
  repoPath: string,
  ref: string,
): PlaywrightCaptureManifest {
  const safeRef = assertSafeGitRef(ref);
  const commitSha = execFileSync(
    'git',
    ['-C', repoPath, 'rev-parse', '--verify', '--end-of-options', `${safeRef}^{commit}`],
    { encoding: 'utf8' },
  ).trim();

  const treeOutput = execFileSync(
    'git',
    [
      '-c',
      'core.quotepath=false',
      '-C',
      repoPath,
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      '--end-of-options',
      commitSha,
    ],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );

  const allFiles = treeOutput
    .split('\0')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && isOutsideNodeModules(line));

  const specFiles = allFiles
    .filter((filePath) => SPEC_FILE_PATTERN.test(filePath))
    .sort(compareAscii);

  const imageFiles = allFiles
    .filter(
      (filePath) =>
        COMMITTED_IMAGE_PATTERN.test(filePath) &&
        sanitizeScreenshotRef(filePath) !== undefined,
    )
    .sort(compareAscii);

  const artifacts: PlaywrightFrameArtifact[] = imageFiles.map((filePath, index) => ({
    frameId: toFrameId(filePath),
    timestampOffsetMs: index * 100,
    label: formatArtifactLabel(filePath),
    screenshotRef: filePath,
    viewport: { width: 1280, height: 800 },
    stepMatchHint: {
      phase: inferSpecPhase(filePath),
    },
  }));

  const appId = path.basename(path.resolve(repoPath)) || 'repo-a';

  return {
    appId,
    commitSha,
    specFiles,
    artifacts,
  };
}
