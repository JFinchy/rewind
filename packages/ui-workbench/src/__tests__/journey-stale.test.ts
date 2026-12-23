import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JourneyReport } from '@rewind/core-model';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { createWorkbenchServer, type WorkbenchServer } from '../index.js';

let server: WorkbenchServer | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await server?.stop();
  server = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-journey-'));
  dirs.push(dir);
  return dir;
}

/** A shop whose second commit removes the checkout route. */
function shopRepo(): { repo: string; head: string } {
  const repo = tempDir();
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
      .toString()
      .trim();
  const route = (name: string, method: string) => {
    const dir = path.join(repo, 'app', 'api', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'route.ts'),
      `export async function ${method}() {\n  return Response.json({ ok: true });\n}\n`,
    );
  };
  git('init', '-q');
  route('books', 'GET');
  route('cart', 'POST');
  route('checkout', 'POST');
  git('add', '-A');
  git('commit', '-q', '-m', 'shop');
  fs.rmSync(path.join(repo, 'app', 'api', 'checkout'), { recursive: true });
  git('add', '-A');
  git('commit', '-q', '-m', 'remove checkout');
  return { repo, head: git('rev-parse', 'HEAD') };
}

/** An imported capture of one visit at the head commit. */
function capture(head: string): string {
  const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const file = path.join(tempDir(), 'capture.json');
  const span = {
    traceId: 'a1'.repeat(16),
    spanId: 'd4'.repeat(8),
    name: 'GET /api/books',
    startTimeUnixNano: '1000',
    endTimeUnixNano: '2000',
    attributes: [
      attr('http.method', 'GET'),
      attr('http.route', '/api/books'),
      attr('bookshop.customer_id', 'CUS-0001'),
    ],
  };
  fs.writeFileSync(
    file,
    JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [attr('commit.sha', head)] },
          scopeSpans: [{ spans: [span] }],
        },
      ],
    }),
  );
  return file;
}

describe('journeys over a real repository', () => {
  it('reports a removed checkout route and observes a visit', async () => {
    const { repo, head } = shopRepo();
    server = createWorkbenchServer({
      host: '127.0.0.1',
      port: 0,
      domainPack,
      repoConfigs: [{ repoPath: repo, appId: 'bookshop' }],
      otlpFiles: [capture(head)],
    });
    await server.start();
    const get = async (route: string, headers: Record<string, string> = {}) =>
      (await fetch(`${server!.url()}${route}`, { headers })).json();
    const lookup = (await get('/api/lookup', { 'x-rewind-identifier': 'CUS-0001' })) as {
      resolution: { subjects: { ref: string }[] };
    };
    const hex = lookup.resolution.subjects[0]!.ref.split(':')[1]!;
    const report = ((await get(`/api/subjects/${hex}/journeys`)) as { journeys: JourneyReport })
      .journeys;
    const [journey] = report.journeys;
    expect(journey!.stale.map((s) => s.status)).toEqual(['current', 'current', 'removed']);
    // A capture is never the whole history, so a time-gap run is only inferred.
    expect(journey!.runs[0]!.steps.map((s) => [s.state, s.certainty])).toEqual([
      ['reached', 'Inferred'],
      ['not_observed', "Can't tell"],
      ['not_observed', "Can't tell"],
    ]);
  });
});
