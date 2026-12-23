import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { createTauriRustAdapter } from '@rewind/adapter-tauri-rust';
import { createGoAdapter } from '@rewind/adapter-go';
import type { RuntimeRecording } from '@rewind/core-model';
import { buildCodeMap } from '@rewind/map-builder';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkbenchServer, type WorkbenchServer } from '../index.js';

let dir: string;
let recording: RuntimeRecording;
const servers: WorkbenchServer[] = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-rec-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'app.ts'), "'use server';\nexport async function createOrder() {\n  return 1;\n}\n");
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'app');
  const { map } = await buildCodeMap({
    repoPath: repo,
    ref: 'HEAD',
    appId: 'shop',
    adapters: [createTypeScriptAdapter(), createTauriRustAdapter(), createGoAdapter()],
  });
  recording = {
    format: 'rewind.runtime-recording',
    version: 1,
    source: 'sandbox_mock',
    appId: 'shop',
    commitSha: map.manifest.commitSha,
    mapContentHash: map.manifest.contentHash,
    enteredNodeIds: [map.nodes[0]!.id, 'not-in-the-map'],
    frames: [
      {
        seq: 1,
        file: 'app.ts',
        line: 3,
        column: 3,
        functionName: 'createOrder',
        watches: [
          { path: 'email', status: 'read', type: 'string', sameValueGroup: 1, value: { key: 'runtime.watch.email', state: 'masked', display: '[masked]' } },
        ],
      },
    ],
    warnings: ['mail jane@example.com'],
  };
});
afterAll(async () => {
  await Promise.all(servers.map((s) => s.stop()));
  fs.rmSync(dir, { recursive: true, force: true });
});

async function serve(content: unknown, withRepo = true) {
  const file = path.join(dir, `r${String(servers.length)}.json`);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  const server = createWorkbenchServer({
    port: 0,
    recordingFiles: [file],
    ...(withRepo ? { repoConfigs: [{ repoPath: path.join(dir, 'repo'), appId: 'shop' }] } : {}),
  });
  servers.push(server);
  await server.start();
  return server;
}

const get = async (server: WorkbenchServer, route: string, method = 'GET') => {
  const response = await fetch(new URL(route, server.url()), { method });
  return { status: response.status, text: await response.text() };
};

describe('recordings', () => {
  it('shows entered nodes and masked pauses of the map it was made against', async () => {
    const server = await serve(recording);
    const { status, text } = await get(server, '/api/recordings');
    expect(status).toBe(200);
    expect(text).not.toContain('jane@');
    const [view] = JSON.parse(text).recordings;
    expect(view.entered).toEqual([expect.objectContaining({ file: 'app.ts', certainty: 'Evidenced' })]);
    expect(view.frames[0].watches).toEqual([{ path: 'email', status: 'read', type: 'string', sameValueGroup: 1 }]);
    expect((await get(server, '/runtime.html')).status).toBe(200);
    expect((await get(server, '/runtime.js')).status).toBe(200);
    expect((await get(server, '/api/recordings', 'POST')).status).toBe(405);
  });

  it.each([
    ['removed', () => ({ ...recording, mapContentHash: undefined })],
    ['corrupted', () => ({ ...recording, mapContentHash: `sha256:${'0'.repeat(64)}` })],
    ['from another commit', () => ({ ...recording, commitSha: '0'.repeat(40) })],
  ])('shows nothing once the map reference is %s', async (_name, edit) => {
    const content = edit();
    if (content.mapContentHash === undefined) {
      await expect(serve(content)).rejects.toThrow('not a masked runtime recording');
      return;
    }
    const [view] = JSON.parse((await get(await serve(content), '/api/recordings')).text).recordings;
    expect(view.cantTell).toContain("Can't tell");
    expect(view.entered).toEqual([]);
    expect(view.frames).toEqual([]);
  });

  it('refuses a file that is not a masked recording, without quoting it', async () => {
    await expect(serve('jane@example.com')).rejects.toThrow('not JSON');
    await expect(serve({ ...recording, source: 'live_trace' })).rejects.toThrow('not a masked runtime recording');
  });
});
