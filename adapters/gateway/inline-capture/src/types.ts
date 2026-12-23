import type {
  CodeMap,
  NormalizedTrace,
  StepModel,
} from '@rewind/core-model';
import type { RawTraceInput, SessionMasker } from '@rewind/masker';

/** Machine-readable reason codes for inline-capture and sandbox replay refusals. */
export type ReplayRefusalCode =
  | 'MUTATION_REJECTED'
  | 'REVEALED_REPLAY_REFUSED'
  | 'NON_LOOPBACK_SANDBOX_REFUSED'
  | 'UNPINNED_HOST'
  | 'IDENTITY_REFUSED';

/** Fail-closed refusal error thrown when replay or sandbox safety invariants fail. */
export class ReplayRefusalError extends Error {
  readonly code: ReplayRefusalCode;

  /** Construct a refusal error with a typed safety invariant code. */
  constructor(code: ReplayRefusalCode, message: string) {
    super(message);
    this.name = 'ReplayRefusalError';
    this.code = code;
  }
}

/** HTTP or GraphQL request specification submitted for read-only replay. */
export interface ReplayRequest {
  readonly method: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly graphqlOperation?: string;
  readonly readOnly?: boolean;
  readonly revealed?: boolean;
}

/** Input contract for executing a read-only inline capture replay. */
export interface RunReadOnlyReplayInput {
  readonly request: ReplayRequest;
  readonly codeMap: CodeMap;
  readonly entryPointId: string;
  readonly masker: SessionMasker;
  readonly fetchImpl?: typeof fetch;
}

/** Result returned from a validated, masked read-only replay. */
export interface ReadOnlyReplayResult {
  readonly status: number;
  readonly trace: NormalizedTrace;
  readonly stepModel: StepModel;
  readonly mode: 'read_only_replay';
}

/** Effective state of a single feature flag across base vs sandbox fork. */
export interface SandboxFlagState {
  readonly flagKey: string;
  readonly value: string;
  readonly defaultValue: string;
  readonly overridden: boolean;
}

/** Mock telemetry attributes injected when toggling a sandbox flag arm. */
export interface SandboxFlagArmTelemetry {
  readonly logPrefix?: string;
  readonly dbOperation?: string;
  readonly egressProvider?: string;
}

/** Input contract for forking a masked trace with local sandbox flag overrides. */
export interface SandboxForkInput {
  readonly codeMap: CodeMap;
  readonly entryPointId: string;
  readonly baseTrace: RawTraceInput;
  readonly flagOverrides: Readonly<Record<string, boolean | string>>;
  readonly revealed?: boolean;
  readonly sandboxUrl?: string;
  readonly flagArmTelemetry?: Readonly<
    Record<string, Readonly<Record<string, SandboxFlagArmTelemetry>>>
  >;
}

/** Result returned from a local sandbox flag-fork simulation. */
export interface SandboxForkResult {
  readonly mode: 'sandbox_mock';
  readonly trace: NormalizedTrace;
  readonly stepModel: StepModel;
  readonly flagStates: readonly SandboxFlagState[];
  readonly flippedFromBase: {
    readonly newlyEvidencedStepIds: readonly string[];
    readonly newlyUntakenArms: readonly string[];
  };
}
