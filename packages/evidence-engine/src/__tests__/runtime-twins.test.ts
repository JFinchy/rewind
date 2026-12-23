import { describe, expect, it } from 'vitest';
import {
  evaluateBreakpointPause,
  evaluateExactRun,
  type BreakpointPauseInput,
  type ExactRunInput,
  type ExecutedFunction,
} from '../index.js';

/** A function ending at 100 whose arm at 40 ran. */
const ran: ExecutedFunction = {
  blockCounts: true,
  ranges: [
    { start: 0, end: 100, count: 2 },
    { start: 38, end: 60, count: 1 },
  ],
};
const arm: ExactRunInput = {
  sourceIdentical: true,
  site: { kind: 'arm', functionEnd: 100, functionsAtEnd: 1, position: 40 },
  reported: [ran],
};
const entered: ExactRunInput = { ...arm, site: { ...arm.site!, kind: 'function', position: 0 } };
const counts = (fn: number, block: number): ExecutedFunction => ({
  blockCounts: true,
  ranges: [
    { start: 0, end: 100, count: fn },
    { start: 38, end: 60, count: block },
  ],
});

describe('R9_EXACT_RUN', () => {
  it('evidences an entered function and an entered arm', () => {
    expect(evaluateExactRun(arm)).toBe('Evidenced');
    expect(evaluateExactRun(entered)).toBe('Evidenced');
    // No block range of its own: as often as the function.
    expect(evaluateExactRun({ ...arm, reported: [{ ...ran, ranges: [ran.ranges[0]!] }] })).toBe('Evidenced');
  });

  it('still says a function ran when its blocks were not counted', () => {
    expect(evaluateExactRun({ ...entered, reported: [{ ...ran, blockCounts: false }] })).toBe('Evidenced');
  });

  it.each([
    ['removal: no function reported', { ...arm, reported: [] }],
    ['removal: no site', { ...arm, site: undefined }],
    ['removal: no ranges', { ...arm, reported: [{ ...ran, ranges: [] }] }],
    ['removal: no block counters', { ...arm, reported: [{ ...ran, blockCounts: false }] }],
    ['corruption: other source', { ...arm, sourceIdentical: false }],
    ['corruption: function count 0', { ...arm, reported: [counts(0, 1)] }],
    ['corruption: block count 0', { ...arm, reported: [counts(2, 0)] }],
    ['corruption: another function', { ...arm, site: { ...arm.site!, functionEnd: 99 } }],
    ['one of two functions ending there unreported', { ...arm, site: { ...arm.site!, functionsAtEnd: 2 } }],
    ['two reported where one exists', { ...arm, reported: [ran, ran] }],
  ])("is can't tell: %s", (_name, input) => {
    expect(evaluateExactRun(input)).toBe("Can't tell");
  });
});

const pause: BreakpointPauseInput = {
  sourceIdentical: true,
  breakpoint: { id: 'b1', line: 4 },
  requestedLine: 4,
  pause: { hitIds: ['b1'], line: 4 },
};

describe('R10_BREAKPOINT_PAUSE', () => {
  it('evidences a pause at its own breakpoint', () => {
    expect(evaluateBreakpointPause(pause)).toBe('Evidenced');
  });

  it.each([
    ['removal: no breakpoint', { ...pause, breakpoint: undefined }],
    ['removal: no pause', { ...pause, pause: undefined }],
    ['removal: no hit id', { ...pause, pause: { hitIds: [], line: 4 } }],
    ['corruption: other source', { ...pause, sourceIdentical: false }],
    ['corruption: other hit id', { ...pause, pause: { hitIds: ['b2'], line: 4 } }],
    ['corruption: other line', { ...pause, pause: { hitIds: ['b1'], line: 5 } }],
    ['corruption: breakpoint moved', { ...pause, breakpoint: { id: 'b1', line: 6 } }],
  ])("is can't tell: %s", (_name, input) => {
    expect(evaluateBreakpointPause(input)).toBe("Can't tell");
  });
});
