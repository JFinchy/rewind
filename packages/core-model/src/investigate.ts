import type { SchemaVersion } from './primitives.js';

/** Strength of a single detector match. Only `exact` may be acted on unprompted. */
export const IDENTIFIER_CONFIDENCES = ['exact', 'likely'] as const;

/** Discriminated strength of a detector match. */
export type IdentifierConfidence = (typeof IDENTIFIER_CONFIDENCES)[number];

/** Overall outcome of running every registered detector over one input. */
export const IDENTIFIER_DETECTION_STATUSES = [
  'exact',
  'likely',
  'ambiguous',
  'unrecognized',
] as const;

/** Discriminated outcome of identifier detection. */
export type IdentifierDetectionStatus =
  (typeof IDENTIFIER_DETECTION_STATUSES)[number];

/** Outcome of asking a subject adapter to resolve an identifier. */
export const SUBJECT_RESOLUTION_STATUSES = [
  'found',
  'not_found',
  'unsupported',
  'error',
] as const;

/** `unsupported` (cannot answer) is deliberately distinct from `not_found` (empty). */
export type SubjectResolutionStatus =
  (typeof SUBJECT_RESOLUTION_STATUSES)[number];

/** Declarative identifier kind contributed by a domain pack. */
export interface IdentifierKindDefinition {
  readonly kind: string;
  readonly label: string;
  /** Sensitive values never appear in URLs, filenames, logs, audit lines, share links or MCP responses. */
  readonly sensitive: boolean;
  /** Anchored regular expression for a format that identifies this kind on its own. */
  readonly exactPattern?: string;
  /** Anchored regular expression for a looser format that needs a human to confirm. */
  readonly likelyPattern?: string;
}

/** Serializable description of a domain pack. Contains no real subject data. */
export interface DomainPackManifest {
  readonly schemaVersion: SchemaVersion;
  readonly packId: string;
  readonly subjectType: string;
  readonly identifierKinds: readonly IdentifierKindDefinition[];
}

/** Port: recognizes one identifier kind. Implementations must be pure. */
export interface IdentifierDetector {
  readonly kind: string;
  readonly label: string;
  readonly sensitive: boolean;
  detect(input: string): IdentifierConfidence | null;
}

/** One kind the input could be. Never carries the input itself. */
export interface IdentifierCandidate {
  readonly kind: string;
  readonly label: string;
  readonly sensitive: boolean;
  readonly confidence: IdentifierConfidence;
}

/** Ranked detection outcome. */
export interface IdentifierDetection {
  readonly status: IdentifierDetectionStatus;
  readonly candidates: readonly IdentifierCandidate[];
}

/** Opaque handle to a subject: a session-keyed HMAC, never a native id. */
export interface SubjectRef {
  readonly subjectType: string;
  readonly ref: string;
}

/** Raw query handed to a subject adapter. Held in memory only. */
export interface SubjectQuery {
  readonly kind: string;
  readonly value: string;
}

/** Raw adapter answer. `nativeIds` must be HMAC'd before it leaves the composition root. */
export type RawSubjectResolution =
  | { readonly status: 'found'; readonly nativeIds: readonly string[] }
  | { readonly status: 'not_found' }
  | { readonly status: 'unsupported' };

/** Port: resolves identifiers to subjects. */
export interface SubjectAdapter {
  resolveSubject(query: SubjectQuery): Promise<RawSubjectResolution>;
}

/** A loaded domain pack: its declarative manifest plus the adapter that answers for it. */
export interface DomainPack {
  readonly manifest: DomainPackManifest;
  readonly subjectAdapter: SubjectAdapter;
}

/** Longest input any detector is asked to inspect; longer text is not an identifier. */
export const MAX_IDENTIFIER_LENGTH = 256;

/** Force a whole-input match, so a top-level `|` cannot escape the anchors. */
function compileWhole(source: string): RegExp {
  return new RegExp(`^(?:${source})$`);
}

/** Build the detector for one declarative kind definition. */
export function createPatternDetector(
  definition: IdentifierKindDefinition,
): IdentifierDetector {
  const exact =
    definition.exactPattern === undefined
      ? undefined
      : compileWhole(definition.exactPattern);
  const likely =
    definition.likelyPattern === undefined
      ? undefined
      : compileWhole(definition.likelyPattern);
  return {
    kind: definition.kind,
    label: definition.label,
    sensitive: definition.sensitive,
    detect(input) {
      if (exact?.test(input) === true) return 'exact';
      if (likely?.test(input) === true) return 'likely';
      return null;
    },
  };
}

/**
 * Run every detector and rank the matches: exact before likely, then by kind.
 *
 * The status is `exact` only when a single kind matched exactly, and `likely`
 * only when the sole candidate is a likely one. Two or more contenders at the
 * winning strength are `ambiguous`, so the caller must ask rather than pick.
 */
export function detectIdentifier(
  input: string,
  detectors: readonly IdentifierDetector[],
): IdentifierDetection {
  const value = input.trim();
  const candidates: IdentifierCandidate[] = [];
  if (value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH) {
    for (const detector of detectors) {
      const confidence = detector.detect(value);
      if (confidence !== null) {
        candidates.push({
          kind: detector.kind,
          label: detector.label,
          sensitive: detector.sensitive,
          confidence,
        });
      }
    }
  }
  candidates.sort((a, b) => {
    if (a.confidence !== b.confidence) return a.confidence === 'exact' ? -1 : 1;
    return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
  });

  const exactCount = candidates.filter((c) => c.confidence === 'exact').length;
  let status: IdentifierDetectionStatus;
  if (candidates.length === 0) status = 'unrecognized';
  else if (exactCount === 1) status = 'exact';
  else if (exactCount === 0 && candidates.length === 1) status = 'likely';
  else status = 'ambiguous';
  return { status, candidates };
}
