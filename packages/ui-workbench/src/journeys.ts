import { createGoAdapter } from '@rewind/adapter-go';
import { createTauriRustAdapter } from '@rewind/adapter-tauri-rust';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import type {
  CodeMap,
  JourneyDefinition,
  JourneyReport,
  JourneyRequest,
  NormalizedTrace,
  Replayability,
  RequestHistoryResult,
  StepStaleness,
} from '@rewind/core-model';
import { observeRequest, runJourney, suggestJourneys } from '@rewind/evidence-engine';
import { detectStaleSteps } from '@rewind/history-differ';
import { buildCodeMap } from '@rewind/map-builder';
import type { BuildRepoCaseOptions, WorkbenchCase } from './types.js';

const MAX_EXAMINED_REQUESTS = 100;
const MAX_OLDER_COMMITS = 20;
const SUGGESTION_GAP_MS = 30 * 60 * 1000;

/**
 * The only history warnings that describe a whole answer. Any other one, known
 * or not, means something may be missing.
 */
const WHOLE_ANSWER_WARNINGS: ReadonlySet<string> = new Set([
  'Backends were searched over the last 24 hours only.',
  'No capture file was imported.',
]);

/**
 * True only when a backend answered for its whole window. An imported capture
 * holds what someone exported, so it is never whole.
 */
export function isHistoryComplete(history: RequestHistoryResult): boolean {
  return (
    (history.status === 'found' || history.status === 'not_found') &&
    history.rows.length <= MAX_EXAMINED_REQUESTS &&
    history.warnings.every((w) => WHOLE_ANSWER_WARNINGS.has(w))
  );
}

/** A past request's trace, with the code map of its own commit if loaded. */
export interface LoadedRequest {
  readonly trace: NormalizedTrace;
  readonly map?: CodeMap;
}

export interface JourneyReportInput {
  readonly journeys: readonly JourneyDefinition[];
  readonly history: RequestHistoryResult;
  readonly load: (traceId: string) => Promise<LoadedRequest | undefined>;
  readonly replayOf: (traceId: string) => Replayability;
  readonly headMaps: readonly CodeMap[];
  /** Asked only when a step is missing from every head map. Newest first. */
  readonly olderMaps: () => Promise<readonly CodeMap[]>;
}

/** Observe a subject's past requests and lay them over the declared journeys. */
export async function buildJourneyReport(input: JourneyReportInput): Promise<JourneyReport> {
  const { history, journeys } = input;
  const attributes = journeys.flatMap((j) =>
    j.correlationAttribute === undefined ? [] : [j.correlationAttribute],
  );
  const requests: JourneyRequest[] = [];
  for (const row of history.rows.slice(0, MAX_EXAMINED_REQUESTS)) {
    const loaded = await input.load(row.traceId);
    const observed =
      loaded === undefined
        ? undefined
        : observeRequest({
            trace: loaded.trace,
            ...(loaded.map !== undefined ? { map: loaded.map } : {}),
            correlationAttributes: attributes,
            replay: input.replayOf(row.traceId),
          });
    const start = observed?.startTimeUnixNano ?? row.startTimeUnixNano;
    requests.push({
      ...(observed ?? { traceId: row.traceId, outcome: 'unrecorded', replay: 'cant_tell' }),
      ...(start !== undefined ? { startTimeUnixNano: start } : {}),
    });
  }

  const steps = journeys.flatMap((j) => j.steps);
  const missing = steps.length > 0 && detectStaleSteps(steps, input.headMaps, []).some(
    (s) => s.status !== 'current',
  );
  const older = missing ? await input.olderMaps() : [];
  const historyComplete = isHistoryComplete(history);
  const unexamined = requests.filter((r) => r.entry === undefined).length;

  return {
    status: history.status,
    journeys: journeys.map((journey) => {
      const staleness: StepStaleness[] = detectStaleSteps(journey.steps, input.headMaps, older);
      return {
        journeyId: journey.id,
        label: journey.label,
        stale: staleness.map((s, i) => ({ ...s, label: journey.steps[i]!.label })),
        runs: runJourney(journey, { requests, historyComplete, staleness }),
      };
    }),
    suggestions: suggestJourneys(requests, journeys, SUGGESTION_GAP_MS),
    warnings: [
      ...history.warnings,
      ...(historyComplete ? [] : ['History may be partial, so absence shows nothing.']),
      ...(unexamined > 0
        ? [`Can't tell what ${String(unexamined)} request(s) served: no code map or no single entry point.`]
        : []),
    ],
  };
}

/** Code maps of earlier commits of each loaded repository, read-only, newest first. */
export function createOlderMapLoader(
  repos: readonly BuildRepoCaseOptions[],
  cases: () => readonly WorkbenchCase[],
): () => Promise<readonly CodeMap[]> {
  const built = new Map<string, Promise<CodeMap | undefined>>();
  const adapters = [createTypeScriptAdapter(), createTauriRustAdapter(), createGoAdapter()];
  return async () => {
    const maps: CodeMap[] = [];
    for (const repo of repos) {
      const head = cases().find((c) => c.source === 'real_codemap' && c.appId === repo.appId);
      const commits = head?.historyLedger.entries.slice(1, MAX_OLDER_COMMITS + 1) ?? [];
      for (const { commitSha } of commits) {
        const key = `${repo.repoPath}\0${commitSha}`;
        let map = built.get(key);
        if (map === undefined) {
          // A commit that cannot be mapped is left out: less evidence, never more.
          map = buildCodeMap({
            repoPath: repo.repoPath,
            ref: commitSha,
            appId: repo.appId,
            adapters,
          }).then(
            (result) => result.map,
            () => undefined,
          );
          built.set(key, map);
        }
        const done = await map;
        if (done !== undefined) maps.push(done);
      }
    }
    return maps;
  };
}
