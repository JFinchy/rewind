import { renderUnmapped } from '../lib/unmapped.js';
import { renderImpact } from '../lib/verdict-view.js';
import { escapeHtml, shortSha } from '../lib/dom.js';

const boundContainers = new WeakSet();

const KIND_BADGE_MAP = {
  entry: { label: 'ENTRY', cls: 'b-blue' },
  handler: { label: 'ENTRY', cls: 'b-blue' },
  service: { label: 'SERVICE', cls: 'b-violet' },
  branch: { label: 'IF', cls: 'b-amber' },
  branch_arm: { label: 'BRANCH', cls: 'b-amber' },
  call: { label: 'CALL', cls: 'b-violet' },
  flag: { label: 'FLAG', cls: 'b-amber' },
  log: { label: 'LOG', cls: 'b-slate' },
  throw: { label: 'THROW', cls: 'b-red' },
  catch: { label: 'THROW', cls: 'b-red' },
  return: { label: 'RETURN', cls: 'b-emerald' },
  unresolved: { label: 'UNRESOLVED', cls: 'b-amber' },
};

const CERTAINTY_BADGE_MAP = {
  Evidenced: 'b-emerald',
  Inferred: 'b-blue',
  "Can't tell": 'b-amber',
};

const ORIGIN_META = {
  human_prompt: {
    label: 'Human Prompt',
    badgeCls: 'b-emerald',
    cardCls: 'origin-human',
  },
  autonomous_agent_choice: {
    label: 'Autonomous Agent Choice',
    badgeCls: 'b-violet',
    cardCls: 'origin-agent',
  },
  unknown: {
    label: 'Unknown · no provenance',
    badgeCls: 'b-slate',
    cardCls: 'origin-unknown',
  },
};

const SAFETY_META = {
  verified: { icon: '✓', label: 'Verified', cls: 'b-emerald' },
  proposed: { icon: '⚠', label: 'Proposed', cls: 'b-amber' },
  violated: { icon: '✕', label: 'Violated', cls: 'b-red' },
  "Can't tell": { icon: '?', label: "Can't tell", cls: 'b-slate' },
};

/**
 * Resolves a CodeNodeKind badge label & class.
 * @param {string | undefined} kind
 * @returns {{ label: string, cls: string }}
 */
function kindMeta(kind) {
  const key = String(kind ?? 'call').toLowerCase();
  return KIND_BADGE_MAP[key] ?? { label: key.toUpperCase(), cls: 'b-slate' };
}

/**
 * Resolves epistemic certainty badge class.
 * @param {string | undefined} certainty
 * @returns {string}
 */
function certaintyBadgeClass(certainty) {
  return CERTAINTY_BADGE_MAP[String(certainty ?? '')] ?? 'b-amber';
}

/**
 * Formats ignored volatile field descriptions for the Ghost-Diff strip.
 * @param {unknown} fields
 * @returns {string}
 */
function formatIgnoredFields(fields) {
  if (!Array.isArray(fields) || fields.length === 0) {
    return 'volatile timestamps & UUIDs ignored';
  }
  return `${fields.join(', ')} ignored`;
}

/**
 * Computes visible PR diff rows respecting fold state and changed/dim filter.
 * @param {readonly any[]} rows
 * @param {Set<string>} foldedNodeIds
 * @param {string} filter
 * @returns {Array<{ row: any, foldable: boolean, isFolded: boolean }>}
 */
function computeVisiblePrRows(rows, foldedNodeIds, filter) {
  const result = [];
  let skipDepthAbove = null;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (skipDepthAbove !== null) {
      if ((row.depth ?? 0) > skipDepthAbove) continue;
      skipDepthAbove = null;
    }

    if (filter === 'changed' && row.status !== 'changed') {
      continue;
    }

    const next = rows[i + 1];
    const hasChildren = Boolean(next && (next.depth ?? 0) > (row.depth ?? 0));
    const foldable = Boolean(row.foldable || (row.kind === 'service' && hasChildren));
    const isFolded = foldable && foldedNodeIds.has(row.nodeId);

    if (isFolded) {
      skipDepthAbove = row.depth ?? 0;
    }

    result.push({ row, foldable, isFolded });
  }

  return result;
}

/**
 * Attaches delegated event listeners to the PR Review container once.
 * @param {HTMLElement} container
 * @param {{
 *   onSetFilter: (filter: string) => void,
 *   onToggleNoise: (checked: boolean) => void,
 *   onToggleGhostDiff: () => void,
 *   onToggleFold: (nodeId: string) => void,
 *   onOpenStateMachineStep: (stepNumber: number) => void
 * }} callbacks
 */
export function initPrView(container, callbacks) {
  if (boundContainers.has(container)) return;
  boundContainers.add(container);

  container.addEventListener('click', (event) => {
    const el = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!el) return;
    const action = el.getAttribute('data-action');

    if (action === 'set-pr-filter') {
      const filter = el.getAttribute('data-filter');
      if (filter) callbacks.onSetFilter(filter);
    } else if (action === 'retry-impact') {
      callbacks.onRetryImpact?.();
    } else if (action === 'toggle-ghost-diff') {
      callbacks.onToggleGhostDiff();
    } else if (action === 'toggle-pr-fold') {
      const nodeId = el.getAttribute('data-node-id');
      if (nodeId) callbacks.onToggleFold(nodeId);
    } else if (action === 'toggle-noise-pill') {
      const next = el.getAttribute('data-next-collapsed') === 'true';
      callbacks.onToggleNoise(next);
    } else if (action === 'open-state-machine-step') {
      const raw = el.getAttribute('data-step-number');
      const num = raw ? Number(raw) : 1;
      callbacks.onOpenStateMachineStep(Number.isInteger(num) && num >= 1 ? num : 1);
    }
  });

  container.addEventListener('change', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === 'chk-collapse-noise') {
      callbacks.onToggleNoise(target.checked);
    }
  });
}

/**
 * Renders the PR Review lens into the target container.
 * @param {HTMLElement} container
 * @param {any} activeCase
 * @param {{
 *   prFilter: string,
 *   prCollapseNoise: boolean,
 *   prGhostOpen: boolean,
 *   prFoldedNodeIds: Set<string>
 * }} uiState
 */
export function renderPrView(container, activeCase, uiState) {
  if (renderUnmapped(container, activeCase)) return;
  const pr = activeCase?.prReview;
  if (!activeCase || !pr) {
    container.innerHTML = '<div class="empty-state">No PR Review diff model available for this case.</div>';
    return;
  }

  const prLabel = pr.prNumber !== null && pr.prNumber !== undefined ? `PR #${pr.prNumber}` : 'Branch Diff';
  const shapeDelta = Number(pr.pathShapeDelta ?? 0);
  const shapeDeltaText = shapeDelta > 0 ? `+${shapeDelta}` : String(shapeDelta);
  const noiseFiles = Array.isArray(pr.collapsedNoiseFiles) ? pr.collapsedNoiseFiles : [];
  const rows = Array.isArray(pr.rows) ? pr.rows : [];
  const decisions = Array.isArray(pr.decisionLog) ? pr.decisionLog : [];
  const safetyProps = Array.isArray(pr.safetyProperties) ? pr.safetyProperties : [];
  const ghost = pr.ghostDiff ?? {
    replayedTraces: 0,
    unchangedCount: 0,
    shiftedCount: 0,
    ignoredVolatileFields: [],
    entries: [],
  };
  const ghostEntries = Array.isArray(ghost.entries) ? ghost.entries : [];

  const visibleRows = computeVisiblePrRows(rows, uiState.prFoldedNodeIds, uiState.prFilter);
  // Without a history, line and shape counts of zero would read as "no change".
  const changeUnknown = rows.some((row) => row.status === 'unknown');
  const countsText = changeUnknown
    ? "can't tell what changed"
    : `+${pr.logicLinesAdded ?? 0} / -${pr.logicLinesRemoved ?? 0} logic lines · ${shapeDeltaText} path-shape delta`;

  const treeRowsHtml =
    visibleRows.length > 0
      ? visibleRows
          .map(({ row, foldable, isFolded }) => {
            const isChanged = row.status === 'changed';
            const km = kindMeta(row.kind);
            const certCls = certaintyBadgeClass(row.certainty);
            const padLeft = 10 + Math.min(row.depth ?? 0, 8) * 18;
            const locText = `${row.file ?? ''}:${row.line ?? ''}`;

            const foldControl = foldable
              ? `<button type="button" class="fold-btn" data-action="toggle-pr-fold" data-node-id="${escapeHtml(row.nodeId)}" aria-expanded="${isFolded ? 'false' : 'true'}" title="Fold / expand pseudocode block">${isFolded ? '▸' : '▾'}</button>`
              : '<span class="fold-spacer" aria-hidden="true"></span>';

            const foldPillHtml = isFolded
              ? `<button type="button" class="fold-pill" data-action="toggle-pr-fold" data-node-id="${escapeHtml(row.nodeId)}" style="margin-left:${padLeft + 18}px; width:calc(100% - ${padLeft + 30}px);">
                   <span class="truncate">▸ ${escapeHtml(row.pseudocode || 'Collapsed helper block')}</span>
                   <span>expand</span>
                 </button>`
              : '';

            const pseudoInlineHtml =
              !isFolded && row.pseudocode
                ? `<div class="pr-pseudo-line" style="padding-left:${padLeft + 24}px;">
                     <span class="mono">${escapeHtml(row.pseudocode)}</span>
                   </div>`
                : '';

            return `
              <div class="tree-row ${isChanged ? 'pr-row-changed' : row.status === 'untouched' ? 'pr-row-untouched' : ''}" style="padding-left:${padLeft}px;">
                <div class="tree-main">
                  ${foldControl}
                  <span class="badge ${km.cls}">${escapeHtml(km.label)}</span>
                  <span class="tree-expr">${escapeHtml(row.symbol)}</span>
                  ${
                    row.diffSummary
                      ? `<span class="badge b-amber">${escapeHtml(row.diffSummary)}</span>`
                      : isChanged
                        ? '<span class="badge b-amber">changed</span>'
                        : row.status === 'unknown'
                          ? `<span class="badge b-slate">Can't tell if changed</span>`
                          : ''
                  }
                </div>
                <div class="tree-right">
                  <span class="badge ${certCls}">${escapeHtml(row.certainty)}</span>
                  <span class="file-ref tabular">${escapeHtml(locText)}</span>
                </div>
              </div>
              ${pseudoInlineHtml}
              ${foldPillHtml}
            `;
          })
          .join('')
      : changeUnknown
        ? `<div class="empty-state" role="status">Can't tell which steps changed: no history is available for this entry point.</div>`
        : '<div class="empty-state">No changed behavioral rows match the active filter.</div>';

  const noiseHtml =
    noiseFiles.length > 0
      ? uiState.prCollapseNoise
        ? `
          <button
            type="button"
            class="fold-pill"
            data-action="toggle-noise-pill"
            data-next-collapsed="false"
            style="margin:8px 0 0; width:100%;"
          >
            <span class="truncate">▸ ${escapeHtml(String(noiseFiles.length))} test/doc ${noiseFiles.length === 1 ? 'file' : 'files'} collapsed: ${escapeHtml(noiseFiles.join(', '))}</span>
            <span>show</span>
          </button>
        `
        : `
          <div class="tree-card" style="margin-top:8px; padding:8px 12px;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px;">
              <span class="mono" style="font-size:10.5px; font-weight:700; color:var(--text-muted);">COLLAPSED TEST &amp; DOC FILES (${escapeHtml(String(noiseFiles.length))})</span>
              <button type="button" class="link-btn" data-action="toggle-noise-pill" data-next-collapsed="true">Collapse</button>
            </div>
            <ul class="file-list">
              ${noiseFiles.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}
            </ul>
          </div>
        `
      : '';

  const decisionsHtml =
    decisions.length > 0
      ? decisions
          .map((d) => {
            const originMeta = ORIGIN_META[d.origin] ?? ORIGIN_META.unknown;
            const locText = `${d.file ?? ''}${d.line != null ? `:${d.line}` : ''}`;
            const relatedSteps = Array.isArray(d.relatedStepNumbers) ? d.relatedStepNumbers : [];

            return `
              <article class="info-card decision-card ${originMeta.cardCls}">
                <div class="info-title">
                  <span class="badge ${originMeta.badgeCls}">${escapeHtml(originMeta.label)}</span>
                  <span class="mono">${escapeHtml(d.provenanceRef || 'no provenance ref')}</span>
                </div>
                <div style="font-weight:600; font-size:12.5px; margin-bottom:4px;">${escapeHtml(d.title)}</div>
                <div style="font-size:12px; color:var(--text-secondary); margin-bottom:8px;">${escapeHtml(d.summary)}</div>
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                  <span class="file-ref tabular">${escapeHtml(locText)}</span>
                  <div style="display:flex; gap:5px; flex-wrap:wrap;">
                    ${relatedSteps
                      .map(
                        (num) => `
                          <button
                            type="button"
                            class="btn btn-sm tabular"
                            data-action="open-state-machine-step"
                            data-step-number="${escapeHtml(String(num))}"
                          >
                            Step ${escapeHtml(String(num))} →
                          </button>
                        `
                      )
                      .join('')}
                  </div>
                </div>
              </article>
            `;
          })
          .join('')
      : '<div class="empty-state">No agent or prompt decision log entries recorded.</div>';

  const verifiedCount = safetyProps.filter((sp) => sp.status === 'verified').length;
  const reviewCount = safetyProps.length - verifiedCount;

  const safetyHtml =
    safetyProps.length > 0
      ? safetyProps
          .map((sp) => {
            const meta = SAFETY_META[sp.status] ?? SAFETY_META["Can't tell"];
            const refsCount = Array.isArray(sp.evidenceRefs) ? sp.evidenceRefs.length : 0;
            const firstStep = Array.isArray(sp.relatedStepNumbers) && sp.relatedStepNumbers.length > 0
              ? sp.relatedStepNumbers[0]
              : 1;
            return `
              <div class="safety-row">
                <div style="min-width:0; flex:1;">
                  <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                    <span class="badge ${meta.cls}">${escapeHtml(meta.icon)} ${escapeHtml(meta.label)}</span>
                    <span class="file-ref tabular">${escapeHtml(String(refsCount))} ${refsCount === 1 ? 'ref' : 'refs'}</span>
                  </div>
                  <div style="font-size:12px; margin-top:4px;">${escapeHtml(sp.statement)}</div>
                </div>
                <button
                  type="button"
                  class="link-btn"
                  data-action="open-state-machine-step"
                  data-step-number="${escapeHtml(String(firstStep))}"
                  style="flex-shrink:0;"
                >
                  State Machine →
                </button>
              </div>
            `;
          })
          .join('')
      : '<div style="font-size:12px; color:var(--text-muted);">No safety properties recorded for this diff.</div>';

  const ghostEntriesHtml =
    ghostEntries.length > 0
      ? ghostEntries
          .map((entry) => {
            const isShifted = entry.status === 'shifted_output';
            const badgeCls = isShifted ? 'b-amber' : 'b-emerald';
            const statusLabel = isShifted ? 'shifted output' : 'unchanged path';
            const ignored = formatIgnoredFields(entry.ignoredVolatileFields);
            return `
              <div class="ghost-entry-row">
                <span class="mono"><strong>${escapeHtml(entry.traceId)}</strong></span>
                <span class="badge ${badgeCls}">${escapeHtml(statusLabel)}</span>
                <span>${escapeHtml(entry.summary)}</span>
                <span class="file-ref">(${escapeHtml(ignored)})</span>
              </div>
            `;
          })
          .join('')
      : '<div class="mono" style="color:var(--text-secondary);">No shifted Ghost-Diff traces recorded.</div>';

  container.innerHTML = `
    <div class="subbar">
      <div>
        <div class="subbar-title">
          <span>${escapeHtml(prLabel)} · <span class="mono">${escapeHtml(pr.title)}</span></span>
        </div>
        <div class="subbar-meta">
          ${escapeHtml(shortSha(pr.baseCommitSha))} → ${escapeHtml(shortSha(pr.headCommitSha))} ·
          ${escapeHtml(countsText)} ·
          ${escapeHtml(String(noiseFiles.length))} test/doc ${noiseFiles.length === 1 ? 'file' : 'files'}
        </div>
      </div>

      <div class="subbar-actions">
        <div class="seg" role="group" aria-label="PR behavioral diff filter">
          <button
            type="button"
            class="seg-btn ${uiState.prFilter === 'dim' ? 'active' : ''}"
            data-action="set-pr-filter"
            data-filter="dim"
            aria-pressed="${uiState.prFilter === 'dim' ? 'true' : 'false'}"
          >
            Dim untouched
          </button>
          <button
            type="button"
            class="seg-btn ${uiState.prFilter === 'changed' ? 'active' : ''}"
            data-action="set-pr-filter"
            data-filter="changed"
            aria-pressed="${uiState.prFilter === 'changed' ? 'true' : 'false'}"
          >
            Changed only
          </button>
        </div>

        <label class="chk-inline">
          <input type="checkbox" id="chk-collapse-noise" ${uiState.prCollapseNoise ? 'checked' : ''} />
          <span>Collapse tests &amp; docs</span>
        </label>
      </div>
    </div>

    <div class="ghost-strip">
      <div style="font-size:12px; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
        <strong>CI Ghost-Diff:</strong>
        <span class="tabular">${escapeHtml(String(ghost.replayedTraces ?? 0))} recorded read traces replayed</span>
        <span class="badge b-emerald tabular">${escapeHtml(String(ghost.unchangedCount ?? 0))} unchanged path</span>
        <span class="badge b-amber tabular">${escapeHtml(String(ghost.shiftedCount ?? 0))} shifted</span>
        <span style="color:var(--text-muted); font-size:11px;">(${escapeHtml(formatIgnoredFields(ghost.ignoredVolatileFields))})</span>
      </div>
      <button
        type="button"
        class="btn btn-sm"
        data-action="toggle-ghost-diff"
        aria-expanded="${uiState.prGhostOpen ? 'true' : 'false'}"
        aria-controls="ghost-diff-drawer"
      >
        ${uiState.prGhostOpen ? 'Hide Ghost-Diff' : `Inspect ${escapeHtml(String(ghostEntries.length))} Ghost-Diff entries`}
      </button>
    </div>

    <div id="ghost-diff-drawer" class="ghost-drawer" ${uiState.prGhostOpen ? '' : 'hidden'}>
      ${ghostEntriesHtml}
    </div>

    <div class="split-2col">
      <div class="pane-left">
        <div class="tree-card">${treeRowsHtml}</div>
        ${noiseHtml}
      </div>

      <aside class="pane-right" aria-label="Decision log and safety verification">
        <div class="insp-panel-body">
          ${renderImpact(uiState.journeyImpact)}
          <div>
            <div class="info-title">
              <span>AGENT DECISION LOG</span>
              <span class="badge b-slate tabular">${escapeHtml(String(decisions.length))} ${decisions.length === 1 ? 'entry' : 'entries'}</span>
            </div>
            <div style="display:flex; flex-direction:column; gap:10px;">
              ${decisionsHtml}
            </div>
          </div>

          <div class="info-card">
            <div class="info-title">
              <span>SAFETY PROPERTIES VERIFICATION</span>
              <span class="badge ${reviewCount > 0 ? 'b-amber' : 'b-emerald'} tabular">${escapeHtml(String(verifiedCount))} Verified · ${escapeHtml(String(reviewCount))} Needs Review</span>
            </div>
            <div style="display:flex; flex-direction:column; gap:10px;">
              ${safetyHtml}
            </div>
          </div>
        </div>
      </aside>
    </div>
  `;
}
