import { escapeHtml, formatDurationMs, qs, qsa, shortSha } from '../lib/dom.js';
import { renderJourneys } from '../lib/journey-view.js';
import { renderIncident } from '../lib/incident-view.js';
import { renderCard, renderComparison, renderHistory } from '../lib/subject-view.js';
import { UNMAPPED_MESSAGE } from '../lib/unmapped.js';

const boundContainers = new WeakSet();

const TONE_TO_BADGE = {
  blue: 'b-blue',
  violet: 'b-violet',
  amber: 'b-amber',
  emerald: 'b-emerald',
  green: 'b-emerald',
  red: 'b-red',
  slate: 'b-slate',
};

const TONE_TO_DOT = {
  blue: 'blue',
  violet: 'violet',
  amber: 'amber',
  emerald: 'emerald',
  green: 'emerald',
  red: 'red',
  slate: 'slate',
};

/**
 * Resolves a safe badge CSS class from an arbitrary tone string.
 * @param {string | undefined} tone
 * @returns {string}
 */
function badgeClass(tone) {
  const key = String(tone ?? 'slate').toLowerCase();
  return TONE_TO_BADGE[key] ?? 'b-slate';
}

/**
 * Resolves a safe hop-dot CSS class from an arbitrary tone string.
 * @param {string | undefined} tone
 * @returns {string}
 */
function dotClass(tone) {
  const key = String(tone ?? 'slate').toLowerCase();
  return TONE_TO_DOT[key] ?? 'slate';
}

/**
 * Formats nanosecond Unix timestamps or ISO strings into compact HH:MM:SS.mmm.
 * @param {unknown} rawTs
 * @returns {string}
 */
function formatLogTime(rawTs) {
  if (!rawTs) return '—';
  const str = String(rawTs);
  if (/^\d{13,}$/.test(str)) {
    const ms = Number(BigInt(str) / 1_000_000n);
    if (Number.isFinite(ms)) {
      const d = new Date(ms);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      const mmm = String(d.getMilliseconds()).padStart(3, '0');
      return `${hh}:${mm}:${ss}.${mmm}`;
    }
  }
  return str;
}

/**
 * Renders operationText with clickable, XSS-safe operationFields token buttons.
 * @param {string} operationText
 * @param {Array<{ token: string, entryPointId: string, hopId: string, label: string }>} fields
 * @returns {string}
 */
function renderOperationHtml(operationText, fields) {
  const text = String(operationText ?? '');
  const list = Array.isArray(fields) ? fields.filter((f) => f && f.token) : [];
  if (!text) return '<span class="subbar-meta">No operation text recorded.</span>';
  if (list.length === 0) return escapeHtml(text);

  // Build non-overlapping matches from left to right; prefer longer tokens on tie.
  const sorted = [...list].sort((a, b) => b.token.length - a.token.length);
  const parts = [];
  let cursor = 0;

  while (cursor < text.length) {
    let bestField = null;
    let bestIdx = -1;

    for (const field of sorted) {
      const idx = text.indexOf(field.token, cursor);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
        bestField = field;
      }
    }

    if (!bestField || bestIdx === -1) {
      parts.push(escapeHtml(text.slice(cursor)));
      break;
    }

    if (bestIdx > cursor) {
      parts.push(escapeHtml(text.slice(cursor, bestIdx)));
    }

    parts.push(
      `<button type="button" class="op-token" data-action="jump-step" data-entry-id="${escapeHtml(bestField.entryPointId)}" data-hop-id="${escapeHtml(bestField.hopId)}" title="${escapeHtml(bestField.label || bestField.token)}">${escapeHtml(bestField.token)}</button>`
    );

    cursor = bestIdx + bestField.token.length;
  }

  return parts.join('');
}

/**
 * Resolves entry-point display metadata from either hop item or codeMap.entryPoints.
 * @param {unknown} item
 * @param {Map<string, any>} entryPointIndex
 * @returns {{ id: string, symbol: string, detail: string }}
 */
function normalizeHopEntryPoint(item, entryPointIndex) {
  if (typeof item === 'string') {
    const ep = entryPointIndex.get(item);
    return {
      id: item,
      symbol: ep?.symbol ?? ep?.label ?? item,
      detail: ep ? `${ep.kind} · ${ep.file}:${ep.line}` : 'Entry point',
    };
  }
  const obj = item && typeof item === 'object' ? item : {};
  const id = String(obj.entryPointId ?? obj.id ?? '');
  const ep = entryPointIndex.get(id);
  const symbol = String(obj.symbol ?? ep?.symbol ?? obj.label ?? ep?.label ?? id);
  const detail = obj.detail
    ? String(obj.detail)
    : ep
      ? `${ep.kind} · ${ep.file}:${ep.line}`
      : String(obj.label ?? 'Entry point');
  return { id, symbol, detail };
}

/**
 * Normalizes a correlated log record (TelemetryLog or flat summary) for masked table rendering.
 * @param {any} log
 * @returns {{ time: string, severity: string, sevClass: string, key: string, display: string, state: string, stateClass: string }}
 */
function normalizeLogRow(log) {
  const severityRaw = String(log?.severity ?? log?.level ?? 'info').toLowerCase();
  const sevClass =
    severityRaw === 'error'
      ? 'b-red'
      : severityRaw === 'warn'
        ? 'b-amber'
        : severityRaw === 'debug'
          ? 'b-slate'
          : 'b-blue';

  const body = log?.body && typeof log.body === 'object' ? log.body : null;
  const key = String(body?.key ?? log?.key ?? 'log.body');
  const display = String(body?.display ?? log?.display ?? log?.message ?? '[MASKED]');
  const state = String(body?.state ?? log?.state ?? 'masked');
  const stateClass =
    state === 'allowed'
      ? 'b-emerald'
      : state === 'redacted_refused'
        ? 'b-red'
        : state === 'absent'
          ? 'b-amber'
          : 'b-slate';

  const time = formatLogTime(log?.timestampUnixNano ?? log?.timestamp ?? log?.time);

  return {
    time,
    severity: severityRaw.toUpperCase(),
    sevClass,
    key,
    display,
    state,
    stateClass,
  };
}

/**
 * Toggles hop highlight matching a hovered/focused operation token.
 * @param {HTMLElement} container
 * @param {string | null} hopId
 * @param {boolean} active
 */
function setHopHighlight(container, hopId, active) {
  if (!hopId) return;
  for (const card of qsa('.hop-card', container)) {
    if (card.getAttribute('data-hop-id') === hopId) {
      card.classList.toggle('active-hop', active);
    }
  }
}

/**
 * Attaches delegated listeners to the Trace container once.
 * @param {HTMLElement} container
 * @param {{ onJumpLens: (lens: string, entryPointId?: string) => void, onTraceLookup: (query: string, kind?: string) => void, getLookupQuery: () => string }} callbacks
 */
export function initTraceView(container, callbacks) {
  if (boundContainers.has(container)) return;
  boundContainers.add(container);

  container.addEventListener('submit', (event) => {
    const form = event.target instanceof Element ? event.target.closest('#trace-lookup-form') : null;
    if (!form) return;
    event.preventDefault();
    const input = qs('#trace-lookup-input', form);
    const query = input && 'value' in input ? String(input.value).trim() : '';
    if (query) callbacks.onTraceLookup(query);
  });

  container.addEventListener('click', (event) => {
    const btn = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const entryId = btn.getAttribute('data-entry-id') ?? undefined;
    const traceId = btn.getAttribute('data-trace-id');
    const ref = btn.getAttribute('data-ref');
    const incidentId = btn.getAttribute('data-incident-id');
    if (action === 'blast-radius' && incidentId) {
      callbacks.onBlastRadius(incidentId);
    } else if (action === 'subject-card' && ref) {
      callbacks.onSubject(ref, 'card');
    } else if (action === 'subject-history' && ref) {
      callbacks.onSubject(ref, 'history');
    } else if (action === 'subject-journeys' && ref) {
      callbacks.onSubject(ref, 'journeys');
    } else if (action === 'journey-replay' && ref) {
      callbacks.onJourneyReplay(
        ref,
        Number(btn.getAttribute('data-journey')),
        Number(btn.getAttribute('data-run'))
      );
    } else if (action === 'row-step' && traceId) {
      callbacks.onOpenRow(traceId, 'case');
    } else if (action === 'row-pr' && traceId) {
      callbacks.onOpenRow(traceId, 'pr');
    } else if (action === 'row-replay' && traceId) {
      callbacks.onOpenRow(traceId, 'replay');
    } else if (action === 'row-compare' && traceId && ref) {
      callbacks.onCompare(ref, traceId);
    } else if (action === 'choose-kind') {
      const query = callbacks.getLookupQuery();
      const kind = btn.getAttribute('data-kind') ?? undefined;
      if (query && kind) callbacks.onTraceLookup(query, kind);
    } else if (action === 'jump-step') {
      callbacks.onJumpLens('step', entryId);
    } else if (action === 'jump-history') {
      callbacks.onJumpLens('history', entryId);
    }
  });

  container.addEventListener('mouseover', (event) => {
    const tok = event.target instanceof Element ? event.target.closest('.op-token') : null;
    if (tok) setHopHighlight(container, tok.getAttribute('data-hop-id'), true);
  });

  container.addEventListener('mouseout', (event) => {
    const tok = event.target instanceof Element ? event.target.closest('.op-token') : null;
    if (tok) setHopHighlight(container, tok.getAttribute('data-hop-id'), false);
  });

  container.addEventListener('focusin', (event) => {
    const tok = event.target instanceof Element ? event.target.closest('.op-token') : null;
    if (tok) setHopHighlight(container, tok.getAttribute('data-hop-id'), true);
  });

  container.addEventListener('focusout', (event) => {
    const tok = event.target instanceof Element ? event.target.closest('.op-token') : null;
    if (tok) setHopHighlight(container, tok.getAttribute('data-hop-id'), false);
  });
}

const RESOLUTION_TEXT = {
  found: 'Subject found.',
  not_found: 'No subject matches this identifier.',
  unsupported: "Can't tell: this subject source cannot search by that kind.",
  error: "Can't tell: the subject source did not answer.",
};

/**
 * Renders detection candidates and subject resolution. Shows kinds and opaque
 * refs only, never the identifier itself.
 * @param {any} result
 * @returns {string}
 */
export function renderLookupResult(result, views = {}) {
  if (!result?.detection) return '';
  const { status, candidates } = result.detection;
  const resolution = result.resolution;
  let summary;
  const matches = resolution?.subjects?.length ?? 0;
  if (result.telemetry?.status === 'error') {
    summary = "Can't tell: this trace could not be loaded. A backend did not answer, or the trace could not be mapped.";
  } else if (result.caseMatch) {
    summary = `Can't tell which case is meant: ${result.caseMatch.count} cases match. Pick one from the case list.`;
  } else if (matches > 1) {
    summary = `${matches} subjects match this identifier. Can't tell which one is meant.`;
  } else if (resolution) {
    summary = RESOLUTION_TEXT[resolution.status] ?? RESOLUTION_TEXT.error;
  } else if (status === 'unrecognized') {
    summary = "Can't tell what this identifier is. No trace or case was loaded for it.";
  } else {
    summary = "Can't tell which kind this is. Choose one to continue.";
  }
  const choices = resolution || result.caseMatch || result.telemetry
    ? ''
    : candidates
        .map(
          (c) =>
            `<button type="button" class="btn btn-sm" data-action="choose-kind" data-kind="${escapeHtml(c.kind)}">${escapeHtml(c.label)} (${escapeHtml(c.confidence)})</button>`
        )
        .join('');
  const subjects = (resolution?.subjects ?? [])
    .map((s) => {
      const view = views[s.ref] ?? {};
      const ref = escapeHtml(s.ref);
      return `
        <div class="mono">${escapeHtml(s.subjectType)} · ${escapeHtml(s.ref.slice(0, 24))}…</div>
        <div class="op-fields-row">
          <button type="button" class="btn btn-sm" data-action="subject-card" data-ref="${ref}">Subject card</button>
          <button type="button" class="btn btn-sm" data-action="subject-history" data-ref="${ref}">Request history</button>
          <button type="button" class="btn btn-sm" data-action="subject-journeys" data-ref="${ref}">Journeys</button>
        </div>
        ${renderCard(view.card)}
        ${renderHistory(view.history, view.compareIds, s.ref)}
        ${renderComparison(view.comparison)}
        ${renderJourneys(view.journeys, s.ref)}`;
    })
    .join('');
  return `
    <div class="info-card" role="status">
      <div class="info-title"><span>LOOKUP</span><span class="badge b-slate">${escapeHtml(status)}</span></div>
      <div>${escapeHtml(summary)}</div>
      ${choices ? `<div class="op-fields-row">${choices}</div>` : ''}
      ${subjects}
    </div>
  `;
}

/**
 * Renders the Trace (Investigate) lens into the target section.
 * @param {HTMLElement} container
 * @param {{ activeCase: any, lookupQuery?: string }} state
 */
export function renderTraceView(
  container,
  { activeCase, lookupQuery = '', lookupResult = null, subjectViews = {}, incident = null }
) {
  if (!activeCase) {
    container.innerHTML = '<div class="empty-state">Select a case to inspect its trace hops and correlated logs.</div>';
    return;
  }

  const entryPointIndex = new Map(
    (activeCase.codeMap?.entryPoints ?? []).map((ep) => [ep.id, ep])
  );

  const statusText = String(activeCase.statusLabel ?? 'OK');
  const statusTone = /err|fail|5\d\d|4\d\d/i.test(statusText) ? 'b-red' : 'b-emerald';

  const hopsHtml = (activeCase.hops ?? [])
    .map((hop) => {
      const eps = Array.isArray(hop.entryPoints) ? hop.entryPoints : [];
      const epsHtml = eps
        .map((rawEp) => {
          const ep = normalizeHopEntryPoint(rawEp, entryPointIndex);
          return `
            <div class="resolver-item">
              <div class="resolver-meta">
                <div class="mono truncate" style="font-weight:600; font-size:11.5px;">${escapeHtml(ep.symbol)}</div>
                <div class="truncate" style="font-size:11px; color:var(--text-muted);">${escapeHtml(ep.detail)}</div>
              </div>
              <div class="resolver-actions">
                <button type="button" class="btn btn-sm btn-primary" data-action="jump-step" data-entry-id="${escapeHtml(ep.id)}">Step through</button>
                <button type="button" class="btn btn-sm" data-action="jump-history" data-entry-id="${escapeHtml(ep.id)}">History</button>
              </div>
            </div>
          `;
        })
        .join('');

      return `
        <article class="hop-card" data-hop-id="${escapeHtml(hop.id)}">
          <span class="hop-dot ${dotClass(hop.badgeTone)}" aria-hidden="true"></span>
          <div class="hop-head">
            <div class="hop-title-group">
              <span class="badge ${badgeClass(hop.badgeTone)}">${escapeHtml(hop.badge)}</span>
              <strong>${escapeHtml(hop.title)}</strong>
            </div>
            <span class="file-ref tabular">${escapeHtml(formatDurationMs(hop.durationMs))}</span>
          </div>
          <div class="hop-detail">${escapeHtml(hop.detail)}</div>
          ${epsHtml}
        </article>
      `;
    })
    .join('');

  const opFields = Array.isArray(activeCase.operationFields) ? activeCase.operationFields : [];
  const opHtml = renderOperationHtml(activeCase.operationText, opFields);
  const opPillsHtml = opFields
    .map(
      (f) => `
        <button
          type="button"
          class="btn btn-sm op-token"
          data-action="jump-step"
          data-entry-id="${escapeHtml(f.entryPointId)}"
          data-hop-id="${escapeHtml(f.hopId)}"
        >
          ${escapeHtml(f.label || f.token)}
        </button>
      `
    )
    .join('');

  const logs = Array.isArray(activeCase.correlatedLogs) ? activeCase.correlatedLogs : [];
  const logsRowsHtml =
    logs.length > 0
      ? logs
          .map((log) => {
            const row = normalizeLogRow(log);
            return `
              <tr>
                <td class="tabular">${escapeHtml(row.time)}</td>
                <td><span class="badge ${row.sevClass}">${escapeHtml(row.severity)}</span></td>
                <td>
                  <span class="mono" style="font-weight:600;">${escapeHtml(row.key)}</span>:
                  <span>${escapeHtml(row.display)}</span>
                </td>
                <td><span class="badge ${row.stateClass}">${escapeHtml(row.state)}</span></td>
              </tr>
            `;
          })
          .join('')
      : '<tr><td colspan="4" class="empty-state">No correlated logs captured for this trace.</td></tr>';

  container.innerHTML = `
    <div class="subbar">
      <div>
        <div class="subbar-title">
          <span class="mono">Trace ${escapeHtml(activeCase.traceId)}</span>
          <span class="badge ${statusTone}">${escapeHtml(statusText)} · ${escapeHtml(formatDurationMs(activeCase.totalDurationMs))}</span>
          <span class="badge b-slate">Masked</span>
          ${
            activeCase.unmapped
              ? `<span class="badge b-amber">${escapeHtml(UNMAPPED_MESSAGE)}</span>`
              : `<span class="badge b-blue">Map verified · ${escapeHtml(shortSha(activeCase.commitSha))}</span>`
          }
        </div>
        <div class="subbar-meta">${escapeHtml(activeCase.subtitle || `${activeCase.appId} · ${activeCase.branchLabel} · ${activeCase.source}`)}</div>
      </div>

      <form id="trace-lookup-form" class="lookup-form">
        <label class="sr-only" for="trace-lookup-input">Lookup any identifier, trace ID or case ID</label>
        <input
          id="trace-lookup-input"
          type="search"
          class="lookup-input mono"
          placeholder="Paste an identifier, trace ID or incident URL…"
          autocomplete="off"
          value="${escapeHtml(lookupQuery)}"
        />
        <button type="submit" class="btn btn-primary btn-sm">Lookup</button>
      </form>
    </div>

    ${renderLookupResult(lookupResult, subjectViews)}
    ${renderIncident(incident)}

    <div class="split-2col">
      <div class="pane-left">
        <div class="hop-spine">
          ${hopsHtml || '<div class="empty-state">No hops recorded in this trace.</div>'}
        </div>
      </div>

      <aside class="pane-right" aria-label="Operation and correlated logs">
        <div class="insp-panel-body">
          <div class="info-card"${activeCase.unmapped ? ' hidden' : ''}>
            <div class="info-title">
              <span>OPERATION (CLICK TOKEN TO STEP THROUGH)</span>
              <span class="badge b-blue">${escapeHtml(activeCase.operationKind || 'Operation')}</span>
            </div>
            <pre class="op-pre">${opHtml}</pre>
            ${opPillsHtml ? `<div class="op-fields-row">${opPillsHtml}</div>` : ''}
          </div>

          <div class="info-card">
            <div class="info-title">
              <span>CORRELATED MASKED LOGS</span>
              <span class="badge b-slate">Default-deny · ${escapeHtml(String(logs.length))}</span>
            </div>
            <table class="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Severity</th>
                  <th>Key / Display</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>${logsRowsHtml}</tbody>
            </table>
          </div>
        </div>
      </aside>
    </div>
  `;
}
