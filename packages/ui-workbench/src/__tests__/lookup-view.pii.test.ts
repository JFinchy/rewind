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

  it("keeps each subject's comparison selection to itself", async () => {
    const { renderLookupResult } = await load('lenses/trace.js');
    const { toggleCompare } = await load('lib/lookup-state.js');
    const [a, b] = ['1', '2'].map((n) => ({
      subjectType: 'customer',
      ref: `hmac-sha256:${n.repeat(64)}`,
    }));
    const row = {
      traceId: 'a'.repeat(32),
      entry: { display: '[masked]' },
      service: { display: 'shop' },
      source: 'backend',
      replay: 'cant_tell',
    };
    const history = () => ({ data: { status: 'found', rows: [row], warnings: [] } });
    const views: Record<string, any> = { [a!.ref]: { history: history() }, [b!.ref]: { history: history() } };
    toggleCompare(views[a!.ref], row.traceId);
    expect(views[b!.ref].compareIds).toBeUndefined();
    const html = renderLookupResult(
      answer([], { resolution: { status: 'found', subjects: [a, b] } }),
      views,
    );
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain(`data-action="row-compare" data-ref="${b!.ref}"`);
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

describe('an unmapped case', () => {
  it("makes every lens say it can't tell which code produced the trace", async () => {
    const activeCase = {
      unmapped: true,
      traceId: 'a'.repeat(32),
      hops: [],
      correlatedLogs: [],
      codeMap: { entryPoints: [] },
      stepModel: { steps: [] },
      historyLedger: { entries: [] },
      visualStage: { steps: [] },
      prReview: { rows: [] },
    };
    const step = await load('lenses/step.js');
    const history = await load('lenses/history.js');
    const stage = await load('lenses/stage.js');
    const pr = await load('lenses/pr.js');
    const trace = await load('lenses/trace.js');
    const draw: ((container: { innerHTML: string }) => void)[] = [
      (c) => step.renderStepView(c, { activeCase }),
      (c) => history.renderHistoryView(c, { activeCase }),
      (c) => stage.renderStageView(c, activeCase, {}),
      (c) => pr.renderPrView(c, activeCase, {}),
      (c) => trace.renderTraceView(c, { activeCase }),
    ];
    for (const render of draw) {
      const container = { innerHTML: '' };
      render(container);
      expect(container.innerHTML).toContain('Can&#39;t tell which code produced this trace');
      expect(container.innerHTML).not.toContain('Map verified');
    }
  });
});
