export {
  classifyEntryPointDiff,
  classifySlicesDiff,
  extractReachableSlice,
  extractReachableSliceForEntryPoint,
  type ClassifyEntryPointDiffInput,
  type EntryPointDiffResult,
  type EntryPointSlice,
} from './classifier.js';
export {
  buildHistoryLedger,
  type BuildHistoryLedgerOptions,
} from './differ.js';
export {
  assertSafeGitRef,
  extractPrMetadata,
  readFirstParentHistory,
  type PrMetadata,
  type RawFirstParentCommit,
} from './git-log.js';
export { detectStaleSteps } from './stale.js';
