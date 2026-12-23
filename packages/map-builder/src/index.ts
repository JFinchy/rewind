export { buildCodeMap, buildCodeMapFromDirectory } from './builder.js';
export {
  buildDataFlow,
  type BuildDataFlowInput,
  type BuildDataFlowResult,
  type DataFlowReport,
  type DataFlowSource,
  type FlowCall,
  type FlowFunction,
  type FlowUnresolved,
  type FlowValue,
} from './data-flow.js';
export {
  compareUtf16,
  extractCommitArchive,
  listRepoFiles,
  resolveCommitSha,
  type CommitArchiveHandle,
} from './git-archive.js';
export { linkCrossLanguageIpc } from './ipc-linker.js';
export type {
  AdapterExtractContext,
  AdapterExtractResult,
  BuildCodeMapFromDirOptions,
  BuildCodeMapOptions,
  BuildCodeMapResult,
  LanguageAdapter,
} from './types.js';
