import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertNoTimestampsInCodeMap,
  validateCodeMap,
} from '@rewind/core-model';
import { createTypeScriptAdapter } from '@rewind/adapter-typescript';
import { buildCodeMap } from '../builder.js';

const PORTFOLIO_PATH = process.env['REWIND_PORTFOLIO_REPO'] ?? '';
const PORTFOLIO_REF = '03954ff';

const BETTER_ENG_PATH = process.env['REWIND_BETTER_ENG_REPO'] ?? '';
const BETTER_ENG_REF = 'effb09f';

function runGit(repoPath: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
  }).trim();
}

function writeRepoFile(
  repoPath: string,
  relPath: string,
  content: string,
): void {
  const fullPath = path.join(repoPath, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function assertGraphIntegrity(
  nodes: readonly { readonly id: string; readonly childrenIds: readonly string[] }[],
  edges: readonly { readonly sourceNodeId: string }[],
): void {
  const nodeIds = new Set(nodes.map((n) => n.id));
  for (const node of nodes) {
    for (const childId of node.childrenIds) {
      expect(nodeIds.has(childId)).toBe(true);
    }
  }
  for (const edge of edges) {
    expect(nodeIds.has(edge.sourceNodeId)).toBe(true);
  }
}

describe('map-builder determinism', () => {
  it('produces byte-identical CodeMap JSON for a synthetic multi-pattern repo', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-synth-repo-'));
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-cache-'));

    try {
      runGit(tmpRepo, ['init', '-b', 'main']);
      runGit(tmpRepo, ['config', 'user.email', 'test@rewind.local']);
      runGit(tmpRepo, ['config', 'user.name', 'Rewind Test']);

      writeRepoFile(
        tmpRepo,
        'tsconfig.json',
        `{
  // JSONC comment with path alias
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@/*": ["./src/*"],
    },
  },
}
`,
      );

      writeRepoFile(
        tmpRepo,
        'src/lib/helpers.ts',
        [
          'export class ValidationError extends Error {}',
          '',
          'export async function persistAndNotify(userId: string, dynamicEndpoint: string) {',
          '  if (process.env.ENABLE_AUDIT_LOG === "1") {',
          '    console.info("Auditing write");',
          '  }',
          '  const row = db.prepare("INSERT INTO events (user_id) VALUES (?)").run(userId);',
          '  await fetch("https://api.example.com/events");',
          '  await fetch(dynamicEndpoint);',
          '  if (!row) {',
          '    throw new ValidationError("Insert failed");',
          '  }',
          '  return row;',
          '}',
          '',
        ].join('\r\n'),
      );

      writeRepoFile(
        tmpRepo,
        'src/app/actions/submit.ts',
        [
          "'use server';",
          "import { persistAndNotify } from '@/lib/helpers';",
          '',
          'export async function submitOrder(userId: string, endpoint: string) {',
          '  if (!userId) {',
          '    throw new Error("Missing userId");',
          '  }',
          '  return await persistAndNotify(userId, endpoint);',
          '}',
          '',
        ].join('\n'),
      );

      writeRepoFile(
        tmpRepo,
        'src/app/page.tsx',
        `export default function HomePage() {
  const showBanner = isFeatureEnabled('new_banner');
  return showBanner ? 'banner' : 'plain';
}
`,
      );

      writeRepoFile(
        tmpRepo,
        'src/server/routes.ts',
        `export function registerRoutes(app: any) {
  app.get('/health', (_req: any, res: any) => {
    console.log('healthy');
    res.json({ ok: true });
  });
}
`,
      );

      writeRepoFile(
        tmpRepo,
        'src/graphql/resolvers.ts',
        `export const userResolvers = {
  Query: {
    users: async () => {
      return await prisma.user.findMany();
    },
  },
  Mutation: {
    createUser: async (_parent: unknown, args: { name: string }) => {
      console.warn('Creating user');
      return args.name;
    },
  },
};
`,
      );

      writeRepoFile(
        tmpRepo,
        'src/ui/App.tsx',
        `declare function invoke<T>(cmd: string, args?: unknown): Promise<T>;
export function App({ dynamicCmd }: { dynamicCmd: string }) {
  const runDynamic = () => invoke(dynamicCmd);
  return (
    <div>
      <button onClick={() => invoke('greet_user', { name: 'Ada' })}>Greet</button>
      <button onClick={runDynamic}>Dynamic</button>
    </div>
  );
}
`,
      );

      runGit(tmpRepo, ['add', '.']);
      runGit(tmpRepo, ['commit', '-m', 'Initial synthetic fixture']);

      const adapter = createTypeScriptAdapter();
      const first = await buildCodeMap({
        repoPath: tmpRepo,
        ref: 'HEAD',
        appId: 'synthetic-app',
        adapters: [adapter],
        cacheDir,
      });
      const second = await buildCodeMap({
        repoPath: tmpRepo,
        ref: 'HEAD',
        appId: 'synthetic-app',
        adapters: [adapter],
      });

      expect(first.canonicalJson).toBe(second.canonicalJson);
      expect(first.map.manifest.contentHash).toBe(second.map.manifest.contentHash);
      expect(validateCodeMap(first.map).ok).toBe(true);
      expect(assertNoTimestampsInCodeMap(first.map)).toEqual([]);
      expect(first.canonicalJson).not.toContain('rewind-archive-');

      expect(first.cachePath).toBeDefined();
      if (first.cachePath !== undefined) {
        expect(fs.readFileSync(first.cachePath, 'utf8')).toBe(
          first.canonicalJson,
        );
      }

      const kinds = new Set(first.map.entryPoints.map((e) => e.kind));
      expect(kinds.has('server_action')).toBe(true);
      expect(kinds.has('http_route')).toBe(true);
      expect(kinds.has('graphql_resolver')).toBe(true);
      expect(kinds.has('ui_trigger')).toBe(true);

      const nodeKinds = new Set(first.map.nodes.map((n) => n.kind));
      expect(nodeKinds.has('entry')).toBe(true);
      expect(nodeKinds.has('service')).toBe(true);
      expect(nodeKinds.has('branch')).toBe(true);
      expect(nodeKinds.has('branch_arm')).toBe(true);
      expect(nodeKinds.has('flag')).toBe(true);
      expect(nodeKinds.has('log')).toBe(true);
      expect(nodeKinds.has('throw')).toBe(true);
      expect(nodeKinds.has('return')).toBe(true);
      expect(nodeKinds.has('call')).toBe(true);
      expect(nodeKinds.has('unresolved')).toBe(true);

      const edgeKinds = new Set(first.map.boundaryEdges.map((e) => e.kind));
      expect(edgeKinds.has('feature_flag')).toBe(true);
      expect(edgeKinds.has('db_query')).toBe(true);
      expect(edgeKinds.has('http_egress')).toBe(true);
      expect(edgeKinds.has('log_call')).toBe(true);
      expect(edgeKinds.has('throw')).toBe(true);
      expect(edgeKinds.has('ipc_invoke')).toBe(true);

      const unresolvedEdges = first.map.boundaryEdges.filter((e) => !e.resolved);
      expect(unresolvedEdges.length).toBeGreaterThanOrEqual(2);

      assertGraphIntegrity(first.map.nodes, first.map.boundaryEdges);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('produces byte-identical CodeMap on portfolio @ 03954ff', async () => {
    if (!fs.existsSync(PORTFOLIO_PATH)) {
      return;
    }

    const adapter = createTypeScriptAdapter();
    const first = await buildCodeMap({
      repoPath: PORTFOLIO_PATH,
      ref: PORTFOLIO_REF,
      appId: 'portfolio',
      adapters: [adapter],
    });
    const second = await buildCodeMap({
      repoPath: PORTFOLIO_PATH,
      ref: PORTFOLIO_REF,
      appId: 'portfolio',
      adapters: [adapter],
    });

    expect(first.canonicalJson).toBe(second.canonicalJson);
    expect(validateCodeMap(first.map).ok).toBe(true);
    expect(assertNoTimestampsInCodeMap(first.map)).toEqual([]);
    assertGraphIntegrity(first.map.nodes, first.map.boundaryEdges);

    const sendMessageEntry = first.map.entryPoints.find(
      (ep) => ep.kind === 'server_action' && ep.symbol === 'sendMessage',
    );
    expect(sendMessageEntry).toBeDefined();

    const pageRoute = first.map.entryPoints.find(
      (ep) =>
        ep.kind === 'http_route' && ep.file.endsWith('app/page.tsx'),
    );
    expect(pageRoute).toBeDefined();

    const branches = first.map.nodes.filter((n) => n.kind === 'branch');
    expect(branches.length).toBeGreaterThan(0);

    const resendEgress = first.map.boundaryEdges.find(
      (e) =>
        e.kind === 'http_egress' && e.target.includes('resend.emails.send'),
    );
    expect(resendEgress).toBeDefined();

    const logCalls = first.map.boundaryEdges.filter(
      (e) => e.kind === 'log_call' && e.target.startsWith('console.'),
    );
    expect(logCalls.length).toBeGreaterThan(0);
  });

  it('produces byte-identical CodeMap on better-eng @ effb09f', async () => {
    if (!fs.existsSync(BETTER_ENG_PATH)) {
      return;
    }

    const adapter = createTypeScriptAdapter();
    const first = await buildCodeMap({
      repoPath: BETTER_ENG_PATH,
      ref: BETTER_ENG_REF,
      appId: 'better-eng',
      adapters: [adapter],
    });
    const second = await buildCodeMap({
      repoPath: BETTER_ENG_PATH,
      ref: BETTER_ENG_REF,
      appId: 'better-eng',
      adapters: [adapter],
    });

    expect(first.canonicalJson).toBe(second.canonicalJson);
    expect(validateCodeMap(first.map).ok).toBe(true);
    expect(assertNoTimestampsInCodeMap(first.map)).toEqual([]);
    assertGraphIntegrity(first.map.nodes, first.map.boundaryEdges);

    const httpRoutes = first.map.entryPoints.filter(
      (ep) => ep.kind === 'http_route',
    );
    expect(httpRoutes.length).toBeGreaterThanOrEqual(15);

    expect(httpRoutes.some((ep) => ep.label === 'GET /healthz')).toBe(true);
    expect(httpRoutes.some((ep) => ep.label === 'GET /api/jobs')).toBe(true);

    expect(first.map.nodes.some((n) => n.kind === 'branch')).toBe(true);
    expect(
      first.map.boundaryEdges.some((e) => e.kind === 'feature_flag'),
    ).toBe(true);
    expect(first.map.boundaryEdges.some((e) => e.kind === 'db_query')).toBe(
      true,
    );
    expect(first.map.boundaryEdges.some((e) => e.kind === 'log_call')).toBe(
      true,
    );
    expect(first.map.boundaryEdges.some((e) => e.kind === 'throw')).toBe(true);
  });
});
