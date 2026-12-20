import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMcpServer } from './server.js';

interface ParsedMcpCliArgs {
  readonly http: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly auditLogPath?: string;
  readonly help: boolean;
}

function parseCliArgs(argv: readonly string[]): ParsedMcpCliArgs {
  let http = false;
  let host: string | undefined;
  let port: number | undefined;
  let auditLogPath: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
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
      if (nextValue === undefined || nextValue.length === 0) {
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
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return {
    http,
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(auditLogPath !== undefined ? { auditLogPath } : {}),
    help,
  };
}

function printHelp(): void {
  console.log(
    [
      'Rewind MCP Server (Auth-Gated, Loopback-Only, Zero-PII)',
      '',
      'Environment:',
      '  REWIND_MCP_TOKEN    Required authentication token (>= 16 non-whitespace chars)',
      '',
      'Usage: rewind-mcp [options]',
      '',
      'Options:',
      '  --http              Run HTTP JSON-RPC transport (default: stdio)',
      '  --host <loopback>   Loopback host for HTTP mode (default: 127.0.0.1)',
      '  --port <number>     Port for HTTP mode (default: 0)',
      '  --audit-log <path>  Append sanitized AuditRecord JSONL lines to file',
      '  --help, -h          Show this help message',
    ].join('\n'),
  );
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

  const authToken = env['REWIND_MCP_TOKEN'] ?? '';
  const server = createMcpServer({
    authToken,
    ...(args.auditLogPath !== undefined
      ? { auditLogPath: args.auditLogPath }
      : {}),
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
