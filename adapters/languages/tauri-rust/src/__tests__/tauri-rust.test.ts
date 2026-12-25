import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateCodeMap } from '@rewind/core-model';
import { buildCodeMapFromDirectory } from '@rewind/map-builder';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { createTauriRustAdapter } from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('createTauriRustAdapter', () => {
  it('extracts #[tauri::command] entry points, branches, log macros, panics, and Err returns', async () => {
    const rootDir = makeTempDir('rewind-rust-unit-');
    fs.mkdirSync(path.join(rootDir, 'src-tauri/src'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'src-tauri/target/debug'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(rootDir, 'src-tauri/tests'), { recursive: true });

    fs.writeFileSync(
      path.join(rootDir, 'src-tauri/src/commands.rs'),
      [
        '#[tauri::command]',
        'pub fn sync_command(flag: bool, mode: &str) -> Result<String, String> {',
        '  if flag {',
        '    tracing::info!("flag enabled for {}", mode);',
        '  } else {',
        '    crate::applog!("flag disabled");',
        '    return Err("disabled".into());',
        '  }',
        '  match mode {',
        '    "fast" => tracing::debug!("fast path"),',
        '    _ => panic!("unknown mode: {}", mode),',
        '  }',
        '  Ok("done".into())',
        '}',
        '',
        '#[tauri::command(async)]',
        '/// Doc comment between attribute and async command',
        'pub async fn async_command(id: String) -> Result<(), String> {',
        '  applog!("running async {}", id);',
        '  Ok(())',
        '}',
        '',
        'fn helper_not_a_command() {',
        '  tracing::warn!("should not be emitted");',
        '}',
      ].join('\n'),
      'utf8',
    );

    // Must be ignored by target/ and tests/ directory filters
    fs.writeFileSync(
      path.join(rootDir, 'src-tauri/target/debug/generated.rs'),
      '#[tauri::command]\npub fn ignored_target_cmd() {}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(rootDir, 'src-tauri/tests/integration.rs'),
      '#[tauri::command]\npub fn ignored_test_cmd() {}\n',
      'utf8',
    );

    const result = await buildCodeMapFromDirectory({
      rootDir,
      commitSha: '1111111111111111111111111111111111111111',
      appId: 'synthetic-rust',
      adapters: [createTauriRustAdapter()],
    });

    expect(validateCodeMap(result.map).ok).toBe(true);
    expect(result.map.manifest.sourceFileCount).toBe(1);
    expect(result.map.manifest.languages).toEqual(['rust']);

    const entryIds = result.map.entryPoints.map((ep) => ep.id);
    expect(entryIds).toEqual([
      'ep:ipc_command:src-tauri/src/commands.rs:async_command:18',
      'ep:ipc_command:src-tauri/src/commands.rs:sync_command:2',
    ]);

    for (const ep of result.map.entryPoints) {
      expect(ep.kind).toBe('ipc_command');
      expect(ep.language).toBe('rust');
      expect(ep.astHash.startsWith('sha256:')).toBe(true);
    }

    // Referential integrity: every childrenId and sourceNodeId exists in emitted nodes
    const nodeById = new Map(result.map.nodes.map((node) => [node.id, node]));
    for (const node of result.map.nodes) {
      if (node.parentId !== null) {
        expect(nodeById.has(node.parentId)).toBe(true);
      }
      for (const childId of node.childrenIds) {
        const child = nodeById.get(childId);
        expect(child).toBeDefined();
        expect(child?.parentId).toBe(node.id);
      }
    }
    for (const edge of result.map.boundaryEdges) {
      expect(nodeById.has(edge.sourceNodeId)).toBe(true);
    }

    // Verify expected branches & arms
    const branchNodes = result.map.nodes.filter((n) => n.kind === 'branch');
    expect(branchNodes.map((n) => n.symbol).sort()).toEqual(['if', 'match']);

    const armLabels = result.map.nodes
      .filter((n) => n.kind === 'branch_arm')
      .map((n) => n.armLabel)
      .sort();
    expect(armLabels).toEqual(['case', 'default', 'else', 'then']);

    // Verify expected boundary edges
    const edgesSummary = result.map.boundaryEdges.map((edge) => ({
      kind: edge.kind,
      target: edge.target,
      staticKey: edge.staticKey,
      resolved: edge.resolved,
    }));
    expect(edgesSummary).toContainEqual({
      kind: 'log_call',
      target: 'tracing::info!',
      staticKey: 'flag enabled for {}',
      resolved: true,
    });
    expect(edgesSummary).toContainEqual({
      kind: 'log_call',
      target: 'crate::applog!',
      staticKey: 'flag disabled',
      resolved: true,
    });
    expect(edgesSummary).toContainEqual({
      kind: 'throw',
      target: 'Err',
      staticKey: null,
      resolved: true,
    });
    expect(edgesSummary).toContainEqual({
      kind: 'log_call',
      target: 'tracing::debug!',
      staticKey: 'fast path',
      resolved: true,
    });
    expect(edgesSummary).toContainEqual({
      kind: 'throw',
      target: 'panic!',
      staticKey: 'unknown mode: {}',
      resolved: true,
    });
    expect(edgesSummary).toContainEqual({
      kind: 'log_call',
      target: 'applog!',
      staticKey: 'running async {}',
      resolved: true,
    });
  });

  it('normalizes CRLF line endings identically to LF', async () => {
    const lfDir = makeTempDir('rewind-rust-lf-');
    const crlfDir = makeTempDir('rewind-rust-crlf-');

    const lines = [
      '#[tauri::command]',
      'pub fn ping() {',
      '  tracing::info!("pong");',
      '}',
      '',
    ];

    fs.mkdirSync(path.join(lfDir, 'src-tauri/src'), { recursive: true });
    fs.mkdirSync(path.join(crlfDir, 'src-tauri/src'), { recursive: true });
    fs.writeFileSync(
      path.join(lfDir, 'src-tauri/src/lib.rs'),
      lines.join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(crlfDir, 'src-tauri/src/lib.rs'),
      lines.join('\r\n'),
      'utf8',
    );

    const lfResult = await buildCodeMapFromDirectory({
      rootDir: lfDir,
      commitSha: '2222222222222222222222222222222222222222',
      appId: 'crlf-test',
      adapters: [createTauriRustAdapter()],
    });
    const crlfResult = await buildCodeMapFromDirectory({
      rootDir: crlfDir,
      commitSha: '2222222222222222222222222222222222222222',
      appId: 'crlf-test',
      adapters: [createTauriRustAdapter()],
    });

    expect(crlfResult.canonicalJson).toBe(lfResult.canonicalJson);
  });

  it('links TypeScript ipc_invoke edges to Rust ipc_command entry points', async () => {
    const rootDir = makeTempDir('rewind-ipc-link-');
    fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'src-tauri/src'), { recursive: true });

    fs.writeFileSync(
      path.join(rootDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
        },
        include: ['src/**/*.ts'],
      }),
      'utf8',
    );

    fs.writeFileSync(
      path.join(rootDir, 'src/api.ts'),
      [
        "import { invoke } from '@tauri-apps/api/core';",
        '',
        'export async function onSaveNote(noteId: string): Promise<void> {',
        "  await invoke('save_note', { noteId });",
        '}',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      path.join(rootDir, 'src-tauri/src/notes.rs'),
      [
        '#[tauri::command(async)]',
        'pub async fn save_note(note_id: String) -> Result<(), String> {',
        '  tracing::info!("saving note {}", note_id);',
        '  Ok(())',
        '}',
      ].join('\n'),
      'utf8',
    );

    const result = await buildCodeMapFromDirectory({
      rootDir,
      commitSha: '3333333333333333333333333333333333333333',
      appId: 'ipc-link-test',
      adapters: [createTypeScriptAdapter(), createTauriRustAdapter()],
    });

    expect(validateCodeMap(result.map).ok).toBe(true);

    const rustEntry = result.map.entryPoints.find(
      (ep) => ep.kind === 'ipc_command' && ep.symbol === 'save_note',
    );
    expect(rustEntry).toBeDefined();
    expect(rustEntry?.id).toBe('ep:ipc_command:src-tauri/src/notes.rs:save_note:2');

    const invokeEdge = result.map.boundaryEdges.find(
      (edge) => edge.kind === 'ipc_invoke' && edge.staticKey === 'save_note',
    );
    expect(invokeEdge).toBeDefined();
    expect(invokeEdge?.resolved).toBe(true);
    expect(invokeEdge?.metadata?.['linkedEntryPointId']).toBe(rustEntry?.id);
    expect(invokeEdge?.metadata?.['linkedFile']).toBe(
      'src-tauri/src/notes.rs',
    );
  });

  it('walks if/match conditions, skips uncalled nested fn/closures, and extracts positional tracing message past kv fields', async () => {
    const rootDir = makeTempDir('rewind-rust-medium10-');
    fs.mkdirSync(path.join(rootDir, 'src-tauri/src'), { recursive: true });

    fs.writeFileSync(
      path.join(rootDir, 'src-tauri/src/lib.rs'),
      [
        '#[tauri::command]',
        'pub fn inspect_flow(flag: bool) -> Result<(), String> {',
        '  if { tracing::info!("in if cond"); flag } {',
        '    tracing::info!(user = "alice", field.path = "val", "positional message {}", 1);',
        '  }',
        '  match { tracing::warn!("in match value"); flag } {',
        '    true => {}',
        '    false => {}',
        '  }',
        '  fn unused_nested() {',
        '    tracing::error!("should not appear nested fn");',
        '  }',
        '  let _unused_closure = || {',
        '    tracing::error!("should not appear closure");',
        '  };',
        '  Ok(())',
        '}',
      ].join('\n'),
      'utf8',
    );

    const result = await buildCodeMapFromDirectory({
      rootDir,
      commitSha: '4444444444444444444444444444444444444444',
      appId: 'rust-medium10-test',
      adapters: [createTauriRustAdapter()],
    });

    expect(validateCodeMap(result.map).ok).toBe(true);
    const logKeys = result.map.boundaryEdges
      .filter((e) => e.kind === 'log_call')
      .map((e) => e.staticKey);
    expect(logKeys).toContain('in if cond');
    expect(logKeys).toContain('in match value');
    expect(logKeys).toContain('positional message {}');
    expect(logKeys).not.toContain('alice');
    expect(logKeys).not.toContain('val');
    expect(logKeys).not.toContain('should not appear nested fn');
    expect(logKeys).not.toContain('should not appear closure');
  });
});
