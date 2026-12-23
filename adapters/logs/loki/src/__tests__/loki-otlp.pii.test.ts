import { describe, expect, it } from 'vitest';
import { createSessionMasker } from '@rewind/masker';
import { createLokiAdapter } from '../index.js';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const LABEL_QUERY = `{service_name=~".+"} | trace_id=~"(?i)${TRACE}"`;

/** Loki after OTLP ingestion: the id is structured metadata, not in the line. */
function otlpLoki(entry: unknown, queries: string[] = []) {
  return createLokiAdapter({
    masker: createSessionMasker(),
    fetchImpl: (async (url: string) => {
      const query = new URL(url).searchParams.get('query') ?? '';
      queries.push(query);
      const result = query === LABEL_QUERY ? [entry] : [];
      return new Response(JSON.stringify({ status: 'success', data: { result } }));
    }) as typeof fetch,
  });
}

const stream = {
  service_name: 'shop',
  trace_id: TRACE,
  db_operation: 'DELETE',
  db_system: 'postgresql',
  email_sent: 'true',
  http_request_method: 'DELETE',
  flag_key: 'new_checkout',
  flag_value: 'true',
};

describe('logs ingested over OTLP', () => {
  it('finds them by structured metadata and restores dotted attribute names', async () => {
    const queries: string[] = [];
    const logs = await otlpLoki({ stream, values: [['1', 'row removed']] }, queries)
      .queryLogsByTraceId(TRACE);
    const byLabel = ['traceID', 'traceid'].map((l) => LABEL_QUERY.replace('trace_id', l));
    expect(queries.sort()).toEqual(
      [`{service_name=~".+"} |~ "(?i)${TRACE}"`, LABEL_QUERY, ...byLabel].sort(),
    );
    expect(logs).toHaveLength(1);
    const shown = Object.fromEntries(logs[0]!.attributes.map((a) => [a.key, a.display]));
    expect(shown).toHaveProperty(['db.operation'], 'DELETE');
    for (const key of [
      'db.system',
      'email.sent',
      'http.request.method',
      'flag.key',
      'flag.value',
    ]) {
      expect(shown).toHaveProperty([key]);
    }
  });

  it.each(['traceID', 'traceid'])('finds lines that only %s metadata names', async (label) => {
    const adapter = createLokiAdapter({
      masker: createSessionMasker(),
      fetchImpl: (async (url: string) => {
        const query = new URL(url).searchParams.get('query') ?? '';
        const entry = { stream: { service_name: 'shop', [label]: TRACE }, values: [['1', 'x']] };
        const result = query.includes(`| ${label}=~`) ? [entry] : [];
        return new Response(JSON.stringify({ status: 'success', data: { result } }));
      }) as typeof fetch,
    });
    expect(await adapter.queryLogsByTraceId(TRACE)).toHaveLength(1);
  });

  it.each([
    ['a stream that is not an object', 'x'],
    ['a stream without values', { stream }],
    ['an entry that is not a pair', { stream, values: ['x'] }],
    ['a line that is not text', { stream, values: [['1', 7]] }],
    ['an empty timestamp', { stream, values: [[' ', 'x']] }],
  ])('reports %s as incomplete', async (_name, entry) => {
    let incomplete = false;
    await otlpLoki(entry).queryLogsByTraceId(TRACE, {
      onIncomplete: () => {
        incomplete = true;
      },
    });
    expect(incomplete).toBe(true);
  });
});
