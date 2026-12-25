import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { validateStepModel, type CodeMap } from '@rewind/core-model';
import { buildCodeMapFromDirectory } from '@rewind/map-builder';
import { createSessionMasker, type RawTraceInput } from '@rewind/masker';
import {
  ReplayRefusalError,
  runReadOnlyReplay,
  runSandboxFlagFork,
} from '../index.js';

const COMMIT_SHA = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function buildPiiFixtureCodeMap(): Promise<{
  readonly codeMap: CodeMap;
  readonly entryPointId: string;
}> {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'rewind-inline-capture-pii-'),
  );
  tempDirs.push(dir);
  const srcDir = path.join(dir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'inline-capture-pii-fixture', private: true }),
    'utf8',
  );

  fs.writeFileSync(
    path.join(srcDir, 'routes.ts'),
    [
      'declare const app: {',
      '  get: (path: string, handler: (req: unknown, res: unknown) => Promise<void>) => void;',
      '};',
      'declare const localModeOnly: boolean;',
      'declare const logger: { info: (msg: string) => void };',
      '',
      "app.get('/api/profile', async (_req, res) => {",
      '  if (localModeOnly) {',
      "    logger.info('profile.local');",
      '    (res as { json: (body: unknown) => void }).json({ ok: true });',
      '  } else {',
      "    logger.info('profile.remote');",
      '    (res as { json: (body: unknown) => void }).json({ ok: false });',
      '  }',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const { map: codeMap } = await buildCodeMapFromDirectory({
    rootDir: dir,
    commitSha: COMMIT_SHA,
    appId: 'inline-capture-pii-fixture',
    adapters: [createTypeScriptAdapter()],
  });

  const entryPoint = codeMap.entryPoints.find(
    (ep) => ep.label === 'GET /api/profile',
  );
  if (entryPoint === undefined) {
    throw new Error('PII fixture failed to extract GET /api/profile');
  }

  return { codeMap, entryPointId: entryPoint.id };
}

describe('inline-capture Zero-PII & revealed replay refusal', () => {
  it('refuses revealed: true on runReadOnlyReplay without invoking fetch', async () => {
    const { codeMap, entryPointId } = await buildPiiFixtureCodeMap();
    const masker = createSessionMasker();

    let fetchCalled = false;
    await expect(
      runReadOnlyReplay({
        request: {
          method: 'GET',
          url: 'http://127.0.0.1:3000/api/profile',
          revealed: true,
        },
        codeMap,
        entryPointId,
        masker,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('{}', { status: 200 });
        },
      }),
    ).rejects.toMatchObject({
      name: 'ReplayRefusalError',
      code: 'REVEALED_REPLAY_REFUSED',
    });

    expect(fetchCalled).toBe(false);
  });

  it('refuses revealed: true on runSandboxFlagFork (input.revealed and baseTrace.payloadMeta.revealed)', async () => {
    const { codeMap, entryPointId } = await buildPiiFixtureCodeMap();

    const safeBaseTrace: RawTraceInput = {
      traceId: 'pii-sandbox-trace-1',
      commitSha: COMMIT_SHA,
      payloadMeta: {
        revealed: false,
        readOnly: true,
        source: 'replay_capture',
      },
      spans: [
        {
          spanId: 'span-1',
          traceId: 'pii-sandbox-trace-1',
          name: 'http.entry',
          startTimeUnixNano: '0',
          endTimeUnixNano: '1000',
          statusCode: 'ok',
          attributes: {
            'http.method': 'GET',
            'http.route': '/api/profile',
          },
        },
      ],
      logs: [],
    };

    expect(() =>
      runSandboxFlagFork({
        codeMap,
        entryPointId,
        baseTrace: safeBaseTrace,
        flagOverrides: { localModeOnly: false },
        revealed: true,
      }),
    ).toThrowError(ReplayRefusalError);

    try {
      runSandboxFlagFork({
        codeMap,
        entryPointId,
        baseTrace: safeBaseTrace,
        flagOverrides: { localModeOnly: false },
        revealed: true,
      });
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ReplayRefusalError);
      expect((err as ReplayRefusalError).code).toBe('REVEALED_REPLAY_REFUSED');
    }

    const revealedBaseTrace: RawTraceInput = {
      ...safeBaseTrace,
      payloadMeta: {
        revealed: true,
        readOnly: true,
        source: 'replay_capture',
      },
    };

    try {
      runSandboxFlagFork({
        codeMap,
        entryPointId,
        baseTrace: revealedBaseTrace,
        flagOverrides: { localModeOnly: false },
      });
      throw new Error('Expected ReplayRefusalError');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ReplayRefusalError);
      expect((err as ReplayRefusalError).code).toBe('REVEALED_REPLAY_REFUSED');
    }
  });

  it('masks all raw PII in inline capture response attributes and logs before StepModel', async () => {
    const { codeMap, entryPointId } = await buildPiiFixtureCodeMap();
    const masker = createSessionMasker();

    const piiEmail = 'sensitive.user@secret-corp.test';
    const piiSsn = '123-45-6789';
    const piiSecret = 'sk_live_very_secret_token_999';

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          extensions: {
            rewind: {
              traceId: 'inline-pii-trace-1',
              spans: [
                {
                  spanId: 'span-profile-entry',
                  traceId: 'inline-pii-trace-1',
                  name: 'GET /api/profile',
                  startTimeUnixNano: '1700000300000000000',
                  endTimeUnixNano: '1700000300020000000',
                  statusCode: 'ok',
                  attributes: {
                    'http.method': 'GET',
                    'http.route': '/api/profile',
                    'flag.key': 'localModeOnly',
                    'flag.value': 'true',
                    'actor.email': piiEmail,
                    'user.ssn': piiSsn,
                    'auth.secret': piiSecret,
                  },
                },
              ],
              logs: [
                {
                  logId: 'log-profile-1',
                  traceId: 'inline-pii-trace-1',
                  spanId: 'span-profile-entry',
                  timestampUnixNano: '1700000300010000000',
                  severity: 'info',
                  body: `profile.local for ${piiEmail} ssn=${piiSsn}`,
                  attributes: {
                    'log.prefix': 'profile.local',
                    'actor.email': piiEmail,
                    'auth.secret': piiSecret,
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

    const result = await runReadOnlyReplay({
      request: {
        method: 'GET',
        url: 'http://127.0.0.1:3000/api/profile',
      },
      codeMap,
      entryPointId,
      masker,
      fetchImpl: mockFetch,
    });

    expect(validateStepModel(result.stepModel).ok).toBe(true);

    const span = result.trace.spans[0];
    expect(span).toBeDefined();
    const emailAttr = span?.attributes.find((a) => a.key === 'actor.email');
    const ssnAttr = span?.attributes.find((a) => a.key === 'user.ssn');
    const secretAttr = span?.attributes.find((a) => a.key === 'auth.secret');

    expect(emailAttr?.state).toBe('masked');
    expect(emailAttr?.display).toBe('[masked]');
    expect(ssnAttr?.state).toBe('masked');
    expect(ssnAttr?.display).toBe('[masked]');
    expect(secretAttr?.state).toBe('masked');
    expect(secretAttr?.display).toBe('[masked]');

    const serializedTrace = JSON.stringify(result.trace);
    const serializedStepModel = JSON.stringify(result.stepModel);
    for (const rawSecret of [piiEmail, piiSsn, piiSecret]) {
      expect(serializedTrace).not.toContain(rawSecret);
      expect(serializedStepModel).not.toContain(rawSecret);
    }
  });

  it('refuses mutating live_trace / replay_capture (readOnly: false) in runSandboxFlagFork before rewriting payloadMeta', async () => {
    const { codeMap, entryPointId } = await buildPiiFixtureCodeMap();

    for (const source of ['live_trace', 'replay_capture'] as const) {
      expect(() =>
        runSandboxFlagFork({
          codeMap,
          entryPointId,
          baseTrace: {
            traceId: `mut-${source}`,
            commitSha: COMMIT_SHA,
            payloadMeta: {
              revealed: false,
              readOnly: false,
              source,
            },
            spans: [],
            logs: [],
          },
          flagOverrides: { localModeOnly: false },
        }),
      ).toThrowError(ReplayRefusalError);

      try {
        runSandboxFlagFork({
          codeMap,
          entryPointId,
          baseTrace: {
            traceId: `mut-code-${source}`,
            commitSha: COMMIT_SHA,
            payloadMeta: {
              revealed: false,
              readOnly: false,
              source,
            },
            spans: [],
            logs: [],
          },
          flagOverrides: { localModeOnly: false },
        });
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(ReplayRefusalError);
        expect((err as ReplayRefusalError).code).toBe('MUTATION_REJECTED');
      }
    }
  });
});
