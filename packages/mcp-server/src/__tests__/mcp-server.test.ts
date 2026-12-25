import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { stepThrough } from '@rewind/evidence-engine';
import { buildCodeMapFromDirectory } from '@rewind/map-builder';
import { createSessionMasker } from '@rewind/masker';
import { createBuiltinCases } from '@rewind/ui-workbench';
import { resolveCliAllowedRepoRoots } from '../cli.js';
import {
  createMcpServer,
  parseCliArgs,
  runMcpCli,
  type HistoryDigestResult,
  type JsonRpcResponse,
  type LookupResult,
  type McpServer,
  type StepThroughResult,
} from '../index.js';

const VALID_TOKEN = 'rewind-mcp-test-token-123456';
const WRONG_TOKEN = 'wrong-mcp-test-token-999999';
const REPO_A = process.env['REWIND_REPO_A'] ?? '';
const REPO_A_REF = '03954ff';

function parseToolText<T>(response: JsonRpcResponse | null): T {
  expect(response).not.toBeNull();
  if (response === null || !('result' in response)) {
    throw new Error(
      `Expected JSON-RPC result, got error: ${JSON.stringify(response)}`,
    );
  }
  const result = response.result as {
    readonly content: readonly { readonly type: string; readonly text: string }[];
  };
  expect(result.content).toHaveLength(1);
  expect(result.content[0]?.type).toBe('text');
  return JSON.parse(result.content[0]!.text) as T;
}

describe('packages/mcp-server', () => {
  const activeServers: McpServer[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv !== undefined) {
        await srv.stop();
      }
    }
  });

  it('rejects empty or weak authToken (< 16 chars after trim) at creation', () => {
    expect(() => createMcpServer({ authToken: '' })).toThrow(/weak or empty/i);
    expect(() => createMcpServer({ authToken: '   short-token   ' })).toThrow(
      /weak or empty/i,
    );
    expect(() => createMcpServer({ authToken: '                ' })).toThrow(
      /weak or empty/i,
    );
    expect(() =>
      createMcpServer({ authToken: '123456789012345' }),
    ).toThrow(/weak or empty/i);
    expect(() =>
      createMcpServer({ authToken: 'a b c d e f g h i j' }),
    ).toThrow(/weak or empty/i);
    expect(() =>
      createMcpServer({ authToken: 'rewind-token-123456\n' }),
    ).toThrow(/whitespace/i);
    expect(() =>
      createMcpServer({ authToken: 'rewind token 1234567890' }),
    ).toThrow(/whitespace/i);
    expect(() =>
      createMcpServer({ authToken: 'aaaaaaaaaaaaaaaa' }),
    ).toThrow(/distinct characters|entropy/i);
    expect(() =>
      createMcpServer({ authToken: 'abababababababab' }),
    ).toThrow(/distinct characters|entropy/i);
    expect(() =>
      createMcpServer({ authToken: 'replace-with-16plus-char-secret' }),
    ).toThrow(/placeholder/i);
    expect(() =>
      createMcpServer({ authToken: 'changeme-changeme' }),
    ).toThrow(/placeholder/i);
    expect(() =>
      createMcpServer({ authToken: 'your-secret-token-here' }),
    ).toThrow(/placeholder/i);
    expect(() =>
      createMcpServer({ authToken: '0123456789abcdef' }),
    ).toThrow(/placeholder/i);
  });

  it('rejects non-loopback HTTP host bindings such as 0.0.0.0', async () => {
    const srv = createMcpServer({ authToken: VALID_TOKEN });
    activeServers.push(srv);

    await expect(
      srv.startHttpServer({ host: '0.0.0.0', port: 0 }),
    ).rejects.toThrow(/non-loopback/i);
  });

  it('rejects missing or wrong Bearer token on HTTP POST /mcp (401) and JSON-RPC tools/call (-32001) with denied_auth audit records', async () => {
    const srv = createMcpServer({ authToken: VALID_TOKEN });
    activeServers.push(srv);
    const httpInfo = await srv.startHttpServer({ host: '127.0.0.1', port: 0 });

    const healthRes = await fetch(`${httpInfo.url}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      tools: string[];
    };
    expect(healthJson).toEqual({
      ok: true,
      tools: ['lookup', 'step_through', 'history_digest'],
    });

    // Missing Authorization header over HTTP
    const missingAuthRes = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'lookup', arguments: { query: 'repo-a' } },
      }),
    });
    expect(missingAuthRes.status).toBe(401);

    // Wrong Bearer token over HTTP
    const wrongAuthRes = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${WRONG_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'lookup', arguments: { query: 'repo-a' } },
      }),
    });
    expect(wrongAuthRes.status).toBe(401);

    // Direct JSON-RPC tools/call without valid token
    const rpcMissing = await srv.handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    });
    expect(rpcMissing).not.toBeNull();
    expect('error' in rpcMissing! ? rpcMissing.error.code : 0).toBe(-32001);

    const rpcWrong = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'lookup', arguments: {} },
      },
      { token: WRONG_TOKEN },
    );
    expect(rpcWrong).not.toBeNull();
    expect('error' in rpcWrong! ? rpcWrong.error.code : 0).toBe(-32001);

    const records = srv.getAuditRecords();
    expect(records).toHaveLength(4);
    expect(records.every((r) => r.decision === 'denied_auth')).toBe(true);
    expect(records.every((r) => r.actorId === 'anonymous')).toBe(true);

    const serializedAudit = JSON.stringify(records);
    expect(serializedAudit).not.toContain(VALID_TOKEN);
    expect(serializedAudit).not.toContain(WRONG_TOKEN);
  });

  it('handles initialize, notifications/initialized, and tools/list over JSON-RPC and HTTP', async () => {
    const srv = createMcpServer({ authToken: VALID_TOKEN });
    activeServers.push(srv);
    const httpInfo = await srv.startHttpServer({ host: '127.0.0.1', port: 0 });

    const initRes = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${VALID_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'init-1',
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: { serverInfo: { name: string }; protocolVersion: string };
    };
    expect(initJson.result.serverInfo.name).toBe('rewind-mcp-server');

    const notifyRes = await srv.handleJsonRpc({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notifyRes).toBeNull();

    const listRes = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${VALID_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'list-1',
        method: 'tools/list',
      }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: readonly { name: string }[] };
    };
    expect(listJson.result.tools.map((t) => t.name)).toEqual([
      'lookup',
      'step_through',
      'history_digest',
    ]);
  });

  it('executes lookup, step_through (masked & sandboxFlagOverrides), history_digest, and writes JSONL audit log', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-mcp-audit-'));
    const auditLogPath = path.join(tmpDir, 'audit.jsonl');

    try {
      const srv = createMcpServer({
        authToken: VALID_TOKEN,
        auditLogPath,
      });
      activeServers.push(srv);
      const httpInfo = await srv.startHttpServer({ host: '127.0.0.1', port: 0 });

      const callToolHttp = async (
        id: number,
        name: string,
        args: Record<string, unknown>,
      ): Promise<JsonRpcResponse> => {
        const res = await fetch(`${httpInfo.url}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${VALID_TOKEN}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as JsonRpcResponse;
      };

      // 1. lookup by traceId prefix
      const lookupRpc = await callToolHttp(1, 'lookup', {
        query: '7a1c8e20',
      });
      const lookupResult = parseToolText<LookupResult>(lookupRpc);
      expect(lookupResult.total).toBe(1);
      expect(lookupResult.matches[0]?.caseId).toBe('repo-b-memory-route');
      expect(lookupResult.matches[0]?.entryPoints.length).toBeGreaterThanOrEqual(
        1,
      );

      // 2. normal step_through
      const stepNormalRpc = await callToolHttp(2, 'step_through', {
        caseId: 'repo-b-memory-route',
      });
      const stepNormal = parseToolText<StepThroughResult>(stepNormalRpc);
      expect(stepNormal.mode).toBe('masked_case');
      expect(stepNormal.caseId).toBe('repo-b-memory-route');
      expect(stepNormal.stepModel.steps.length).toBeGreaterThan(0);

      // 3. sandboxFlagOverrides: { localModeOnly: false }
      const stepSandboxRpc = await callToolHttp(3, 'step_through', {
        caseId: 'repo-b-memory-route',
        sandboxFlagOverrides: { localModeOnly: false },
      });
      const stepSandbox = parseToolText<StepThroughResult>(stepSandboxRpc);
      expect(stepSandbox.mode).toBe('sandbox_mock');
      expect(stepSandbox.flagStates).toEqual([
        {
          flagKey: 'localModeOnly',
          value: 'false',
          defaultValue: 'true',
          overridden: true,
        },
      ]);
      const fallbackStep = stepSandbox.stepModel.steps.find(
        (s) =>
          s.certainty === 'Evidenced' &&
          s.evidence.some((e) => e.summary.includes('memory.remote.fallback')),
      );
      expect(fallbackStep).toBeDefined();

      // 4. history_digest from loaded case
      const digestCaseRpc = await callToolHttp(4, 'history_digest', {
        caseId: 'repo-b-memory-route',
      });
      const digestCase = parseToolText<HistoryDigestResult>(digestCaseRpc);
      expect(digestCase.entries).toHaveLength(6);
      expect(
        digestCase.tierCounts.changedPath +
          digestCase.tierCounts.editedLogic +
          digestCase.tierCounts.outsidePath,
      ).toBe(6);
      expect(digestCase.summaryText).toContain('repo-b');

      // 5. Verify in-memory & JSONL audit records
      const records = srv.getAuditRecords();
      expect(records).toHaveLength(4);
      expect(records.every((r) => r.decision === 'allowed')).toBe(true);
      expect(records.every((r) => r.actorId.startsWith('token:'))).toBe(true);

      const jsonlLines = fs
        .readFileSync(auditLogPath, 'utf8')
        .trim()
        .split('\n');
      expect(jsonlLines).toHaveLength(4);
      const parsedFirst = JSON.parse(jsonlLines[0]!) as {
        toolName: string;
        targetIdsOnly: Record<string, string>;
      };
      expect(parsedFirst.toolName).toBe('lookup');
      expect(parsedFirst.targetIdsOnly['queryLength']).toBe('8');
      expect(parsedFirst.targetIdsOnly['query']).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!fs.existsSync(REPO_A))(
    'computes read-only history_digest on repo-a @ 03954ff',
    async () => {
      const srv = createMcpServer({ authToken: VALID_TOKEN });
      activeServers.push(srv);

      const rpcRes = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'history_digest',
            arguments: {
              repoPath: REPO_A,
              ref: REPO_A_REF,
              appId: 'repo-a',
              entryPointId: 'sendMessage',
              maxCommits: 6,
            },
          },
        },
        { token: VALID_TOKEN },
      );

      const digest = parseToolText<HistoryDigestResult>(rpcRes);
      expect(digest.headCommitSha).toMatch(/^03954ff/);
      expect(digest.entries).toHaveLength(6);
      expect(
        digest.tierCounts.changedPath +
          digest.tierCounts.editedLogic +
          digest.tierCounts.outsidePath,
      ).toBe(6);

      const records = srv.getAuditRecords();
      expect(records[0]?.decision).toBe('allowed');
      expect(records[0]?.targetIdsOnly['repoPath']).toBe(path.basename(REPO_A));
    },
    60_000,
  );

  it('supports newline-delimited JSON-RPC over stdio transport', async () => {
    const srv = createMcpServer({ authToken: VALID_TOKEN });
    activeServers.push(srv);

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];

    output.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const part of text.split('\n')) {
        if (part.trim().length > 0) {
          lines.push(part);
        }
      }
    });

    srv.startStdio(input, output, { token: VALID_TOKEN });
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'lookup', arguments: { query: 'sendMessage' } },
      })}\n`,
    );
    input.end();

    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (lines.length >= 2) {
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });

    const first = JSON.parse(lines[0]!) as { result: { tools: unknown[] } };
    expect(first.result.tools).toHaveLength(3);
    const second = parseToolText<LookupResult>(
      JSON.parse(lines[1]!) as JsonRpcResponse,
    );
    expect(second.matches[0]?.caseId).toBe('repo-a-send-message');
  });

  it('rejects -prefixed git refs in history_digest, enforces allowedRepoRoots, bounds limit/maxCommits, returns clean 413, and keeps stdio alive on errors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-mcp-sec-'));
    const pwnOut = path.join(tmpDir, 'git-log-output.txt');

    try {
      const srv = createMcpServer({
        authToken: VALID_TOKEN,
        allowedRepoRoots: [fs.existsSync(REPO_A) ? REPO_A : tmpDir],
      });
      activeServers.push(srv);
      const httpInfo = await srv.startHttpServer({ host: '127.0.0.1', port: 0 });

      // 1. Git option injection attempt in history_digest
      const injRes = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 'git-inj',
          method: 'tools/call',
          params: {
            name: 'history_digest',
            arguments: {
              repoPath: fs.existsSync(REPO_A) ? REPO_A : tmpDir,
              entryPointId: 'sendMessage',
              ref: `--output=${pwnOut}`,
            },
          },
        },
        { token: VALID_TOKEN },
      );
      expect('error' in injRes! ? injRes.error.code : 0).toBe(-32003);
      expect(fs.existsSync(pwnOut)).toBe(false);

      // 2. allowedRepoRoots enforcement
      const outsideRes = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 'outside-repo',
          method: 'tools/call',
          params: {
            name: 'history_digest',
            arguments: {
              repoPath: '/tmp',
              entryPointId: 'sendMessage',
            },
          },
        },
        { token: VALID_TOKEN },
      );
      expect('error' in outsideRes! ? outsideRes.error.code : 0).toBe(-32003);

      // 3. limit > 100 and maxCommits > 200 rejected (-32602), prototype/unknown flag rejected (-32602)
      const bigLimit = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 'lim',
          method: 'tools/call',
          params: { name: 'lookup', arguments: { limit: 101 } },
        },
        { token: VALID_TOKEN },
      );
      expect('error' in bigLimit! ? bigLimit.error.code : 0).toBe(-32602);

      const bigCommits = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 'maxc',
          method: 'tools/call',
          params: {
            name: 'history_digest',
            arguments: {
              repoPath: fs.existsSync(REPO_A) ? REPO_A : tmpDir,
              maxCommits: 201,
            },
          },
        },
        { token: VALID_TOKEN },
      );
      expect('error' in bigCommits! ? bigCommits.error.code : 0).toBe(-32602);

      const unknownFlag = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 'unk-flag',
          method: 'tools/call',
          params: {
            name: 'step_through',
            arguments: {
              caseId: 'repo-b-memory-route',
              sandboxFlagOverrides: { constructor: false },
            },
          },
        },
        { token: VALID_TOKEN },
      );
      expect('error' in unknownFlag! ? unknownFlag.error.code : 0).toBe(-32602);

      // 4. Oversized HTTP POST (> 1 MiB) cleanly returns 413 JSON
      const bigBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'lookup',
          arguments: { query: 'x'.repeat(1_200_000) },
        },
      });
      const bigHttpRes = await fetch(`${httpInfo.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${VALID_TOKEN}`,
        },
        body: bigBody,
      });
      expect(bigHttpRes.status).toBe(413);
      const bigJson = (await bigHttpRes.json()) as { error: string };
      expect(bigJson.error).toMatch(/too large/i);

      // 5. Stdio continues processing after malformed JSON
      const input = new PassThrough();
      const output = new PassThrough();
      const outLines: string[] = [];
      output.on('data', (chunk: Buffer) => {
        for (const part of chunk.toString('utf8').split('\n')) {
          if (part.trim().length > 0) {
            outLines.push(part);
          }
        }
      });
      srv.startStdio(input, output, { token: VALID_TOKEN });
      input.write('{invalid json\n');
      input.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 'recover-1', method: 'tools/list' })}\n`,
      );
      input.end();
      await new Promise<void>((resolve) => {
        const check = (): void => {
          if (outLines.length >= 2) resolve();
          else setTimeout(check, 20);
        };
        check();
      });
      const recovered = JSON.parse(outLines[1]!) as { id: string; result?: unknown };
      expect(recovered.id).toBe('recover-1');
      expect(recovered.result).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses repeatable --allowed-repo-root, refuses --audit-log --http and --port="   "', () => {
    const parsed = parseCliArgs([
      '--http',
      '--port',
      '4174',
      '--allowed-repo-root',
      '/srv/repos/one',
      '--allowed-repo-root=/srv/repos/two',
    ]);
    expect(parsed).toEqual({
      http: true,
      port: 4174,
      allowedRepoRoots: ['/srv/repos/one', '/srv/repos/two'],
      help: false,
    });

    expect(() => parseCliArgs(['--audit-log', '--http'])).toThrow(
      /Missing value/i,
    );
    expect(() => parseCliArgs(['--port=   '])).toThrow(/Invalid --port/i);
    expect(() => parseCliArgs(['--port', '   '])).toThrow(/Invalid --port/i);
    expect(() => parseCliArgs(['--allowed-repo-root', '   '])).toThrow(
      /Missing value/i,
    );
  });

  it('rejects ambiguous caseId+repoPath and invalid maxCommits on caseId in history_digest', async () => {
    const srv = createMcpServer({ authToken: VALID_TOKEN });
    activeServers.push(srv);

    const ambiguousRes = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'ambig-1',
        method: 'tools/call',
        params: {
          name: 'history_digest',
          arguments: {
            caseId: 'repo-b-memory-route',
            repoPath: '/tmp',
          },
        },
      },
      { token: VALID_TOKEN },
    );
    expect('error' in ambiguousRes! ? ambiguousRes.error.code : 0).toBe(-32602);

    const badMaxOnCaseRes = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'bad-max-case',
        method: 'tools/call',
        params: {
          name: 'history_digest',
          arguments: {
            caseId: 'repo-b-memory-route',
            maxCommits: 201,
          },
        },
      },
      { token: VALID_TOKEN },
    );
    expect('error' in badMaxOnCaseRes! ? badMaxOnCaseRes.error.code : 0).toBe(
      -32602,
    );

    const badRefOnCaseRes = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'bad-ref-case',
        method: 'tools/call',
        params: {
          name: 'history_digest',
          arguments: {
            caseId: 'repo-b-memory-route',
            ref: '--output=/tmp/pwn',
          },
        },
      },
      { token: VALID_TOKEN },
    );
    expect('error' in badRefOnCaseRes! ? badRefOnCaseRes.error.code : 0).toBe(
      -32003,
    );
  });

  it('derives negated flag arm telemetry in MCP step_through sandbox_mock mode', async () => {
    const negDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-mcp-neg-'));
    try {
      fs.mkdirSync(path.join(negDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(negDir, 'package.json'),
        JSON.stringify({ name: 'mcp-neg-flag', private: true }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(negDir, 'src', 'index.ts'),
        [
          'declare const app: { get: (p: string, h: () => void) => void };',
          'declare const logger: { info: (m: string) => void };',
          'declare const localModeOnly: boolean;',
          "app.get('/api/neg', () => {",
          '  if (!localModeOnly) {',
          "    logger.info('neg.remote.branch');",
          '  } else {',
          "    logger.info('neg.local.branch');",
          '  }',
          '});',
        ].join('\n'),
        'utf8',
      );

      const commitSha = '1111111122222222333333334444444455555555';
      const built = await buildCodeMapFromDirectory({
        rootDir: negDir,
        commitSha,
        appId: 'mcp-neg-flag',
        adapters: [createTypeScriptAdapter()],
      });
      const ep = built.map.entryPoints[0]!;
      const masker = createSessionMasker();
      const trace = masker.maskTrace({
        traceId: 'mcp-neg-trace-1',
        commitSha,
        payloadMeta: {
          revealed: false,
          readOnly: true,
          source: 'replay_capture',
        },
        spans: [
          {
            spanId: 'span-neg',
            traceId: 'mcp-neg-trace-1',
            name: 'GET /api/neg',
            startTimeUnixNano: '0',
            endTimeUnixNano: '1000',
            statusCode: 'ok',
            attributes: {
              'http.method': 'GET',
              'http.route': '/api/neg',
              'flag.key': 'localModeOnly',
              'flag.value': 'true',
            },
          },
        ],
        logs: [
          {
            logId: 'log-local',
            traceId: 'mcp-neg-trace-1',
            spanId: 'span-neg',
            timestampUnixNano: '500',
            severity: 'info',
            body: 'neg.local.branch',
            attributes: { 'log.prefix': 'neg.local.branch' },
          },
        ],
      });
      const baseStepModel = stepThrough({
        trace,
        logs: trace.logs,
        map: built.map,
        manifest: built.map.manifest,
        entryPointId: ep.id,
      });
      const builtins = await createBuiltinCases();
      const negCase = {
        ...builtins[0]!,
        id: 'mcp-neg-flag-case',
        appId: 'mcp-neg-flag',
        commitSha,
        traceId: 'mcp-neg-trace-1',
        codeMap: built.map,
        stepModel: baseStepModel,
        correlatedLogs: trace.logs,
      };

      const srv = createMcpServer({
        authToken: VALID_TOKEN,
        cases: [negCase],
      });
      activeServers.push(srv);

      const rpcRes = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 'neg-fork-1',
          method: 'tools/call',
          params: {
            name: 'step_through',
            arguments: {
              caseId: 'mcp-neg-flag-case',
              sandboxFlagOverrides: { localModeOnly: false },
            },
          },
        },
        { token: VALID_TOKEN },
      );

      const stepRes = parseToolText<StepThroughResult>(rpcRes);
      expect(stepRes.mode).toBe('sandbox_mock');
      const branchStep = stepRes.stepModel.steps.find(
        (s) => s.kind === 'branch',
      );
      expect(branchStep?.untakenArms[0]?.label).toBe('else');
      const remoteLogStep = stepRes.stepModel.steps.find(
        (s) =>
          s.certainty === 'Evidenced' &&
          s.evidence.some((e) => e.summary.includes('neg.remote.branch')),
      );
      expect(remoteLogStep).toBeDefined();
    } finally {
      fs.rmSync(negDir, { recursive: true, force: true });
    }
  });

  it('returns 400 Bad Request JSON for malformed HTTP request URLs', async () => {
    const srv = createMcpServer({ authToken: VALID_TOKEN });
    activeServers.push(srv);
    const httpInfo = await srv.startHttpServer({ host: '127.0.0.1', port: 0 });

    const rawResponse = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(httpInfo.port, '127.0.0.1', () => {
        socket.write(
          'GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
        );
      });
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
      });
      socket.on('end', () => resolve(buf));
      socket.on('error', reject);
    });

    expect(rawResponse).toContain('HTTP/1.1 400');
    expect(rawResponse).toContain('Invalid request URL');
  });

  it('enforces authentication on initialize and tools/list in handleJsonRpc (-32001) and records denied_auth', async () => {
    const srv = createMcpServer({ authToken: VALID_TOKEN });
    activeServers.push(srv);

    const initMissing = await srv.handleJsonRpc({
      jsonrpc: '2.0',
      id: 'init-no-auth',
      method: 'initialize',
    });
    expect('error' in initMissing! ? initMissing.error.code : 0).toBe(-32001);

    const listWrong = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'list-bad-auth',
        method: 'tools/list',
      },
      { token: WRONG_TOKEN },
    );
    expect('error' in listWrong! ? listWrong.error.code : 0).toBe(-32001);

    const initOk = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'init-ok',
        method: 'initialize',
      },
      { token: VALID_TOKEN },
    );
    expect('result' in initOk!).toBe(true);

    const listOk = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'list-ok',
        method: 'tools/list',
      },
      { token: VALID_TOKEN },
    );
    expect('result' in listOk!).toBe(true);

    const records = srv.getAuditRecords();
    expect(records).toHaveLength(2);
    expect(records.every((r) => r.decision === 'denied_auth')).toBe(true);
    expect(records.every((r) => Object.keys(r.targetIdsOnly).length === 0)).toBe(
      true,
    );
  });

  it('validates Host, Origin, and Content-Type on HTTP routes before auth/audit logging', async () => {
    const srv = createMcpServer({ authToken: VALID_TOKEN });
    activeServers.push(srv);
    const httpInfo = await srv.startHttpServer({ host: '127.0.0.1', port: 0 });

    const sendRawHttp = (rawRequest: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = net.connect(httpInfo.port, '127.0.0.1', () => {
          socket.write(rawRequest);
        });
        let buf = '';
        socket.on('data', (chunk) => {
          buf += chunk.toString('utf8');
        });
        socket.on('end', () => resolve(buf));
        socket.on('error', reject);
      });

    // 1. Non-loopback Host or mismatched port rejected with 403 on /health and /mcp
    const evilHostHealth = await sendRawHttp(
      'GET /health HTTP/1.1\r\nHost: evil.example.com:80\r\nConnection: close\r\n\r\n',
    );
    expect(evilHostHealth).toContain('HTTP/1.1 403');

    const wrongPortMcp = await sendRawHttp(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${String(httpInfo.port + 1)}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
    );
    expect(wrongPortMcp).toContain('HTTP/1.1 403');

    const missingPortHost = await sendRawHttp(
      'GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
    );
    expect(missingPortHost).toContain('HTTP/1.1 403');

    // Valid alternate loopback Host header matches boundPort
    const localhostHealth = await sendRawHttp(
      `GET /health HTTP/1.1\r\nHost: localhost:${String(httpInfo.port)}\r\nConnection: close\r\n\r\n`,
    );
    expect(localhostHealth).toContain('HTTP/1.1 200');

    // 2. Non-loopback or 'null' Origin rejected with 403 BEFORE auth/audit
    const evilOriginHealth = await fetch(`${httpInfo.url}/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(evilOriginHealth.status).toBe(403);

    const nullOriginMcp = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: {
        Origin: 'null',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(nullOriginMcp.status).toBe(403);

    // Loopback Origin is permitted
    const loopbackOriginRes = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:4173',
        'Content-Type': 'APPLICATION/JSON; charset=utf-8',
        Authorization: `Bearer ${VALID_TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(loopbackOriginRes.status).toBe(200);

    // 3. Non-JSON Content-Type on POST /mcp returns 415 BEFORE auth/audit
    const textPlainMcp = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
      },
      body: 'not-json',
    });
    expect(textPlainMcp.status).toBe(415);

    const formMcp = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'a=b',
    });
    expect(formMcp.status).toBe(415);

    // None of the 403/415 rejections flooded audit records
    expect(srv.getAuditRecords()).toHaveLength(0);
  });

  it('rejects parent .git upward traversal outside allowedRepoRoots and enforces fail-closed CLI allowedRepoRoots', async () => {
    const parentGitDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-mcp-parent-git-'),
    );
    try {
      execFileSync('git', ['init'], { cwd: parentGitDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: parentGitDir,
      });
      execFileSync('git', ['config', 'user.name', 'Test User'], {
        cwd: parentGitDir,
      });
      const subDir = path.join(parentGitDir, 'nested', 'pkg');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'index.ts'), 'export const x = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: parentGitDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: parentGitDir });

      // allowedRepoRoots only permits subDir, NOT parentGitDir (whose .git sits above subDir)
      const srv = createMcpServer({
        authToken: VALID_TOKEN,
        allowedRepoRoots: [subDir],
      });
      activeServers.push(srv);

      const traversalRes = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 'git-upward',
          method: 'tools/call',
          params: {
            name: 'history_digest',
            arguments: {
              repoPath: subDir,
              entryPointId: 'x',
            },
          },
        },
        { token: VALID_TOKEN },
      );
      expect('error' in traversalRes! ? traversalRes.error.code : 0).toBe(
        -32003,
      );
      expect(srv.getAuditRecords()[0]?.errorCode).toBe('REPO_PATH_NOT_ALLOWED');
    } finally {
      fs.rmSync(parentGitDir, { recursive: true, force: true });
    }

    // CLI fails closed to [] by default when no flag or env is set
    const defaultArgs = parseCliArgs([]);
    expect(resolveCliAllowedRepoRoots(defaultArgs, {})).toEqual([]);

    // CLI throws explicit startup error when REWIND_MCP_ALLOWED_REPO_ROOTS is set empty
    await expect(
      runMcpCli([], {
        REWIND_MCP_TOKEN: VALID_TOKEN,
        REWIND_MCP_ALLOWED_REPO_ROOTS: '   ',
      }),
    ).rejects.toThrow(/REWIND_MCP_ALLOWED_REPO_ROOTS/i);
  });
});
