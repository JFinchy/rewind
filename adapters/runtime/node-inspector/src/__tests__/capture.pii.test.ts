import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateRuntimeRecording, type CodeNode, type RuntimeRecording } from '@rewind/core-model';
import { captureRun, connectInspector, discoverInspector, outputPath } from '../index.js';
import { makeRepo, startSandbox, type Repo, type Sandbox } from './fixture.js';

let repo: Repo;
const sandboxes: Sandbox[] = [];
const start = async (env: Record<string, string> = { REWIND_SANDBOX: 'sandbox_mock' }) => {
  const sandbox = await startSandbox(repo.dir, env);
  sandboxes.push(sandbox);
  return sandbox;
};

beforeAll(async () => {
  repo = await makeRepo();
});
afterAll(() => {
  sandboxes.forEach((s) => s.kill());
  fs.rmSync(repo.dir, { recursive: true, force: true });
});

const capture = (sandbox: Sandbox, more: Partial<Parameters<typeof captureRun>[0]> = {}) =>
  captureRun({
    inspector: sandbox.inspector,
    map: repo.map,
    commitDir: repo.dir,
    appRoot: repo.dir,
    window: async () => void (await sandbox.ask('go', 'done')),
    ...more,
  });

/** Entered nodes as `symbol@line` of app.ts. */
function entered(recording: RuntimeRecording): string[] {
  const byId = new Map<string, CodeNode>(repo.map.nodes.map((n) => [n.id, n]));
  return recording.enteredNodeIds
    .map((id) => byId.get(id)!)
    .filter((n) => n.location.file === 'app.ts')
    .map((n) => `${n.symbol}@${String(n.location.line)}`);
}

describe('exact runs', () => {
  it('claims the functions and arms the window entered, and nothing else', async () => {
    const got = entered(await capture(await start()));
    const has = (symbol: string, text: string) => got.includes(`${symbol}@${String(repo.line(text))}`);
    const arms = got.filter((g) => /^(then|else|case|default|catch|finally)@/.test(g));

    // if/else, switch, ternary and catch: only the arm that ran.
    // `boom` is in the map twice. The arm after the call that threw is not claimed.
    expect([...new Set(arms)].sort()).toEqual(
      [
        `then@${String(repo.line("if (order.total > 10)"))}`,
        `case@${String(repo.line("case 'b'"))}`,
        `then@${String(repo.line("export function boom") + 1)}`,
        `catch@${String(repo.line('} catch {'))}`,
        `then@${String(repo.line('export const short'))}`,
      ].sort(),
    );
    expect(has('pick', 'export function pick')).toBe(true);
    expect(has('boom', 'export function boom')).toBe(true);
    // Never called, called only before the window, and a generator never started.
    expect(has('unused', 'export function unused')).toBe(false);
    expect(has('early', 'export function early')).toBe(false);
    expect(has('gen', 'export function* gen')).toBe(false);
  });

  it('finds the sources under an app root spelled in another case', async () => {
    const cased = path.join(path.dirname(repo.dir), path.basename(repo.dir).toUpperCase());
    if (!fs.existsSync(cased)) return;
    expect(entered(await capture(await start(), { appRoot: cased }))).not.toEqual([]);
  });

  it('claims no arm of a function that had already run', async () => {
    const sandbox = await start();
    await sandbox.ask('go', 'done');
    const recording = await capture(sandbox);
    const got = entered(recording);
    expect(got).toContain(`pick@${String(repo.line('export function pick'))}`);
    expect(got.filter((g) => /^(then|else|case|default|catch)@/.test(g))).toEqual([]);
    expect(recording.warnings.join(' ')).toContain('ran before the capture');
  });

  it('claims nothing about a file that differs from the commit', async () => {
    const file = path.join(repo.dir, 'app.ts');
    const committed = fs.readFileSync(file, 'utf8');
    const copy = fs.mkdtempSync(path.join(repo.dir, '..', 'rewind-commit-'));
    fs.writeFileSync(path.join(copy, 'app.ts'), committed);
    fs.writeFileSync(path.join(copy, 'main.ts'), fs.readFileSync(path.join(repo.dir, 'main.ts')));
    fs.writeFileSync(file, committed.replace("return 'big'", "return 'BIG'"));
    try {
      const sandbox = await start();
      const recording = await capture(sandbox, { commitDir: copy });
      expect(entered(recording)).toEqual([]);
      expect(recording.warnings.join(' ')).toContain('app.ts: the running source differs');
      await expect(
        capture(sandbox, { commitDir: copy, breakpoints: [{ file: 'app.ts', line: 2 }] }),
      ).rejects.toThrow('app.ts differs from the commit');
    } finally {
      fs.writeFileSync(file, committed);
      fs.rmSync(copy, { recursive: true, force: true });
    }
  });
});

describe('breakpoints and watches', () => {
  it('records masked values, without running accessors or proxies', async () => {
    const sandbox = await start();
    const recording = await capture(sandbox, {
      breakpoints: [{ file: 'app.ts', line: repo.line("console.log('[watched]'") }],
      watches: ['secretEmail', 'box.email', 'box.count', 'box.trap', 'box.proxy.x', 'box.proxy', 'nothing', 'process'],
    });
    expect(recording.frames).toHaveLength(2);
    const [first, second] = recording.frames;
    expect(first!.functionName).toBe('watched');
    expect(first!.watches.map((w) => w.status)).toEqual([
      'read', 'read', 'read', 'refused_accessor', 'refused_proxy', 'refused_proxy', 'unavailable', 'unavailable',
    ]);
    const [email, boxed, count] = first!.watches;
    expect(email!.value).toEqual({ key: 'runtime.watch.secretEmail', state: 'masked', display: '[masked]' });
    expect(count!.value?.display).toBe('[masked]');
    // Equal values share a group, across paths and pauses.
    expect(boxed!.sameValueGroup).toBe(email!.sameValueGroup);
    expect(second!.watches[0]!.sameValueGroup).toBe(email!.sameValueGroup);
    expect(count!.sameValueGroup).not.toBe(email!.sameValueGroup);

    const text = JSON.stringify(recording);
    expect(text).not.toContain('jane');
    expect(text).not.toContain('hmac');
    // Neither the getter nor the proxy trap ran, and the sandbox still answers.
    expect(await sandbox.ask('reads', 'reads=')).toBe('reads=2');
  });

  it('refuses a watch that is not a plain path, before attaching', async () => {
    for (const watch of ['box.trap()', 'reads++', 'a = 1', 'box["email"]']) {
      await expect(
        captureRun({
          inspector: 'http://127.0.0.1:1',
          map: repo.map,
          commitDir: repo.dir,
          appRoot: repo.dir,
          watches: [watch],
          window: async () => undefined,
        }),
      ).rejects.toThrow('expressions are not evaluated');
    }
  });

  it('says why a file takes no breakpoint', async () => {
    const sandbox = await start();
    const at = (file: string) => capture(sandbox, { breakpoints: [{ file, line: 3 }] });
    await expect(at('main.ts')).rejects.toThrow('main.ts is not in the code map');
    await expect(at('other.ts')).rejects.toThrow('other.ts is not loaded by the process');
  });

  it('refuses a line the runtime cannot stop on', async () => {
    await expect(
      capture(await start(), { breakpoints: [{ file: 'app.ts', line: repo.line('default:') + 3 }] }),
    ).rejects.toThrow('cannot stop on');
  });

  it('refuses a recording that was edited to hold a value', async () => {
    const recording = await capture(await start(), {
      breakpoints: [{ file: 'app.ts', line: repo.line("console.log('[watched]'") }],
      watches: ['secretEmail'],
    });
    expect(validateRuntimeRecording(recording).ok).toBe(true);
    const edited = structuredClone(recording) as unknown as {
      frames: { watches: { value: Record<string, string> }[] }[];
    };
    edited.frames[0]!.watches[0]!.value = { key: 'k', state: 'allowed', display: 'jane@example.com' };
    expect(validateRuntimeRecording(edited).ok).toBe(false);
    expect(validateRuntimeRecording({ ...recording, source: 'live_trace' }).ok).toBe(false);
    expect(validateRuntimeRecording({ ...recording, extra: 1 }).ok).toBe(false);
  });

  it('never writes anywhere in the repository a subdirectory belongs to', () => {
    const sub = path.join(repo.dir, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    for (const out of [path.join(repo.dir, 'run.json'), path.join(repo.dir, '.git', 'run.json')]) {
      expect(() => outputPath(out, [sub])).toThrow('read-only');
    }
    fs.rmdirSync(sub);
  });

  it('never writes inside the target repository', () => {
    expect(() => outputPath(path.join(repo.dir, 'run.json'), [repo.dir])).toThrow('read-only');
    expect(outputPath(path.join(repo.dir, '..', 'run.json'), [repo.dir])).toContain('run.json');
    // A name starting with two dots is still inside.
    expect(() => outputPath(path.join(repo.dir, '..rec.json'), [repo.dir])).toThrow('read-only');
    // So is the same directory spelled in another case, where the disk allows it.
    const cased = path.join(path.dirname(repo.dir), path.basename(repo.dir).toUpperCase());
    if (fs.existsSync(cased)) {
      expect(() => outputPath(path.join(cased, 'run.json'), [repo.dir])).toThrow('read-only');
    }
  });
});

describe('a pause the tool did not set', () => {
  it('ends the capture and leaves the sandbox stopped', async () => {
    const sandbox = await start();
    // Stands for the user's own debugger.
    const other = await connectInspector(await discoverInspector(sandbox.inspector));
    const events: string[] = [];
    other.on((method) => events.push(method));
    await other.send('Debugger.enable');
    let answered: Promise<string> | undefined;
    await expect(
      capture(sandbox, {
        window: async () => void (await (answered = sandbox.ask('halt', 'done'))),
      }),
    ).rejects.toThrow(/did not set.*another debugger is attached; otherwise detaching releases it/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events).toContain('Debugger.paused');
    expect(events).not.toContain('Debugger.resumed');
    await other.send('Debugger.resume');
    await expect(answered).resolves.toBe('done');
    other.close();
  });
});

describe('what is refused', () => {
  it.each([
    ['declares nothing', {}],
    ['declares another source', { REWIND_SANDBOX: 'live_trace' }],
    ['says production', { REWIND_SANDBOX: 'sandbox_mock', NODE_ENV: 'production' }],
    ['names another environment', { REWIND_SANDBOX: 'sandbox_mock', APP_ENV: 'eu-west-blue' }],
    ['runs on a cluster', { REWIND_SANDBOX: 'sandbox_mock', KUBERNETES_SERVICE_HOST: '10.0.0.1' }],
    ['has AWS_LAMBDA_FUNCTION_NAME', { REWIND_SANDBOX: 'sandbox_mock', AWS_LAMBDA_FUNCTION_NAME: 'x' }],
    ['has ECS_CONTAINER_METADATA_URI_V4', { REWIND_SANDBOX: 'sandbox_mock', ECS_CONTAINER_METADATA_URI_V4: 'x' }],
    ['has FLY_APP_NAME', { REWIND_SANDBOX: 'sandbox_mock', FLY_APP_NAME: 'x' }],
    ['has VERCEL', { REWIND_SANDBOX: 'sandbox_mock', VERCEL: 'x' }],
    ['has K_REVISION', { REWIND_SANDBOX: 'sandbox_mock', K_REVISION: 'x' }],
    ['has WEBSITE_SITE_NAME', { REWIND_SANDBOX: 'sandbox_mock', WEBSITE_SITE_NAME: 'x' }],
    ['has RENDER_SERVICE_ID', { REWIND_SANDBOX: 'sandbox_mock', RENDER_SERVICE_ID: 'x' }],
    ['has RAILWAY_SERVICE_ID', { REWIND_SANDBOX: 'sandbox_mock', RAILWAY_SERVICE_ID: 'x' }],
  ])('refuses a process that %s', async (_name, env: Record<string, string>) => {
    const sandbox = await start(env);
    let opened = false;
    await expect(
      capture(sandbox, { window: async () => void (opened = true) }),
    ).rejects.toThrow(/sandbox|deployed/);
    expect(opened).toBe(false);
  });
});
