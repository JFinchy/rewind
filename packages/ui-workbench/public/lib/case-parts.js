/**
 * Parts of a case's investigation fetched by the page: verdicts and journey
 * impact, each a WeakMap from the case object to its part.
 */

/**
 * Fetches one part, dropping an answer that a later request replaced.
 * @param {WeakMap<object, any>} parts
 * @param {object} key
 * @param {() => Promise<any>} fetchPart
 * @param {() => void} render
 */
export async function loadCasePart(parts, key, fetchPart, render) {
  const request = { loading: true };
  parts.set(key, request);
  render();
  let next;
  try {
    next = { data: await fetchPart() };
  } catch (err) {
    next = { error: err instanceof Error ? err.message : 'Request failed' };
  }
  if (parts.get(key) !== request) return;
  parts.set(key, next);
  render();
}

/** A failure is not an answer: forget it so the part is asked for again. */
export function forgetFailed(parts, key) {
  if (parts.get(key)?.error !== undefined) parts.delete(key);
}

/** A blast radius adds links, so every fetched part is out of date. Overrides stay. */
export function resetCaseParts(state) {
  state.verdicts = new WeakMap();
  state.impacts = new WeakMap();
}
