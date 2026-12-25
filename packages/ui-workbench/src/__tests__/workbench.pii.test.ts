import { afterEach, describe, expect, it } from 'vitest';
import {
  createBuiltinCases,
  createWorkbenchServer,
  type WorkbenchCase,
  type WorkbenchServer,
} from '../index.js';

const FORBIDDEN_RAW_PII_MARKERS = [
  'alice@example.com',
  'Alice Example',
  'secret-bearer-token',
  'sk_live_',
  '4111-1111',
];

describe('ui-workbench PII refusal & zero-PII guarantees', () => {
  const activeServers: WorkbenchServer[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const server = activeServers.pop();
      if (server !== undefined) {
        await server.stop();
      }
    }
  });

  async function bootServer(): Promise<WorkbenchServer> {
    const server = createWorkbenchServer({ host: '127.0.0.1', port: 0 });
    await server.start();
    activeServers.push(server);
    return server;
  }

  it('refuses revealed=true and unmasked=true queries with 403', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const revealedRes = await fetch(`${base}/api/workbench?revealed=true`);
    expect(revealedRes.status).toBe(403);
    const revealedJson = (await revealedRes.json()) as { error: string };
    expect(revealedJson.error).toMatch(/refused/i);

    const unmaskedRes = await fetch(
      `${base}/api/cases/repo-a-send-message?unmasked=true`,
    );
    expect(unmaskedRes.status).toBe(403);
  });

  it('refuses registering a case containing unmasked sensitive PII keys or redacted_refused markers', async () => {
    const srv = await bootServer();
    const cases = await createBuiltinCases();
    const sample = cases[0]!;

    const taintedWithEmail: WorkbenchCase = {
      ...sample,
      id: 'tainted-email-case',
      stepModel: {
        ...sample.stepModel,
        steps: sample.stepModel.steps.map((step, index) =>
          index === 0
            ? {
                ...step,
                evidence: [
                  {
                    id: 'ev:tainted',
                    source: 'span',
                    sourceRef: 'span:1',
                    summary: 'Unmasked email leaked',
                    matchedFields: [
                      {
                        key: 'email',
                        state: 'allowed',
                        display: 'alice@example.com',
                      },
                    ],
                  },
                ],
              }
            : step,
        ),
      },
    };

    expect(() => srv.registerCase(taintedWithEmail)).toThrow(
      /sensitive PII key/i,
    );

    const refusedMarkerCase: WorkbenchCase = {
      ...sample,
      id: 'redacted-refused-case',
      stepModel: {
        ...sample.stepModel,
        steps: sample.stepModel.steps.map((step, index) =>
          index === 0
            ? {
                ...step,
                evidence: [
                  {
                    id: 'ev:refused',
                    source: 'span',
                    sourceRef: 'span:1',
                    summary: 'Refused marker present',
                    matchedFields: [
                      {
                        key: 'authorization',
                        state: 'redacted_refused',
                        display: '[refused]',
                      },
                    ],
                  },
                ],
              }
            : step,
        ),
      },
    };

    expect(() => srv.registerCase(refusedMarkerCase)).toThrow(
      /redacted_refused/i,
    );
  });

  it('emits zero raw PII strings across all built-in workbench JSON endpoints', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const cases = await createBuiltinCases();
    for (const item of cases) {
      const caseRes = await fetch(
        `${base}/api/cases/${encodeURIComponent(item.id)}`,
      );
      expect(caseRes.status).toBe(200);
      const rawJson = await caseRes.text();

      for (const marker of FORBIDDEN_RAW_PII_MARKERS) {
        expect(rawJson).not.toContain(marker);
      }

      const firstStep = item.stepModel.steps[0]!;
      const explainRes = await fetch(
        `${base}/api/explain?caseId=${encodeURIComponent(item.id)}&stepId=${encodeURIComponent(firstStep.stepId)}`,
      );
      expect(explainRes.status).toBe(200);
      const explainText = await explainRes.text();
      for (const marker of FORBIDDEN_RAW_PII_MARKERS) {
        expect(explainText).not.toContain(marker);
      }
    }
  });

  it('enforces deny-by-default DEFAULT_SAFE_ALLOWLIST and strict masked/absent placeholders on case registration', async () => {
    const srv = await bootServer();
    const cases = await createBuiltinCases();
    const sample = cases[0]!;

    const withField = (
      id: string,
      field: {
        key: string;
        state: 'allowed' | 'masked' | 'absent' | 'redacted_refused';
        display: string;
      },
    ): WorkbenchCase => ({
      ...sample,
      id,
      stepModel: {
        ...sample.stepModel,
        steps: sample.stepModel.steps.map((step, index) =>
          index === 0
            ? {
                ...step,
                evidence: [
                  {
                    id: `ev:${id}`,
                    source: 'span',
                    sourceRef: 'span:1',
                    summary: 'Test field admission',
                    matchedFields: [field],
                  },
                ],
              }
            : step,
        ),
      },
    });

    // Rejects arbitrary non-allowlisted key with state: 'allowed'
    expect(() =>
      srv.registerCase(
        withField('non-allowlisted-key-case', {
          key: 'custom.user_phone',
          state: 'allowed',
          display: '+1-555-0100',
        }),
      ),
    ).toThrow(/DEFAULT_SAFE_ALLOWLIST/i);

    // Rejects non-placeholder display on state: 'masked'
    expect(() =>
      srv.registerCase(
        withField('unsafe-masked-display-case', {
          key: 'user.email',
          state: 'masked',
          display: 'alice@example.com',
        }),
      ),
    ).toThrow(/unsafe display/i);

    expect(() =>
      srv.registerCase(
        withField('unsafe-masked-colon-display-case', {
          key: 'user.email',
          state: 'masked',
          display: '[masked:alice@example.com]',
        }),
      ),
    ).toThrow(/unsafe display/i);

    // Rejects non-[absent] display on state: 'absent' in evidence
    expect(() =>
      srv.registerCase(
        withField('unsafe-absent-display-case', {
          key: 'user.email',
          state: 'absent',
          display: 'leaked-value',
        }),
      ),
    ).toThrow(/\[absent\]/i);

    expect(() =>
      srv.registerCase(
        withField('empty-absent-evidence-case', {
          key: 'user.email',
          state: 'absent',
          display: '',
        }),
      ),
    ).toThrow(/\[absent\]/i);

    // Accepts strictly valid allowlisted, masked, and [absent] fields
    expect(() =>
      srv.registerCase(
        withField('valid-allowlisted-case', {
          key: 'http.method',
          state: 'allowed',
          display: 'POST',
        }),
      ),
    ).not.toThrow();

    expect(() =>
      srv.registerCase(
        withField('valid-masked-case', {
          key: 'user.email',
          state: 'masked',
          display: '[masked:len=17]',
        }),
      ),
    ).not.toThrow();

    expect(() =>
      srv.registerCase(
        withField('valid-absent-case', {
          key: 'user.email',
          state: 'absent',
          display: '[absent]',
        }),
      ),
    ).not.toThrow();
  });
});
