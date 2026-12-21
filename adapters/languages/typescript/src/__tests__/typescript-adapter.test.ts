import { describe, expect, it } from 'vitest';
import { createImportResolver, createTypeScriptAdapter } from '../index.js';

async function extractFromVirtualFiles(
  fileMap: Readonly<Record<string, string>>,
) {
  const files = Object.keys(fileMap).sort();
  const adapter = createTypeScriptAdapter();
  return await adapter.extract({
    rootDir: '/virtual',
    commitSha: '1111111111111111111111111111111111111111',
    files,
    readFile: (relPath: string): string => {
      const content = fileMap[relPath];
      if (content === undefined) {
        throw new Error(`Missing virtual file: ${relPath}`);
      }
      return content;
    },
  });
}

describe('typescript adapter fixes', () => {
  it('resolves bare specifiers with root baseUrl "." and probes extends .json', () => {
    const files = [
      'tsconfig.base.json',
      'tsconfig.json',
      'apps/web/tsconfig.json',
      'apps/web/src/index.ts',
      'apps/web/zod.ts',
      'src/lib/math.ts',
      'src/entry.ts',
    ];
    const contents: Record<string, string> = {
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
        },
      }),
      'tsconfig.json': JSON.stringify({
        extends: './tsconfig.base',
      }),
      'apps/web/tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
        },
      }),
    };

    const resolver = createImportResolver(
      files,
      (relPath) => contents[relPath] ?? '',
    );

    expect(resolver.resolve('src/entry.ts', 'src/lib/math')).toBe(
      'src/lib/math.ts',
    );
    expect(resolver.resolve('apps/web/src/index.ts', 'zod')).toBeNull();
  });

  it('normalizes CRLF and multiline branch conditions identically', async () => {
    const lfResult = await extractFromVirtualFiles({
      'src/app/actions/check.ts': [
        "'use server';",
        'export async function checkUser(a: boolean, b: boolean) {',
        '  if (a &&\n    b) {',
        '    return 1;',
        '  }',
        '  return 0;',
        '}',
      ].join('\n'),
    });

    const crlfResult = await extractFromVirtualFiles({
      'src/app/actions/check.ts': [
        "'use server';",
        'export async function checkUser(a: boolean, b: boolean) {',
        '  if (a &&\r\n    b) {',
        '    return 1;',
        '  }',
        '  return 0;',
        '}',
      ].join('\r\n'),
    });

    const lfBranch = lfResult.nodes.find((n) => n.kind === 'branch');
    const crlfBranch = crlfResult.nodes.find((n) => n.kind === 'branch');
    expect(lfBranch?.condition).toBe('a && b');
    expect(crlfBranch?.condition).toBe('a && b');
  });

  it('derives non-greedy App Router paths when /app appears inside route segments', async () => {
    const result = await extractFromVirtualFiles({
      'src/app/api/app/status/route.ts': [
        'export async function GET() {',
        "  return new Response('ok');",
        '}',
      ].join('\n'),
    });

    const routeEp = result.entryPoints.find((ep) => ep.kind === 'http_route');
    expect(routeEp?.label).toBe('GET /api/app/status');
  });

  it('marks dynamic Firestore/SQLite targets unresolved and ignores localModeOnly property names', async () => {
    const result = await extractFromVirtualFiles({
      'src/app/actions/db.ts': [
        "'use server';",
        'declare const db: unknown;',
        'declare function collection(db: unknown, name: string): unknown;',
        'declare function doc(db: unknown, path: string): unknown;',
        'declare const sqlite: { exec(sql: string): void };',
        'export async function runDynamicDb(colName: string, docPath: string, sqlQuery: string) {',
        '  const cfg = { localModeOnly: false };',
        '  collection(db, colName);',
        '  doc(db, docPath);',
        '  sqlite.exec(sqlQuery);',
        '  return cfg;',
        '}',
      ].join('\n'),
    });

    const dbEdges = result.boundaryEdges.filter((e) => e.kind === 'db_query');
    expect(dbEdges).toHaveLength(3);
    for (const edge of dbEdges) {
      expect(edge.staticKey).toBeNull();
      expect(edge.resolved).toBe(false);
      expect(edge.unresolvedReason).toBe('Dynamic database target');
    }

    const flagEdges = result.boundaryEdges.filter(
      (e) => e.kind === 'feature_flag',
    );
    expect(flagEdges).toHaveLength(0);
  });
});
