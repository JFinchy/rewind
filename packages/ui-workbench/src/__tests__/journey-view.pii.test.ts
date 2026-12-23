import { describe, expect, it } from 'vitest';

// Browser modules are plain JavaScript, so they are loaded by URL.
const load = () => import(new URL('../../public/lib/journey-view.js', import.meta.url).href);

const step = (label: string, extra: object = {}) => ({
  label,
  state: 'reached',
  certainty: 'Evidenced',
  reason: 'r',
  traceId: 'a'.repeat(32),
  replay: 'read_only',
  ...extra,
});

const steps = [
  step('Browse'),
  step('Pay', { replay: 'not_replayable', state: 'failed' }),
  step('Receipt', { traceId: undefined, state: 'not_observed' }),
  step('Orders'),
];

describe('journey replay', () => {
  it('plays read-only steps and names each one it passes over', async () => {
    const { nextReplayStep } = await load();
    expect(nextReplayStep(steps, 0)).toMatchObject({ index: 0, passed: [] });
    expect(nextReplayStep(steps, 1)).toMatchObject({
      index: 3,
      passed: ['Pay: not replayable: it writes', 'Receipt: nothing observed to replay'],
    });
    expect(nextReplayStep(steps, 4).step).toBeNull();
  });

  it("marks a mutation as not replayable and an empty journey as can't tell", async () => {
    const { renderJourneys } = await load();
    const html = renderJourneys({
      data: {
        status: 'found',
        warnings: [],
        suggestions: [{ entries: ['GET /a', '<b>'], occurrences: 2 }],
        journeys: [
          {
            label: 'Buy',
            stale: [{ label: 'Pay', status: 'renamed', renamedTo: 'POST /pay2' }],
            runs: [{ groupedBy: 'time_gap', startTimeUnixNano: '1', unexamined: 0, steps }],
          },
          { label: 'Return', stale: [], runs: [] },
        ],
      },
    });
    expect(html).toContain('Not replayable');
    expect(html).toContain('renamed to POST /pay2');
    expect(html).toContain('No run observed');
    expect(html).toContain('not evidence');
    expect(html).not.toContain('<b>');
  });
});

describe('the replay cursor', () => {
  const part = () => ({ data: {} });
  const played: string[] = [];
  const open = (ok: boolean) => async (id: string) => {
    played.push(id);
    return ok;
  };
  const run = { steps: [step('One', { traceId: '1' }), step('Two', { traceId: '2' })] };

  it('advances only when a replay was shown', async () => {
    const { playNextStep } = await load();
    const view = { journeys: part() };
    played.length = 0;
    await playNextStep(view, '0:0', run, open(true));
    await playNextStep(view, '0:0', run, open(false));
    await playNextStep(view, '0:0', run, open(true));
    // The discarded second replay starts the run over.
    expect(played).toEqual(['1', '2', '1']);
  });

  it('starts over after the journeys are loaded again', async () => {
    const { playNextStep } = await load();
    const view = { journeys: part() };
    played.length = 0;
    await playNextStep(view, '0:0', run, open(true));
    view.journeys = part();
    await playNextStep(view, '0:0', run, open(true));
    expect(played).toEqual(['1', '1']);
  });
});
