import type {
  BoundaryEdge,
  CodeMap,
  CodeNode,
  EntryPoint,
} from '@rewind/core-model';
import type { FlowFunction } from './data-flow.js';

/** Input context passed to a language adapter during static code map extraction. */
export interface AdapterExtractContext {
  readonly rootDir: string;
  readonly commitSha: string;
  readonly files: readonly string[];
  readonly readFile: (relPath: string) => string;
}

/** Deterministic static extraction output produced by a single language adapter. */
export interface AdapterExtractResult {
  readonly language: string;
  readonly compilerVersion: string;
  readonly entryPoints: readonly EntryPoint[];
  readonly nodes: readonly CodeNode[];
  readonly boundaryEdges: readonly BoundaryEdge[];
  readonly sourceFileCount: number;
}

/** Contract implemented by every language-specific static extractor adapter. */
export interface LanguageAdapter {
  readonly language: string;
  extract(
    ctx: AdapterExtractContext,
  ): AdapterExtractResult | Promise<AdapterExtractResult>;
  /** Per-function value flow. Without it, data flow is not followed for the language. */
  extractFlows?(ctx: AdapterExtractContext): readonly FlowFunction[] | Promise<readonly FlowFunction[]>;
}

/** Options for building a deterministic `CodeMap` directly from a git repository ref. */
export interface BuildCodeMapOptions {
  readonly repoPath: string;
  readonly ref: string;
  readonly appId: string;
  readonly adapters: readonly LanguageAdapter[];
  readonly cacheDir?: string;
}

/** Options for building a deterministic `CodeMap` from an extracted directory tree. */
export interface BuildCodeMapFromDirOptions {
  readonly rootDir: string;
  readonly commitSha: string;
  readonly appId: string;
  readonly adapters: readonly LanguageAdapter[];
  readonly cacheDir?: string;
}

/** Result returned by `buildCodeMap` and `buildCodeMapFromDirectory`. */
export interface BuildCodeMapResult {
  readonly map: CodeMap;
  readonly canonicalJson: string;
  readonly cachePath?: string;
}
