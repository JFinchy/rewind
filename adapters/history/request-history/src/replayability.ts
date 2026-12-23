import type { NormalizedTrace, Replayability, TelemetrySpan } from '@rewind/core-model';

const METHOD_KEYS = ['http.method', 'http.request.method'];
const READ_METHODS = new Set(['GET', 'HEAD']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const READ_DB = new Set(['select', 'find', 'findone', 'get', 'count']);
const WRITE_DB = new Set([
  'insert',
  'update',
  'delete',
  'upsert',
  'merge',
  'create',
  'alter',
  'drop',
  'truncate',
]);

/** Cleartext value of an attribute; `null` when present but unreadable. */
function read(span: TelemetrySpan, key: string): string | null | undefined {
  const field = span.attributes.find((a) => a.key === key);
  if (field === undefined || field.state === 'absent') return undefined;
  return field.state === 'allowed' ? field.display : null;
}

function classify(
  value: string | null,
  reads: ReadonlySet<string>,
  writes: ReadonlySet<string>,
): Replayability {
  if (value !== null && reads.has(value)) return 'read_only';
  return value !== null && writes.has(value) ? 'not_replayable' : 'cant_tell';
}

/**
 * Judge a trace from what it records. `read_only` needs a single root request
 * with a read method and no recorded call that writes or is unclear.
 */
export function classifyReplayability(trace: NormalizedTrace): Replayability {
  const seen: Replayability[] = [];
  for (const span of trace.spans) {
    for (const key of METHOD_KEYS) {
      const method = read(span, key);
      if (method === undefined) continue;
      seen.push(classify(method?.toUpperCase() ?? null, READ_METHODS, WRITE_METHODS));
    }
    const operation = read(span, 'db.operation');
    if (operation !== undefined) {
      seen.push(classify(operation?.toLowerCase() ?? null, READ_DB, WRITE_DB));
    } else if (read(span, 'db.system') !== undefined) {
      seen.push('cant_tell');
    }
  }
  if (seen.includes('not_replayable')) return 'not_replayable';

  const ids = new Set(trace.spans.map((s) => s.spanId));
  const roots = trace.spans.filter(
    (s) => s.parentSpanId === undefined || !ids.has(s.parentSpanId),
  );
  const root = roots.length === 1 ? roots[0] : undefined;
  const rootHasMethod =
    root !== undefined && METHOD_KEYS.some((key) => read(root, key) !== undefined);
  return rootHasMethod && !seen.includes('cant_tell') ? 'read_only' : 'cant_tell';
}
