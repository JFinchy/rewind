/**
 * What may stay on screen after a lookup answer. The typed value is kept only
 * when there are kinds to choose from (or it named a case) so that an
 * unrecognized entry, which may be personal data, is dropped.
 * @param {string} query
 * @param {any} data Response of GET /api/lookup.
 * @returns {{ lookupQuery: string, lookupResult: any }}
 */
export function lookupState(query, data) {
  const candidates = data?.detection?.candidates ?? [];
  const sensitive = candidates.some((c) => c.sensitive);
  const keepInput = !sensitive && (candidates.length > 0 || Boolean(data?.case));
  const lookupQuery = keepInput ? query : '';
  if (data?.case) return { lookupQuery, lookupResult: null };
  const mustChoose = candidates.length > 0 && !data?.resolution && !data?.telemetry && !data?.caseMatch;
  return { lookupQuery, lookupResult: mustChoose ? { ...data, query } : data };
}

/**
 * Toggles a history row for comparison within one subject's view, keeping at
 * most two, so rows of different subjects are never compared by accident.
 * @param {{ compareIds?: string[], comparison?: any }} view
 * @param {string} traceId
 * @returns {string[]} The selection after the change.
 */
export function toggleCompare(view, traceId) {
  const ids = view.compareIds ?? [];
  view.compareIds = ids.includes(traceId)
    ? ids.filter((id) => id !== traceId)
    : [...ids, traceId].slice(-2);
  view.comparison = null;
  return view.compareIds;
}
