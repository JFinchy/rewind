/**
 * MCP tools over the Investigate lens. Arguments may hold identifiers, so no
 * error or response ever repeats one, and the audit record is built only from
 * what the tool answered.
 */
import type { Investigator } from '@rewind/ui-workbench';
import {
  assertNoRevealedOrUnmasked,
  INVESTIGATE_TOOL_DEFINITIONS,
  McpToolError,
} from './tools.js';

export const INVESTIGATE_TOOL_NAMES: ReadonlySet<string> = new Set(
  INVESTIGATE_TOOL_DEFINITIONS.map((tool) => tool.name),
);

const invalid = (message: string): McpToolError =>
  new McpToolError(-32602, 'INVALID_PARAMS', 'error', message);

/** String arguments by name. Names and values are never echoed. */
function stringArgs(rawArgs: unknown, allowed: readonly string[]): Record<string, string> {
  if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
    throw invalid('Arguments must be a JSON object');
  }
  assertNoRevealedOrUnmasked(rawArgs);
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (key === 'revealed' || key === 'unmasked') continue;
    if (!allowed.includes(key)) throw invalid(`Only these arguments are accepted: ${allowed.join(', ')}`);
    if (typeof value !== 'string' || value.trim() === '' || value.length > 512) {
      throw invalid('Arguments must be non-empty strings of at most 512 characters');
    }
    args[key] = value.trim();
  }
  return args;
}

export interface InvestigateOutcome {
  readonly output: unknown;
  /** Ids the tool itself produced; never an argument. */
  readonly auditTargets: Readonly<Record<string, string>>;
}

export async function executeInvestigateTool(
  investigator: Investigator | undefined,
  toolName: string,
  rawArgs: unknown,
): Promise<InvestigateOutcome> {
  const unsupported: InvestigateOutcome = {
    output: { status: 'unsupported', reason: 'This server was started without investigation sources.' },
    auditTargets: {},
  };

  if (toolName === 'lookup_subject') {
    const { identifier, kind } = stringArgs(rawArgs, ['identifier', 'kind']);
    if (identifier === undefined) throw invalid('lookup_subject.identifier is required');
    if (investigator === undefined) return unsupported;
    const result = await investigator.lookupSubject(identifier, kind);
    if (result === undefined) throw invalid('That kind is not a candidate for this identifier');
    return { output: result, auditTargets: {} };
  }

  if (toolName === 'incident_triage') {
    const { url } = stringArgs(rawArgs, ['url']);
    if (url === undefined) throw invalid('incident_triage.url is required');
    if (investigator === undefined) return unsupported;
    const output = await investigator.triageIncident(url);
    return {
      output,
      auditTargets: output.status === 'found' ? { incidentId: output.incidentId } : {},
    };
  }

  const { caseId, traceId } = stringArgs(rawArgs, ['caseId', 'traceId']);
  if ((caseId === undefined) === (traceId === undefined)) {
    throw invalid('Give exactly one of verdict.caseId or verdict.traceId');
  }
  if (traceId !== undefined && !/^[0-9a-f]{16,32}$/.test(traceId)) {
    throw invalid('verdict.traceId must be a lowercase hex trace id');
  }
  if (investigator === undefined) return unsupported;
  // A hex identifier must not reach a backend URL or the audit log.
  if (traceId !== undefined && investigator.isSensitive(traceId)) {
    throw invalid('verdict.traceId has the format of a sensitive identifier');
  }
  const output = await investigator.verdictFor(
    caseId !== undefined ? { caseId } : { traceId: traceId! },
  );
  return {
    output,
    auditTargets: output.status === 'ok' ? { traceId: output.export.traceId } : {},
  };
}
