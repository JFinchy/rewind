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
