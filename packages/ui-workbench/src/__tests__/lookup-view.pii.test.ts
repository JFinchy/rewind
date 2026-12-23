import { describe, expect, it } from 'vitest';

// Browser modules are plain JavaScript, so they are loaded by URL.
const load = (file: string) => import(new URL(`../../public/${file}`, import.meta.url).href);

const answer = (candidates: object[], extra: object = {}) => ({
  detection: { status: 'x', candidates },
  ...extra,
});

describe('what stays on screen after a lookup', () => {
  it('drops an unrecognized entry from the input and the result', async () => {
    const { lookupState } = await load('lib/lookup-state.js');
    const state = lookupState('who@example.com', answer([]));
    expect(JSON.stringify(state)).not.toContain('who@');
  });

  it('keeps the value only while a kind must be chosen, never a sensitive one in the input', async () => {
    const { lookupState } = await load('lib/lookup-state.js');
    expect(lookupState('123456', answer([{ sensitive: false }]))).toMatchObject({
      lookupQuery: '123456',
      lookupResult: { query: '123456' },
    });
    expect(lookupState('a@b.c', answer([{ sensitive: true }])).lookupQuery).toBe('');
    const resolved = lookupState('a@b.c', answer([{ sensitive: true }], { resolution: {} }));
    expect(JSON.stringify(resolved)).not.toContain('a@b');
  });
});

describe('lookup card rendering', () => {
  it('never reports several matches as one', async () => {
    const { renderLookupResult } = await load('lenses/trace.js');
    const subject = { subjectType: 'customer', ref: `hmac-sha256:${'0'.repeat(64)}` };
    const html = renderLookupResult(
      answer([], { resolution: { status: 'found', subjects: [subject, subject] } }),
    );
    expect(html).toContain('2 subjects match');
    expect(html).not.toContain('Subject found');
  });

  it("says can't tell and offers import when history cannot be answered", async () => {
    const { renderHistory } = await load('lib/subject-view.js');
    for (const status of ['unsupported', 'error']) {
      const html = renderHistory({ data: { status, rows: [], warnings: [] } });
      expect(html).toContain('Can&#39;t tell');
      expect(html).toContain('--otlp');
    }
    expect(renderHistory({ error: 'HTTP 500' })).toContain('HTTP 500');
  });
});
