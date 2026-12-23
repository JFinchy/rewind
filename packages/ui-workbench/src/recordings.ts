/**
 * Runtime recordings the workbench was started with. A recording is a local
 * file and is trusted as much as an imported capture, so its shape is checked,
 * it is shown only against the code map it names, and its text is scrubbed
 * again.
 */

import fs from 'node:fs';
import {
  validateRuntimeRecording,
  type Certainty,
  type CodeMap,
  type RecordedWatch,
  type RuntimeRecording,
} from '@rewind/core-model';
import { createTextScrubber } from '@rewind/masker';

const MAX_RECORDING_BYTES = 8 * 1024 * 1024;

const scrubName = createTextScrubber();
const scrubSentence = createTextScrubber([], 'patterns');

export function loadRecording(file: string): RuntimeRecording {
  if (fs.statSync(file).size > MAX_RECORDING_BYTES) {
    throw new Error('Refused recording: the file is too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // The parser's message quotes the file.
    throw new Error('Refused recording: the file is not JSON');
  }
  const result = validateRuntimeRecording(parsed);
  if (!result.ok) throw new Error('Refused recording: it is not a masked runtime recording');
  return result.value;
}

export interface RecordingView {
  readonly appId: string;
  readonly commitSha: string;
  /** Why nothing is shown, when the recording cannot be tied to loaded code. */
  readonly cantTell?: string;
  readonly entered: readonly {
    readonly nodeId: string;
    readonly kind: string;
    readonly symbol: string;
    readonly file: string;
    readonly line: number;
    readonly certainty: Certainty;
  }[];
  readonly frames: readonly {
    readonly seq: number;
    readonly file: string;
    readonly line: number;
    readonly functionName: string;
    readonly watches: readonly Omit<RecordedWatch, 'value'>[];
  }[];
  readonly warnings: readonly string[];
}

export function viewRecording(recording: RuntimeRecording, maps: readonly CodeMap[]): RecordingView {
  const { appId, commitSha } = recording;
  const map = maps.find(
    (m) =>
      m.manifest.contentHash === recording.mapContentHash &&
      m.manifest.commitSha === commitSha &&
      m.manifest.appId === appId,
  );
  if (map === undefined) {
    return {
      appId: scrubName(appId),
      commitSha,
      cantTell: "Can't tell: no loaded code map is the one this recording was made against",
      entered: [],
      frames: [],
      warnings: [],
    };
  }
  const nodes = new Map(map.nodes.map((n) => [n.id, n]));
  const files = new Set(map.nodes.map((n) => n.location.file));
  return {
    appId,
    commitSha,
    entered: recording.enteredNodeIds.flatMap((id) => {
      const node = nodes.get(id);
      return node === undefined
        ? []
        : [{
            nodeId: id,
            kind: node.kind,
            symbol: node.symbol,
            file: node.location.file,
            line: node.location.line,
            certainty: 'Evidenced' as const,
          }];
    }),
    frames: recording.frames
      .filter((f) => files.has(f.file))
      .map(({ seq, file, line, functionName, watches }) => ({
        seq,
        file,
        line,
        functionName: scrubName(functionName),
        watches: watches.map(({ path, status, type, sameValueGroup }) => ({
          path: scrubName(path),
          status,
          ...(type !== undefined ? { type } : {}),
          ...(sameValueGroup !== undefined ? { sameValueGroup } : {}),
        })),
      })),
    warnings: recording.warnings.map(scrubSentence),
  };
}
