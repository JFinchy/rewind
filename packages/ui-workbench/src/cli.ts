import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGitHubDeploysAdapter } from '@rewind/adapter-github-deployments';
import { createPagerDutyIncidentAdapter } from '@rewind/adapter-pagerduty';
import type { DomainPack } from '@rewind/core-model';
import { createWorkbenchServer, validateTelemetryBaseUrl } from './server.js';
import type { BuildRepoCaseOptions, WorkbenchServerOptions } from './types.js';

interface ParsedCliArgs {
  readonly port?: number;
  readonly repo?: string;
  readonly ref?: string;
  readonly app?: string;
  readonly entry?: string;
  readonly tempo?: string;
  readonly loki?: string;
  readonly jaeger?: string;
  readonly pack?: string;
  readonly incidentHost?: string;
  readonly incidentApi?: string;
  readonly deploysApi?: string;
  readonly otlp: readonly string[];
  readonly recording: readonly string[];
  readonly help: boolean;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let port: number | undefined;
  let repo: string | undefined;
  let ref: string | undefined;
  let app: string | undefined;
  let entry: string | undefined;
  let tempo: string | undefined;
  let loki: string | undefined;
  let jaeger: string | undefined;
  let pack: string | undefined;
  let incidentHost: string | undefined;
  let incidentApi: string | undefined;
  let deploysApi: string | undefined;
  let help = false;
  const otlp: string[] = [];
  const recording: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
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
      case '--repo':
        repo = consumeNext();
        break;
      case '--ref':
        ref = consumeNext();
        break;
      case '--app':
        app = consumeNext();
        break;
      case '--entry':
        entry = consumeNext();
        break;
      case '--tempo':
        tempo = validateTelemetryBaseUrl(consumeNext(), '--tempo');
        break;
      case '--loki':
        loki = validateTelemetryBaseUrl(consumeNext(), '--loki');
        break;
      case '--jaeger':
        jaeger = validateTelemetryBaseUrl(consumeNext(), '--jaeger');
        break;
      case '--otlp':
        otlp.push(path.resolve(consumeNext()));
        break;
      case '--recording':
        recording.push(path.resolve(consumeNext()));
        break;
      case '--incident-host':
        incidentHost = consumeNext();
        break;
      case '--incident-api':
        incidentApi = consumeNext();
        break;
      case '--deploys-api':
        deploysApi = consumeNext();
        break;
      case '--pack':
        pack = consumeNext();
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return {
    ...(port !== undefined ? { port } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(app !== undefined ? { app } : {}),
    ...(entry !== undefined ? { entry } : {}),
    ...(tempo !== undefined ? { tempo } : {}),
    ...(loki !== undefined ? { loki } : {}),
    ...(jaeger !== undefined ? { jaeger } : {}),
    ...(pack !== undefined ? { pack } : {}),
    ...(incidentHost !== undefined ? { incidentHost } : {}),
    ...(incidentApi !== undefined ? { incidentApi } : {}),
    ...(deploysApi !== undefined ? { deploysApi } : {}),
    otlp,
    recording,
    help,
  };
}

function printHelp(): void {
  console.log(
    [
      'Rewind Execution Intelligence Workbench (Read-Only Local Server)',
      '',
      'Usage: rewind-workbench [options]',
      '',
      'Options:',
      '  --port <number>   Port to bind on 127.0.0.1 (default: 4310)',
      '  --repo <path>     Local git repository path to inspect read-only',
      '  --ref <git-ref>   Git ref/commit SHA to inspect (default: HEAD)',
      '  --app <appId>     Application identifier (default: repo directory name)',
      '  --entry <id>      Entry point id, symbol, or label to load',
      '  --tempo <url>     Optional local Tempo base URL',
      '  --loki <url>      Optional local Loki base URL',
      '  --jaeger <url>    Optional local Jaeger Query API base URL',
      '  --pack <module>   Domain pack module to load (runs its code; trust it first)',
      '  --otlp <file>     Import an OTLP JSON/JSONL capture (repeatable)',
      '  --recording <file>      Show a sandbox runtime recording at /runtime.html (repeatable)',
      '  --incident-host <host>  Host of incident URLs; needs REWIND_INCIDENT_TOKEN',
      '  --incident-api <url>    PagerDuty API base (default: https://api.pagerduty.com)',
      '  --deploys-api <url>     GitHub API base (api.github.com only); also on when REWIND_DEPLOYS_TOKEN is set',
      '  --help, -h        Show this help message',
    ].join('\n'),
  );
}

/** Import a domain pack module from disk; it must export `domainPack`. */
async function loadDomainPack(modulePath: string): Promise<DomainPack> {
  const loaded = (await import(pathToFileURL(path.resolve(modulePath)).href)) as {
    readonly domainPack?: DomainPack;
  };
  if (loaded.domainPack === undefined) {
    throw new Error(`--pack module "${modulePath}" does not export domainPack`);
  }
  return loaded.domainPack;
}

/** Read a credential once and drop it from the environment. */
function takeEnv(name: string): string | undefined {
  const value = process.env[name];
  delete process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

/** The sources an investigation reads, shared with the MCP server. */
export interface InvestigateFlags {
  readonly repo?: string;
  readonly ref?: string;
  readonly app?: string;
  readonly entry?: string;
  readonly pack?: string;
  readonly otlp: readonly string[];
  readonly tempo?: string;
  readonly loki?: string;
  readonly jaeger?: string;
  readonly incidentHost?: string;
  readonly incidentApi?: string;
  readonly deploysApi?: string;
}

/** Read credentials once, load the pack and build the adapters. */
export async function loadInvestigateOptions(args: InvestigateFlags): Promise<WorkbenchServerOptions> {
  // Taken before the pack is loaded, so its code cannot read them from the environment.
  const incidentToken = takeEnv('REWIND_INCIDENT_TOKEN');
  const deploysToken = takeEnv('REWIND_DEPLOYS_TOKEN');
  const domainPack =
    args.pack !== undefined ? await loadDomainPack(args.pack) : undefined;

  if (args.incidentHost !== undefined && incidentToken === undefined) {
    throw new Error('--incident-host needs REWIND_INCIDENT_TOKEN to be set');
  }
  const incidentAdapter =
    args.incidentHost !== undefined && incidentToken !== undefined
      ? createPagerDutyIncidentAdapter({
          token: incidentToken,
          incidentHost: args.incidentHost,
          ...(args.incidentApi !== undefined ? { apiBaseUrl: args.incidentApi } : {}),
        })
      : undefined;
  const deploysAdapter =
    deploysToken !== undefined || args.deploysApi !== undefined
      ? createGitHubDeploysAdapter({
          ...(deploysToken !== undefined ? { token: deploysToken } : {}),
          ...(args.deploysApi !== undefined ? { apiBaseUrl: args.deploysApi } : {}),
        })
      : undefined;

  let repoConfigs: readonly BuildRepoCaseOptions[] | undefined;
  if (args.repo !== undefined) {
    const resolvedRepo = path.resolve(args.repo);
    const appId = args.app ?? path.basename(resolvedRepo);
    const repoConfig: BuildRepoCaseOptions = {
      repoPath: resolvedRepo,
      appId,
      ...(args.ref !== undefined ? { ref: args.ref } : {}),
      ...(args.entry !== undefined ? { entryPointId: args.entry } : {}),
    };
    repoConfigs = [repoConfig];
  }

  return {
    ...(repoConfigs !== undefined ? { repoConfigs } : {}),
    ...(incidentAdapter !== undefined ? { incidentAdapter } : {}),
    ...(deploysAdapter !== undefined ? { deploysAdapter } : {}),
    ...(args.otlp.length > 0 ? { otlpFiles: args.otlp } : {}),
    ...(domainPack !== undefined ? { domainPack } : {}),
    ...(args.tempo !== undefined ? { tempoUrl: args.tempo } : {}),
    ...(args.loki !== undefined ? { lokiUrl: args.loki } : {}),
    ...(args.jaeger !== undefined ? { jaegerUrl: args.jaeger } : {}),
  };
}

/** CLI entrypoint launching the loopback Rewind workbench server. */
export async function runCli(argv: readonly string[]): Promise<void> {
  const args = parseCliArgs(argv);
  if (args.help) {
    printHelp();
    return;
  }

  const serverOptions: WorkbenchServerOptions = {
    ...(await loadInvestigateOptions(args)),
    recordingFiles: args.recording,
    host: '127.0.0.1',
    ...(args.port !== undefined ? { port: args.port } : {}),
  };

  const workbench = createWorkbenchServer(serverOptions);
  await workbench.start();
  console.log(`Rewind workbench listening at ${workbench.url()}`);

  const shutdown = (): void => {
    void workbench
      .stop()
      .then(() => {
        process.exit(0);
      })
      .catch((err: unknown) => {
        console.error('Error shutting down Rewind workbench:', err);
        process.exit(1);
      });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const entryArg = process.argv[1];
if (
  entryArg !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(entryArg)).href
) {
  void runCli(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
