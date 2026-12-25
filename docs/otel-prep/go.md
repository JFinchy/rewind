# Go OpenTelemetry Prep Guide (Opt-In, Zero-PII)

> [!WARNING]
> **Opt-in template only.** Copy [`patches/go/otel.go`](./patches/go/otel.go) into your Go repository only when ready to instrument locally. Telemetry remains completely inert unless `REWIND_OTEL_ENABLED=1` is set.

Rewind maps Go services statically using `@rewind/adapter-go` (`tree-sitter-go`, **no Go toolchain required** during `CodeMap` builds). To correlate runtime traces and structured logs against that static `CodeMap` in `StepModel`, wire the opt-in OTel helpers below.

---

## 1. Install OpenTelemetry Go Packages

Run inside your Go service repository:

```bash
go get \
  go.opentelemetry.io/otel \
  go.opentelemetry.io/otel/sdk \
  go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp \
  go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp
```

Optional framework/transport packages (install only what your service uses):

```bash
# Gin
go get go.opentelemetry.io/contrib/instrumentation/github.com/gin-gonic/gin/otelgin

# Chi
go get github.com/riandyrn/otelchi

# gRPC
go get go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc

# database/sql
go get github.com/XSAM/otelsql
```

---

## 2. Copy the Opt-In Bootstrap (`otel.go`)

```bash
mkdir -p internal/otelprep
cp docs/otel-prep/patches/go/otel.go <your-go-repo>/internal/otelprep/otel.go
```

Initialize in `main()` (exits cleanly as a no-op when `REWIND_OTEL_ENABLED` is unset):

```go
shutdown, err := otelprep.InitTracing(ctx, otelprep.Config{
    ServiceName: "orders-api",
    CommitSHA:   os.Getenv("GIT_COMMIT_SHA"),
    // Defaults to OTEL_EXPORTER_OTLP_ENDPOINT or http://127.0.0.1:4318
})
if err != nil {
    log.Fatal(err)
}
defer func() { _ = shutdown(context.Background()) }()
```

---

## 3. Framework & Library Instrumentation

### `net/http` (stdlib + Go 1.22+ `r.Pattern`)
Wrap your root `http.ServeMux` directly with `otelprep.HTTPMiddleware`:

```go
mux := http.NewServeMux()
mux.HandleFunc("GET /api/orders/{id}", handleGetOrder)

handler := otelprep.HTTPMiddleware(commitSHA, func(r *http.Request) string {
    return r.Pattern // evaluated post-serve; never falls back to raw r.URL.Path
})(mux)
```

`HTTPMiddleware` extracts W3C `traceparent` headers, starts a single `SpanKindServer` span (or enriches an active span if you already wrap your server with `otelhttp.NewHandler`, avoiding duplicate sibling server spans), and passes the traced request (`req`) to both `mux.ServeHTTP` and `routeFn(req)` *after* `next.ServeHTTP` returns so Go 1.22+ `http.ServeMux` has populated `req.Pattern`. Any leading `"METHOD "` prefix (for example `"GET /api/orders/{id}"`) is stripped to `"/api/orders/{id}"`, `span.SetName` is updated, `RecordHTTPAttrs` plus `http.response.status_code` are attached, and `5xx` responses mark the span with `codes.Error`. If `routeFn` is `nil` or `req.Pattern` is empty, `http.route` is omitted and the span name remains `"HTTP " + r.Method`—never falling back to raw `r.URL.Path`.

### Gin
```go
r := gin.New()
if os.Getenv("REWIND_OTEL_ENABLED") == "1" {
    r.Use(otelgin.Middleware("orders-api"))
}
r.GET("/api/orders/:id", func(c *gin.Context) {
    otelprep.RecordHTTPAttrs(
        trace.SpanFromContext(c.Request.Context()),
        c.FullPath(),
        c.Request.Method,
        commitSHA,
    )
    handleGetOrder(c)
})
```

### Chi
```go
r := chi.NewRouter()
if os.Getenv("REWIND_OTEL_ENABLED") == "1" {
    r.Use(otelchi.Middleware("orders-api", otelchi.WithChiRoutes(r)))
}
```

### gRPC (`otelgrpc`)
Use the stats handler API (avoid deprecated unary/stream interceptors):

```go
opts := []grpc.ServerOption{}
if os.Getenv("REWIND_OTEL_ENABLED") == "1" {
    opts = append(opts, grpc.StatsHandler(otelgrpc.NewServerHandler()))
}
srv := grpc.NewServer(opts...)
```

### `database/sql` (`otelsql`)
Instrument SQL queries using parameterized statements only (**never** log bound parameter values):

```go
db, err := otelsql.Open("postgres", dsn,
    otelsql.WithAttributes(semconv.DBSystemPostgreSQL),
    // Keep SQLStatement/DBBind attributes off to avoid leaking query parameters.
)
```

### `log/slog` Trace Correlation
Wrap your `slog.Handler` with `otelprep.NewTraceSlogHandler` so JSON logs carry `trace_id` and `span_id` while scrubbing sensitive keys (`email`, `authorization`, `password`, `secret`, `token`, `cookie`):

```go
logger := slog.New(
    otelprep.NewTraceSlogHandler(
        slog.NewJSONHandler(os.Stdout, nil),
    ),
)
// Always pass request ctx so trace_id/span_id correlate:
logger.InfoContext(r.Context(), "order.validated", slog.String("route", "/api/orders/{id}"))
```

---

## 4. Zero-PII Guardrails & Local Run

- **Route templates only:** record `http.route` (`r.Pattern` / `c.FullPath()`), `http.request.method`, and `commit.sha`. **Never** record `r.URL.RawQuery`, `Authorization`, `Cookie`, or raw request/response bodies.
- **Run against local `otel-lgtm`, `otel-collector`, or `jaeger`:**

```bash
REWIND_OTEL_ENABLED=1 \
GIT_COMMIT_SHA="$(git rev-parse HEAD)" \
OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:4318" \
go run ./cmd/server
```
