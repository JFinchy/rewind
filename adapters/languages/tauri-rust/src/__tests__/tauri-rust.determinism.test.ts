import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateCodeMap } from '@rewind/core-model';
import { buildCodeMap } from '@rewind/map-builder';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { createTauriRustAdapter } from '../index.js';

const MOUTHPIECE_REPO = '/Users/jacobfinch/orca/projects/dev-whisper';
const MOUTHPIECE_REF = 'origin/main';
const hasMouthpieceRepo = fs.existsSync(MOUTHPIECE_REPO);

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
