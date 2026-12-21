import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateCodeMap } from '@rewind/core-model';
import { buildCodeMap } from '@rewind/map-builder';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { createTauriRustAdapter } from '../index.js';

const MOUTHPIECE_REPO = process.env['REWIND_MOUTHPIECE_REPO'] ?? '';
const MOUTHPIECE_REF = 'origin/main';
const hasMouthpieceRepo =
  MOUTHPIECE_REPO.length > 0 && fs.existsSync(MOUTHPIECE_REPO);

function runGit(repoPath: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
  }).trim();
}

describe('tauri-rust synthetic IPC determinism', () => {
  it('produces byte-identical CodeMaps linking TS invoke() to Rust #[tauri::command]', async () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-tauri-rust-det-'),
    );
    try {
      runGit(tmpRepo, ['init', '-b', 'main']);
      runGit(tmpRepo, ['config', 'user.email', 'test@rewind.local']);
      runGit(tmpRepo, ['config', 'user.name', 'Rewind Test']);

      fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmpRepo, 'src-tauri', 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRepo, 'package.json'),
        JSON.stringify({ name: 'tauri-synth', private: true }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRepo, 'src', 'App.tsx'),
        [
          "import { invoke } from '@tauri-apps/api/core';",
          'export async function triggerPing(): Promise<string> {',
          "  return invoke<string>('ping_backend', { ok: true });",
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRepo, 'src-tauri', 'src', 'lib.rs'),
        [
          '#[tauri::command]',
          'pub fn ping_backend(ok: bool) -> String {',
          '    if ok { "pong".to_string() } else { "noop".to_string() }',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      runGit(tmpRepo, ['add', '.']);
      runGit(tmpRepo, ['commit', '-m', 'feat: synthetic tauri ipc']);

      const adapters = [createTypeScriptAdapter(), createTauriRustAdapter()];
      const first = await buildCodeMap({
        repoPath: tmpRepo,
        ref: 'HEAD',
        appId: 'tauri-synth',
        adapters,
      });
      const second = await buildCodeMap({
        repoPath: tmpRepo,
        ref: 'HEAD',
        appId: 'tauri-synth',
        adapters,
      });

      expect(first.canonicalJson).toBe(second.canonicalJson);
      expect(first.map.manifest.contentHash).toBe(
        second.map.manifest.contentHash,
      );
      expect(validateCodeMap(first.map).ok).toBe(true);

      const rustEp = first.map.entryPoints.find(
        (ep) => ep.kind === 'ipc_command' && ep.symbol === 'ping_backend',
      );
      expect(rustEp).toBeDefined();

      const linkedEdge = first.map.boundaryEdges.find(
        (edge) =>
          edge.kind === 'ipc_invoke' &&
          edge.staticKey === 'ping_backend' &&
          edge.metadata?.['linkedEntryPointId'] === rustEp?.id,
      );
      expect(linkedEdge).toBeDefined();
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasMouthpieceRepo)(
  'tauri-rust real-repo determinism (mouthpiece)',
  () => {
    it('produces byte-identical CodeMaps and links TS invoke() edges to Rust ipc_commands', async () => {
      const adapters = [createTypeScriptAdapter(), createTauriRustAdapter()];

      const first = await buildCodeMap({
        repoPath: MOUTHPIECE_REPO,
        ref: MOUTHPIECE_REF,
        appId: 'mouthpiece',
        adapters,
      });

      const second = await buildCodeMap({
        repoPath: MOUTHPIECE_REPO,
        ref: MOUTHPIECE_REF,
        appId: 'mouthpiece',
        adapters,
      });

      expect(first.canonicalJson).toBe(second.canonicalJson);
      expect(first.map.manifest.contentHash).toBe(
        second.map.manifest.contentHash,
      );
      expect(validateCodeMap(first.map).ok).toBe(true);

      // Ensure zero temporary directory paths leak into the serialized CodeMap
      expect(first.canonicalJson).not.toContain('/var/folders/');
      expect(first.canonicalJson).not.toContain('/tmp/');

      const rustCommands = first.map.entryPoints.filter(
        (ep) => ep.language === 'rust' && ep.kind === 'ipc_command',
      );
      expect(rustCommands.length).toBeGreaterThanOrEqual(100);

      // Verify cross-language IPC linking for known mouthpiece commands
      const linkedIpcEdges = first.map.boundaryEdges.filter(
        (edge) =>
          edge.kind === 'ipc_invoke' &&
          edge.metadata?.['linkedEntryPointId']?.startsWith('ep:ipc_command:') ===
            true,
      );
      expect(linkedIpcEdges.length).toBeGreaterThan(0);

      const linkedCommandNames = new Set(
        linkedIpcEdges
          .map((edge) => edge.staticKey)
          .filter((key): key is string => key !== null),
      );
      const expectedKnown = ['ui_ready', 'get_theme', 'toggle_recording_command'];
      const matchedKnown = expectedKnown.filter((name) =>
        linkedCommandNames.has(name),
      );
      expect(matchedKnown.length).toBeGreaterThan(0);
    }, 60_000);
  },
);
