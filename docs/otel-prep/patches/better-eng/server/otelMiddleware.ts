import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';

const tracer = trace.getTracer('better-eng.express');

/**
 * Mounts the dev-only browser OTLP trace proxy (`POST /otel/v1/traces`).
 *
 * MUST be mounted in `server.ts` BEFORE `app.use("/api", requireUser, appCheckGuard)`
 * so browser spans reach the local collector without failing API auth, and MUST remain
 * disabled when `NODE_ENV === 'production'` or `REWIND_OTEL_ENABLED !== '1'`.
 */
export function mountOtelProxy(app: Express): void {
  if (process.env.REWIND_OTEL_ENABLED !== '1' || process.env.NODE_ENV === 'production') {
    return;
  }

  const baseEndpoint = (
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://127.0.0.1:4318'
  ).replace(/\/+$/, '');
  const targetUrl = `${baseEndpoint}/v1/traces`;

  app.post(
    '/otel/v1/traces',
    express.raw({
      type: ['application/json', 'application/x-protobuf'],
      limit: '2mb',
    }),
    async (req: Request, res: Response) => {
      try {
        const contentType = req.header('content-type') || 'application/json';
        const body = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array(0);
        const upstream = await fetch(targetUrl, {
          method: 'POST',
          headers: { 'content-type': contentType },
          body,
        });
        res.status(upstream.status).end();
      } catch {
        res.status(502).json({ error: 'Local OTLP collector unreachable' });
      }
    },
  );
}

/**
 * Express middleware that records route-template spans for `/api` traffic.
 *
 * ZERO-PII RULE:
 * - Uses Express route template (`req.baseUrl + req.route.path`) on `finish` — NEVER raw URLs or query strings.
 * - Never records `Authorization`, `X-Firebase-AppCheck`, prompts, or Firestore/SQLite row bodies.
 */
export function otelRouteMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (process.env.REWIND_OTEL_ENABLED !== '1') {
    next();
    return;
  }
  if (!req.originalUrl.startsWith('/api')) {
    next();
    return;
  }

  const extractedContext = propagation.extract(context.active(), req.headers);
  const span = tracer.startSpan(
    `${req.method} /api`,
    {
      kind: SpanKind.SERVER,
      attributes: {
        'http.request.method': req.method,
      },
    },
    extractedContext,
  );

  const activeContext = trace.setSpan(extractedContext, span);

  let ended = false;
  const finalizeSpan = (): void => {
    if (ended) {
      return;
    }
    ended = true;

    const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : req.baseUrl || '(unmatched)';
    const status = res.statusCode;

    span.updateName(`${req.method} ${route}`);
    span.setAttribute('http.route', route);
    span.setAttribute('http.response.status_code', status);
    span.setAttribute('auth.local_mode', Boolean(req.isLocalUser));

    if (status >= 500 || res.writableFinished === false) {
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end();
  };

  res.on('finish', finalizeSpan);
  res.on('close', finalizeSpan);

  context.with(activeContext, () => {
    next();
  });
}
