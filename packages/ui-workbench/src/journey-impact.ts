/**
 * Which declared journeys have a step whose code is in a file the reviewed
 * commit touched. File level only: a match means "may be affected", and no
 * match does not rule out an indirect effect.
 */
import type { CodeMap, EntryPoint, JourneyDefinition } from '@rewind/core-model';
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
    }
  | { readonly status: 'cant_tell'; readonly reason: string };

/** The files of an entry point and of everything its code map puts under it. */
function entryFiles(map: CodeMap, entry: EntryPoint): ReadonlySet<string> {
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  const files = new Set([entry.file]);
  const seen = new Set<string>();
  const queue = map.nodes
    .filter(
      (n) =>
        n.kind === 'entry' &&
        (n.symbol === entry.symbol ||
          (n.location.file === entry.file && n.location.line === entry.line)),
    )
    .map((n) => n.id);
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (node === undefined) continue;
    files.add(node.location.file);
    queue.push(...node.childrenIds);
  }
  return files;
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
  const matched = journeys.flatMap((journey) => {
    if (journey.appId !== undefined && journey.appId !== found.appId) return [];
    const steps = journey.steps.filter((step) =>
      found.codeMap.entryPoints.some(
        (ep) =>
          ep.kind === step.entryKind &&
          (ep.label === step.entry || ep.symbol === step.entry) &&
          [...entryFiles(found.codeMap, ep)].some((file) => touched.has(file)),
      ),
    );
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
  return {
    status: matched.length > 0 ? 'matched' : 'none_matched',
    commitSha: commit.commitSha,
    journeys: matched,
  };
}
