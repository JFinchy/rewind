import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import {
  validateStepModel,
  type CodeMap,
} from '@rewind/core-model';
import { buildCodeMapFromDirectory } from '@rewind/map-builder';
import { createSessionMasker, type RawTraceInput } from '@rewind/masker';
import {
  ReplayRefusalError,
  assertLoopbackSandboxTarget,
  assertReadOnlyReplayRequest,
  isGraphQlMutationOrSubscription,
  runReadOnlyReplay,
  runSandboxFlagFork,
  type ReplayRequest,
} from '../index.js';

const COMMIT_SHA = '1111111122222222333333334444444455555555';
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function buildFixtureCodeMap(): Promise<{
  readonly codeMap: CodeMap;
  readonly getEntryPointId: string;
  readonly graphqlEntryPointId: string;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-inline-capture-'));
  tempDirs.push(dir);
  const srcDir = path.join(dir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'inline-capture-fixture', private: true }),
    'utf8',
  );

  fs.writeFileSync(
    path.join(srcDir, 'server.ts'),
    [
      'declare const app: {',
      '  get: (path: string, handler: (req: unknown, res: unknown) => Promise<void>) => void;',
      '};',
      'declare const sqlite: {',
      '  prepare: (sql: string) => {',
      '    all: (scope: string) => readonly { id: string }[];',
      '  };',
      '};',
      'declare const logger: {',
      '  info: (msg: string, meta?: Record<string, unknown>) => void;',
      '};',
      'declare const localModeOnly: boolean;',
      '',
      "app.get('/api/memory', async (_req, res) => {",
      '  if (localModeOnly) {',
      '    const rows = sqlite',
      "      .prepare('SELECT id, scope FROM memories WHERE scope = ?')",
      "      .all('local');",
      "    logger.info('memory.query.complete', { count: rows.length });",
      '    (res as { json: (body: unknown) => void }).json({ mode: "local", items: rows });',
      '  } else {',
      "    logger.info('memory.remote.fallback');",
      '    (res as { json: (body: unknown) => void }).json({ mode: "remote", items: [] });',
      '  }',
      '});',
      '',
      'export const resolvers = {',
      '  Query: {',
      '    memory: async (): Promise<{ mode: string }> => {',
      '      if (localModeOnly) {',
      "        logger.info('gql.memory.local');",
      '        return { mode: "local" };',
      '      } else {',
      "        logger.info('gql.memory.remote');",
      '        return { mode: "remote" };',
      '      }',
      '    },',
      '  },',
      '};',
      '',
    ].join('\n'),
    'utf8',
  );

  const { map: codeMap } = await buildCodeMapFromDirectory({
    rootDir: dir,
    commitSha: COMMIT_SHA,
    appId: 'inline-capture-fixture',
    adapters: [createTypeScriptAdapter()],
  });

  const getEp = codeMap.entryPoints.find(
    (ep) => ep.label === 'GET /api/memory',
  );
  if (getEp === undefined) {
    throw new Error('Fixture failed to extract GET /api/memory entryPoint');
  }

  const gqlEp = codeMap.entryPoints.find(
    (ep) => ep.symbol === 'Query.memory',
  );
  if (gqlEp === undefined) {
    throw new Error('Fixture failed to extract Query.memory entryPoint');
  }

  return {
    codeMap,
    getEntryPointId: getEp.id,
    graphqlEntryPointId: gqlEp.id,
  };
}

describe('inline-capture read-only replay & mutation refusal', () => {
  it('detects GraphQL mutations and subscriptions even with leading comments', () => {
    expect(isGraphQlMutationOrSubscription('mutation CreateItem { ok }')).toBe(
      true,
    );
    expect(
      isGraphQlMutationOrSubscription('# comment\n mutation CreateItem { ok }'),
    ).toBe(true);
    expect(
      isGraphQlMutationOrSubscription(
        '# line 1\n# line 2\n  SUBSCRIPTION OnChange { id }',
      ),
    ).toBe(true);
    expect(
      isGraphQlMutationOrSubscription(
        'fragment F on Item { id } mutation CreateItem { ok }',
      ),
    ).toBe(true);
    expect(
      isGraphQlMutationOrSubscription(
        'query Q { mutation { id } } mutation Mut { deleteItem }',
      ),
    ).toBe(true);
    expect(isGraphQlMutationOrSubscription('query GetItems { items { id } }')).toBe(
      false,
    );
    expect(
      isGraphQlMutationOrSubscription('query Safe { items { mutation } }'),
    ).toBe(false);
    expect(isGraphQlMutationOrSubscription('# comment\n { items { id } }')).toBe(
      false,
    );

    // Regression PoCs: `#` inside strings/block strings & escaped `\"""` in block strings
    expect(
      isGraphQlMutationOrSubscription(
        'fragment F on RootMut { a(x: "#") }\nmutation Evil { ...F }',
      ),
    ).toBe(true);
    expect(
      isGraphQlMutationOrSubscription(
        'fragment F on RootMut { a(x: """#""") }\nmutation Evil { ...F }',
      ),
    ).toBe(true);
    expect(
      isGraphQlMutationOrSubscription(
        'fragment F on RootMut { a(x: """\\""" """) }\nmutation Evil { ...F }',
      ),
    ).toBe(true);
    expect(
      isGraphQlMutationOrSubscription(
        'query Q($x: String = "a #") { ok }\nmutation Evil { deleteAll }',
      ),
    ).toBe(true);
    expect(
      isGraphQlMutationOrSubscription('scalar X\nmutation { deleteAll }'),
    ).toBe(true);
    expect(
      isGraphQlMutationOrSubscription(
        'type Query { ok: String }\nsubscription OnChange { id }',
      ),
    ).toBe(true);
  });

  it('rejects mutating HTTP methods, bare POST, GraphQL mutations/subscriptions, and readOnly: false', async () => {
    const { codeMap, getEntryPointId } = await buildFixtureCodeMap();
    const masker = createSessionMasker();

    const rejectedRequests: readonly ReplayRequest[] = [
      { method: 'POST', url: 'http://127.0.0.1:4000/api/memory' },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/graphql',
        graphqlOperation: '   ',
      },
      { method: 'PUT', url: 'http://127.0.0.1:4000/api/memory' },
      { method: 'PATCH', url: 'http://127.0.0.1:4000/api/memory' },
      { method: 'DELETE', url: 'http://127.0.0.1:4000/api/memory' },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/graphql',
        graphqlOperation: 'mutation UpdateMemory { ok }',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/graphql',
        graphqlOperation: '# comment\n mutation UpdateMemory { ok }',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/graphql',
        graphqlOperation: 'subscription MemoryAdded { id }',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/api/memory',
        readOnly: false,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/api/cache/flush',
        graphqlOperation: 'not-graphql',
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:4000/graphql',
        graphqlOperation:
          'fragment F on RootMut { a(x: """\\""" """) }\nmutation Evil { ...F }',
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/api/memory',
        headers: { 'X-HTTP-Method-Override': 'DELETE' },
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/api/memory',
        headers: { 'x-method-override': 'PUT' },
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:4000/api/memory',
        headers: { 'X-HTTP-Method': 'PATCH' },
      },
      {
        method: 'GET',
        url: 'file:///etc/passwd',
      },
    ];

    for (const req of rejectedRequests) {
      expect(() => assertReadOnlyReplayRequest(req)).toThrowError(
        ReplayRefusalError,
      );
      try {
        assertReadOnlyReplayRequest(req);
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(ReplayRefusalError);
        expect((err as ReplayRefusalError).code).toBe('MUTATION_REJECTED');
      }

      await expect(
        runReadOnlyReplay({
          request: req,
          codeMap,
          entryPointId: getEntryPointId,
          masker,
          fetchImpl: async () => {
            throw new Error('fetch should not be called on refused replay');
          },
        }),
      ).rejects.toMatchObject({
        name: 'ReplayRefusalError',
        code: 'MUTATION_REJECTED',
      });
    }
  });

  it('rejects non-loopback sandboxUrl and permits loopback targets', () => {
    expect(() =>
      assertLoopbackSandboxTarget('https://prod.example.com/sandbox'),
    ).toThrowError(ReplayRefusalError);

    try {
      assertLoopbackSandboxTarget('https://prod.example.com/sandbox');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ReplayRefusalError);
      expect((err as ReplayRefusalError).code).toBe(
        'NON_LOOPBACK_SANDBOX_REFUSED',
      );
    }

    expect(() => assertLoopbackSandboxTarget(undefined)).not.toThrow();
    expect(() =>
      assertLoopbackSandboxTarget('http://127.0.0.1:3000'),
    ).not.toThrow();
    expect(() =>
      assertLoopbackSandboxTarget('http://localhost:3000'),
    ).not.toThrow();
    expect(() => assertLoopbackSandboxTarget('http://[::1]:3000')).not.toThrow();

    // Non-http schemes, bind-all addresses, embedded credentials, and raw URL non-reflection
    for (const badUrl of [
      'file:///etc/passwd',
      'http://0.0.0.0:3000',
      'http://[::]:3000',
      'http://user:secret-pass@127.0.0.1:3000',
      'not a url secret://token@host',
    ]) {
      expect(() => assertLoopbackSandboxTarget(badUrl)).toThrowError(
        ReplayRefusalError,
      );
      try {
        assertLoopbackSandboxTarget(badUrl);
      } catch (err: unknown) {
        expect((err as ReplayRefusalError).code).toBe(
          'NON_LOOPBACK_SANDBOX_REFUSED',
        );
        expect((err as ReplayRefusalError).message).not.toContain(
          'secret-pass',
        );
        expect((err as ReplayRefusalError).message).not.toContain(
          'secret://token',
        );
      }
    }
  });

  it('passes redirect: manual and refuses 3xx HTTP redirects in runReadOnlyReplay', async () => {
    const { codeMap, getEntryPointId } = await buildFixtureCodeMap();
    const masker = createSessionMasker();

    let seenRedirect: RequestRedirect | undefined;
    const redirectFetch: typeof fetch = async (_input, init) => {
      seenRedirect = init?.redirect;
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://evil.example.com/steal' },
      });
    };

    await expect(
      runReadOnlyReplay({
        request: {
          method: 'GET',
          url: 'http://127.0.0.1:3000/api/memory',
        },
        codeMap,
        entryPointId: getEntryPointId,
        masker,
        fetchImpl: redirectFetch,
      }),
    ).rejects.toMatchObject({
      name: 'ReplayRefusalError',
      code: 'MUTATION_REJECTED',
    });
    expect(seenRedirect).toBe('manual');

    // opaqueredirect response (status 0) must cancel body and refuse
    let bodyCancelled = false;
    const opaqueRedirectFetch: typeof fetch = async () =>
      ({
        type: 'opaqueredirect',
        status: 0,
        body: {
          cancel: async () => {
            bodyCancelled = true;
          },
        },
      }) as unknown as Response;

    await expect(
      runReadOnlyReplay({
        request: {
          method: 'GET',
          url: 'http://127.0.0.1:3000/api/memory',
        },
        codeMap,
        entryPointId: getEntryPointId,
        masker,
        fetchImpl: opaqueRedirectFetch,
      }),
    ).rejects.toMatchObject({
      name: 'ReplayRefusalError',
      code: 'MUTATION_REJECTED',
    });
    expect(bodyCancelled).toBe(true);
  });

  it('rejects prototype-pollution keys in flagOverrides and respects negated flag branch polarity', async () => {
    const { codeMap, getEntryPointId } = await buildFixtureCodeMap();

    const baseTrace: RawTraceInput = {
      traceId: 'sandbox-proto-check',
      commitSha: COMMIT_SHA,
      payloadMeta: {
        revealed: false,
        readOnly: true,
        source: 'replay_capture',
      },
      spans: [
        {
          spanId: 'span-entry',
          traceId: 'sandbox-proto-check',
          name: 'http.entry',
          startTimeUnixNano: '0',
          endTimeUnixNano: '1000',
          statusCode: 'ok',
          attributes: { 'http.method': 'GET', 'http.route': '/api/memory' },
        },
      ],
      logs: [],
    };

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const overrides: Record<string, boolean> = {};
      Object.defineProperty(overrides, key, {
        value: true,
        enumerable: true,
        configurable: true,
      });
      expect(() =>
        runSandboxFlagFork({
          codeMap,
          entryPointId: getEntryPointId,
          baseTrace,
          flagOverrides: overrides,
        }),
      ).toThrowError(ReplayRefusalError);
    }

    // Fail closed on non-false revealed values (e.g. string 'true')
    expect(() =>
      runSandboxFlagFork({
        codeMap,
        entryPointId: getEntryPointId,
        baseTrace,
        flagOverrides: { localModeOnly: false },
        revealed: 'true' as unknown as boolean,
      }),
    ).toThrowError(ReplayRefusalError);

    // Negated flag branch fixture: if (!localModeOnly) { remoteLog } else { localLog }
    const negDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-neg-flag-'));
    tempDirs.push(negDir);
    fs.mkdirSync(path.join(negDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(negDir, 'package.json'),
      JSON.stringify({ name: 'neg-flag', private: true }),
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
    const negBuilt = await buildCodeMapFromDirectory({
      rootDir: negDir,
      commitSha: COMMIT_SHA,
      appId: 'neg-flag',
      adapters: [createTypeScriptAdapter()],
    });
    const negEp = negBuilt.map.entryPoints[0]!;
    const forkedNeg = runSandboxFlagFork({
      codeMap: negBuilt.map,
      entryPointId: negEp.id,
      baseTrace: {
        ...baseTrace,
        traceId: 'neg-flag-trace',
        spans: [
          {
            spanId: 'span-neg',
            traceId: 'neg-flag-trace',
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
            traceId: 'neg-flag-trace',
            spanId: 'span-neg',
            timestampUnixNano: '500',
            severity: 'info',
            body: 'neg.local.branch',
            attributes: { 'log.prefix': 'neg.local.branch' },
          },
        ],
      },
      flagOverrides: { localModeOnly: false },
      flagArmTelemetry: {
        localModeOnly: {
          false: { logPrefix: 'neg.remote.branch' },
        },
      },
    });
    const branchStep = forkedNeg.stepModel.steps.find(
      (s) => s.kind === 'branch',
    );
    expect(branchStep?.untakenArms[0]?.label).toBe('else');
  });

  it('runs GET read-only replay with synthesized HTTP span, attaches X-Rewind-Replay, and masks PII', async () => {
    const { codeMap, getEntryPointId } = await buildFixtureCodeMap();
    const masker = createSessionMasker();

    let capturedMethod: string | undefined;
    let capturedReplayHeader: string | null = null;

    const mockFetch: typeof fetch = async (_input, init) => {
      capturedMethod = init?.method;
      const headers = new Headers(init?.headers);
      capturedReplayHeader = headers.get('X-Rewind-Replay');
      return new Response(JSON.stringify({ mode: 'local', items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const result = await runReadOnlyReplay({
      request: {
        method: 'get',
        url: 'http://127.0.0.1:3000/api/memory',
        headers: {
          'X-Rewind-Replay': 'mutating',
        },
      },
      codeMap,
      entryPointId: getEntryPointId,
      masker,
      fetchImpl: mockFetch,
    });

    expect(capturedMethod).toBe('GET');
    expect(capturedReplayHeader).toBe('read-only');
    expect(result.mode).toBe('read_only_replay');
    expect(result.status).toBe(200);
    expect(result.trace.payloadMeta).toEqual({
      revealed: false,
      readOnly: true,
      source: 'replay_capture',
    });
    expect(result.trace.spans).toHaveLength(1);
    expect(validateStepModel(result.stepModel).ok).toBe(true);
    expect(result.stepModel.steps[0]?.certainty).toBe('Evidenced');
  });

  it('runs GraphQL query replay with inline extensions.rewind capture, masks PII, and builds a valid StepModel', async () => {
    const { codeMap, graphqlEntryPointId } = await buildFixtureCodeMap();
    const masker = createSessionMasker();

    let capturedHeader: string | null = null;
    let capturedBody: string | undefined;

    const mockFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      capturedHeader = headers.get('X-Rewind-Replay');
      capturedBody = typeof init?.body === 'string' ? init.body : undefined;

      return new Response(
        JSON.stringify({
          data: { memory: { mode: 'local' } },
          extensions: {
            rewind: {
              traceId: 'gql-inline-trace-1',
              spans: [
                {
                  spanId: 'span-gql-entry',
                  traceId: 'gql-inline-trace-1',
                  name: 'Query.memory',
                  startTimeUnixNano: '1700000200000000000',
                  endTimeUnixNano: '1700000200010000000',
                  statusCode: 'ok',
                  attributes: {
                    'action.name': 'Query.memory',
                    'flag.key': 'localModeOnly',
                    'flag.value': 'true',
                    'user.email': 'alice@example.com',
                  },
                },
              ],
              logs: [
                {
                  logId: 'log-gql-1',
                  traceId: 'gql-inline-trace-1',
                  spanId: 'span-gql-entry',
                  timestampUnixNano: '1700000200005000000',
                  severity: 'info',
                  body: 'secret user payload alice@example.com',
                  attributes: {
                    'log.prefix': 'gql.memory.local',
                    'actor.token': 'tok_live_secret_123',
                  },
                },
              ],
            },
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    };

    const result = await runReadOnlyReplay({
      request: {
        method: 'POST',
        url: 'http://127.0.0.1:3000/graphql',
        graphqlOperation: '# read-only\n query MemoryQuery { memory { mode } }',
      },
      codeMap,
      entryPointId: graphqlEntryPointId,
      masker,
      fetchImpl: mockFetch,
    });

    expect(capturedHeader).toBe('read-only');
    expect(capturedBody).toContain('MemoryQuery');
    expect(result.trace.traceId).toBe('gql-inline-trace-1');
    expect(validateStepModel(result.stepModel).ok).toBe(true);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('tok_live_secret_123');

    const branchStep = result.stepModel.steps.find((s) => s.kind === 'branch');
    expect(branchStep?.certainty).toBe('Evidenced');
    expect(branchStep?.untakenArms).toHaveLength(1);
    expect(branchStep?.untakenArms[0]?.label).toBe('else');
  });

  it('forks localModeOnly from true to false in sandbox and cleanly flips Evidenced arm and untakenArms', async () => {
    const { codeMap, getEntryPointId } = await buildFixtureCodeMap();

    const baseTrace: RawTraceInput = {
      traceId: 'sandbox-base-trace-1',
      commitSha: COMMIT_SHA,
      payloadMeta: {
        revealed: false,
        readOnly: true,
        source: 'replay_capture',
      },
      spans: [
        {
          spanId: 'span-entry',
          traceId: 'sandbox-base-trace-1',
          name: 'http.entry',
          startTimeUnixNano: '1700000100000000000',
          endTimeUnixNano: '1700000100040000000',
          statusCode: 'ok',
          attributes: {
            'http.method': 'GET',
            'http.route': '/api/memory',
            'flag.key': 'localModeOnly',
            'flag.value': 'true',
          },
        },
        {
          spanId: 'span-sqlite',
          parentSpanId: 'span-entry',
          traceId: 'sandbox-base-trace-1',
          name: 'sqlite.query',
          startTimeUnixNano: '1700000100005000000',
          endTimeUnixNano: '1700000100020000000',
          statusCode: 'ok',
          attributes: {
            'db.system': 'sqlite',
            'db.operation': 'SELECT id, scope FROM memories WHERE scope = ?',
          },
        },
      ],
      logs: [
        {
          logId: 'log-local',
          traceId: 'sandbox-base-trace-1',
          spanId: 'span-entry',
          timestampUnixNano: '1700000100030000000',
          severity: 'info',
          body: 'memory.query.complete',
          attributes: {
            'log.prefix': 'memory.query.complete',
            'flag.key': 'localModeOnly',
            'flag.value': 'true',
          },
        },
      ],
    };

    const forked = runSandboxFlagFork({
      codeMap,
      entryPointId: getEntryPointId,
      baseTrace,
      flagOverrides: {
        localModeOnly: false,
      },
      sandboxUrl: 'http://127.0.0.1:4100',
      flagArmTelemetry: {
        localModeOnly: {
          false: {
            logPrefix: 'memory.remote.fallback',
          },
        },
      },
    });

    expect(forked.mode).toBe('sandbox_mock');
    expect(validateStepModel(forked.stepModel).ok).toBe(true);
    expect(forked.flagStates).toEqual([
      {
        flagKey: 'localModeOnly',
        value: 'false',
        defaultValue: 'true',
        overridden: true,
      },
    ]);

    const branchStep = forked.stepModel.steps.find((s) => s.kind === 'branch');
    expect(branchStep?.certainty).toBe('Evidenced');
    expect(branchStep?.untakenArms).toHaveLength(1);
    expect(branchStep?.untakenArms[0]?.label).toBe('then');

    const elseArmStep = forked.stepModel.steps.find(
      (s) => s.kind === 'branch_arm',
    );
    expect(elseArmStep?.symbol).toBe('else');
    expect(elseArmStep?.certainty).toBe('Evidenced');

    const fallbackLogStep = forked.stepModel.steps.find(
      (s) => s.kind === 'log',
    );
    expect(fallbackLogStep?.certainty).toBe('Evidenced');

    expect(forked.flippedFromBase.newlyEvidencedStepIds.length).toBeGreaterThan(
      0,
    );
    expect(forked.flippedFromBase.newlyUntakenArms).toHaveLength(1);
  });

  it('rejects embedded URL credentials, non-loopback http://, oversized replay responses (>16 MiB), and unsafe attribute keys', async () => {
    const { codeMap, getEntryPointId } = await buildFixtureCodeMap();
    const masker = createSessionMasker();

    for (const badUrl of [
      'http://user:secret@127.0.0.1:3000/api/memory',
      'https://token@api.example.com/api/memory',
      'http://api.example.com/api/memory',
    ]) {
      expect(() =>
        assertReadOnlyReplayRequest({ method: 'GET', url: badUrl }),
      ).toThrowError(ReplayRefusalError);
    }

    // https:// non-loopback and http:// loopback are accepted
    expect(() =>
      assertReadOnlyReplayRequest({
        method: 'GET',
        url: 'https://api.example.com/api/memory',
      }),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyReplayRequest({
        method: 'GET',
        url: 'http://[::1]:3000/api/memory',
      }),
    ).not.toThrow();

    // Reject oversized Content-Length (> 16 MiB)
    await expect(
      runReadOnlyReplay({
        request: { method: 'GET', url: 'http://127.0.0.1:3000/api/memory' },
        codeMap,
        entryPointId: getEntryPointId,
        masker,
        fetchImpl: async () =>
          new Response('ok', {
            status: 200,
            headers: { 'content-length': String(16 * 1024 * 1024 + 1) },
          }),
      }),
    ).rejects.toThrow(/byte limit/);

    // Reject oversized streaming body (> 16 MiB)
    await expect(
      runReadOnlyReplay({
        request: { method: 'GET', url: 'http://127.0.0.1:3000/api/memory' },
        codeMap,
        entryPointId: getEntryPointId,
        masker,
        fetchImpl: async () => {
          const chunk = new Uint8Array(1024 * 1024);
          let sent = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= 17) {
                controller.close();
                return;
              }
              sent += 1;
              controller.enqueue(chunk);
            },
          });
          return new Response(stream, { status: 200 });
        },
      }),
    ).rejects.toThrow(/byte limit/);

    // Strip __proto__, constructor, prototype from inline span/log attributes
    const protoJson = JSON.stringify({
      extensions: {
        rewind: {
          traceId: 'proto-safe-trace',
          spans: [
            {
              spanId: 'sp-1',
              traceId: 'proto-safe-trace',
              name: 'GET /api/memory',
              startTimeUnixNano: '0',
              endTimeUnixNano: '1000',
              statusCode: 'ok',
              attributes: JSON.parse(
                '{"http.method":"GET","http.route":"/api/memory","__proto__":"bad","constructor":"bad","prototype":"bad"}',
              ) as Record<string, unknown>,
            },
          ],
          logs: [
            {
              logId: 'log-1',
              traceId: 'proto-safe-trace',
              timestampUnixNano: '500',
              severity: 'info',
              body: 'ok',
              attributes: JSON.parse(
                '{"log.prefix":"memory.query.complete","__proto__":"bad","constructor":"bad","prototype":"bad"}',
              ) as Record<string, unknown>,
            },
          ],
        },
      },
    });
    const sanitized = await runReadOnlyReplay({
      request: { method: 'GET', url: 'http://127.0.0.1:3000/api/memory' },
      codeMap,
      entryPointId: getEntryPointId,
      masker,
      fetchImpl: async () =>
        new Response(protoJson, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    for (const sp of sanitized.trace.spans) {
      expect(
        sp.attributes.some(
          (a) =>
            a.key === '__proto__' ||
            a.key === 'constructor' ||
            a.key === 'prototype',
        ),
      ).toBe(false);
    }
    for (const lg of sanitized.trace.logs) {
      expect(
        lg.attributes.some(
          (a) =>
            a.key === '__proto__' ||
            a.key === 'constructor' ||
            a.key === 'prototype',
        ),
      ).toBe(false);
    }
  });

  it('skips arm stripping on compound conditions, handles !isEnabled(...), and does not strip error telemetry when throw edge staticKey is null', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-sandbox-med4-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'sandbox-med4', private: true }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'index.ts'),
      [
        'declare const app: { get: (p: string, h: () => void) => void };',
        'declare const logger: { info: (m: string) => void };',
        'declare function isEnabled(flag: string): boolean;',
        'declare const hasAdmin: boolean;',
        "app.get('/api/med4', () => {",
        "  if (!isEnabled('new_pipeline')) {",
        "    logger.info('med4.legacy');",
        '  } else {',
        "    logger.info('med4.modern');",
        '  }',
        "  if (isEnabled('new_pipeline') && hasAdmin) {",
        "    logger.info('med4.compound.then');",
        '  } else {',
        "    logger.info('med4.compound.else');",
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );
    const built = await buildCodeMapFromDirectory({
      rootDir: dir,
      commitSha: COMMIT_SHA,
      appId: 'sandbox-med4',
      adapters: [createTypeScriptAdapter()],
    });
    const ep = built.map.entryPoints[0]!;

    // Inject an unresolved dynamic throw edge (staticKey: null) into the else arm of the first branch
    const firstBranch = built.map.nodes.find(
      (n) => n.kind === 'branch' && n.condition?.includes('!isEnabled'),
    )!;
    const elseArmId = firstBranch.childrenIds.find(
      (cid) => built.map.nodes.find((n) => n.id === cid)?.armLabel === 'else',
    )!;
    const codeMapWithThrow: CodeMap = {
      ...built.map,
      nodes: [
        ...built.map.nodes.map((n) =>
          n.id === elseArmId
            ? { ...n, childrenIds: [...n.childrenIds, 'throw-dyn'] }
            : n,
        ),
        {
          id: 'throw-dyn',
          kind: 'throw',
          symbol: 'throw err',
          location: { file: 'src/index.ts', line: 15 },
          astHash: 'ast-throw-dyn',
          parentId: elseArmId,
          childrenIds: [],
          resolved: true,
        },
      ],
      boundaryEdges: [
        ...built.map.boundaryEdges,
        {
          id: 'edge-throw-dyn',
          kind: 'throw',
          sourceNodeId: 'throw-dyn',
          target: 'err',
          staticKey: null,
          resolved: true,
          location: { file: 'src/index.ts', line: 15 },
        },
      ],
    };

    const forked = runSandboxFlagFork({
      codeMap: codeMapWithThrow,
      entryPointId: ep.id,
      baseTrace: {
        traceId: 'med4-trace',
        commitSha: COMMIT_SHA,
        payloadMeta: { revealed: false, readOnly: true, source: 'replay_capture' },
        spans: [
          {
            spanId: 'sp-entry',
            traceId: 'med4-trace',
            name: 'GET /api/med4',
            startTimeUnixNano: '0',
            endTimeUnixNano: '1000',
            statusCode: 'ok',
            attributes: {
              'http.method': 'GET',
              'http.route': '/api/med4',
              'flag.key': 'new_pipeline',
              'flag.value': 'true',
            },
          },
          {
            spanId: 'sp-unrelated-err',
            parentSpanId: 'sp-entry',
            traceId: 'med4-trace',
            name: 'unrelated.error',
            startTimeUnixNano: '200',
            endTimeUnixNano: '300',
            statusCode: 'error',
            attributes: { 'error.type': 'TimeoutError' },
          },
        ],
        logs: [
          {
            logId: 'log-compound-else',
            traceId: 'med4-trace',
            spanId: 'sp-entry',
            timestampUnixNano: '400',
            severity: 'info',
            body: 'med4.compound.else',
            attributes: { 'log.prefix': 'med4.compound.else' },
          },
          {
            logId: 'log-unrelated-err',
            traceId: 'med4-trace',
            spanId: 'sp-entry',
            timestampUnixNano: '500',
            severity: 'error',
            body: 'TimeoutError occurred',
            attributes: { 'error.type': 'TimeoutError' },
          },
        ],
      },
      flagOverrides: { new_pipeline: false },
    });

    // !isEnabled('new_pipeline') with new_pipeline=false -> 'then' arm taken -> untaken is 'else'
    const negBranchStep = forked.stepModel.steps.find(
      (s) => s.nodeId === firstBranch.id,
    );
    expect(negBranchStep?.untakenArms[0]?.label).toBe('else');

    // Compound branch skipped arm stripping so log-compound-else is preserved
    expect(
      forked.trace.logs.some((l) => l.logId === 'log-compound-else'),
    ).toBe(true);

    // Null staticKey throw edge did NOT strip unrelated error span or error log
    expect(
      forked.trace.spans.some((s) => s.spanId === 'sp-unrelated-err'),
    ).toBe(true);
    expect(
      forked.trace.logs.some((l) => l.logId === 'log-unrelated-err'),
    ).toBe(true);
  });
});
