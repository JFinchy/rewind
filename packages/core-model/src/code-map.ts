import type {
  BoundaryEdge,
  EntryPoint,
  SchemaVersion,
  SourceLocation,
} from './primitives.js';

/** AST node categories within a deterministic code map. */
export const CODE_NODE_KINDS = [
  'entry',
  'handler',
  'service',
  'branch',
  'branch_arm',
  'call',
  'flag',
  'log',
  'throw',
  'return',
  'catch',
  'unresolved',
] as const;

/** Discriminated AST node kind. */
export type CodeNodeKind = (typeof CODE_NODE_KINDS)[number];

/** Control-flow arm labels for branch child nodes. */
export const BRANCH_ARM_LABELS = [
  'then',
  'else',
  'case',
  'default',
  'catch',
  'finally',
] as const;

/** Discriminated label for a branch arm node. */
export type BranchArmLabel = (typeof BRANCH_ARM_LABELS)[number];

/** Deterministic structural node within an execution code map. */
export interface CodeNode {
  readonly id: string;
  readonly kind: CodeNodeKind;
  readonly symbol: string;
  readonly location: SourceLocation;
  readonly astHash: string;
  readonly parentId: string | null;
  readonly childrenIds: readonly string[];
  readonly condition?: string;
  readonly armLabel?: BranchArmLabel;
  readonly foldable?: boolean;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
}

/** Deterministic build metadata for a code map (explicitly excludes timestamps). */
export interface CodeMapManifest {
  readonly schemaVersion: SchemaVersion;
  readonly appId: string;
  readonly commitSha: string;
  readonly compilerVersion: string;
  readonly contentHash: string;
  readonly languages: readonly string[];
  readonly sourceFileCount: number;
}

/** Complete static code map built from a single repository commit. */
export interface CodeMap {
  readonly manifest: CodeMapManifest;
  readonly entryPoints: readonly EntryPoint[];
  readonly nodes: readonly CodeNode[];
  readonly boundaryEdges: readonly BoundaryEdge[];
}
