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
import {
  observeRequest,
  runJourney,
  suggestJourneys,
  entryConflictOf,
  SEVERAL_REQUESTS,
} from '@rewind/evidence-engine';
import { detectStaleSteps } from '@rewind/history-differ';
import { buildCodeMap } from '@rewind/map-builder';
import type { BuildRepoCaseOptions, WorkbenchCase } from './types.js';

const MAX_EXAMINED_REQUESTS = 100;
const MAX_OLDER_COMMITS = 20;
const SUGGESTION_GAP_MS = 30 * 60 * 1000;

/**
 * Only the source's own `complete` flag counts; warnings are for people. The
 * built-in adapters never set it, so their answers are always partial.
 */
export function isHistoryComplete(history: RequestHistoryResult): boolean {
  return (
    history.complete === true &&
    (history.status === 'found' || history.status === 'not_found') &&
    history.rows.length <= MAX_EXAMINED_REQUESTS
  );
}

/** A past request's trace, with the code map of its own commit if loaded. */
export interface LoadedRequest {
  readonly trace: NormalizedTrace;
  readonly map?: CodeMap;
  /** Service names the pack declares for the map's app. */
  readonly services?: readonly string[];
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
  let severalRequests = 0;
  for (const row of history.rows.slice(0, MAX_EXAMINED_REQUESTS)) {
    const loaded = await input.load(row.traceId);
    const observed =
      loaded === undefined
        ? undefined
        : observeRequest({
            trace: loaded.trace,
            ...(loaded.map !== undefined ? { map: loaded.map } : {}),
            ...(loaded.services !== undefined ? { services: loaded.services } : {}),
            correlationAttributes: attributes,
            replay: input.replayOf(row.traceId),
          });
    if (loaded?.map !== undefined && entryConflictOf(loaded.trace, loaded.map, loaded.services) === SEVERAL_REQUESTS) {
      severalRequests += 1;
    }
    const start = observed?.startTimeUnixNano ?? row.startTimeUnixNano;
    requests.push({
      ...(observed ?? { traceId: row.traceId, outcome: 'unrecorded', replay: 'cant_tell' }),
      ...(start !== undefined ? { startTimeUnixNano: start } : {}),
    });
  }

  const stalenessOf = (journey: JourneyDefinition, older: readonly CodeMap[]) =>
    detectStaleSteps(journey.steps, input.headMaps, older, journey.appId);
  const missing = journeys.some((j) => stalenessOf(j, []).some((s) => s.status !== 'current'));
  const older = missing ? await input.olderMaps() : [];
  const historyComplete = isHistoryComplete(history);
  const unexamined = requests.filter((r) => r.entry === undefined).length;

  return {
    status: history.status,
    journeys: journeys.map((journey) => {
      const staleness: StepStaleness[] = stalenessOf(journey, older);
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
      ...(severalRequests > 0
        ? [`${String(severalRequests)} trace(s) hold more than one request for the same entry point, so none is placed.`]
        : []),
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
