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
 * A step is stale only when an earlier commit of the same app had its entry
 * point and the head commit does not. A step no loaded commit ever had may be
 * a typo or another app's, so it is `cant_tell`.
 *
 * `olderMaps` are ordered newest first.
 */
export function detectStaleSteps(
  steps: readonly JourneyStepDefinition[],
  headMaps: readonly CodeMap[],
  olderMaps: readonly CodeMap[],
): StepStaleness[] {
  return steps.map((step): StepStaleness => {
    if (headMaps.some((map) => named(map, step) !== undefined)) {
      return { stepId: step.id, status: 'current' };
    }
    for (const older of olderMaps) {
      const was = named(older, step);
      const head = headMaps.find((m) => m.manifest.appId === older.manifest.appId);
      if (was === undefined || head === undefined) continue;
      const now = extractReachableSliceForEntryPoint(head, was)?.entryPoint;
      return now === undefined
        ? { stepId: step.id, status: 'removed' }
        : { stepId: step.id, status: 'renamed', renamedTo: now.label };
    }
    return { stepId: step.id, status: 'cant_tell' };
  });
}
