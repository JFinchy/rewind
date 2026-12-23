import { escapeHtml } from './dom.js';

/**
 * Why a step model claims less than it might: the engine's own warnings.
 * @param {readonly string[] | undefined} warnings
 */
export function renderStepWarnings(warnings) {
  if (!warnings?.length) return '';
  return `
    <div class="info-card" role="status" aria-label="Evidence warnings">
      ${warnings.map((w) => `<div class="file-ref">${escapeHtml(w)}</div>`).join('')}
    </div>`;
}
