// Package otelprep provides an opt-in, zero-PII OpenTelemetry bootstrap and
// stdlib log/slog trace-correlation wrapper for Go services inspected by Rewind.
//
// Telemetry remains completely inert unless REWIND_OTEL_ENABLED=1 is set.
package otelprep

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"strings"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.26.0"
	"go.opentelemetry.io/otel/trace"
)

const defaultOTLPEndpoint = "http://127.0.0.1:4318"

var sensitiveAttrKeys = map[string]struct{}{
	"email":         {},
	"user.email":    {},
	"actor.email":   {},
	"authorization": {},
	"password":      {},
	"secret":        {},
	"token":         {},
	"cookie":        {},
	"set-cookie":    {},
	"api_key":       {},
	"apikey":        {},
	"api.key":       {},
	"ssn":           {},
}

// Config configures opt-in OpenTelemetry tracing for a Go service.
type Config struct {
	ServiceName string
	CommitSHA   string
	Endpoint    string
}

// InitTracing initializes a global OTLP HTTP TracerProvider when
// REWIND_OTEL_ENABLED=1. Otherwise it returns a no-op shutdown function.
func InitTracing(ctx context.Context, cfg Config) (func(context.Context) error, error) {
	if os.Getenv("REWIND_OTEL_ENABLED") != "1" {
		return func(context.Context) error { return nil }, nil
	}

	endpoint := strings.TrimSpace(cfg.Endpoint)
	if endpoint == "" {
		endpoint = strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"))
	}
	if endpoint == "" {
		endpoint = defaultOTLPEndpoint
	}
	endpoint = strings.TrimRight(endpoint, "/")

	exporter, err := otlptracehttp.New(
		ctx,
		otlptracehttp.WithEndpointURL(endpoint+"/v1/traces"),
	)
	if err != nil {
		return nil, err
	}

	serviceName := strings.TrimSpace(cfg.ServiceName)
	if serviceName == "" {
		serviceName = "rewind-go-service"
	}

	resAttrs := []attribute.KeyValue{
		semconv.ServiceName(serviceName),
	}
	if sha := strings.TrimSpace(cfg.CommitSHA); sha != "" {
		resAttrs = append(resAttrs, attribute.String("commit.sha", sha))
	}

	res, err := resource.New(
		ctx,
		resource.WithAttributes(resAttrs...),
	)
	if err != nil {
		return nil, err
	}

	tp := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exporter),
		sdktrace.WithResource(res),
	)
	otel.SetTracerProvider(tp)
	otel.SetTextMapPropagator(
		propagation.NewCompositeTextMapPropagator(
			propagation.TraceContext{},
			propagation.Baggage{},
		),
	)

	return tp.Shutdown, nil
}

// HTTPAttrs returns zero-PII span attributes for an HTTP route template.
// When route is empty, http.route is omitted rather than falling back to a raw
// URL path. Query strings, raw URLs, and Authorization/Cookie headers are never included.
func HTTPAttrs(route, method, commitSHA string) []attribute.KeyValue {
	attrs := []attribute.KeyValue{
		attribute.String("http.request.method", method),
	}
	if cleanRoute := strings.TrimSpace(route); cleanRoute != "" {
		attrs = append(attrs, attribute.String("http.route", cleanRoute))
	}
	if sha := strings.TrimSpace(commitSHA); sha != "" {
		attrs = append(attrs, attribute.String("commit.sha", sha))
	}
	return attrs
}

// RecordHTTPAttrs attaches zero-PII HTTP route, method, and commit SHA
// attributes onto an active OpenTelemetry span.
func RecordHTTPAttrs(span trace.Span, route, method, commitSHA string) {
	if span == nil || !span.IsRecording() {
		return
	}
	span.SetAttributes(HTTPAttrs(route, method, commitSHA)...)
}

type statusResponseWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (w *statusResponseWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.status = code
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusResponseWriter) Write(b []byte) (int, error) {
	if !w.wroteHeader {
		w.status = http.StatusOK
		w.wroteHeader = true
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func normalizeRoutePattern(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if before, after, ok := strings.Cut(trimmed, " "); ok {
		if before != "" && !strings.Contains(before, "/") {
			return strings.TrimSpace(after)
		}
	}
	return trimmed
}

// HTTPMiddleware wraps a net/http handler to extract W3C traceparent headers
// and record zero-PII route attributes. Pass a static route template resolver
// (e.g. Go 1.22+ req.Pattern) which is evaluated after next.ServeHTTP so mux
// patterns are populated; dynamic path/query parameters are never exported.
// If an active span is already present in r.Context() (e.g. from an outer
// HTTP instrumentation middleware), it enriches that span instead of creating a
// duplicate sibling SpanKindServer span.
func HTTPMiddleware(commitSHA string, routeFn func(*http.Request) string) func(http.Handler) http.Handler {
	tracer := otel.Tracer("rewind/otelprep")
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if os.Getenv("REWIND_OTEL_ENABLED") != "1" {
				next.ServeHTTP(w, r)
				return
			}

			if trace.SpanContextFromContext(r.Context()).IsValid() {
				existing := trace.SpanFromContext(r.Context())
				rec := &statusResponseWriter{
					ResponseWriter: w,
					status:         http.StatusOK,
				}
				next.ServeHTTP(rec, r)

				route := ""
				if routeFn != nil {
					route = normalizeRoutePattern(routeFn(r))
				}
				if route != "" {
					existing.SetName(r.Method + " " + route)
				}
				RecordHTTPAttrs(existing, route, r.Method, commitSHA)
				existing.SetAttributes(attribute.Int("http.response.status_code", rec.status))
				if rec.status >= 500 {
					existing.SetStatus(codes.Error, http.StatusText(rec.status))
				}
				return
			}

			ctx := otel.GetTextMapPropagator().Extract(
				r.Context(),
				propagation.HeaderCarrier(r.Header),
			)

			ctx, span := tracer.Start(
				ctx,
				"HTTP "+r.Method,
				trace.WithSpanKind(trace.SpanKindServer),
				trace.WithAttributes(HTTPAttrs("", r.Method, commitSHA)...),
			)
			defer span.End()

			rec := &statusResponseWriter{
				ResponseWriter: w,
				status:         http.StatusOK,
			}
			req := r.WithContext(ctx)
			next.ServeHTTP(rec, req)

			route := ""
			if routeFn != nil {
				route = normalizeRoutePattern(routeFn(req))
			}

			if route != "" {
				span.SetName(r.Method + " " + route)
			} else {
				span.SetName("HTTP " + r.Method)
			}
			RecordHTTPAttrs(span, route, r.Method, commitSHA)
			span.SetAttributes(attribute.Int("http.response.status_code", rec.status))
			if rec.status >= 500 {
				span.SetStatus(codes.Error, http.StatusText(rec.status))
			}
		})
	}
}

// TraceSlogHandler wraps a stdlib slog.Handler to inject active trace_id and
// span_id fields while redacting sensitive PII/credential attribute keys.
type TraceSlogHandler struct {
	inner slog.Handler
}

// NewTraceSlogHandler creates a trace-correlating, PII-scrubbing slog.Handler.
func NewTraceSlogHandler(inner slog.Handler) slog.Handler {
	return &TraceSlogHandler{inner: inner}
}

// Enabled delegates level filtering to the wrapped slog.Handler.
func (h *TraceSlogHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.inner.Enabled(ctx, level)
}

// Handle injects trace_id/span_id from ctx and scrubs sensitive attributes.
func (h *TraceSlogHandler) Handle(ctx context.Context, rec slog.Record) error {
	clean := slog.NewRecord(rec.Time, rec.Level, rec.Message, rec.PC)
	rec.Attrs(func(a slog.Attr) bool {
		clean.AddAttrs(scrubAttr(a))
		return true
	})

	if sc := trace.SpanContextFromContext(ctx); sc.IsValid() {
		clean.AddAttrs(
			slog.String("trace_id", sc.TraceID().String()),
			slog.String("span_id", sc.SpanID().String()),
		)
	}
	return h.inner.Handle(ctx, clean)
}

// WithAttrs scrubs sensitive keys before delegating to the inner handler.
func (h *TraceSlogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	scrubbed := make([]slog.Attr, 0, len(attrs))
	for _, a := range attrs {
		scrubbed = append(scrubbed, scrubAttr(a))
	}
	return &TraceSlogHandler{inner: h.inner.WithAttrs(scrubbed)}
}

// WithGroup delegates group creation while preserving the TraceSlogHandler wrapper.
func (h *TraceSlogHandler) WithGroup(name string) slog.Handler {
	return &TraceSlogHandler{inner: h.inner.WithGroup(name)}
}

func scrubAttr(a slog.Attr) slog.Attr {
	keyLower := strings.ToLower(strings.TrimSpace(a.Key))
	if _, sensitive := sensitiveAttrKeys[keyLower]; sensitive {
		return slog.String(a.Key, "[masked]")
	}
	resolved := a.Value.Resolve()
	if resolved.Kind() == slog.KindGroup {
		group := resolved.Group()
		cleaned := make([]slog.Attr, 0, len(group))
		for _, child := range group {
			cleaned = append(cleaned, scrubAttr(child))
		}
		return slog.Attr{Key: a.Key, Value: slog.GroupValue(cleaned...)}
	}
	return slog.Attr{Key: a.Key, Value: resolved}
}
