import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkbenchServer } from '@rewind/ui-workbench';
import { createGitHubDeploysAdapter } from '../../../../adapters/deploys/github/src/index.js';
import { domainPack } from '../../../../adapters/domain/example-bookshop/src/index.js';
import { createPagerDutyIncidentAdapter } from '../../../../adapters/incident/pagerduty/src/index.js';
import { createMcpServer, type McpServer } from '../index.js';
import { parseCliArgs } from '../cli.js';
import { loadInvestigateOptions } from '@rewind/ui-workbench';

const TOKEN = 'synthetic-mcp-token-0001';
const CREDENTIAL = 'synthetic-token-not-real';
const EMAIL = 'ada.reader@example.com';
const GIFT_CARD = 'GC-1234-5678';
const ID = 'PFAKE0001';
const PERSONAL =
  /ada\.reader|Ada Lovelace|GC-1234|CUS-0001|synthetic-token|synthetic-mcp|\[masked\]|"state":\\?"masked/;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function mockJson(body: (url: URL) => unknown): Promise<string> {
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body(new URL(req.url!, 'http://x'))));
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  cleanups.push(() => mock.close());
  return `http://127.0.0.1:${String((mock.address() as { port: number }).port)}`;
}

const free = `Ada Lovelace (${EMAIL}, ${GIFT_CARD}) cannot check out`;

async function boot(withSources = true): Promise<{ mcp: McpServer; logFile: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-mcp-investigate-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'audit.jsonl');
  const incidentUrl = await mockJson((url) => {
    if (url.pathname.endsWith('/alerts')) {
      return { alerts: [{ id: 'QALERT1', status: 'triggered', summary: free, body: { who: free } }] };
    }
    if (url.pathname.endsWith('/log_entries')) return { log_entries: [{ summary: free }] };
    if (url.pathname.endsWith('/related_change_events')) return { change_events: [{ summary: free }] };
    return {
      incident: {
        id: ID,
        title: free,
        status: 'resolved',
        created_at: '2026-01-01T11:00:00Z',
        service: { id: 'PBOOKWEB', summary: free },
      },
    };
  });
  const releaseUrl = await mockJson((url) =>
    url.pathname.endsWith('/statuses')
      ? [{ state: 'success', created_at: '2026-01-01T10:00:00Z' }]
      : [{ id: 7, sha: 'a'.repeat(40), created_at: '2026-01-01T09:50:00Z', description: free }],
  );
  const workbench = createWorkbenchServer({
    domainPack,
    incidentAdapter: createPagerDutyIncidentAdapter({
      token: CREDENTIAL,
      incidentHost: 'example.pagerduty.com',
      apiBaseUrl: incidentUrl,
    }),
    deploysAdapter: createGitHubDeploysAdapter({ apiBaseUrl: releaseUrl }),
  });
  await workbench.investigator.load();
  const mcp = createMcpServer({
    authToken: TOKEN,
    auditLogPath: logFile,
    ...(withSources ? { investigator: workbench.investigator } : {}),
  });
  return { mcp, logFile };
}

async function call(mcp: McpServer, name: string, args: unknown, token: string | undefined = TOKEN) {
  const response = await mcp.handleJsonRpc(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    token === undefined ? {} : { token },
  );
  const text = JSON.stringify(response);
  const result = response !== null && 'result' in response ? response.result : undefined;
  const output = result
    ? JSON.parse((result as { content: { text: string }[] }).content[0]!.text)
    : undefined;
  return { text, output };
}

describe('MCP investigation tools', () => {
  it('lists them and keeps the token gate', async () => {
    const { mcp } = await boot();
    const list = JSON.stringify(await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    for (const name of ['lookup_subject', 'incident_triage', 'verdict']) {
      expect(list).toContain(name);
      const denied = await call(mcp, name, { identifier: EMAIL }, 'wrong-token-000000000');
      expect(denied.text).toContain('Unauthorized');
      expect(denied.text).not.toMatch(PERSONAL);
    }
    expect(JSON.stringify(mcp.getAuditRecords())).not.toMatch(PERSONAL);
  });

  it('answers without echoing or auditing any identifier', async () => {
    const { mcp, logFile } = await boot();
    const subject = await call(mcp, 'lookup_subject', { identifier: EMAIL });
    expect(subject.output.resolution.status).toBe('found');
    expect(subject.output.resolution.subjects[0].ref).toBeDefined();
    const card = await call(mcp, 'lookup_subject', { identifier: GIFT_CARD });
    expect(card.output.resolution.status).toBe('unsupported');

    const triage = await call(mcp, 'incident_triage', {
      url: `https://example.pagerduty.com/incidents/${ID}`,
    });
    expect(triage.output).toMatchObject({
      status: 'found',
      incidentId: ID,
      counts: { alerts: 1, timeline: 1, changes: 1 },
    });
    expect(triage.output.incident).toBeUndefined();

    const sample = (await call(mcp, 'lookup', {})).output.matches[0].caseId;
    const judged = await call(mcp, 'verdict', { caseId: sample });
    expect(judged.output).toMatchObject({ status: 'ok', review: { computed: { category: 'cant_tell' } } });

    const errors = [
      await call(mcp, 'lookup_subject', { identifier: EMAIL, kind: EMAIL }),
      await call(mcp, 'lookup_subject', { [EMAIL]: EMAIL }),
      await call(mcp, 'incident_triage', { url: `https://evil.example/${EMAIL}` }),
      await call(mcp, 'verdict', { caseId: EMAIL }),
      await call(mcp, 'verdict', { traceId: GIFT_CARD }),
      await call(mcp, 'verdict', { caseId: EMAIL, traceId: EMAIL }),
      await call(mcp, 'step_through', { caseId: EMAIL }),
      await call(mcp, 'history_digest', { caseId: GIFT_CARD }),
    ];
    for (const answer of [subject, card, triage, judged, ...errors]) {
      expect(answer.text).not.toMatch(PERSONAL);
    }
    const audit = fs.readFileSync(logFile, 'utf8');
    expect(audit).not.toMatch(PERSONAL);
    expect(audit).not.toContain('evil.example');
    expect(audit).toContain(`"incidentId":"${ID}"`);
    expect(audit).toContain('"toolName":"verdict"');
  });

  it('says unsupported without sources', async () => {
    const { mcp } = await boot(false);
    const got = await call(mcp, 'lookup_subject', { identifier: EMAIL });
    expect(got.output.status).toBe('unsupported');
    expect(got.text).not.toMatch(PERSONAL);
  });

  it("reads the user's repository when one is named", async () => {
    const flags = parseCliArgs(['--repo', '/tmp/shop', '--ref', 'main', '--app', 'shop']).investigate!;
    const options = await loadInvestigateOptions(flags);
    expect(options.repoConfigs).toEqual([{ repoPath: '/tmp/shop', ref: 'main', appId: 'shop' }]);
    expect(() => parseCliArgs(['--app', 'shop'])).toThrow(/--repo/);
  });

  it('refuses a trace id in the format of a sensitive identifier', async () => {
    const secret = `fe${'0'.repeat(29)}1`;
    const pack = {
      ...domainPack,
      manifest: {
        ...domainPack.manifest,
        identifierKinds: [
          ...domainPack.manifest.identifierKinds,
          { kind: 'member_key', label: 'Member key', sensitive: true, exactPattern: '^fe[0-9a-f]{30}$' },
        ],
      },
    };
    const workbench = createWorkbenchServer({ domainPack: pack });
    await workbench.investigator.load();
    const mcp = createMcpServer({ authToken: TOKEN, investigator: workbench.investigator });
    const got = await call(mcp, 'verdict', { traceId: secret });
    expect(got.text).toContain('-32602');
    expect(got.text).not.toContain(secret);
    expect(JSON.stringify(mcp.getAuditRecords())).not.toContain(secret);
    expect((await workbench.investigator.verdictFor({ traceId: secret })).status).toBe('not_found');
  });

  it('takes source flags only when given', () => {
    expect(parseCliArgs([]).investigate).toBeUndefined();
    expect(parseCliArgs(['--pack', 'p.js', '--otlp', 'a', '--incident-host', 'h']).investigate).toEqual({
      pack: 'p.js',
      otlp: ['a'],
      incidentHost: 'h',
    });
  });
});
