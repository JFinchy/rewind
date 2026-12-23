import type {
  CodeMap,
  EntryPoint,
  JourneyStepDefinition,
  StepStaleness,
} from '@rewind/core-model';
import { extractReachableSliceForEntryPoint } from './classifier.js';

function named(map: CodeMap, step: JourneyStepDefinition): EntryPoint | undefined {
  return map.entryPoints.find(
    (ep) => ep.kind === step.entryKind && (ep.label === step.entry || ep.symbol === step.entry),
  );
}

/**
 * A step is stale only when an earlier commit of the journey's app had its
 * entry point and that app's head commit does not. A step no loaded commit ever
 * had may be a typo, so it is `cant_tell`. So is every step when the app cannot
 * be told (none named and several loaded) or when the loaded maps of the app
 * are of several commits, so none is known to be the head.
 *
 * `olderMaps` are ordered newest first.
 */
export function detectStaleSteps(
  steps: readonly JourneyStepDefinition[],
  headMaps: readonly CodeMap[],
  olderMaps: readonly CodeMap[],
  appId?: string,
): StepStaleness[] {
  const loaded = [...new Set(headMaps.map((m) => m.manifest.appId))];
  const app = appId ?? (loaded.length === 1 ? loaded[0] : undefined);
  const heads = headMaps.filter((m) => m.manifest.appId === app);
  const known = new Set(heads.map((m) => m.manifest.commitSha)).size === 1;
  return steps.map((step): StepStaleness => {
    const head = heads[0];
    if (!known || head === undefined) return { stepId: step.id, status: 'cant_tell' };
    if (named(head, step) !== undefined) return { stepId: step.id, status: 'current' };
    for (const older of olderMaps) {
      const was = older.manifest.appId === app ? named(older, step) : undefined;
      if (was === undefined) continue;
      const now = extractReachableSliceForEntryPoint(head, was)?.entryPoint;
      return now === undefined
        ? { stepId: step.id, status: 'removed' }
        : { stepId: step.id, status: 'renamed', renamedTo: now.label };
    }
    return { stepId: step.id, status: 'cant_tell' };
  });
}
