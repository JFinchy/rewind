import type { BoundaryEdgeKind, SchemaVersion } from './primitives.js';

/** Available synchronized visual stage views. */
export const VISUAL_STAGE_MODES = [
  'architecture',
  'ui_verification',
  'state_machine',
] as const;

/** Discriminated visual stage mode. */
export type VisualStageMode = (typeof VISUAL_STAGE_MODES)[number];

/** Component categories in the architecture topology view. */
export const ARCHITECTURE_NODE_KINDS = [
  'caller',
  'gateway',
  'service',
  'datastore',
  'external',
  'ipc_host',
] as const;

/** Discriminated architecture node kind. */
export type ArchitectureNodeKind = (typeof ARCHITECTURE_NODE_KINDS)[number];

/** Node in the architecture topology diagram. */
export interface ArchitectureNode {
  readonly id: string;
  readonly kind: ArchitectureNodeKind;
  readonly label: string;
  readonly sublabel?: string;
}

/** Directed connection in the architecture topology diagram. */
export interface ArchitectureEdge {
  readonly id: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly label: string;
  readonly kind: BoundaryEdgeKind;
}

/** Core web performance metrics captured alongside a UI verification frame. */
export interface WebVitalsSnapshot {
  readonly lcpMs?: number;
  readonly inpMs?: number;
  readonly cls?: number;
  readonly ttfbMs?: number;
}

/** Synchronized UI verification frame tied to execution steps. */
export interface UiVerificationFrame {
  readonly frameId: string;
  readonly timestampOffsetMs: number;
  readonly label: string;
  readonly screenshotRef?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly webVitals?: WebVitalsSnapshot;
}

/** Directed transition in the state machine stage view. */
export interface StateMachineTransition {
  readonly id: string;
  readonly fromState: string;
  readonly toState: string;
  readonly event: string;
  readonly guard?: string;
}

/** Verification status of a safety property claim. */
export const SAFETY_PROPERTY_STATUSES = [
  'verified',
  'violated',
  'proposed',
  "Can't tell",
] as const;

/** Discriminated safety property verification status. */
export type SafetyPropertyStatus = (typeof SAFETY_PROPERTY_STATUSES)[number];

/** Evidenced or proposed invariant associated with execution steps. */
export interface SafetyProperty {
  readonly id: string;
  readonly statement: string;
  readonly status: SafetyPropertyStatus;
  readonly relatedStepNumbers: readonly number[];
  readonly evidenceRefs: readonly string[];
}

/** Per-step projection synchronizing code steps with visual stage highlights. */
export interface VisualStageStep {
  readonly stepNumber: number;
  readonly executionStepId: string;
  readonly caption: string;
  readonly activeArchitectureNodeIds: readonly string[];
  readonly activeArchitectureEdgeIds: readonly string[];
  readonly uiFrameId?: string;
  readonly activeState?: string;
  readonly transitionId?: string;
}

/** Provenance classification for a code change or decision in PR review mode. */
export const DECISION_ORIGINS = [
  'human_prompt',
  'autonomous_agent_choice',
  'unknown',
] as const;

/** Discriminated origin of a reviewed engineering decision. */
export type DecisionOrigin = (typeof DECISION_ORIGINS)[number];

/** Synchronized visual stage model across architecture, UI, and state machine views. */
export interface VisualStage {
  readonly schemaVersion: SchemaVersion;
  readonly commitSha: string;
  readonly entryPointId: string;
  readonly availableModes: readonly VisualStageMode[];
  readonly steps: readonly VisualStageStep[];
  readonly architecture: {
    readonly nodes: readonly ArchitectureNode[];
    readonly edges: readonly ArchitectureEdge[];
  };
  readonly uiFrames: readonly UiVerificationFrame[];
  readonly stateMachine: {
    readonly initialState: string;
    readonly states: readonly string[];
    readonly transitions: readonly StateMachineTransition[];
  };
  readonly safetyProperties: readonly SafetyProperty[];
}
