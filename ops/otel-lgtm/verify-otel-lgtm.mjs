#!/usr/bin/env node
/**
 * Smoke verifier for Rewind's local grafana/otel-lgtm stack.
 * Verifies Grafana, Tempo, and Loki readiness, then ingests a zero-PII
 * synthetic OTLP/HTTP trace and polls Tempo until it is queryable.
 */

import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const grafanaPort = process.env.REWIND_GRAFANA_PORT || '3000';
const REQUEST_TIMEOUT_MS = 5000;
const TEMPO_POLL_MAX_ATTEMPTS = 10;
const TEMPO_POLL_INTERVAL_MS = 500;

/**
 * Formats an unknown error into a concise diagnostic string with connection hints.
 * @param {unknown} error
 * @returns {string}
 */
function formatError(error) {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = error.cause && typeof error.cause === 'object' ? error.cause : null;
  const code = cause && 'code' in cause ? String(cause.code) : '';
  const suffix =
    code === 'ECONNREFUSED'
      ? ' (connection refused — ensure Docker is running and `docker compose -f ops/otel-lgtm/docker-compose.yml up -d` has started)'
      : '';
  return `${error.message}${code ? ` [${code}]` : ''}${suffix}`;
}

/**
 * Performs an HTTP GET probe and returns status and response text.
 * @param {string} url
 * @returns {Promise<{ ok: boolean; status: number; body: string }>}
 */
async function probeGet(url) {
  const response = await fetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.text();
  return { ok: response.ok, status: response.status, body };
}

/**
 * Checks a required HTTP GET endpoint and throws with diagnostics on failure.
 * @param {string} label
 * @param {string} url
 * @returns {Promise<void>}
 */
async function checkEndpoint(label, url) {
  try {
    const result = await probeGet(url);
    if (!result.ok) {
      throw new Error(`HTTP ${result.status}: ${result.body.slice(0, 200)}`);
    }
    console.log(`[PASS] ${label} (${url}) -> HTTP ${result.status}`);
  } catch (error) {
    console.error(`[FAIL] ${label} (${url}) -> ${formatError(error)}`);
    throw error;
  }
}

/**
 * Builds a zero-PII synthetic OTLP/HTTP JSON trace payload.
 * @returns {{ traceId: string; payload: Record<string, unknown> }}
 */
function buildSyntheticTrace() {
  const traceId = randomBytes(16).toString('hex');
  const spanId = randomBytes(8).toString('hex');
  const startNs = BigInt(Date.now()) * 1_000_000n;
  const endNs = startNs + 5_000_000n;

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            {
              key: 'service.name',
              value: { stringValue: 'rewind-smoke-check' },
            },
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: 'rewind.smoke',
              version: '1.0.0',
            },
            spans: [
              {
                traceId,
                spanId,
                name: 'rewind.smoke',
                kind: 1,
                startTimeUnixNano: startNs.toString(),
                endTimeUnixNano: endNs.toString(),
                attributes: [
                  {
                    key: 'rewind.smoke',
                    value: { boolValue: true },
                  },
                ],
                status: { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  };

  return { traceId, payload };
}

/**
 * Sends a synthetic OTLP/HTTP trace and polls Tempo until the trace is readable.
 * @returns {Promise<void>}
 */
async function verifyOtlpRoundTrip() {
  const ingestUrl = 'http://127.0.0.1:4318/v1/traces';
  const { traceId, payload } = buildSyntheticTrace();

  try {
    const ingestResponse = await fetch(ingestUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const ingestBody = await ingestResponse.text();
    if (!ingestResponse.ok) {
      throw new Error(`HTTP ${ingestResponse.status}: ${ingestBody.slice(0, 200)}`);
    }
    console.log(`[PASS] OTLP/HTTP trace ingest (${ingestUrl}) -> HTTP ${ingestResponse.status} (traceId=${traceId})`);
  } catch (error) {
    console.error(`[FAIL] OTLP/HTTP trace ingest (${ingestUrl}) -> ${formatError(error)}`);
    throw error;
  }

  const tempoTraceUrl = `http://127.0.0.1:3200/api/traces/${traceId}`;
  let lastStatus = 'no response';

  for (let attempt = 1; attempt <= TEMPO_POLL_MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await probeGet(tempoTraceUrl);
      if (result.status === 200) {
        console.log(
          `[PASS] Tempo trace query (${tempoTraceUrl}) -> HTTP 200 on attempt ${attempt}/${TEMPO_POLL_MAX_ATTEMPTS}`,
        );
        return;
      }
      lastStatus = `HTTP ${result.status}`;
    } catch (error) {
      lastStatus = formatError(error);
    }

    if (attempt < TEMPO_POLL_MAX_ATTEMPTS) {
      await delay(TEMPO_POLL_INTERVAL_MS);
    }
  }

  const timeoutMsg = `Trace ${traceId} not queryable after ${TEMPO_POLL_MAX_ATTEMPTS} attempts (${lastStatus})`;
  console.error(`[FAIL] Tempo trace query (${tempoTraceUrl}) -> ${timeoutMsg}`);
  throw new Error(timeoutMsg);
}

/**
 * Runs all local otel-lgtm readiness and round-trip checks sequentially.
 * @returns {Promise<void>}
 */
async function main() {
  console.log(`Verifying local grafana/otel-lgtm stack (Grafana port=${grafanaPort})...`);
  await checkEndpoint('Grafana health', `http://127.0.0.1:${grafanaPort}/api/health`);
  await checkEndpoint('Tempo readiness', 'http://127.0.0.1:3200/ready');
  await checkEndpoint('Loki readiness', 'http://127.0.0.1:3100/ready');
  await verifyOtlpRoundTrip();
  console.log('All otel-lgtm smoke checks passed.');
}

main().catch(() => {
  process.exitCode = 1;
});
