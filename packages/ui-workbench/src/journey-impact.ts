/**
 * Which declared journeys have a step whose code is in a file the reviewed
 * commit touched. File level only: a match means "may be affected", and no
 * match does not rule out an indirect effect.
 */
import type {
  CodeMap,
  EntryPoint,
  JourneyDefinition,
  JourneyStepDefinition,
} from '@rewind/core-model';
import { findTopRelevantCommit } from './pr-review.js';
import type { WorkbenchCase } from './types.js';

export type JourneyImpact =
  | {
      readonly status: 'matched' | 'none_matched';
      readonly commitSha: string;
      readonly journeys: readonly {
        readonly journeyId: string;
        readonly label: string;
        readonly steps: readonly { readonly stepId: string; readonly label: string }[];
      }[];
      /** Steps the code map could not place: nothing is known about them. */
      readonly unknownSteps: readonly string[];
    }
  | { readonly status: 'cant_tell'; readonly reason: string };

/**
 * The files of an entry point and of everything its code map puts under it.
 * `followed` is false when no single root node could be found, so only the
 * entry point's own file is known.
 */
function entryFiles(
  map: CodeMap,
  entry: EntryPoint,
): { readonly files: ReadonlySet<string>; readonly followed: boolean } {
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  const files = new Set([entry.file]);
  const seen = new Set<string>();
  const roots = map.nodes.filter((n) => n.kind === 'entry');
  const here = roots.filter((n) => n.location.file === entry.file && n.location.line === entry.line);
  // Many handlers share a symbol such as `POST`, so it counts only when unique.
  const named = roots.filter((n) => n.symbol === entry.symbol);
  const queue = (here.length > 0 ? here : named.length === 1 ? named : []).map((n) => n.id);
  const followed = queue.length > 0;
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (node === undefined) continue;
    files.add(node.location.file);
    queue.push(...node.childrenIds);
  }
  return { files, followed };
}

/** The one entry point a step names, by label first; `undefined` for none or several. */
function entryOf(map: CodeMap, step: JourneyStepDefinition): EntryPoint | undefined {
  const ofKind = map.entryPoints.filter((ep) => ep.kind === step.entryKind);
  const labelled = ofKind.filter((ep) => ep.label === step.entry);
  const found = labelled.length > 0 ? labelled : ofKind.filter((ep) => ep.symbol === step.entry);
  return found.length === 1 ? found[0] : undefined;
}

export function journeyImpact(
  found: WorkbenchCase,
  journeys: readonly JourneyDefinition[],
): JourneyImpact {
  const no = (reason: string): JourneyImpact => ({ status: 'cant_tell', reason });
  if (found.unmapped === true) return no("Can't tell which code produced this trace.");
  if (journeys.length === 0) return no('The domain pack declares no journeys.');
  const commit = findTopRelevantCommit(found.historyLedger);
  if (commit === undefined || commit.touchedFiles.length === 0) {
    return no('No history says which files changed.');
  }
  const touched = new Set(commit.touchedFiles);
  const applicable = journeys.filter((j) => j.appId === undefined || j.appId === found.appId);
  if (applicable.length === 0) return no('No declared journey belongs to this app.');
  const unknownSteps: string[] = [];
  const matched = applicable.flatMap((journey) => {
    const steps = journey.steps.filter((step) => {
      const entry = entryOf(found.codeMap, step);
      if (entry === undefined) {
        unknownSteps.push(step.label);
        return false;
      }
      const { files, followed } = entryFiles(found.codeMap, entry);
      const hit = [...files].some((file) => touched.has(file));
      if (!hit && !followed) unknownSteps.push(step.label);
      return hit;
    });
    return steps.length === 0
      ? []
      : [
          {
            journeyId: journey.id,
            label: journey.label,
            steps: steps.map((s) => ({ stepId: s.id, label: s.label })),
          },
        ];
  });
  if (matched.length === 0 && unknownSteps.length > 0) {
    return no(`The code map has no single entry point for: ${unknownSteps.join(', ')}.`);
  }
  return {
    status: matched.length > 0 ? 'matched' : 'none_matched',
    commitSha: commit.commitSha,
    journeys: matched,
    unknownSteps,
  };
}
