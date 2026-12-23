import { describe, expect, it } from 'vitest';
import { createBuiltinCases } from '../data-provider.js';
import { buildPrReviewModel } from '../pr-review.js';

// Browser modules are plain JavaScript, so they are loaded by URL.
const load = (name: string) => import(new URL(`../../public/${name}`, import.meta.url).href);

async function withheld() {
  const found = (await createBuiltinCases())[0]!;
  const prReview = buildPrReviewModel({
    headCommitSha: found.commitSha,
    codeMap: found.codeMap,
    stepModel: found.stepModel,
    historyLedger: { ...found.historyLedger, baseCommitSha: null, entries: [] },
  });
  return { ...found, prReview };
}

describe('PR review without a history ledger', () => {
  it('says unknown, never untouched', async () => {
    const found = await withheld();
    expect(found.prReview.rows.length).toBeGreaterThan(0);
    expect(new Set(found.prReview.rows.map((r) => r.status))).toEqual(new Set(['unknown']));
  });

  it("renders can't tell instead of zero changes", async () => {
    const { renderPrView } = await load('lenses/pr.js');
    const ui = { prFilter: 'dim', prCollapseNoise: true, prGhostOpen: false, prFoldedNodeIds: new Set() };
    const container = { innerHTML: '' };
    renderPrView(container, await withheld(), ui);
    expect(container.innerHTML).toContain("Can't tell if changed");
    expect(container.innerHTML).toContain("can&#39;t tell what changed");
    expect(container.innerHTML).not.toContain('pr-row-untouched');
    renderPrView(container, await withheld(), { ...ui, prFilter: 'changed' });
    expect(container.innerHTML).toContain("Can't tell which steps changed");
  });
});

describe('step warnings', () => {
  it('are shown, escaped', async () => {
    const { renderStepWarnings } = await load('lib/step-warnings.js');
    expect(renderStepWarnings([])).toBe('');
    const html = renderStepWarnings(['A span matched "<b>" but is not the trace root']);
    expect(html).toContain('not the trace root');
    expect(html).not.toContain('<b>');
    const { renderStepView } = await load('lenses/step.js');
    const found = await withheld();
    const container = { innerHTML: '' };
    renderStepView(container, {
      activeCase: { ...found, stepModel: { ...found.stepModel, warnings: ['warning-under-test'] } },
      stepId: null,
      stepFilter: 'all',
      inspectorTab: 'evidence',
      foldedNodeIds: new Set(),
      explainCache: new Map(),
      explainLoadingKey: null,
      explainErrors: new Map(),
    });
    expect(container.innerHTML).toContain('warning-under-test');
  });
});
