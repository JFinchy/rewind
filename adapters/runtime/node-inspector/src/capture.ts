/**
 * Record what a mock sandbox runs while the user drives it: functions and arms
 * entered, and masked values at breakpoints. Nothing is sent to the sandbox's
 * own interface, and nothing is evaluated to read a value.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RUNTIME_RECORDING_FORMAT,
  validateRuntimeRecording,
  type CodeMap,
  type RecordedFrame,
  type RecordedWatch,
  type RuntimeRecording,
  type WatchValueType,
} from '@rewind/core-model';
import {
  evaluateBreakpointPause,
  evaluateExactRun,
  type ExecutedFunction,
} from '@rewind/evidence-engine';
import { createSessionMasker, createTextScrubber, type SessionMasker } from '@rewind/masker';
import { connectInspector, type InspectorSession } from './cdp.js';
import {
  assertSandboxProcess,
  discoverInspector,
  RuntimeRefusalError,
  type DiscoveryOptions,
} from './guard.js';
import { canonical, relativeWithin } from './paths.js';
import { analyzeSource, isSameSource } from './source.js';

const MAX_FRAMES = 200;
const MAX_WATCHES = 20;
const WATCH_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,7}$/;
const scrub = createTextScrubber();

export interface BreakpointRequest {
  /** Repository-relative. */
  readonly file: string;
  readonly line: number;
}

export interface CaptureOptions extends DiscoveryOptions {
  /** `http://127.0.0.1:<port>` of the process the user chose. */
  readonly inspector: string;
  readonly map: CodeMap;
  /** An archive of the map's commit. */
  readonly commitDir: string;
  /** Where the running process loads the repository from. */
  readonly appRoot: string;
  readonly breakpoints?: readonly BreakpointRequest[];
  readonly watches?: readonly string[];
  /** Resolves when the capture should end. The user drives the sandbox meanwhile. */
  readonly window: () => Promise<void>;
}

interface Script {
  readonly scriptId: string;
  readonly url: string;
}

interface Verified extends Script {
  readonly source: string;
  readonly content: string;
}

interface CallFrame {
  readonly functionName: string;
  readonly location: { scriptId: string; lineNumber: number; columnNumber?: number };
  readonly scopeChain: readonly { type: string; object: { objectId?: string } }[];
}

interface RemoteValue {
  readonly type: string;
  readonly subtype?: string;
  readonly value?: unknown;
  readonly unserializableValue?: string;
  readonly objectId?: string;
}

interface Property {
  readonly name: string;
  readonly value?: RemoteValue;
}

async function ownProperties(session: InspectorSession, objectId: string): Promise<readonly Property[]> {
  // Reading properties runs no accessor; it returns the accessor itself.
  const answer = (await session.send('Runtime.getProperties', {
    objectId,
    ownProperties: true,
  })) as { result: Property[] };
  return answer.result;
}

type Looked =
  | { readonly status: 'read'; readonly value: RemoteValue }
  | { readonly status: Exclude<RecordedWatch['status'], 'read'> };

/** Follow a path through the paused frame's scopes, never calling anything. */
async function lookUp(session: InspectorSession, frame: CallFrame, watched: string): Promise<Looked> {
  const [head, ...rest] = watched.split('.') as [string, ...string[]];
  const found: Property[] = [];
  for (const scope of frame.scopeChain) {
    if (scope.type === 'global') break;
    // A `with` or `eval` scope can shadow any name.
    if (scope.type === 'with' || scope.type === 'eval' || scope.object.objectId === undefined) {
      return { status: 'unavailable' };
    }
    const properties = await ownProperties(session, scope.object.objectId);
    found.push(...properties.filter((p) => p.name === head));
  }
  // Two bindings of one name: which the code sees is not certain enough.
  let [property] = found.length === 1 ? found : [];
  for (const name of rest) {
    const value = property?.value;
    if (value?.subtype === 'proxy') return { status: 'refused_proxy' };
    if (property !== undefined && value === undefined) return { status: 'refused_accessor' };
    if (value?.type !== 'object' || value.objectId === undefined) return { status: 'unavailable' };
    [property] = (await ownProperties(session, value.objectId)).filter((p) => p.name === name);
  }
  if (property === undefined) return { status: 'unavailable' };
  if (property.value === undefined) return { status: 'refused_accessor' };
  if (property.value.subtype === 'proxy') return { status: 'refused_proxy' };
  return { status: 'read', value: property.value };
}

/** Mask a value. The raw one leaves this function in no form but its equality group. */
function record(
  watched: string,
  looked: Looked,
  masker: SessionMasker,
  groups: Map<string, number>,
): RecordedWatch {
  if (looked.status !== 'read') return { path: watched, status: looked.status };
  const { value } = looked;
  const type: WatchValueType = value.subtype === 'null' ? 'null' : (value.type as WatchValueType);
  const raw =
    type === 'object' || type === 'function' || type === 'symbol'
      ? `[${type}]`
      : type === 'null' || type === 'undefined'
        ? null
        : (value.value ?? value.unserializableValue);
  // The prefix keeps a watched name from matching an allowlisted attribute.
  const field = masker.maskField(`runtime.watch.${watched}`, raw);
  const absent = field.state === 'absent';
  const fingerprint =
    absent || type === 'object' || type === 'function' || type === 'symbol'
      ? undefined
      : masker.fingerprintValue('runtime.watch', `${type}:${String(raw)}`);
  if (fingerprint !== undefined && !groups.has(fingerprint)) groups.set(fingerprint, groups.size + 1);
  return {
    path: watched,
    status: 'read',
    type,
    value: {
      key: field.key,
      state: absent ? 'absent' : 'masked',
      display: absent ? '[absent]' : '[masked]',
    },
    ...(fingerprint !== undefined ? { sameValueGroup: groups.get(fingerprint)! } : {}),
  };
}

function repoPathOf(url: string, root: string): string | undefined {
  if (!url.startsWith('file:')) return undefined;
  let file: string;
  try {
    file = fileURLToPath(url.split(/[?#]/)[0]!);
  } catch {
    return undefined;
  }
  return relativeWithin(root, canonical(file))?.split(path.sep).join('/');
}

interface Coverage {
  readonly result: readonly {
    scriptId: string;
    functions: {
      isBlockCoverage: boolean;
      ranges: { startOffset: number; endOffset: number; count: number }[];
    }[];
  }[];
}

/** The runtime's counts for one script, in the rule's terms. */
function executedIn(coverage: Coverage, scriptId: string): readonly ExecutedFunction[] {
  const script = coverage.result.find((c) => c.scriptId === scriptId);
  return (script?.functions ?? []).map((f) => ({
    blockCounts: f.isBlockCoverage === true,
    ranges: f.ranges.map((r) => ({ start: r.startOffset, end: r.endOffset, count: r.count })),
  }));
}

function checkRequests(options: CaptureOptions): void {
  const watches = options.watches ?? [];
  if (watches.length > MAX_WATCHES || !watches.every((w) => WATCH_PATH.test(w) && scrub(w) === w)) {
    throw new RuntimeRefusalError(
      'BAD_REQUEST',
      'A watch is a dotted identifier path such as order.total: expressions are not evaluated',
    );
  }
  for (const { file, line } of options.breakpoints ?? []) {
    if (!Number.isInteger(line) || line < 1 || file === '') {
      throw new RuntimeRefusalError('BAD_REQUEST', 'A breakpoint is <file>:<line>');
    }
  }
}

export async function captureRun(options: CaptureOptions): Promise<RuntimeRecording> {
  checkRequests(options);
  const webSocketUrl = await discoverInspector(options.inspector, options);
  const session = await connectInspector(webSocketUrl);
  try {
    // First, before anything that changes how the process runs.
    await assertSandboxProcess(session);
    return await capture(session, options);
  } finally {
    session.close();
  }
}

async function capture(session: InspectorSession, options: CaptureOptions): Promise<RuntimeRecording> {
  const { map } = options;
  const masker = createSessionMasker();
  const warnings = new Set<string>();
  const appRoot = canonical(options.appRoot);
  const commitRoot = fs.realpathSync(options.commitDir);
  const mapFiles = new Set(map.nodes.map((n) => n.location.file));

  const scripts = new Map<string, Script[]>();
  const sources = new Map<string, string>();
  const groups = new Map<string, number>();
  const frames: RecordedFrame[] = [];
  const breakpoints = new Map<
    string,
    { readonly line: number; readonly resolvedLine: number; readonly file: string; readonly script: Verified }
  >();
  let pauses = Promise.resolve();
  let foreignPause = false;
  let stop: (error: Error) => void = () => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = reject;
  });
  stopped.catch(() => undefined);
  const foreignError = () =>
    new RuntimeRefusalError(
      'FOREIGN_PAUSE',
      "Can't tell: the sandbox paused somewhere this tool did not set, so the capture stopped without resuming it. " +
        'It stays paused if another debugger is attached; otherwise detaching releases it',
    );

  /** The one loaded script for `file` if it is the commit's source, or why not. */
  const verify = async (file: string): Promise<Verified | string> => {
    const loaded = scripts.get(file) ?? [];
    const [script] = loaded;
    if (script === undefined) return `${file} is not loaded by the process`;
    const unclaimed = (reason: string) => {
      warnings.add(`${file}: ${reason}, so nothing is claimed about it`);
      return `${file}: ${reason}`;
    };
    if (loaded.length > 1) return unclaimed('loaded more than once');
    const inCommit = path.resolve(commitRoot, file);
    if (!fs.existsSync(inCommit) || !fs.realpathSync(inCommit).startsWith(`${commitRoot}${path.sep}`)) {
      return `${file} is not a file of the commit`;
    }
    let source = sources.get(script.scriptId);
    if (source === undefined) {
      const answer = (await session.send('Debugger.getScriptSource', {
        scriptId: script.scriptId,
      })) as { scriptSource: string };
      source = answer.scriptSource;
      sources.set(script.scriptId, source);
    }
    const content = fs.readFileSync(inCommit, 'utf8');
    if (!isSameSource(source, content, script.url)) {
      warnings.add(`${file}: the running source differs from the commit, so nothing is claimed about it`);
      return `the running ${file} differs from the commit`;
    }
    return { ...script, source, content };
  };

  const onPause = async (params: { hitBreakpoints?: string[]; callFrames: CallFrame[] }) => {
    // Another debugger's breakpoint, or a `debugger` statement: not ours to resume.
    if (foreignPause || !(params.hitBreakpoints ?? []).some((id) => breakpoints.has(id))) {
      foreignPause = true;
      stop(foreignError());
      return;
    }
    try {
      const [top] = params.callFrames;
      if (top === undefined) return;
      for (const id of params.hitBreakpoints ?? []) {
        const set = breakpoints.get(id);
        if (set === undefined || frames.length >= MAX_FRAMES) continue;
        const certainty = evaluateBreakpointPause({
          sourceIdentical: top.location.scriptId === set.script.scriptId,
          breakpoint: { id, line: set.resolvedLine },
          requestedLine: set.line,
          pause: { hitIds: params.hitBreakpoints ?? [], line: top.location.lineNumber + 1 },
        });
        if (certainty !== 'Evidenced') continue;
        const watches: RecordedWatch[] = [];
        for (const watched of options.watches ?? []) {
          watches.push(record(watched, await lookUp(session, top, watched), masker, groups));
        }
        const name = top.functionName === '' ? '(anonymous)' : scrub(top.functionName);
        frames.push({
          seq: frames.length + 1,
          file: set.file,
          line: set.line,
          column: (top.location.columnNumber ?? 0) + 1,
          functionName: name === top.functionName || top.functionName === '' ? name : '[masked]',
          watches,
        });
        if (frames.length === MAX_FRAMES) {
          warnings.add(`Only the first ${String(MAX_FRAMES)} pauses were recorded`);
        }
        break;
      }
    } catch {
      warnings.add('A pause could not be read, so it was not recorded');
    } finally {
      // The sandbox is never left stopped.
      await session.send('Debugger.resume').catch(() => undefined);
    }
  };

  session.on((method, params) => {
    if (method === 'Debugger.scriptParsed') {
      const script = params as Script;
      const file = repoPathOf(script.url, appRoot);
      if (file !== undefined && mapFiles.has(file)) {
        scripts.set(file, [...(scripts.get(file) ?? []), script]);
      }
    } else if (method === 'Debugger.paused') {
      pauses = pauses.then(() => onPause(params as Parameters<typeof onPause>[0]));
    }
  });

  await session.send('Debugger.enable');
  await session.send('Profiler.enable');
  try {
    await session.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    // Counts from before the window are dropped.
    await session.send('Profiler.takePreciseCoverage');
    for (const { file, line } of options.breakpoints ?? []) {
      if (!mapFiles.has(file)) {
        throw new RuntimeRefusalError(
          'BAD_REQUEST',
          `No breakpoint: ${file} is not in the code map (no recognised entry point reaches it)`,
        );
      }
      const script = await verify(file);
      if (typeof script === 'string') {
        throw new RuntimeRefusalError('BAD_REQUEST', `No breakpoint: ${script}`);
      }
      const set = (await session.send('Debugger.setBreakpointByUrl', {
        url: script.url,
        lineNumber: line - 1,
      })) as { breakpointId: string; locations: { lineNumber: number }[] };
      const [location, ...more] = set.locations;
      if (location === undefined || more.length > 0 || location.lineNumber !== line - 1) {
        throw new RuntimeRefusalError(
          'BAD_REQUEST',
          `No breakpoint: the runtime cannot stop on ${file}:${String(line)}`,
        );
      }
      breakpoints.set(set.breakpointId, {
        file,
        line,
        resolvedLine: location.lineNumber + 1,
        script,
      });
    }

    if (foreignPause) throw foreignError();
    await Promise.race([options.window(), stopped]);

    const coverage = (await session.send('Profiler.takePreciseCoverage')) as Coverage;
    for (const id of breakpoints.keys()) {
      await session.send('Debugger.removeBreakpoint', { breakpointId: id });
    }
    await pauses;
    if (foreignPause) throw foreignError();

    const entered: string[] = [];
    for (const file of [...scripts.keys()].sort()) {
      const script = await verify(file);
      if (typeof script === 'string') continue;
      const reported = executedIn(coverage, script.scriptId);
      const sites = analyzeSource(file, script.content);
      if (reported.some((f) => !f.blockCounts && f.ranges.some((r) => r.count > 0))) {
        warnings.add(
          `${file}: branches of code that ran before the capture are not counted. Restart the sandbox and record its first run to see them`,
        );
      }
      for (const node of map.nodes) {
        if (node.location.file !== file) continue;
        const certainty = evaluateExactRun({
          sourceIdentical: true,
          site: sites.siteFor(node, script.source.length),
          reported,
        });
        if (certainty === 'Evidenced') entered.push(node.id);
      }
    }

    const recording: RuntimeRecording = {
      format: RUNTIME_RECORDING_FORMAT,
      version: 1,
      source: 'sandbox_mock',
      appId: map.manifest.appId,
      commitSha: map.manifest.commitSha,
      mapContentHash: map.manifest.contentHash,
      enteredNodeIds: entered.sort(),
      frames,
      warnings: [...warnings].sort(),
    };
    const validation = validateRuntimeRecording(recording);
    if (!validation.ok) throw new Error('The recording is not valid, so it was not written');
    return recording;
  } finally {
    await session.send('Profiler.stopPreciseCoverage').catch(() => undefined);
    // Disabling the debugger also removes breakpoints and resumes a pause.
    await session.send('Debugger.disable').catch(() => undefined);
  }
}
