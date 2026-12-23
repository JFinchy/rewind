import { escapeHtml } from './dom.js';

const STATE_TEXT = {
  reached: 'reached',
  failed: 'failed',
  skipped: 'skipped',
  not_observed: 'not observed',
};

const OUTCOME_TEXT = {
  succeeded: 'recorded success',
  failed: 'recorded failure',
  unrecorded: "can't tell whether it succeeded",
};

const STALE_TEXT = {
  removed: 'stale: the head commit no longer has this entry point',
  renamed: 'stale: the entry point was renamed',
  cant_tell: "can't tell whether this step is stale: not found in the loaded code of its app",
};

/** What journey replay says about a step it will not play. */
function refusal(step) {
  if (!step.traceId) return 'nothing observed to replay';
  return step.replay === 'not_replayable' ? 'not replayable: it writes' : "not replayable: can't tell it only reads";
}

/**
 * The next read-only step of a run, from `from`, with the steps passed over on
 * the way so that none is left out silently.
 * @returns {{ index: number, step: any | null, passed: string[] }}
 */
export function nextReplayStep(steps, from = 0) {
  const passed = [];
  for (let index = from; index < steps.length; index += 1) {
    const step = steps[index];
    if (step.traceId && step.replay === 'read_only') return { index, step, passed };
    passed.push(`${step.label}: ${refusal(step)}`);
  }
  return { index: steps.length, step: null, passed };
}

/**
 * Plays the next read-only step of a run and remembers where it got to. The
 * position lives on the loaded journeys, so reloading them drops it, and a
 * replay that was discarded or refused starts the run over.
 * @param {{ journeys?: any }} view
 * @param {string} key Which run.
 * @param {{ steps: any[] }} run
 * @param {(traceId: string) => Promise<boolean>} open Resolves true once shown.
 */
export async function playNextStep(view, key, run, open) {
  const cursors = (view.journeys.cursors ??= {});
  const next = nextReplayStep(run.steps, cursors[key] ?? 0);
  delete cursors[key];
  // After the last step there is nothing to remember: the next click restarts.
  if (next.step && (await open(next.step.traceId))) cursors[key] = next.index + 1;
  return next;
}

function stepRow(step) {
  const id = step.traceId ? escapeHtml(step.traceId) : '';
  const actions = !step.traceId
    ? ''
    : `<button type="button" class="btn btn-sm btn-primary" data-action="row-step" data-trace-id="${id}">Step through</button>
       ${
         step.replay === 'read_only'
           ? `<button type="button" class="btn btn-sm" data-action="row-replay" data-trace-id="${id}">Replay</button>`
           : `<button type="button" class="btn btn-sm" disabled title="${escapeHtml(refusal(step))}">Not replayable</button>`
       }`;
  return `
    <tr>
      <td>${escapeHtml(step.label)}</td>
      <td><span class="badge b-slate">${escapeHtml(STATE_TEXT[step.state] ?? STATE_TEXT.not_observed)}</span></td>
      <td>${escapeHtml(step.certainty)}</td>
      <td>${escapeHtml(step.reason)}${step.outcome ? ` (${escapeHtml(OUTCOME_TEXT[step.outcome] ?? OUTCOME_TEXT.unrecorded)})` : ''}</td>
      <td>${actions}</td>
    </tr>`;
}

function startedAt(run) {
  return new Date(Number(BigInt(run.startTimeUnixNano) / 1_000_000n)).toISOString();
}

/** Renders a subject's journeys and the suggested ones. */
export function renderJourneys(part, ref = '') {
  if (!part) return '';
  if (part.loading) return '<div role="status">Loading…</div>';
  if (part.error) return `<div role="alert">Can't tell: ${escapeHtml(part.error)}</div>`;
  const { status, journeys, suggestions, warnings } = part.data;
  const unanswered =
    status === 'unsupported' || status === 'error'
      ? "<div>Can't tell: request history could not be searched. Restart with --otlp &lt;file&gt; to use a capture.</div>"
      : '';
  const declared = journeys
    .map((journey, j) => {
      const stale = journey.stale
        .filter((s) => s.status !== 'current')
        .map(
          (s) =>
            `<div class="file-ref">${escapeHtml(s.label)}: ${escapeHtml(STALE_TEXT[s.status] ?? STALE_TEXT.cant_tell)}${s.renamedTo ? ` to ${escapeHtml(s.renamedTo)}` : ''}</div>`
        )
        .join('');
      const runs = journey.runs
        .map(
          (run, r) => `
            <div class="file-ref">Run from ${escapeHtml(startedAt(run))}, grouped by ${run.groupedBy === 'correlation_key' ? 'a recorded key' : 'time gap only'}${run.unexamined > 0 ? `, ${run.unexamined} unexamined request(s)` : ''}</div>
            <button type="button" class="btn btn-sm" data-action="journey-replay" data-ref="${escapeHtml(ref)}" data-journey="${j}" data-run="${r}">Replay read-only steps</button>
            <table class="data-table"><tbody>${run.steps.map(stepRow).join('')}</tbody></table>`
        )
        .join('');
      return `
        <div><strong>${escapeHtml(journey.label)}</strong></div>
        ${stale}
        ${runs || "<div>No run observed. Can't tell whether there was one.</div>"}`;
    })
    .join('');
  const suggested = suggestions.length
    ? `<div><strong>Suggestions (not declared journeys, not evidence)</strong></div>${suggestions
        .map(
          (s) =>
            `<div class="file-ref">${s.entries.map(escapeHtml).join(' → ')} · seen ${escapeHtml(String(s.occurrences))} times</div>`
        )
        .join('')}`
    : '';
  return `
    ${unanswered}
    ${warnings.map((w) => `<div class="file-ref">${escapeHtml(w)}</div>`).join('')}
    ${declared || '<div>The domain pack declares no journeys.</div>'}
    ${suggested}
  `;
}
