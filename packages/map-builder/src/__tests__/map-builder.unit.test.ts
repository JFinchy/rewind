import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoundaryEdge, EntryPoint } from '@rewind/core-model';
import {
  createImportResolver,
  createTypeScriptAdapter,
  hashAstText,
  parseTsConfigJson,
} from '@rewind/adapter-typescript';
import {
  buildCodeMapFromDirectory,
  createSafeFileReader,
} from '../builder.js';
import { linkCrossLanguageIpc } from '../ipc-linker.js';
import type { LanguageAdapter } from '../types.js';

describe('map-builder & typescript adapter units', () => {
  it('links cross-language ipc_invoke edges to ipc_command entry points', () => {
    const entryPoints: EntryPoint[] = [
      {
        id: 'ep:ipc:b',
        kind: 'ipc_command',
        symbol: 'save_note',
        label: 'save_note',
        file: 'src-tauri/src/commands.rs',
        line: 12,
        commitSha: 'abc123',
        astHash: 'sha256:1111',
        language: 'rust',
      },
    ];
    const edges: BoundaryEdge[] = [
      {
        id: 'edge:1',
        kind: 'ipc_invoke',
        sourceNodeId: 'node:1',
        target: 'save_note',
        staticKey: 'save_note',
        resolved: true,
        location: { file: 'src/App.tsx', line: 5 },
        metadata: { zKey: 'z' },
      },
      {
        id: 'edge:2',
        kind: 'ipc_invoke',
        sourceNodeId: 'node:2',
        target: 'unknown_cmd',
        staticKey: 'unknown_cmd',
        resolved: true,
        location: { file: 'src/App.tsx', line: 8 },
      },
      {
        id: 'edge:3',
        kind: 'ipc_invoke',
        sourceNodeId: 'node:3',
        target: 'cmdVar',
        staticKey: null,
        resolved: false,
        unresolvedReason: 'Dynamic IPC command name',
        location: { file: 'src/App.tsx', line: 10 },
      },
    ];

    const linked = linkCrossLanguageIpc(entryPoints, edges);
    expect(linked[0]?.resolved).toBe(true);
    expect(linked[0]?.metadata).toEqual({
      linkedEntryPointId: 'ep:ipc:b',
      linkedFile: 'src-tauri/src/commands.rs',
      zKey: 'z',
    });
    expect(Object.keys(linked[0]?.metadata ?? {})).toEqual([
      'linkedEntryPointId',
      'linkedFile',
      'zKey',
    ]);
    expect(linked[1]?.resolved).toBe(false);
    expect(linked[1]?.unresolvedReason).toBe(
      'No matching ipc_command handler found',
    );
    expect(linked[1]?.metadata).toBeUndefined();
    expect(linked[2]?.resolved).toBe(false);
  });

  it('marks unlinked ipc_invoke edges and their source CodeNodes unresolved even when zero ipc_command entryPoints exist', async () => {
    const edges: BoundaryEdge[] = [
      {
        id: 'edge:orphan-ipc',
        kind: 'ipc_invoke',
        sourceNodeId: 'node:orphan',
        target: 'missing_cmd',
        staticKey: 'missing_cmd',
        resolved: true,
        location: { file: 'src/App.tsx', line: 5 },
      },
    ];
    const linked = linkCrossLanguageIpc([], edges);
    expect(linked[0]?.resolved).toBe(false);
    expect(linked[0]?.unresolvedReason).toBe(
      'No matching ipc_command handler found',
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-unlinked-ipc-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'src/App.tsx'),
        `declare function invoke(cmd: string): Promise<void>;
export function App() {
  return invoke('missing_cmd');
}
`,
        'utf8',
      );
      const res = await buildCodeMapFromDirectory({
        rootDir: tmpDir,
        commitSha: '1234567',
        appId: 'unlinked-ipc-app',
        adapters: [createTypeScriptAdapter()],
      });
      const ipcEdge = res.map.boundaryEdges.find((e) => e.kind === 'ipc_invoke');
      expect(ipcEdge?.resolved).toBe(false);
      expect(ipcEdge?.unresolvedReason).toBe(
        'No matching ipc_command handler found',
      );
      const sourceNode = res.map.nodes.find(
        (n) => n.id === ipcEdge?.sourceNodeId,
      );
      expect(sourceNode?.resolved).toBe(false);
      expect(sourceNode?.unresolvedReason).toBe(
        'No matching ipc_command handler found',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('marks ambiguous ipc_command multi-matches as unresolved without linkedEntryPointId', () => {
    const entryPoints: EntryPoint[] = [
      {
        id: 'ep:ipc:a',
        kind: 'ipc_command',
        symbol: 'save_note',
        label: 'save_note',
        file: 'src-tauri/src/a.rs',
        line: 10,
        commitSha: 'abc123',
        astHash: 'sha256:aaa',
        language: 'rust',
      },
      {
        id: 'ep:ipc:b',
        kind: 'ipc_command',
        symbol: 'save_note',
        label: 'save_note',
        file: 'src-tauri/src/b.rs',
        line: 20,
        commitSha: 'abc123',
        astHash: 'sha256:bbb',
        language: 'rust',
      },
    ];
    const edges: BoundaryEdge[] = [
      {
        id: 'edge:ambig',
        kind: 'ipc_invoke',
        sourceNodeId: 'node:1',
        target: 'save_note',
        staticKey: 'save_note',
        resolved: true,
        location: { file: 'src/App.tsx', line: 5 },
      },
    ];

    const linked = linkCrossLanguageIpc(entryPoints, edges);
    expect(linked[0]?.resolved).toBe(false);
    expect(linked[0]?.unresolvedReason).toBe(
      'Ambiguous ipc_command target (2 matches)',
    );
    expect(linked[0]?.metadata?.['linkedEntryPointId']).toBeUndefined();
  });

  it('refuses reading symlinks pointing outside rootDir in createSafeFileReader', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-safe-root-'));
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-outside-dir-'),
    );
    try {
      const insideFile = path.join(rootDir, 'inside.txt');
      const outsideFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(insideFile, 'ok', 'utf8');
      fs.writeFileSync(outsideFile, 'secret', 'utf8');
      fs.symlinkSync(outsideFile, path.join(rootDir, 'escape-link.txt'));

      const readFile = createSafeFileReader(rootDir);
      expect(readFile('inside.txt')).toBe('ok');
      expect(() => readFile('escape-link.txt')).toThrow(/outside rootDir/i);
      expect(() => readFile('../outside/secret.txt')).toThrow(
        /outside rootDir/i,
      );
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('merges multiple language adapters deterministically regardless of adapter array order', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-multi-lang-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'src/App.tsx'),
        `declare function invoke(cmd: string): Promise<void>;
export function App() {
  return invoke('ping_backend');
}
`,
        'utf8',
      );

      const mockBackendAdapter: LanguageAdapter = {
        language: 'rust',
        extract(ctx) {
          return {
            language: 'rust',
            compilerVersion: '1.80.0',
            sourceFileCount: 1,
            entryPoints: [
              {
                id: 'ep:rust:ping_backend',
                kind: 'ipc_command',
                symbol: 'ping_backend',
                label: 'ping_backend',
                file: 'src-tauri/src/lib.rs',
                line: 4,
                commitSha: ctx.commitSha,
                astHash: 'sha256:rustping',
                language: 'rust',
              },
            ],
            nodes: [
              {
                id: 'ep:rust:ping_backend#n0',
                kind: 'entry',
                symbol: 'ping_backend',
                location: { file: 'src-tauri/src/lib.rs', line: 4 },
                astHash: 'sha256:rustping',
                parentId: null,
                childrenIds: [],
                resolved: true,
              },
            ],
            boundaryEdges: [],
          };
        },
      };

      const tsAdapter = createTypeScriptAdapter();
      const resA = await buildCodeMapFromDirectory({
        rootDir: tmpDir,
        commitSha: 'deadbeef',
        appId: 'desktop-app',
        adapters: [tsAdapter, mockBackendAdapter],
      });
      const resB = await buildCodeMapFromDirectory({
        rootDir: tmpDir,
        commitSha: 'deadbeef',
        appId: 'desktop-app',
        adapters: [mockBackendAdapter, tsAdapter],
      });

      expect(resA.canonicalJson).toBe(resB.canonicalJson);
      expect(resA.map.manifest.languages).toEqual(['rust', 'typescript']);
      const linkedIpc = resA.map.boundaryEdges.find(
        (e) => e.kind === 'ipc_invoke' && e.staticKey === 'ping_backend',
      );
      expect(linkedIpc?.metadata?.['linkedEntryPointId']).toBe(
        'ep:rust:ping_backend',
      );
      expect(linkedIpc?.metadata?.['linkedFile']).toBe('src-tauri/src/lib.rs');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes CRLF -> LF before hashing AST text', () => {
    expect(hashAstText('const a = 1;\r\nconst b = 2;\r\n')).toBe(
      hashAstText('const a = 1;\nconst b = 2;\n'),
    );
  });

  it('parses JSONC tsconfig with comments inside/outside strings and trailing commas', () => {
    const parsed = parseTsConfigJson(`{
  // Line comment
  /* Block comment */
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@/*": ["./src/*"], // inline comment after comma
    },
  },
}
`);
    expect(parsed).not.toBeNull();

    const files = ['tsconfig.json', 'src/lib/math.ts', 'src/app/index.tsx'];
    const resolver = createImportResolver(files, () => `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@/*": ["./src/*"]
    }
  }
}`);
    expect(resolver.resolve('src/app/index.tsx', '@/lib/math')).toBe(
      'src/lib/math.ts',
    );
    expect(resolver.resolve('src/app/index.tsx', '../lib/math.js')).toBe(
      'src/lib/math.ts',
    );
    expect(resolver.resolve('src/app/index.tsx', 'zod')).toBeNull();
    expect(resolver.resolve('src/app/index.tsx', 'node:fs')).toBeNull();
  });

  it('enforces maxHelperDepth = 3 and guards against helper cycles', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-depth-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src/app/actions'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'src/app/actions/run.ts'),
        `'use server';
function d4() { console.log('d4'); }
function d3() { d4(); }
function d2() { d3(); }
function d1() { d2(); }
function cycleA(n: number) { if (n > 0) cycleB(n - 1); }
function cycleB(n: number) { cycleA(n); }
export async function runFlow() {
  d1();
  cycleA(2);
}
`,
        'utf8',
      );

      const res = await buildCodeMapFromDirectory({
        rootDir: tmpDir,
        commitSha: '123456',
        appId: 'depth-test',
        adapters: [createTypeScriptAdapter()],
      });

      const serviceSymbols = res.map.nodes
        .filter((n) => n.kind === 'service')
        .map((n) => n.symbol);
      expect(serviceSymbols).toContain('d1');
      expect(serviceSymbols).toContain('d2');
      expect(serviceSymbols).toContain('d3');
      expect(serviceSymbols).not.toContain('d4');
      expect(serviceSymbols).toContain('cycleA');
      expect(serviceSymbols).toContain('cycleB');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects empty or whitespace repoPath in git-archive helpers', async () => {
    const { extractCommitArchive, resolveCommitSha } = await import(
      '../git-archive.js'
    );
    expect(() => resolveCommitSha('', 'HEAD')).toThrow(/non-empty/i);
    expect(() => resolveCommitSha('   ', 'HEAD')).toThrow(/non-empty/i);
    expect(() => extractCommitArchive('', 'HEAD')).toThrow(/non-empty/i);
    expect(() => extractCommitArchive('   ', 'HEAD')).toThrow(/non-empty/i);
  });
});
