import type { SchemaVersion } from './primitives.js';

/** Three-tier classification for commits relative to a target execution path. */
export const HISTORY_TIERS = [
  'changed_path',
  'edited_logic',
  'outside_path',
] as const;

/** Discriminated commit relevance tier. */
export type HistoryTier = (typeof HISTORY_TIERS)[number];

/** Single commit entry in a path-scoped history ledger. */
export interface HistoryCommitEntry {
  readonly commitSha: string;
  readonly parentSha: string | null;
  readonly isMergeCommit: boolean;
  readonly tier: HistoryTier;
  readonly title: string;
  readonly authorDateIso: string;
  readonly prNumber?: number;
  readonly prWhy?: string;
  readonly touchedNodeIds: readonly string[];
  readonly touchedFiles: readonly string[];
  readonly addedBranches: number;
  readonly removedBranches: number;
  readonly addedBoundaryEdges: number;
  readonly removedBoundaryEdges: number;
}

/** Aggregate counts of commits in each history relevance tier. */
export interface HistoryTierCounts {
  readonly changedPath: number;
  readonly editedLogic: number;
  readonly outsidePath: number;
}

/** Path-scoped commit history ledger comparing revisions of an entry point. */
export interface HistoryLedger {
  readonly schemaVersion: SchemaVersion;
  readonly appId: string;
  readonly entryPointId: string;
  readonly headCommitSha: string;
  readonly baseCommitSha: string | null;
  readonly entries: readonly HistoryCommitEntry[];
  readonly tierCounts: HistoryTierCounts;
}
