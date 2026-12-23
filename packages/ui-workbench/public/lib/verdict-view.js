import { escapeHtml } from './dom.js';

const OVERRIDES = ['dependency_error', 'thrown_error', 'request_rejected', 'cant_tell'];

/**
 * The computed verdict, a human override beside it, and the ids-only export.
 * The override is a category held in this page only; no free text is taken.
 * @param {{ loading?: boolean, error?: string, data?: any } | undefined} part
 * @param {string | undefined} override
 */
export function renderVerdict(part, override) {
  const button = (action, label, extra = '') =>
    `<button type="button" class="btn btn-sm" data-action="${action}" ${extra}>${escapeHtml(label)}</button>`;
  if (!part) return `<div class="info-card">${button('load-verdict', 'Show verdict')}</div>`;
  if (part.loading) return '<div class="info-card" role="status">Loading verdict…</div>';
  if (part.error || !part.data) {
    return `<div class="info-card" role="alert">Can't tell: ${escapeHtml(part.error)} ${button('load-verdict', 'Try again')}</div>`;
  }
  const { computed, override: human } = part.data.review;
  const list = (items, text) => items.map((i) => `<div class="file-ref">${text(i)}</div>`).join('');
  return `
    <div class="info-card" aria-label="Verdict">
      <div class="info-title"><span>VERDICT (computed)</span><span class="badge b-slate">${escapeHtml(computed.certainty)}</span></div>
      <div><strong class="mono">${escapeHtml(computed.category)}</strong> · ${escapeHtml(computed.reason)}</div>
      ${computed.contenders.length > 0 ? `<div>Matched, none chosen: ${escapeHtml(computed.contenders.join(', '))}</div>` : ''}
      ${list(computed.citations, (c) => `${escapeHtml(c.category)} · ${escapeHtml(c.ruleId)} · ${escapeHtml(c.nodeId)}${c.spanId ? ` · span ${escapeHtml(c.spanId)}` : ''}`)}
      ${list(computed.warnings, escapeHtml)}
      <div class="file-ref">Judged from the captured trace.</div>
      ${human ? `<div>Human override: <strong class="mono">${escapeHtml(human.category)}</strong> (kept beside the computed verdict, in this page only)</div>` : ''}
      <div role="group" aria-label="Override verdict">
        ${OVERRIDES.map((c) => button('override-verdict', c, `data-category="${c}" aria-pressed="${override === c}"`)).join(' ')}
        ${override ? button('override-verdict', 'Clear override') : ''}
      </div>
      <pre class="mono" aria-label="Ticket export, ids only">${escapeHtml(part.data.export.text)}</pre>
    </div>`;
}

/**
 * Declared journeys the reviewed commit may affect.
 * @param {{ loading?: boolean, error?: string, data?: any } | undefined} part
 */
export function renderImpact(part) {
  const card = (body) => `<div class="info-card"><div class="info-title"><span>AFFECTED JOURNEYS</span></div>${body}</div>`;
  if (!part || part.loading) return card('<div role="status">Loading…</div>');
  if (part.error || !part.data) {
    return card(`<div role="alert">Can't tell: ${escapeHtml(part.error)} <button type="button" class="btn btn-sm" data-action="retry-impact">Try again</button></div>`);
  }
  const { status, reason, journeys, commitSha } = part.data;
  if (status === 'cant_tell') return card(`<div role="status">Can't tell: ${escapeHtml(reason)}</div>`);
  const items = journeys
    .map((j) => `<li>${escapeHtml(j.label)}: ${j.steps.map((s) => escapeHtml(s.label)).join(', ')}</li>`)
    .join('');
  const unknown = part.data.unknownSteps?.length
    ? `<div>Can't tell about: ${part.data.unknownSteps.map(escapeHtml).join(', ')}</div>`
    : '';
  return card(`
    ${unknown}
    ${items ? `<ul>${items}</ul>` : '<div>No declared journey step has code in a touched file.</div>'}
    <div class="file-ref">By files commit ${escapeHtml(String(commitSha).slice(0, 7))} touched. A step may be affected; indirect effects are not ruled out.</div>`);
}
