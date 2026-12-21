import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  validateHistoryLedger,
  type CodeMap,
  type EntryPoint,
} from '@rewind/core-model';
import { buildCodeMap, type LanguageAdapter } from '@rewind/map-builder';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import {
  buildHistoryLedger,
  classifyEntryPointDiff,
  extractPrMetadata,
  readFirstParentHistory,
} from '../index.js';

const BETTER_ENG_PATH = process.env['REWIND_BETTER_ENG_REPO'] ?? '';
const BETTER_ENG_REF = 'effb09f';

const PORTFOLIO_PATH = process.env['REWIND_PORTFOLIO_REPO'] ?? '';
const PORTFOLIO_REF = '03954ff';

function runGit(repoPath: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
  }).trim();
}

function writeRepoFile(
  repoPath: string,
  relPath: string,
  content: string,
): void {
  const fullPath = path.join(repoPath, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

describe('history-differ', () => {
  it('extracts PR metadata without undefined optional fields', () => {
    const mergeMeta = extractPrMetadata(
      'Merge pull request #42 from feat/risk-check',
      '  Why: block high-risk orders \n',
    );
    expect(mergeMeta.prNumber).toBe(42);
    expect(mergeMeta.prWhy).toBe('Why: block high-risk orders');

    const squashMeta = extractPrMetadata(
      'feat(orders): add fee rounding (#107)',
      '   ',
    );
    expect(squashMeta.prNumber).toBe(107);
    expect('prWhy' in squashMeta).toBe(false);

    const plainMeta = extractPrMetadata('chore: update docs', '');
    expect('prNumber' in plainMeta).toBe(false);
    expect('prWhy' in plainMeta).toBe(false);
  });

  it('classifies 4-commit history with merge commit into all 3 tiers and skips unnecessary rebuilds', async () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-history-differ-'),
    );

    try {
      runGit(tmpRepo, ['init', '-b', 'main']);
      runGit(tmpRepo, ['config', 'user.email', 'test@rewind.local']);
      runGit(tmpRepo, ['config', 'user.name', 'Rewind Test']);

      // Commit 1 (base): src/orders.ts + README.md
      writeRepoFile(tmpRepo, 'README.md', '# Orders Service\n');
      writeRepoFile(
        tmpRepo,
        'src/orders.ts',
        [
          'declare const app: { post(path: string, fn: (amount: number) => string): void };',
          '',
          "app.post('/api/orders', (amount: number) => {",
          '  const fee = amount * 0.02;',
          '  const label = "standard";',
          '  return `${label}:${String(amount + fee)}`;',
          '});',
          '',
        ].join('\n'),
      );
      runGit(tmpRepo, ['add', '.']);
      runGit(tmpRepo, ['commit', '-m', 'feat: initial orders endpoint']);
      const commit1Sha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

      // Commit 2: edits ONLY README.md -> outside_path
      writeRepoFile(tmpRepo, 'README.md', '# Orders Service\n\nUpdated docs.\n');
      runGit(tmpRepo, ['add', 'README.md']);
      runGit(tmpRepo, ['commit', '-m', 'docs: expand README']);
      const commit2Sha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

      // Commit 3: edits literal/arithmetic inside src/orders.ts without changing branches or edges -> edited_logic
      writeRepoFile(
        tmpRepo,
        'src/orders.ts',
        [
          'declare const app: { post(path: string, fn: (amount: number) => string): void };',
          '',
          "app.post('/api/orders', (amount: number) => {",
          '  const fee = amount * 0.035;',
          '  const label = "priority";',
          '  return `${label}:${String(amount + fee)}`;',
          '});',
          '',
        ].join('\n'),
      );
      runGit(tmpRepo, ['add', 'src/orders.ts']);
      runGit(tmpRepo, ['commit', '-m', 'refactor: adjust order fee calculation']);
      const commit3Sha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

      // Commit 4: feature branch + --no-ff merge commit adding branch + console.warn boundary edge -> changed_path
      runGit(tmpRepo, ['checkout', '-b', 'feat/risk-check']);
      writeRepoFile(
        tmpRepo,
        'src/orders.ts',
        [
          'declare const app: { post(path: string, fn: (amount: number) => string): void };',
          '',
          "app.post('/api/orders', (amount: number) => {",
          '  const fee = amount * 0.035;',
          '  const label = "priority";',
          '  if (amount > 1000) {',
          "    console.warn('high-risk');",
          '  }',
          '  return `${label}:${String(amount + fee)}`;',
          '});',
          '',
        ].join('\n'),
      );
      runGit(tmpRepo, ['add', 'src/orders.ts']);
      runGit(tmpRepo, ['commit', '-m', 'feat: add high-risk threshold check']);

      runGit(tmpRepo, ['checkout', 'main']);
      runGit(tmpRepo, [
        'merge',
        '--no-ff',
        'feat/risk-check',
        '-m',
        'Merge pull request #42 from feat/risk-check',
        '-m',
        'Why: block high-risk orders',
      ]);
      const commit4Sha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

      const baseAdapter = createTypeScriptAdapter();

      // Verify fast-path pre-filter skips rebuilding beforeMap on commit 2.
      let fastPathExtractCalls = 0;
      const fastPathSpyAdapter: LanguageAdapter = {
        language: baseAdapter.language,
        async extract(ctx) {
          fastPathExtractCalls += 1;
          return baseAdapter.extract(ctx);
        },
      };

      const commit2OnlyLedger = await buildHistoryLedger({
        repoPath: tmpRepo,
        ref: commit2Sha,
        appId: 'orders-app',
        entryPointId: 'POST /api/orders',
        adapters: [fastPathSpyAdapter],
        maxCommits: 1,
      });

      expect(validateHistoryLedger(commit2OnlyLedger).ok).toBe(true);
      expect(commit2OnlyLedger.entries).toHaveLength(1);
      expect(commit2OnlyLedger.entries[0]?.tier).toBe('outside_path');
      expect(fastPathExtractCalls).toBe(1);

      // Full 4-commit ledger verification
      let totalExtractCalls = 0;
      const countingAdapter: LanguageAdapter = {
        language: baseAdapter.language,
        async extract(ctx) {
          totalExtractCalls += 1;
          return baseAdapter.extract(ctx);
        },
      };

      const ledger = await buildHistoryLedger({
        repoPath: tmpRepo,
        ref: 'main',
        appId: 'orders-app',
        entryPointId: 'POST /api/orders',
        adapters: [countingAdapter],
        maxCommits: 10,
      });

      expect(validateHistoryLedger(ledger).ok).toBe(true);
      expect(totalExtractCalls).toBe(4);
      expect(ledger.headCommitSha).toBe(commit4Sha);
      expect(ledger.baseCommitSha).toBeNull();
      expect(ledger.entries).toHaveLength(4);
      expect(ledger.tierCounts).toEqual({
        changedPath: 2,
        editedLogic: 1,
        outsidePath: 1,
      });

      const [entry4, entry3, entry2, entry1] = ledger.entries;
      expect(entry4?.commitSha).toBe(commit4Sha);
      expect(entry4?.parentSha).toBe(commit3Sha);
      expect(entry4?.tier).toBe('changed_path');
      expect(entry4?.isMergeCommit).toBe(true);
      expect(entry4?.prNumber).toBe(42);
      expect(entry4?.prWhy).toBe('Why: block high-risk orders');
      expect(entry4?.addedBranches).toBeGreaterThanOrEqual(1);
      expect(entry4?.addedBoundaryEdges).toBeGreaterThanOrEqual(1);
      expect(entry4?.touchedFiles).toEqual(['src/orders.ts']);

      expect(entry3?.commitSha).toBe(commit3Sha);
      expect(entry3?.parentSha).toBe(commit2Sha);
      expect(entry3?.tier).toBe('edited_logic');
      expect(entry3?.isMergeCommit).toBe(false);
      expect(entry3?.addedBranches).toBe(0);
      expect(entry3?.removedBranches).toBe(0);
      expect(entry3?.addedBoundaryEdges).toBe(0);
      expect(entry3?.removedBoundaryEdges).toBe(0);
      expect(entry3?.touchedNodeIds.length).toBeGreaterThan(0);

      expect(entry2?.commitSha).toBe(commit2Sha);
      expect(entry2?.parentSha).toBe(commit1Sha);
      expect(entry2?.tier).toBe('outside_path');
      expect(entry2?.isMergeCommit).toBe(false);
      expect(entry2?.touchedFiles).toEqual(['README.md']);
      expect(entry2?.touchedNodeIds).toEqual([]);

      expect(entry1?.commitSha).toBe(commit1Sha);
      expect(entry1?.parentSha).toBeNull();
      expect(entry1?.tier).toBe('changed_path');
      expect(entry1?.isMergeCommit).toBe(false);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('tolerates line shifts above an entry point without false changed_path or edited_logic', async () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-line-shift-'),
    );

    try {
      runGit(tmpRepo, ['init', '-b', 'main']);
      runGit(tmpRepo, ['config', 'user.email', 'test@rewind.local']);
      runGit(tmpRepo, ['config', 'user.name', 'Rewind Test']);

      writeRepoFile(
        tmpRepo,
        'src/routes.ts',
        [
          'declare const app: { get(path: string, fn: () => string): void };',
          "app.get('/healthz', () => {",
          '  return "ok";',
          '});',
          '',
        ].join('\n'),
      );
      runGit(tmpRepo, ['add', '.']);
      runGit(tmpRepo, ['commit', '-m', 'feat: initial health route']);
      const beforeSha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

      writeRepoFile(
        tmpRepo,
        'src/routes.ts',
        [
          'declare const app: { get(path: string, fn: () => string): void };',
          '',
          '// Header comment added above route',
          '',
          "app.get('/healthz', () => {",
          '  return "ok";',
          '});',
          '',
        ].join('\n'),
      );
      runGit(tmpRepo, ['add', '.']);
      runGit(tmpRepo, ['commit', '-m', 'chore: add comment above route']);
      const afterSha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

      const adapter = createTypeScriptAdapter();
      const beforeBuilt = await buildCodeMap({
        repoPath: tmpRepo,
        ref: beforeSha,
        appId: 'shift-app',
        adapters: [adapter],
      });
      const afterBuilt = await buildCodeMap({
        repoPath: tmpRepo,
        ref: afterSha,
        appId: 'shift-app',
        adapters: [adapter],
      });

      const afterEp = afterBuilt.map.entryPoints[0] as EntryPoint;
      const beforeEp = beforeBuilt.map.entryPoints[0] as EntryPoint;
      expect(afterEp.id).not.toBe(beforeEp.id);
      expect(afterEp.line).toBeGreaterThan(beforeEp.line);

      const diff = classifyEntryPointDiff({
        beforeMap: beforeBuilt.map as CodeMap,
        afterMap: afterBuilt.map as CodeMap,
        entryPointId: afterEp.id,
        touchedFiles: ['src/routes.ts'],
      });

      expect(diff.tier).toBe('outside_path');
      expect(diff.addedBranches).toBe(0);
      expect(diff.removedBranches).toBe(0);
      expect(diff.addedBoundaryEdges).toBe(0);
      expect(diff.removedBoundaryEdges).toBe(0);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('builds valid HistoryLedger on better-eng @ effb09f (merge history)', async () => {
    if (!fs.existsSync(BETTER_ENG_PATH)) {
      return;
    }

    const adapter = createTypeScriptAdapter();
    const headBuilt = await buildCodeMap({
      repoPath: BETTER_ENG_PATH,
      ref: BETTER_ENG_REF,
      appId: 'better-eng',
      adapters: [adapter],
    });

    const routeEntry = headBuilt.map.entryPoints.find(
      (ep) => ep.kind === 'http_route' && ep.label === 'GET /api/jobs',
    );
    expect(routeEntry).toBeDefined();

    const ledger = await buildHistoryLedger({
      repoPath: BETTER_ENG_PATH,
      ref: BETTER_ENG_REF,
      appId: 'better-eng',
      entryPointId: routeEntry!.id,
      adapters: [adapter],
      maxCommits: 6,
    });

    expect(validateHistoryLedger(ledger).ok).toBe(true);
    expect(ledger.entries).toHaveLength(6);
    expect(ledger.entries.some((entry) => entry.isMergeCommit)).toBe(true);
    expect(
      ledger.tierCounts.changedPath +
        ledger.tierCounts.editedLogic +
        ledger.tierCounts.outsidePath,
    ).toBe(ledger.entries.length);
  }, 60_000);

  it('builds valid HistoryLedger on portfolio @ 03954ff (linear history)', async () => {
    if (!fs.existsSync(PORTFOLIO_PATH)) {
      return;
    }

    const adapter = createTypeScriptAdapter();
    const ledger = await buildHistoryLedger({
      repoPath: PORTFOLIO_PATH,
      ref: PORTFOLIO_REF,
      appId: 'portfolio',
      entryPointId: 'sendMessage',
      adapters: [adapter],
      maxCommits: 6,
    });

    expect(validateHistoryLedger(ledger).ok).toBe(true);
    expect(ledger.entries).toHaveLength(6);
    expect(ledger.entries.every((entry) => !entry.isMergeCommit)).toBe(true);
    expect(
      ledger.tierCounts.changedPath +
        ledger.tierCounts.editedLogic +
        ledger.tierCounts.outsidePath,
    ).toBe(ledger.entries.length);
  }, 60_000);

  it('rejects option-like or unsafe git refs in readFirstParentHistory', () => {
    const rogueOutput = path.join(os.tmpdir(), 'rewind-git-option-inj.txt');
    try {
      expect(() =>
        readFirstParentHistory(process.cwd(), `--output=${rogueOutput}`, 5),
      ).toThrow(/unsafe git ref/i);
      expect(() =>
        readFirstParentHistory(process.cwd(), '-n1', 5),
      ).toThrow(/unsafe git ref/i);
      expect(() =>
        readFirstParentHistory(process.cwd(), 'main;rm -rf /', 5),
      ).toThrow(/unsafe git ref/i);
      expect(fs.existsSync(rogueOutput)) .toBe(false);
    } finally {
      if (fs.existsSync(rogueOutput)) {
        fs.unlinkSync(rogueOutput);
      }
    }
  });

  it('classifies a deleted sibling route as changed_path instead of rebinding to another route in the same file', () => {
    const sharedManifest = {
      schemaVersion: '1.0.0' as const,
      appId: 'sibling-routes',
      commitSha: 'aaaa',
      compilerVersion: 'typescript:5.9.3',
      contentHash: 'sha256:aaa',
      languages: ['typescript'],
      sourceFileCount: 1,
    };

    const epA: EntryPoint = {
      id: 'ep:http_route:src/routes.ts:5:aaaa111111',
      kind: 'http_route',
      symbol: 'GET /a',
      label: 'GET /a',
      file: 'src/routes.ts',
      line: 5,
      commitSha: 'aaaa',
      astHash: 'ast-a',
      language: 'typescript',
    };
    const epB: EntryPoint = {
      id: 'ep:http_route:src/routes.ts:10:bbbb222222',
      kind: 'http_route',
      symbol: 'GET /b',
      label: 'GET /b',
      file: 'src/routes.ts',
      line: 10,
      commitSha: 'aaaa',
      astHash: 'ast-b',
      language: 'typescript',
    };

    const beforeMap: CodeMap = {
      manifest: sharedManifest,
      entryPoints: [epA, epB],
      nodes: [
        {
          id: `${epA.id}#n0`,
          kind: 'entry',
          symbol: 'GET /a',
          location: { file: 'src/routes.ts', line: 5 },
          astHash: 'ast-a',
          parentId: null,
          childrenIds: [],
          resolved: true,
        },
        {
          id: `${epB.id}#n0`,
          kind: 'entry',
          symbol: 'GET /b',
          location: { file: 'src/routes.ts', line: 10 },
          astHash: 'ast-b',
          parentId: null,
          childrenIds: [],
          resolved: true,
        },
      ],
      boundaryEdges: [],
    };

    const afterMap: CodeMap = {
      manifest: { ...sharedManifest, commitSha: 'bbbb', contentHash: 'sha256:bbb' },
      entryPoints: [epB],
      nodes: [beforeMap.nodes[1]!],
      boundaryEdges: [],
    };

    const diff = classifyEntryPointDiff({
      beforeMap,
      afterMap,
      entryPointId: epA.id,
      touchedFiles: ['src/routes.ts'],
    });

    expect(diff.tier).toBe('changed_path');
    expect(diff.touchedNodeIds).toEqual([`${epA.id}#n0`]);
  });

  it('invalidates fast-path when a linked .rs file is edited', async () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-ipc-fastpath-'),
    );

    try {
      runGit(tmpRepo, ['init', '-b', 'main']);
      runGit(tmpRepo, ['config', 'user.email', 'test@rewind.local']);
      runGit(tmpRepo, ['config', 'user.name', 'Rewind Test']);

      writeRepoFile(
        tmpRepo,
        'src/ui/App.tsx',
        `declare function invoke(cmd: string): Promise<void>;
export function App() {
  return invoke('save_note');
}
`,
      );
      writeRepoFile(
        tmpRepo,
        'src-tauri/src/commands.rs',
        `pub fn save_note() -> bool {
  true
}
`,
      );
      runGit(tmpRepo, ['add', '.']);
      runGit(tmpRepo, ['commit', '-m', 'feat: initial TS + Rust IPC']);

      // Commit 2 edits ONLY the Rust file (not src/ui/App.tsx)
      writeRepoFile(
        tmpRepo,
        'src-tauri/src/commands.rs',
        `pub fn save_note() -> bool {
  // changed Rust implementation without touching TS file
  false
}
`,
      );
      runGit(tmpRepo, ['add', 'src-tauri/src/commands.rs']);
      runGit(tmpRepo, ['commit', '-m', 'fix(rust): change save_note return']);

      let rustExtractCalls = 0;
      const rustAdapter: LanguageAdapter = {
        language: 'rust',
        extract(ctx) {
          rustExtractCalls += 1;
          const rsSource = ctx.readFile('src-tauri/src/commands.rs');
          const hasFalse = rsSource.includes('false');
          const epId = 'ep:ipc_command:src-tauri/src/commands.rs:save_note:1';
          return {
            language: 'rust',
            compilerVersion: '1.80.0',
            sourceFileCount: 1,
            entryPoints: [
              {
                id: epId,
                kind: 'ipc_command',
                symbol: 'save_note',
                label: 'save_note',
                file: 'src-tauri/src/commands.rs',
                line: 1,
                commitSha: ctx.commitSha,
                astHash: hasFalse ? 'sha256:rust-v2' : 'sha256:rust-v1',
                language: 'rust',
              },
            ],
            nodes: [
              {
                id: `${epId}#n0`,
                kind: 'entry',
                symbol: 'save_note',
                location: { file: 'src-tauri/src/commands.rs', line: 1 },
                astHash: hasFalse ? 'sha256:rust-v2' : 'sha256:rust-v1',
                parentId: null,
                childrenIds: [],
                resolved: true,
              },
            ],
            boundaryEdges: [],
          };
        },
      };

      const ledger = await buildHistoryLedger({
        repoPath: tmpRepo,
        ref: 'main',
        appId: 'ipc-fastpath-app',
        entryPointId: 'App',
        adapters: [createTypeScriptAdapter(), rustAdapter],
        maxCommits: 1,
      });

      // Fast-path was bypassed so both afterMap and beforeMap were extracted.
      expect(rustExtractCalls).toBe(2);
      expect(validateHistoryLedger(ledger).ok).toBe(true);
      expect(ledger.entries[0]?.touchedFiles).toEqual([
        'src-tauri/src/commands.rs',
      ]);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('invalidates fast-path when a linked .go file is edited', async () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-go-ipc-fastpath-'),
    );

    try {
      runGit(tmpRepo, ['init', '-b', 'main']);
      runGit(tmpRepo, ['config', 'user.email', 'test@rewind.local']);
      runGit(tmpRepo, ['config', 'user.name', 'Rewind Test']);

      writeRepoFile(
        tmpRepo,
        'src/ui/App.tsx',
        `declare function invoke(cmd: string): Promise<void>;
export function App() {
  return invoke('Charge');
}
`,
      );
      writeRepoFile(
        tmpRepo,
        'internal/billing/server.go',
        `package billing
func Charge() bool {
  return true
}
`,
      );
      runGit(tmpRepo, ['add', '.']);
      runGit(tmpRepo, ['commit', '-m', 'feat: initial TS + Go IPC']);

      // Commit 2 edits ONLY the Go file (not src/ui/App.tsx)
      writeRepoFile(
        tmpRepo,
        'internal/billing/server.go',
        `package billing
func Charge() bool {
  // changed Go implementation without touching TS file
  return false
}
`,
      );
      runGit(tmpRepo, ['add', 'internal/billing/server.go']);
      runGit(tmpRepo, ['commit', '-m', 'fix(go): change Charge return']);

      let goExtractCalls = 0;
      const goAdapter: LanguageAdapter = {
        language: 'go',
        extract(ctx) {
          goExtractCalls += 1;
          const goSource = ctx.readFile('internal/billing/server.go');
          const hasFalse = goSource.includes('false');
          const epId = 'ep:ipc_command:internal/billing/server.go:Charge:2';
          return {
            language: 'go',
            compilerVersion: 'go:test',
            sourceFileCount: 1,
            entryPoints: [
              {
                id: epId,
                kind: 'ipc_command',
                symbol: 'Charge',
                label: 'Charge',
                file: 'internal/billing/server.go',
                line: 2,
                commitSha: ctx.commitSha,
                astHash: hasFalse ? 'sha256:go-v2' : 'sha256:go-v1',
                language: 'go',
              },
            ],
            nodes: [
              {
                id: `${epId}#n0`,
                kind: 'entry',
                symbol: 'Charge',
                location: { file: 'internal/billing/server.go', line: 2 },
                astHash: hasFalse ? 'sha256:go-v2' : 'sha256:go-v1',
                parentId: null,
                childrenIds: [],
                resolved: true,
              },
            ],
            boundaryEdges: [],
          };
        },
      };

      const ledger = await buildHistoryLedger({
        repoPath: tmpRepo,
        ref: 'main',
        appId: 'go-ipc-fastpath-app',
        entryPointId: 'App',
        adapters: [createTypeScriptAdapter(), goAdapter],
        maxCommits: 1,
      });

      // Fast-path was bypassed so both afterMap and beforeMap were extracted.
      expect(goExtractCalls).toBe(2);
      expect(validateHistoryLedger(ledger).ok).toBe(true);
      expect(ledger.entries[0]?.touchedFiles).toEqual([
        'internal/billing/server.go',
      ]);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('handles empty commit titles and control-character bodies safely in readFirstParentHistory', () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-gitlog-nul-'),
    );

    try {
      runGit(tmpRepo, ['init', '-b', 'main']);
      runGit(tmpRepo, ['config', 'user.email', 'test@rewind.local']);
      runGit(tmpRepo, ['config', 'user.name', 'Rewind Test']);

      writeRepoFile(tmpRepo, 'a.txt', 'one\n');
      runGit(tmpRepo, ['add', 'a.txt']);
      runGit(tmpRepo, ['commit', '--allow-empty-message', '-m', '']);

      writeRepoFile(tmpRepo, 'a.txt', 'two\n');
      runGit(tmpRepo, ['add', 'a.txt']);
      runGit(tmpRepo, [
        'commit',
        '-m',
        'feat: body with separator bytes',
        '-m',
        'line1 \x1e line2 \x1f end',
      ]);

      const commits = readFirstParentHistory(tmpRepo, 'main', 5);
      expect(commits).toHaveLength(2);
      expect(commits[0]?.title).toBe('feat: body with separator bytes');
      expect(commits[0]?.body).toBe('line1 \x1e line2 \x1f end');
      expect(commits[1]?.title).toBe('(no commit message)');
      expect(commits[1]?.body).toBe('');
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
