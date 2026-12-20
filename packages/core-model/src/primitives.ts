/** Canonical schema version for all Rewind core model artifacts. */
export const SCHEMA_VERSION = '1.0.0' as const;

/** Literal schema version type. */
export type SchemaVersion = typeof SCHEMA_VERSION;

/** 1-based source code span location within a repository file. */
export interface SourceLocation {
  readonly file: string;
  readonly line: number;
  readonly endLine?: number;
  readonly column?: number;
  readonly endColumn?: number;
}

/** Supported execution entry point categories across application architectures. */
export const ENTRY_POINT_KINDS = [
  'http_route',
  'server_action',
  'graphql_resolver',
  'ipc_command',
  'ui_trigger',
] as const;

/** Discriminated kind of an entry point. */
export type EntryPointKind = (typeof ENTRY_POINT_KINDS)[number];

/** Top-level execution trigger discovered in a repository commit. */
export interface EntryPoint {
  readonly id: string;
  readonly kind: EntryPointKind;
  readonly symbol: string;
  readonly label: string;
  readonly file: string;
  readonly line: number;
  readonly endLine?: number;
  readonly commitSha: string;
  readonly astHash: string;
  readonly language: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

/** External, persistence, IPC, flag, log, or exception boundary edge categories. */
export const BOUNDARY_EDGE_KINDS = [
  'http_egress',
  'db_query',
  'ipc_invoke',
  'feature_flag',
  'log_call',
  'throw',
] as const;

/** Discriminated kind of a boundary edge. */
export type BoundaryEdgeKind = (typeof BOUNDARY_EDGE_KINDS)[number];

/** Observable side-effect or control boundary emitted by a code map node. */
export interface BoundaryEdge {
  readonly id: string;
  readonly kind: BoundaryEdgeKind;
  readonly sourceNodeId: string;
  readonly target: string;
  readonly staticKey: string | null;
  readonly resolved: boolean;
  readonly unresolvedReason?: string;
  readonly location: SourceLocation;
  readonly metadata?: Readonly<Record<string, string>>;
}
