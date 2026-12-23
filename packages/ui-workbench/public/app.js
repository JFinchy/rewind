import {
  escapeHtml,
  qs,
  qsa,
  readHashState,
  shortSha,
  showToast,
  writeHashState,
} from './lib/dom.js';
import { playNextStep } from './lib/journey-view.js';
import { lookupState, toggleCompare } from './lib/lookup-state.js';
import { initHistoryView, renderHistoryView } from './lenses/history.js';
import { initPrView, renderPrView } from './lenses/pr.js';
import { initStageView, renderStageView } from './lenses/stage.js';
import {
  collectFoldableNodeIds,
  computeVisibleSteps,
  initStepView,
  renderStepView,
} from './lenses/step.js';
import { initTraceView, renderTraceView } from './lenses/trace.js';

const LENS_CRUMBS = {
  trace: 'Investigate / Trace /',
  step: 'Debug / Step-Through /',
  history: 'Living Docs / History /',
  stage: 'Visualize / Visual Stage /',
  pr: 'Review / PR Review /',
};

const TAB_ORDER = ['evidence', 'pr', 'ai'];

const state = {
  lens: 'trace',
  cases: [],
  caseCache: new Map(),
  caseId: null,
  stepId: null,
  stepFilter: 'all',
  inspectorTab: 'evidence',
  foldedNodeIds: new Set(),
  selectedCommitSha: null,
  showOutsideCommits: true,
  showDigest: false,
  stageStepNumber: 1,
  stageMode: 'architecture',
  stagePlaying: false,
  stageTimerId: null,
  stageFrameId: null,
  prFilter: 'dim',
  prCollapseNoise: true,
  prGhostOpen: false,
  prFoldedNodeIds: new Set(),
  explainCache: new Map(),
  explainLoadingKey: null,
  explainErrors: new Map(),
  sandboxOverrideByCase: new Map(),
  paletteIdx: 0,
  lookupQuery: '',
  lookupResult: null,
  subjectViews: {},
  incident: null,
  // Keyed by the case object, so a reloaded case starts over. Overrides live
  // only here: the server stores none.
  verdicts: new WeakMap(),
  overrides: new WeakMap(),
  impacts: new WeakMap(),
};

let lookupSeq = 0;

/** @type {AbortController | null} */
let sandboxAbortController = null;
let sandboxRequestSeq = 0;

/**
 * Fetches JSON from a local workbench API endpoint with explicit error messages.
 * @param {string} url
 * @param {RequestInit} [fetchOpts]
 * @returns {Promise<any>}
 */
async function fetchJson(url, fetchOpts = {}) {
  const res = await fetch(url, {
    ...fetchOpts,
    headers: { Accept: 'application/json', ...(fetchOpts.headers ?? {}) },
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const errMsg = payload?.error || payload?.message || `HTTP ${res.status}`;
    const err = new Error(errMsg);
    err.status = res.status;
    throw err;
  }
  return payload;
}

/**
 * Returns the currently active WorkbenchCase object, if loaded.
 * @returns {any | null}
 */
function getActiveCase() {
  if (!state.caseId) return null;
  return state.caseCache.get(state.caseId) ?? null;
}

/**
 * Returns the effective StepModel for a case (sandbox override if active, else captured trace).
 * @param {any} activeCase
 * @returns {any | null}
 */
function getEffectiveStepModel(activeCase) {
  if (!activeCase) return null;
  return state.sandboxOverrideByCase.get(activeCase.id)?.stepModel ?? activeCase.stepModel ?? null;
}

/**
 * Resolves the active entry-point label for the topbar chip.
 * @param {any} activeCase
 * @returns {string}
 */
function getActiveEntryLabel(activeCase) {
  if (!activeCase) return 'Loading…';
  if (activeCase.unmapped) return 'Unknown code';
  const entryPoints = activeCase.codeMap?.entryPoints ?? [];
  const stepEntryId = activeCase.stepModel?.entryPointId;
  const matched = entryPoints.find((ep) => ep.id === stepEntryId) ?? entryPoints[0];
  return matched?.symbol ?? matched?.label ?? activeCase.title ?? activeCase.id;
}

/**
 * Clears any active Visual Stage playback interval.
 */
function stopStagePlayback() {
  if (state.stageTimerId !== null) {
    window.clearInterval(state.stageTimerId);
    state.stageTimerId = null;
  }
  state.stagePlaying = false;
}

/**
 * Aborts any in-flight sandbox fork request and invalidates pending callbacks.
 */
function cancelPendingSandboxFork() {
  sandboxRequestSeq += 1;
  if (sandboxAbortController !== null) {
    sandboxAbortController.abort();
    sandboxAbortController = null;
  }
}

/**
 * Validates and selects a stepId against the active case's effective StepModel,
 * keeping state.stageStepNumber synchronized when a matching Visual Stage step exists.
 * @param {string | null | undefined} stepId
 * @returns {boolean}
 */
function selectStepId(stepId) {
  if (!stepId) return false;
  const activeCase = getActiveCase();
  const steps = getEffectiveStepModel(activeCase)?.steps ?? [];
  if (!steps.some((s) => s.stepId === stepId)) {
    return false;
  }
  state.stepId = stepId;
  const matchedStage = getStageSteps(activeCase).find(
    (s) => s.executionStepId === stepId
  );
  if (matchedStage) {
    state.stageStepNumber = matchedStage.stepNumber;
    state.stageFrameId = null;
  }
  return true;
}

/**
 * Resolves the active VisualStage steps list safely.
 * @param {any} activeCase
 * @returns {readonly any[]}
 */
function getStageSteps(activeCase) {
  return Array.isArray(activeCase?.visualStage?.steps)
    ? activeCase.visualStage.steps
    : [];
}

/**
 * Advances or rewinds the Visual Stage step counter by delta.
 * @param {number} delta
 */
function stepStageDelta(delta) {
  const activeCase = getActiveCase();
  const stageSteps = getStageSteps(activeCase);
  if (stageSteps.length === 0) return;
  const curIdx = Math.max(
    0,
    stageSteps.findIndex((s) => s.stepNumber === state.stageStepNumber)
  );
  const nextIdx = (curIdx + delta + stageSteps.length) % stageSteps.length;
  const nextStep = stageSteps[nextIdx];
  if (nextStep) {
    state.stageStepNumber = nextStep.stepNumber;
    state.stageFrameId = null;
    if (nextStep.executionStepId) state.stepId = nextStep.executionStepId;
    renderActiveLens();
  }
}

/**
 * Toggles automated Visual Stage scrubber playback.
 */
function toggleStagePlayback() {
  const activeCase = getActiveCase();
  const stageSteps = getStageSteps(activeCase);
  if (stageSteps.length <= 1) {
    stopStagePlayback();
    renderActiveLens();
    return;
  }
  if (state.stagePlaying) {
    stopStagePlayback();
  } else {
    state.stagePlaying = true;
    state.stageTimerId = window.setInterval(() => {
      if (state.lens !== 'stage') {
        stopStagePlayback();
        return;
      }
      stepStageDelta(1);
    }, 2200);
  }
  renderActiveLens();
}

/**
 * Jumps directly from PR Review (or another lens) to Visual Stage state_machine mode at a stepNumber.
 * @param {number} stepNumber
 */
function openStateMachineStep(stepNumber) {
  const activeCase = getActiveCase();
  const stageSteps = getStageSteps(activeCase);
  const matched =
    stageSteps.find((s) => s.stepNumber === stepNumber) ?? stageSteps[0];
  state.stageMode = 'state_machine';
  state.stageFrameId = null;
  if (matched) {
    state.stageStepNumber = matched.stepNumber;
    if (matched.executionStepId) state.stepId = matched.executionStepId;
  }
  switchLens('stage');
}

/**
 * Synchronizes default stepId, Visual Stage state, PR Review state, and selectedCommitSha when switching to a case.
 * @param {any} activeCase
 * @param {string | undefined} preferredStepId
 */
function syncDefaultsForCase(activeCase, preferredStepId) {
  if (!activeCase) return;
  const steps = getEffectiveStepModel(activeCase)?.steps ?? [];
  const hasPreferred = preferredStepId && steps.some((s) => s.stepId === preferredStepId);
  state.stepId = hasPreferred ? preferredStepId : (steps[0]?.stepId ?? null);

  const stageSteps = getStageSteps(activeCase);
  const matchedStage =
    (state.stepId && stageSteps.find((s) => s.executionStepId === state.stepId)) ??
    stageSteps[0];
  state.stageStepNumber = matchedStage?.stepNumber ?? 1;
  state.stageFrameId = null;

  const availableModes = activeCase.visualStage?.availableModes ?? [];
  if (availableModes.length > 0 && !availableModes.includes(state.stageMode)) {
    state.stageMode = availableModes[0];
  }

  state.prFoldedNodeIds = new Set();
  state.prGhostOpen = false;

  const entries = activeCase.historyLedger?.entries ?? [];
  const hasCommit =
    state.selectedCommitSha &&
    entries.some((e) => e.commitSha === state.selectedCommitSha);
  if (!hasCommit) {
    const preferredCommit =
      entries.find((e) => e.tier === 'edited_logic' || e.tier === 'changed_path') ??
      entries[0];
    state.selectedCommitSha = preferredCommit?.commitSha ?? null;
  }
}

/**
 * Fetches one part of a case's investigation, dropping answers that arrive late.
 * @param {WeakMap<object, any>} parts
 * @param {any} activeCase
 * @param {string} route
 * @param {(payload: any) => any} pick
 */
async function loadCasePart(parts, activeCase, route, pick) {
  const request = { loading: true };
  parts.set(activeCase, request);
  renderActiveLens();
  const stale = () => parts.get(activeCase) !== request;
  try {
    const payload = await fetchJson(`/api/cases/${encodeURIComponent(activeCase.id)}/${route}`);
    if (stale()) return;
    parts.set(activeCase, { data: pick(payload) });
  } catch (err) {
    if (stale()) return;
    parts.set(activeCase, { error: err instanceof Error ? err.message : 'Request failed' });
  }
  renderActiveLens();
}

/** @param {string | undefined} [category] Override to set; absent keeps the current one. */
function handleVerdict(category) {
  const activeCase = getActiveCase();
  if (!activeCase) return;
  if (category !== undefined) {
    if (category) state.overrides.set(activeCase, category);
    else state.overrides.delete(activeCase);
  }
  const override = state.overrides.get(activeCase);
  const suffix = override ? `?override=${encodeURIComponent(override)}` : '';
  void loadCasePart(state.verdicts, activeCase, `verdict${suffix}`, (payload) => payload);
}

/** Drops the lookup card and invalidates every request made from it. */
function clearLookup() {
  lookupSeq += 1;
  state.lookupQuery = '';
  state.lookupResult = null;
  state.subjectViews = {};
  state.incident = null;
}

/**
 * Loads a case by ID (from cache unless force=true) and updates active state.
 * @param {string} caseId
 * @param {{ preferredStepId?: string, force?: boolean }} [opts]
 * @returns {Promise<any | null>}
 */
async function loadCase(caseId, opts = {}) {
  if (!caseId) return null;
  stopStagePlayback();
  cancelPendingSandboxFork();
  let loaded = !opts.force ? state.caseCache.get(caseId) : null;
  if (!loaded) {
    const data = await fetchJson(`/api/cases/${encodeURIComponent(caseId)}`);
    loaded = data.case;
    if (loaded) {
      state.caseCache.set(loaded.id, loaded);
    }
  }
  if (!loaded) return null;
  // Another case: the subject on screen no longer belongs to what is shown.
  if (state.caseId !== null && state.caseId !== loaded.id) clearLookup();
  state.caseId = loaded.id;
  state.foldedNodeIds = new Set();
  syncDefaultsForCase(loaded, opts.preferredStepId);
  return loaded;
}

/**
 * Lazy-fetches code-only AST explanation for the active case and step/node.
 * @param {string} stepId
 * @param {boolean} [force=false]
 */
async function requestExplain(stepId, force = false) {
  const activeCase = getActiveCase();
  if (!activeCase || !stepId) return;
  const effectiveSteps = getEffectiveStepModel(activeCase)?.steps ?? [];
  const targetStep = effectiveSteps.find((s) => s.stepId === stepId) ?? null;
  const nodeId = targetStep?.nodeId ?? null;
  const cacheTarget = nodeId || stepId;
  const key = `${activeCase.id}:${cacheTarget}`;
  if (!force && (state.explainCache.has(key) || state.explainLoadingKey === key)) {
    return;
  }

  state.explainLoadingKey = key;
  state.explainErrors.delete(key);
  renderActiveLens();

  try {
    const nodeParam = nodeId ? `&nodeId=${encodeURIComponent(nodeId)}` : '';
    const url = `/api/explain?caseId=${encodeURIComponent(activeCase.id)}&stepId=${encodeURIComponent(stepId)}${nodeParam}`;
    const data = await fetchJson(url);
    state.explainCache.set(key, {
      explanation: data.explanation,
      cached: Boolean(data.cached),
    });
  } catch (err) {
    state.explainErrors.set(
      key,
      err instanceof Error ? err.message : 'Failed to load AST explanation'
    );
  } finally {
    if (state.explainLoadingKey === key) {
      state.explainLoadingKey = null;
    }
    if (state.lens === 'step') {
      renderActiveLens();
    }
  }
}

/**
 * Renders the sidebar case selector, metadata chip, pills, and topbar chrome.
 */
function renderChrome() {
  const activeCase = getActiveCase();
  const selectEl = qs('#case-select');
  if (selectEl instanceof HTMLSelectElement) {
    selectEl.innerHTML =
      state.cases.length > 0
        ? state.cases
            .map(
              (c) =>
                `<option value="${escapeHtml(c.id)}" ${c.id === state.caseId ? 'selected' : ''}>${escapeHtml(c.title || c.id)}</option>`
            )
            .join('')
        : '<option value="">No cases available</option>';
  }

  const repoText = qs('#repo-chip-text');
  if (repoText) {
    repoText.textContent = activeCase
      ? `${activeCase.appId} · ${activeCase.branchLabel}@${shortSha(activeCase.commitSha)}`
      : 'No active case';
  }

  const entryChip = qs('#active-entry-chip');
  if (entryChip) {
    entryChip.textContent = getActiveEntryLabel(activeCase);
  }

  const crumb = qs('#topbar-crumb');
  if (crumb) {
    crumb.textContent = LENS_CRUMBS[state.lens] ?? '';
  }

  const hopPill = qs('#nav-pill-trace');
  if (hopPill) {
    const hopCount = activeCase?.hops?.length ?? 0;
    hopPill.textContent = `${hopCount} ${hopCount === 1 ? 'hop' : 'hops'}`;
  }

  const stepPill = qs('#nav-pill-step');
  if (stepPill) {
    const stepCount = getEffectiveStepModel(activeCase)?.steps?.length ?? 0;
    stepPill.textContent = `${stepCount} ${stepCount === 1 ? 'step' : 'steps'}`;
  }

  const histPill = qs('#nav-pill-history');
  if (histPill) {
    const commitCount = activeCase?.historyLedger?.entries?.length ?? 0;
    histPill.textContent = String(commitCount);
  }

  const stagePill = qs('#nav-pill-stage');
  if (stagePill) {
    const stageCount = activeCase?.visualStage?.steps?.length ?? 0;
    stagePill.textContent = `${stageCount} ${stageCount === 1 ? 'step' : 'steps'}`;
  }

  // A zero would read as "nothing ran" or "nothing changed".
  if (activeCase?.unmapped) {
    for (const pill of [stepPill, histPill, stagePill]) {
      if (pill) pill.textContent = '—';
    }
  }

  const prPill = qs('#nav-pill-pr');
  if (prPill) {
    const pr = activeCase?.unmapped ? null : activeCase?.prReview;
    if (pr && pr.prNumber !== null && pr.prNumber !== undefined) {
      prPill.textContent = `#${pr.prNumber}`;
    } else if (pr && !(pr.rows ?? []).some((r) => r.status === 'unknown')) {
      const changedCount = (pr.rows ?? []).filter((r) => r.status === 'changed').length;
      prPill.textContent = `${changedCount} diff`;
    } else {
      prPill.textContent = '—';
    }
  }

  for (const btn of qsa('.nav-btn[data-lens]')) {
    const isActive = btn.getAttribute('data-lens') === state.lens;
    btn.classList.toggle('active', isActive);
    if (isActive) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }

  for (const sec of qsa('.view')) {
    const isActive = sec.id === `view-${state.lens}`;
    sec.classList.toggle('active', isActive);
    sec.hidden = !isActive;
  }
}

/**
 * Renders the active lens view and triggers AI Explain lazy load if needed.
 */
function renderActiveLens() {
  renderChrome();
  const activeCase = getActiveCase();

  if (state.lens === 'trace') {
    const el = qs('#view-trace');
    if (el instanceof HTMLElement) {
      renderTraceView(el, {
        activeCase,
        lookupQuery: state.lookupQuery,
        lookupResult: state.lookupResult,
        subjectViews: state.subjectViews,
        incident: state.incident,
      });
    }
  } else if (state.lens === 'step') {
    const el = qs('#view-step');
    if (el instanceof HTMLElement) {
      const sandboxOverride = activeCase
        ? (state.sandboxOverrideByCase.get(activeCase.id) ?? null)
        : null;
      renderStepView(el, {
        activeCase,
        stepId: state.stepId,
        stepFilter: state.stepFilter,
        inspectorTab: state.inspectorTab,
        foldedNodeIds: state.foldedNodeIds,
        explainCache: state.explainCache,
        explainLoadingKey: state.explainLoadingKey,
        explainErrors: state.explainErrors,
        sandboxOverride,
        verdict: activeCase ? state.verdicts.get(activeCase) : undefined,
        override: activeCase ? state.overrides.get(activeCase) : undefined,
      });
      if (state.inspectorTab === 'ai' && activeCase && state.stepId) {
        const effectiveSteps = getEffectiveStepModel(activeCase)?.steps ?? [];
        const selected = effectiveSteps.find((s) => s.stepId === state.stepId);
        const key = `${activeCase.id}:${selected?.nodeId || state.stepId}`;
        if (
          !state.explainCache.has(key) &&
          state.explainLoadingKey !== key &&
          !state.explainErrors.has(key)
        ) {
          void requestExplain(state.stepId, false);
        }
      }
    }
  } else if (state.lens === 'history') {
    const el = qs('#view-history');
    if (el instanceof HTMLElement) {
      renderHistoryView(el, {
        activeCase,
        selectedCommitSha: state.selectedCommitSha,
        showOutsideCommits: state.showOutsideCommits,
        showDigest: state.showDigest,
      });
    }
  } else if (state.lens === 'stage') {
    const el = qs('#view-stage');
    if (el instanceof HTMLElement) {
      renderStageView(el, activeCase, {
        stageStepNumber: state.stageStepNumber,
        stageMode: state.stageMode,
        stagePlaying: state.stagePlaying,
        stageFrameId: state.stageFrameId,
      });
    }
  } else if (state.lens === 'pr') {
    const el = qs('#view-pr');
    if (el instanceof HTMLElement) {
      renderPrView(el, activeCase, {
        prFilter: state.prFilter,
        prCollapseNoise: state.prCollapseNoise,
        prGhostOpen: state.prGhostOpen,
        prFoldedNodeIds: state.prFoldedNodeIds,
        journeyImpact: activeCase ? state.impacts.get(activeCase) : undefined,
      });
      if (activeCase && !activeCase.unmapped && !state.impacts.has(activeCase)) {
        void loadCasePart(state.impacts, activeCase, 'journey-impact', (payload) => payload.impact);
      }
    }
  }

  writeHashState({
    lens: state.lens,
    caseId: state.caseId,
    stepId: state.stepId,
  });
}

/**
 * Switches the active lens and optionally targets a specific entry point or step.
 * @param {string} lens
 * @param {{ entryPointId?: string, stepId?: string }} [opts]
 */
function switchLens(lens, opts = {}) {
  if (lens !== 'stage') {
    stopStagePlayback();
  }
  state.lens = lens;
  const activeCase = getActiveCase();

  if (opts.stepId) {
    selectStepId(opts.stepId);
  } else if (opts.entryPointId && activeCase) {
    const steps = getEffectiveStepModel(activeCase)?.steps ?? [];
    const entry = (activeCase.codeMap?.entryPoints ?? []).find(
      (e) => e.id === opts.entryPointId
    );
    const matchingStep =
      steps.find((s) => s.nodeId === opts.entryPointId) ??
      steps.find((s) => entry && s.symbol === entry.symbol) ??
      steps[0];
    if (matchingStep) {
      selectStepId(matchingStep.stepId);
    }
  } else if (lens === 'stage' && state.stepId) {
    selectStepId(state.stepId);
  }

  renderActiveLens();
}

/**
 * Forks the active case in the local sandbox mock stack with a feature-flag override.
 * @param {string} flagKey
 * @param {string} value
 */
async function handleSandboxFork(flagKey, value) {
  const activeCase = getActiveCase();
  if (!activeCase || !flagKey) return;

  const targetCaseId = activeCase.id;
  const seq = ++sandboxRequestSeq;
  if (sandboxAbortController !== null) {
    sandboxAbortController.abort();
  }
  const controller = new AbortController();
  sandboxAbortController = controller;

  const mergedFlags = new Map();
  const prevFlagStates = state.sandboxOverrideByCase.get(targetCaseId)?.flagStates;
  if (Array.isArray(prevFlagStates)) {
    for (const f of prevFlagStates) {
      if (f && f.overridden && typeof f.flagKey === 'string') {
        mergedFlags.set(f.flagKey, String(f.value));
      }
    }
  }
  mergedFlags.set(flagKey, String(value));

  const params = new URLSearchParams();
  for (const [k, v] of mergedFlags.entries()) {
    params.append('flag', k);
    params.append('value', v);
  }

  try {
    const url = `/api/cases/${encodeURIComponent(targetCaseId)}/sandbox-fork?${params.toString()}`;
    const data = await fetchJson(url, { signal: controller.signal });
    if (seq !== sandboxRequestSeq || state.caseId !== targetCaseId) {
      return;
    }
    if (!data?.stepModel) {
      showToast('Sandbox fork returned no step model.', 'err');
      return;
    }

    const flagStates = Array.isArray(data.flagStates) ? data.flagStates : [];
    const anyOverridden = flagStates.some((f) => Boolean(f.overridden));
    if (anyOverridden) {
      state.sandboxOverrideByCase.set(targetCaseId, {
        mode: data.mode ?? 'sandbox_mock',
        stepModel: data.stepModel,
        flagStates,
        flippedFromBase: data.flippedFromBase ?? {
          newlyEvidencedStepIds: [],
          newlyUntakenArms: [],
        },
      });
    } else {
      state.sandboxOverrideByCase.delete(targetCaseId);
    }

    const nextSteps = Array.isArray(data.stepModel.steps) ? data.stepModel.steps : [];
    if (!state.stepId || !nextSteps.some((s) => s.stepId === state.stepId)) {
      state.stepId = nextSteps[0]?.stepId ?? null;
    }

    renderActiveLens();
    showToast(
      anyOverridden
        ? `Sandbox mock active: ${flagKey} = ${value}.`
        : `Sandbox reset to captured trace (${flagKey} = ${value}).`,
      'ok'
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return;
    }
    if (seq !== sandboxRequestSeq || state.caseId !== targetCaseId) {
      return;
    }
    const msg = err instanceof Error ? err.message : 'Sandbox fork failed';
    showToast(`Sandbox fork failed: ${msg}`, 'err');
  } finally {
    if (sandboxAbortController === controller) {
      sandboxAbortController = null;
    }
  }
}

/**
 * Clears any active sandbox flag override for the current case, restoring the captured trace.
 */
function handleResetSandbox() {
  const activeCase = getActiveCase();
  if (!activeCase) return;
  cancelPendingSandboxFork();
  state.sandboxOverrideByCase.delete(activeCase.id);
  const baseSteps = activeCase.stepModel?.steps ?? [];
  if (!state.stepId || !baseSteps.some((s) => s.stepId === state.stepId)) {
    state.stepId = baseSteps[0]?.stepId ?? null;
  }
  renderActiveLens();
  showToast('Restored captured trace.', 'info');
}

/** Makes a case returned by a lookup or a history row the active one. */
function showCase(foundCase) {
  stopStagePlayback();
  cancelPendingSandboxFork();
  state.caseCache.set(foundCase.id, foundCase);
  if (!state.cases.some((c) => c.id === foundCase.id)) {
    state.cases.push(foundCase);
  }
  state.caseId = foundCase.id;
  state.foldedNodeIds = new Set();
  syncDefaultsForCase(foundCase);
}

/**
 * Looks up any identifier via GET /api/lookup. The identifier is sent in a
 * header so it never appears in a URL, and is dropped from state when sensitive.
 * @param {string} query
 * @param {string} [kind] Kind the engineer chose when detection was not exact.
 */
async function handleTraceLookup(query, kind) {
  clearLookup();
  const seq = lookupSeq;
  // A pasted link is an incident URL, never an identifier; the server decides if it is allowed.
  if (/^https?:\/\//i.test(query)) return handleIncident(query, seq);
  // Render now, so the previous answer is not shown while this one is pending.
  renderActiveLens();
  const suffix = kind ? `?kind=${encodeURIComponent(kind)}` : '';
  try {
    const data = await fetchJson(`/api/lookup${suffix}`, {
      headers: { 'x-rewind-identifier': encodeURIComponent(query) },
    });
    if (seq !== lookupSeq) return;
    Object.assign(state, lookupState(query, data));
    if (data.case) {
      showCase(data.case);
      const matchInfo = data.matchedBy ? ` (matched by ${data.matchedBy})` : '';
      showToast(`Loaded ${data.case.title || data.case.id}${matchInfo}.`, 'ok');
    }
    renderActiveLens();
  } catch (err) {
    if (seq !== lookupSeq) return;
    const msg = err instanceof Error ? err.message : 'Lookup failed';
    showToast(`Lookup failed: ${msg}`, 'err');
    renderActiveLens();
  }
}

/**
 * Opens an incident by its URL, sent in a header.
 * @param {string} url
 * @param {number} seq
 */
async function handleIncident(url, seq) {
  state.incident = { loading: true };
  renderActiveLens();
  try {
    const data = await fetchJson('/api/incident', {
      headers: { 'x-rewind-incident': encodeURIComponent(url) },
    });
    if (seq !== lookupSeq) return;
    state.incident = { data: data.incident };
  } catch (err) {
    if (seq !== lookupSeq) return;
    state.incident = { error: err instanceof Error ? err.message : 'Request failed' };
  }
  renderActiveLens();
}

/** @param {string} incidentId */
async function handleBlastRadius(incidentId) {
  const incident = state.incident;
  if (!incident) return;
  const request = { loading: true };
  incident.blast = request;
  renderActiveLens();
  const stale = () => state.incident !== incident || incident.blast !== request;
  try {
    const data = await fetchJson(`/api/incidents/${encodeURIComponent(incidentId)}/blast-radius`);
    if (stale()) return;
    incident.blast = { data: data.blastRadius };
  } catch (err) {
    if (stale()) return;
    incident.blast = { error: err instanceof Error ? err.message : 'Request failed' };
  }
  renderActiveLens();
}

/**
 * Loads a subject's card or history, ignoring answers that arrive late.
 * @param {string} ref
 * @param {'card' | 'history'} part
 */
async function handleSubject(ref, part) {
  const generation = lookupSeq;
  const view = (state.subjectViews[ref] ??= {});
  const request = { loading: true };
  view[part] = request;
  renderActiveLens();
  const stale = () => generation !== lookupSeq || view[part] !== request;
  try {
    const hex = encodeURIComponent(ref.slice(ref.indexOf(':') + 1));
    const data = await fetchJson(`/api/subjects/${hex}/${part}`);
    if (stale()) return;
    view[part] = { data: data[part] };
  } catch (err) {
    if (stale()) return;
    view[part] = { error: err instanceof Error ? err.message : 'Request failed' };
  }
  renderActiveLens();
}

let rowSeq = 0;

/**
 * Opens a history row in Step-Through, or plays it back in the Visual Stage.
 * @param {string} traceId
 * @param {'case' | 'replay' | 'pr'} mode
 * @returns {Promise<boolean>} True once the request is on screen.
 */
async function handleOpenRow(traceId, mode) {
  const generation = lookupSeq;
  const seq = ++rowSeq;
  const stale = () => generation !== lookupSeq || seq !== rowSeq;
  try {
    const route = mode === 'replay' ? 'replay' : 'case';
    const data = await fetchJson(`/api/traces/${encodeURIComponent(traceId)}/${route}`);
    if (stale()) return false;
    showCase(data.case);
    if (mode === 'replay') showToast('Playing back the captured trace. Nothing is re-sent.', 'info');
    switchLens(mode === 'replay' ? 'stage' : mode === 'pr' ? 'pr' : 'step');
    return true;
  } catch (err) {
    if (stale()) return false;
    showToast(err instanceof Error ? err.message : 'Unable to open the request', 'err');
    renderActiveLens();
    return false;
  }
}

/**
 * Plays a run's next read-only step, naming every step it passes over. The
 * server refuses anything that is not read-only, whatever is asked here.
 * @param {string} ref
 * @param {number} journeyIndex
 * @param {number} runIndex
 */
async function handleJourneyReplay(ref, journeyIndex, runIndex) {
  const view = state.subjectViews[ref];
  const run = view?.journeys?.data?.journeys[journeyIndex]?.runs[runIndex];
  if (!run) return;
  const next = await playNextStep(view, `${journeyIndex}:${runIndex}`, run, (traceId) =>
    handleOpenRow(traceId, 'replay')
  );
  if (next.passed.length > 0) showToast(next.passed.join('; '), 'info');
  if (!next.step) showToast('No further read-only step in this run.', 'info');
}

/**
 * Selects a history row; the second selection for a subject compares the two.
 * @param {string} ref
 * @param {string} traceId
 */
async function handleCompare(ref, traceId) {
  const view = (state.subjectViews[ref] ??= {});
  const [left, right] = toggleCompare(view, traceId);
  if (!right) {
    renderActiveLens();
    return;
  }
  const generation = lookupSeq;
  const request = { loading: true };
  view.comparison = request;
  renderActiveLens();
  const stale = () => generation !== lookupSeq || view.comparison !== request;
  try {
    const params = new URLSearchParams({ left, right });
    const data = await fetchJson(`/api/compare?${params.toString()}`);
    if (stale()) return;
    view.comparison = { data: data.comparison };
  } catch (err) {
    if (stale()) return;
    view.comparison = { error: err instanceof Error ? err.message : 'Comparison failed' };
  }
  renderActiveLens();
}

/**
 * Builds searchable Command Palette items from loaded cases and active case entry points.
 * @param {string} query
 * @returns {Array<{ kind: 'case' | 'entry', id: string, title: string, subtitle: string, badges: string[] }>}
 */
function buildPaletteItems(query) {
  const q = query.trim().toLowerCase();
  const items = [];
  const activeCase = getActiveCase();

  for (const ep of activeCase?.codeMap?.entryPoints ?? []) {
    items.push({
      kind: 'entry',
      id: ep.id,
      title: ep.symbol || ep.label || ep.id,
      subtitle: `${ep.kind} · ${ep.file}:${ep.line}`,
      badges: [ep.language || 'ts', 'Entry'],
    });
  }

  for (const c of state.cases) {
    items.push({
      kind: 'case',
      id: c.id,
      title: c.title || c.id,
      subtitle: `${c.appId ?? ''} · trace ${c.traceId ?? ''} · ${shortSha(c.commitSha)}`,
      badges: [c.source || 'case', c.id === state.caseId ? 'Active' : 'Case'],
    });
  }

  if (!q) return items;
  return items.filter(
    (item) =>
      item.title.toLowerCase().includes(q) ||
      item.subtitle.toLowerCase().includes(q) ||
      item.id.toLowerCase().includes(q)
  );
}

/**
 * Renders filtered Command Palette rows into #palette-list.
 */
function renderPalette() {
  const input = qs('#palette-input');
  const listEl = qs('#palette-list');
  if (!(listEl instanceof HTMLElement)) return;
  const query = input instanceof HTMLInputElement ? input.value : '';
  const items = buildPaletteItems(query);
  if (state.paletteIdx >= items.length) state.paletteIdx = Math.max(0, items.length - 1);

  if (items.length === 0) {
    listEl.innerHTML = '<div class="palette-empty">No matching cases or entry points.</div>';
    return;
  }

  listEl.innerHTML = items
    .map(
      (item, idx) => `
        <button
          type="button"
          role="option"
          aria-selected="${idx === state.paletteIdx ? 'true' : 'false'}"
          class="palette-item ${idx === state.paletteIdx ? 'active' : ''}"
          data-palette-kind="${escapeHtml(item.kind)}"
          data-palette-id="${escapeHtml(item.id)}"
        >
          <div style="min-width:0;">
            <div class="palette-item-title truncate">${escapeHtml(item.title)}</div>
            <div class="palette-item-sub truncate">${escapeHtml(item.subtitle)}</div>
          </div>
          <div style="display:flex; gap:5px; flex-shrink:0;">
            ${item.badges.map((b) => `<span class="badge b-slate">${escapeHtml(b)}</span>`).join('')}
          </div>
        </button>
      `
    )
    .join('');
}

/**
 * Opens the native <dialog id="palette-dialog"> command palette.
 */
function openPalette() {
  const dialog = qs('#palette-dialog');
  const input = qs('#palette-input');
  if (!(dialog instanceof HTMLDialogElement)) return;
  if (dialog.open) return;
  state.paletteIdx = 0;
  if (input instanceof HTMLInputElement) input.value = '';
  renderPalette();
  dialog.showModal();
  if (input instanceof HTMLInputElement) input.focus();
}

/**
 * Closes the command palette dialog if open.
 */
function closePalette() {
  const dialog = qs('#palette-dialog');
  if (dialog instanceof HTMLDialogElement && dialog.open) {
    dialog.close();
  }
}

/**
 * Applies a selected Command Palette item (case switch or entry-point jump).
 * @param {string} kind
 * @param {string} id
 */
async function activatePaletteItem(kind, id) {
  closePalette();
  if (kind === 'case') {
    try {
      await loadCase(id);
      renderActiveLens();
      showToast(`Switched case to ${id}.`, 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load case', 'err');
    }
  } else if (kind === 'entry') {
    switchLens('step', { entryPointId: id });
  }
}

/**
 * Progressive enhancement fallback for <dialog closedby="any"> when unsupported.
 */
function installDialogClosedByFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of qsa('dialog[closedby="any"]')) {
    if (!(dialog instanceof HTMLDialogElement)) continue;
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

/**
 * Copies an IDs-only share URL (#lens=...&case=...&step=...) to clipboard.
 */
async function handleShareLink() {
  writeHashState({
    lens: state.lens,
    caseId: state.caseId,
    stepId: state.stepId,
  });
  const url = window.location.href;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
    }
    showToast(
      `Copied IDs-only share link (${window.location.hash}) — 0 bytes of client data.`,
      'ok'
    );
  } catch {
    showToast(`Share URL ready in address bar (${window.location.hash}) — 0 bytes of client data.`, 'info');
  }
}

/**
 * Wires all static shell, dialog, roadmap, lens, and keyboard event listeners.
 */
function bindEvents() {
  installDialogClosedByFallback();

  const traceEl = qs('#view-trace');
  if (traceEl instanceof HTMLElement) {
    initTraceView(traceEl, {
      onJumpLens: (lens, entryPointId) => switchLens(lens, { entryPointId }),
      onTraceLookup: (query, kind) => void handleTraceLookup(query, kind),
      getLookupQuery: () => state.lookupResult?.query ?? '',
      onSubject: (ref, part) => void handleSubject(ref, part),
      onBlastRadius: (incidentId) => void handleBlastRadius(incidentId),
      onOpenRow: (traceId, mode) => void handleOpenRow(traceId, mode),
      onCompare: (ref, traceId) => void handleCompare(ref, traceId),
      onJourneyReplay: (ref, journey, run) => void handleJourneyReplay(ref, journey, run),
    });
  }

  const stepEl = qs('#view-step');
  if (stepEl instanceof HTMLElement) {
    initStepView(stepEl, {
      onSelectStep: (stepId) => {
        selectStepId(stepId);
        renderActiveLens();
      },
      onSetFilter: (filter) => {
        state.stepFilter = filter;
        renderActiveLens();
      },
      onToggleFold: (nodeId) => {
        if (state.foldedNodeIds.has(nodeId)) state.foldedNodeIds.delete(nodeId);
        else state.foldedNodeIds.add(nodeId);
        renderActiveLens();
      },
      onToggleAllFolds: () => {
        const activeCase = getActiveCase();
        const effectiveStepModel = getEffectiveStepModel(activeCase);
        if (!activeCase || !effectiveStepModel) return;
        const foldable = collectFoldableNodeIds(effectiveStepModel, activeCase.codeMap);
        if (state.foldedNodeIds.size > 0) {
          state.foldedNodeIds.clear();
        } else {
          state.foldedNodeIds = new Set(foldable);
        }
        renderActiveLens();
      },
      onSetInspectorTab: (tab) => {
        state.inspectorTab = tab;
        renderActiveLens();
      },
      onOpenCommitHistory: (commitSha) => {
        state.selectedCommitSha = commitSha;
        switchLens('history');
      },
      onRequestExplain: (stepId, force) => void requestExplain(stepId, force),
      onSandboxFork: (flagKey, value) => void handleSandboxFork(flagKey, value),
      onResetSandbox: () => handleResetSandbox(),
      onVerdict: (category) => handleVerdict(category),
    });
  }

  const historyEl = qs('#view-history');
  if (historyEl instanceof HTMLElement) {
    initHistoryView(historyEl, {
      onSelectCommit: (sha) => {
        state.selectedCommitSha = sha;
        renderActiveLens();
      },
      onToggleOutside: (checked) => {
        state.showOutsideCommits = checked;
        renderActiveLens();
      },
      onToggleDigest: () => {
        state.showDigest = !state.showDigest;
        renderActiveLens();
      },
      onJumpStep: (stepId) => switchLens('step', { stepId }),
    });
  }

  const stageEl = qs('#view-stage');
  if (stageEl instanceof HTMLElement) {
    initStageView(stageEl, {
      onSelectStepNumber: (stepNumber) => {
        state.stageStepNumber = stepNumber;
        state.stageFrameId = null;
        const matched = getStageSteps(getActiveCase()).find(
          (s) => s.stepNumber === stepNumber
        );
        if (matched?.executionStepId) state.stepId = matched.executionStepId;
        renderActiveLens();
      },
      onPreviewFrame: (frameId) => {
        state.stageFrameId = frameId;
        renderActiveLens();
      },
      onSetMode: (mode) => {
        state.stageMode = mode;
        renderActiveLens();
      },
      onTogglePlay: () => {
        toggleStagePlayback();
      },
      onStepDelta: (delta) => {
        stepStageDelta(delta);
      },
      onJumpToStepThrough: (executionStepId) => {
        switchLens('step', { stepId: executionStepId });
      },
    });
  }

  const prEl = qs('#view-pr');
  if (prEl instanceof HTMLElement) {
    initPrView(prEl, {
      onSetFilter: (filter) => {
        state.prFilter = filter;
        renderActiveLens();
      },
      onToggleNoise: (checked) => {
        state.prCollapseNoise = checked;
        renderActiveLens();
      },
      onToggleGhostDiff: () => {
        state.prGhostOpen = !state.prGhostOpen;
        renderActiveLens();
      },
      onToggleFold: (nodeId) => {
        if (state.prFoldedNodeIds.has(nodeId)) state.prFoldedNodeIds.delete(nodeId);
        else state.prFoldedNodeIds.add(nodeId);
        renderActiveLens();
      },
      onOpenStateMachineStep: (stepNumber) => {
        openStateMachineStep(stepNumber);
      },
    });
  }

  // Sidebar navigation
  const sidebarNav = qs('.sidebar-nav');
  if (sidebarNav) {
    sidebarNav.addEventListener('click', (event) => {
      const btn = event.target instanceof Element ? event.target.closest('.nav-btn[data-lens]') : null;
      if (!btn) return;
      const lens = btn.getAttribute('data-lens');
      if (lens) switchLens(lens);
    });
  }

  // Sidebar case switcher
  const caseSelect = qs('#case-select');
  if (caseSelect instanceof HTMLSelectElement) {
    caseSelect.addEventListener('change', () => {
      const nextId = caseSelect.value;
      if (nextId && nextId !== state.caseId) {
        void loadCase(nextId)
          .then(() => renderActiveLens())
          .catch((err) => showToast(err instanceof Error ? err.message : 'Failed to switch case', 'err'));
      }
    });
  }

  // Topbar buttons
  qs('#palette-trigger')?.addEventListener('click', () => openPalette());
  qs('#share-btn')?.addEventListener('click', () => void handleShareLink());
  qs('#palette-close-btn')?.addEventListener('click', () => closePalette());

  // Command palette input & list delegation
  const paletteInput = qs('#palette-input');
  if (paletteInput instanceof HTMLInputElement) {
    paletteInput.addEventListener('input', () => {
      state.paletteIdx = 0;
      renderPalette();
    });
  }

  qs('#palette-list')?.addEventListener('click', (event) => {
    const item = event.target instanceof Element ? event.target.closest('.palette-item') : null;
    if (!item) return;
    const kind = item.getAttribute('data-palette-kind');
    const id = item.getAttribute('data-palette-id');
    if (kind && id) void activatePaletteItem(kind, id);
  });

  // Hashchange sync
  window.addEventListener('hashchange', () => {
    const hash = readHashState();
    const applyHash = async () => {
      if (hash.caseId && hash.caseId !== state.caseId) {
        try {
          await loadCase(hash.caseId, { preferredStepId: hash.stepId });
        } catch {
          // Ignore unknown hash case ID
        }
      } else if (hash.stepId) {
        selectStepId(hash.stepId);
      }
      if (hash.lens) {
        if (hash.lens !== 'stage') stopStagePlayback();
        state.lens = hash.lens;
      }
      renderActiveLens();
    };
    void applyHash();
  });

  // Global keyboard shortcuts
  window.addEventListener('keydown', (event) => {
    const dialog = qs('#palette-dialog');
    const paletteOpen = dialog instanceof HTMLDialogElement && dialog.open;

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (paletteOpen) closePalette();
      else openPalette();
      return;
    }

    if (event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }

    const activeTag = document.activeElement?.tagName ?? '';
    const inTextControl = ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeTag);

    if (event.key === '/' && !paletteOpen && !inTextControl) {
      event.preventDefault();
      openPalette();
      return;
    }

    if (paletteOpen) {
      const input = qs('#palette-input');
      const items = buildPaletteItems(input instanceof HTMLInputElement ? input.value : '');
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (items.length > 0) {
          state.paletteIdx = Math.min(items.length - 1, state.paletteIdx + 1);
          renderPalette();
        }
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (items.length > 0) {
          state.paletteIdx = Math.max(0, state.paletteIdx - 1);
          renderPalette();
        }
      } else if (event.key === 'Enter' && items[state.paletteIdx]) {
        event.preventDefault();
        const chosen = items[state.paletteIdx];
        void activatePaletteItem(chosen.kind, chosen.id);
      }
      return;
    }

    if (event.key === 'Escape') {
      const piiPop = qs('#pii-popover');
      if (piiPop instanceof HTMLElement && piiPop.matches(':popover-open')) {
        piiPop.hidePopover?.();
      }
      return;
    }

    if (inTextControl) return;

    if (state.lens === 'step') {
      const activeCase = getActiveCase();
      const effectiveStepModel = getEffectiveStepModel(activeCase);
      if (!effectiveStepModel) return;
      const visible = computeVisibleSteps(
        effectiveStepModel,
        activeCase.codeMap,
        state.foldedNodeIds,
        state.stepFilter
      );
      const idx = visible.findIndex((v) => v.step.stepId === state.stepId);

      if (event.key === 'j') {
        event.preventDefault();
        const next = idx < visible.length - 1 ? visible[idx + 1] : visible[0];
        if (next && selectStepId(next.step.stepId)) {
          renderActiveLens();
        }
      } else if (event.key === 'k') {
        event.preventDefault();
        const prev = idx > 0 ? visible[idx - 1] : visible[visible.length - 1];
        if (prev && selectStepId(prev.step.stepId)) {
          renderActiveLens();
        }
      } else if (event.key === ' ') {
        if (event.defaultPrevented) return;
        const activeEl = document.activeElement;
        const inInteractiveControl =
          activeEl instanceof HTMLElement &&
          Boolean(activeEl.closest('button, a[href], [role="tab"], summary'));
        const current = idx >= 0 ? visible[idx] : null;
        if (!inInteractiveControl && current?.foldable) {
          event.preventDefault();
          const nodeId = current.step.nodeId;
          if (state.foldedNodeIds.has(nodeId)) state.foldedNodeIds.delete(nodeId);
          else state.foldedNodeIds.add(nodeId);
          renderActiveLens();
        }
      } else if (
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
        !(document.activeElement instanceof Element && document.activeElement.getAttribute('role') === 'tab')
      ) {
        event.preventDefault();
        const curTabIdx = TAB_ORDER.indexOf(state.inspectorTab);
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        const nextIdx = (curTabIdx + delta + TAB_ORDER.length) % TAB_ORDER.length;
        state.inspectorTab = TAB_ORDER[nextIdx] ?? 'evidence';
        renderActiveLens();
      }
    } else if (state.lens === 'stage') {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const activeEl = document.activeElement;
        if (activeEl instanceof Element && activeEl.getAttribute('role') === 'tab') {
          return;
        }
        event.preventDefault();
        stepStageDelta(event.key === 'ArrowRight' ? 1 : -1);
      } else if (event.key === ' ') {
        if (event.defaultPrevented) return;
        const activeEl = document.activeElement;
        const inInteractiveControl =
          activeEl instanceof HTMLElement &&
          Boolean(activeEl.closest('button, a[href], [role="tab"], [role="button"], summary'));
        if (!inInteractiveControl) {
          event.preventDefault();
          toggleStagePlayback();
        }
      }
    }
  });
}

/**
 * Bootstraps the Rewind Execution Workbench UI.
 */
async function bootstrap() {
  bindEvents();
  const initialHash = readHashState();
  if (initialHash.lens) state.lens = initialHash.lens;

  try {
    const data = await fetchJson('/api/workbench');
    state.cases = Array.isArray(data?.cases) ? data.cases : [];

    const initialCaseId =
      initialHash.caseId && state.cases.some((c) => c.id === initialHash.caseId)
        ? initialHash.caseId
        : state.cases[0]?.id;

    if (initialCaseId) {
      await loadCase(initialCaseId, { preferredStepId: initialHash.stepId });
    }
    renderActiveLens();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to reach /api/workbench';
    showToast(`Workbench load error: ${msg}`, 'err');
    renderActiveLens();
  }
}

void bootstrap();
