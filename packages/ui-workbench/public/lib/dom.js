/**
 * DOM, formatting, XSS-escaping, toast, and IDs-only hash utilities.
 */

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const VALID_LENSES = new Set(['trace', 'step', 'history', 'stage', 'pr']);
const SAFE_ID_RE = /^[a-zA-Z0-9._:/-]{1,160}$/;

/**
 * Escapes dynamic text for safe HTML/SVG interpolation.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Queries the first matching descendant element.
 * @param {string} selector
 * @param {ParentNode} [root=document]
 * @returns {Element | null}
 */
export function qs(selector, root = document) {
  return root.querySelector(selector);
}

/**
 * Queries all matching descendant elements as an Array.
 * @param {string} selector
 * @param {ParentNode} [root=document]
 * @returns {Element[]}
 */
export function qsa(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

/**
 * Formats a duration in milliseconds for tabular display.
 * @param {number | null | undefined} ms
 * @returns {string}
 */
export function formatDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms > 0 && ms < 1) return '<1 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/**
 * Truncates a Git commit SHA for compact badges.
 * @param {string | null | undefined} sha
 * @param {number} [len=7]
 * @returns {string}
 */
export function shortSha(sha, len = 7) {
  if (!sha) return '—';
  return String(sha).slice(0, len);
}

/**
 * Truncates an ephemeral session HMAC fingerprint for timeline cells.
 * @param {string | null | undefined} fingerprint
 * @returns {string}
 */
export function shortFingerprint(fingerprint) {
  if (!fingerprint) return '—';
  const str = String(fingerprint);
  if (str.length <= 14) return str;
  return `${str.slice(0, 9)}..${str.slice(-4)}`;
}

/**
 * Displays a transient notification toast inside #toast-host.
 * @param {string} message
 * @param {'info' | 'ok' | 'err'} [kind='info']
 */
export function showToast(message, kind = 'info') {
  const host = qs('#toast-host');
  if (!host) return;
  const el = document.createElement('div');
  const safeKind = kind === 'ok' || kind === 'err' ? kind : 'info';
  el.className = `toast ${safeKind}`;
  el.textContent = String(message);
  host.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, 3400);
}

/**
 * Reads allowlisted IDs-only state from window.location.hash.
 * Never reads or parses client/trace payload values.
 * @returns {{ lens?: string, caseId?: string, stepId?: string }}
 */
export function readHashState() {
  const raw = window.location.hash.replace(/^#/, '');
  if (!raw) return {};
  const params = new URLSearchParams(raw);
  const out = {};
  const lens = params.get('lens');
  const caseId = params.get('case');
  const stepId = params.get('step');
  if (lens && VALID_LENSES.has(lens)) out.lens = lens;
  if (caseId && SAFE_ID_RE.test(caseId)) out.caseId = caseId;
  if (stepId && SAFE_ID_RE.test(stepId)) out.stepId = stepId;
  return out;
}

/**
 * Writes IDs-only navigation state (#lens=...&case=...&step=...) to URL hash.
 * @param {{ lens: string, caseId?: string | null, stepId?: string | null }} state
 */
export function writeHashState({ lens, caseId, stepId }) {
  const params = new URLSearchParams();
  if (lens && VALID_LENSES.has(lens)) params.set('lens', lens);
  if (caseId && SAFE_ID_RE.test(caseId)) params.set('case', caseId);
  if (stepId && SAFE_ID_RE.test(stepId)) params.set('step', stepId);
  const nextHash = `#${params.toString()}`;
  if (window.location.hash !== nextHash) {
    window.history.replaceState(null, '', nextHash);
  }
}
