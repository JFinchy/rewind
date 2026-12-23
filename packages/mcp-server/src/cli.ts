import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createWorkbenchServer,
  loadInvestigateOptions,
  type InvestigateFlags,
} from '@rewind/ui-workbench';
import { createMcpServer } from './server.js';

/** Parsed CLI options for the Rewind MCP server entrypoint. */
export interface ParsedMcpCliArgs {
  readonly http: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly auditLogPath?: string;
  readonly allowedRepoRoots?: readonly string[];
  readonly unrestrictedRepoPaths?: boolean;
  /** Sources for the investigation tools; absent when no such flag was given. */
  readonly investigate?: InvestigateFlags;
  readonly help: boolean;
}

/** Parse Rewind MCP CLI arguments into validated options. */
export function parseCliArgs(argv: readonly string[]): ParsedMcpCliArgs {
  let http = false;
  let host: string | undefined;
  let port: number | undefined;
  let auditLogPath: string | undefined;
  const allowedRepoRoots: string[] = [];
  let help = false;
  let unrestrictedRepoPaths = false;
  const sources: Record<string, string> = {};
  const otlp: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--unrestricted-repo-paths') {
      unrestrictedRepoPaths = true;
      continue;
    }
    if (arg === '--http') {
      http = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const nextValue = eqIdx >= 0 ? arg.slice(eqIdx + 1) : argv[i + 1];

    const consumeNext = (): string => {
      if (eqIdx < 0) {
        i += 1;
      }
      if (
        nextValue === undefined ||
        nextValue.length === 0 ||
        (eqIdx < 0 && nextValue.startsWith('-'))
      ) {
        throw new Error(`Missing value for CLI flag ${flag}`);
      }
      return nextValue;
    };

    switch (flag) {
      case '--host':
        host = consumeNext();
        break;
      case '--port': {
        const rawPort = consumeNext();
        if (!/^\d+$/.test(rawPort)) {
          throw new Error(`Invalid --port value: "${rawPort}"`);
        }
        const parsed = Number(rawPort);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`Invalid --port value: "${rawPort}"`);
        }
        port = parsed;
        break;
      }
      case '--audit-log':
        auditLogPath = consumeNext();
        break;
      case '--allowed-repo-root': {
        const rawRoot = consumeNext().trim();
        if (rawRoot.length === 0) {
          throw new Error(`Missing value for CLI flag ${flag}`);
        }
        allowedRepoRoots.push(rawRoot);
        break;
      }
      case '--otlp':
        otlp.push(consumeNext());
        break;
      case '--repo':
      case '--ref':
      case '--app':
      case '--entry':
      case '--pack':
      case '--tempo':
      case '--loki':
      case '--jaeger':
      case '--incident-host':
      case '--incident-api':
      case '--deploys-api':
        sources[flag.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] =
          consumeNext();
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (sources['repo'] === undefined && ['ref', 'app', 'entry'].some((key) => key in sources)) {
    throw new Error('--ref, --app and --entry need --repo');
  }

  if (unrestrictedRepoPaths && allowedRepoRoots.length > 0) {
    throw new Error('--unrestricted-repo-paths and --allowed-repo-root contradict each other');
  }

  return {
    http,
    ...(unrestrictedRepoPaths ? { unrestrictedRepoPaths } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(auditLogPath !== undefined ? { auditLogPath } : {}),
    ...(allowedRepoRoots.length > 0 ? { allowedRepoRoots } : {}),
    ...(otlp.length > 0 || Object.keys(sources).length > 0
      ? { investigate: { ...sources, otlp } }
      : {}),
    help,
  };
}

function printHelp(): void {
  console.log(
    [
      'Rewind MCP Server (Auth-Gated, Loopback-Only, Zero-PII)',
      '',
      'Environment:',
      '  REWIND_MCP_TOKEN               Required authentication token (>= 16 non-whitespace chars)',
      '  REWIND_MCP_ALLOWED_REPO_ROOTS  Optional allowed repo root dirs (delimited by path.delimiter)',
      '',
      'Usage: rewind-mcp [options]',
      '',
      'Options:',
      '  --http                         Run HTTP JSON-RPC transport (default: stdio)',
      '  --host <loopback>              Loopback host for HTTP mode (default: 127.0.0.1)',
      '  --port <number>                Port for HTTP mode (default: 0)',
      '  --audit-log <path>             Append sanitized AuditRecord JSONL lines to file',
      '  --allowed-repo-root <dir>      Let repoPath read dir (repeatable); --repo is included',
      '  --unrestricted-repo-paths      Let repoPath read any directory (off by default)',
      '  --repo <path>                  Git repository whose code explains traces (read-only)',
      '  --ref, --app, --entry <value>  Commit, application id and entry point for --repo',
      '  --pack <module>                Domain pack for lookup_subject (runs its code; trust it first)',
      '  --otlp <file>                  Import an OTLP capture (repeatable)',
      '  --tempo, --loki, --jaeger <url>  Local telemetry backends',
      '  --incident-host <host>         Incident URL host; needs REWIND_INCIDENT_TOKEN',
      '  --incident-api, --deploys-api <url>  Vendor API bases, as for the workbench',
      '  --help, -h                     Show this help message',
    ].join('\n'),
  );
}

/**
 * The directories `history_digest.repoPath` may read: the configured roots and
 * the `--repo` repository. None at all refuses every path.
 */
export function repoRootsFor(args: ParsedMcpCliArgs, env: NodeJS.ProcessEnv): readonly string[] {
  const fromEnv = (env['REWIND_MCP_ALLOWED_REPO_ROOTS'] ?? '')
    .split(path.delimiter)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const repo = args.investigate?.repo;
  return [...(args.allowedRepoRoots ?? fromEnv), ...(repo !== undefined ? [repo] : [])];
}

/** CLI entrypoint launching either stdio or loopback HTTP MCP transport. */
export async function runMcpCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const args = parseCliArgs(argv);
  if (args.help) {
    printHelp();
    return;
  }

  const allowedRepoRoots = repoRootsFor(args, env);

  const authToken = env['REWIND_MCP_TOKEN'] ?? '';
  // Dropped before a pack module is loaded, so its code cannot read it from there.
  delete env['REWIND_MCP_TOKEN'];
  // The workbench is never started: only its investigation answers are used.
  const workbench = createWorkbenchServer(
    await loadInvestigateOptions(args.investigate ?? { otlp: [] }),
  );
  await workbench.investigator.load();
  const server = createMcpServer({
    authToken,
    investigator: workbench.investigator,
    ...(args.auditLogPath !== undefined
      ? { auditLogPath: args.auditLogPath }
      : {}),
    allowedRepoRoots,
    ...(args.unrestrictedRepoPaths === true ? { unrestrictedRepoPaths: true } : {}),
  });

  const shutdown = (): void => {
    void server
      .stop()
      .then(() => {
        process.exit(0);
      })
      .catch((err: unknown) => {
        console.error('Error stopping Rewind MCP server:', err);
        process.exit(1);
      });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  if (args.http) {
    const info = await server.startHttpServer({
      ...(args.host !== undefined ? { host: args.host } : {}),
      ...(args.port !== undefined ? { port: args.port } : {}),
    });
    console.error(`Rewind MCP HTTP server listening at ${info.url}/mcp`);
    return;
  }

  server.startStdio(process.stdin, process.stdout, { token: authToken });
}

const entryArg = process.argv[1];
if (
  entryArg !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(entryArg)).href
) {
  void runMcpCli(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
