/**
 * Verdicts: what the recorded evidence of one request supports saying about why
 * it failed. Categories are few on purpose, and each states an observation, not
 * a root cause. Short of a category's minimum evidence the answer is `cant_tell`.
 */
import type { Certainty } from './step-model.js';

export const VERDICT_CATEGORIES = [
  'dependency_error',
  'thrown_error',
  'request_rejected',
  'cant_tell',
] as const;

export type VerdictCategory = (typeof VERDICT_CATEGORIES)[number];

/** Needed by every category but `cant_tell`. */
export const VERDICT_COMMON_EVIDENCE =
  "A code map of the trace's own commit, exactly one entry point the trace is shown to have run, and a recorded failure on its entry span.";

/** The claim each category makes and the least evidence it needs. */
export const VERDICT_RULES: Readonly<
  Record<VerdictCategory, { readonly claim: string; readonly minimum: string }>
> = {
  dependency_error: {
    claim:
      'The request failed, and a dependency call made by evidenced code recorded an error. This is not a root cause.',
    minimum: 'An Evidenced database, HTTP or IPC step whose own span, not the entry span, records an error.',
  },
  thrown_error: {
    claim:
      'The request failed, and an error matching a throw in its code was recorded. This does not show the throw caused the failure.',
    minimum: 'An Evidenced throw matched by an error span or an error log.',
  },
  request_rejected: {
    claim: 'The entry point answered with a 4xx status.',
    minimum: 'A readable 4xx status on every entry span.',
  },
  cant_tell: {
    claim: "Can't tell why from the recorded evidence.",
    minimum: 'Anything short of another category, or more than one category at once.',
  },
};

/** Ids only: where the evidence for a verdict sits. */
export interface VerdictCitation {
  readonly category: VerdictCategory;
  readonly ruleId: string;
  readonly nodeId: string;
  /** Absent when the deciding record is a log line. */
  readonly spanId?: string;
}

export interface Verdict {
  readonly category: VerdictCategory;
  readonly certainty: Certainty;
  /** Fixed text; never built from telemetry. */
  readonly reason: string;
  readonly traceId: string;
  readonly commitSha?: string;
  /** Present only when the trace is shown to have run it. */
  readonly entryPointId?: string;
  readonly citations: readonly VerdictCitation[];
  /** Categories that matched when more than one did, so none was chosen. */
  readonly contenders: readonly VerdictCategory[];
  readonly warnings: readonly string[];
}

/** A human's disagreement or confirmation, held beside the computed verdict. */
export interface ReviewedVerdict {
  readonly computed: Verdict;
  readonly override?: { readonly category: VerdictCategory; readonly setBy: 'human' };
}

export function isVerdictCategory(value: unknown): value is VerdictCategory {
  return (VERDICT_CATEGORIES as readonly unknown[]).includes(value);
}

/** The override is a category and nothing else: free text could name a person. */
export function withHumanOverride(computed: Verdict, category?: VerdictCategory): ReviewedVerdict {
  return category === undefined
    ? { computed }
    : { computed, override: { category, setBy: 'human' } };
}

export interface TicketContext {
  readonly incidentIds?: readonly string[];
  readonly journeys?: readonly { readonly journeyId: string; readonly stepIds: readonly string[] }[];
}

export interface TicketExport {
  readonly kind: 'rewind.verdict';
  readonly traceId: string;
  readonly commitSha: string;
  readonly entryPointId?: string;
  readonly computed: { readonly category: VerdictCategory; readonly certainty: Certainty };
  readonly override?: { readonly category: VerdictCategory; readonly setBy: 'human' };
  readonly contenders: readonly VerdictCategory[];
  readonly citations: readonly VerdictCitation[];
  readonly incidentIds: readonly string[];
  readonly journeys: readonly { readonly journeyId: string; readonly stepIds: readonly string[] }[];
  /** The same content as plain text, to paste into a ticket. */
  readonly text: string;
}

const TRACE_ID_RE = /^[0-9a-f]{16,32}$/i;
const SPAN_ID_RE = /^[0-9a-f]{16}$/i;
const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
/** Ids from code maps, packs and incident systems: never free text. */
const ID_RE = /^[A-Za-z0-9_.:\/#$()\[\]<>{}*=,-]{1,300}$/;

const idOr = (value: string, pattern: RegExp): string => (pattern.test(value) ? value : 'unknown');

/** Ticket-ready, ids only: every value is checked, and no reason or warning text is copied. */
export function buildTicketExport(
  reviewed: ReviewedVerdict,
  context: TicketContext = {},
): TicketExport {
  const { computed, override } = reviewed;
  const traceId = idOr(computed.traceId, TRACE_ID_RE);
  const commitSha = idOr(computed.commitSha ?? '', COMMIT_RE);
  const entryPointId =
    computed.entryPointId !== undefined && ID_RE.test(computed.entryPointId)
      ? computed.entryPointId
      : undefined;
  const citations = computed.citations.map((c) => ({
    category: c.category,
    ruleId: idOr(c.ruleId, ID_RE),
    nodeId: idOr(c.nodeId, ID_RE),
    ...(c.spanId !== undefined && SPAN_ID_RE.test(c.spanId) ? { spanId: c.spanId } : {}),
  }));
  const incidentIds = (context.incidentIds ?? []).filter((id) => ID_RE.test(id));
  const journeys = (context.journeys ?? [])
    .filter((j) => ID_RE.test(j.journeyId))
    .map((j) => ({ journeyId: j.journeyId, stepIds: j.stepIds.filter((s) => ID_RE.test(s)) }));
  const text = [
    `Rewind verdict for trace ${traceId}`,
    `Commit: ${commitSha}`,
    `Entry point: ${entryPointId ?? "can't tell"}`,
    `Computed: ${computed.category} (${computed.certainty})`,
    VERDICT_RULES[computed.category].claim,
    ...(override ? [`Human override: ${override.category}`] : []),
    ...(computed.contenders.length > 0 ? [`Matched, none chosen: ${computed.contenders.join(', ')}`] : []),
    ...citations.map(
      (c) => `Evidence: ${c.category} ${c.ruleId} node ${c.nodeId}${c.spanId ? ` span ${c.spanId}` : ''}`,
    ),
    ...(incidentIds.length > 0 ? [`Incidents: ${incidentIds.join(', ')}`] : []),
    ...journeys.map((j) => `Journey: ${j.journeyId} steps ${j.stepIds.join(', ')}`),
  ].join('\n');
  return {
    kind: 'rewind.verdict',
    traceId,
    commitSha,
    ...(entryPointId !== undefined ? { entryPointId } : {}),
    computed: { category: computed.category, certainty: computed.certainty },
    ...(override ? { override } : {}),
    contenders: computed.contenders,
    citations,
    incidentIds,
    journeys,
    text,
  };
}
