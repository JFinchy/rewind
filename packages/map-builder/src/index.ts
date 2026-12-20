export { buildCodeMap, buildCodeMapFromDirectory } from './builder.js';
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
