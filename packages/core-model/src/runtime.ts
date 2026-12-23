/**
 * A recorded run of a local sandbox: which code was entered, and what was seen
 * at breakpoints. Values are masked before they reach this shape.
 */

import type { MaskedField } from './masking.js';

export const RUNTIME_RECORDING_FORMAT = 'rewind.runtime-recording' as const;

/** How one watched path was answered. Nothing is ever evaluated to answer it. */
export const WATCH_STATUSES = [
  'read',
  'unavailable',
  'refused_accessor',
  'refused_proxy',
] as const;
export type WatchStatus = (typeof WATCH_STATUSES)[number];

export const WATCH_VALUE_TYPES = [
  'string',
  'number',
  'boolean',
  'bigint',
  'symbol',
  'object',
  'function',
  'undefined',
  'null',
] as const;
export type WatchValueType = (typeof WATCH_VALUE_TYPES)[number];

export interface RecordedWatch {
  /** A dotted identifier path, such as `order.total`. */
  readonly path: string;
  readonly status: WatchStatus;
  readonly type?: WatchValueType;
  /** Always masked or absent. */
  readonly value?: Pick<MaskedField, 'key' | 'state' | 'display'>;
  /** Equal numbers within one recording mean equal values. */
  readonly sameValueGroup?: number;
}

/** One breakpoint pause, in the order it happened. */
export interface RecordedFrame {
  readonly seq: number;
  /** Repository-relative. */
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly functionName: string;
  readonly watches: readonly RecordedWatch[];
}

export interface RuntimeRecording {
  readonly format: typeof RUNTIME_RECORDING_FORMAT;
  readonly version: 1;
  /** The only source a recording can come from. */
  readonly source: 'sandbox_mock';
  readonly appId: string;
  readonly commitSha: string;
  readonly mapContentHash: string;
  /**
   * Functions and branch arms shown to have been entered during the capture
   * window, by any request. A node not listed is "Can't tell", not unused.
   */
  readonly enteredNodeIds: readonly string[];
  readonly frames: readonly RecordedFrame[];
  readonly warnings: readonly string[];
}
