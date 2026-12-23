import {
  type DomainPack,
  type MaskedField,
  type NormalizedTrace,
  type SubjectCard,
  type SubjectRef,
  mayShowFactValue,
} from '@rewind/core-model';
import { createSessionMasker, createTextScrubber } from '@rewind/masker';
import type { TraceComparison, TraceComparisonSide, WorkbenchCase } from './types.js';

const MAX_REMEMBERED_SUBJECTS = 200;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?$/;

/** A subject this session has handed out a ref for. */
export interface RememberedSubject {
  readonly subject: SubjectRef;
  /** Raw id. Held in memory only and never sent to the client. */
  readonly nativeId: string;
}

/** Bounded, memory-only map from the hex part of a ref back to the subject. */
export function createSubjectDirectory() {
  const known = new Map<string, RememberedSubject>();
  return {
    remember(subject: SubjectRef, nativeId: string): void {
      const hex = subject.ref.slice(subject.ref.indexOf(':') + 1);
      known.delete(hex);
      known.set(hex, { subject, nativeId });
      for (const key of known.keys()) {
        if (known.size <= MAX_REMEMBERED_SUBJECTS) break;
        known.delete(key);
      }
    },
    find(hex: string): RememberedSubject | undefined {
      return known.get(hex);
    },
  };
}

/** Pattern sources of the pack's sensitive kinds, for every masker. */
export function sensitivePatternsOf(pack: DomainPack | undefined): string[] {
  return (pack?.manifest.identifierKinds ?? [])
    .filter((k) => k.sensitive)
    .flatMap((k) => [k.exactPattern, k.likelyPattern])
    .filter((source) => source !== undefined);
}

/**
 * Build the card builder for one session. Only declared facts are shown; a fact
 * the source did not return is `absent`; an allowed value that looks like a
 * sensitive identifier is masked anyway.
 */
export function createCardBuilder(
  pack: DomainPack | undefined,
  now: () => Date = () => new Date(),
): (remembered: RememberedSubject) => Promise<SubjectCard> {
  const declared = pack?.manifest.cardFacts ?? [];
  const masker = createSessionMasker({
    policy: {
      allowlist: declared.filter((f) => f.disclosure === 'allowed').map((f) => f.key),
      denyByDefault: true,
    },
    // Allowed card values are declared by the pack and include dates.
    textScrub: 'patterns',
    sensitivePatterns: sensitivePatternsOf(pack),
  });
  const structural = createTextScrubber(sensitivePatternsOf(pack));
  /**
   * Cleartext is denied by default. A value the scrubber had to touch, with an
   * `@`, or not of a showable shape for its key is not shown at all.
   */
  function guard(
    field: MaskedField,
    value: unknown,
    values: readonly string[] | undefined,
  ): MaskedField {
    if (field.state !== 'allowed') return field;
    const shown =
      !field.display.includes('@') &&
      !field.display.includes('[masked]') &&
      mayShowFactValue(field.key, value, structural(String(value)) === String(value), values);
    return shown ? field : { key: field.key, state: 'masked', display: '[masked]' };
  }

  return async ({ subject, nativeId }) => {
    const fetchedAt = now().toISOString();
    const empty = (status: SubjectCard['status']): SubjectCard => ({
      subject,
      status,
      facts: [],
      fetchedAt,
    });
    const adapter = pack?.subjectAdapter;
    if (adapter?.fetchCard === undefined || declared.length === 0) {
      return empty('unsupported');
    }
    try {
      const raw = await adapter.fetchCard(nativeId);
      if (raw.status !== 'found') return empty(raw.status);
      const facts = declared.map(({ key, label, values }) => {
        const value = Object.hasOwn(raw.facts, key) ? raw.facts[key] : undefined;
        return { label, field: guard(masker.maskField(key, value), value, values) };
      });
      const asOf =
        raw.asOf !== undefined && ISO_TIME_RE.test(raw.asOf) && !Number.isNaN(Date.parse(raw.asOf))
          ? raw.asOf
          : undefined;
      return {
        subject,
        status: 'found',
        facts,
        fetchedAt,
        ...(asOf !== undefined ? { sourceAsOf: asOf } : {}),
      };
    } catch {
      // Adapter errors may quote an id, so the message is dropped.
      return empty('error');
    }
  };
}

/** The method of the trace's single root request, when it is readable. */
export function rootRequestMethod(trace: NormalizedTrace): string | undefined {
  const ids = new Set(trace.spans.map((s) => s.spanId));
  const roots = trace.spans.filter(
    (s) => s.parentSpanId === undefined || !ids.has(s.parentSpanId),
  );
  if (roots.length !== 1) return undefined;
  const field = roots[0]!.attributes.find(
    (a) => a.key === 'http.request.method' || a.key === 'http.method',
  );
  return field?.state === 'allowed' ? field.display : undefined;
}

function certaintiesByNode(found: WorkbenchCase) {
  const nodes = new Map<string, { symbol: string; certainties: string[] }>();
  for (const step of found.stepModel.steps) {
    const entry = nodes.get(step.nodeId) ?? { symbol: step.symbol, certainties: [] };
    entry.certainties.push(step.certainty);
    nodes.set(step.nodeId, entry);
  }
  return nodes;
}

function side(found: WorkbenchCase): TraceComparisonSide {
  return { caseId: found.id, traceId: found.traceId };
}

/**
 * Compare two step models node by node. A difference in what was recorded is
 * not a difference in what ran, so anything uncertain stays "can't tell".
 */
export function compareCases(left: WorkbenchCase, right: WorkbenchCase): TraceComparison {
  const sides = { left: side(left), right: side(right) };
  const refuse = (reason: string): TraceComparison => ({
    ...sides,
    status: 'cant_tell',
    reason,
    rows: [],
  });
  if (left.unmapped === true || right.unmapped === true) {
    return refuse("Can't tell which code produced one of these traces.");
  }
  if (left.entryUnproven === true || right.entryUnproven === true) {
    return refuse("Can't tell which entry point one of these requests ran.");
  }
  if (left.commitSha !== right.commitSha) {
    return refuse('The two requests are mapped against different commits.');
  }
  if (left.stepModel.entryPointId !== right.stepModel.entryPointId) {
    return refuse('The two requests are mapped from different entry points.');
  }
  const a = certaintiesByNode(left);
  const b = certaintiesByNode(right);
  const rows = [...new Set([...a.keys(), ...b.keys()])].map((nodeId) => {
    const l = a.get(nodeId);
    const r = b.get(nodeId);
    const leftText = l?.certainties.join(', ') ?? 'not in model';
    const rightText = r?.certainties.join(', ') ?? 'not in model';
    const solid = [l, r].every((n) => n?.certainties.every((c) => c === 'Evidenced') === true);
    return {
      nodeId,
      symbol: (l ?? r)!.symbol,
      left: leftText,
      right: rightText,
      result: solid ? ('both_evidenced' as const) : leftText === rightText ? ('cant_tell' as const) : ('differs' as const),
    };
  });
  return { ...sides, status: 'compared', rows };
}
