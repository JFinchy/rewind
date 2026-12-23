import type { SubjectResolutionStatus, Replayability } from './investigate.js';
import type { EntryPointKind } from './primitives.js';
import type { Certainty } from './step-model.js';

/**
 * What one run of a journey shows about one step. `not_observed` is not a
 * failure: nothing was seen, which is not the same as nothing having happened.
 */
export const JOURNEY_STEP_STATES = ['reached', 'failed', 'skipped', 'not_observed'] as const;

/** Discriminated state of a journey step. */
export type JourneyStepState = (typeof JOURNEY_STEP_STATES)[number];

/** Why the requests of one run are held to belong together. */
export const JOURNEY_GROUPINGS = ['correlation_key', 'time_gap'] as const;

/** `correlation_key` is recorded in telemetry; `time_gap` is a rule of thumb. */
export type JourneyGrouping = (typeof JOURNEY_GROUPINGS)[number];

/** Whether a request's entry recorded success. */
export const REQUEST_OUTCOMES = ['succeeded', 'failed', 'unrecorded'] as const;

/** Discriminated outcome of one request. */
export type RequestOutcome = (typeof REQUEST_OUTCOMES)[number];

/** Whether a declared step still matches the code. */
export const STEP_STALENESS = ['current', 'removed', 'renamed', 'cant_tell'] as const;

/** `removed` and `renamed` need an earlier commit that had the entry point. */
export type StepStalenessStatus = (typeof STEP_STALENESS)[number];

/** One step of a journey, named by the code entry point that serves it. */
export interface JourneyStepDefinition {
  readonly id: string;
  readonly label: string;
  readonly entryKind: EntryPointKind;
  /** The entry point's label or symbol, exactly. */
  readonly entry: string;
}

/** A path through the product, declared by a domain pack. */
export interface JourneyDefinition {
  readonly id: string;
  readonly label: string;
  /**
   * The app whose code serves the steps. Without it, staleness can be told only
   * when a single app is loaded.
   */
  readonly appId?: string;
  readonly steps: readonly JourneyStepDefinition[];
  /** Longest pause between two requests of one run when no key joins them. */
  readonly maxGapMs: number;
  /** Span attribute that names the run, when the system records one. */
  readonly correlationAttribute?: string;
}

/** What one past request was observed to do. Holds no telemetry values. */
export interface JourneyRequest {
  readonly traceId: string;
  readonly startTimeUnixNano?: string;
  /** Session fingerprints of correlation attributes, by attribute name. */
  readonly keys?: Readonly<Record<string, string>>;
  /** Absent: what this request served can't be told. */
  readonly entry?: {
    /** The app of the code map that named the entry. */
    readonly appId?: string;
    readonly kind: EntryPointKind;
    readonly label: string;
    readonly symbol: string;
  };
  readonly outcome: RequestOutcome;
  readonly replay: Replayability;
}

/** Whether one declared step still matches the code. */
export interface StepStaleness {
  readonly stepId: string;
  readonly status: StepStalenessStatus;
  /** The label the history differ matched the old entry point to. */
  readonly renamedTo?: string;
}

/** One step within one run. */
export interface JourneyStepResult {
  readonly stepId: string;
  readonly label: string;
  readonly state: JourneyStepState;
  readonly certainty: Certainty;
  readonly reason: string;
  /** The latest request observed for this step. */
  readonly traceId?: string;
  readonly outcome?: RequestOutcome;
  readonly replay?: Replayability;
  readonly attempts: number;
}

/** One pass through a journey. Holds only steps and trace ids. */
export interface JourneyRun {
  readonly groupedBy: JourneyGrouping;
  readonly startTimeUnixNano: string;
  readonly steps: readonly JourneyStepResult[];
  /** Requests inside the run whose entry point can't be told. */
  readonly unexamined: number;
}

/** Everything observed for one declared journey. */
export interface JourneyOutcome {
  readonly journeyId: string;
  readonly label: string;
  readonly stale: readonly (StepStaleness & { readonly label: string })[];
  /** Empty means no run was observed, not that none happened. */
  readonly runs: readonly JourneyRun[];
}

/** A repeated sequence of entry points, offered as a suggestion only. */
export interface JourneySuggestion {
  readonly entries: readonly string[];
  readonly occurrences: number;
}

/** Journeys and suggestions for one subject. */
export interface JourneyReport {
  readonly status: SubjectResolutionStatus;
  readonly journeys: readonly JourneyOutcome[];
  readonly suggestions: readonly JourneySuggestion[];
  readonly warnings: readonly string[];
}
