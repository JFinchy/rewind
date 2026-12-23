import { afterEach, describe, expect, it } from 'vitest';
import { createBuiltinCases, type WorkbenchCase } from '@rewind/ui-workbench';
import { createMcpServer, type McpServer } from '../index.js';

const TOKEN = 'test-token-0123456789abcdef';
const servers: McpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function fork(source: WorkbenchCase['source'], overrides: Record<string, boolean>) {
  const sample = (await createBuiltinCases()).find((c) => c.id === 'repo-b-memory-route')!;
  const server = createMcpServer({ authToken: TOKEN, cases: [{ ...sample, source }] });
  servers.push(server);
  return server.handleJsonRpc(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'step_through',
        arguments: { caseId: sample.id, sandboxFlagOverrides: overrides },
      },
    },
    { authorizationHeader: `Bearer ${TOKEN}` },
  );
}

describe('flag overrides run against mock stacks only', () => {
  it('forks a built-in sample', async () => {
    const res = await fork('builtin_sample', { localModeOnly: false });
    expect(JSON.stringify(res)).toContain('sandbox_mock');
  });

  it.each(['imported_capture', 'live_otel', 'real_codemap'] as const)(
    'refuses a %s case',
    async (source) => {
      for (const overrides of [{ localModeOnly: false }, {}]) {
        const text = JSON.stringify(await fork(source, overrides));
        expect(text).toContain('-32003');
        expect(text).not.toContain('sandbox_mock');
      }
    },
  );
});
