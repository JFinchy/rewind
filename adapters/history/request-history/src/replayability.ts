import type { NormalizedTrace, Replayability, TelemetrySpan } from '@rewind/core-model';

const METHOD_KEYS = ['http.method', 'http.request.method'];
const DB_OPERATION_KEYS = ['db.operation', 'db.operation.name'];
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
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
/** Calls whose effect is not known from the trace, whatever else it records. */
const UNKNOWN_EFFECT_KEY_RE =
  /^(?:(?:messaging|rpc|egress|faas|graphql|action)(?:\.|$)|(?:command|email)$)/;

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

/** What one record shows about its effect. An empty list shows nothing. */
function effects(span: TelemetrySpan): Replayability[] {
  const seen: Replayability[] = [];
  for (const key of METHOD_KEYS) {
    const method = read(span, key);
    if (method === undefined) continue;
    seen.push(classify(method?.toUpperCase() ?? null, READ_METHODS, WRITE_METHODS));
  }
  let operations = 0;
  for (const key of DB_OPERATION_KEYS) {
    const operation = read(span, key);
    if (operation === undefined) continue;
    operations += 1;
    const effect = classify(operation?.toLowerCase() ?? null, READ_DB, WRITE_DB);
    // The newer name can block playback but is not taken as proof of a read.
    seen.push(key === 'db.operation.name' && effect === 'read_only' ? 'cant_tell' : effect);
  }
  const keys = span.attributes.filter((a) => a.state !== 'absent').map((a) => a.key);
  // A database call with no readable operation (a statement alone) is unknown.
  if (operations === 0 && keys.some((k) => k.startsWith('db.'))) seen.push('cant_tell');
  // A structured field such as `db: {operation}` arrives as one unread object.
  if (keys.includes('db') || keys.includes('http')) seen.push('cant_tell');
  if (read(span, 'email.sent') === 'true') seen.push('not_replayable');
  else if (keys.some((k) => k.startsWith('email.'))) seen.push('cant_tell');
  if (keys.some((k) => UNKNOWN_EFFECT_KEY_RE.test(k))) seen.push('cant_tell');
  return seen;
}

/**
 * Judge a trace from what it records. `read_only` needs positive evidence on
 * every recorded span: a read method or a recognized read operation, one root
 * request with a method, and nothing that writes or is unrecognized. No data
 * is never read as "no write".
 */
export function classifyReplayability(trace: NormalizedTrace): Replayability {
  const perSpan = trace.spans.map(effects);
  const fromLogs = trace.logs.flatMap((log) => effects({ attributes: log.attributes } as TelemetrySpan));
  const all = [...perSpan.flat(), ...fromLogs];
  if (all.includes('not_replayable')) return 'not_replayable';

  const roots = trace.spans.filter((s) => s.parentSpanId === undefined);
  const ids = new Set(trace.spans.map((s) => s.spanId));
  const complete =
    roots.length === 1 &&
    trace.spans.every((s) => s.parentSpanId === undefined || ids.has(s.parentSpanId)) &&
    METHOD_KEYS.some((key) => read(roots[0]!, key) !== undefined);
  const everySpanReads = perSpan.every((seen) => seen.length > 0);
  return complete && everySpanReads && !all.includes('cant_tell') ? 'read_only' : 'cant_tell';
}
