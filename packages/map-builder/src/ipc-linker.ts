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

  const byLabel = new Map<string, EntryPoint>();
  const bySymbol = new Map<string, EntryPoint>();

  for (const cmd of ipcCommands) {
    if (!byLabel.has(cmd.label)) {
      byLabel.set(cmd.label, cmd);
    }
    if (!bySymbol.has(cmd.symbol)) {
      bySymbol.set(cmd.symbol, cmd);
    }
  }

  return boundaryEdges.map((edge) => {
    if (edge.kind !== 'ipc_invoke' || edge.staticKey === null) {
      return edge;
    }

    const target = byLabel.get(edge.staticKey) ?? bySymbol.get(edge.staticKey);
    if (target === undefined) {
      return edge;
    }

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
