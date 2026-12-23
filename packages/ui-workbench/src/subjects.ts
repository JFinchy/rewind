import {
  createPatternDetector,
  type DomainPack,
  type MaskedField,
  type NormalizedTrace,
  type SubjectCard,
  type SubjectRef,
} from '@rewind/core-model';
import { createSessionMasker } from '@rewind/masker';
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
  });
  const sensitive = (pack?.manifest.identifierKinds ?? [])
    .filter((k) => k.sensitive)
    .map(createPatternDetector);

  function guard(field: MaskedField): MaskedField {
    const looksSensitive =
      field.state === 'allowed' &&
      (field.display.includes('@') ||
        sensitive.some((d) => d.detect(field.display.trim()) !== null));
    return looksSensitive ? { key: field.key, state: 'masked', display: '[masked]' } : field;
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
      const facts = declared.map(({ key, label }) => ({
        label,
        field: guard(
          masker.maskField(key, Object.hasOwn(raw.facts, key) ? raw.facts[key] : undefined),
        ),
      }));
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

const EMAIL_LIKE_RE = /[^\s/]+(?:@|%40)[^\s/]+\.[^\s/]+/i;
const LONG_NUMBER_RE = /^\d{8,}$/;

/**
 * Build a scrubber for span names, which are free text and end up in hop titles
 * and evidence summaries. It replaces path or word tokens that look personal
 * (an email, a long number, a sensitive identifier) and keeps the rest, so
 * matching against code names still works. It cannot recognize a person's name.
 */
export function createSpanNameScrubber(
  pack: DomainPack | undefined,
): (trace: NormalizedTrace) => NormalizedTrace {
  const sensitive = (pack?.manifest.identifierKinds ?? [])
    .filter((k) => k.sensitive)
    .map(createPatternDetector);
  const looksPersonal = (token: string): boolean =>
    EMAIL_LIKE_RE.test(token) ||
    LONG_NUMBER_RE.test(token) ||
    sensitive.some((d) => d.detect(token) !== null);
  const scrub = (name: string): string =>
    name
      .split(/([\s/?&=:,;()"']+)/)
      .map((token) => (looksPersonal(token) ? '[masked]' : token))
      .join('');
  return (trace) => ({
    ...trace,
    spans: trace.spans.map((span) => ({ ...span, name: scrub(span.name) })),
  });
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
  if (left.commitSha !== right.commitSha) {
    return refuse('The two requests are mapped against different commits.');
  }
  if (left.stepModel.entryPointId !== right.stepModel.entryPointId) {
    return refuse('The two requests are mapped from different entry points.');
  }
  if (left.mapCommitVerified === false || right.mapCommitVerified === false) {
    return refuse('A trace does not record its commit, so the code map may not match it.');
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
