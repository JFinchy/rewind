import { escapeHtml, formatDurationMs } from './dom.js';

const IMPORT_HINT = 'To search a capture instead, restart the workbench with --otlp <file>.';

const REPLAY_TEXT = {
  read_only: 'every recorded span reads',
  not_replayable: 'not replayable',
  cant_tell: "can't tell",
};

const CARD_TEXT = {
  not_found: 'The subject source has no card for this subject.',
  unsupported: "Can't tell: this subject source provides no card.",
  error: "Can't tell: the subject source did not answer.",
};

const HISTORY_TEXT = {
  found: 'Requests found.',
  not_found: 'No request found in what was searched. This does not show there were none.',
  unsupported: "Can't tell: no configured source can search for this subject.",
  error: "Can't tell: a source did not answer.",
};

function pending(part) {
  if (part?.loading) return '<div role="status">Loading…</div>';
  return part?.error ? `<div role="alert">Can't tell: ${escapeHtml(part.error)}</div>` : '';
}

/** Renders a subject card: allowed, masked and absent facts, with freshness. */
export function renderCard(part) {
  if (!part?.data) return pending(part);
  const card = part.data;
  const rows = card.facts
    .map(
      (f) =>
        `<tr><td>${escapeHtml(f.label)}</td><td class="mono">${escapeHtml(f.field.display)}</td><td><span class="badge b-slate">${escapeHtml(f.field.state)}</span></td></tr>`
    )
    .join('');
  const asOf = card.sourceAsOf
    ? `source says current as of ${card.sourceAsOf}`
    : 'source did not say how current this is';
  return `
    ${card.status === 'found' ? `<table class="data-table"><tbody>${rows}</tbody></table>` : `<div>${escapeHtml(CARD_TEXT[card.status] ?? CARD_TEXT.error)}</div>`}
    <div class="file-ref">Fetched ${escapeHtml(card.fetchedAt)} · ${escapeHtml(asOf)}</div>
  `;
}

/** Renders past requests with their row actions. */
export function renderHistory(part, compareIds = [], ref = '') {
  if (!part?.data) return pending(part);
  const { status, rows, warnings } = part.data;
  const body = rows
    .map((row) => {
      const id = escapeHtml(row.traceId);
      const started = row.startTimeUnixNano
        ? new Date(Number(BigInt(row.startTimeUnixNano) / 1_000_000n)).toISOString()
        : 'unknown';
      const blocked = row.replay === 'not_replayable';
      return `
        <tr>
          <td class="tabular">${escapeHtml(started)}</td>
          <td class="mono">${escapeHtml(row.entry.display)} · ${escapeHtml(row.service.display)}<br />${id.slice(0, 16)}…</td>
          <td class="tabular">${row.durationMs === undefined ? 'unknown' : escapeHtml(formatDurationMs(row.durationMs))}</td>
          <td>${escapeHtml(row.source)} · ${escapeHtml(REPLAY_TEXT[row.replay] ?? REPLAY_TEXT.cant_tell)}</td>
          <td>
            <button type="button" class="btn btn-sm btn-primary" data-action="row-step" data-trace-id="${id}">Step through</button>
            <button type="button" class="btn btn-sm" data-action="row-replay" data-trace-id="${id}" ${blocked ? 'disabled title="The trace records a step that writes"' : ''}>${blocked ? 'Not replayable' : 'Replay'}</button>
            <button type="button" class="btn btn-sm" data-action="row-compare" data-ref="${escapeHtml(ref)}" data-trace-id="${id}" aria-pressed="${compareIds.includes(row.traceId)}">${compareIds.includes(row.traceId) ? 'Selected' : 'Compare'}</button>
          </td>
        </tr>`;
    })
    .join('');
  const hint = status === 'unsupported' || status === 'error' ? `<div>${escapeHtml(IMPORT_HINT)}</div>` : '';
  return `
    <div>${escapeHtml(HISTORY_TEXT[status] ?? HISTORY_TEXT.error)}</div>
    ${warnings.map((w) => `<div class="file-ref">${escapeHtml(w)}</div>`).join('')}
    ${hint}
    ${body ? `<table class="data-table"><tbody>${body}</tbody></table>` : ''}
  `;
}

/** Renders a node-by-node comparison of two requests of one subject. */
export function renderComparison(part) {
  if (!part?.data) return pending(part);
  const { status, reason, rows } = part.data;
  if (status !== 'compared') return `<div role="status">Can't tell: ${escapeHtml(reason)}</div>`;
  const text = { both_evidenced: 'evidenced in both', differs: 'records differ', cant_tell: "can't tell" };
  return `<table class="data-table"><thead><tr><th>Node</th><th>First</th><th>Second</th><th>Result</th></tr></thead><tbody>${rows
    .map(
      (r) =>
        `<tr><td class="mono">${escapeHtml(r.symbol)}</td><td>${escapeHtml(r.left)}</td><td>${escapeHtml(r.right)}</td><td>${escapeHtml(text[r.result] ?? text.cant_tell)}</td></tr>`
    )
    .join('')}</tbody></table>`;
}
