import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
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

  it('rejects non-loopback host binding and invalid tempo/loki/jaeger URLs', () => {
    expect(() => createWorkbenchServer({ host: '0.0.0.0', port: 0 })).toThrow(
      /loopback/i,
    );
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, tempoUrl: 'ftp://localhost:3200' }),
    ).toThrow(/--tempo/i);
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, lokiUrl: 'not-a-valid-url' }),
    ).toThrow(/--loki/i);
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, jaegerUrl: 'ftp://localhost:16686' }),
    ).toThrow(/--jaeger/i);
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, jaegerUrl: 'not-a-valid-url' }),
    ).toThrow(/--jaeger/i);
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, tempoUrl: 'http://127.0.0.1:3200?token=abc' }),
    ).toThrow(/credentials, query strings, and fragments/i);
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, tempoUrl: 'http://user:pass@127.0.0.1:3200' }),
    ).toThrow(/credentials, query strings, and fragments/i);
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, jaegerUrl: 'http://127.0.0.1:16686?foo=bar' }),
    ).toThrow(/credentials, query strings, and fragments/i);
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, jaegerUrl: 'http://user:pass@127.0.0.1:16686' }),
    ).toThrow(/credentials, query strings, and fragments/i);
    expect(() =>
      createWorkbenchServer({ host: '127.0.0.1', port: 0, jaegerUrl: 'http://127.0.0.1:16686#frag' }),
    ).toThrow(/credentials, query strings, and fragments/i);
  });

  it('resolves a live trace via a mock Jaeger HTTP server when jaegerUrl is configured', async () => {
    const liveTraceId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const cases = await createBuiltinCases();
    const templateCase = cases[0]!;
    let requestedPath = '';

    const mockJaeger = http.createServer((req, res) => {
      requestedPath = req.url ?? '';
      if (requestedPath === `/api/traces/${liveTraceId}`) {
        const body = JSON.stringify({
          data: [
            {
              traceID: liveTraceId,
              spans: [
                {
                  traceID: liveTraceId,
                  spanID: '1122334455667788',
                  operationName: 'action.entry',
                  references: [],
                  startTime: 1700000000000000,
                  duration: 25000,
                  tags: [
                    { key: 'code.function', type: 'string', value: 'sendMessage' },
                    { key: 'commit.sha', type: 'string', value: templateCase.commitSha },
                    { key: 'email', type: 'string', value: 'secret-user@example.com' },
                  ],
                  logs: [],
                  processID: 'p1',
                },
              ],
              processes: {
                p1: {
                  serviceName: 'repo-a-web',
                  tags: [],
                },
              },
            },
          ],
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errors: [{ code: 404, msg: 'trace not found' }] }));
    });

    await new Promise<void>((resolve) => {
      mockJaeger.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const addr = mockJaeger.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      const srv = createWorkbenchServer({
        host: '127.0.0.1',
        port: 0,
        jaegerUrl: `http://127.0.0.1:${String(port)}`,
      });
      await srv.start();
      activeServers.push(srv);

      const lookupRes = await fetch(
        `${srv.url()}/api/trace/lookup?id=${encodeURIComponent(liveTraceId)}`,
      );
      expect(lookupRes.status).toBe(200);
      expect(requestedPath).toBe(`/api/traces/${liveTraceId}`);

      const payload = (await lookupRes.json()) as {
        case: WorkbenchCase;
        matchedBy: string;
      };
      expect(payload.matchedBy).toBe('live_otel');
      expect(payload.case.source).toBe('live_otel');
      expect(payload.case.traceId).toBe(liveTraceId);
      expect(JSON.stringify(payload.case)).not.toContain('secret-user@example.com');
    } finally {
      await new Promise<void>((resolve) => {
        mockJaeger.close(() => resolve());
      });
    }
  });

  it('builds a real read-only WorkbenchCase from a synthetic Go git repo (gin + net/http)', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-go-repo-'));
    try {
      fs.writeFileSync(
        path.join(tmpRepo, 'go.mod'),
        'module example.com/orders\n\ngo 1.22\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRepo, 'main.go'),
        [
          'package main',
          '',
          'import (',
          '\t"log/slog"',
          '\t"net/http"',
          ')',
          '',
          'func handleHealth(w http.ResponseWriter, r *http.Request) {',
          '\tif r.Method == http.MethodGet {',
          '\t\tslog.Info("health.ok")',
          '\t\tw.WriteHeader(http.StatusOK)',
          '\t} else {',
          '\t\tw.WriteHeader(http.StatusMethodNotAllowed)',
          '\t}',
          '}',
          '',
          'func registerRoutes(r interface{ GET(string, func(any)) }) {',
          '\tr.GET("/api/orders", func(c any) {',
          '\t\tslog.Info("orders.list")',
          '\t})',
          '\thttp.HandleFunc("/healthz", handleHealth)',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );

      execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Rewind Test'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.email', 'rewind-test@example.invalid'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });
      execFileSync('git', ['add', '.'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'feat: initial Go HTTP routes'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });

      const goCase = await buildCaseFromGitRepo({
        repoPath: tmpRepo,
        ref: 'HEAD',
        appId: 'orders-go',
      });

      expect(goCase.source).toBe('real_codemap');
      expect(goCase.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(goCase.codeMap.entryPoints.length).toBeGreaterThanOrEqual(1);
      expect(goCase.codeMap.nodes.length).toBeGreaterThanOrEqual(1);
      expect(goCase.stepModel.steps.length).toBeGreaterThanOrEqual(1);
      expect(goCase.historyLedger.entries.length).toBe(1);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('returns 400 Bad Request for malformed request URLs instead of throwing 500', async () => {
    const srv = await bootServer();
    const addr = srv.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: 'http://[::1/bad',
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });

    expect(status).toBe(400);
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

  it('does not collide in /api/explain when two nodes share identical astHash at distinct locations', async () => {
    const cases = await createBuiltinCases();
    const baseCase = cases[0]!;
    const sharedAstHash = 'identical-ast-hash-0001';
    const nodeA = {
      ...baseCase.codeMap.nodes[0]!,
      id: 'node-dup-a',
      symbol: 'validateInput',
      astHash: sharedAstHash,
      location: { file: 'src/a.ts', line: 12 },
    };
    const nodeB = {
      ...baseCase.codeMap.nodes[0]!,
      id: 'node-dup-b',
      symbol: 'validateInput',
      astHash: sharedAstHash,
      location: { file: 'src/b.ts', line: 48 },
    };
    const customCase: WorkbenchCase = {
      ...baseCase,
      id: 'explain-distinct-loc-case',
      codeMap: {
        ...baseCase.codeMap,
        nodes: [nodeA, nodeB, ...baseCase.codeMap.nodes.slice(1)],
      },
      historyLedger: {
        ...baseCase.historyLedger,
        tierCounts: {
          changedPath: 0,
          editedLogic: 2,
          outsidePath: 0,
        },
        entries: [
          {
            commitSha: '1111111111111111111111111111111111111111',
            parentSha: null,
            isMergeCommit: false,
            authorDateIso: '2026-12-20T00:00:00Z',
            title: 'Touch src/a.ts validation',
            prWhy: 'Added strict guard in a.ts',
            tier: 'edited_logic',
            touchedFiles: ['src/a.ts'],
            touchedNodeIds: ['node-dup-a'],
            addedBranches: 1,
            removedBranches: 0,
            addedBoundaryEdges: 0,
            removedBoundaryEdges: 0,
          },
          {
            commitSha: '2222222222222222222222222222222222222222',
            parentSha: null,
            isMergeCommit: false,
            authorDateIso: '2026-12-20T00:01:00Z',
            title: 'Touch src/b.ts validation',
            prWhy: 'Added strict guard in b.ts',
            tier: 'edited_logic',
            touchedFiles: ['src/b.ts'],
            touchedNodeIds: ['node-dup-b'],
            addedBranches: 1,
            removedBranches: 0,
            addedBoundaryEdges: 0,
            removedBoundaryEdges: 0,
          },
        ],
      },
    };

    const srv = createWorkbenchServer({
      host: '127.0.0.1',
      port: 0,
      initialCases: [customCase],
    });
    await srv.start();
    activeServers.push(srv);
    const base = srv.url();

    const resA = await fetch(
      `${base}/api/explain?caseId=${encodeURIComponent(customCase.id)}&nodeId=${encodeURIComponent(nodeA.id)}`,
    );
    expect(resA.status).toBe(200);
    const expA = (await resA.json()) as ExplainResult;
    expect(expA.explanation.location).toBe('src/a.ts:12');
    expect(expA.explanation.historyWhy).toContain('Added strict guard in a.ts');
    expect(expA.explanation.cacheKey).toBe(`${sharedAstHash}:${customCase.commitSha}`);

    const resB = await fetch(
      `${base}/api/explain?caseId=${encodeURIComponent(customCase.id)}&nodeId=${encodeURIComponent(nodeB.id)}`,
    );
    expect(resB.status).toBe(200);
    const expB = (await resB.json()) as ExplainResult;
    expect(expB.cached).toBe(false);
    expect(expB.explanation.location).toBe('src/b.ts:48');
    expect(expB.explanation.historyWhy).toContain('Added strict guard in b.ts');
    expect(expB.explanation.cacheKey).toBe(`${sharedAstHash}:${customCase.commitSha}`);
  });

  const REPO_A = process.env['REWIND_REPO_A'] ?? '';
  it.skipIf(REPO_A.length === 0 || !fs.existsSync(REPO_A))(
    'builds a real read-only WorkbenchCase from repo-a @ 03954ff via git archive',
    async () => {
      const realCase = await buildCaseFromGitRepo({
        repoPath: REPO_A,
        ref: '03954ff',
        appId: 'repo-a',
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

  it('rejects DNS-rebinding Host headers and non-loopback Origin headers with 403 while allowing loopback variants', async () => {
    const srv = await bootServer();
    const addr = srv.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

    async function sendRawRequest(
      headers: Record<string, string | undefined>,
    ): Promise<number> {
      return await new Promise<number>((resolve, reject) => {
        const cleanHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(headers)) {
          if (v !== undefined) {
            cleanHeaders[k] = v;
          }
        }
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            method: 'GET',
            path: '/api/health',
            headers: cleanHeaders,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
    }

    async function sendRawTcpHttp(requestLine: string, rawHeaders: string): Promise<number> {
      return await new Promise<number>((resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port }, () => {
          socket.write(`${requestLine}\r\n${rawHeaders}Connection: close\r\n\r\n`);
        });
        let rawResponse = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          rawResponse += chunk;
        });
        socket.on('end', () => {
          const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(rawResponse);
          resolve(match !== null ? Number(match[1]) : 0);
        });
        socket.on('error', reject);
      });
    }

    // Test invalid, mismatched, empty, and completely missing Host headers
    expect(await sendRawRequest({ Host: `evil.example:${String(port)}` })).toBe(403);
    expect(await sendRawRequest({ Host: `localhost.evil.com:${String(port)}` })).toBe(403);
    expect(await sendRawRequest({ Host: '127.0.0.1:9999' })).toBe(403);
    expect(await sendRawRequest({ Host: '127.0.0.1' })).toBe(403);
    expect(await sendRawTcpHttp('GET /api/health HTTP/1.0', '')).toBe(403);
    expect(await sendRawTcpHttp('GET /api/health HTTP/1.1', 'Host: \r\n')).toBe(403);

    // Valid loopback Host headers matching bound port
    expect(await sendRawRequest({ Host: `127.0.0.1:${String(port)}` })).toBe(200);
    expect(await sendRawRequest({ Host: `localhost:${String(port)}` })).toBe(200);
    expect(await sendRawRequest({ Host: `[::1]:${String(port)}` })).toBe(200);

    // Non-loopback or non-http(s) Origin headers rejected with 403
    expect(
      await sendRawRequest({
        Host: `127.0.0.1:${String(port)}`,
        Origin: 'https://evil.example',
      }),
    ).toBe(403);
    expect(
      await sendRawRequest({
        Host: `127.0.0.1:${String(port)}`,
        Origin: 'null',
      }),
    ).toBe(403);
    expect(
      await sendRawRequest({
        Host: `127.0.0.1:${String(port)}`,
        Origin: `ftp://127.0.0.1:${String(port)}`,
      }),
    ).toBe(403);

    // Loopback Origin headers accepted
    expect(
      await sendRawRequest({
        Host: `127.0.0.1:${String(port)}`,
        Origin: `http://localhost:${String(port)}`,
      }),
    ).toBe(200);
    expect(
      await sendRawRequest({
        Host: `127.0.0.1:${String(port)}`,
        Origin: `https://[::1]:${String(port)}`,
      }),
    ).toBe(200);
  });

  it('serves [hidden] { display: none !important; } in styles.css so flex panels collapse properly', async () => {
    const srv = await bootServer();
    const cssRes = await fetch(`${srv.url()}/styles.css`);
    expect(cssRes.status).toBe(200);
    const cssText = await cssRes.text();
    expect(cssText).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  });

  it('discovers Playwright assets for any appId in buildCaseFromGitRepo (not hardcoded to repo-a)', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-pw-generic-'));
    try {
      fs.mkdirSync(path.join(tmpRepo, 'src', 'actions'), { recursive: true });
      fs.mkdirSync(path.join(tmpRepo, 'tests'), { recursive: true });
      fs.mkdirSync(path.join(tmpRepo, 'captures'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRepo, 'package.json'),
        JSON.stringify({ name: 'custom-app', version: '1.0.0' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRepo, 'src', 'actions', 'submitOrder.ts'),
        "'use server';\n\nexport async function submitOrder() {\n  return { ok: true };\n}\n",
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRepo, 'tests', 'order.spec.ts'),
        'import { test } from "@playwright/test"; test("order", async () => {});\n',
        'utf8',
      );
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      fs.writeFileSync(path.join(tmpRepo, 'captures', 'order-after.png'), tinyPng);

      execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Rewind Test'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.email', 'rewind-test@example.invalid'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });
      execFileSync('git', ['add', '.'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'feat: custom app with playwright capture'], {
        cwd: tmpRepo,
        stdio: 'ignore',
      });

      const customCase = await buildCaseFromGitRepo({
        repoPath: tmpRepo,
        ref: 'HEAD',
        appId: 'custom-orders-app',
      });

      expect(customCase.visualStage.uiFrames.length).toBe(1);
      expect(customCase.visualStage.uiFrames[0]?.screenshotRef).toBe(
        'captures/order-after.png',
      );
      expect(Object.keys(customCase.stepFrameBindings).length).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('builds live trace operationFields referencing actual live hops and surfaces commit mismatches', async () => {
    const liveTraceId = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
    const mismatchedCommit = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

    const mockJaeger = http.createServer((req, res) => {
      if (req.url === `/api/traces/${liveTraceId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                traceID: liveTraceId,
                spans: [
                  {
                    traceID: liveTraceId,
                    spanID: 'aaaa111122223333',
                    operationName: 'action.entry',
                    references: [],
                    startTime: 1700000000000000,
                    duration: 15000,
                    tags: [
                      { key: 'code.function', type: 'string', value: 'sendMessage' },
                      { key: 'commit.sha', type: 'string', value: mismatchedCommit },
                    ],
                    logs: [],
                    processID: 'p1',
                  },
                  {
                    traceID: liveTraceId,
                    spanID: 'bbbb444455556666',
                    operationName: 'email.egress',
                    references: [
                      {
                        refType: 'CHILD_OF',
                        traceID: liveTraceId,
                        spanID: 'aaaa111122223333',
                      },
                    ],
                    startTime: 1700000000005000,
                    duration: 9000,
                    tags: [
                      { key: 'egress.provider', type: 'string', value: 'emails.send' },
                    ],
                    logs: [],
                    processID: 'p1',
                  },
                ],
                processes: {
                  p1: { serviceName: 'repo-a-web', tags: [] },
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });

    await new Promise<void>((resolve) => {
      mockJaeger.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const addr = mockJaeger.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      const srv = createWorkbenchServer({
        host: '127.0.0.1',
        port: 0,
        jaegerUrl: `http://127.0.0.1:${String(port)}`,
      });
      await srv.start();
      activeServers.push(srv);

      const lookupRes = await fetch(
        `${srv.url()}/api/trace/lookup?id=${encodeURIComponent(liveTraceId)}`,
      );
      expect(lookupRes.status).toBe(200);
      const payload = (await lookupRes.json()) as {
        case: WorkbenchCase;
        matchedBy: string;
      };

      const liveCase = payload.case;
      const liveHopIds = new Set(liveCase.hops.map((h) => h.id));
      expect(liveHopIds).toEqual(
        new Set(['hop-aaaa111122223333', 'hop-bbbb444455556666']),
      );
      expect(liveCase.operationFields.length).toBeGreaterThanOrEqual(2);
      for (const field of liveCase.operationFields) {
        expect(liveHopIds.has(field.hopId)).toBe(true);
        expect(field.entryPointId).toBe(liveCase.stepModel.entryPointId);
        expect(liveCase.operationText).toContain(field.token);
      }

      expect(liveCase.commitSha).toBe(mismatchedCommit);
      expect(liveCase.statusLabel).toMatch(/commit mismatch/i);
      expect(liveCase.subtitle).toMatch(/commit mismatch/i);
      expect(liveCase.subtitle).toContain(mismatchedCommit.slice(0, 7));
    } finally {
      await new Promise<void>((resolve) => {
        mockJaeger.close(() => resolve());
      });
    }
  });
});
