import { escapeHtml } from './dom.js';

const SECTION_TEXT = {
  complete: '',
  truncated: 'Truncated: more exist than were read.',
  unavailable: "Can't tell: this part could not be read.",
};

function events(title, list, completeness, describe) {
  const rows = list.map((item) => `<tr>${describe(item).map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('');
  const note = SECTION_TEXT[completeness] ?? SECTION_TEXT.unavailable;
  const count =
    completeness === 'complete' ? String(list.length)
    : completeness === 'truncated' ? `${list.length} read, more may exist`
    : "can't tell";
  return `
    <h4>${escapeHtml(title)} (${escapeHtml(count)})</h4>
    ${note ? `<div class="file-ref">${escapeHtml(note)}</div>` : ''}
    ${rows ? `<table class="data-table"><tbody>${rows}</tbody></table>` : ''}`;
}

function release(view) {
  if (view.status !== 'ok') return `<div>Can't tell what was released: ${escapeHtml(view.reason)}</div>`;
  const at = view.atStart;
  const live =
    at.certainty === 'Evidenced'
      ? `Evidenced: the release record shows commit ${at.commitSha.slice(0, 12)} live at the incident start.`
      : `Can't tell which commit was live at the start: ${at.reason}`;
  const c = view.candidate;
  const candidate =
    c.status === 'candidate'
      ? `First bad release candidate (not a cause): ${c.commitSha.slice(0, 12)}, ${c.minutesBeforeStart} minutes before the start.`
      : `No release candidate: ${c.reason}`;
  const notes = [...(c.warnings ?? []), ...(view.truncated ? ['The release list is truncated.'] : [])];
  const telemetry = {
    agrees: 'Traces read just before the start record the same commit.',
    agrees_partial: 'Partial comparison: the traces that were read record the same commit.',
    conflicts: 'Traces just before the start record a different commit.',
    not_checked: 'Telemetry was not compared with the release record.',
  };
  return `
    <div>${escapeHtml(live)}</div>
    <div class="file-ref">${escapeHtml(telemetry[view.telemetry] ?? telemetry.not_checked)}</div>
    ${(view.telemetryNotes ?? []).map((n) => `<div class="file-ref">${escapeHtml(n)}</div>`).join('')}
    <div>${escapeHtml(candidate)}</div>
    ${notes.map((n) => `<div class="file-ref">${escapeHtml(n)}</div>`).join('')}`;
}

function blastRadius(part) {
  if (!part) return '';
  if (part.loading) return '<div role="status">Loading…</div>';
  if (part.error) return `<div role="alert">Can't tell: ${escapeHtml(part.error)}</div>`;
  const data = part.data;
  if (data.status !== 'ok') return `<div role="alert">Can't tell: ${escapeHtml(data.reason)}</div>`;
  const open = (id) =>
    `<button type="button" class="btn btn-sm mono" data-action="row-step" data-trace-id="${escapeHtml(id)}">${escapeHtml(id.slice(0, 12))}…</button>`;
  const rows = data.groups
    .map(
      (g) =>
        `<tr><td class="tabular">${g.traceIds.length}</td><td class="mono">${escapeHtml(g.path.join(' → '))}</td><td>${g.traceIds.map(open).join(' ')} <button type="button" class="btn btn-sm" data-action="row-pr" data-trace-id="${escapeHtml(g.traceIds[0])}" title="PR review of the code the first of these traces ran">PR review</button></td></tr>`
    )
    .join('');
  const unexplained = data.unexplainedTraceIds.length
    ? `<div>Can't tell the path of ${data.unexplainedTraceIds.length} failed trace(s): ${data.unexplainedTraceIds.map(open).join(' ')}</div>`
    : '';
  const journeys = (data.journeys ?? [])
    .map(
      (j) =>
        `<li>${escapeHtml(j.label)}: ${j.steps.map((s) => `${escapeHtml(s.label)} (${s.traceIds.length})`).join(', ')}</li>`
    )
    .join('');
  const affected = journeys
    ? `<h4>Journeys with a step these failed traces entered</h4><ul>${journeys}</ul>
       <div class="file-ref">Not proof that anyone's journey failed. Look a subject up to see theirs.</div>`
    : '';
  return `
    ${data.warnings.map((w) => `<div class="file-ref">${escapeHtml(w)}</div>`).join('')}
    ${rows ? `<table class="data-table"><thead><tr><th>Traces</th><th>Evidenced path</th><th>Open</th></tr></thead><tbody>${rows}</tbody></table>` : '<div>No failed trace with an evidenced path was found. This does not show there were none.</div>'}
    ${unexplained}
    ${affected}`;
}

/** Renders an incident answer: masked record, release evidence and blast radius. */
export function renderIncident(incident) {
  if (!incident) return '';
  if (incident.loading) return '<div class="info-card" role="status">Loading incident…</div>';
  const { data } = incident;
  if (!data || data.status !== 'found') {
    return `<div class="info-card" role="alert">Can't tell: ${escapeHtml(data?.reason ?? incident.error)}</div>`;
  }
  const { incident: record, service } = data;
  const when = (value) => value ?? 'unknown time';
  return `
    <div class="info-card">
      <div class="info-title"><span>INCIDENT ${escapeHtml(record.incidentId)}</span><span class="badge b-slate">Masked</span></div>
      <div>${escapeHtml(record.status)} · urgency ${escapeHtml(record.urgency)} · started ${escapeHtml(when(record.startedAt))} · title ${escapeHtml(record.title.display)}</div>
      <div>${escapeHtml(service.status === 'mapped' ? `Service ${service.service}` : service.reason)}</div>
      ${release(data.release)}
      ${events('Alerts', record.alerts, record.sections.alerts, (a) => [when(a.createdAt), a.severity, a.status, a.summary.display])}
      ${events('Timeline', record.timeline, record.sections.timeline, (e) => [when(e.at), e.kind, e.summary.display])}
      ${events('Change events', record.changes, record.sections.changes, (e) => [when(e.at), e.summary.display])}
      <button type="button" class="btn btn-sm btn-primary" data-action="blast-radius" data-incident-id="${escapeHtml(record.incidentId)}">Blast radius</button>
      ${blastRadius(incident.blast)}
    </div>`;
}
