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

  it('excludes non-HTTP .send() receivers, walks intra-repo mailer.send() helpers, and keeps resend.emails.send', async () => {
    const result = await extractFromVirtualFiles({
      'src/lib/mailer.ts': [
        'export async function send(to: string) {',
        '  await fetch("https://mail-api.example.com/dispatch");',
        '  return to;',
        '}',
      ].join('\n'),
      'src/routes.ts': [
        "import * as mailer from './lib/mailer';",
        'declare const app: { post(p: string, fn: (ctx: any, ws: any, actor: any) => Promise<void>): void };',
        'declare const resend: { emails: { send(payload: { to: string }): Promise<void> } };',
        'declare const webhook: { send(url: string): Promise<void> };',
        "app.post('/notify', async (ctx: any, ws: any, actor: any) => {",
        '  ctx.res.send({ ok: true });',
        '  ws.send("ping");',
        '  actor.send({ type: "START" });',
        '  await mailer.send("user@example.com");',
        '  await resend.emails.send({ to: "user@example.com" });',
        '  await webhook.send("https://hooks.example.com/event");',
        '});',
      ].join('\n'),
    });

    const httpEdges = result.boundaryEdges.filter((e) => e.kind === 'http_egress');
    const targets = httpEdges.map((e) => e.target);
    expect(targets).not.toContain('ctx.res.send');
    expect(targets).not.toContain('ws.send');
    expect(targets).not.toContain('actor.send');
    expect(targets).not.toContain('mailer.send');
    expect(targets).toContain('https://mail-api.example.com/dispatch');
    expect(targets).toContain('resend.emails.send');
    expect(targets).toContain('webhook.send');
    expect(
      result.nodes.some((n) => n.kind === 'service' && n.symbol === 'send'),
    ).toBe(true);
  });

  it('guards Firestore, IPC invoke, env feature flags, and localModeOnly false positives', async () => {
    const result = await extractFromVirtualFiles({
      'src/plain.ts': [
        "'use server';",
        'declare const lambda: { invoke(args: unknown): Promise<void> };',
        'declare const chain: { invoke(args: unknown): Promise<void> };',
        'declare const fn: { invoke(args: unknown): Promise<void> };',
        'function invoke(name: string) { console.info(name); }',
        'function collection(items: string[], name: string) { return items; }',
        'function updateDoc(docObj: { id: string }) { return docObj; }',
        'export async function runPlain(localModeOnly: boolean) {',
        '  const port = process.env.PORT;',
        '  const nodeEnv = process.env.NODE_ENV;',
        '  const apiKey = process.env.RESEND_API_KEY;',
        '  const viteFlag = import.meta.env.VITE_ENABLE_BETA;',
        '  const shorthand = { localModeOnly };',
        '  localModeOnly = true;',
        '  invoke("local-helper");',
        '  await lambda.invoke({ a: 1 });',
        '  await chain.invoke({ b: 2 });',
        '  await fn.invoke({ c: 3 });',
        '  collection(["a"], "b");',
        '  updateDoc({ id: "1" });',
        '  return { port, nodeEnv, apiKey, viteFlag, shorthand };',
        '}',
      ].join('\n'),
      'src/firestore-real.ts': [
        "'use server';",
        "import { doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc, collection } from 'firebase/firestore';",
        'declare const db: unknown;',
        'export async function runFirestore(dynamicRef: unknown) {',
        '  await getDoc(dynamicRef);',
        '  await setDoc(dynamicRef, {});',
        '  await updateDoc(dynamicRef, {});',
        '  await deleteDoc(dynamicRef);',
        '  await addDoc(dynamicRef, {});',
        '  await getDoc(doc(db, "orders"));',
        '  await addDoc(collection(db, "items"), {});',
        '}',
      ].join('\n'),
      'src/ipc-real.ts': [
        "import { invoke } from '@tauri-apps/api/core';",
        'declare const ipcRenderer: { invoke(cmd: string): Promise<void> };',
        'export async function triggerIpc(cmd: string) {',
        '  await invoke(cmd);',
        '  await ipcRenderer.invoke("open_dialog");',
        '}',
      ].join('\n'),
    });

    const plainFlags = result.boundaryEdges.filter(
      (e) => e.kind === 'feature_flag' && e.location.file === 'src/plain.ts',
    );
    expect(plainFlags.map((e) => e.staticKey)).toEqual(['VITE_ENABLE_BETA']);

    const plainIpc = result.boundaryEdges.filter(
      (e) => e.kind === 'ipc_invoke' && e.location.file === 'src/plain.ts',
    );
    expect(plainIpc).toHaveLength(0);

    const plainDb = result.boundaryEdges.filter(
      (e) => e.kind === 'db_query' && e.location.file === 'src/plain.ts',
    );
    expect(plainDb).toHaveLength(0);

    const firestoreEdges = result.boundaryEdges.filter(
      (e) =>
        e.kind === 'db_query' && e.location.file === 'src/firestore-real.ts',
    );
    const unresolvedFs = firestoreEdges.filter((e) => !e.resolved);
    expect(unresolvedFs).toHaveLength(5);
    for (const edge of unresolvedFs) {
      expect(edge.staticKey).toBeNull();
      expect(edge.unresolvedReason).toBe('Dynamic database target');
    }
    const resolvedFs = firestoreEdges.filter((e) => e.resolved);
    expect(resolvedFs.map((e) => e.staticKey)).toEqual(
      expect.arrayContaining(['orders', 'items']),
    );

    const realIpc = result.boundaryEdges.filter(
      (e) => e.kind === 'ipc_invoke' && e.location.file === 'src/ipc-real.ts',
    );
    expect(realIpc).toHaveLength(2);
  });

  it('resolves imported handlers, middleware refs, unresolved route handlers, and preserves enclosing lexicalStack', async () => {
    const result = await extractFromVirtualFiles({
      'src/handlers/orders.ts': [
        'export function createOrder() {',
        '  console.info("creating order");',
        '}',
      ].join('\n'),
      'src/middleware/auth.ts': [
        'export function requireAuth() {',
        '  console.warn("checking auth");',
        '}',
      ].join('\n'),
      'src/server.ts': [
        "import { createOrder } from './handlers/orders';",
        "import { requireAuth } from './middleware/auth';",
        'declare const app: { post(p: string, ...args: unknown[]): void; get(p: string, fn: unknown): void };',
        'declare const externalHandler: unknown;',
        "app.post('/orders', requireAuth, createOrder);",
        "app.get('/missing', externalHandler);",
      ].join('\n'),
      'src/actions/lexical.ts': [
        "'use server';",
        'export async function outerAction() {',
        '  const leafLog = () => {',
        '    console.info("inside leafLog");',
        '  };',
        '  const middleHelper = () => {',
        '    leafLog();',
        '  };',
        '  middleHelper();',
        '}',
      ].join('\n'),
    });

    const postOrderEp = result.entryPoints.find(
      (ep) => ep.label === 'POST /orders',
    );
    expect(postOrderEp).toBeDefined();
    expect(postOrderEp?.symbol).toBe('createOrder');

    const postLogs = result.boundaryEdges.filter(
      (e) =>
        e.kind === 'log_call' &&
        e.sourceNodeId.startsWith(`${postOrderEp?.id ?? ''}#`),
    );
    expect(postLogs.map((e) => e.staticKey)).toEqual(
      expect.arrayContaining(['checking auth', 'creating order']),
    );
    expect(
      result.nodes.some(
        (n) =>
          n.id.startsWith(`${postOrderEp?.id ?? ''}#`) &&
          n.kind === 'service' &&
          n.symbol === 'requireAuth',
      ),
    ).toBe(true);

    const missingEp = result.entryPoints.find(
      (ep) => ep.label === 'GET /missing',
    );
    expect(missingEp).toBeDefined();
    const missingEntryNode = result.nodes.find(
      (n) => n.id.startsWith(`${missingEp?.id ?? ''}#`) && n.kind === 'entry',
    );
    expect(missingEntryNode?.resolved).toBe(false);

    const outerEp = result.entryPoints.find(
      (ep) => ep.symbol === 'outerAction',
    );
    expect(
      result.boundaryEdges.some(
        (e) =>
          e.kind === 'log_call' &&
          e.staticKey === 'inside leafLog' &&
          e.sourceNodeId.startsWith(`${outerEp?.id ?? ''}#`),
      ),
    ).toBe(true);
  });
});
