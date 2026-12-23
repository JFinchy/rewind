import { describe, expect, it } from 'vitest';
import { canonicalizeJson, type JourneyDefinition, type JourneyRequest } from '@rewind/core-model';
import { runJourney, suggestJourneys } from '../journey.js';

const journey: JourneyDefinition = {
  id: 'j',
  label: 'J',
  maxGapMs: 10,
  steps: [{ id: 'a', label: 'A', entryKind: 'http_route', entry: 'GET /a' }],
};

const requests: JourneyRequest[] = ['GET /a', 'GET /b', 'GET /a', 'GET /b', 'GET /a'].map(
  (label, i) => ({
    traceId: String(i),
    // Two share a start time, so the trace id has to break the tie.
    startTimeUnixNano: String(Math.floor((i + 1) / 2) * 50_000_000),
    entry: { kind: 'http_route', label, symbol: label },
    outcome: 'unrecorded',
    replay: 'cant_tell',
  }),
);

describe('journeys are deterministic', () => {
  it('gives identical JSON whatever order the requests arrive in', () => {
    const build = (input: JourneyRequest[]) =>
      canonicalizeJson({
        runs: runJourney(journey, { requests: input, historyComplete: true, staleness: [] }),
        suggestions: suggestJourneys(input, [journey], 100),
      });
    expect(build([...requests].reverse())).toBe(build(requests));
  });
});
