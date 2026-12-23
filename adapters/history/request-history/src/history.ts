import type {
  ApmSearch,
  ApmTraceSummary,
  MaskedField,
  NormalizedTrace,
  RequestHistoryAdapter,
  RequestHistoryResult,
  RequestHistoryRow,
  TelemetrySpan,
} from '@rewind/core-model';
import { createSessionMasker, type SessionMasker } from '@rewind/masker';
import { classifyReplayability } from './replayability.js';

const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 50;

/** Entry names known from code, which are safe to show in cleartext. */
export type KnownEntryNames = () => ReadonlySet<string>;

/** Span names are free text, so only names that match known code are shown. */
function createRowMasker(known: KnownEntryNames, sensitivePatterns: readonly string[] = []) {
  const masker = createSessionMasker({
    sensitivePatterns,
    policy: { allowlist: ['request.entry', 'service.name'], denyByDefault: true },
  });
  return {
    entry(name: string | undefined): MaskedField {
      const isKnown = name !== undefined && known().has(name);
      return masker.maskField(isKnown ? 'request.entry' : 'request.name', name);
    },
    service(name: string | undefined): MaskedField {
      return masker.maskField('service.name', name);
    },
  };
}

function newestFirst(a: RequestHistoryRow, b: RequestHistoryRow): number {
  const at = BigInt(a.startTimeUnixNano ?? '0');
  const bt = BigInt(b.startTimeUnixNano ?? '0');
  if (at !== bt) return at > bt ? -1 : 1;
  return a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0;
}

/**
 * Merge answers from several sources. Rows win; otherwise any failure makes the
 * whole answer "can't tell", and `not_found` needs a source that answered.
 */
export function combineHistory(
  results: readonly RequestHistoryResult[],
): RequestHistoryResult {
  const rows = new Map<string, RequestHistoryRow>();
  for (const result of results) {
    for (const row of result.rows) {
      if (!rows.has(row.traceId)) rows.set(row.traceId, row);
    }
  }
  const has = (status: string) => results.some((r) => r.status === status);
  return {
    // A failed source could have held what a whole one is said to have.
    complete: results.some((r) => r.complete === true) && !has('error'),
    status:
      rows.size > 0 ? 'found' : has('error') ? 'error' : has('not_found') ? 'not_found' : 'unsupported',
    rows: [...rows.values()].sort(newestFirst),
    warnings: [...new Set(results.flatMap((r) => r.warnings))],
  };
}

/** Options for history read from live telemetry backends. */
export interface ApmHistoryOptions {
  readonly backends: readonly ApmSearch[];
  readonly knownEntryNames: KnownEntryNames;
  /** Last gate before a value is put into a backend URL. */
  readonly mayPutInUrl: (value: string) => boolean;
  readonly lookbackMs?: number;
  readonly limit?: number;
  readonly now?: () => number;
  readonly sensitivePatterns?: readonly string[];
}

/** The default history adapter, built on the backends' trace search. */
export function createApmHistoryAdapter(options: ApmHistoryOptions): RequestHistoryAdapter {
  const lookbackMs = options.lookbackMs ?? DEFAULT_LOOKBACK_MS;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const now = options.now ?? Date.now;
  const mask = createRowMasker(options.knownEntryNames, options.sensitivePatterns);

  function toRow(t: ApmTraceSummary): RequestHistoryRow {
    return {
      traceId: t.traceId,
      source: 'backend',
      entry: mask.entry(t.entryName),
      service: mask.service(t.serviceName),
      ...(t.startTimeUnixNano !== undefined ? { startTimeUnixNano: t.startTimeUnixNano } : {}),
      ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
      // A summary does not show what the request did.
      replay: 'cant_tell',
    };
  }

  return {
    async listRequests(query) {
      const unsupported = (reason: string): RequestHistoryResult => ({
        status: 'unsupported',
        rows: [],
        warnings: [reason],
      });
      if (options.backends.length === 0) {
        return unsupported('No telemetry backend that can search is configured.');
      }
      if (!options.mayPutInUrl(query.value)) {
        return unsupported('This subject id may not be put into a backend URL, so no backend was asked.');
      }
      const endEpochMs = now();
      const results = await Promise.all(
        options.backends.map(async (backend): Promise<RequestHistoryResult> => {
          try {
            const answer = await backend.search({
              ...query,
              startEpochMs: endEpochMs - lookbackMs,
              endEpochMs,
              limit,
            });
            if (answer.status === 'unsupported') return unsupported(answer.reason);
            const hours = Math.round(lookbackMs / 3_600_000);
            const warnings = [`Backends were searched over the last ${String(hours)} hours only.`];
            if (answer.traces.length >= limit) {
              warnings.push(`The limit of ${String(limit)} was reached; more requests may exist.`);
            }
            return {
              // Only requests carrying the attribute, in one service: never whole.
              complete: false,
              status: answer.traces.length > 0 ? 'found' : 'not_found',
              rows: answer.traces.map(toRow),
              warnings,
            };
          } catch {
            // Errors may quote the searched value, so the message is dropped.
            return {
              status: 'error',
              rows: [],
              warnings: ['A telemetry backend did not answer; requests may be missing.'],
            };
          }
        }),
      );
      return combineHistory(results);
    },
  };
}

/** Options for history read from captures imported from disk. */
export interface ImportedHistoryOptions {
  readonly traces: readonly NormalizedTrace[];
  /** The masker that masked `traces`: matching compares its fingerprints. */
  readonly masker: SessionMasker;
  readonly knownEntryNames: KnownEntryNames;
  readonly sensitivePatterns?: readonly string[];
}

/** History from imported captures. The raw id never leaves this process. */
export function createImportedHistoryAdapter(
  options: ImportedHistoryOptions,
): RequestHistoryAdapter {
  const mask = createRowMasker(options.knownEntryNames, options.sensitivePatterns);

  function toRow(trace: NormalizedTrace): RequestHistoryRow {
    const spans = [...trace.spans].sort((a, b) =>
      BigInt(a.startTimeUnixNano) < BigInt(b.startTimeUnixNano) ? -1 : 1,
    );
    const root: TelemetrySpan | undefined =
      spans.find((s) => s.parentSpanId === undefined) ?? spans[0];
    const service = root?.attributes.find((a) => a.key === 'service.name');
    const start = BigInt(spans[0]?.startTimeUnixNano ?? '0');
    const end = spans.reduce((max, s) => {
      const value = BigInt(s.endTimeUnixNano);
      return value > max ? value : max;
    }, start);
    return {
      traceId: trace.traceId,
      source: 'imported',
      entry: mask.entry(root?.name),
      service: mask.service(service?.state === 'allowed' ? service.display : undefined),
      startTimeUnixNano: start.toString(),
      durationMs: Number((end - start) / 10_000n) / 100,
      replay: classifyReplayability(trace),
    };
  }

  return {
    async listRequests(query) {
      const none = (warning: string): RequestHistoryResult => ({
        status: 'unsupported',
        rows: [],
        warnings: [warning],
      });
      if (options.traces.length === 0) return none('No capture file was imported.');
      const wanted = options.masker.fingerprintValue(query.attribute, query.value);
      let unchecked = 0;
      const matches: NormalizedTrace[] = [];
      for (const trace of options.traces) {
        const fields = trace.spans.flatMap((s) =>
          s.attributes.filter((a) => a.key === query.attribute && a.fingerprint !== undefined),
        );
        if (fields.length === 0) unchecked += 1;
        else if (fields.some((a) => a.fingerprint === wanted)) matches.push(trace);
      }
      if (wanted === undefined || unchecked === options.traces.length) {
        return none(`The imported capture does not record "${query.attribute}".`);
      }
      const warnings = ['The imported capture covers only what was exported into it.'];
      if (unchecked > 0) {
        warnings.push(
          `${String(unchecked)} imported trace(s) do not record "${query.attribute}" and could not be checked.`,
        );
      }
      return {
        // A capture holds what someone exported.
        complete: false,
        status: matches.length > 0 ? 'found' : 'not_found',
        rows: matches.map(toRow).sort(newestFirst),
        warnings,
      };
    },
  };
}
