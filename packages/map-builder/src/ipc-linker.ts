import type { BoundaryEdge, EntryPoint } from '@rewind/core-model';
import { compareUtf16 } from './git-archive.js';

/** Build a new record whose keys are ordered deterministically by UTF-16 code units. */
function sortStringRecord(
  record: Readonly<Record<string, string>>,
): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(record).sort(compareUtf16)) {
    const value = record[key];
    if (value !== undefined) {
      sorted[key] = value;
    }
  }
  return sorted;
}

function appendEntryPoint(
  index: Map<string, EntryPoint[]>,
  key: string,
  ep: EntryPoint,
): void {
  const existing = index.get(key);
  if (existing !== undefined) {
    existing.push(ep);
  } else {
    index.set(key, [ep]);
  }
}

/**
 * Resolve cross-language `ipc_invoke` boundary edges against discovered
 * `ipc_command` entry points by deterministic `label` or `symbol` matching.
 */
export function linkCrossLanguageIpc(
  entryPoints: readonly EntryPoint[],
  boundaryEdges: readonly BoundaryEdge[],
): BoundaryEdge[] {
  const ipcCommands = entryPoints
    .filter((ep) => ep.kind === 'ipc_command')
    .sort((a, b) => compareUtf16(a.id, b.id));

  const byLabel = new Map<string, EntryPoint[]>();
  const bySymbol = new Map<string, EntryPoint[]>();

  for (const cmd of ipcCommands) {
    appendEntryPoint(byLabel, cmd.label, cmd);
    appendEntryPoint(bySymbol, cmd.symbol, cmd);
  }

  return boundaryEdges.map((edge) => {
    if (edge.kind !== 'ipc_invoke' || edge.staticKey === null) {
      return edge;
    }

    const matchedById = new Map<string, EntryPoint>();
    for (const cmd of byLabel.get(edge.staticKey) ?? []) {
      matchedById.set(cmd.id, cmd);
    }
    for (const cmd of bySymbol.get(edge.staticKey) ?? []) {
      matchedById.set(cmd.id, cmd);
    }
    const matches = [...matchedById.values()].sort((a, b) =>
      compareUtf16(a.id, b.id),
    );

    if (matches.length > 1) {
      return {
        ...edge,
        resolved: false,
        unresolvedReason: `Ambiguous ipc_command target (${String(matches.length)} matches)`,
      };
    }

    if (matches.length === 0) {
      if (ipcCommands.length > 0) {
        return {
          ...edge,
          resolved: false,
          unresolvedReason: 'Unlinked ipc_command target',
        };
      }
      return edge;
    }

    const target = matches[0]!;
    const metadata = sortStringRecord({
      ...(edge.metadata ?? {}),
      linkedEntryPointId: target.id,
      linkedFile: target.file,
    });

    return {
      id: edge.id,
      kind: edge.kind,
      sourceNodeId: edge.sourceNodeId,
      target: edge.target,
      staticKey: edge.staticKey,
      resolved: true,
      location: edge.location,
      metadata,
    };
  });
}
