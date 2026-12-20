import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCaseFromGitRepo,
  createBuiltinCases,
  createWorkbenchServer,
  type ExplainResult,
  type WorkbenchCase,
  type WorkbenchCaseSummary,
  type WorkbenchServer,
} from '../index.js';

describe('ui-workbench server & code-only explain', () => {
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

  it('rejects non-loopback host binding', () => {
    expect(() => createWorkbenchServer({ host: '0.0.0.0', port: 0 })).toThrow(
      /loopback/i,
    );
  });

  it('serves index.html, styles.css, and ES modules with strict CSP and blocks path traversal', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const htmlRes = await fetch(`${base}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    const html = await htmlRes.text();
    expect(html).toContain('Rewind');
    expect(html).toContain('id="palette-dialog"');
    expect(html).toContain('id="pii-popover"');
    expect(html).toContain('src="/app.js"');

    const cssRes = await fetch(`${base}/styles.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');

    const jsRes = await fetch(`${base}/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toMatch(
      /(?:text|application)\/javascript/,
    );

    const travRes = await fetch(`${base}/../package.json`);
    expect([403, 404]).toContain(travRes.status);
  });

  it('serves health, workbench summary, case details, and trace lookup, and rejects mutations with 405', async () => {
    const srv = await bootServer();
    const base = srv.url();

    const healthRes = await fetch(`${base}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      readOnly: boolean;
      host: string;
      casesCount: number;
    };
    expect(health.ok).toBe(true);
    expect(health.readOnly).toBe(true);
    expect(health.host).toBe('127.0.0.1');
    expect(health.casesCount).toBeGreaterThanOrEqual(2);

    const listRes = await fetch(`${base}/api/workbench`);
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      cases: readonly WorkbenchCaseSummary[];
    };
    expect(listData.cases.length).toBeGreaterThanOrEqual(2);
    const firstId = listData.cases[0]?.id;
    expect(firstId).toBeTruthy();

    const caseRes = await fetch(`${base}/api/cases/${encodeURIComponent(firstId!)}`);
    expect(caseRes.status).toBe(200);
    const caseData = (await caseRes.json()) as { case: WorkbenchCase };
    expect(caseData.case.id).toBe(firstId);
    expect(caseData.case.stepModel.steps.length).toBeGreaterThan(0);
    expect(caseData.case.historyLedger.entries.length).toBeGreaterThan(0);

    const lookupRes = await fetch(
      `${base}/api/trace/lookup?id=${encodeURIComponent(caseData.case.traceId.slice(0, 8))}`,
    );
    expect(lookupRes.status).toBe(200);
    const lookupData = (await lookupRes.json()) as { case: WorkbenchCase };
    expect(lookupData.case.id).toBe(firstId);

    const missingLookup = await fetch(`${base}/api/trace/lookup?id=nonexistent999`);
    expect(missingLookup.status).toBe(404);

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const mutRes = await fetch(`${base}/api/workbench`, { method });
      expect(mutRes.status).toBe(405);
    }
  });

  it('caches code-only AI explanations by (astHash + commitSha) with zero trace bytes read', async () => {
    const srv = await bootServer();
    const base = srv.url();
    const cases = await createBuiltinCases();
    const targetCase = cases[0]!;
    const firstStep = targetCase.stepModel.steps[0]!;

    const url = `${base}/api/explain?caseId=${encodeURIComponent(targetCase.id)}&stepId=${encodeURIComponent(firstStep.stepId)}`;

    const firstRes = await fetch(url);
    expect(firstRes.status).toBe(200);
    const firstJson = (await firstRes.json()) as ExplainResult;
    expect(firstJson.cached).toBe(false);
    expect(firstJson.explanation.provenance).toBe('code_only_static_ast');
    expect(firstJson.explanation.traceBytesRead).toBe(0);
    expect(firstJson.explanation.cacheKey).toBe(
      `${firstJson.explanation.astHash}:${firstJson.explanation.commitSha}`,
    );

    const secondRes = await fetch(url);
    expect(secondRes.status).toBe(200);
    const secondJson = (await secondRes.json()) as ExplainResult;
    expect(secondJson.cached).toBe(true);
    expect(secondJson.explanation).toEqual(firstJson.explanation);
  });

  it.skipIf(!fs.existsSync('/Users/jacobfinch/orca/portfolio'))(
    'builds a real read-only WorkbenchCase from portfolio @ 03954ff via git archive',
    async () => {
      const realCase = await buildCaseFromGitRepo({
        repoPath: '/Users/jacobfinch/orca/portfolio',
        ref: '03954ff',
        appId: 'portfolio',
        entryPointId: 'sendMessage',
      });
      expect(realCase.source).toBe('real_codemap');
      expect(realCase.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(realCase.codeMap.entryPoints.length).toBeGreaterThanOrEqual(1);
      expect(realCase.stepModel.steps.length).toBeGreaterThanOrEqual(1);
      expect(realCase.historyLedger.entries.length).toBeGreaterThanOrEqual(1);
    },
    15000,
  );
});
