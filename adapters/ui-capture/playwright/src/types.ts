import type { UiVerificationFrame, WebVitalsSnapshot } from '@rewind/core-model';

/** Explicit hint matching a Playwright frame artifact to a step or execution phase. */
export interface StepMatchHint {
  readonly kind?: string;
  readonly symbolIncludes?: string;
  readonly phase?: 'before_action' | 'in_flight' | 'after_action' | 'error';
}

/** Raw Playwright frame artifact captured during UI verification before step linking. */
export interface PlaywrightFrameArtifact {
  readonly frameId: string;
  readonly timestampOffsetMs: number;
  readonly label: string;
  readonly screenshotRef?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly webVitals?: WebVitalsSnapshot;
  readonly stepMatchHint?: StepMatchHint;
}

/** Manifest of Playwright spec files and captured frame artifacts for a commit. */
export interface PlaywrightCaptureManifest {
  readonly appId: string;
  readonly commitSha: string;
  readonly specFiles: readonly string[];
  readonly artifacts: readonly PlaywrightFrameArtifact[];
}

/** Binding classification distinguishing UI boundary captures from inherited server steps. */
export type StepFrameBindingKind = 'direct_ui_boundary' | 'shared_server_step';

/** Frame binding attached to an individual Step-Through execution step. */
export interface StepFrameBinding {
  readonly frameId: string;
  readonly bindingKind: StepFrameBindingKind;
}

/** Normalized UI frames and JSON-serializable step bindings keyed by step number. */
export interface LinkedUiFramesResult {
  readonly uiFrames: readonly UiVerificationFrame[];
  readonly stepFrameBindings: Readonly<Record<string, StepFrameBinding>>;
}
