import { renderStepWarnings } from '../lib/step-warnings.js';
import { renderVerdict } from '../lib/verdict-view.js';
import { renderUnmapped } from '../lib/unmapped.js';
import {
  escapeHtml,
  formatDurationMs,
  qsa,
  shortFingerprint,
  shortSha,
} from '../lib/dom.js';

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

const MUTATION_BADGE_MAP = {
  introduced: 'b-blue',
  unchanged: 'b-slate',
  changed: 'b-amber',
  dropped: 'b-red',
  unobserved: 'b-slate',
};

const TIER_BADGE_MAP = {
  changed_path: { label: 'Changed path', cls: 'b-violet' },
  edited_logic: { label: 'Edited logic', cls: 'b-amber' },
  outside_path: { label: 'Outside path', cls: 'b-slate' },
};

/**
 * Maps a CodeNodeKind to its display pill label and CSS class.
 * @param {string | undefined} kind
 * @returns {{ label: string, cls: string }}
 */
function kindMeta(kind) {
  const key = String(kind ?? 'call').toLowerCase();
  return KIND_BADGE_MAP[key] ?? { label: key.toUpperCase(), cls: 'b-slate' };
}

/**
 * Maps an epistemic certainty string to its authoritative badge class.
 * Evidenced -> emerald, Inferred -> blue, Can't tell -> amber.
 * @param {string | undefined} certainty
 * @returns {string}
 */
function certaintyBadgeClass(certainty) {
  return CERTAINTY_BADGE_MAP[String(certainty ?? '')] ?? 'b-amber';
}

/**
 * Resolves the feature_flag staticKey governing a flag node (or a branch node with a direct feature_flag edge).
 * @param {any} step
 * @param {any} codeMap
 * @returns {string | null}
 */
function resolveFlagKeyForStep(step, codeMap) {
  if (!step) return null;
  if (step.kind !== 'flag' && step.kind !== 'branch') return null;

  const stepEdges = Array.isArray(step.boundaryEdges) ? step.boundaryEdges : [];
  const directStepFlagEdge = stepEdges.find(
    (edge) =>
      edge?.kind === 'feature_flag' &&
      typeof edge.staticKey === 'string' &&
      edge.staticKey.length > 0
  );
  if (directStepFlagEdge) return directStepFlagEdge.staticKey;

  const mapEdges = Array.isArray(codeMap?.boundaryEdges) ? codeMap.boundaryEdges : [];
  const directMapFlagEdge = mapEdges.find(
    (edge) =>
      edge?.sourceNodeId === step.nodeId &&
      edge.kind === 'feature_flag' &&
      typeof edge.staticKey === 'string' &&
      edge.staticKey.length > 0
  );
  if (directMapFlagEdge) return directMapFlagEdge.staticKey;

  if (step.kind === 'flag' && typeof step.symbol === 'string' && step.symbol.length > 0) {
    return step.symbol;
  }

  return null;
}

/**
 * Extracts a captured flag value from a step's masked evidence fields.
 * @param {any} step
 * @returns {string | null}
 */
function findFlagValueFromStep(step) {
  const evidenceItems = Array.isArray(step?.evidence) ? step.evidence : [];
  for (const ev of evidenceItems) {
    const fields = Array.isArray(ev?.matchedFields) ? ev.matchedFields : [];
    const hit = fields.find(
      (f) => f?.key === 'flag.value' && typeof f.display === 'string'
    );
    if (hit) return hit.display;
  }
  return null;
}

/**
 * Determines whether a step is a foldable service helper node.
 * @param {any} step
 * @param {number} idx
 * @param {readonly any[]} allSteps
 * @param {Map<string, any>} nodeById
 * @returns {boolean}
 */
export function isFoldableStep(step, idx, allSteps, nodeById) {
  if (!step || step.kind !== 'service') return false;
  const codeNode = nodeById.get(step.nodeId);
  const next = allSteps[idx + 1];
  const hasChildSteps = Boolean(next && next.depth > step.depth);
  return Boolean(step.foldedPseudocode || codeNode?.foldable || hasChildSteps);
}

/**
 * Computes visible execution steps respecting folded service helpers and certainty filter.
 * Shared by Step-Through rendering and keyboard (j/k/Space) navigation.
 * @param {any} stepModel
 * @param {any} codeMap
 * @param {Set<string>} foldedNodeIds
 * @param {string} stepFilter
 * @returns {Array<{ step: any, foldable: boolean, isFolded: boolean }>}
 */
export function computeVisibleSteps(stepModel, codeMap, foldedNodeIds, stepFilter) {
  const steps = Array.isArray(stepModel?.steps) ? stepModel.steps : [];
  const nodeById = new Map((codeMap?.nodes ?? []).map((n) => [n.id, n]));
  const result = [];
  let skipDepthAbove = null;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (skipDepthAbove !== null) {
      if (step.depth > skipDepthAbove) continue;
      skipDepthAbove = null;
    }

    if (stepFilter === 'evidenced' && step.certainty !== 'Evidenced') continue;
    if (stepFilter === 'inferred' && step.certainty !== 'Inferred') continue;
    if (stepFilter === 'cant_tell' && step.certainty !== "Can't tell") continue;

    const foldable = isFoldableStep(step, i, steps, nodeById);
    const isFolded = foldable && foldedNodeIds.has(step.nodeId);
    if (isFolded) {
      skipDepthAbove = step.depth;
    }

    result.push({ step, foldable, isFolded });
  }

  return result;
}

/**
 * Collects all foldable service nodeIds for Fold / Expand All toggling.
 * @param {any} stepModel
 * @param {any} codeMap
 * @returns {string[]}
 */
export function collectFoldableNodeIds(stepModel, codeMap) {
  const steps = Array.isArray(stepModel?.steps) ? stepModel.steps : [];
  const nodeById = new Map((codeMap?.nodes ?? []).map((n) => [n.id, n]));
  const ids = [];
  for (let i = 0; i < steps.length; i += 1) {
    if (isFoldableStep(steps[i], i, steps, nodeById)) {
      ids.push(steps[i].nodeId);
    }
  }
  return ids;
}

/**
 * Renders Tab 1: Evidence items, untaken arms, and Session-HMAC Data Timeline.
 * @param {any} step
 * @param {any} stepModel
 * @returns {string}
 */
function renderEvidenceTab(step, stepModel, isSandboxActive = false) {
  const certCls = certaintyBadgeClass(step.certainty);
  const evidenceItems = Array.isArray(step.evidence) ? step.evidence : [];
  const untakenArms = Array.isArray(step.untakenArms) ? step.untakenArms : [];
  const timelines = Array.isArray(stepModel?.dataTimeline) ? stepModel.dataTimeline : [];

  const evidenceHtml =
    evidenceItems.length > 0
      ? evidenceItems
          .map((item) => {
            const fields = Array.isArray(item.matchedFields) ? item.matchedFields : [];
            const fieldsHtml =
              fields.length > 0
                ? `<div class="field-pill-list">${fields
                    .map(
                      (f) =>
                        `<span class="field-pill">${escapeHtml(f.key)} · ${escapeHtml(f.state)}: <strong>${escapeHtml(f.display)}</strong></span>`
                    )
                    .join('')}</div>`
                : '';
            return `
              <div class="evidence-item">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;">
                  <span class="badge b-blue">${escapeHtml(item.source)}</span>
                  <span class="file-ref">${escapeHtml(item.sourceRef)}</span>
                </div>
                <div style="font-size:12px;">${escapeHtml(item.summary)}</div>
                ${fieldsHtml}
              </div>
            `;
          })
          .join('')
      : '<div style="font-size:12px; color:var(--text-muted);">No direct telemetry evidence attached to this node.</div>';

  const untakenHtml =
    untakenArms.length > 0
      ? `
        <div class="info-card" style="background:var(--amber-bg); border-color:var(--amber-border);">
          <div class="info-title" style="color:var(--amber);">
            <span>UNTAKEN BRANCH ARMS (${escapeHtml(String(untakenArms.length))})</span>
            <span class="badge b-amber">Counterfactual</span>
          </div>
          ${untakenArms
            .map(
              (arm) => `
                <div style="font-size:12px; padding:6px 0; border-top:1px solid rgba(217,119,6,0.2);">
                  <div style="display:flex; justify-content:space-between; gap:8px;">
                    <strong class="mono">${escapeHtml(arm.label)}</strong>
                    <span class="file-ref">${escapeHtml(arm.location?.file)}:${escapeHtml(String(arm.location?.line ?? ''))}</span>
                  </div>
                  <div style="margin-top:2px;">Flip condition: <code class="mono">${escapeHtml(arm.flipCondition)}</code></div>
                  ${arm.flagKey ? `<div class="mono" style="font-size:11px; color:var(--text-secondary);">Flag key: ${escapeHtml(arm.flagKey)}</div>` : ''}
                  <div style="color:var(--text-secondary); margin-top:2px;">${escapeHtml(arm.reason)}</div>
                </div>
              `
            )
            .join('')}
        </div>
      `
      : '';

  const timelineHtml =
    timelines.length > 0
      ? timelines
          .map((tl) => {
            const hops = Array.isArray(tl.hops) ? tl.hops : [];
            const mutations = Array.isArray(tl.mutatedBetweenHops) ? tl.mutatedBetweenHops : [];
            const mutationText =
              mutations.length > 0
                ? mutations
                    .map(([fromHop, toHop]) => `mutated between hop ${fromHop} → ${toHop}`)
                    .join(' · ')
                : '';

            return `
              <div style="margin-top:8px;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:5px; gap:8px;">
                  <span class="mono" style="font-weight:700; font-size:11.5px;">Key: ${escapeHtml(tl.key)}</span>
                  ${mutationText ? `<span class="badge b-amber">${escapeHtml(mutationText)}</span>` : '<span class="badge b-slate">No mutation observed</span>'}
                </div>
                ${mutationText ? `<div class="mutation-banner">Session-HMAC observation: <strong>${escapeHtml(tl.key)}</strong> ${escapeHtml(mutationText)}</div>` : ''}
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>Hop</th>
                      <th>Status</th>
                      <th>HMAC</th>
                      <th>Masked</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${hops
                      .map((h) => {
                        const statusCls = MUTATION_BADGE_MAP[String(h.status ?? '')] ?? 'b-slate';
                        const isChanged = h.status === 'changed';
                        return `
                          <tr>
                            <td>${escapeHtml(String(h.hopIndex))}. ${escapeHtml(h.label)}</td>
                            <td><span class="badge ${statusCls}">${escapeHtml(h.status)}</span></td>
                            <td class="mono" style="${isChanged ? 'color:var(--amber); font-weight:700;' : ''}">${escapeHtml(shortFingerprint(h.fingerprint))}</td>
                            <td>${escapeHtml(h.maskedValue?.display ?? '[MASKED]')} <span class="file-ref">(${escapeHtml(h.maskedValue?.state ?? 'masked')})</span></td>
                          </tr>
                        `;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
            `;
          })
          .join('')
      : '<div style="font-size:12px; color:var(--text-muted);">No tracked keys in the Session-HMAC Data Timeline for this trace.</div>';

  return `
    <div class="info-card">
      <div class="info-title">
        <span>PROOF &amp; EPISTEMIC CERTAINTY</span>
        <div style="display:flex; align-items:center; gap:6px;">
          ${isSandboxActive ? '<span class="badge b-blue">Simulated · sandbox_mock</span>' : ''}
          <span class="badge ${certCls}">${escapeHtml(step.certainty)}</span>
        </div>
      </div>
      <div style="font-size:12px;">${escapeHtml(step.certaintyReason)}</div>
      <div class="mono" style="margin-top:8px; padding-top:8px; border-top:1px solid var(--border); font-size:10.5px; color:${isSandboxActive ? 'var(--blue)' : 'var(--emerald)'};">
        ${isSandboxActive ? 'Simulated sandbox fork · evaluated against local mock flags (not captured production telemetry)' : "Twin-tested rule contract · Removal → Can't tell · Corruption → Can't tell"}
      </div>
    </div>

    <div class="info-card">
      <div class="info-title">
        <span>EVIDENCE ITEMS</span>
        <span class="badge b-slate">${escapeHtml(String(evidenceItems.length))}</span>
      </div>
      ${evidenceHtml}
    </div>

    ${untakenHtml}

    <div class="info-card">
      <div class="info-title">
        <span>SESSION-HMAC DATA TIMELINE</span>
        <span class="badge b-slate">0 bytes PII</span>
      </div>
      ${timelineHtml}
    </div>
  `;
}

/**
 * Renders Tab 2: Relevant PR & History commits for the selected step.
 * @param {any} step
 * @param {any} historyLedger
 * @returns {string}
 */
function renderPrTab(step, historyLedger) {
  const entries = Array.isArray(historyLedger?.entries) ? historyLedger.entries : [];
  if (entries.length === 0) {
    return '<div class="empty-state">No commit history ledger available for this case.</div>';
  }

  const directMatches = entries.filter(
    (entry) =>
      (Array.isArray(entry.touchedNodeIds) && entry.touchedNodeIds.includes(step.nodeId)) ||
      (Array.isArray(entry.touchedFiles) && entry.touchedFiles.includes(step.location?.file))
  );

  const relevant =
    directMatches.length > 0
      ? directMatches
      : entries.filter((entry) => entry.tier === 'changed_path' || entry.tier === 'edited_logic').slice(0, 3);

  const headingNote =
    directMatches.length > 0
      ? `${directMatches.length} commit(s) touching this node/file`
      : 'No direct node match; showing recent path commits';

  return `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
      <span class="mono" style="font-size:11px; color:var(--text-secondary);">${escapeHtml(headingNote)}</span>
    </div>
    ${relevant
      .map((c) => {
        const tierMeta = TIER_BADGE_MAP[c.tier] ?? { label: c.tier, cls: 'b-slate' };
        const files = Array.isArray(c.touchedFiles) ? c.touchedFiles : [];
        return `
          <div class="info-card">
            <div class="info-title">
              <span class="badge ${tierMeta.cls}">${escapeHtml(tierMeta.label)}</span>
              <span class="mono">${c.prNumber ? `PR #${escapeHtml(String(c.prNumber))} · ` : ''}${escapeHtml(shortSha(c.commitSha))}</span>
            </div>
            <div style="font-weight:600; font-size:12.5px; margin-bottom:6px;">${escapeHtml(c.title)}</div>
            ${c.prWhy ? `<div style="font-size:12px; color:var(--text-secondary); margin-bottom:8px;">${escapeHtml(c.prWhy)}</div>` : ''}
            <div class="delta-grid">
              <div class="delta-chip"><span>Branches</span><span class="tabular">+${escapeHtml(String(c.addedBranches ?? 0))} / -${escapeHtml(String(c.removedBranches ?? 0))}</span></div>
              <div class="delta-chip"><span>Boundary edges</span><span class="tabular">+${escapeHtml(String(c.addedBoundaryEdges ?? 0))} / -${escapeHtml(String(c.removedBoundaryEdges ?? 0))}</span></div>
            </div>
            ${files.length > 0 ? `<div class="mono" style="font-size:10.5px; color:var(--text-muted); margin-bottom:8px;">Files: ${files.map((f) => escapeHtml(f)).join(', ')}</div>` : ''}
            <button type="button" class="btn btn-sm btn-primary" data-action="open-commit-history" data-commit-sha="${escapeHtml(c.commitSha)}">
              Open in History
            </button>
          </div>
        `;
      })
      .join('')}
  `;
}

/**
 * Renders Tab 3: Code-only AI Explain lazy-loaded from /api/explain.
 * @param {any} activeCase
 * @param {any} step
 * @param {Map<string, any>} explainCache
 * @param {string | null} explainLoadingKey
 * @param {Map<string, string>} explainErrors
 * @returns {string}
 */
function renderExplainTab(activeCase, step, explainCache, explainLoadingKey, explainErrors) {
  const key = `${activeCase.id}:${step.nodeId || step.stepId}`;
  const entry = explainCache.get(key);
  const isLoading = explainLoadingKey === key;
  const err = explainErrors.get(key);

  if (isLoading) {
    return `
      <div class="info-card">
        <div class="info-title">
          <span>CODE-ONLY AI EXPLAIN</span>
          <span class="badge b-blue">Loading…</span>
        </div>
        <div class="mono" style="font-size:11.5px; color:var(--text-secondary);">
          Fetching deterministic AST explanation for ${escapeHtml(step.symbol)}…
        </div>
      </div>
    `;
  }

  if (err) {
    return `
      <div class="info-card" style="border-color:var(--red-border); background:var(--red-bg);">
        <div class="info-title" style="color:var(--red);">
          <span>EXPLANATION UNAVAILABLE</span>
          <span class="badge b-red">Error</span>
        </div>
        <div style="font-size:12px; color:#991b1b; margin-bottom:10px;">${escapeHtml(err)}</div>
        <button type="button" class="btn btn-sm btn-primary" data-action="retry-explain" data-step-id="${escapeHtml(step.stepId)}">Retry</button>
      </div>
    `;
  }

  if (!entry) {
    return `
      <div class="info-card">
        <div class="info-title">
          <span>CODE-ONLY AI EXPLAIN</span>
          <span class="badge b-slate">Lazy cached</span>
        </div>
        <p style="font-size:12px; color:var(--text-secondary); margin-bottom:10px;">
          Reads code, ASTs, and commit metadata only — never trace payloads or PII.
        </p>
        <button type="button" class="btn btn-sm btn-primary" data-action="retry-explain" data-step-id="${escapeHtml(step.stepId)}">
          Load Explanation
        </button>
      </div>
    `;
  }

  const exp = entry.explanation;
  return `
    <div class="info-card">
      <div class="info-title">
        <span>PROVENANCE</span>
        <span class="badge b-emerald">Code-only · ${escapeHtml(String(exp.traceBytesRead ?? 0))} trace bytes · Cached by (astHash + commitSha)</span>
      </div>
      <div class="mono" style="font-size:10.5px; color:var(--text-secondary); display:flex; flex-wrap:wrap; gap:8px;">
        <span>astHash: ${escapeHtml(shortSha(exp.astHash, 12))}</span>
        <span>commitSha: ${escapeHtml(shortSha(exp.commitSha))}</span>
        <span>${entry.cached ? 'Cache: HIT' : 'Cache: COLD'}</span>
        <span>${escapeHtml(exp.provenance)}</span>
      </div>
    </div>

    <div class="info-card">
      <div class="info-title"><span>SUMMARY</span></div>
      <div style="font-size:12.5px;">${escapeHtml(exp.summary)}</div>
    </div>

    <div class="info-card">
      <div class="info-title"><span>BRANCHES SUMMARY</span></div>
      <div style="font-size:12px; color:var(--text-secondary);">${escapeHtml(exp.branchesSummary)}</div>
    </div>

    <div class="info-card">
      <div class="info-title"><span>BOUNDARIES SUMMARY</span></div>
      <div style="font-size:12px; color:var(--text-secondary);">${escapeHtml(exp.boundariesSummary)}</div>
    </div>

    <div class="info-card">
      <div class="info-title"><span>HISTORY WHY</span></div>
      <div style="font-size:12px; color:var(--text-secondary);">${escapeHtml(exp.historyWhy ?? 'No path commits matched this node.')}</div>
    </div>
  `;
}

/**
 * Attaches delegated listeners to the Step-Through container once.
 * @param {HTMLElement} container
 * @param {{
 *   onSelectStep: (stepId: string) => void,
 *   onSetFilter: (filter: string) => void,
 *   onToggleFold: (nodeId: string) => void,
 *   onToggleAllFolds: () => void,
 *   onSetInspectorTab: (tab: string) => void,
 *   onOpenCommitHistory: (commitSha: string) => void,
 *   onRequestExplain: (stepId: string, force?: boolean) => void,
 *   onSandboxFork?: (flagKey: string, value: string) => void,
 *   onResetSandbox?: () => void
 * }} callbacks
 */
export function initStepView(container, callbacks) {
  if (boundContainers.has(container)) return;
  boundContainers.add(container);

  container.addEventListener('click', (event) => {
    const el = event.target instanceof Element ? event.target.closest('[data-action], [role="tab"]') : null;
    if (!el) return;

    if (el.getAttribute('role') === 'tab') {
      const tab = el.getAttribute('data-tab');
      if (tab) callbacks.onSetInspectorTab(tab);
      return;
    }

    const action = el.getAttribute('data-action');
    if (action === 'load-verdict') {
      callbacks.onVerdict?.();
    } else if (action === 'override-verdict') {
      callbacks.onVerdict?.(el.getAttribute('data-category') ?? '');
    } else if (action === 'select-step') {
      const stepId = el.getAttribute('data-step-id');
      if (stepId) callbacks.onSelectStep(stepId);
    } else if (action === 'set-step-filter') {
      const filter = el.getAttribute('data-filter');
      if (filter) callbacks.onSetFilter(filter);
    } else if (action === 'toggle-fold') {
      event.stopPropagation();
      const nodeId = el.getAttribute('data-node-id');
      if (nodeId) callbacks.onToggleFold(nodeId);
    } else if (action === 'toggle-all-folds') {
      callbacks.onToggleAllFolds();
    } else if (action === 'open-commit-history') {
      const sha = el.getAttribute('data-commit-sha');
      if (sha) callbacks.onOpenCommitHistory(sha);
    } else if (action === 'retry-explain') {
      const stepId = el.getAttribute('data-step-id');
      if (stepId) callbacks.onRequestExplain(stepId, true);
    } else if (action === 'sandbox-fork') {
      event.stopPropagation();
      const flagKey = el.getAttribute('data-flag-key');
      const flagValue = el.getAttribute('data-flag-value');
      if (flagKey && flagValue !== null) {
        callbacks.onSandboxFork?.(flagKey, flagValue);
      }
    } else if (action === 'reset-sandbox') {
      callbacks.onResetSandbox?.();
    }
  });

  // WAI-ARIA tablist keyboard navigation (ArrowLeft / ArrowRight / Home / End)
  container.addEventListener('keydown', (event) => {
    const tab = event.target instanceof Element ? event.target.closest('[role="tab"]') : null;
    if (!tab) return;
    const tablist = tab.closest('[role="tablist"]');
    if (!tablist) return;
    const tabs = qsa('[role="tab"]', tablist);
    const idx = tabs.indexOf(tab);
    if (idx === -1) return;

    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = tabs.length - 1;

    if (nextIdx !== -1) {
      event.preventDefault();
      const nextTab = tabs[nextIdx];
      const nextName = nextTab?.getAttribute('data-tab');
      if (nextName) {
        callbacks.onSetInspectorTab(nextName);
        window.requestAnimationFrame(() => {
          const escapedName =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(nextName)
              : nextName.replace(/"/g, '\\"');
          const updated = container.querySelector(`[role="tab"][data-tab="${escapedName}"]`);
          if (updated instanceof HTMLElement) updated.focus();
        });
      }
    }
  });
}

/**
 * Renders the Step-Through (Debug) lens into the target section.
 * @param {HTMLElement} container
 * @param {{
 *   activeCase: any,
 *   stepId: string | null,
 *   stepFilter: string,
 *   inspectorTab: string,
 *   foldedNodeIds: Set<string>,
 *   explainCache: Map<string, any>,
 *   explainLoadingKey: string | null,
 *   explainErrors: Map<string, string>,
 *   sandboxOverride?: { stepModel: any, flagStates?: readonly any[], flippedFromBase?: any } | null
 * }} state
 */
export function renderStepView(container, state) {
  if (renderUnmapped(container, state.activeCase)) return;
  const { activeCase } = state;
  const effectiveStepModel = state.sandboxOverride?.stepModel ?? activeCase?.stepModel;
  if (!activeCase || !effectiveStepModel) {
    container.innerHTML = '<div class="empty-state">Select a case to inspect its Step-Through execution tree.</div>';
    return;
  }

  const { codeMap, historyLedger } = activeCase;
  const stepModel = effectiveStepModel;
  const entryPoint = (codeMap?.entryPoints ?? []).find((e) => e.id === stepModel.entryPointId);
  const entrySymbol = entryPoint?.symbol ?? stepModel.entryPointId;
  const summary = stepModel.certaintySummary ?? { evidenced: 0, inferred: 0, cantTell: 0 };

  const flagStates = Array.isArray(state.sandboxOverride?.flagStates)
    ? state.sandboxOverride.flagStates
    : (Array.isArray(activeCase.sandboxFlags) ? activeCase.sandboxFlags : []);
  const overriddenFlags = flagStates.filter((f) => Boolean(f.overridden));
  const sandboxBannerHtml =
    overriddenFlags.length > 0
      ? `
        <div class="sandbox-banner" role="status">
          <div class="sandbox-banner-text">
            <span class="badge b-blue">SANDBOX MOCK</span>
            <span>Sandbox Mock Active · ${escapeHtml(overriddenFlags.map((f) => `${f.flagKey} = ${f.value}`).join(', '))} · Local mock stack only (read-only live replay)</span>
          </div>
          <button type="button" class="btn btn-sm" data-action="reset-sandbox">Reset to captured trace</button>
        </div>
      `
      : '';

  const visibleRows = computeVisibleSteps(stepModel, codeMap, state.foldedNodeIds, state.stepFilter);
  const allSteps = Array.isArray(stepModel.steps) ? stepModel.steps : [];
  const selectedStep =
    allSteps.find((s) => s.stepId === state.stepId) ??
    visibleRows[0]?.step ??
    allSteps[0] ??
    null;

  const filters = [
    { key: 'all', label: 'All' },
    { key: 'evidenced', label: 'Evidenced' },
    { key: 'inferred', label: 'Inferred' },
    { key: 'cant_tell', label: "Can't tell" },
  ];

  const treeRowsHtml =
    visibleRows.length > 0
      ? visibleRows
          .map(({ step, foldable, isFolded }) => {
            const isSelected = selectedStep?.stepId === step.stepId;
            const km = kindMeta(step.kind);
            const certCls = certaintyBadgeClass(step.certainty);
            const padLeft = 10 + Math.min(step.depth ?? 0, 8) * 18;
            const locText = `${step.location?.file ?? ''}:${step.location?.line ?? ''}`;

            const foldControl = foldable
              ? `<button type="button" class="fold-btn" data-action="toggle-fold" data-node-id="${escapeHtml(step.nodeId)}" aria-expanded="${isFolded ? 'false' : 'true'}" title="Fold / unfold helper (Space)">${isFolded ? '▸' : '▾'}</button>`
              : '<span class="fold-spacer" aria-hidden="true"></span>';

            const foldPillHtml = isFolded
              ? `<button type="button" class="fold-pill" data-action="toggle-fold" data-node-id="${escapeHtml(step.nodeId)}" style="margin-left:${padLeft + 18}px; width:calc(100% - ${padLeft + 30}px);">
                   <span class="truncate">▸ ${escapeHtml(step.foldedPseudocode || 'Collapsed helper block')}</span>
                   <span>expand</span>
                 </button>`
              : '';

            const flagKey = resolveFlagKeyForStep(step, codeMap);
            const flagState = flagKey
              ? flagStates.find((f) => f.flagKey === flagKey)
              : undefined;
            const activeFlagVal = flagState?.value ?? (flagKey ? findFlagValueFromStep(step) : null);
            const isFlagOverridden = Boolean(flagState?.overridden);
            const flagForkBarHtml =
              !isFolded && flagKey !== null && flagState !== undefined
                ? `
                  <div class="flag-fork-bar" style="margin-left:${padLeft + 18}px; width:calc(100% - ${padLeft + 30}px);">
                    <span class="flag-fork-label mono">SANDBOX FORK · <strong>${escapeHtml(flagKey)}</strong>:</span>
                    <div class="flag-fork-pills" role="group" aria-label="Sandbox fork ${escapeHtml(flagKey)}">
                      ${['true', 'false']
                        .map((val) => {
                          const isActive = activeFlagVal === val;
                          const pillClasses = [
                            'flag-pill',
                            isActive ? 'active' : '',
                            isActive && isFlagOverridden ? 'overridden' : '',
                          ]
                            .filter(Boolean)
                            .join(' ');
                          return `
                            <button
                              type="button"
                              class="${pillClasses}"
                              data-action="sandbox-fork"
                              data-flag-key="${escapeHtml(flagKey)}"
                              data-flag-value="${escapeHtml(val)}"
                              aria-pressed="${isActive ? 'true' : 'false'}"
                            >${escapeHtml(val)}</button>
                          `;
                        })
                        .join('')}
                    </div>
                    ${isFlagOverridden ? '<span class="badge b-blue">(overridden)</span>' : ''}
                  </div>
                `
                : '';

            const untakenHtml =
              !isFolded && Array.isArray(step.untakenArms) && step.untakenArms.length > 0
                ? step.untakenArms
                    .map(
                      (arm) => `
                        <div class="untaken-row" style="margin-left:${padLeft + 18}px;">
                          <span class="untaken-label">Untaken: <strong>${escapeHtml(arm.label)}</strong> · flip: ${escapeHtml(arm.flipCondition)}</span>
                          <span class="file-ref">${escapeHtml(arm.location?.file)}:${escapeHtml(String(arm.location?.line ?? ''))}</span>
                        </div>
                      `
                    )
                    .join('')
                : '';

            return `
              <div class="tree-row ${isSelected ? 'selected' : ''} ${step.kind === 'flag' ? 'kind-flag' : ''}" style="padding-left:${padLeft}px;">
                <div class="tree-main">
                  ${foldControl}
                  <button type="button" class="tree-select-btn" data-action="select-step" data-step-id="${escapeHtml(step.stepId)}">
                    <span class="badge ${km.cls}">${escapeHtml(km.label)}</span>
                    <span class="tree-expr">${escapeHtml(step.symbol)}</span>
                  </button>
                </div>
                <div class="tree-right">
                  ${typeof step.durationMs === 'number' ? `<span class="file-ref tabular">${escapeHtml(formatDurationMs(step.durationMs))}</span>` : ''}
                  <span class="badge ${certCls}">${escapeHtml(step.certainty)}</span>
                  <span class="file-ref tabular">${escapeHtml(locText)}</span>
                </div>
              </div>
              ${foldPillHtml}
              ${flagForkBarHtml}
              ${untakenHtml}
            `;
          })
          .join('')
      : '<div class="empty-state">No execution steps match the active certainty filter.</div>';

  const tabDefs = [
    { id: 'evidence', label: 'Evidence & Data' },
    { id: 'pr', label: 'PR & Diff' },
    { id: 'ai', label: 'AI Explain' },
  ];

  const activeTab = state.inspectorTab || 'evidence';
  const isSandboxActive = overriddenFlags.length > 0;
  const evidencePanelHtml = selectedStep ? renderEvidenceTab(selectedStep, stepModel, isSandboxActive) : '';
  const prPanelHtml = selectedStep ? renderPrTab(selectedStep, historyLedger) : '';
  const aiPanelHtml = selectedStep
    ? renderExplainTab(activeCase, selectedStep, state.explainCache, state.explainLoadingKey, state.explainErrors)
    : '';

  container.innerHTML = `
    ${sandboxBannerHtml}
    ${renderStepWarnings(stepModel.warnings)}
    ${renderVerdict(state.verdict, state.override)}
    <div class="subbar">
      <div>
        <div class="subbar-title">
          <span>Step through <span class="mono">${escapeHtml(entrySymbol)}</span></span>
          <span class="badge b-slate tabular">${escapeHtml(shortSha(activeCase.commitSha))}</span>
          <span class="badge b-emerald tabular">${escapeHtml(String(summary.evidenced))} Evidenced</span>
          <span class="badge b-blue tabular">${escapeHtml(String(summary.inferred))} Inferred</span>
          <span class="badge b-amber tabular">${escapeHtml(String(summary.cantTell))} Can't tell</span>
        </div>
        <div class="subbar-meta">${escapeHtml(activeCase.appId)} · trace ${escapeHtml(activeCase.traceId)} · ${escapeHtml(String(allSteps.length))} reconstructed steps</div>
      </div>

      <div class="subbar-actions">
        <div class="seg" role="group" aria-label="Filter steps by certainty">
          ${filters
            .map(
              (f) => `
                <button
                  type="button"
                  class="seg-btn ${state.stepFilter === f.key ? 'active' : ''}"
                  data-action="set-step-filter"
                  data-filter="${escapeHtml(f.key)}"
                  aria-pressed="${state.stepFilter === f.key ? 'true' : 'false'}"
                >
                  ${escapeHtml(f.label)}
                </button>
              `
            )
            .join('')}
        </div>
        <button type="button" class="btn btn-sm" data-action="toggle-all-folds">Fold / Expand</button>
      </div>
    </div>

    <div class="split-2col">
      <div class="pane-left">
        <div class="tree-toolbar">
          <span class="mono">j / k step · Space fold helper</span>
          <span class="mono tabular">Trace total: ${escapeHtml(formatDurationMs(activeCase.totalDurationMs))}</span>
        </div>
        <div class="tree-card">${treeRowsHtml}</div>
      </div>

      <aside class="pane-right" aria-label="Step inspector">
        ${
          selectedStep
            ? `
              <div class="insp-header">
                <div class="insp-title-row">
                  <span class="insp-title">${escapeHtml(selectedStep.symbol)}</span>
                  <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                    <span class="badge ${certaintyBadgeClass(selectedStep.certainty)}">${escapeHtml(selectedStep.certainty)}</span>
                    <span class="file-ref tabular">${escapeHtml(selectedStep.location?.file)}:${escapeHtml(String(selectedStep.location?.line ?? ''))}</span>
                  </div>
                </div>
                <div class="insp-reason">${escapeHtml(selectedStep.certaintyReason)}</div>
              </div>

              <div class="tabs-bar" role="tablist" aria-label="Step inspector tabs">
                ${tabDefs
                  .map(
                    (t) => `
                      <button
                        type="button"
                        role="tab"
                        id="insp-tab-${escapeHtml(t.id)}"
                        class="tab-btn"
                        data-tab="${escapeHtml(t.id)}"
                        aria-selected="${activeTab === t.id ? 'true' : 'false'}"
                        tabindex="${activeTab === t.id ? '0' : '-1'}"
                      >
                        ${escapeHtml(t.label)}
                      </button>
                    `
                  )
                  .join('')}
              </div>

              <div class="insp-panels">
                <div
                  role="tabpanel"
                  id="insp-panel-evidence"
                  aria-labelledby="insp-tab-evidence"
                  class="insp-panel-body"
                  ${activeTab === 'evidence' ? 'tabindex="0"' : 'hidden'}
                >${evidencePanelHtml}</div>
                <div
                  role="tabpanel"
                  id="insp-panel-pr"
                  aria-labelledby="insp-tab-pr"
                  class="insp-panel-body"
                  ${activeTab === 'pr' ? 'tabindex="0"' : 'hidden'}
                >${prPanelHtml}</div>
                <div
                  role="tabpanel"
                  id="insp-panel-ai"
                  aria-labelledby="insp-tab-ai"
                  class="insp-panel-body"
                  ${activeTab === 'ai' ? 'tabindex="0"' : 'hidden'}
                >${aiPanelHtml}</div>
              </div>
            `
            : '<div class="empty-state">Select an execution step to inspect evidence, PR diff, and AST explanation.</div>'
        }
      </aside>
    </div>
  `;
}
