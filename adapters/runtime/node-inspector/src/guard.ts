/**
 * What may be attached to: a loopback inspector of a process that declares
 * itself a mock sandbox. Everything else is refused, before the target is
 * asked to do anything.
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { InspectorSession } from './cdp.js';

export type RuntimeRefusalCode =
  | 'NOT_LOOPBACK'
  | 'REDIRECT'
  | 'NOT_AN_INSPECTOR'
  | 'NOT_SANDBOX'
  | 'PRODUCTION_LIKE'
  | 'FOREIGN_PAUSE'
  | 'BAD_REQUEST';

export class RuntimeRefusalError extends Error {
  readonly code: RuntimeRefusalCode;

  constructor(code: RuntimeRefusalCode, message: string) {
    super(message);
    this.name = 'RuntimeRefusalError';
    this.code = code;
  }
}

export type AddressLookup = (hostname: string) => Promise<readonly string[]>;

const systemLookup: AddressLookup = async (hostname) =>
  (await lookup(hostname, { all: true })).map((a) => a.address);

function isLoopbackAddress(address: string): boolean {
  return (isIP(address) === 4 && address.startsWith('127.')) || address === '::1';
}

/**
 * The loopback address to connect to. Only a loopback literal or `localhost` is
 * taken, and every address `localhost` resolves to must be loopback. The answer
 * is an address, so the name is not resolved a second time.
 */
export async function loopbackAddress(
  hostname: string,
  resolve: AddressLookup = systemLookup,
): Promise<string> {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const addresses =
    isIP(bare) !== 0 ? [bare] : bare === 'localhost' ? await resolve(bare) : [];
  const [first] = addresses;
  if (first === undefined || !addresses.every(isLoopbackAddress)) {
    throw new RuntimeRefusalError('NOT_LOOPBACK', 'Only a loopback inspector can be attached to');
  }
  return first;
}

const bracketed = (address: string) => (address.includes(':') ? `[${address}]` : address);

export interface DiscoveryOptions {
  readonly lookup?: AddressLookup;
  readonly fetchImpl?: typeof fetch;
}

/** The websocket of the one process listening at `inspectorUrl`. */
export async function discoverInspector(
  inspectorUrl: string,
  options: DiscoveryOptions = {},
): Promise<string> {
  let url: URL;
  try {
    url = new URL(inspectorUrl);
  } catch {
    throw new RuntimeRefusalError('BAD_REQUEST', 'The inspector address is not a URL');
  }
  if (url.protocol !== 'http:' || url.port === '' || url.username !== '' || url.password !== '') {
    throw new RuntimeRefusalError(
      'BAD_REQUEST',
      'Give the inspector as http://127.0.0.1:<port>, with no credentials',
    );
  }
  const address = await loopbackAddress(url.hostname, options.lookup);
  const response = await (options.fetchImpl ?? fetch)(
    `http://${bracketed(address)}:${url.port}/json/list`,
    { redirect: 'manual', signal: AbortSignal.timeout(5000) },
  );
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new RuntimeRefusalError('REDIRECT', 'The inspector answered with a redirect');
  }
  const targets: unknown = response.ok ? await response.json().catch(() => undefined) : undefined;
  // Several targets name no process, so none is chosen.
  const [target] = Array.isArray(targets) && targets.length === 1 ? (targets as unknown[]) : [];
  const { type, webSocketDebuggerUrl } = (target ?? {}) as Record<string, unknown>;
  if (type !== 'node' || typeof webSocketDebuggerUrl !== 'string') {
    throw new RuntimeRefusalError('NOT_AN_INSPECTOR', 'Not exactly one process to inspect there');
  }
  const socket = new URL(webSocketDebuggerUrl);
  if (socket.protocol !== 'ws:' || socket.port !== url.port) {
    throw new RuntimeRefusalError('NOT_LOOPBACK', 'The inspector points somewhere else');
  }
  await loopbackAddress(socket.hostname, options.lookup);
  return `ws://${bracketed(address)}:${url.port}${socket.pathname}`;
}

/** Variables that hosting platforms set in what they run. */
const HOSTED_MARKER =
  /^(KUBERNETES_|AWS_LAMBDA_|LAMBDA_|ECS_|AWS_ECS_|AWS_EXECUTION_ENV$|FLY_(APP_NAME|MACHINE_ID|ALLOC_ID|REGION)$|VERCEL($|_)|NOW_REGION$|K_(SERVICE|REVISION|CONFIGURATION)$|FUNCTION_(TARGET|NAME)$|GAE_|WEBSITE_|CONTAINER_APP_|DYNO$|HEROKU_(APP_NAME|DYNO_ID)$|RENDER($|_)|RAILWAY_|NETLIFY($|_)|CF_PAGES|NOMAD_)/i;

const ENVIRONMENT_NAME = /(^|_)(ENV|ENVIRONMENT|STAGE)$/i;

/** Reads only the sandbox marker and the variables that name an environment or a host. */
const ENVIRONMENT_EXPRESSION =
  'JSON.stringify(Object.keys(process.env)' +
  `.filter((k) => ${String(ENVIRONMENT_NAME)}.test(k) || ${String(HOSTED_MARKER)}.test(k) || /^REWIND_SANDBOX$/.test(k))` +
  '.map((k) => [k, process.env[k]]))';

const SAFE_ENVIRONMENTS = new Set(['', 'development', 'dev', 'test', 'testing', 'local', 'sandbox', 'sandbox_mock']);

/** Judge the variables read from the target. Values are never repeated back. */
export function assertSandboxEnvironment(entries: ReadonlyArray<readonly [string, string]>): void {
  if (!entries.some(([k, v]) => k === 'REWIND_SANDBOX' && v === 'sandbox_mock')) {
    throw new RuntimeRefusalError(
      'NOT_SANDBOX',
      'The process does not declare itself a mock sandbox: start it with REWIND_SANDBOX=sandbox_mock',
    );
  }
  for (const [key, value] of entries) {
    if (key === 'REWIND_SANDBOX') continue;
    if (HOSTED_MARKER.test(key) || !SAFE_ENVIRONMENTS.has(value.trim().toLowerCase())) {
      throw new RuntimeRefusalError(
        'PRODUCTION_LIKE',
        `The process looks deployed: ${key} is not a local or test environment`,
      );
    }
  }
}

/**
 * Ask the process what it is. The expression is fixed, and the runtime is told
 * to abort it on any side effect.
 */
export async function assertSandboxProcess(session: InspectorSession): Promise<void> {
  const answer = (await session.send('Runtime.evaluate', {
    expression: ENVIRONMENT_EXPRESSION,
    throwOnSideEffect: true,
    returnByValue: true,
  })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
  const value = answer.exceptionDetails === undefined ? answer.result?.value : undefined;
  if (typeof value !== 'string') {
    throw new RuntimeRefusalError('NOT_SANDBOX', 'The process environment could not be read');
  }
  assertSandboxEnvironment(JSON.parse(value) as [string, string][]);
}
