import {
  createPatternDetector,
  detectIdentifier,
  validateDomainPackManifest,
  MAX_IDENTIFIER_LENGTH,
  type DomainPack,
  type IdentifierDetection,
  type SubjectRef,
  type SubjectResolutionStatus,
} from '@rewind/core-model';
import { createSessionMasker } from '@rewind/masker';

/** Request header carrying the percent-encoded identifier. */
export const IDENTIFIER_HEADER = 'x-rewind-identifier';

/** Response shape: kinds and opaque refs only, never the identifier. */
export interface IdentifierLookupResult {
  readonly detection: IdentifierDetection;
  readonly resolution?: {
    readonly status: SubjectResolutionStatus;
    readonly subjects: readonly SubjectRef[];
  };
}

/** Decode the identifier header, or `undefined` when absent or unusable. */
export function readIdentifierHeader(
  raw: string | readonly string[] | undefined,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 && decoded.length <= MAX_IDENTIFIER_LENGTH
      ? decoded
      : undefined;
  } catch {
    return undefined;
  }
}

/** True when the request's Host header names a loopback interface. */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host ?? '');
}

/**
 * Build the lookup for one server session. The pack is validated up front, and
 * one masker keeps subject refs stable until the process exits.
 *
 * The returned function yields `undefined` when `chosenKind` is not one of the
 * detected candidates.
 */
export function createIdentifierLookup(
  pack: DomainPack | undefined,
  /** Told each ref handed out, so later requests can name a subject by ref. */
  onSubject?: (subject: SubjectRef, nativeId: string) => void,
): (
  input: string,
  chosenKind?: string,
) => Promise<IdentifierLookupResult | undefined> {
  if (pack !== undefined) {
    const checked = validateDomainPackManifest(pack.manifest);
    if (!checked.ok) {
      const details = checked.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
      throw new Error(`Refused domain pack: ${details}`);
    }
  }
  const detectors = pack?.manifest.identifierKinds.map(createPatternDetector) ?? [];
  const masker = createSessionMasker();

  return async (input, chosenKind) => {
    const value = input.trim();
    const detection = detectIdentifier(value, detectors);
    if (
      chosenKind !== undefined &&
      !detection.candidates.some((c) => c.kind === chosenKind)
    ) {
      return undefined;
    }
    // Only an exact match, or an explicit human choice, reaches the adapter.
    const kind =
      chosenKind ??
      (detection.status === 'exact' ? detection.candidates[0]?.kind : undefined);
    if (pack === undefined || kind === undefined) {
      return { detection };
    }

    const failed: IdentifierLookupResult = {
      detection,
      resolution: { status: 'error', subjects: [] },
    };
    try {
      const raw = await pack.subjectAdapter.resolveSubject({ kind, value });
      if (raw.status !== 'found') {
        return { detection, resolution: { status: raw.status, subjects: [] } };
      }
      const { subjectType } = pack.manifest;
      const subjects: SubjectRef[] = [];
      for (const nativeId of new Set(raw.nativeIds)) {
        // Prefixed: an id of `0` or `-1` is a subject, not a placeholder.
        const ref =
          nativeId === '' ? undefined : masker.fingerprintValue(`subject.${subjectType}`, `id:${nativeId}`);
        if (ref === undefined) return failed;
        subjects.push({ subjectType, ref });
        onSubject?.({ subjectType, ref }, nativeId);
      }
      return {
        detection,
        resolution: {
          status: subjects.length > 0 ? 'found' : 'not_found',
          subjects,
        },
      };
    } catch {
      // Adapter errors may quote the identifier, so the message is dropped.
      return failed;
    }
  };
}
