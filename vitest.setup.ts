// Git exports these to hooks and `rebase --exec`. Inherited, they point every
// `git` a test runs at the real repository instead of its fixture.
for (const name of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
]) {
  delete process.env[name];
}
