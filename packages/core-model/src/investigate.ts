import type { JourneyDefinition } from './journeys.js';
import type { IncidentServiceDeclaration } from './incident.js';
import type { MaskedField } from './masking.js';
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

/** Whether a card fact may be shown in cleartext. */
export const FACT_DISCLOSURES = ['allowed', 'masked'] as const;

/** Discriminated disclosure of a card fact. */
export type FactDisclosure = (typeof FACT_DISCLOSURES)[number];

/** Words that mark a fact key as personal wherever they appear in it. */
const PERSONAL_KEY_PARTS = [
  'address',
  'authorization',
  'birth',
  'cardnumber',
  'clientip',
  'contact',
  'cookie',
  'cvv',
  'gender',
  'geolocation',
  'handle',
  'homecity',
  'ipv4',
  'ipv6',
  'latitude',
  'login',
  'longitude',
  'mail',
  'mobile',
  'nationalid',
  'msisdn',
  'name',
  'passport',
  'passwd',
  'password',
  'phone',
  'postalcode',
  'postcode',
  'pwd',
  'secret',
  'street',
  'taxid',
  'token',
  'zip',
];
/** Words that count only alone: `capacity` and `membership` contain them. */
const PERSONAL_KEY_WORDS = ['city', 'ip', 'sex', 'tel'];
/** Short words, counted only at the start or end of a word of the key. */
const PERSONAL_KEY_AFFIXES = ['dob', 'iban', 'ssn'];

/**
 * True for a fact key that is never shown in cleartext, whatever a pack
 * declares. Compounds count (`phonenumber`, `e_mail`, `address1`), so it also
 * refuses some harmless keys such as `plan_name`; those can stay masked.
 */
export function isNeverAllowedFactKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  const joined = words.join('');
  return (
    PERSONAL_KEY_PARTS.some((part) => joined.includes(part)) ||
    words.some((word) => PERSONAL_KEY_WORDS.includes(word.replace(/\d+$/, ''))) ||
    PERSONAL_KEY_AFFIXES.some((affix) =>
      words.some((word) => word.startsWith(affix) || word.endsWith(affix)),
    )
  );
}

/** Last words of a key under which a declared word may be shown. */
const WORD_KEY_ENDINGS = ['category', 'level', 'plan', 'status', 'tier', 'type'];
/** Last words of a key that holds a tally, not a year or a code. */
const NUMBER_KEY_ENDINGS = ['count', 'points', 'total'];
/** The only keys under which a date is shown: a date can name a birth or a diagnosis. */
const DATE_KEYS = [
  'created_at',
  'created_on',
  'customer_since',
  'expires_at',
  'expires_on',
  'member_since',
  'renews_at',
  'renews_on',
  'updated_at',
  'updated_on',
];

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Whether an allowed fact's value may be shown in cleartext. Booleans are;
 * dates only under {@link DATE_KEYS}; numbers only under a tally key; a word
 * only when the pack lists it in `values`, its key is of a non-personal form
 * and `structural` (it passes the structural scrubber).
 */
export function mayShowFactValue(
  key: string,
  value: unknown,
  structural: boolean,
  values: readonly string[] = [],
): boolean {
  if (typeof value === 'boolean' || value === 'true' || value === 'false') return true;
  if (isNeverAllowedFactKey(key)) return false;
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
  const endsWith = (endings: readonly string[]) => endings.includes(words.at(-1) ?? '');
  if (typeof value === 'number') return Number.isFinite(value) && endsWith(NUMBER_KEY_ENDINGS);
  if (typeof value !== 'string') return false;
  if (ISO_DATE_RE.test(value)) return DATE_KEYS.includes(words.join('_'));
  if (/^\d+(?:\.\d+)?$/.test(value)) return endsWith(NUMBER_KEY_ENDINGS);
  return structural && values.includes(value) && endsWith(WORD_KEY_ENDINGS);
}

/** One fact a pack may put on a subject card. Undeclared facts are dropped. */
export interface CardFactDefinition {
  readonly key: string;
  readonly label: string;
  readonly disclosure: FactDisclosure;
  /** The words this fact may show. Without them, no word is shown. */
  readonly values?: readonly string[];
}

/** How a pack's subjects are found in telemetry. */
export interface HistoryDeclaration {
  /** Span attribute that carries the subject's id. */
  readonly attribute: string;
  /** Declared, non-sensitive kind whose exact format that id has. */
  readonly identifierKind: string;
  /** Service to search, for backends that require one. */
  readonly service?: string;
}

/** Service names that together are one app, as its own telemetry records them. */
export interface AppServiceDeclaration {
  readonly appId: string;
  readonly services: readonly string[];
}

/**
 * The service names a pack declares for one app, or none. Spans and logs of
 * these count like the entry's own service, when the entry's is among them.
 */
export function declaredServices(
  manifest: DomainPackManifest | undefined,
  appId: string,
): readonly string[] {
  return manifest?.appServices?.find((a) => a.appId === appId)?.services ?? [];
}

/** Serializable description of a domain pack. Contains no real subject data. */
export interface DomainPackManifest {
  readonly schemaVersion: SchemaVersion;
  readonly packId: string;
  readonly subjectType: string;
  readonly identifierKinds: readonly IdentifierKindDefinition[];
  readonly cardFacts?: readonly CardFactDefinition[];
  readonly history?: HistoryDeclaration;
  readonly journeys?: readonly JourneyDefinition[];
  readonly incidentServices?: readonly IncidentServiceDeclaration[];
  readonly appServices?: readonly AppServiceDeclaration[];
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

/** Raw card answer. Values may be personal data and are masked on arrival. */
export type RawSubjectCard =
  | {
      readonly status: 'found';
      readonly facts: Readonly<Record<string, unknown>>;
      /** ISO-8601 time the source says these facts were current. */
      readonly asOf?: string;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'unsupported' };

/** Port: resolves identifiers to subjects and, optionally, describes them. */
export interface SubjectAdapter {
  resolveSubject(query: SubjectQuery): Promise<RawSubjectResolution>;
  fetchCard?(nativeId: string): Promise<RawSubjectCard>;
}

/** One labelled card fact, already masked. */
export interface SubjectCardFact {
  readonly label: string;
  readonly field: MaskedField;
}

/** A subject card. Fetched live and never stored. */
export interface SubjectCard {
  readonly subject: SubjectRef;
  readonly status: SubjectResolutionStatus;
  readonly facts: readonly SubjectCardFact[];
  /** When this tool fetched the card. */
  readonly fetchedAt: string;
  /** When the source says the facts were current; absent means it did not say. */
  readonly sourceAsOf?: string;
}

/** Search for traces carrying one attribute value. */
export interface ApmSearchQuery {
  readonly attribute: string;
  /** Goes into a backend URL: callers pass only `searchableSubjectValue` results. */
  readonly value: string;
  readonly service?: string;
  readonly startEpochMs: number;
  readonly endEpochMs: number;
  readonly limit: number;
}

/** Raw trace summary. Names may carry personal data. */
export interface ApmTraceSummary {
  readonly traceId: string;
  readonly entryName?: string;
  readonly serviceName?: string;
  readonly startTimeUnixNano?: string;
  readonly durationMs?: number;
}

/** `unsupported` means the backend was not asked. A failed request throws. */
export type ApmSearchResult =
  | { readonly status: 'ok'; readonly traces: readonly ApmTraceSummary[] }
  | { readonly status: 'unsupported'; readonly reason: string };

/** Port: optional trace search on a telemetry backend. */
export interface ApmSearch {
  search(query: ApmSearchQuery): Promise<ApmSearchResult>;
}

/** Whether a past request can be played back without risking a mutation claim. */
export const REPLAYABILITIES = ['read_only', 'not_replayable', 'cant_tell'] as const;

/** Discriminated replayability of a history row. */
export type Replayability = (typeof REPLAYABILITIES)[number];

/** One past request of a subject, already masked. */
export interface RequestHistoryRow {
  readonly traceId: string;
  readonly source: 'backend' | 'imported';
  readonly entry: MaskedField;
  readonly service: MaskedField;
  readonly startTimeUnixNano?: string;
  readonly durationMs?: number;
  readonly replay: Replayability;
}

/** `not_found` means a source answered with nothing within what it covers. */
export interface RequestHistoryResult {
  readonly status: SubjectResolutionStatus;
  readonly rows: readonly RequestHistoryRow[];
  /** Limits on what the answer covers, and sources that did not answer. */
  readonly warnings: readonly string[];
  /**
   * True only when the source covers every request of the subject, in every
   * service, for the period asked. A search of one service, or for requests
   * that carry one attribute, does not. Absent means false.
   */
  readonly complete?: boolean;
}

/** Query for a subject's past requests. */
export interface RequestHistoryQuery {
  readonly attribute: string;
  /** Raw subject id. Held in memory only. */
  readonly value: string;
  readonly service?: string;
}

/** Port: lists a subject's past requests. */
export interface RequestHistoryAdapter {
  listRequests(query: RequestHistoryQuery): Promise<RequestHistoryResult>;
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

/**
 * The only subject values allowed into a backend URL: the whole value has the
 * exact format of the declared non-sensitive kind, matches no sensitive kind,
 * and is not all digits. Anything else yields `undefined` (unsupported).
 */
export function searchableSubjectValue(
  manifest: DomainPackManifest,
  nativeId: string,
): string | undefined {
  const declared = manifest.identifierKinds.find(
    (k) => k.kind === manifest.history?.identifierKind,
  );
  if (declared === undefined || declared.sensitive !== false) return undefined;
  if (/^\d+$/.test(nativeId)) return undefined;
  if (createPatternDetector(declared).detect(nativeId) !== 'exact') return undefined;
  const looksSensitive = manifest.identifierKinds.some(
    (k) => k.sensitive && createPatternDetector(k).detect(nativeId) !== null,
  );
  return looksSensitive ? undefined : nativeId;
}
