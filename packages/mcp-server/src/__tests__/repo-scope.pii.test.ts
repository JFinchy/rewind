import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkbenchServer } from '@rewind/ui-workbench';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { parseCliArgs, repoRootsFor } from '../cli.js';
import { createMcpServer, type McpServer, type McpServerOptions } from '../index.js';

const TOKEN = 'synthetic-mcp-token-0001';
const PLAIN = 'a1'.repeat(16);
/** A trace id in the format of a sensitive identifier. */
const SECRET = 'e'.repeat(32);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-repo-scope-'));
  dirs.push(dir);
  return dir;
};

function shopRepo(): { repo: string; head: string } {
  const repo = tempDir();
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
      .toString()
      .trim();
  git('init', '-q');
  const dir = path.join(repo, 'app', 'api', 'books');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'route.ts'), 'export async function GET() {\n  return Response.json({});\n}\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'shop');
  return { repo, head: git('rev-parse', 'HEAD') };
}

function capture(head: string): string {
  const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const file = path.join(tempDir(), 'capture.json');
  const span = (traceId: string) => ({
    traceId,
    spanId: 'd4'.repeat(8),
    name: 'GET /api/books',
    startTimeUnixNano: '1000',
    endTimeUnixNano: '2000',
    attributes: [attr('http.method', 'GET'), attr('http.route', '/api/books')],
  });
  fs.writeFileSync(
    file,
    JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [attr('commit.sha', head)] },
          scopeSpans: [{ spans: [span(PLAIN), span(SECRET)] }],
        },
      ],
    }),
  );
  return file;
}

async function call(mcp: McpServer, name: string, args: unknown, token = TOKEN) {
  const response = await mcp.handleJsonRpc(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { token },
  );
  const result = response !== null && 'result' in response ? response.result : undefined;
  return {
    text: JSON.stringify(response),
    output: result
      ? JSON.parse((result as { content: { text: string }[] }).content[0]!.text)
      : undefined,
  };
}

const server = (more: Partial<McpServerOptions> = {}) => createMcpServer({ authToken: TOKEN, ...more });

describe('history_digest reads only configured repositories', () => {
  it('refuses a path by default and allows a configured root or the explicit flag', async () => {
    const { repo } = shopRepo();
    for (const mcp of [server(), server({ allowedRepoRoots: [] }), server({ allowedRepoRoots: [tempDir()] })]) {
      const refused = await call(mcp, 'history_digest', { repoPath: repo });
      expect(refused.output).toBeUndefined();
      expect(refused.text).toContain('outside allowedRepoRoots');
    }
    for (const mcp of [server({ allowedRepoRoots: [repo] }), server({ unrestrictedRepoPaths: true })]) {
      expect((await call(mcp, 'history_digest', { repoPath: repo })).output.headCommitSha).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it('does not walk up from an allowed subfolder into a repository that is not allowed', async () => {
    const { repo } = shopRepo();
    const sub = path.join(repo, 'app');
    const mcp = server({ allowedRepoRoots: [sub] });
    const refused = await call(mcp, 'history_digest', { repoPath: sub });
    expect(refused.output).toBeUndefined();
    expect(refused.text).toContain('outside allowedRepoRoots');
    // Allowing the whole repository allows its subfolders.
    const whole = server({ allowedRepoRoots: [repo] });
    expect((await call(whole, 'history_digest', { repoPath: sub })).text).not.toContain('allowedRepoRoots');
  });

  it('takes roots from flags, the environment and --repo, and no others', () => {
    const env = { REWIND_MCP_ALLOWED_REPO_ROOTS: ['/srv/a', '/srv/b'].join(path.delimiter) };
    expect(repoRootsFor(parseCliArgs([]), {})).toEqual([]);
    expect(repoRootsFor(parseCliArgs([]), env)).toEqual(['/srv/a', '/srv/b']);
    expect(repoRootsFor(parseCliArgs(['--allowed-repo-root', '/srv/c', '--repo', '/srv/d']), env)).toEqual(['/srv/c', '/srv/d']);
    expect(parseCliArgs([]).unrestrictedRepoPaths).toBeUndefined();
    expect(parseCliArgs(['--unrestricted-repo-paths']).unrestrictedRepoPaths).toBe(true);
    expect(() => parseCliArgs(['--unrestricted-repo-paths', '--allowed-repo-root', '/srv/c'])).toThrow(/contradict/);
  });
});

describe('lookup and step_through see the cases verdict can', () => {
  async function boot() {
    const { repo, head } = shopRepo();
    const pack = {
      ...domainPack,
      manifest: {
        ...domainPack.manifest,
        identifierKinds: [
          ...domainPack.manifest.identifierKinds,
          { kind: 'account_key', label: 'Account key', sensitive: true, exactPattern: '^e{32}$' },
        ],
      },
    };
    const workbench = createWorkbenchServer({
      domainPack: pack,
      repoConfigs: [{ repoPath: repo, appId: 'bookshop' }],
      otlpFiles: [capture(head)],
    });
    await workbench.investigator.load();
    return server({ investigator: workbench.investigator });
  }

  it('lists the --repo and imported cases and steps through them', async () => {
    const mcp = await boot();
    const { output } = await call(mcp, 'lookup', {});
    const ids = output.matches.map((m: { caseId: string }) => m.caseId);
    expect(ids).toHaveLength(2);
    const imported = `imported-${PLAIN.slice(0, 12)}`;
    expect(ids).toContain(imported);
    expect((await call(mcp, 'step_through', { caseId: imported })).output.caseId).toBe(imported);
    expect((await call(mcp, 'verdict', { caseId: imported })).output.status).toBe('ok');
  });

  it('leaves out a case whose trace id has a sensitive format, and keeps the token gate', async () => {
    const mcp = await boot();
    const listed = await call(mcp, 'lookup', {});
    expect(listed.text).not.toContain(SECRET.slice(0, 12));
    const hidden = `imported-${SECRET.slice(0, 12)}`;
    expect((await call(mcp, 'step_through', { caseId: hidden })).text).toContain('Case not found');
    expect((await call(mcp, 'verdict', { caseId: hidden })).output.status).toBe('not_found');
    expect((await call(mcp, 'lookup', {}, 'wrong-token-000000000')).text).toContain('Unauthorized');
    expect(JSON.stringify(mcp.getAuditRecords())).not.toContain(SECRET);
  });
});
