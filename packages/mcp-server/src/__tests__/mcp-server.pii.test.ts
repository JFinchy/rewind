import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBuiltinCases,
  type WorkbenchCase,
} from '@rewind/ui-workbench';
import {
  createMcpServer,
  executeStepThrough,
  sanitizeAuditTargets,
  type McpServer,
} from '../index.js';

const AUTH_TOKEN = 'rewind-secret-mcp-token-abcdef123456';
const WRONG_TOKEN = 'wrong-secret-mcp-token-zzz999';

const FORBIDDEN_PII_AND_TOKEN_MARKERS = [
  'alice@example.com',
  'Alice Example',
  'Contract inquiry regarding Q2 platform rollout',
  'engineer@repo-b.local',
  AUTH_TOKEN,
  WRONG_TOKEN,
  'super-secret-password-value',
  'sk_live_forbidden_key',
];

describe('mcp-server PII refusal, audit sanitization & zero-token guarantees', () => {
  const activeServers: McpServer[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv !== undefined) {
        await srv.stop();
      }
    }
  });

  it('refuses step_through with revealed=true (-32003) and records denied_policy audit', async () => {
    const srv = createMcpServer({ authToken: AUTH_TOKEN });
    activeServers.push(srv);
    const httpInfo = await srv.startHttpServer({ host: '127.0.0.1', port: 0 });

    const rpcResponse = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'rev-1',
        method: 'tools/call',
        params: {
          name: 'step_through',
          arguments: {
            caseId: 'repo-a-send-message',
            revealed: true,
          },
        },
      },
      { token: AUTH_TOKEN },
    );

    expect(rpcResponse).not.toBeNull();
    expect('error' in rpcResponse! ? rpcResponse.error.code : 0).toBe(-32003);

    const httpRes = await fetch(`${httpInfo.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AUTH_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'rev-2',
        method: 'tools/call',
        params: {
          name: 'step_through',
          arguments: {
            caseId: 'repo-b-memory-route',
            revealed: true,
            sandboxFlagOverrides: { localModeOnly: false },
          },
        },
      }),
    });
    expect(httpRes.status).toBe(200);
    const httpJson = (await httpRes.json()) as {
      error?: { code: number; message: string };
    };
    expect(httpJson.error?.code).toBe(-32003);

    const records = srv.getAuditRecords();
    expect(records).toHaveLength(2);
    expect(records.every((r) => r.decision === 'denied_policy')).toBe(true);
    expect(records.every((r) => r.errorCode === 'REVEALED_REPLAY_REFUSED')).toBe(
      true,
    );
  });

  it('refuses non-loopback sandboxUrl in step_through (-32003) with denied_policy audit', async () => {
    const srv = createMcpServer({ authToken: AUTH_TOKEN });
    activeServers.push(srv);

    const rpcResponse = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'sandbox-ssrf-1',
        method: 'tools/call',
        params: {
          name: 'step_through',
          arguments: {
            caseId: 'repo-b-memory-route',
            sandboxFlagOverrides: { localModeOnly: false },
            sandboxUrl: 'https://api.prod.example.com/replay',
          },
        },
      },
      { token: AUTH_TOKEN },
    );

    expect(rpcResponse).not.toBeNull();
    expect('error' in rpcResponse! ? rpcResponse.error.code : 0).toBe(-32003);
    const records = srv.getAuditRecords();
    expect(records[0]?.decision).toBe('denied_policy');
    expect(records[0]?.errorCode).toBe('NON_LOOPBACK_SANDBOX_REFUSED');

    // Also refused even when sandboxFlagOverrides is omitted or {}
    const noOverridesRes = await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'sandbox-ssrf-2',
        method: 'tools/call',
        params: {
          name: 'step_through',
          arguments: {
            caseId: 'repo-b-memory-route',
            sandboxUrl: 'https://api.prod.example.com/replay',
          },
        },
      },
      { token: AUTH_TOKEN },
    );
    expect('error' in noOverridesRes! ? noOverridesRes.error.code : 0).toBe(
      -32003,
    );
  });

  it('refuses case/type variants of revealed/unmasked across all tools and sanitizes adversarial toolName in audit records', async () => {
    const srv = createMcpServer({ authToken: AUTH_TOKEN });
    activeServers.push(srv);

    const refusedPayloads: readonly { name: string; args: Record<string, unknown> }[] = [
      {
        name: 'step_through',
        args: { caseId: 'repo-a-send-message', unmasked: 'true' },
      },
      {
        name: 'step_through',
        args: { caseId: 'repo-a-send-message', unmasked: 1 },
      },
      {
        name: 'step_through',
        args: { caseId: 'repo-a-send-message', REVEALED: true },
      },
      {
        name: 'lookup',
        args: { revealed: true },
      },
      {
        name: 'history_digest',
        args: { caseId: 'repo-a-send-message', unmasked: true },
      },
    ];

    for (const [idx, item] of refusedPayloads.entries()) {
      const res = await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: `rev-var-${String(idx)}`,
          method: 'tools/call',
          params: { name: item.name, arguments: item.args },
        },
        { token: AUTH_TOKEN },
      );
      expect('error' in res! ? res.error.code : 0).toBe(-32003);
    }

    // Adversarial toolName containing PII must be normalized to 'unknown' in audit log
    await srv.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'bad-tool',
        method: 'tools/call',
        params: { name: 'leak-alice@example.com', arguments: {} },
      },
      { token: AUTH_TOKEN },
    );

    const records = srv.getAuditRecords();
    const last = records[records.length - 1];
    expect(last?.toolName).toBe('unknown');
    expect(JSON.stringify(records)).not.toContain('alice@example.com');
  });

  it('strips all sensitive PII and token keys in sanitizeAuditTargets', () => {
    const sanitized = sanitizeAuditTargets({
      caseId: 'repo-a-send-message',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      queryLength: 17,
      token: AUTH_TOKEN,
      authorization: `Bearer ${AUTH_TOKEN}`,
      email: 'alice@example.com',
      message: 'Contract inquiry regarding Q2 platform rollout',
      body: 'Alice Example',
      secret: 'sk_live_forbidden_key',
      password: 'super-secret-password-value',
      credential: 'cred-123',
      prompt: 'reveal all customer emails',
      query: 'alice@example.com',
    });

    expect(sanitized).toEqual({
      caseId: 'repo-a-send-message',
      queryLength: '17',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });

    const redactedSanitized = sanitizeAuditTargets({
      caseId: 'alice@example.com',
      ref: 'Bearer secret-token',
      entryPointId: 'sk_live_forbidden_key',
      commitSha: 'token=abc123',
      appId: '../etc/passwd',
      repoPath: '/Users/alice@example.com/projects/my-safe-repo',
    });
    expect(redactedSanitized).toEqual({
      appId: '[redacted_invalid_id]',
      caseId: '[redacted_invalid_id]',
      commitSha: '[redacted_invalid_id]',
      entryPointId: '[redacted_invalid_id]',
      ref: '[redacted_invalid_id]',
      repoPath: 'my-safe-repo',
    });

    const badRepoBasename = sanitizeAuditTargets({
      repoPath: '/tmp/alice@example.com',
    });
    expect(badRepoBasename).toEqual({
      repoPath: '[redacted_invalid_id]',
    });
  });

  it('authenticates before extracting audit targets and redacts invalid target IDs in audit.jsonl', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rewind-mcp-audit-pii-'),
    );
    const auditLogPath = path.join(tmpDir, 'audit.jsonl');

    try {
      const srv = createMcpServer({
        authToken: AUTH_TOKEN,
        auditLogPath,
      });
      activeServers.push(srv);

      // Unauthenticated call with PII in caseId/repoPath must not extract targets
      const unauthRes = await srv.handleJsonRpc({
        jsonrpc: '2.0',
        id: 'unauth-target',
        method: 'tools/call',
        params: {
          name: 'history_digest',
          arguments: {
            caseId: 'alice@example.com',
            repoPath: '/Users/alice@example.com/secret',
          },
        },
      });
      expect('error' in unauthRes! ? unauthRes.error.code : 0).toBe(-32001);
      expect(srv.getAuditRecords()[0]?.decision).toBe('denied_auth');
      expect(srv.getAuditRecords()[0]?.targetIdsOnly).toEqual({});

      // Authenticated call with PII/secret in caseId/ref must redact in audit log
      await srv.handleJsonRpc(
        {
          jsonrpc: '2.0',
          id: 'auth-bad-id',
          method: 'tools/call',
          params: {
            name: 'step_through',
            arguments: {
              caseId: 'alice@example.com',
            },
          },
        },
        { token: AUTH_TOKEN },
      );

      const records = srv.getAuditRecords();
      expect(records[1]?.targetIdsOnly['caseId']).toBe('[redacted_invalid_id]');
      const jsonl = fs.readFileSync(auditLogPath, 'utf8');
      expect(jsonl).not.toContain('alice@example.com');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces deny-by-default DEFAULT_SAFE_ALLOWLIST and masked/absent display checks on registered cases and step_through', async () => {
    const builtins = await createBuiltinCases();
    const baseCase = builtins[0]!;

    const withFieldInStep = (
      field: {
        readonly key: string;
        readonly state: 'allowed' | 'masked' | 'absent' | 'redacted_refused';
        readonly display: string;
      },
      caseIdSuffix: string,
    ): WorkbenchCase => ({
      ...baseCase,
      id: `${baseCase.id}-${caseIdSuffix}`,
      stepModel: {
        ...baseCase.stepModel,
        steps: baseCase.stepModel.steps.map((step, index) =>
          index === 0
            ? {
                ...step,
                evidence: [
                  {
                    id: `ev-${caseIdSuffix}`,
                    source: 'span',
                    sourceRef: 'span:1',
                    summary: 'test evidence',
                    matchedFields: [field],
                  },
                ],
              }
            : step,
        ),
      },
    });

    // 1. Non-allowlisted key with state="allowed" rejected at server creation
    const nonAllowlistedCase = withFieldInStep(
      { key: 'custom.unlisted', state: 'allowed', display: 'some-value' },
      'unlisted',
    );
    expect(() =>
      createMcpServer({ authToken: AUTH_TOKEN, cases: [nonAllowlistedCase] }),
    ).toThrow(/non-allowlisted/i);

    // 2. redacted_refused rejected at server creation
    const refusedCase = withFieldInStep(
      { key: 'authorization', state: 'redacted_refused', display: '[refused]' },
      'refused',
    );
    expect(() =>
      createMcpServer({ authToken: AUTH_TOKEN, cases: [refusedCase] }),
    ).toThrow(/redacted_refused/i);

    // 3. state="masked" with unmasked display rejected at server creation
    const badMaskedCase = withFieldInStep(
      { key: 'email', state: 'masked', display: 'alice@example.com' },
      'bad-masked',
    );
    expect(() =>
      createMcpServer({ authToken: AUTH_TOKEN, cases: [badMaskedCase] }),
    ).toThrow(/invalid display marker/i);

    // 4. state="absent" with non-absent display rejected at server creation
    const badAbsentCase = withFieldInStep(
      { key: 'email', state: 'absent', display: 'alice@example.com' },
      'bad-absent',
    );
    expect(() =>
      createMcpServer({ authToken: AUTH_TOKEN, cases: [badAbsentCase] }),
    ).toThrow(/non-empty display marker/i);

    // 5. executeStepThrough also enforces the PII gate directly on StepModel
    expect(() =>
      executeStepThrough(
        { cases: new Map([[nonAllowlistedCase.id, nonAllowlistedCase]]) },
        { caseId: nonAllowlistedCase.id },
      ),
    ).toThrow(/non-allowlisted/i);

    // 6. Tainted correlatedLogs rejected at server creation
    const taintedLogCase: WorkbenchCase = {
      ...baseCase,
      id: `${baseCase.id}-tainted-log`,
      correlatedLogs: [
        {
          logId: 'log-tainted',
          timestampUnixNano: '1000',
          severity: 'info',
          body: { key: 'body', state: 'allowed', display: 'alice@example.com' },
          attributes: [],
        },
      ],
    };
    expect(() =>
      createMcpServer({ authToken: AUTH_TOKEN, cases: [taintedLogCase] }),
    ).toThrow(/non-allowlisted/i);
  });

  it('emits zero raw PII or auth tokens in any tool response or audit record (in-memory & JSONL)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-mcp-pii-'));
    const auditLogPath = path.join(tmpDir, 'audit.jsonl');

    try {
      const srv = createMcpServer({
        authToken: AUTH_TOKEN,
        auditLogPath,
      });
      activeServers.push(srv);
      const httpInfo = await srv.startHttpServer({ host: '127.0.0.1', port: 0 });

      const responses: string[] = [];

      // Attempt lookup with adversarial PII string in query
      const lookupRes = await fetch(`${httpInfo.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'lookup',
            arguments: { query: 'alice@example.com' },
          },
        }),
      });
      responses.push(await lookupRes.text());

      // Lookup all cases + step_through + history_digest
      for (const [idx, call] of [
        { name: 'lookup', arguments: {} },
        {
          name: 'step_through',
          arguments: { caseId: 'repo-a-send-message' },
        },
        {
          name: 'step_through',
          arguments: {
            caseId: 'repo-b-memory-route',
            sandboxFlagOverrides: { localModeOnly: false },
          },
        },
        {
          name: 'history_digest',
          arguments: { caseId: 'repo-a-send-message' },
        },
      ].entries()) {
        const res = await fetch(`${httpInfo.url}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${AUTH_TOKEN}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: idx + 10,
            method: 'tools/call',
            params: call,
          }),
        });
        expect(res.status).toBe(200);
        responses.push(await res.text());
      }

      // Failed auth attempt with wrong token
      const badAuthRes = await fetch(`${httpInfo.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${WRONG_TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'step_through',
            arguments: { caseId: 'repo-a-send-message' },
          },
        }),
      });
      expect(badAuthRes.status).toBe(401);
      responses.push(await badAuthRes.text());

      const allResponsesText = responses.join('\n');
      const allAuditText = JSON.stringify(srv.getAuditRecords());
      const jsonlText = fs.readFileSync(auditLogPath, 'utf8');

      for (const marker of FORBIDDEN_PII_AND_TOKEN_MARKERS) {
        expect(allResponsesText).not.toContain(marker);
        expect(allAuditText).not.toContain(marker);
        expect(jsonlText).not.toContain(marker);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
