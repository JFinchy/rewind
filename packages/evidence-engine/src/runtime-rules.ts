/**
 * What a local sandbox run shows. `R9_EXACT_RUN` reads execution counts, and
 * `R10_BREAKPOINT_PAUSE` a debugger pause. Both need the running source to be
 * the commit's own, and neither ever says that code did not run.
 */

import type { Certainty } from '@rewind/core-model';

export const EXACT_RUN_RULE_ID = 'R9_EXACT_RUN';
export const BREAKPOINT_PAUSE_RULE_ID = 'R10_BREAKPOINT_PAUSE';

/** A block and how often it was entered. Offsets are into the running source. */
export interface ExecutedRange {
  readonly start: number;
  readonly end: number;
  readonly count: number;
}

/** A function the runtime reported: its own range first, then its blocks. */
export interface ExecutedFunction {
  /**
   * The runtime counted this function's blocks. It does not for code that had
   * already run when counting began, and then only says the function ran.
   */
  readonly blockCounts: boolean;
  readonly ranges: readonly ExecutedRange[];
}

/** Where a function or branch arm sits in the source. */
export interface ExecutionSite {
  /** `function`: was it entered. `arm`: was this branch of it entered. */
  readonly kind: 'function' | 'arm';
  /** End of the innermost function holding the site, or of the module. */
  readonly functionEnd: number;
  /** How many functions of the source end there. */
  readonly functionsAtEnd: number;
  /** First character of the arm, or of the function. */
  readonly position: number;
}

export interface ExactRunInput {
  /** The running source is byte for byte what the commit holds. */
  readonly sourceIdentical: boolean;
  readonly site: ExecutionSite | undefined;
  readonly reported: readonly ExecutedFunction[];
}

export function evaluateExactRun(input: ExactRunInput): Certainty {
  const { site } = input;
  if (!input.sourceIdentical || site === undefined) return "Can't tell";
  // The function is known by where it ends. If several end there, all of them
  // must have run, since they cannot be told apart.
  const functions = input.reported.filter((f) => f.ranges[0]?.end === site.functionEnd);
  if (functions.length !== site.functionsAtEnd) return "Can't tell";
  if (!functions.every((f) => f.ranges[0]!.count > 0)) return "Can't tell";
  if (site.kind === 'function') return 'Evidenced';
  // Without block counters an arm that did not run looks like its function.
  if (!functions.every((f) => f.blockCounts)) return "Can't tell";
  // The innermost block holding the arm decides: a block with no range of its
  // own was entered as often as the one around it.
  const holds = functions.every((f) => {
    const around = f.ranges.filter((r) => r.start <= site.position && site.position < r.end);
    const [innermost] = [...around].sort((a, b) => a.end - a.start - (b.end - b.start));
    return innermost !== undefined && innermost.count > 0;
  });
  return holds ? 'Evidenced' : "Can't tell";
}

export interface BreakpointPauseInput {
  readonly sourceIdentical: boolean;
  /** The id of the breakpoint that was set, and where the runtime put it. */
  readonly breakpoint: { readonly id: string; readonly line: number } | undefined;
  readonly requestedLine: number;
  /** The breakpoint ids this pause reports, and the line it stopped on. */
  readonly pause: { readonly hitIds: readonly string[]; readonly line: number } | undefined;
}

export function evaluateBreakpointPause(input: BreakpointPauseInput): Certainty {
  const { breakpoint, pause } = input;
  if (!input.sourceIdentical || breakpoint === undefined || pause === undefined) return "Can't tell";
  // A runtime may move a breakpoint to a later line: that is not the line asked for.
  if (breakpoint.line !== input.requestedLine || pause.line !== input.requestedLine) {
    return "Can't tell";
  }
  return pause.hitIds.includes(breakpoint.id) ? 'Evidenced' : "Can't tell";
}
