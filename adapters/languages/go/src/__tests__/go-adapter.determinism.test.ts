import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoTimestampsInCodeMap,
  validateCodeMap,
} from '@rewind/core-model';
import { buildCodeMap } from '@rewind/map-builder';
import { createGoAdapter } from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(repoPath: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
  }).trim();
}

function writeGoDeterminismRepo(repoPath: string, eol: '\n' | '\r\n'): void {
  fs.mkdirSync(path.join(repoPath, 'cmd', 'api'), { recursive: true });
  fs.mkdirSync(path.join(repoPath, 'internal', 'service'), {
    recursive: true,
  });

  const serviceLines = [
    'package service',
    '',
    'import (',
    '  "context"',
    '  "log/slog"',
    '  "net/http"',
    ')',
    '',
    'type AccountService struct{}',
    '',
    'func (s *AccountService) GetAccount(ctx context.Context, req *GetAccountReq) (*GetAccountResp, error) {',
    '  if req.Id == "" &&',
    '    req.TenantId == "" {',
    '    slog.Warn("missing account identifiers")',
    '    return nil, status.Errorf(codes.InvalidArgument, "missing id")',
    '  }',
    '  _, _ = http.Get("https://accounts.example.com/status")',
    '  _, _ = db.QueryContext(ctx, `SELECT id,',
    '    email FROM accounts`)',
    '  return &GetAccountResp{}, nil',
    '}',
    '',
  ];

  const mainLines = [
    'package main',
    '',
    'import (',
    '  "net/http"',
    ')',
    '',
    'func handleHealth(w http.ResponseWriter, r *http.Request) {',
    '  if r.Method == "GET" &&',
    '    r.URL.Path == "/health" {',
    '    w.WriteHeader(http.StatusOK)',
    '  }',
    '}',
    '',
    'func main() {',
    '  http.HandleFunc("GET /health", handleHealth)',
    '}',
    '',
  ];

  fs.writeFileSync(
    path.join(repoPath, 'internal', 'service', 'account.go'),
    serviceLines.join(eol),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoPath, 'cmd', 'api', 'main.go'),
    mainLines.join(eol),
    'utf8',
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('go-adapter determinism', () => {
  it('produces byte-identical CodeMaps across double builds and CRLF vs LF Go git repos without temp dir leaks', async () => {
    const lfRepo = makeTempDir('rewind-go-det-lf-');
    const crlfRepo = makeTempDir('rewind-go-det-crlf-');

    for (const [repo, eol] of [
      [lfRepo, '\n'],
      [crlfRepo, '\r\n'],
    ] as const) {
      runGit(repo, ['init', '-b', 'main']);
      runGit(repo, ['config', 'user.email', 'test@rewind.local']);
      runGit(repo, ['config', 'user.name', 'Rewind Test']);
      runGit(repo, ['config', 'core.autocrlf', 'false']);
      writeGoDeterminismRepo(repo, eol);
      runGit(repo, ['add', '.']);
      runGit(repo, ['commit', '-m', 'feat: determinism fixture']);
    }

    const adapters = [createGoAdapter()];

    const lfFirst = await buildCodeMap({
      repoPath: lfRepo,
      ref: 'HEAD',
      appId: 'go-determinism',
      adapters,
    });
    const lfSecond = await buildCodeMap({
      repoPath: lfRepo,
      ref: 'HEAD',
      appId: 'go-determinism',
      adapters,
    });

    expect(lfFirst.canonicalJson).toBe(lfSecond.canonicalJson);
    expect(lfFirst.map.manifest.contentHash).toBe(
      lfSecond.map.manifest.contentHash,
    );
    expect(validateCodeMap(lfFirst.map).ok).toBe(true);
    expect(assertNoTimestampsInCodeMap(lfFirst.map)).toEqual([]);

    const crlfBuild = await buildCodeMap({
      repoPath: crlfRepo,
      ref: 'HEAD',
      appId: 'go-determinism',
      adapters,
    });
    expect(validateCodeMap(crlfBuild.map).ok).toBe(true);
    expect(assertNoTimestampsInCodeMap(crlfBuild.map)).toEqual([]);

    // Compare CRLF vs LF CodeMaps normalizing commitSha (git tree hashes differ if commit timestamps/SHAs differ)
    const lfNormalized = JSON.stringify({
      ...lfFirst.map,
      manifest: { ...lfFirst.map.manifest, commitSha: 'NORM', contentHash: 'NORM' },
      entryPoints: lfFirst.map.entryPoints.map((ep) => ({
        ...ep,
        commitSha: 'NORM',
      })),
    });
    const crlfNormalized = JSON.stringify({
      ...crlfBuild.map,
      manifest: {
        ...crlfBuild.map.manifest,
        commitSha: 'NORM',
        contentHash: 'NORM',
      },
      entryPoints: crlfBuild.map.entryPoints.map((ep) => ({
        ...ep,
        commitSha: 'NORM',
      })),
    });
    expect(crlfNormalized).toBe(lfNormalized);

    // Zero temporary directory leaks in serialized CodeMap
    expect(lfFirst.canonicalJson).not.toContain('/var/folders/');
    expect(lfFirst.canonicalJson).not.toContain('/tmp/');
    expect(lfFirst.canonicalJson).not.toContain(os.tmpdir());
  });
});
