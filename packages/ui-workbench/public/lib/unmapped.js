/** Shown by every lens for a trace no loaded code can explain. */
export const UNMAPPED_MESSAGE = "Can't tell which code produced this trace";

/**
 * Fills a lens with the unmapped notice. Returns true when it did, so the
 * renderer stops before claiming anything about code.
 * @param {{ innerHTML: string }} container
 * @param {any} activeCase
 */
export function renderUnmapped(container, activeCase) {
  if (!activeCase?.unmapped) return false;
  container.innerHTML = `<div class="empty-state" role="status">${UNMAPPED_MESSAGE.replace("'", '&#39;')}. The Trace lens shows only what was recorded.</div>`;
  return true;
}
