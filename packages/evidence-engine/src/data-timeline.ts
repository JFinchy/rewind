import type {
  DataMutationStatus,
  DataTimeline,
  DataTimelineHop,
  ExecutionStep,
  MaskedField,
  NormalizedTrace,
  TelemetryLog,
} from '@rewind/core-model';
import { compareUtf16, mergeAndDeduplicateLogs } from './rules.js';

interface RawHop {
  readonly kind: 'span' | 'log';
  readonly id: string;
  readonly label: string;
  readonly timeNano: bigint;
  readonly fieldsByKey: ReadonlyMap<string, MaskedField>;
}

function parseNano(value: string): bigint {
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

function cloneMaskedField(field: MaskedField): MaskedField {
  return {
    key: field.key,
    state: field.state,
    display: field.display,
    ...(field.fingerprint !== undefined
      ? { fingerprint: field.fingerprint }
      : {}),
  };
}

function resolveStepIdForHop(
  hopId: string,
  steps: readonly ExecutionStep[],
): string {
  for (const step of steps) {
    for (const ev of step.evidence) {
      if (ev.sourceRef === hopId) {
        return step.stepId;
      }
    }
  }
  return steps[0]?.stepId ?? 'step-1';
}

/**
 * Build a zero-PII cross-hop `DataTimeline[]` ledger tracking every observed
 * field key across ordered trace spans and logs using only `field.fingerprint`.
 */
export function buildDataTimeline(
  trace: NormalizedTrace,
  logs: readonly TelemetryLog[],
  steps: readonly ExecutionStep[],
): DataTimeline[] {
  const rawHops: RawHop[] = [];
  const keySet = new Set<string>();
  const seenSpanIds = new Set<string>();

  for (const span of trace.spans) {
    if (span.traceId !== trace.traceId) {
      continue;
    }
    if (seenSpanIds.has(span.spanId)) {
      continue;
    }
    seenSpanIds.add(span.spanId);
    const fieldsByKey = new Map<string, MaskedField>();
    for (const field of span.attributes) {
      keySet.add(field.key);
      if (!fieldsByKey.has(field.key)) {
        fieldsByKey.set(field.key, field);
      }
    }
    rawHops.push({
      kind: 'span',
      id: span.spanId,
      label: span.name.length > 0 ? span.name : span.spanId,
      timeNano: parseNano(span.startTimeUnixNano),
      fieldsByKey,
    });
  }

  const mergedLogs = mergeAndDeduplicateLogs(trace.logs, logs);
  for (const log of mergedLogs) {
    if (log.traceId !== trace.traceId) {
      continue;
    }
    const fieldsByKey = new Map<string, MaskedField>();
    for (const field of log.attributes) {
      keySet.add(field.key);
      if (!fieldsByKey.has(field.key)) {
        fieldsByKey.set(field.key, field);
      }
    }
    if (
      log.body.fingerprint !== undefined &&
      log.body.fingerprint.length > 0
    ) {
      keySet.add(log.body.key);
      if (!fieldsByKey.has(log.body.key)) {
        fieldsByKey.set(log.body.key, log.body);
      }
    } else if (!fieldsByKey.has(log.body.key)) {
      fieldsByKey.set(log.body.key, log.body);
    }

    const label =
      log.body.state === 'allowed' && log.body.display.length > 0
        ? log.body.display
        : `log:${log.severity}`;

    rawHops.push({
      kind: 'log',
      id: log.logId,
      label,
      timeNano: parseNano(log.timestampUnixNano),
      fieldsByKey,
    });
  }

  if (rawHops.length === 0 || keySet.size === 0) {
    return [];
  }

  rawHops.sort((a, b) => {
    if (a.timeNano < b.timeNano) {
      return -1;
    }
    if (a.timeNano > b.timeNano) {
      return 1;
    }
    if (a.kind !== b.kind) {
      return a.kind === 'span' ? -1 : 1;
    }
    return compareUtf16(a.id, b.id);
  });

  const sortedKeys = [...keySet].sort(compareUtf16);
  const timelines: DataTimeline[] = [];

  for (const key of sortedKeys) {
    const hops: DataTimelineHop[] = [];
    const mutatedBetweenHops: (readonly [number, number])[] = [];
    let lastFingerprint: string | null = null;
    let lastFingerprintHopIndex: number | null = null;
    // A value was there but could not be compared since the last fingerprint.
    let unknownSince = false;

    for (let hopIndex = 0; hopIndex < rawHops.length; hopIndex += 1) {
      const hop = rawHops[hopIndex];
      if (hop === undefined) {
        continue;
      }

      const observed = hop.fieldsByKey.get(key);
      const maskedValue: MaskedField =
        observed !== undefined
          ? cloneMaskedField(observed)
          : { key, state: 'absent', display: '' };

      const rawFp = observed?.fingerprint;
      const fingerprint =
        rawFp !== undefined && rawFp.length > 0 ? rawFp : null;
      const isAbsent = observed === undefined || observed.state === 'absent';

      let status: DataMutationStatus;
      if (fingerprint === null) {
        if (isAbsent && lastFingerprint !== null) {
          status = 'dropped';
          lastFingerprint = null;
          lastFingerprintHopIndex = null;
        } else {
          status = 'unobserved';
          unknownSince = !isAbsent;
        }
      } else if (lastFingerprint === null) {
        status = 'introduced';
        lastFingerprint = fingerprint;
        lastFingerprintHopIndex = hopIndex;
      } else if (fingerprint === lastFingerprint) {
        status = unknownSince ? 'unobserved' : 'unchanged';
        unknownSince = false;
        lastFingerprintHopIndex = hopIndex;
      } else {
        status = 'changed';
        unknownSince = false;
        if (lastFingerprintHopIndex !== null) {
          mutatedBetweenHops.push([lastFingerprintHopIndex, hopIndex]);
        }
        lastFingerprint = fingerprint;
        lastFingerprintHopIndex = hopIndex;
      }

      hops.push({
        hopIndex,
        stepId: resolveStepIdForHop(hop.id, steps),
        label: hop.label,
        fingerprint,
        status,
        maskedValue,
      });
    }

    timelines.push({
      key,
      hops,
      mutatedBetweenHops,
    });
  }

  return timelines;
}
