import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateCodeMap, validateHistoryLedger } from '@rewind/core-model';
import { buildCodeMapFromDirectory } from '@rewind/map-builder';
import { buildHistoryLedger } from '@rewind/history-differ';
import { createGoAdapter } from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(
  rootDir: string,
  relPath: string,
  content: string,
): void {
  const fullPath = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function runGit(repoPath: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('createGoAdapter', () => {
  it('extracts HTTP routes across net/http, Gin, Echo, Chi, Fiber, Gorilla Mux, and skips vendor/testdata/*_test.go', async () => {
    const rootDir = makeTempDir('rewind-go-http-');

    writeRepoFile(
      rootDir,
      'internal/handlers/users.go',
      [
        'package handlers',
        '',
        'import (',
        '  "net/http"',
        ')',
        '',
        'func ListUsers(w http.ResponseWriter, r *http.Request) {',
        '  w.WriteHeader(http.StatusOK)',
        '}',
        '',
        'type OrderHandler struct{}',
        '',
        'func (h *OrderHandler) CreateOrder(w http.ResponseWriter, r *http.Request) {',
        '  w.WriteHeader(http.StatusCreated)',
        '}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'cmd/api/helpers.go',
      [
        'package main',
        '',
        'import "net/http"',
        '',
        'func healthCheck(w http.ResponseWriter, r *http.Request) {',
        '  w.WriteHeader(http.StatusOK)',
        '}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'cmd/api/routes.go',
      [
        'package main',
        '',
        'import (',
        '  "net/http"',
        '  "example.com/app/internal/handlers"',
        ')',
        '',
        'func registerRoutes(mux *http.ServeMux, ginRouter any, echoRouter any, chiRouter any, fiberApp any, gorillaMux any) {',
        '  // stdlib net/http + Go 1.22 patterns',
        '  http.HandleFunc("GET /users/{id}", func(w http.ResponseWriter, r *http.Request) {',
        '    w.WriteHeader(http.StatusOK)',
        '  })',
        '  mux.HandleFunc("POST /users", handlers.ListUsers)',
        '  http.Handle("/health", http.HandlerFunc(healthCheck))',
        '',
        '  // Cross-file method handler ref',
        '  orderH := &handlers.OrderHandler{}',
        '  mux.HandleFunc("POST /orders", orderH.CreateOrder)',
        '',
        '  // Gin + route group + Echo',
        '  v1 := ginRouter.Group("/api/v1")',
        '  v1.GET("/items", func(c any) {})',
        '  echoRouter.PATCH("/echo/items/:id", func(c any) error { return nil })',
        '  echoRouter.DELETE("/echo/items/:id", func(c any) error { return nil })',
        '',
        '  // Chi & Fiber',
        '  chiRouter.Get("/chi/status", healthCheck)',
        '  fiberApp.Put("/fiber/items", func(c any) error { return nil })',
        '',
        '  // Gorilla Mux chained Methods',
        '  gorillaMux.HandleFunc("/mux/orders/{id}", handlers.ListUsers).Methods("GET", "DELETE")',
        '}',
      ].join('\n'),
    );

    // Ignored files: vendor/, testdata/, *_test.go
    writeRepoFile(
      rootDir,
      'vendor/github.com/pkg/routes.go',
      'package pkg\nimport "net/http"\nfunc init() { http.HandleFunc("GET /vendor", func(w http.ResponseWriter, r *http.Request) {}) }\n',
    );
    writeRepoFile(
      rootDir,
      'testdata/fixture_routes.go',
      'package testdata\nimport "net/http"\nfunc init() { http.HandleFunc("GET /testdata", func(w http.ResponseWriter, r *http.Request) {}) }\n',
    );
    writeRepoFile(
      rootDir,
      'cmd/api/routes_test.go',
      'package main\nimport "net/http"\nfunc TestRoutes() { http.HandleFunc("GET /testonly", func(w http.ResponseWriter, r *http.Request) {}) }\n',
    );

    const result = await buildCodeMapFromDirectory({
      rootDir,
      commitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      appId: 'go-http-test',
      adapters: [createGoAdapter()],
    });

    expect(validateCodeMap(result.map).ok).toBe(true);
    expect(result.map.manifest.languages).toEqual(['go']);
    expect(result.map.manifest.compilerVersion).toBe(
      'go:tree-sitter@0.25.1+tree-sitter-go@0.25.0',
    );
    expect(result.map.manifest.sourceFileCount).toBe(3);

    const labels = result.map.entryPoints.map((ep) => ep.label).sort();
    expect(labels).toEqual([
      'ANY /health',
      'DELETE /echo/items/:id',
      'DELETE /mux/orders/{id}',
      'GET /api/v1/items',
      'GET /chi/status',
      'GET /mux/orders/{id}',
      'GET /users/{id}',
      'PATCH /echo/items/:id',
      'POST /orders',
      'POST /users',
      'PUT /fiber/items',
    ]);

    // Verify cross-file handler resolution linked handler nodes in handlers/users.go & helpers.go
    const handlerNodes = result.map.nodes.filter((n) => n.kind === 'handler');
    expect(handlerNodes.map((n) => `${n.symbol}@${n.location.file}`)).toContain(
      'ListUsers@internal/handlers/users.go',
    );
    expect(handlerNodes.map((n) => `${n.symbol}@${n.location.file}`)).toContain(
      'CreateOrder@internal/handlers/users.go',
    );
    expect(handlerNodes.map((n) => `${n.symbol}@${n.location.file}`)).toContain(
      'healthCheck@cmd/api/helpers.go',
    );
  });

  it('extracts gRPC server/client, gqlgen resolvers, control flow, boundaries, and unresolved dynamic calls', async () => {
    const rootDir = makeTempDir('rewind-go-full-');

    writeRepoFile(
      rootDir,
      'internal/ports/gateway.go',
      [
        'package ports',
        '',
        'import (',
        '  "context"',
        '  "google.golang.org/grpc"',
        ')',
        '',
        'type PaymentGateway interface {',
        '  Charge(ctx context.Context, amount int) error',
        '}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'internal/grpc/server.go',
      [
        'package grpcapi',
        '',
        'import (',
        '  "context"',
        '  "errors"',
        '  "fmt"',
        '  "log"',
        '  "log/slog"',
        '  "net/http"',
        '  "os"',
        '  "google.golang.org/grpc"',
        '  "example.com/app/internal/ports"',
        ')',
        '',
        'type OrderServer struct {',
        '  billingClient BillingClient',
        '}',
        '',
        'func (s *OrderServer) ProcessOrder(ctx context.Context, req *OrderRequest) (*OrderResponse, error) {',
        '  defer log.Println("cleanup process order")',
        '',
        '  if os.Getenv("ENABLE_BILLING") == "true" {',
        '    slog.Info("billing enabled")',
        '  } else if ldClient.BoolVariation("fast-checkout", ldUser, false) {',
        '    zap.L().Warn("fast checkout active")',
        '  } else {',
        '    zlog.Info().Str("stage", "fallback").Msg("using fallback")',
        '  }',
        '',
        '  if ofClient.BooleanValue(ctx, "openfeature-v2", false, nil) || unleash.IsEnabled("unleash-beta") {',
        '    _ = os.Getenv("PORT") // must NOT emit feature_flag',
        '  }',
        '',
        '  switch req.Kind {',
        '  case "card":',
        '    logrus.Info("card payment")',
        '  default:',
        '    return nil, status.Errorf(codes.InvalidArgument, "unsupported kind")',
        '  }',
        '',
        '  var x any = req.Payload',
        '  switch x.(type) {',
        '  case string:',
        '    http.Get("https://api.example.com/notify")',
        '  default:',
        '    http.Post(req.CallbackURL, "application/json", nil)',
        '  }',
        '',
        '  reqOut, _ := http.NewRequestWithContext(ctx, "GET", "https://auth.example.com/verify", nil)',
        '  _, _ = httpClient.Do(reqOut)',
        '  _, _ = resty.New().R().Post("https://hooks.example.com/events")',
        '  _, _ = resty.New().R().Get(req.DynamicWebhook)',
        '',
        '  _, _ = sqlDB.QueryContext(ctx, "SELECT id FROM orders")',
        '  _, _ = pgxPool.Exec(ctx, req.DynamicSQL)',
        '  _ = sqlxDB.Select(&rows, "SELECT * FROM items")',
        '  _ = sqlxDB.NamedExec(dynamicNamedSQL, arg)',
        '  _ = gormDB.Raw("SELECT count(*) FROM orders")',
        '  _ = gormDB.Table("audit_logs").Create(&AuditLog{})',
        '  _ = gormDB.Find(untypedDest)',
        '',
        '  _, _ = s.billingClient.Charge(ctx, &ChargeReq{})',
        '',
        '  select {',
        '  case <-ctx.Done():',
        '    return nil, errors.New("request cancelled")',
        '  default:',
        '  }',
        '',
        '  for i := 0; i < 2; i++ {',
        '    log.Fatalf("fatal step %d", i)',
        '  }',
        '',
        '  if req.Crash {',
        '    panic("unexpected crash")',
        '  }',
        '',
        '  if req.ErrFmt {',
        '    return nil, fmt.Errorf("bad order: %s", req.Id)',
        '  }',
        '',
        '  return &OrderResponse{}, nil',
        '}',
        '',
        'func RunDispatch(gw ports.PaymentGateway, handlers map[string]func(), key string) {',
        '  handlers[key]()',
        '  _ = gw.Charge(nil, 42)',
        '}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'internal/graph/schema.resolvers.go',
      [
        'package graph',
        '',
        'import (',
        '  "context"',
        '  "example.com/app/internal/grpc"',
        '  "example.com/app/internal/ports"',
        ')',
        '',
        'type Resolver struct{}',
        'type queryResolver struct{ *Resolver }',
        'type mutationResolver struct{ *Resolver }',
        'type subscriptionResolver struct{ *Resolver }',
        '',
        'func (r *Resolver) Query() QueryResolver { return &queryResolver{r} }',
        '',
        'func (r *queryResolver) Order(ctx context.Context, id string) (*Order, error) {',
        '  return &Order{ID: id}, nil',
        '}',
        '',
        'func (r *mutationResolver) CreateOrder(ctx context.Context, input OrderInput, gw ports.PaymentGateway, handlers map[string]func()) (*Order, error) {',
        '  grpcapi.RunDispatch(gw, handlers, "init")',
        '  return &Order{}, nil',
        '}',
        '',
        'func (r *subscriptionResolver) OrderUpdated(ctx context.Context) (<-chan *Order, error) {',
        '  return nil, nil',
        '}',
      ].join('\n'),
    );

    // Add a matching Charge gRPC server method to test ipc_invoke -> ipc_command linking
    writeRepoFile(
      rootDir,
      'internal/billing/server.go',
      [
        'package billing',
        '',
        'import (',
        '  "context"',
        '  "google.golang.org/grpc"',
        ')',
        '',
        'type BillingServer struct{}',
        '',
        'func (s *BillingServer) Charge(ctx context.Context, req *ChargeReq) (*ChargeResp, error) {',
        '  return &ChargeResp{}, nil',
        '}',
      ].join('\n'),
    );

    const result = await buildCodeMapFromDirectory({
      rootDir,
      commitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      appId: 'go-full-test',
      adapters: [createGoAdapter()],
    });

    expect(validateCodeMap(result.map).ok).toBe(true);

    // Referential integrity check
    const nodeById = new Map(result.map.nodes.map((n) => [n.id, n]));
    for (const node of result.map.nodes) {
      if (node.parentId !== null) {
        expect(nodeById.has(node.parentId)).toBe(true);
      }
      for (const childId of node.childrenIds) {
        const child = nodeById.get(childId);
        expect(child).toBeDefined();
        expect(child?.parentId).toBe(node.id);
      }
    }
    for (const edge of result.map.boundaryEdges) {
      expect(nodeById.has(edge.sourceNodeId)).toBe(true);
    }

    // EntryPoints: 2 gRPC ipc_command + 3 gqlgen graphql_resolver (root Resolver.Query excluded)
    const epKinds = result.map.entryPoints.map((ep) => `${ep.kind}:${ep.symbol}`);
    expect(epKinds).toContain('ipc_command:ProcessOrder');
    expect(epKinds).toContain('ipc_command:Charge');
    expect(epKinds).toContain('graphql_resolver:Order');
    expect(epKinds).toContain('graphql_resolver:CreateOrder');
    expect(epKinds).toContain('graphql_resolver:OrderUpdated');
    expect(epKinds).not.toContain('graphql_resolver:Query');

    // Branches: if, switch (expression & type), select, for
    const branchSymbols = new Set(
      result.map.nodes.filter((n) => n.kind === 'branch').map((n) => n.symbol),
    );
    expect(branchSymbols).toEqual(new Set(['if', 'switch', 'select', 'for']));

    // Defer call node
    expect(
      result.map.nodes.some((n) => n.kind === 'call' && n.symbol === 'defer'),
    ).toBe(true);

    // http_egress (resolved & unresolved)
    const httpEdges = result.map.boundaryEdges.filter(
      (e) => e.kind === 'http_egress',
    );
    expect(httpEdges).toContainEqual(
      expect.objectContaining({
        staticKey: 'https://api.example.com/notify',
        resolved: true,
      }),
    );
    expect(httpEdges).toContainEqual(
      expect.objectContaining({
        staticKey: 'https://auth.example.com/verify',
        resolved: true,
      }),
    );
    expect(httpEdges).toContainEqual(
      expect.objectContaining({
        staticKey: 'https://hooks.example.com/events',
        resolved: true,
      }),
    );
    expect(
      httpEdges.filter((e) => !e.resolved && e.staticKey === null).length,
    ).toBeGreaterThanOrEqual(2);

    // db_query (sql, pgx, sqlx, gorm - resolved & unresolved)
    const dbEdges = result.map.boundaryEdges.filter(
      (e) => e.kind === 'db_query',
    );
    expect(dbEdges).toContainEqual(
      expect.objectContaining({
        staticKey: 'SELECT id FROM orders',
        resolved: true,
      }),
    );
    expect(dbEdges).toContainEqual(
      expect.objectContaining({
        staticKey: 'SELECT * FROM items',
        resolved: true,
      }),
    );
    expect(dbEdges).toContainEqual(
      expect.objectContaining({
        staticKey: 'SELECT count(*) FROM orders',
        resolved: true,
      }),
    );
    expect(dbEdges).toContainEqual(
      expect.objectContaining({
        staticKey: 'audit_logs',
        resolved: true,
      }),
    );
    expect(
      dbEdges.filter((e) => !e.resolved && e.staticKey === null).length,
    ).toBeGreaterThanOrEqual(3);

    // log_call (slog, log, zap, zerolog, logrus)
    const logKeys = result.map.boundaryEdges
      .filter((e) => e.kind === 'log_call')
      .map((e) => e.staticKey);
    expect(logKeys).toEqual(
      expect.arrayContaining([
        'cleanup process order',
        'billing enabled',
        'fast checkout active',
        'using fallback',
        'card payment',
        'fatal step %d',
      ]),
    );

    // feature_flag (os.Getenv ENABLE_ only, LaunchDarkly, OpenFeature, Unleash)
    const flagKeys = result.map.boundaryEdges
      .filter((e) => e.kind === 'feature_flag')
      .map((e) => e.staticKey);
    expect(flagKeys).toEqual(
      expect.arrayContaining([
        'ENABLE_BILLING',
        'fast-checkout',
        'openfeature-v2',
        'unleash-beta',
      ]),
    );
    expect(flagKeys).not.toContain('PORT');

    // throw (panic, errors.New, fmt.Errorf, status.Errorf)
    const throws = result.map.boundaryEdges
      .filter((e) => e.kind === 'throw')
      .map((e) => `${e.target}:${e.staticKey ?? ''}`);
    expect(throws).toEqual(
      expect.arrayContaining([
        'status.Errorf:unsupported kind',
        'errors.New:request cancelled',
        'panic:unexpected crash',
        'fmt.Errorf:bad order: %s',
      ]),
    );

    // ipc_invoke linked to Charge ipc_command
    const chargeEp = result.map.entryPoints.find(
      (ep) => ep.kind === 'ipc_command' && ep.symbol === 'Charge',
    );
    const ipcInvokeEdge = result.map.boundaryEdges.find(
      (e) => e.kind === 'ipc_invoke' && e.staticKey === 'Charge',
    );
    expect(ipcInvokeEdge).toBeDefined();
    expect(ipcInvokeEdge?.resolved).toBe(true);
    expect(ipcInvokeEdge?.metadata?.['linkedEntryPointId']).toBe(chargeEp?.id);

    // Dynamic indirect & interface calls -> unresolved nodes
    const unresolvedReasons = result.map.nodes
      .filter((n) => n.kind === 'unresolved')
      .map((n) => n.unresolvedReason);
    expect(unresolvedReasons).toContain('Dynamic indirect function call');
    expect(unresolvedReasons).toContain('Dynamic interface method call');

    // Service node created for intra-repo helper RunDispatch
    expect(
      result.map.nodes.some(
        (n) => n.kind === 'service' && n.symbol === 'RunDispatch',
      ),
    ).toBe(true);
  });

  it('produces a valid 3-tier HistoryLedger on a synthetic Go git repo', async () => {
    const tmpRepo = makeTempDir('rewind-go-history-');

    runGit(tmpRepo, ['init', '-b', 'main']);
    runGit(tmpRepo, ['config', 'user.email', 'test@rewind.local']);
    runGit(tmpRepo, ['config', 'user.name', 'Rewind Test']);

    // Commit 1: base Go service
    writeRepoFile(tmpRepo, 'README.md', '# Go Orders API\n');
    writeRepoFile(
      tmpRepo,
      'internal/orders/handler.go',
      [
        'package orders',
        '',
        'import "net/http"',
        '',
        'func CreateOrder(w http.ResponseWriter, r *http.Request) {',
        '  fee := 10',
        '  _ = fee',
        '  w.WriteHeader(http.StatusCreated)',
        '}',
        '',
        'func Register(mux *http.ServeMux) {',
        '  mux.HandleFunc("POST /orders", CreateOrder)',
        '}',
      ].join('\n'),
    );
    runGit(tmpRepo, ['add', '.']);
    runGit(tmpRepo, ['commit', '-m', 'feat: initial go orders endpoint']);
    const c1Sha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

    // Commit 2: outside_path (touches README.md only)
    writeRepoFile(tmpRepo, 'README.md', '# Go Orders API\n\nDocs.\n');
    runGit(tmpRepo, ['add', 'README.md']);
    runGit(tmpRepo, ['commit', '-m', 'docs: update readme']);
    const c2Sha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

    // Commit 3: edited_logic (changes value inside CreateOrder without branch/edge delta)
    writeRepoFile(
      tmpRepo,
      'internal/orders/handler.go',
      [
        'package orders',
        '',
        'import "net/http"',
        '',
        'func CreateOrder(w http.ResponseWriter, r *http.Request) {',
        '  fee := 25',
        '  _ = fee',
        '  w.WriteHeader(http.StatusCreated)',
        '}',
        '',
        'func Register(mux *http.ServeMux) {',
        '  mux.HandleFunc("POST /orders", CreateOrder)',
        '}',
      ].join('\n'),
    );
    runGit(tmpRepo, ['add', 'internal/orders/handler.go']);
    runGit(tmpRepo, ['commit', '-m', 'refactor: update fee constant']);
    const c3Sha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

    // Commit 4: changed_path (adds branch + slog.Warn boundary edge)
    writeRepoFile(
      tmpRepo,
      'internal/orders/handler.go',
      [
        'package orders',
        '',
        'import (',
        '  "log/slog"',
        '  "net/http"',
        ')',
        '',
        'func CreateOrder(w http.ResponseWriter, r *http.Request) {',
        '  fee := 25',
        '  if fee > 20 {',
        '    slog.Warn("high fee")',
        '  }',
        '  w.WriteHeader(http.StatusCreated)',
        '}',
        '',
        'func Register(mux *http.ServeMux) {',
        '  mux.HandleFunc("POST /orders", CreateOrder)',
        '}',
      ].join('\n'),
    );
    runGit(tmpRepo, ['add', 'internal/orders/handler.go']);
    runGit(tmpRepo, ['commit', '-m', 'feat: warn on high fee']);
    const c4Sha = runGit(tmpRepo, ['rev-parse', 'HEAD']);

    const ledger = await buildHistoryLedger({
      repoPath: tmpRepo,
      ref: 'HEAD',
      appId: 'go-history-synth',
      entryPointId:
        'ep:http_route:internal/orders/handler.go:CreateOrder:17',
      adapters: [createGoAdapter()],
      maxCommits: 10,
    });

    expect(validateHistoryLedger(ledger).ok).toBe(true);
    expect(ledger.tierCounts).toEqual({
      changedPath: 2, // Commit 4 (added branch+edge) + Commit 1 (initial introduction)
      editedLogic: 1, // Commit 3 (constant change)
      outsidePath: 1, // Commit 2 (README only)
    });

    const tierBySha = new Map(ledger.entries.map((e) => [e.commitSha, e.tier]));
    expect(tierBySha.get(c4Sha)).toBe('changed_path');
    expect(tierBySha.get(c3Sha)).toBe('edited_logic');
    expect(tierBySha.get(c2Sha)).toBe('outside_path');
    expect(tierBySha.get(c1Sha)).toBe('changed_path');
  });

  it('enforces receiver/signature guards, route group forms, var lists, labeled loops, and Gorilla Mux entry IDs', async () => {
    const rootDir = makeTempDir('rewind-go-regressions-');

    writeRepoFile(
      rootDir,
      'internal/alpha/helper.go',
      [
        'package alpha',
        '',
        'type AlphaHelper struct{}',
        '',
        'func (a *AlphaHelper) UniqueAction() {}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'internal/grpc/guards.go',
      [
        'package grpcguards',
        '',
        'import (',
        '  "context"',
        '  "example.com/app/internal/pb"',
        ')',
        '',
        '// Positive: embeds Unimplemented*Server',
        'type EmbeddedOrderApi struct {',
        '  pb.UnimplementedOrderServer',
        '}',
        '',
        'func (a *EmbeddedOrderApi) Create(ctx context.Context, req *OrderReq) (*OrderResp, error) {',
        '  return &OrderResp{}, nil',
        '}',
        '',
        '// Positive: embeds Unsafe*Server',
        'type UnsafeBilling struct {',
        '  UnsafeBillingServer',
        '}',
        '',
        'func (b *UnsafeBilling) Refund(ctx context.Context, req *RefundReq) (*RefundResp, error) {',
        '  return &RefundResp{}, nil',
        '}',
        '',
        '// Negative: unexported method on *Server',
        'type OrderServer struct{}',
        'func (s *OrderServer) helper(ctx context.Context, req *OrderReq) (*OrderResp, error) {',
        '  return &OrderResp{}, nil',
        '}',
        '',
        '// Negative: non-server receivers',
        'type OrderClient struct{}',
        'func (c *OrderClient) Fetch(ctx context.Context, req *OrderReq) (*OrderResp, error) { return nil, nil }',
        'type OrderRepo struct{}',
        'func (r *OrderRepo) Fetch(ctx context.Context, req *OrderReq) (*OrderResp, error) { return nil, nil }',
        'type OrderRepository struct{}',
        'func (r *OrderRepository) Fetch(ctx context.Context, req *OrderReq) (*OrderResp, error) { return nil, nil }',
        'type OrderStore struct{}',
        'func (s *OrderStore) Fetch(ctx context.Context, req *OrderReq) (*OrderResp, error) { return nil, nil }',
        'type OrderMock struct{}',
        'func (m *OrderMock) Fetch(ctx context.Context, req *OrderReq) (*OrderResp, error) { return nil, nil }',
        'type PaymentGateway struct{}',
        'func (g *PaymentGateway) Fetch(ctx context.Context, req *OrderReq) (*OrderResp, error) { return nil, nil }',
        'type StripeAdapter struct{}',
        'func (a *StripeAdapter) Fetch(ctx context.Context, req *OrderReq) (*OrderResp, error) { return nil, nil }',
        'type PlainHelper struct{}',
        'func (p *PlainHelper) Fetch(ctx context.Context, req *OrderReq) (*OrderResp, error) { return nil, nil }',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'internal/graph/guards.resolvers.go',
      [
        'package graph',
        '',
        'import (',
        '  "context"',
        '  "google.golang.org/grpc"',
        ')',
        '',
        'type queryResolver struct{}',
        '',
        '// Negative: unexported resolver helper',
        'func (r *queryResolver) secretHelper(ctx context.Context, id string) (*Order, error) {',
        '  return nil, nil',
        '}',
        '',
        '// Negative: exported method without context.Context first arg',
        'func (r *queryResolver) FormatID(id string) string {',
        '  return id',
        '}',
        '',
        '// Positive: exported with context.Context first arg',
        'func (r *queryResolver) Item(ctx context.Context, id string) (*Order, error) {',
        '  return nil, nil',
        '}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'cmd/api/routes.go',
      [
        'package main',
        '',
        'import (',
        '  "context"',
        '  "database/sql"',
        '  "log/slog"',
        '  "net/http"',
        ')',
        '',
        'func checkLoop() bool {',
        '  slog.Warn("loop header checked")',
        '  return false',
        '}',
        '',
        'func HandleStuff(c context.Context, w http.ResponseWriter, r *http.Request) {',
        '  // Unresolved receiver must NOT guess UniqueAction',
        '  unknownDep.UniqueAction()',
        '',
        '  // Grouped var (...) declarations for typed DB & OpenFeature client',
        '  var (',
        '    typedConn *sql.DB = openSql()',
        '    myFlag openfeature.IClient = openFF()',
        '  )',
        '  _, _ = typedConn.QueryContext(c, "SELECT 42")',
        '  _ = myFlag.BooleanValue(c, "grouped-var-flag", false, nil)',
        '  _ = s.ff.IsEnabled("field-ff-flag")',
        '',
        '  // Non-flag receivers must NOT emit feature_flag',
        '  _ = config.BooleanValue(c, "not-a-flag", false, nil)',
        '  _ = buffer.IsEnabled("not-a-flag-buffer")',
        '',
        '  // Non-DB receivers must NOT emit db_query',
        '  _ = cache.Get(&item, "user:1")',
        '  _ = list.Select(&dest, "field")',
        '  _ = runner.Exec("echo hi")',
        '  _ = namedRunner.NamedExec("tmpl", data)',
        '',
        '  // Non-context first arg on *Client must NOT emit ipc_invoke',
        '  _ = s3Client.GetObject("bucket", "key")',
        '  // Context arg named `c` resolved via localVarTypes MUST emit ipc_invoke',
        '  _, _ = billingGrpcClient.Charge(c, &ChargeReq{})',
        '',
        '  // Non-router http / *Client calls inside handler must NOT register HTTP routes',
        '  _, _ = http.Post("/not-a-route", "application/json", nil)',
        '  _ = apiClient.Get("/also-not-a-route", nil)',
        '',
        '  // Labeled statement + for header expression',
        'outer:',
        '  for checkLoop() {',
        '    slog.Info("inside labeled loop")',
        '    break outer',
        '  }',
        '}',
        '',
        'func Register(ginRouter any, echoRouter any, chiRouter any, fiberApp any, gorillaMux any) {',
        '  // Chained group',
        '  v1 := ginRouter.Group("/api").Group("/v1")',
        '  v1.GET("/widgets", HandleStuff)',
        '',
        '  // var, grouped var (...), and assignment route groups',
        '  var echoV2 = echoRouter.Group("/v2")',
        '  echoV2.POST("/orders", HandleStuff)',
        '',
        '  var (',
        '    adminGrp = chiRouter.Group("/admin")',
        '  )',
        '  adminGrp.Get("/stats", HandleStuff)',
        '',
        '  var mobileGrp any',
        '  mobileGrp = fiberApp.Group("/mobile")',
        '  mobileGrp.Delete("/session", HandleStuff)',
        '',
        '  // Gorilla Mux with http.Method* constants',
        '  gorillaMux.HandleFunc("/mux/v2/items/{id}", HandleStuff).Methods(http.MethodGet, http.MethodDelete)',
        '}',
      ].join('\n'),
    );

    const result = await buildCodeMapFromDirectory({
      rootDir,
      commitSha: 'cccccccccccccccccccccccccccccccccccccccc',
      appId: 'go-regressions-test',
      adapters: [createGoAdapter()],
    });

    expect(validateCodeMap(result.map).ok).toBe(true);

    // HIGH-1: unresolved receiver must not guess UniqueAction
    expect(
      result.map.nodes.some(
        (n) => n.kind === 'service' && n.symbol === 'UniqueAction',
      ),
    ).toBe(false);

    // HIGH-2: gRPC embedding & non-server exclusions + gqlgen exclusions
    const epSymbols = result.map.entryPoints.map((ep) => `${ep.kind}:${ep.symbol}`);
    expect(epSymbols).toContain('ipc_command:Create');
    expect(epSymbols).toContain('ipc_command:Refund');
    expect(epSymbols).not.toContain('ipc_command:helper');
    expect(epSymbols).not.toContain('ipc_command:Fetch');
    expect(epSymbols).toContain('graphql_resolver:Item');
    expect(epSymbols).not.toContain('graphql_resolver:secretHelper');
    expect(epSymbols).not.toContain('graphql_resolver:FormatID');

    // HIGH-4: feature_flag guards
    const flagKeys = result.map.boundaryEdges
      .filter((e) => e.kind === 'feature_flag')
      .map((e) => e.staticKey);
    expect(flagKeys).toContain('grouped-var-flag');
    expect(flagKeys).toContain('field-ff-flag');
    expect(flagKeys).not.toContain('not-a-flag');
    expect(flagKeys).not.toContain('not-a-flag-buffer');

    // HIGH-4: db_query guards
    const dbKeys = result.map.boundaryEdges
      .filter((e) => e.kind === 'db_query')
      .map((e) => e.staticKey);
    expect(dbKeys).toContain('SELECT 42');
    expect(dbKeys).not.toContain('user:1');
    expect(dbKeys).not.toContain('field');
    expect(dbKeys).not.toContain('echo hi');
    expect(dbKeys).not.toContain('tmpl');

    // LOW-7: gRPC invoke requires context first arg
    const grpcInvokeTargets = result.map.boundaryEdges
      .filter((e) => e.kind === 'ipc_invoke')
      .map((e) => e.target);
    expect(grpcInvokeTargets).toContain('billingGrpcClient.Charge');
    expect(grpcInvokeTargets).not.toContain('s3Client.GetObject');

    // MEDIUM-5: labeled_statement + for header expr traversed
    const logKeys = result.map.boundaryEdges
      .filter((e) => e.kind === 'log_call')
      .map((e) => e.staticKey);
    expect(logKeys).toContain('inside labeled loop');
    expect(logKeys).toContain('loop header checked');

    // MEDIUM-6: route groups & Gorilla Mux http.Method* constants & http/*Client exclusions
    const routeLabels = result.map.entryPoints
      .filter((ep) => ep.kind === 'http_route')
      .map((ep) => ep.label)
      .sort();
    expect(routeLabels).toEqual([
      'DELETE /mobile/session',
      'DELETE /mux/v2/items/{id}',
      'GET /admin/stats',
      'GET /api/v1/widgets',
      'GET /mux/v2/items/{id}',
      'POST /v2/orders',
    ]);

    // LOW-8: distinct `${entryPointId}#entry` root entry node IDs for Gorilla Mux .Methods(...)
    const muxEntries = result.map.entryPoints.filter(
      (ep) =>
        ep.label === 'GET /mux/v2/items/{id}' ||
        ep.label === 'DELETE /mux/v2/items/{id}',
    );
    expect(muxEntries).toHaveLength(2);
    const muxRootNodeIds = muxEntries.map((ep) => {
      const rootNode = result.map.nodes.find(
        (n) => n.kind === 'entry' && n.id === `${ep.id}#entry`,
      );
      expect(rootNode).toBeDefined();
      return rootNode!.id;
    });
    expect(new Set(muxRootNodeIds).size).toBe(2);
  });

  it('prevents gRPC/gqlgen/client false positives, avoids func_literal double-walk, defers NewRequest egress to Do(), walks Go middlewares, and scopes struct lookups', async () => {
    const rootDir = makeTempDir('rewind-go-audit-fixes-');

    writeRepoFile(
      rootDir,
      'internal/localclient/client.go',
      [
        'package localclient',
        '',
        'import (',
        '  "context"',
        '  "log/slog"',
        ')',
        '',
        'type LocalClient struct{}',
        '',
        'func (c *LocalClient) Call(ctx context.Context) {',
        '  slog.Info("inside local client helper")',
        '}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'internal/pkgA/model.go',
      [
        'package pkgA',
        'type SharedBox struct { Item TargetA }',
        'type TargetA struct{}',
        'func (t *TargetA) HitA() {}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'internal/pkgB/model.go',
      [
        'package pkgB',
        'type SharedBox struct { Item TargetB }',
        'type TargetB struct{}',
        'func (t *TargetB) HitB() {}',
      ].join('\n'),
    );

    writeRepoFile(
      rootDir,
      'internal/orders/clean_arch.go',
      [
        'package orders',
        '',
        'import (',
        '  "context"',
        '  "log/slog"',
        '  "net/http"',
        '  "example.com/app/internal/localclient"',
        '  "example.com/app/internal/pkgA"',
        '  "example.com/app/internal/pkgB"',
        '  "google.golang.org/grpc"',
        ')',
        '',
        'type OrderServer struct{}',
        'func (s *OrderServer) CreateOrder(ctx context.Context, req *CreateOrderReq) (*CreateOrderResp, error) {',
        '  return &CreateOrderResp{}, nil',
        '}',
        '',
        '// Clean-architecture domain service with same signature must NOT emit duplicate ipc_command',
        'type OrderService struct{}',
        'func (s *OrderService) CreateOrder(ctx context.Context, req *CreateOrderReq) (*CreateOrderResp, error) {',
        '  return &CreateOrderResp{}, nil',
        '}',
        '',
        '// Non-GraphQL resolver must NOT emit graphql_resolver',
        'type DNSResolver struct{}',
        'func (d *DNSResolver) ResolveHost(ctx context.Context, host string) (string, error) {',
        '  return host, nil',
        '}',
        '',
        'func requireAuth(c any) {',
        '  slog.Warn("auth middleware")',
        '}',
        '',
        'func HandleCheckout(ctx context.Context, box any) {',
        '  // Non-gRPC clients must NOT emit ipc_invoke even with grpc import',
        '  _ = redisClient.Get(ctx, "k")',
        '  _ = stripeClient.Charge(ctx, 100)',
        '  _ = kafkaClient.Publish(ctx, "topic")',
        '',
        '  // Local repo struct client resolves as service node instead of heuristic ipc_invoke',
        '  lc := &localclient.LocalClient{}',
        '  lc.Call(ctx)',
        '',
        '  // http.NewRequest alone without Do must NOT emit http_egress',
        '  _, _ = http.NewRequest("GET", "https://unused.example.com/never-sent", nil)',
        '  reqSent, _ := http.NewRequestWithContext(ctx, "POST", "https://sent.example.com/ok", nil)',
        '  _, _ = httpClient.Do(reqSent)',
        '',
        '  // Assigned func_literal: called once (walked once), dead closure (never walked)',
        '  usedFn := func() {',
        '    slog.Info("called once")',
        '  }',
        '  usedFn()',
        '  deadFn := func() {',
        '    slog.Error("dead closure should not walk")',
        '  }',
        '  _ = deadFn',
        '',
        '  // Ambiguous struct field lookup across pkgA and pkgB must not guess',
        '  _ = pkgA.TargetA{}',
        '  _ = pkgB.TargetB{}',
        '}',
        '',
        'func Register(ginRouter any) {',
        '  ginRouter.POST("/checkout", requireAuth, HandleCheckout)',
        '}',
      ].join('\n'),
    );

    const result = await buildCodeMapFromDirectory({
      rootDir,
      commitSha: 'dddddddddddddddddddddddddddddddddddddddd',
      appId: 'go-audit-fixes',
      adapters: [createGoAdapter()],
    });

    expect(validateCodeMap(result.map).ok).toBe(true);

    // 1. Only OrderServer.CreateOrder is ipc_command (no duplicate from OrderService.CreateOrder)
    const ipcCommands = result.map.entryPoints.filter(
      (ep) => ep.kind === 'ipc_command',
    );
    expect(ipcCommands.map((ep) => ep.label)).toEqual([
      'OrderServer.CreateOrder',
    ]);

    // 2. Non-GraphQL DNSResolver is NOT a graphql_resolver
    expect(
      result.map.entryPoints.filter((ep) => ep.kind === 'graphql_resolver'),
    ).toHaveLength(0);

    // 3. Non-gRPC clients & localClient do NOT emit ipc_invoke
    expect(
      result.map.boundaryEdges.filter((e) => e.kind === 'ipc_invoke'),
    ).toHaveLength(0);

    // 4. LocalClient.Call walked as service node
    expect(
      result.map.nodes.some(
        (n) => n.kind === 'service' && n.symbol === 'Call',
      ),
    ).toBe(true);

    // 5. http.NewRequest alone did not emit http_egress; client.Do(reqSent) did
    const httpEdges = result.map.boundaryEdges.filter(
      (e) => e.kind === 'http_egress',
    );
    expect(httpEdges.map((e) => e.staticKey)).toEqual([
      'https://sent.example.com/ok',
    ]);

    // 6. func_literal called once -> logged once; dead closure -> not logged; middleware walked as service
    const checkoutEp = result.map.entryPoints.find(
      (ep) => ep.label === 'POST /checkout',
    );
    expect(checkoutEp).toBeDefined();
    const checkoutLogs = result.map.boundaryEdges
      .filter(
        (e) =>
          e.kind === 'log_call' &&
          e.sourceNodeId.includes(checkoutEp!.id),
      )
      .map((e) => e.staticKey);
    expect(checkoutLogs.filter((k) => k === 'called once')).toHaveLength(1);
    expect(checkoutLogs).not.toContain('dead closure should not walk');
    expect(checkoutLogs).toContain('auth middleware');
    expect(checkoutLogs).toContain('inside local client helper');
    expect(
      result.map.nodes.some(
        (n) =>
          n.kind === 'service' &&
          n.symbol === 'requireAuth' &&
          n.id.includes(checkoutEp!.id),
      ),
    ).toBe(true);
  });
});
